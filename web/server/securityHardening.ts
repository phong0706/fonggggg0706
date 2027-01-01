import crypto from "node:crypto";
import dns from "node:dns";

// ============================================================================
// 1. In-Memory DNS Cache (TTL 8 min) — cuts OS lookup latency & DNS hijack risk
// ============================================================================
interface DnsCacheEntry {
  address: string;
  family: number;
  expiresAtMs: number;
}

export class InMemoryDnsCache {
  private readonly cache = new Map<string, DnsCacheEntry>();
  private readonly ttlMs: number;
  private readonly maxEntries: number;

  constructor(ttlMs = 8 * 60 * 1000, maxEntries = 200) {
    this.ttlMs = ttlMs;
    this.maxEntries = maxEntries;
  }

  public createLookupFn() {
    return (
      hostname: string,
      options: dns.LookupOneOptions | ((err: NodeJS.ErrnoException | null, address: string, family: number) => void),
      callback?: (err: NodeJS.ErrnoException | null, address: string, family: number) => void
    ) => {
      const cb = typeof options === "function" ? options : callback!;
      const opts = typeof options === "function" ? {} : options;
      const key = `${hostname.toLowerCase()}:${opts.family ?? 0}`;
      const hit = this.cache.get(key);
      if (hit && hit.expiresAtMs > Date.now()) {
        cb(null, hit.address, hit.family);
        return;
      }

      dns.lookup(hostname, opts, (err, address, family) => {
        if (!err && typeof address === "string" && address) {
          if (this.cache.size >= this.maxEntries) {
            const oldest = this.cache.keys().next().value;
            if (oldest) this.cache.delete(oldest);
          }
          this.cache.set(key, {
            address,
            family,
            expiresAtMs: Date.now() + this.ttlMs,
          });
        }
        cb(err, address, family);
      });
    };
  }

  public size(): number {
    return this.cache.size;
  }
}

export const globalDnsCache = new InMemoryDnsCache();

// ============================================================================
// 2A. Ephemeral AES-256-GCM Secret Vault + Log Redaction Filter
// ============================================================================
const EPHEMERAL_KEY = crypto
  .createHash("sha256")
  .update(process.env.VAULT_ENC_KEY || crypto.randomBytes(32).toString("hex"))
  .digest();

