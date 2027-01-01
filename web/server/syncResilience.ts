import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

// ============================================================================
// Helper: Anonymized Account Hash (ZERO raw tokens or PII ever stored)
// ============================================================================
export function hashAccountKey(rawToken?: string | null): string {
  const clean = (rawToken ?? "").trim();
  if (!clean) return "anon";
  return crypto.createHash("sha256").update(`rk-acct-v1:${clean}`).digest("hex").slice(0, 16);
}

// ============================================================================
// 1A. Checkpoint & Smart Resume Store (Anonymized, Debounced Disk Snapshot)
// ============================================================================
export interface LessonCheckpoint {
  lessonId: string;
  openedAtMs?: number;
  videoDone?: boolean;
  readingDone?: boolean;
  quizDone?: boolean;
  updatedAtMs: number;
}

const CHECKPOINT_TTL_MS = 2 * 60 * 60 * 1000; // 2 hours
const CHECKPOINT_MAX_COURSES = 200;

export class SyncCheckpointStore {
  private readonly store = new Map<string, Record<string, LessonCheckpoint>>();
  private readonly filePath: string | null;
  private persistTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(filePath?: string | null) {
    this.filePath = filePath === undefined ? path.join(process.cwd(), ".sync-checkpoints.json") : filePath;
    this.loadFromDisk();
  }

  private key(accountHash: string, courseId: string): string {
    return `${accountHash}:${courseId}`;
  }

  private loadFromDisk(): void {
    if (!this.filePath) return;
    try {
      if (!fs.existsSync(this.filePath)) return;
      const raw = JSON.parse(fs.readFileSync(this.filePath, "utf-8")) as Record<
        string,
        Record<string, LessonCheckpoint>
      >;
      if (!raw || typeof raw !== "object") return;
      const now = Date.now();
      for (const [k, lessons] of Object.entries(raw)) {
        if (!lessons || typeof lessons !== "object") continue;
        const fresh: Record<string, LessonCheckpoint> = {};
        for (const [lId, cp] of Object.entries(lessons)) {
          if (cp && typeof cp.updatedAtMs === "number" && now - cp.updatedAtMs <= CHECKPOINT_TTL_MS) {
            fresh[lId] = cp;
          }
        }
        if (Object.keys(fresh).length > 0) {
          this.store.set(k, fresh);
        }
      }
    } catch {
      // Ignore corrupt or read-only filesystem (e.g. serverless /tmp)
    }
  }

  private schedulePersist(): void {
    if (!this.filePath || this.persistTimer) return;
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null;
      if (!this.filePath) return;
      try {
        const out: Record<string, Record<string, LessonCheckpoint>> = {};
        const now = Date.now();
        for (const [k, lessons] of this.store.entries()) {
          const fresh: Record<string, LessonCheckpoint> = {};
          for (const [lId, cp] of Object.entries(lessons)) {
            if (now - cp.updatedAtMs <= CHECKPOINT_TTL_MS) fresh[lId] = cp;
          }
          if (Object.keys(fresh).length > 0) out[k] = fresh;
        }
        fs.writeFileSync(this.filePath, JSON.stringify(out), "utf-8");
      } catch {
        // Non-fatal on read-only FS
      }
    }, 1500);
  }

  public getCourseCheckpoints(accountHash: string, courseId: string): Record<string, LessonCheckpoint> {
    const k = this.key(accountHash, courseId);
    const rec = this.store.get(k);
    if (!rec) return {};
    const now = Date.now();
    const fresh: Record<string, LessonCheckpoint> = {};
    for (const [lId, cp] of Object.entries(rec)) {
      if (now - cp.updatedAtMs <= CHECKPOINT_TTL_MS) {
        fresh[lId] = cp;
      }
    }
    return fresh;
  }

  public updateLesson(
    accountHash: string,
    courseId: string,
    lessonId: string,
    patch: Partial<Omit<LessonCheckpoint, "lessonId" | "updatedAtMs">>
  ): void {
    const k = this.key(accountHash, courseId);
    let rec = this.store.get(k);
    if (!rec) {
      if (this.store.size >= CHECKPOINT_MAX_COURSES) {
        const oldest = this.store.keys().next().value;
        if (oldest) this.store.delete(oldest);
      }
      rec = {};
      this.store.set(k, rec);
    }
    const prev = rec[lessonId] ?? { lessonId, updatedAtMs: Date.now() };
    rec[lessonId] = {
      ...prev,
      ...patch,
      lessonId,
      updatedAtMs: Date.now(),
    };
    this.schedulePersist();
  }

  public clearCourse(accountHash: string, courseId: string): void {
    this.store.delete(this.key(accountHash, courseId));
    this.schedulePersist();
  }
}