export function encryptSecretAesGcm(plaintext: string): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", EPHEMERAL_KEY, iv);
  const enc = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString("base64")}.${tag.toString("base64")}.${enc.toString("base64")}`;
}

export function decryptSecretAesGcm(ciphertext: string): string | null {
  try {
    const parts = ciphertext.split(".");
    if (parts.length !== 3) return null;
    const iv = Buffer.from(parts[0], "base64");
    const tag = Buffer.from(parts[1], "base64");
    const enc = Buffer.from(parts[2], "base64");
    const decipher = crypto.createDecipheriv("aes-256-gcm", EPHEMERAL_KEY, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(enc), decipher.final()]).toString("utf8");
  } catch {
    return null;
  }
}

const SENSITIVE_KEY_RE =
  /^(authorization|cookie|set-cookie|apikey|api_key|token|accesstoken|refreshtoken|moodlesession|password|secret|email)$/i;

export function redactSensitiveString(input: string): string {
  return input
    .replace(/Bearer\s+[A-Za-z0-9\-._~+/]+=*/gi, "Bearer [REDACTED]")
    .replace(/MoodleSession=[A-Za-z0-9]+/gi, "MoodleSession=[REDACTED]")
    .replace(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g, "[EMAIL_REDACTED]")
    .replace(/([?&](?:token|key|api_key|access_token|session)=)[^&\s]+/gi, "$1[REDACTED]");
}

export function redactSensitiveObject<T>(value: T, depth = 0): T {
  if (depth > 6 || value === null || value === undefined) return value;
  if (typeof value === "string") return redactSensitiveString(value) as unknown as T;
  if (Array.isArray(value)) {
    return value.map((v) => redactSensitiveObject(v, depth + 1)) as unknown as T;
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_KEY_RE.test(k)) {
        out[k] = "[REDACTED]";
      } else {
        out[k] = redactSensitiveObject(v, depth + 1);
      }
    }
    return out as T;
  }
  return value;
}

// ============================================================================
// 2B. Zero-PII Outbound Sanitizer (Strips PII & Tokens BEFORE sending to AI)
// ============================================================================
export function sanitizePromptForAi(text: string): string {
  if (!text) return text;
  return text
    // Strip Bearer tokens, MoodleSession, JWTs
    .replace(/Bearer\s+[A-Za-z0-9\-._~+/]+=*/gi, "[TOKEN]")
    .replace(/eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, "[JWT]")
    .replace(/MoodleSession=[A-Za-z0-9]+/gi, "[SESSION]")
    // Strip query-param tokens in internal URLs
    .replace(/([?&](?:token|key|api_key|access_token|auth|session|sesskey)=)[^&\s"']+/gi, "$1[REDACTED]")
    // Strip email addresses & Vietnamese student IDs (e.g. B25DTCN120)
    .replace(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g, "[EMAIL]")
    .replace(/\b[A-Z]\d{2}[A-Z]{3,5}\d{3}\b/gi, "[STUDENT_ID]")
    // Collapse excess whitespace to reduce token count & speed up AI TTFT
    .replace(/[ \t]{3,}/g, "  ")
    .replace(/\n{4,}/g, "\n\n");
}

// ============================================================================
// 2C. Scoped API Key Rotator (Hot-rotation without server restart)
// ============================================================================
export class ScopedApiKeyRotator {
  private readonly cooldownUntil = new Map<string, number>();

  public pickHealthyKey(keys: string[]): string | null {
    const now = Date.now();
    for (const k of keys) {
      const clean = k.trim();
      if (!clean) continue;
      const until = this.cooldownUntil.get(clean) ?? 0;
      if (until <= now) return clean;
    }
    return keys[0]?.trim() || null;
  }

  public markKeyExhausted(key: string, cooldownMs = 60_000): void {
    const clean = key.trim();
    if (clean) this.cooldownUntil.set(clean, Date.now() + cooldownMs);
  }
}

export const globalKeyRotator = new ScopedApiKeyRotator();

// ============================================================================
// 3A. Zero-Copy Slim Response Extractor (Reduces GC pressure under high concurrency)
// ============================================================================
export function slimProgressEnvelope(raw: unknown): {
  videoDone: boolean;
  readingDone: boolean;
  quizDone: boolean;
  passed: boolean;
  score?: number;
  createdAt?: string;
} {
  if (!raw || typeof raw !== "object") {
    return { videoDone: false, readingDone: false, quizDone: false, passed: false };
  }
  const r = raw as Record<string, unknown>;
  const prog = (r.progress && typeof r.progress === "object" ? r.progress : r) as Record<string, unknown>;
  const comps = (prog.components && typeof prog.components === "object"
    ? prog.components
    : {}) as Record<string, Record<string, unknown> | undefined>;
  const result = (r.result && typeof r.result === "object" ? r.result : {}) as Record<string, unknown>;

  return {
    videoDone: comps.video?.done === true,
    readingDone: comps.reading?.done === true,
    quizDone: comps.quiz?.done === true,
    passed: result.passed === true,
    score: typeof result.score === "number" ? result.score : undefined,
    createdAt: typeof prog.createdAt === "string" ? prog.createdAt : undefined,
  };
}

// ============================================================================
// 3C. Internal Request HMAC Signing & Anti-Replay Guard (microsecond RAM check)
// ============================================================================
export class AntiReplayHmacGuard {
  private readonly usedNonces = new Map<string, number>();
  private readonly windowMs: number;

  constructor(windowMs = 60_000) {
    this.windowMs = windowMs;
  }

  public sign(secret: string, method: string, pathStr: string, timestampMs = Date.now()): {
    timestamp: string;
    nonce: string;
    signature: string;
  } {
    const nonce = crypto.randomBytes(12).toString("hex");
    const ts = String(timestampMs);
    const sig = crypto
      .createHmac("sha256", secret)
      .update(`${method.toUpperCase()}|${pathStr}|${ts}|${nonce}`)
      .digest("hex");
    return { timestamp: ts, nonce, signature: sig };
  }

  public verify(
    secret: string,
    method: string,
    pathStr: string,
    headers: { timestamp?: string; nonce?: string; signature?: string }
  ): { ok: boolean; reason?: string } {
    const { timestamp, nonce, signature } = headers;
    if (!timestamp || !nonce || !signature) {
      return { ok: false, reason: "missing_signature_headers" };
    }
    const ts = Number(timestamp);
    if (!Number.isFinite(ts) || Math.abs(Date.now() - ts) > this.windowMs) {
      return { ok: false, reason: "timestamp_expired" };
    }
    const now = Date.now();
    // Prune expired nonces opportunistically
    if (this.usedNonces.size > 500) {
      for (const [n, exp] of this.usedNonces.entries()) {
        if (exp <= now) this.usedNonces.delete(n);
      }
    }
    if (this.usedNonces.has(nonce)) {
      return { ok: false, reason: "replay_detected" };
    }
    const expected = crypto
      .createHmac("sha256", secret)
      .update(`${method.toUpperCase()}|${pathStr}|${timestamp}|${nonce}`)
      .digest("hex");

    const sigBuf = Buffer.from(signature, "utf8");
    const expBuf = Buffer.from(expected, "utf8");
    if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
      return { ok: false, reason: "invalid_signature" };
    }
    this.usedNonces.set(nonce, now + this.windowMs + 5_000);
    return { ok: true };
  }
}

export const globalAntiReplayGuard = new AntiReplayHmacGuard(60_000);

// ============================================================================
// 4B. Per-Account Anomaly Auto-Pause Guard (Protects account from lockouts)
// ============================================================================
export class AccountAnomalyGuard {
  private authErrors = 0;
  private rateLimitTimestamps: number[] = [];
  private pausedReason: string | null = null;

  public recordStatus(status: number): { paused: boolean; reason: string | null } {
    if (status === 200 || status === 201) {
      this.authErrors = 0;
      return { paused: Boolean(this.pausedReason), reason: this.pausedReason };
    }
    if (status === 401 || status === 403) {
      this.authErrors += 1;
      if (this.authErrors >= 3) {
        this.pausedReason = `Phát hiện ${this.authErrors} lỗi xác thực/quyền (${status}) liên tiếp — tự động tạm dừng phiên để bảo vệ tài khoản.`;
      }
    } else if (status === 429) {
      const now = Date.now();
      this.rateLimitTimestamps.push(now);
      const cutoff = now - 60_000;
      this.rateLimitTimestamps = this.rateLimitTimestamps.filter((t) => t >= cutoff);
      if (this.rateLimitTimestamps.length >= 6) {
        this.pausedReason = `Phát hiện ${this.rateLimitTimestamps.length} lỗi giới hạn tần suất (429) trong 60 giây — tự động tạm dừng để tránh bị khóa phiên.`;
      }
    }
    return { paused: Boolean(this.pausedReason), reason: this.pausedReason };
  }

  public isPaused(): boolean {
    return Boolean(this.pausedReason);
  }

  public getReason(): string | null {
    return this.pausedReason;
  }
}