export const globalCheckpointStore = new SyncCheckpointStore();

// ============================================================================
// 1B. Exponential Backoff + Jitter & Dead-Letter Queue (DLQ)
// ============================================================================
export function computeBackoffWithJitterMs(
  attempt: number,
  baseMs = 900,
  capMs = 12_000
): number {
  const exp = Math.min(capMs, baseMs * Math.pow(2, Math.max(0, attempt)));
  const jitter = Math.round((Math.random() * 0.4 - 0.2) * exp); // ±20% jitter
  return Math.max(250, exp + jitter);
}

export interface DlqEntry<T> {
  id: string;
  item: T;
  reason: string;
  attempts: number;
  enqueuedAtMs: number;
}

export class DeadLetterQueue<T> {
  private readonly items = new Map<string, DlqEntry<T>>();
  private readonly maxAttempts: number;

  constructor(maxAttempts = 2) {
    this.maxAttempts = maxAttempts;
  }

  public enqueue(id: string, item: T, reason: string): boolean {
    const existing = this.items.get(id);
    if (existing && existing.attempts >= this.maxAttempts) {
      return false;
    }
    this.items.set(id, {
      id,
      item,
      reason,
      attempts: (existing?.attempts ?? 0) + 1,
      enqueuedAtMs: Date.now(),
    });
    return true;
  }

  public drain(): DlqEntry<T>[] {
    const list = Array.from(this.items.values());
    this.items.clear();
    return list;
  }

  public size(): number {
    return this.items.size;
  }
}

// ============================================================================
// 2A. Per-Provider AI Circuit Breaker (3 consecutive failures -> 60s open)
// ============================================================================
interface ProviderCircuitState {
  consecutiveFailures: number;
  openedUntilMs: number;
  lastError?: string;
  totalTrips: number;
}

export class AiProviderCircuitBreaker {
  private readonly states = new Map<string, ProviderCircuitState>();
  private readonly failureThreshold: number;
  private readonly cooldownMs: number;

  constructor(failureThreshold = 3, cooldownMs = 60_000) {
    this.failureThreshold = failureThreshold;
    this.cooldownMs = cooldownMs;
  }

  public isOpen(providerKey: string): boolean {
    const st = this.states.get(providerKey);
    if (!st) return false;
    if (st.openedUntilMs > Date.now()) return true;
    // Cooldown elapsed -> half-open probe allowed
    if (st.openedUntilMs > 0) {
      st.openedUntilMs = 0;
      st.consecutiveFailures = Math.max(0, this.failureThreshold - 1);
    }
    return false;
  }

  public remainingCooldownSec(providerKey: string): number {
    const st = this.states.get(providerKey);
    if (!st || st.openedUntilMs <= Date.now()) return 0;
    return Math.ceil((st.openedUntilMs - Date.now()) / 1000);
  }

  public recordSuccess(providerKey: string): void {
    const st = this.states.get(providerKey);
    if (st) {
      st.consecutiveFailures = 0;
      st.openedUntilMs = 0;
      st.lastError = undefined;
    }
  }

  public recordFailure(providerKey: string, reason?: string): boolean {
    const st = this.states.get(providerKey) ?? {
      consecutiveFailures: 0,
      openedUntilMs: 0,
      totalTrips: 0,
    };
    st.consecutiveFailures += 1;
    st.lastError = reason;
    let tripped = false;
    if (st.consecutiveFailures >= this.failureThreshold) {
      st.openedUntilMs = Date.now() + this.cooldownMs;
      st.totalTrips += 1;
      tripped = true;
    }
    this.states.set(providerKey, st);
    return tripped;
  }

  public getSnapshot(): Record<
    string,
    { open: boolean; cooldownSec: number; consecutiveFailures: number; totalTrips: number }
  > {
    const out: Record<
      string,
      { open: boolean; cooldownSec: number; consecutiveFailures: number; totalTrips: number }
    > = {};
    for (const [k, st] of this.states.entries()) {
      out[k] = {
        open: this.isOpen(k),
        cooldownSec: this.remainingCooldownSec(k),
        consecutiveFailures: st.consecutiveFailures,
        totalTrips: st.totalTrips,
      };
    }
    return out;
  }
}

export const globalAiCircuitBreaker = new AiProviderCircuitBreaker(3, 60_000);

// ============================================================================
// 2B. JSON Self-Healing Parser (Markdown fence, trailing comma, unclosed brace repair)
// ============================================================================
export function parseAndRepairAiJson<T = unknown>(raw: string): T | null {
  if (!raw || typeof raw !== "string") return null;

  // 1. Strip reasoning tags (<think>...</think>) & markdown code fences
  let cleaned = raw
    .replace(/<think>[\s\S]*?<\/think>/gi, "")
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```\s*$/i, "")
    .trim();

  // Direct fast parse first
  try {
    return JSON.parse(cleaned) as T;
  } catch {
    // Proceed to structural repair
  }

  // 2. Extract outermost JSON object or array
  const firstObj = cleaned.indexOf("{");
  const firstArr = cleaned.indexOf("[");
  let startIdx = -1;
  if (firstObj !== -1 && (firstArr === -1 || firstObj < firstArr)) {
    startIdx = firstObj;
  } else if (firstArr !== -1) {
    startIdx = firstArr;
  }
  if (startIdx === -1) return null;
  cleaned = cleaned.slice(startIdx);

  // Trim trailing non-JSON commentary after last closing bracket if present
  const lastClose = Math.max(cleaned.lastIndexOf("}"), cleaned.lastIndexOf("]"));
  if (lastClose > 0) {
    const candidate = cleaned.slice(0, lastClose + 1);
    const noTrailingComma = candidate.replace(/,\s*([}\]])/g, "$1");
    try {
      return JSON.parse(noTrailingComma) as T;
    } catch {
      // Continue to bracket-balance repair
    }
  }

  // 3. Remove trailing commas + repair unclosed strings / brackets from truncated streams
  let repaired = cleaned.replace(/,\s*([}\]])/g, "$1");
  // Remove trailing dangling comma or colon at end of truncated output
  repaired = repaired.replace(/[,:\s]+$/, "");

  const stack: string[] = [];
  let inString = false;
  let escaped = false;
  for (let i = 0; i < repaired.length; i += 1) {
    const ch = repaired[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\" && inString) {
      escaped = true;
      continue;
    }
    if (ch === '"') {
      inString = !inString;
      continue;
    }
    if (inString) continue;
    if (ch === "{") stack.push("}");
    else if (ch === "[") stack.push("]");
    else if ((ch === "}" || ch === "]") && stack.length > 0 && stack[stack.length - 1] === ch) {
      stack.pop();
    }
  }

  if (inString) repaired += '"';
  repaired = repaired.replace(/,\s*$/, "");
  while (stack.length > 0) {
    repaired += stack.pop();
  }
  repaired = repaired.replace(/,\s*([}\]])/g, "$1");

  try {
    return JSON.parse(repaired) as T;
  } catch {
    return null;
  }
}

// ============================================================================
// 2C. Negative / Fail Cache for Quiz & Video Retries
// ============================================================================
export class NegativeAnswerCache {
  private readonly wrongByQ = new Map<string, Set<string>>();

  public recordWrong(questionKey: string, wrongOptionText: string): void {
    const norm = wrongOptionText.trim();
    if (!questionKey || !norm) return;
    let set = this.wrongByQ.get(questionKey);
    if (!set) {
      set = new Set<string>();
      this.wrongByQ.set(questionKey, set);
    }
    set.add(norm);
  }

  public getWrongOptions(questionKey: string): string[] {
    const set = this.wrongByQ.get(questionKey);
    return set ? Array.from(set) : [];
  }

  public buildExclusionPromptHint(questionKey: string): string {
    const wrongs = this.getWrongOptions(questionKey);
    if (wrongs.length === 0) return "";
    return `KHÔNG chọn lại các đáp án đã bị server xác nhận SAI trước đó: ${wrongs
      .map((w) => `"${w}"`)
      .join(", ")}.`;
  }
}

// ============================================================================
// 4A. Real-Time Observability Metrics Collector (p50/p95, Cache Hit, 429/5xx, AI TTFT)
// ============================================================================
function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Math.round(sorted[idx]);
}

export class SyncMetricsCollector {
  private readonly startedAtMs = Date.now();
  private completedLessonsTimestamps: number[] = [];
  private apiLatenciesMs: number[] = [];
  private apiTotal = 0;
  private apiError429 = 0;
  private apiError5xx = 0;
  private cacheHits = 0;
  private cacheLookups = 0;
  private readonly aiTtftByProvider = new Map<string, number[]>();
  private lastLogAtMs = 0;

  public recordLessonCompleted(): void {
    const now = Date.now();
    this.completedLessonsTimestamps.push(now);
    const cutoff = now - 60_000;
    while (this.completedLessonsTimestamps.length > 0 && this.completedLessonsTimestamps[0] < cutoff) {
      this.completedLessonsTimestamps.shift();
    }
    this.maybeEmitPeriodicLog();
  }

  public recordApiCall(status: number, durationMs: number): void {
    this.apiTotal += 1;
    if (status === 429) this.apiError429 += 1;
    else if (status >= 500) this.apiError5xx += 1;
    if (Number.isFinite(durationMs) && durationMs >= 0) {
      this.apiLatenciesMs.push(durationMs);
      if (this.apiLatenciesMs.length > 500) this.apiLatenciesMs.shift();
    }
    this.maybeEmitPeriodicLog();
  }

  public recordCacheLookup(hit: boolean): void {
    this.cacheLookups += 1;
    if (hit) this.cacheHits += 1;
  }

  public recordAiTtft(provider: string, ttftMs: number): void {
    if (!Number.isFinite(ttftMs) || ttftMs < 0) return;
    let arr = this.aiTtftByProvider.get(provider);
    if (!arr) {
      arr = [];
      this.aiTtftByProvider.set(provider, arr);
    }
    arr.push(ttftMs);
    if (arr.length > 100) arr.shift();
  }

  public getSnapshot() {
    const now = Date.now();
    const cutoff = now - 60_000;
    this.completedLessonsTimestamps = this.completedLessonsTimestamps.filter((t) => t >= cutoff);
    const sortedApi = [...this.apiLatenciesMs].sort((a, b) => a - b);
    const aiTtft: Record<string, { p50Ms: number; p95Ms: number; samples: number }> = {};
    for (const [prov, arr] of this.aiTtftByProvider.entries()) {
      const s = [...arr].sort((a, b) => a - b);
      aiTtft[prov] = { p50Ms: percentile(s, 50), p95Ms: percentile(s, 95), samples: s.length };
    }
    const errCount = this.apiError429 + this.apiError5xx;
    return {
      uptimeSec: Math.round((now - this.startedAtMs) / 1000),
      lessonsPerMin: this.completedLessonsTimestamps.length,
      questionCacheHitRatePct:
        this.cacheLookups > 0 ? Math.round((this.cacheHits / this.cacheLookups) * 100) : 0,
      cacheHits: this.cacheHits,
      cacheLookups: this.cacheLookups,
      apiTotal: this.apiTotal,
      apiErrorRatePct:
        this.apiTotal > 0 ? Number(((errCount / this.apiTotal) * 100).toFixed(2)) : 0,
      api429Count: this.apiError429,
      api5xxCount: this.apiError5xx,
      apiLatencyMs: {
        p50: percentile(sortedApi, 50),
        p95: percentile(sortedApi, 95),
      },
      aiTtftByProvider: aiTtft,
      aiCircuitBreakers: globalAiCircuitBreaker.getSnapshot(),
    };
  }

  private maybeEmitPeriodicLog(): void {
    const now = Date.now();
    if (now - this.lastLogAtMs < 60_000) return;
    this.lastLogAtMs = now;
    const snap = this.getSnapshot();
    console.info(
      "[sync-metrics]",
      JSON.stringify({
        lessons_per_min: snap.lessonsPerMin,
        q_cache_hit_pct: snap.questionCacheHitRatePct,
        err_429_5xx_pct: snap.apiErrorRatePct,
        api_p50_ms: snap.apiLatencyMs.p50,
        api_p95_ms: snap.apiLatencyMs.p95,
        ai_ttft: snap.aiTtftByProvider,
      })
    );
  }
}

export const globalSyncMetrics = new SyncMetricsCollector();
