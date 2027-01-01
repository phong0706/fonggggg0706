import dns from "node:dns";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import express, { type Request, type Response } from "express";

// Force IPv4-first DNS resolution so Node 22 undici fetch() never stalls 10s on IPv6 inside Render Docker
try {
  dns.setDefaultResultOrder("ipv4first");
} catch {
  // ignore
}
import {
  API_ENDPOINTS,
  API_ENDPOINT_CATALOG,
  RikkeiApiError,
  RikkeiLmsClient,
  type AuthTokenPair,
  type HttpMethod,
} from "../../api/api_client.ts";
import {
  API_CLIENT_PATH,
  API_ENV_PATH,
  decodeJwtPayload,
  getApiEnvStatus,
  loadApiEnvCredentials,
  saveApiEnvCredentials,
  stripBearerPrefix,
} from "./envManager.ts";
import {
  interpolatePayload,
  normalizeCourseSessions,
  normalizeCourses,
  normalizeLesson,
  normalizeSessionDetail,
} from "./normalizer.ts";
import {
  analyzeTeacherReviewWithAi,
  completeCodeWithAi,
  DefaultAiLimitError,
  extractReadingPlainText,
  getServerDefaultAiStatus,
  inlineEditCodeWithAi,
  isActualTestHarnessFile,
  listAiModels,
  sanitizeHomeworkDescription,
  solveHomeworkWithAi,
  solveQuizWithAi,
  testAiConnection,
  testGithubCopilotToken,
  type AiConfig,
  type QuizAnswerPayload,
  type QuizInput,
  type QuizQuestionInput,
} from "./aiSolver.ts";
import {
  createGithubRepo,
  extractGithubStarterUrls,
  fetchGithubRepoFolderFiles,
  fetchGithubStarterFiles,
  listGithubFolders,
  listGithubRepos,
  pushFilesToGithub,
  verifyGithubToken,
  type GithubFileInput,
} from "./githubHelper.ts";
import {
  classifyTranslateError,
  completeLessonReading,
  completeLessonVideo,
  isQuizLockedNow,
  runCourseAutoSync,
} from "./courseSync.ts";
import {
  globalAccountGovernorRegistry,
  globalVerifiedQuestionBank,
  initFastHttpTransport,
} from "./syncOptimizer.ts";
import { globalSyncMetrics, hashAccountKey } from "./syncResilience.ts";
import { globalAntiReplayGuard } from "./securityHardening.ts";

void initFastHttpTransport();
import {
  completeFlashcardDeck,
  extractFlashcardDeckId,
} from "./flashcardHelper.ts";
import { registerPttc1Routes } from "./pttc1Routes.ts";

const execFileAsync = promisify(execFile);
const PYTHON_BIN =
  process.env.PYTHON_BIN || (process.platform === "win32" ? "python" : "python3");
const SERVER_DIR = path.dirname(fileURLToPath(import.meta.url));
const DIST_DIR = path.resolve(SERVER_DIR, "../dist");
const PORT = Number(process.env.PORT) || 3456;
const HOST = process.env.HOST || (process.env.PORT ? "0.0.0.0" : "127.0.0.1");

const app = express();
app.disable("x-powered-by");
app.set("trust proxy", 1);

// Privacy & security headers on all responses (never leak referrer, disable browser tracking APIs, no-store on API)
app.use((req: Request, res: Response, next) => {
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=(), interest-cohort=()");
  if (req.path.startsWith("/api/") && !req.path.endsWith("/stream")) {
    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, private");
    res.setHeader("Pragma", "no-cache");
  }
  next();
});

// CORS middleware: supports local dev, Vercel preview/prod domains (*.vercel.app), and custom ALLOWED_ORIGINS
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || "")
  .split(",")
  .map((s) => s.trim().replace(/\/+$/, ""))
  .filter(Boolean);

app.use((req: Request, res: Response, next) => {
  const origin = typeof req.headers.origin === "string" ? req.headers.origin.replace(/\/+$/, "") : "";
  const isAllowed =
    !origin ||
    ALLOWED_ORIGINS.length === 0 ||
    ALLOWED_ORIGINS.includes("*") ||
    ALLOWED_ORIGINS.includes(origin) ||
    /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin) ||
    /^https:\/\/[a-z0-9-]+\.vercel\.app$/i.test(origin);

  if (origin && isAllowed) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
    res.setHeader("Access-Control-Allow-Credentials", "true");
    res.setHeader("Access-Control-Allow-Methods", "GET,POST,PUT,PATCH,DELETE,OPTIONS");
    res.setHeader(
      "Access-Control-Allow-Headers",
      "Content-Type,Authorization,X-LMS-Access-Token,X-LMS-Refresh-Token,X-LMS-Base-Url,X-LMS-Delay-Ms,X-GitHub-Token,X-PTTC1-Moodle-Session,X-PTTC1-Moodle-Id,X-PTTC1-Base-Url,X-PTTC1-Delay-Ms"
    );
  }
  if (req.method === "OPTIONS") {
    res.status(204).end();
    return;
  }
  next();
});

app.use(express.json({ limit: "4mb" }));

export interface ApiTraceEntry {
  id: string;
  timestamp: string;
  label: string;
  method: HttpMethod | string;
  endpoint: string;
  requestBody?: unknown;
  status: number;
  ok: boolean;
  durationMs: number;
  response?: unknown;
  error?: string;
  messageCode?: string;
}

function getHeaderString(req: Request, name: string): string {
  const val = req.headers[name.toLowerCase()];
  if (Array.isArray(val)) return val[0] ?? "";
  return typeof val === "string" ? val : "";
}

function createLmsClient(
  req: Request,
  overrides?: {
    accessToken?: string;
    refreshToken?: string;
    baseUrl?: string;
    delayMs?: number;
    maxRequests?: number;
  }
): RikkeiLmsClient {
  const accessToken = stripBearerPrefix(
    overrides?.accessToken ?? getHeaderString(req, "x-lms-access-token")
  );
  const refreshToken = stripBearerPrefix(
    overrides?.refreshToken ?? getHeaderString(req, "x-lms-refresh-token")
  );
  const baseUrlRaw =
    overrides?.baseUrl ?? getHeaderString(req, "x-lms-base-url");
  const delayHeader = Number(getHeaderString(req, "x-lms-delay-ms"));
  const delayMs =
    overrides?.delayMs ??
    (Number.isFinite(delayHeader) && delayHeader >= 0 ? delayHeader : 250);

  return new RikkeiLmsClient({
    baseUrl: baseUrlRaw.trim() || undefined,
    accessToken,
    refreshToken,
    delayMs,
    maxRequests: overrides?.maxRequests ?? 500,
    envPath: API_ENV_PATH,
    persistRefreshedTokens: false,
  });
}

function isTransientNetworkError(err: unknown): boolean {
  if (!err || err instanceof RikkeiApiError) return false;
  const msg = err instanceof Error ? err.message : String(err);
  const causeCode =
    err instanceof Error && err.cause && typeof err.cause === "object"
      ? String((err.cause as Record<string, unknown>).code ?? "")
      : "";
  return /fetch failed|ECONNRESET|ETIMEDOUT|EAI_AGAIN|UND_ERR_CONNECT_TIMEOUT|UND_ERR_SOCKET|socket hang up/i.test(
    `${msg} ${causeCode}`
  );
}

const SENSITIVE_TRACE_KEY_RE =
  /^(?:access_?token|refresh_?token|token|api_?key|secret|password|authorization|cookie|email|phone|phoneNumber|identityCard|cccd|cmnd|address|hometown|dateOfBirth|dob|facebookAddress|ip|ipAddress|clientIp|remoteAddress)$/i;

function redactSensitiveForTrace(value: unknown, depth = 0): unknown {
  if (value === null || value === undefined) return value;
  if (depth > 5) return "[truncated]";
  if (typeof value === "string") {
    // Mask JWT-like strings if embedded inside arbitrary string fields
    if (/^eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(value)) {
      return `${value.slice(0, 12)}…[redacted]`;
    }
    return value;
  }
  if (Array.isArray(value)) {
    return value.slice(0, 40).map((item) => redactSensitiveForTrace(item, depth + 1));
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_TRACE_KEY_RE.test(k)) {
        out[k] = v ? "[hidden]" : v;
      } else {
        out[k] = redactSensitiveForTrace(v, depth + 1);
      }
    }
    return out;
  }
  return value;
}

async function traceCall<T>(
  meta: {
    label: string;
    method: HttpMethod | string;
    endpoint: string;
    requestBody?: unknown;
  },
  fn: () => Promise<T>
): Promise<{ ok: true; data: T; trace: ApiTraceEntry } | { ok: false; error: string; status: number; payload?: unknown; trace: ApiTraceEntry }> {
  const startedAt = Date.now();
  const id = crypto.randomUUID();
  const timestamp = new Date().toISOString();
  const maxAttempts = String(meta.method).toUpperCase() === "GET" ? 3 : 1;
  const safeReqBody = redactSensitiveForTrace(meta.requestBody);

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const data = await fn();
      const durationMs = Date.now() - startedAt;
      return {
        ok: true,
        data,
        trace: {
          id,
          timestamp,
          label: attempt > 1 ? `${meta.label} (retry #${attempt - 1})` : meta.label,
          method: meta.method,
          endpoint: meta.endpoint,
          requestBody: safeReqBody,
          status: 200,
          ok: true,
          durationMs,
          response: redactSensitiveForTrace(data),
        },
      };
    } catch (err: unknown) {
      if (attempt < maxAttempts && isTransientNetworkError(err)) {
        await new Promise((r) => setTimeout(r, 300 * attempt));
        continue;
      }
      const durationMs = Date.now() - startedAt;
      if (err instanceof RikkeiApiError) {
        return {
          ok: false,
          error: err.message,
          status: err.status,
          payload: err.payload,
          trace: {
            id,
            timestamp,
            label: meta.label,
            method: meta.method,
            endpoint: meta.endpoint,
            requestBody: safeReqBody,
            status: err.status,
            ok: false,
            durationMs,
            response: redactSensitiveForTrace(err.payload),
            error: err.message,
            messageCode: err.messageCode,
          },
        };
      }

      const causeDetail =
        err instanceof Error && err.cause && typeof err.cause === "object"
          ? String(
              (err.cause as Record<string, unknown>).code ??
                (err.cause as Record<string, unknown>).message ??
                ""
            )
          : "";
      const baseMsg = err instanceof Error ? err.message : String(err);
      const message = causeDetail ? `${baseMsg} (${causeDetail})` : baseMsg;
      return {
        ok: false,
        error: message,
        status: 502,
        trace: {
          id,
          timestamp,
          label: meta.label,
          method: meta.method,
          endpoint: meta.endpoint,
          requestBody: safeReqBody,
          status: 0,
          ok: false,
          durationMs,
          error: message,
        },
      };
    }
  }
  throw new Error("unreachable");
}

// ----------------------------------------------------------------------------
// Health, Catalog & Local api/.env Management
// ----------------------------------------------------------------------------

app.get("/api/health", (_req: Request, res: Response) => {
  res.json({
    ok: true,
    apiClientPath: API_CLIENT_PATH,
    endpointCatalogCount: API_ENDPOINT_CATALOG.length,
    envStatus: getApiEnvStatus(),
  });
});

// ----------------------------------------------------------------------------
// Real-Time UNIQUE Verified User Presence Tracker (Online + Offline)
// Only counts distinct authenticated LMS accounts (`stu:<id>`) in `totalUsers`
// so 1 person refreshing, opening incognito, or switching devices is counted EXACTLY ONCE.
// Anonymous pre-login visitors are tracked separately in `guestOnline` only.
// ----------------------------------------------------------------------------

interface PresenceRecord {
  firstSeen: number;
  lastSeen: number;
}

const PRESENCE_FILE =
  process.env.STATS_FILE || path.resolve(SERVER_DIR, ".presence-stats.json");
const ONLINE_WINDOW_MS = 45_000;
const VERIFIED_PREFIX = "stu:";
const presenceUsers = new Map<string, PresenceRecord>(); // strictly `stu:<id>` keys only!
const guestLastSeen = new Map<string, number>(); // ephemeral anonymous guests (never added to totalUsers)
const presenceActiveStreams = new Map<Response, { userId?: string; visitorId?: string }>();
let presencePersistTimer: NodeJS.Timeout | null = null;

const PRESENCE_HASH_PREFIX = "stu:h_";

function isVerifiedUserId(id: string): boolean {
  return id.startsWith(VERIFIED_PREFIX) && id.length > VERIFIED_PREFIX.length + 3;
}

/** One-way SHA-256 hash so raw student IDs are never stored in server RAM or .presence-stats.json */
function anonymizeVerifiedUserId(id: string): string {
  if (!isVerifiedUserId(id)) return "";
  if (id.startsWith(PRESENCE_HASH_PREFIX)) return id;
  const digest = crypto
    .createHash("sha256")
    .update(`rk-anon-v1:${id}`)
    .digest("hex")
    .slice(0, 20);
  return `${PRESENCE_HASH_PREFIX}${digest}`;
}

function loadPresenceFromDisk() {
  try {
    if (!fs.existsSync(PRESENCE_FILE)) return;
    const raw = JSON.parse(fs.readFileSync(PRESENCE_FILE, "utf-8")) as {
      users?: Record<string, PresenceRecord>;
    };
    if (raw?.users && typeof raw.users === "object") {
      let migrated = false;
      for (const [id, rec] of Object.entries(raw.users)) {
        const isAnonVis = id.startsWith("vis:h_");
        if (!isVerifiedUserId(id) && !isAnonVis) {
          // Purge old inflated raw visitorId UUIDs
          migrated = true;
          continue;
        }
        if (rec && typeof rec.firstSeen === "number" && typeof rec.lastSeen === "number") {
          const anonId = isAnonVis ? id : anonymizeVerifiedUserId(id);
          if (anonId !== id) migrated = true;
          const prev = presenceUsers.get(anonId);
          presenceUsers.set(
            anonId,
            prev
              ? {
                  firstSeen: Math.min(prev.firstSeen, rec.firstSeen),
                  lastSeen: Math.max(prev.lastSeen, rec.lastSeen),
                }
              : rec
          );
        }
      }
      if (migrated) schedulePresencePersist();
    }
  } catch {
    // ignore corrupt/unwritable disk
  }
}

function schedulePresencePersist() {
  if (presencePersistTimer) return;
  presencePersistTimer = setTimeout(() => {
    presencePersistTimer = null;
    try {
      const obj: Record<string, PresenceRecord> = {};
      for (const [id, rec] of presenceUsers.entries()) {
        if (isVerifiedUserId(id)) obj[id] = rec;
      }
      fs.writeFileSync(
        PRESENCE_FILE,
        JSON.stringify({ updatedAt: Date.now(), users: obj }),
        "utf-8"
      );
    } catch {
      // ignore read-only FS errors
    }
  }, 1500);
}

loadPresenceFromDisk();

function computePresenceStats() {
  const now = Date.now();
  const onlineAll = new Set<string>();
  const onlineGuests = new Set<string>();

  for (const meta of presenceActiveStreams.values()) {
    if (meta.userId && isVerifiedUserId(meta.userId)) {
      onlineAll.add(meta.userId);
    } else if (meta.visitorId) {
      const visKey = `vis:h_${meta.visitorId}`;
      onlineAll.add(visKey);
      onlineGuests.add(meta.visitorId);
    }
  }
  for (const [id, rec] of presenceUsers.entries()) {
    if (now - rec.lastSeen <= ONLINE_WINDOW_MS) {
      onlineAll.add(id);
    }
  }
  for (const [gid, ts] of Array.from(guestLastSeen.entries())) {
    if (now - ts <= ONLINE_WINDOW_MS) {
      onlineAll.add(`vis:h_${gid}`);
      onlineGuests.add(gid);
    } else {
      guestLastSeen.delete(gid);
    }
  }

  const baseOffset = Math.max(0, Number(process.env.STATS_BASE_TOTAL_USERS || 0) || 0);
  const totalUsers = Math.max(presenceUsers.size, onlineAll.size) + baseOffset;
  const onlineUsers = onlineAll.size;
  const offlineUsers = Math.max(0, totalUsers - onlineUsers);
  return {
    ok: true as const,
    totalUsers,
    onlineUsers,
    offlineUsers,
    guestOnline: onlineGuests.size,
    updatedAt: now,
  };
}

let lastBroadcastKey = "";

function broadcastPresenceStats(force = false) {
  const stats = computePresenceStats();
  const key = `${stats.totalUsers}:${stats.onlineUsers}:${stats.offlineUsers}:${stats.guestOnline}`;
  if (!force && key === lastBroadcastKey) return stats;
  lastBroadcastKey = key;
  const payload = `data: ${JSON.stringify(stats)}\n\n`;
  for (const streamRes of Array.from(presenceActiveStreams.keys())) {
    try {
      streamRes.write(payload);
    } catch {
      presenceActiveStreams.delete(streamRes);
    }
  }
  return stats;
}

// Periodically expire timed-out users, bound in-memory presence maps, and push real-time updates
const MAX_PRESENCE_ENTRIES = 5000;
setInterval(() => {
  if (presenceUsers.size > MAX_PRESENCE_ENTRIES) {
    const sorted = Array.from(presenceUsers.entries()).sort((a, b) => a[1].lastSeen - b[1].lastSeen);
    const excess = presenceUsers.size - MAX_PRESENCE_ENTRIES;
    for (let i = 0; i < excess; i += 1) presenceUsers.delete(sorted[i][0]);
  }
  if (guestLastSeen.size > MAX_PRESENCE_ENTRIES) {
    const sorted = Array.from(guestLastSeen.entries()).sort((a, b) => a[1] - b[1]);
    const excess = guestLastSeen.size - MAX_PRESENCE_ENTRIES;
    for (let i = 0; i < excess; i += 1) guestLastSeen.delete(sorted[i][0]);
  }
  broadcastPresenceStats(false);
}, 10_000).unref();

function parsePresenceIds(source: Record<string, unknown> | undefined): {
  userId: string;
  visitorId: string;
} {
  const rawUser = String(source?.userId || "").trim().slice(0, 80);
  const rawVisitor = String(source?.visitorId || "").trim().slice(0, 80);
  const anonVisitor = rawVisitor
    ? crypto.createHash("sha256").update(`rk-guest-v1:${rawVisitor}`).digest("hex").slice(0, 16)
    : "";
  return {
    userId: isVerifiedUserId(rawUser) ? anonymizeVerifiedUserId(rawUser) : "",
    visitorId: anonVisitor,
  };
}

function touchPresence(userId: string, visitorId: string) {
  const now = Date.now();
  if (userId) {
    // Once a browser logs in as a verified student, replace its guest slot so it is never double-counted
    if (visitorId) {
      guestLastSeen.delete(visitorId);
      presenceUsers.delete(`vis:h_${visitorId}`);
    }
    const existing = presenceUsers.get(userId);
    if (existing) {
      existing.lastSeen = now;
    } else {
      presenceUsers.set(userId, { firstSeen: now, lastSeen: now });
    }
    schedulePresencePersist();
  } else if (visitorId) {
    // Persist anonymized visitor ID in presenceUsers too so offline users (including PTTC1 users)
    // are NEVER lost from totalUsers when they close the tab!
    guestLastSeen.set(visitorId, now);
    const visKey = `vis:h_${visitorId}`;
    const existing = presenceUsers.get(visKey);
    if (existing) {
      existing.lastSeen = now;
    } else {
      presenceUsers.set(visKey, { firstSeen: now, lastSeen: now });
      schedulePresencePersist();
    }
  }
}

app.get("/api/stats/users", (_req: Request, res: Response) => {
  res.json(computePresenceStats());
});

app.post("/api/stats/heartbeat", (req: Request, res: Response) => {
  const { userId, visitorId } = parsePresenceIds(req.body as Record<string, unknown> | undefined);
  touchPresence(userId, visitorId);
  const stats = broadcastPresenceStats(false);
  res.json(stats);
});

app.post("/api/stats/leave", (req: Request, res: Response) => {
  const { userId, visitorId } = parsePresenceIds(req.body as Record<string, unknown> | undefined);
  if (userId) {
    const existing = presenceUsers.get(userId);
    if (existing) {
      existing.lastSeen = Date.now() - ONLINE_WINDOW_MS - 1000;
    }
    for (const [streamRes, meta] of Array.from(presenceActiveStreams.entries())) {
      if (meta.userId === userId) {
        presenceActiveStreams.delete(streamRes);
      }
    }
  }
  if (visitorId) {
    guestLastSeen.delete(visitorId);
    for (const [streamRes, meta] of Array.from(presenceActiveStreams.entries())) {
      if (!meta.userId && meta.visitorId === visitorId) {
        presenceActiveStreams.delete(streamRes);
      }
    }
  }
  const stats = broadcastPresenceStats(false);
  res.json(stats);
});

app.get("/api/stats/stream", (req: Request, res: Response) => {
  const { userId, visitorId } = parsePresenceIds({
    userId: req.query.userId ?? (String(req.query.id || "").startsWith(VERIFIED_PREFIX) ? req.query.id : ""),
    visitorId: req.query.visitorId ?? (!String(req.query.id || "").startsWith(VERIFIED_PREFIX) ? req.query.id : ""),
  });
  touchPresence(userId, visitorId);

  res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no");
  res.flushHeaders?.();

  presenceActiveStreams.set(res, {
    userId: userId || undefined,
    visitorId: visitorId || undefined,
  });

  // Immediately push current snapshot to this client and notify others if count changed
  const stats = broadcastPresenceStats(false);
  try {
    res.write(`data: ${JSON.stringify(stats)}\n\n`);
  } catch {
    presenceActiveStreams.delete(res);
    return;
  }

  // Keepalive comment every 20s
  const ping = setInterval(() => {
    try {
      res.write(": ping\n\n");
    } catch {
      clearInterval(ping);
      presenceActiveStreams.delete(res);
    }
  }, 20_000);

  req.on("close", () => {
    clearInterval(ping);
    presenceActiveStreams.delete(res);
    if (userId) {
      const stillConnected = Array.from(presenceActiveStreams.values()).some(
        (m) => m.userId === userId
      );
      if (!stillConnected) {
        const rec = presenceUsers.get(userId);
        if (rec) rec.lastSeen = Date.now() - ONLINE_WINDOW_MS - 1000;
      }
    } else if (visitorId) {
      guestLastSeen.delete(visitorId);
    }
    broadcastPresenceStats(false);
  });
});

app.get("/api/lms/catalog", (_req: Request, res: Response) => {
  res.json({
    ok: true,
    count: API_ENDPOINT_CATALOG.length,
    endpoints: API_ENDPOINT_CATALOG,
  });
});

app.get("/api/env/status", (_req: Request, res: Response) => {
  res.json({ ok: true, envStatus: getApiEnvStatus() });
});

app.post("/api/env/load", (_req: Request, res: Response) => {
  const creds = loadApiEnvCredentials();
  res.json({
    ok: true,
    ...creds,
    accessJwt: creds.accessToken ? decodeJwtPayload(creds.accessToken) : null,
    envStatus: getApiEnvStatus(),
  });
});

app.post("/api/env/save", (req: Request, res: Response) => {
  const { accessToken, refreshToken, baseUrl, delayMs } = req.body ?? {};
  try {
    const envStatus = saveApiEnvCredentials({
      accessToken: typeof accessToken === "string" ? accessToken : undefined,
      refreshToken: typeof refreshToken === "string" ? refreshToken : undefined,
      baseUrl: typeof baseUrl === "string" ? baseUrl : undefined,
      delayMs: typeof delayMs === "number" ? delayMs : undefined,
    });
    res.json({ ok: true, envStatus });
  } catch (err: unknown) {
    res.status(500).json({
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    });
  }
});

// ----------------------------------------------------------------------------
// Connectivity Test & Auth Verification / Refresh
// ----------------------------------------------------------------------------

app.get("/api/lms/public-check", async (req: Request, res: Response) => {
  const client = createLmsClient(req);
  const result = await traceCall(
    {
      label: "Public Funnel Check",
      method: "GET",
      endpoint: API_ENDPOINTS.PUBLIC_FUNNEL.COURSES,
    },
    () => client.getPublicFunnelCourses()
  );

  res.status(result.ok ? 200 : 502).json({
    ok: result.ok,
    baseUrl: client.baseUrl,
    courses: result.ok ? result.data : [],
    error: result.ok ? undefined : result.error,
    traces: [result.trace],
  });
});

app.post("/api/auth/verify", async (req: Request, res: Response) => {
  const { accessToken, refreshToken, baseUrl } = req.body ?? {};
  const cleanAccess = stripBearerPrefix(
    typeof accessToken === "string" ? accessToken : getHeaderString(req, "x-lms-access-token")
  );
  const cleanRefresh = stripBearerPrefix(
    typeof refreshToken === "string" ? refreshToken : getHeaderString(req, "x-lms-refresh-token")
  );

  if (!cleanAccess) {
    res.status(400).json({ ok: false, error: "Vui lòng nhập Access Token trước khi xác thực." });
    return;
  }

  const client = createLmsClient(req, {
    accessToken: cleanAccess,
    refreshToken: cleanRefresh,
    baseUrl: typeof baseUrl === "string" ? baseUrl : undefined,
  });

  const jwtInfo = decodeJwtPayload(cleanAccess);
  const result = await traceCall(
    {
      label: "Verify Token (Profile Me)",
      method: "GET",
      endpoint: API_ENDPOINTS.STUDENT.PROFILE_ME,
    },
    () => client.getStudentProfile()
  );

  res.status(result.ok ? 200 : result.status || 502).json({
    ok: result.ok,
    jwtInfo,
    profile: result.ok ? result.data : null,
    error: result.ok ? undefined : result.error,
    traces: [result.trace],
  });
});

app.post("/api/auth/refresh", async (req: Request, res: Response) => {
  const { refreshToken, baseUrl } = req.body ?? {};
  const cleanRefresh = stripBearerPrefix(
    typeof refreshToken === "string" ? refreshToken : getHeaderString(req, "x-lms-refresh-token")
  );

  if (!cleanRefresh) {
    res.status(400).json({ ok: false, error: "Chưa có Refresh Token để làm mới." });
    return;
  }

  const client = createLmsClient(req, {
    accessToken: "",
    refreshToken: cleanRefresh,
    baseUrl: typeof baseUrl === "string" ? baseUrl : undefined,
  });

  const result = await traceCall(
    {
      label: "Refresh Access Token",
      method: "POST",
      endpoint: API_ENDPOINTS.AUTH.REFRESH_TOKEN,
      requestBody: { refreshToken: "***" },
    },
    () =>
      client.requestData<AuthTokenPair>(API_ENDPOINTS.AUTH.REFRESH_TOKEN, {
        method: "POST",
        requireAuth: false,
        body: { refreshToken: cleanRefresh },
      })
  );

  if (!result.ok) {
    res.status(result.status || 502).json({
      ok: false,
      error: result.error,
      traces: [result.trace],
    });
    return;
  }

  res.json({
    ok: true,
    accessToken: result.data?.accessToken ?? "",
    refreshToken: result.data?.refreshToken ?? cleanRefresh,
    jwtInfo: result.data?.accessToken ? decodeJwtPayload(result.data.accessToken) : null,
    traces: [result.trace],
  });
});

// ----------------------------------------------------------------------------
// Courses, Sessions, Lessons & Quizzes Inspection
// ----------------------------------------------------------------------------

const coursesListCache = new Map<
  string,
  { expiresAt: number; courses: ReturnType<typeof normalizeCourses> }
>();
const COURSES_CACHE_TTL_MS = 60_000;

app.get("/api/lms/courses", async (req: Request, res: Response) => {
  const forceRefresh = req.query.refresh === "1" || req.query.refresh === "true";
  const client = createLmsClient(req, { delayMs: 0 });
  if (!client.hasCredentials()) {
    res.status(401).json({ ok: false, error: "Chưa cấu hình Access Token." });
    return;
  }

  const cacheKey = String(req.headers["x-lms-access-token"] || "").slice(-24);
  const cached = !forceRefresh ? coursesListCache.get(cacheKey) : null;
  if (cached && cached.expiresAt > Date.now()) {
    res.json({ ok: true, courses: cached.courses, cached: true, traces: [] });
    return;
  }

  const [coursesCall, roadmapCall] = await Promise.all([
    traceCall(
      {
        label: "List Enrolled Courses",
        method: "GET",
        endpoint: API_ENDPOINTS.STUDENT.COURSES,
      },
      () => client.getStudentCourses()
    ),
    traceCall(
      {
        label: "Learning Path Roadmap",
        method: "GET",
        endpoint: API_ENDPOINTS.STUDENT.LEARNING_PATH_ROADMAP(),
      },
      () => client.getLearningPathRoadmap()
    ),
  ]);

  const traces = [coursesCall.trace, roadmapCall.trace];
  if (!coursesCall.ok && !roadmapCall.ok) {
    res.status(coursesCall.status || 502).json({
      ok: false,
      error: coursesCall.error || roadmapCall.error,
      traces,
    });
    return;
  }

  const courses = normalizeCourses(
    coursesCall.ok ? coursesCall.data : [],
    roadmapCall.ok ? roadmapCall.data : undefined
  );

  coursesListCache.set(cacheKey, {
    expiresAt: Date.now() + COURSES_CACHE_TTL_MS,
    courses,
  });

  res.json({
    ok: true,
    courses,
    traces,
  });
});

app.get("/api/lms/courses/:courseId", async (req: Request, res: Response) => {
  const courseId = String(req.params.courseId);
  const client = createLmsClient(req, { delayMs: 0 });
  if (!client.hasCredentials()) {
    res.status(401).json({ ok: false, error: "Chưa cấu hình Access Token." });
    return;
  }

  // Parallel 2-endpoint fetch (progressDetail + sessionsList) -> ~4x faster than old 4 sequential calls!
  const [progressDetailCall, sessionsListCall] = await Promise.all([
    traceCall(
      {
        label: "Course Progress Detail",
        method: "GET",
        endpoint: API_ENDPOINTS.STUDENT.PROGRESS_COURSE_DETAIL(courseId),
      },
      () => client.getCourseProgressDetail(courseId)
    ),
    traceCall(
      {
        label: "Sessions by Course",
        method: "GET",
        endpoint: API_ENDPOINTS.STUDENT.SESSIONS_BY_COURSE(courseId),
      },
      () => client.getSessionsByCourse(courseId)
    ),
  ]);

  const traces = [progressDetailCall.trace, sessionsListCall.trace];
  const anyOk = progressDetailCall.ok || sessionsListCall.ok;

  if (!anyOk) {
    res.status(progressDetailCall.status || 502).json({
      ok: false,
      error: progressDetailCall.error,
      traces,
    });
    return;
  }

  const sessions = normalizeCourseSessions(courseId, {
    progressDetail: progressDetailCall.ok ? progressDetailCall.data : undefined,
    sessionsList: sessionsListCall.ok ? sessionsListCall.data : undefined,
  });

  const pdCourse =
    progressDetailCall.ok &&
    progressDetailCall.data &&
    typeof progressDetailCall.data === "object" &&
    "course" in (progressDetailCall.data as Record<string, unknown>)
      ? ((progressDetailCall.data as Record<string, unknown>).course as Record<string, unknown>)
      : null;

  res.json({
    ok: true,
    courseId,
    courseMeta: pdCourse
      ? {
          id: typeof pdCourse.id === "string" ? pdCourse.id : courseId,
          name: typeof pdCourse.name === "string" ? pdCourse.name : undefined,
          accessMode: typeof pdCourse.accessMode === "string" ? pdCourse.accessMode : undefined,
          openLearning:
            typeof pdCourse.openLearning === "boolean" ? pdCourse.openLearning : undefined,
        }
      : null,
    sessions,
    progressSummary: null,
    raw: {
      progressDetail: progressDetailCall.ok ? progressDetailCall.data : null,
      sessionsList: sessionsListCall.ok ? sessionsListCall.data : null,
    },
    traces,
  });
});

app.get("/api/lms/sessions/:sessionId", async (req: Request, res: Response) => {
  const sessionId = String(req.params.sessionId);
  const client = createLmsClient(req);
  if (!client.hasCredentials()) {
    res.status(401).json({ ok: false, error: "Chưa cấu hình Access Token." });
    return;
  }

  const [lessonsCall, sessionCall, contentCall] = await Promise.all([
    traceCall(
      {
        label: "Lessons by Session",
        method: "GET",
        endpoint: API_ENDPOINTS.STUDENT.LESSONS_BY_SESSION(sessionId),
      },
      () => client.getLessonsBySession(sessionId)
    ),
    traceCall(
      {
        label: "Session By ID",
        method: "GET",
        endpoint: API_ENDPOINTS.STUDENT.SESSION_BY_ID(sessionId),
      },
      () => client.getSessionById(sessionId)
    ),
    traceCall(
      {
        label: "Session Content",
        method: "GET",
        endpoint: API_ENDPOINTS.STUDENT.SESSION_CONTENT(sessionId),
      },
      () => client.getSessionContent(sessionId)
    ),
  ]);

  const traces = [lessonsCall.trace, sessionCall.trace, contentCall.trace];
  const anyOk = lessonsCall.ok || sessionCall.ok || contentCall.ok;

  if (!anyOk) {
    res.status(lessonsCall.status || 502).json({
      ok: false,
      error: lessonsCall.error,
      traces,
    });
    return;
  }

  const normalized = normalizeSessionDetail(sessionId, {
    session: sessionCall.ok ? sessionCall.data : undefined,
    lessons: lessonsCall.ok ? lessonsCall.data : undefined,
    content: contentCall.ok ? contentCall.data : undefined,
  });

  res.json({
    ok: true,
    sessionId,
    lessons: normalized.lessons,
    practices: normalized.practices,
    raw: {
      session: sessionCall.ok ? sessionCall.data : null,
      lessons: lessonsCall.ok ? lessonsCall.data : null,
      content: contentCall.ok ? contentCall.data : null,
    },
    traces,
  });
});

app.get("/api/lms/lessons/:lessonId", async (req: Request, res: Response) => {
  const lessonId = String(req.params.lessonId);
  const client = createLmsClient(req);
  if (!client.hasCredentials()) {
    res.status(401).json({ ok: false, error: "Chưa cấu hình Access Token." });
    return;
  }

  const studyCall = await traceCall(
    {
      label: "Lesson For Study",
      method: "GET",
      endpoint: API_ENDPOINTS.STUDENT.PROGRESS_LESSON_FOR_STUDY(lessonId),
    },
    () => client.getLessonForStudy(lessonId)
  );

  const detailCall = await traceCall(
    {
      label: "Lesson Detail",
      method: "GET",
      endpoint: API_ENDPOINTS.STUDENT.LESSON_BY_ID(lessonId),
    },
    () => client.getLessonById(lessonId)
  );

  const traces = [studyCall.trace, detailCall.trace];
  if (!studyCall.ok && !detailCall.ok) {
    res.status(studyCall.status || 502).json({
      ok: false,
      error: studyCall.error || detailCall.error,
      traces,
    });
    return;
  }

  const mergedRaw =
    studyCall.ok &&
    detailCall.ok &&
    studyCall.data &&
    detailCall.data &&
    typeof studyCall.data === "object" &&
    typeof detailCall.data === "object"
      ? {
          ...(detailCall.data as Record<string, unknown>),
          ...(studyCall.data as Record<string, unknown>),
        }
      : studyCall.ok
        ? studyCall.data
        : detailCall.ok
          ? detailCall.data
          : null;

  res.json({
    ok: true,
    lessonId,
    lesson: normalizeLesson(mergedRaw),
    raw: {
      study: studyCall.ok ? studyCall.data : null,
      detail: detailCall.ok ? detailCall.data : null,
    },
    traces,
  });
});

app.get("/api/lms/quizzes/:quizId", async (req: Request, res: Response) => {
  const quizId = String(req.params.quizId);
  const client = createLmsClient(req);
  if (!client.hasCredentials()) {
    res.status(401).json({ ok: false, error: "Chưa cấu hình Access Token." });
    return;
  }

  const result = await traceCall(
    {
      label: "Quiz Detail",
      method: "GET",
      endpoint: API_ENDPOINTS.STUDENT.QUIZ_BY_ID(quizId),
    },
    () => client.getQuizById(quizId)
  );

  res.status(result.ok ? 200 : result.status || 502).json({
    ok: result.ok,
    quiz: result.ok ? result.data : null,
    error: result.ok ? undefined : result.error,
    traces: [result.trace],
  });
});

// ----------------------------------------------------------------------------
// AI Quiz Solver Endpoints (Gemini / OpenAI-Compatible / Ollama Local)
// ----------------------------------------------------------------------------

app.post("/api/ai/models", async (req: Request, res: Response) => {
  const aiConfig = req.body?.aiConfig as AiConfig | undefined;
  if (!aiConfig || !aiConfig.provider) {
    res.status(400).json({ ok: false, error: "Thiếu cấu hình AI (aiConfig)." });
    return;
  }
  try {
    const result = await listAiModels(aiConfig);
    res.json(result);
  } catch (err: unknown) {
    res.status(502).json({
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    });
  }
});

app.get("/api/ai/default-status", (_req: Request, res: Response) => {
  res.setHeader("Cache-Control", "no-store, private");
  res.json(getServerDefaultAiStatus());
});

app.post("/api/ai/benchmark-gemini", async (req: Request, res: Response) => {
  const rawKey = String(req.body?.apiKey || "").split(/[\r\n,;]+/)[0]?.trim() || "";
  if (!rawKey) {
    res.status(400).json({ ok: false, error: "Chưa nhập Gemini API Key." });
    return;
  }
  const base = String(req.body?.baseUrl || "https://generativelanguage.googleapis.com/v1beta")
    .trim()
    .replace(/\/+$/, "");
  const models: string[] =
    Array.isArray(req.body?.models) && req.body.models.length > 0
      ? req.body.models.map((m: unknown) => String(m || "").trim()).filter(Boolean).slice(0, 10)
      : [
          "gemini-3.5-flash-lite",
          "gemini-3.1-flash-lite",
          "gemini-3.8-flash",
          "gemini-3.6-flash",
          "gemini-3-flash-preview",
          "gemini-4-hydrogen",
        ];

  const results = await Promise.all(
    models.map(async (m) => {
      const t0 = Date.now();
      try {
        const lower = m.toLowerCase();
        const supportsMinimal =
          lower.includes("flash-lite") || lower === "gemini-3-flash-preview" || lower === "gemini-3-flash";
        const genCfg: Record<string, unknown> = {
          temperature: 0.1,
          maxOutputTokens: supportsMinimal ? 8 : 64,
        };
        if (lower.includes("gemini-3") || lower.includes("gemini-4")) {
          genCfg.thinkingConfig = {
            thinkingLevel: supportsMinimal ? "MINIMAL" : "LOW",
            includeThoughts: false,
          };
        } else if (lower.includes("2.5") && !lower.includes("pro")) {
          genCfg.thinkingConfig = { thinkingBudget: 0 };
        }
        const r = await fetch(
          `${base}/models/${encodeURIComponent(m)}:generateContent?key=${encodeURIComponent(rawKey)}`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              contents: [{ role: "user", parts: [{ text: "OK" }] }],
              generationConfig: genCfg,
            }),
            signal: AbortSignal.timeout(15000),
          }
        );
        const durationMs = Date.now() - t0;
        const d = (await r.json().catch(() => null)) as Record<string, unknown> | null;
        if (!r.ok) {
          const errObj = d?.error as Record<string, unknown> | undefined;
          return {
            model: m,
            ok: false,
            status: r.status,
            durationMs,
            error: String(errObj?.message || `HTTP ${r.status}`).slice(0, 120),
          };
        }
        return { model: m, ok: true, status: r.status, durationMs };
      } catch (err) {
        return {
          model: m,
          ok: false,
          status: 0,
          durationMs: Date.now() - t0,
          error: (err instanceof Error ? err.message : String(err)).slice(0, 120),
        };
      }
    })
  );

  const okSorted = results.filter((x) => x.ok).sort((a, b) => a.durationMs - b.durationMs);
  res.json({
    ok: okSorted.length > 0,
    fastestModel: okSorted[0]?.model ?? null,
    fastestMs: okSorted[0]?.durationMs ?? null,
    results: [...okSorted, ...results.filter((x) => !x.ok)],
  });
});

app.post("/api/ai/benchmark-grok", async (req: Request, res: Response) => {
  const rawKey = String(req.body?.apiKey || "").split(/[\r\n,;]+/)[0]?.trim() || "";
  if (!rawKey) {
    res.status(400).json({ ok: false, error: "Chưa nhập Grok API Key." });
    return;
  }
  const base = String(req.body?.baseUrl || "https://api.x.ai/v1").trim().replace(/\/+$/, "");
  const models: string[] =
    Array.isArray(req.body?.models) && req.body.models.length > 0
      ? req.body.models.map((m: unknown) => String(m || "").trim()).filter(Boolean).slice(0, 10)
      : [
          "grok-4.20-0309-non-reasoning",
          "grok-4.3",
          "grok-4.7",
          "grok-4.6",
          "grok-4.5",
          "grok-4.20-0309-reasoning",
        ];

  const results = await Promise.all(
    models.map(async (m) => {
      const t0 = Date.now();
      try {
        const r = await fetch(`${base}/chat/completions`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${rawKey}`,
          },
          body: JSON.stringify({
            model: m,
            temperature: 0.1,
            max_tokens: 8,
            messages: [{ role: "user", content: "Reply OK" }],
          }),
          signal: AbortSignal.timeout(8000),
        });
        const durationMs = Date.now() - t0;
        const d = (await r.json().catch(() => null)) as Record<string, unknown> | null;
        if (!r.ok) {
          const errObj = d?.error as Record<string, unknown> | undefined;
          return {
            model: m,
            ok: false,
            status: r.status,
            durationMs,
            error: String(errObj?.message || d?.error || `HTTP ${r.status}`).slice(0, 120),
          };
        }
        return { model: m, ok: true, status: r.status, durationMs };
      } catch (err) {
        return {
          model: m,
          ok: false,
          status: 0,
          durationMs: Date.now() - t0,
          error: (err instanceof Error ? err.message : String(err)).slice(0, 120),
        };
      }
    })
  );

  const okSorted = results.filter((x) => x.ok).sort((a, b) => a.durationMs - b.durationMs);
  res.json({
    ok: okSorted.length > 0,
    fastestModel: okSorted[0]?.model ?? null,
    fastestMs: okSorted[0]?.durationMs ?? null,
    results: [...okSorted, ...results.filter((x) => !x.ok)],
  });
});

app.post("/api/ai/benchmark-cerebras", async (req: Request, res: Response) => {
  const rawKey = String(req.body?.apiKey || "").split(/[\r\n,;]+/)[0]?.trim() || "";
  if (!rawKey) {
    res.status(400).json({ ok: false, error: "Chưa nhập Cerebras API Key." });
    return;
  }
  const base = String(req.body?.baseUrl || "https://api.cerebras.ai/v1").trim().replace(/\/+$/, "");
  const models: string[] =
    Array.isArray(req.body?.models) && req.body.models.length > 0
      ? req.body.models.map((m: unknown) => String(m || "").trim()).filter(Boolean).slice(0, 10)
      : ["gpt-oss-120b", "inkling-2-small", "qwen-3.8-27b"];

  const results = await Promise.all(
    models.map(async (m) => {
      const t0 = Date.now();
      try {
        const r = await fetch(`${base}/chat/completions`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${rawKey}`,
          },
          body: JSON.stringify({
            model: m,
            temperature: 0.1,
            max_tokens: 8,
            messages: [{ role: "user", content: "OK" }],
          }),
          signal: AbortSignal.timeout(10000),
        });
        const durationMs = Date.now() - t0;
        const d = (await r.json().catch(() => null)) as Record<string, unknown> | null;
        if (!r.ok) {
          const errObj = d?.error as Record<string, unknown> | undefined;
          return {
            model: m,
            ok: false,
            status: r.status,
            durationMs,
            error: String(errObj?.message || d?.message || `HTTP ${r.status}`).slice(0, 120),
          };
        }
        return { model: m, ok: true, status: r.status, durationMs };
      } catch (err) {
        return {
          model: m,
          ok: false,
          status: 0,
          durationMs: Date.now() - t0,
          error: (err instanceof Error ? err.message : String(err)).slice(0, 120),
        };
      }
    })
  );

  const okSorted = results.filter((x) => x.ok).sort((a, b) => a.durationMs - b.durationMs);
  res.json({
    ok: okSorted.length > 0,
    fastestModel: okSorted[0]?.model ?? null,
    fastestMs: okSorted[0]?.durationMs ?? null,
    results: [...okSorted, ...results.filter((x) => !x.ok)],
  });
});

app.post("/api/ai/test", async (req: Request, res: Response) => {
  const aiConfig = req.body?.aiConfig as AiConfig | undefined;
  if (!aiConfig || !aiConfig.provider) {
    res.status(400).json({ ok: false, error: "Thiếu cấu hình AI (aiConfig)." });
    return;
  }

  try {
    const result = await testAiConnection(aiConfig);
    res.json(result);
  } catch (err: unknown) {
    res.status(502).json({
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    });
  }
});

app.post("/api/ai/solve-quiz", async (req: Request, res: Response) => {
  const { aiConfig, quiz, courseName, lessonName } = req.body ?? {};
  if (!aiConfig || !aiConfig.provider) {
    res.status(400).json({ ok: false, error: "Thiếu cấu hình AI (aiConfig)." });
    return;
  }
  if (!quiz || typeof quiz !== "object") {
    res.status(400).json({ ok: false, error: "Thiếu dữ liệu đề Quiz." });
    return;
  }

  const startedAt = Date.now();
  const id = crypto.randomUUID();
  const timestamp = new Date().toISOString();

  try {
    const solved = await solveQuizWithAi(aiConfig as AiConfig, quiz as QuizInput, {
      courseName: typeof courseName === "string" ? courseName : undefined,
      lessonName: typeof lessonName === "string" ? lessonName : undefined,
    });

    const trace: ApiTraceEntry = {
      id,
      timestamp,
      label: `AI Solve Quiz (${solved.provider}/${solved.usedModel}${solved.fastMode ? " ⚡" : ""}) · ${solved.solvedCount}/${solved.totalQuestions}`,
      method: "POST",
      endpoint: `/api/ai/solve-quiz [${solved.usedModel}]`,
      status: 200,
      ok: solved.missingQuestionIds.length === 0,
      durationMs: solved.durationMs,
      response: {
        usedModel: solved.usedModel,
        attemptedModels: solved.attemptedModels,
        solvedCount: solved.solvedCount,
        totalQuestions: solved.totalQuestions,
        missingQuestionIds: solved.missingQuestionIds,
        missingDetails: solved.missingDetails,
        answers: solved.answers,
        reasons: solved.reasons,
      },
      error:
        solved.missingQuestionIds.length > 0
          ? `AI bỏ sót ${solved.missingQuestionIds.length} câu hỏi.`
          : undefined,
    };

    res.json({
      ok: true,
      ...solved,
      traces: [trace],
    });
  } catch (err: unknown) {
    const isDefaultLimit = err instanceof DefaultAiLimitError;
    const status = isDefaultLimit ? err.status : 502;
    const message = err instanceof Error ? err.message : String(err);
    const trace: ApiTraceEntry = {
      id,
      timestamp,
      label: `AI Solve Quiz (${aiConfig.provider}/${aiConfig.model || "default"})`,
      method: "POST",
      endpoint: `/api/ai/solve-quiz [${aiConfig.provider}]`,
      status,
      ok: false,
      durationMs: Date.now() - startedAt,
      error: message,
    };
    res.status(status).json({
      ok: false,
      ...(isDefaultLimit ? { defaultAiUnavailable: true, code: "DEFAULT_AI_LIMIT" } : {}),
      error: message,
      traces: [trace],
    });
  }
});

// ----------------------------------------------------------------------------
// Single-Step Progress Actions & Raw Endpoint Caller
// ----------------------------------------------------------------------------

app.post("/api/lms/actions/open", async (req: Request, res: Response) => {
  const { lessonId } = req.body ?? {};
  if (!lessonId || typeof lessonId !== "string") {
    res.status(400).json({ ok: false, error: "Thiếu lessonId." });
    return;
  }

  const client = createLmsClient(req);
  const result = await traceCall(
    {
      label: `Open Lesson ${lessonId}`,
      method: "POST",
      endpoint: API_ENDPOINTS.STUDENT.PROGRESS_OPEN_LESSON(lessonId),
    },
    () => client.openLesson(lessonId)
  );

  res.status(result.ok ? 200 : result.status || 502).json({
    ok: result.ok,
    data: result.ok ? result.data : null,
    error: result.ok ? undefined : result.error,
    traces: [result.trace],
  });
});

app.post("/api/lms/actions/video", async (req: Request, res: Response) => {
  const { lessonId, sessionId, courseId, duration, payload } = req.body ?? {};
  if (!lessonId || typeof lessonId !== "string") {
    res.status(400).json({ ok: false, error: "Thiếu lessonId." });
    return;
  }

  const resolvedPayload = interpolatePayload(payload ?? {}, {
    lessonId,
    sessionId,
    courseId,
    duration: typeof duration === "number" ? duration : undefined,
  });

  const client = createLmsClient(req);
  const result = await traceCall(
    {
      label: `Submit Video Progress ${lessonId}`,
      method: "POST",
      endpoint: API_ENDPOINTS.STUDENT.PROGRESS_SUBMIT_VIDEO(lessonId),
      requestBody: resolvedPayload,
    },
    () => client.submitVideoProgress(lessonId, resolvedPayload)
  );

  const videoDone =
    result.ok &&
    result.data &&
    typeof result.data === "object" &&
    Boolean(
      (
        (
          (result.data as Record<string, unknown>).progress as Record<string, unknown> | undefined
        )?.components as Record<string, unknown> | undefined
      )?.video &&
        (
          (
            (
              (result.data as Record<string, unknown>).progress as Record<string, unknown>
            ).components as Record<string, unknown>
          ).video as Record<string, unknown>
        ).done === true
    );

  res.status(result.ok ? 200 : result.status || 502).json({
    ok: result.ok,
    videoDone,
    warning:
      result.ok && !videoDone
        ? "Server trả HTTP 200 nhưng video.done vẫn là false (bài vừa mới mở cần chờ thêm hoặc có câu hỏi trong video)."
        : undefined,
    resolvedPayload,
    data: result.ok ? result.data : null,
    error: result.ok ? undefined : result.error,
    traces: [result.trace],
  });
});

app.post("/api/lms/actions/reading", async (req: Request, res: Response) => {
  const { lessonId, sessionId, courseId, payload } = req.body ?? {};
  if (!lessonId || typeof lessonId !== "string") {
    res.status(400).json({ ok: false, error: "Thiếu lessonId." });
    return;
  }

  const resolvedPayload = interpolatePayload(payload ?? {}, {
    lessonId,
    sessionId,
    courseId,
  });

  const client = createLmsClient(req);
  const result = await traceCall(
    {
      label: `Submit Reading Progress ${lessonId}`,
      method: "POST",
      endpoint: API_ENDPOINTS.STUDENT.PROGRESS_SUBMIT_READING(lessonId),
      requestBody: resolvedPayload,
    },
    () => client.submitReadingProgress(lessonId, resolvedPayload)
  );

  res.status(result.ok ? 200 : result.status || 502).json({
    ok: result.ok,
    resolvedPayload,
    data: result.ok ? result.data : null,
    error: result.ok ? undefined : result.error,
    traces: [result.trace],
  });
});

app.post("/api/lms/actions/quiz", async (req: Request, res: Response) => {
  const { lessonId, sessionId, courseId, quizId, payload } = req.body ?? {};
  if (!lessonId || typeof lessonId !== "string") {
    res.status(400).json({ ok: false, error: "Thiếu lessonId." });
    return;
  }

  const resolvedPayload = interpolatePayload(payload ?? {}, {
    lessonId,
    sessionId,
    courseId,
    quizId,
  });

  const client = createLmsClient(req);
  const result = await traceCall(
    {
      label: `Submit Quiz Progress ${lessonId}`,
      method: "POST",
      endpoint: API_ENDPOINTS.STUDENT.PROGRESS_SUBMIT_QUIZ(lessonId),
      requestBody: resolvedPayload,
    },
    () => client.submitQuizProgress(lessonId, resolvedPayload)
  );

  res.status(result.ok ? 200 : result.status || 502).json({
    ok: result.ok,
    resolvedPayload,
    data: result.ok ? result.data : null,
    error: result.ok ? undefined : result.error,
    traces: [result.trace],
  });
});

app.post("/api/lms/actions/practice", async (req: Request, res: Response) => {
  const { sessionId, practiceId, courseId, payload } = req.body ?? {};
  if (!sessionId || !practiceId) {
    res.status(400).json({ ok: false, error: "Thiếu sessionId hoặc practiceId." });
    return;
  }

  const resolvedPayload = interpolatePayload(payload ?? {}, {
    sessionId: String(sessionId),
    practiceId: String(practiceId),
    courseId,
  });

  const client = createLmsClient(req);
  const result = await traceCall(
    {
      label: `Submit Practice ${practiceId}`,
      method: "POST",
      endpoint: API_ENDPOINTS.STUDENT.PROGRESS_SUBMIT_PRACTICE(
        String(sessionId),
        String(practiceId)
      ),
      requestBody: resolvedPayload,
    },
    () =>
      client.submitPracticeProgress(
        String(sessionId),
        String(practiceId),
        resolvedPayload
      )
  );

  res.status(result.ok ? 200 : result.status || 502).json({
    ok: result.ok,
    resolvedPayload,
    data: result.ok ? result.data : null,
    error: result.ok ? undefined : result.error,
    traces: [result.trace],
  });
});

app.post("/api/lms/actions/ai-quiz-silent", async (req: Request, res: Response) => {
  const { lessonId, sessionId, courseId, courseName, lessonName, quizId: rawQuizId, aiConfig } =
    req.body ?? {};
  if (!lessonId || typeof lessonId !== "string") {
    res.status(400).json({ ok: false, error: "Thiếu lessonId." });
    return;
  }
  if (!aiConfig || !aiConfig.provider) {
    res.status(400).json({ ok: false, error: "Chưa cấu hình AI ở tab AI Quiz." });
    return;
  }

  const client = createLmsClient(req, { delayMs: 80, maxRequests: 100 });
  if (!client.hasCredentials()) {
    res.status(401).json({ ok: false, error: "Chưa cấu hình Access Token." });
    return;
  }

  const traces: ApiTraceEntry[] = [];
  let quizId = typeof rawQuizId === "string" && rawQuizId.trim() ? rawQuizId.trim() : undefined;
  let silentRawReading: Record<string, unknown> | null = null;

  // 1. Fetch study detail if quizId missing or to check if reading is still incomplete
  const studyCall = await traceCall(
    {
      label: `Silent AI Quiz · Study Detail`,
      method: "GET",
      endpoint: API_ENDPOINTS.STUDENT.PROGRESS_LESSON_FOR_STUDY(lessonId),
    },
    () => client.getLessonForStudy(lessonId)
  );
  traces.push(studyCall.trace);
  if (studyCall.ok) {
    const norm = normalizeLesson(studyCall.data, 0, sessionId);
    quizId = norm?.quizId ?? quizId;
    const quizLock = isQuizLockedNow(norm?.quizLockedUntil);
    if (quizLock.locked) {
      res.status(429).json({
        ok: false,
        error: `Quiz đang bị server khóa đến ${quizLock.untilText} (hết lượt làm lại) — chờ hết giờ khóa rồi thử lại.`,
        traces,
      });
      return;
    }
    const studyObj =
      studyCall.data && typeof studyCall.data === "object"
        ? (studyCall.data as Record<string, unknown>)
        : {};
    const rawLesson =
      studyObj.lesson && typeof studyObj.lesson === "object"
        ? (studyObj.lesson as Record<string, unknown>)
        : {};
    silentRawReading =
      rawLesson.reading && typeof rawLesson.reading === "object"
        ? (rawLesson.reading as Record<string, unknown>)
        : null;

    // Auto-pass reading first if reading is required and not done yet!
    if (norm?.hasReading && !norm.readingCompleted) {
      const rawReading = silentRawReading;
      const cs =
        rawLesson.completionSettings && typeof rawLesson.completionSettings === "object"
          ? (rawLesson.completionSettings as Record<string, unknown>)
          : {};
      const readingAiGrading =
        cs.reading && typeof cs.reading === "object"
          ? (cs.reading as Record<string, unknown>).aiGrading !== false
          : true;

      const rRes = await completeLessonReading({
        client,
        lessonId,
        lessonName: lessonName || norm.name,
        sessionId: sessionId || norm.sessionId || "",
        courseId,
        courseName,
        labelPrefix: "Auto-Reading",
        rawReading,
        readingAiGrading,
        durationTime: norm.durationTime ?? 600,
        aiConfig: aiConfig as AiConfig,
        aiReady: true,
        isAborted: () => false,
        onEvent: (ev) => {
          if (ev.trace) traces.push(ev.trace as ApiTraceEntry);
        },
      });
      if (!rRes.done) {
        res.status(400).json({
          ok: false,
          error: "Bài đọc vẫn chưa đạt sau khi AI gửi bài đọc — chưa thể nộp Quiz.",
          traces,
        });
        return;
      }
    }
  }

  if (!quizId) {
    res.status(400).json({ ok: false, error: "Không tìm thấy quizId cho bài học này.", traces });
    return;
  }

  // 2. Fetch quiz questions + reading context in parallel
  const [quizCall, silentReadingContext] = await Promise.all([
    traceCall(
      {
        label: `Silent AI Quiz · Get Quiz`,
        method: "GET",
        endpoint: API_ENDPOINTS.STUDENT.QUIZ_BY_ID(quizId),
      },
      () => client.getQuizById(quizId!)
    ),
    silentRawReading ? extractReadingPlainText(silentRawReading).catch(() => "") : Promise.resolve(""),
  ]);
  traces.push(quizCall.trace);
  if (!quizCall.ok) {
    res.status(quizCall.status || 502).json({ ok: false, error: quizCall.error, traces });
    return;
  }

  // 3. Solve with AI silently (including reading context!)
  const aiStart = Date.now();
  let solved: Awaited<ReturnType<typeof solveQuizWithAi>>;
  try {
    solved = await solveQuizWithAi(aiConfig as AiConfig, quizCall.data as QuizInput, {
      courseName: typeof courseName === "string" ? courseName : undefined,
      lessonName: typeof lessonName === "string" ? lessonName : undefined,
      highAccuracy: true,
      readingContext: silentReadingContext || undefined,
    });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    traces.push({
      id: crypto.randomUUID(),
      timestamp: new Date().toISOString(),
      label: `Silent AI Solve Quiz`,
      method: "POST",
      endpoint: `/api/ai/solve-quiz`,
      status: 502,
      ok: false,
      durationMs: Date.now() - aiStart,
      error: msg,
    });
    res.status(502).json({ ok: false, error: msg, traces });
    return;
  }

  traces.push({
    id: crypto.randomUUID(),
    timestamp: new Date().toISOString(),
    label: `Silent AI Solve (${solved.usedModel}) · ${solved.solvedCount}/${solved.totalQuestions}`,
    method: "POST",
    endpoint: `/api/ai/solve-quiz [${solved.usedModel}]`,
    status: 200,
    ok: solved.missingQuestionIds.length === 0,
    durationMs: solved.durationMs,
    response: {
      usedModel: solved.usedModel,
      solvedCount: solved.solvedCount,
      totalQuestions: solved.totalQuestions,
      missingQuestionIds: solved.missingQuestionIds,
      missingDetails: solved.missingDetails,
    },
  });

  if (solved.missingQuestionIds.length > 0) {
    const detailText = solved.missingDetails?.length
      ? ` [${solved.missingDetails.map((d) => `${d.shortKey}:${d.type}/${d.kind}`).join(", ")}]`
      : "";
    res.status(400).json({
      ok: false,
      error: `AI bỏ sót ${solved.missingQuestionIds.length}/${solved.totalQuestions} câu${detailText} — đã hủy nộp để bảo vệ lượt maxAttempts.`,
      traces,
    });
    return;
  }

  // 4. Submit Quiz immediately
  const submitCall = await traceCall(
    {
      label: `Silent AI Quiz · Submit`,
      method: "POST",
      endpoint: API_ENDPOINTS.STUDENT.PROGRESS_SUBMIT_QUIZ(lessonId),
      requestBody: { answers: solved.answers },
    },
    () => client.submitQuizProgress(lessonId, { answers: solved.answers })
  );
  traces.push(submitCall.trace);

  if (!submitCall.ok) {
    res.status(submitCall.status || 502).json({ ok: false, error: submitCall.error, traces });
    return;
  }

  const dataObj =
    submitCall.data && typeof submitCall.data === "object"
      ? (submitCall.data as Record<string, unknown>)
      : {};
  const resultObj =
    dataObj.result && typeof dataObj.result === "object"
      ? (dataObj.result as Record<string, unknown>)
      : {};

  res.json({
    ok: true,
    usedModel: solved.usedModel,
    score: resultObj.score,
    correctCount: resultObj.correctCount,
    totalCount: resultObj.totalCount,
    passed: resultObj.passed,
    data: submitCall.data,
    traces,
  });
});

app.post("/api/lms/actions/flashcard", async (req: Request, res: Response) => {
  const { deckId, sessionName } = req.body ?? {};
  if (!deckId || typeof deckId !== "string") {
    res.status(400).json({ ok: false, error: "Thiếu flashcardDeckId (deckId)." });
    return;
  }

  const client = createLmsClient(req, { maxRequests: 1000 });
  if (!client.hasCredentials()) {
    res.status(401).json({ ok: false, error: "Chưa cấu hình Access Token." });
    return;
  }

  const result = await completeFlashcardDeck(client, deckId, {
    labelPrefix: typeof sessionName === "string" && sessionName ? sessionName : `Deck ${deckId.slice(-6)}`,
  });

  res.status(result.ok ? 200 : 502).json(result);
});

app.post("/api/lms/courses/:courseId/flashcards-sync", async (req: Request, res: Response) => {
  const courseId = String(req.params.courseId);
  const { includeLocked = false, delayMs = 150 } = req.body ?? {};

  const client = createLmsClient(req, {
    delayMs: typeof delayMs === "number" && delayMs >= 0 ? Math.min(delayMs, 30) : 20,
    maxRequests: 5000,
  });

  if (!client.hasCredentials()) {
    res.status(401).json({ ok: false, error: "Chưa cấu hình Access Token." });
    return;
  }

  res.setHeader("Content-Type", "application/x-ndjson; charset=utf-8");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  res.flushHeaders?.();

  let aborted = false;
  res.on("close", () => {
    if (!res.writableEnded) aborted = true;
  });

  const sendEvent = (event: Record<string, unknown>) => {
    if (!res.writableEnded) res.write(`${JSON.stringify(event)}\n`);
  };

  const startedAt = Date.now();
  const [pdRes, slRes] = await Promise.allSettled([
    client.getCourseProgressDetail(courseId),
    client.getSessionsByCourse(courseId),
  ]);

  const sessions = normalizeCourseSessions(courseId, {
    sessionsList: slRes.status === "fulfilled" ? slRes.value : [],
    progressDetail: pdRes.status === "fulfilled" ? pdRes.value : undefined,
  });

  const targetSessions = sessions.filter(
    (s) => Boolean(s.flashcardDeckId) && (includeLocked || !s.locked)
  );

  sendEvent({
    type: "start",
    courseId,
    totalDecks: targetSessions.length,
  });

  let completedDecks = 0;
  let totalCardsMarked = 0;
  let failedDecks = 0;

  for (let i = 0; i < targetSessions.length && !aborted; i += 1) {
    const s = targetSessions[i];
    const deckId = s.flashcardDeckId!;
    sendEvent({
      type: "status",
      index: i,
      total: targetSessions.length,
      sessionId: s.id,
      message: `[${i + 1}/${targetSessions.length}] Đang unlock Flashcard S${s.position} · ${s.name} (${s.flashcardCardCount ?? "?"} thẻ)...`,
    });

    const fcRes = await completeFlashcardDeck(client, deckId, {
      labelPrefix: `S${s.position} · ${s.name}`,
      isAborted: () => aborted,
    });

    totalCardsMarked += fcRes.markedNow;
    if (fcRes.ok) completedDecks += 1;
    else failedDecks += 1;

    const summaryTrace = fcRes.traces[fcRes.traces.length - 1];
    sendEvent({
      type: "deck-done",
      index: i,
      total: targetSessions.length,
      sessionId: s.id,
      deckId,
      knownAfter: fcRes.knownAfter,
      totalCount: fcRes.totalCount,
      markedNow: fcRes.markedNow,
      alreadyCompleted: fcRes.alreadyCompleted,
      ok: fcRes.ok,
      trace: summaryTrace,
    });
  }

  sendEvent({
    type: "done",
    courseId,
    totalDecks: targetSessions.length,
    completedDecks,
    failedDecks,
    totalCardsMarked,
    aborted,
    durationMs: Date.now() - startedAt,
  });
  res.end();
});

app.post("/api/lms/actions/raw", async (req: Request, res: Response) => {
  const { method = "GET", endpointPath, body, requireAuth = true } = req.body ?? {};
  if (!endpointPath || typeof endpointPath !== "string") {
    res.status(400).json({ ok: false, error: "Thiếu endpointPath (ví dụ: /v1/student/profile/me)." });
    return;
  }

  const allowedMethods: HttpMethod[] = ["GET", "POST", "PUT", "PATCH", "DELETE"];
  const normalizedMethod = String(method).toUpperCase() as HttpMethod;
  if (!allowedMethods.includes(normalizedMethod)) {
    res.status(400).json({ ok: false, error: `HTTP method không hợp lệ: ${method}` });
    return;
  }

  const cleanPath = endpointPath.trim();
  if (!cleanPath.startsWith("/")) {
    res.status(400).json({
      ok: false,
      error: "Chỉ cho phép relative path bắt đầu bằng '/' trên LMS baseUrl.",
    });
    return;
  }

  const client = createLmsClient(req);
  const requestBody =
    normalizedMethod === "GET" || body === undefined ? undefined : body;

  const result = await traceCall(
    {
      label: `Raw ${normalizedMethod} ${cleanPath}`,
      method: normalizedMethod,
      endpoint: cleanPath,
      requestBody,
    },
    () =>
      client.request<unknown>(cleanPath, {
        method: normalizedMethod,
        body: requestBody,
        requireAuth: Boolean(requireAuth),
      })
  );

  res.status(result.ok ? 200 : result.status || 502).json({
    ok: result.ok,
    data: result.ok ? result.data : null,
    error: result.ok ? undefined : result.error,
    traces: [result.trace],
  });
});

// ----------------------------------------------------------------------------
// Sequential Session Unlock Runner (NDJSON Streaming)
// ----------------------------------------------------------------------------

interface UnlockLessonInput {
  id: string;
  name?: string;
  durationTime?: number;
  hasVideo?: boolean;
  hasReading?: boolean;
  hasQuiz?: boolean;
  quizId?: string;
  completed?: boolean;
  videoCompleted?: boolean;
  readingCompleted?: boolean;
  quizCompleted?: boolean;
}

interface UnlockPracticeInput {
  id: string;
  name?: string;
  completed?: boolean;
}

app.post("/api/lms/sessions/:sessionId/unlock-run", async (req: Request, res: Response) => {
  const sessionId = String(req.params.sessionId);
  const {
    courseId,
    courseName,
    flashcardDeckId,
    lessons = [],
    practices = [],
    steps = {},
    skipCompleted = true,
    forceAllLessonSteps = false,
    stopOnError = false,
    delayMs = 50,
    waitForVideoDone = true,
    videoRetryIntervalSec = 5,
    maxVideoWaitSec = 360,
    payloadTemplates = {},
    aiConfig = null,
    useAiForQuiz = false,
  } = req.body ?? {};

  const client = createLmsClient(req, {
    delayMs: typeof delayMs === "number" && delayMs >= 0 ? delayMs : 15,
    maxRequests: 1000,
  });

  if (!client.hasCredentials()) {
    res.status(401).json({ ok: false, error: "Chưa cấu hình Access Token." });
    return;
  }

  res.setHeader("Content-Type", "application/x-ndjson; charset=utf-8");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  res.flushHeaders?.();

  let aborted = false;
  res.on("close", () => {
    if (!res.writableEnded) {
      aborted = true;
    }
  });

  const sendEvent = (event: Record<string, unknown>) => {
    if (res.writableEnded) return;
    res.write(`${JSON.stringify(event)}\n`);
  };

  const runStartedAt = Date.now();
  let succeeded = 0;
  let failed = 0;
  let skipped = 0;
  let executed = 0;

  const lessonList: UnlockLessonInput[] = Array.isArray(lessons) ? lessons : [];
  const practiceList: UnlockPracticeInput[] = Array.isArray(practices) ? practices : [];

  const stepConfig = {
    fetchStudyDetail: steps.fetchStudyDetail !== false,
    openLesson: steps.openLesson !== false,
    submitVideo: steps.submitVideo !== false,
    submitReading: steps.submitReading !== false,
    submitQuiz: Boolean(steps.submitQuiz),
    submitPractice: Boolean(steps.submitPractice),
    submitFlashcard: steps.submitFlashcard !== false,
  };

  sendEvent({
    type: "start",
    sessionId,
    courseId,
    totalLessons: lessonList.length,
    totalPractices: practiceList.length,
    stepConfig,
    timestamp: new Date().toISOString(),
  });

  let shouldStop = false;

  // SPEED BOOST: Pre-open unlocked incomplete lessons in parallel at t=0 so video timers start immediately!
  const preOpenedIds = new Set<string>();
  const openedAtMap = new Map<string, number>();
  if (stepConfig.openLesson && !aborted) {
    const preTargets = lessonList.filter((l) => l?.id && !(skipCompleted && l.completed));
    if (preTargets.length > 0) {
      // Only pre-open the first lesson (or lessons not explicitly marked locked) in parallel
      const unlockedTargets = preTargets.filter((l, idx) => idx === 0 || !(l as unknown as { locked?: boolean }).locked);
      await Promise.all(
        unlockedTargets.map(async (l) => {
          executed += 1;
          const oRes = await traceCall(
            {
              label: `Pre-Open · ${l.name ?? l.id}`,
              method: "POST",
              endpoint: API_ENDPOINTS.STUDENT.PROGRESS_OPEN_LESSON(l.id),
            },
            () => client.openLesson(l.id)
          );
          if (oRes.ok) {
            succeeded += 1;
            preOpenedIds.add(l.id);
            const rawCreatedAt =
              oRes.data && typeof oRes.data === "object" && typeof (oRes.data as Record<string, unknown>).createdAt === "string"
                ? Date.parse(String((oRes.data as Record<string, unknown>).createdAt))
                : NaN;
            openedAtMap.set(l.id, Number.isFinite(rawCreatedAt) ? rawCreatedAt : Date.now());
            sendEvent({
              type: "step",
              action: "open",
              lessonId: l.id,
              lessonName: l.name ?? l.id,
              trace: oRes.trace,
            });
          } else {
            const kind = classifyTranslateError(oRes.status, oRes.error, oRes.trace.messageCode);
            if (kind === "skip_cleanly") {
              skipped += 1;
            } else {
              failed += 1;
              sendEvent({
                type: "step",
                action: "open",
                lessonId: l.id,
                lessonName: l.name ?? l.id,
                trace: oRes.trace,
              });
            }
          }
        })
      );
    }
  }

  // SPEED BOOST: Run session Flashcard Deck IN PARALLEL with lessons!
  const sessionFlashcardPromise =
    stepConfig.submitFlashcard && !aborted
      ? (async () => {
          let resolvedDeckId =
            typeof flashcardDeckId === "string" && flashcardDeckId.trim()
              ? flashcardDeckId.trim()
              : undefined;
          if (!resolvedDeckId) {
            try {
              const sDetail = await client.getSessionById(sessionId);
              resolvedDeckId = extractFlashcardDeckId(sDetail);
            } catch {
              // ignore
            }
          }
          if (resolvedDeckId && !aborted) {
            executed += 1;
            const fcRes = await completeFlashcardDeck(client, resolvedDeckId, {
              labelPrefix: `Flashcard`,
              isAborted: () => aborted,
            });
            if (fcRes.ok) succeeded += 1;
            else {
              failed += 1;
              if (stopOnError) shouldStop = true;
            }
            const summaryTrace = fcRes.traces[fcRes.traces.length - 1];
            if (summaryTrace) {
              sendEvent({
                type: "step",
                action: "flashcard",
                sessionId,
                flashcardDeckId: resolvedDeckId,
                knownCount: fcRes.knownAfter,
                totalCount: fcRes.totalCount,
                trace: summaryTrace,
              });
            }
          }
        })()
      : Promise.resolve();

  const processSessionLesson = async (
    lesson: UnlockLessonInput,
    i: number
  ): Promise<void> => {
    if (!lesson?.id || aborted || shouldStop) return;

    if (skipCompleted && lesson.completed) {
      skipped += 1;
      sendEvent({
        type: "skip",
        lessonId: lesson.id,
        lessonName: lesson.name ?? lesson.id,
        reason: "Bài học đã hoàn thành (skipCompleted=true)",
        index: i,
        total: lessonList.length,
      });
      return;
    }

    // If lesson wasn't pre-opened (e.g. sequentially locked behind previous lesson), open it NOW
    if (stepConfig.openLesson && !preOpenedIds.has(lesson.id) && !aborted && !shouldStop) {
      executed += 1;
      const openRes = await traceCall(
        {
          label: `[${i + 1}/${lessonList.length}] Open · ${lesson.name ?? lesson.id}`,
          method: "POST",
          endpoint: API_ENDPOINTS.STUDENT.PROGRESS_OPEN_LESSON(lesson.id),
        },
        () => client.openLesson(lesson.id)
      );
      if (openRes.ok) {
        succeeded += 1;
        preOpenedIds.add(lesson.id);
        const rawCreatedAt =
          openRes.data && typeof openRes.data === "object" && typeof (openRes.data as Record<string, unknown>).createdAt === "string"
            ? Date.parse(String((openRes.data as Record<string, unknown>).createdAt))
            : NaN;
        openedAtMap.set(lesson.id, Number.isFinite(rawCreatedAt) ? rawCreatedAt : Date.now());
        sendEvent({
          type: "step",
          action: "open",
          lessonId: lesson.id,
          lessonName: lesson.name ?? lesson.id,
          index: i,
          total: lessonList.length,
          trace: openRes.trace,
        });
      } else {
        const kind = classifyTranslateError(
          openRes.status,
          openRes.error,
          openRes.trace.messageCode
        );
        if (kind === "skip_cleanly") {
          skipped += 1;
          sendEvent({
            type: "skip",
            lessonId: lesson.id,
            lessonName: lesson.name ?? lesson.id,
            reason: `Bỏ qua tự động (${openRes.error})`,
            index: i,
            total: lessonList.length,
          });
          return;
        }
        failed += 1;
        if (stopOnError) shouldStop = true;
        sendEvent({
          type: "step",
          action: "open",
          lessonId: lesson.id,
          lessonName: lesson.name ?? lesson.id,
          index: i,
          total: lessonList.length,
          trace: openRes.trace,
        });
      }
    }

    let durationTime = lesson.durationTime;
    let hasVideo = Boolean(lesson.hasVideo);
    let hasReading = Boolean(lesson.hasReading);
    let hasQuiz = Boolean(lesson.hasQuiz);
    let videoCompleted = Boolean(lesson.videoCompleted);
    let readingCompleted = Boolean(lesson.readingCompleted);
    let quizCompleted = Boolean(lesson.quizCompleted);
    let quizId = lesson.quizId;
    let quizLockedUntil: string | undefined;
    let rawReading: Record<string, unknown> | null = null;
    let readingAiGrading = true;
    let videoQuestions: QuizQuestionInput[] = [];
    let existingVideoProgress: Record<string, unknown> | null = null;
    let videoMinWatchPercent = 80;
    let progressCreatedAtMs = openedAtMap.get(lesson.id) ?? Date.now();

    // Step 1: GET /v1/student/progress/lessons/:lessonId
    if (stepConfig.fetchStudyDetail && !aborted && !shouldStop) {
      executed += 1;
      const studyRes = await traceCall(
        {
          label: `[${i + 1}/${lessonList.length}] Study Detail · ${lesson.name ?? lesson.id}`,
          method: "GET",
          endpoint: API_ENDPOINTS.STUDENT.PROGRESS_LESSON_FOR_STUDY(lesson.id),
        },
        () => client.getLessonForStudy(lesson.id)
      );

      if (studyRes.ok) {
        succeeded += 1;
        const studyData =
          studyRes.data && typeof studyRes.data === "object"
            ? (studyRes.data as Record<string, unknown>)
            : {};
        const rawLesson =
          studyData.lesson && typeof studyData.lesson === "object"
            ? (studyData.lesson as Record<string, unknown>)
            : {};
        const rawProg =
          studyData.progress && typeof studyData.progress === "object"
            ? (studyData.progress as Record<string, unknown>)
            : {};
        const rawProgComps =
          rawProg.components && typeof rawProg.components === "object"
            ? (rawProg.components as Record<string, unknown>)
            : {};
        if (rawProgComps.video && typeof rawProgComps.video === "object") {
          existingVideoProgress = rawProgComps.video as Record<string, unknown>;
        }
        if (typeof rawProg.createdAt === "string") {
          const parsed = Date.parse(rawProg.createdAt);
          if (Number.isFinite(parsed)) progressCreatedAtMs = parsed;
        }
        const rawVideo =
          rawLesson.video && typeof rawLesson.video === "object"
            ? (rawLesson.video as Record<string, unknown>)
            : null;
        if (rawVideo && Array.isArray(rawVideo.questions)) {
          videoQuestions = rawVideo.questions as QuizQuestionInput[];
        }
        if (rawLesson.reading && typeof rawLesson.reading === "object") {
          rawReading = rawLesson.reading as Record<string, unknown>;
        }
        const cs =
          rawLesson.completionSettings && typeof rawLesson.completionSettings === "object"
            ? (rawLesson.completionSettings as Record<string, unknown>)
            : {};
        let videoRequired = true;
        let readingRequired = true;
        let quizRequired = true;
        if (cs.video && typeof cs.video === "object") {
          const vObj = cs.video as Record<string, unknown>;
          const mwp = vObj.minWatchPercent;
          if (typeof mwp === "number" && mwp > 0) videoMinWatchPercent = mwp;
          if (vObj.required === false) videoRequired = false;
        }
        if (cs.reading && typeof cs.reading === "object") {
          const rObj = cs.reading as Record<string, unknown>;
          readingAiGrading = rObj.aiGrading !== false;
          if (rObj.required === false) readingRequired = false;
        }
        if (cs.quiz && typeof cs.quiz === "object") {
          if ((cs.quiz as Record<string, unknown>).required === false) quizRequired = false;
        }
        const normalized = normalizeLesson(studyRes.data, i, sessionId);
        if (normalized) {
          durationTime = normalized.durationTime ?? durationTime;
          hasVideo = normalized.hasVideo && videoRequired && normalized.videoRequired !== false;
          hasReading = normalized.hasReading && readingRequired && normalized.readingRequired !== false;
          hasQuiz = normalized.hasQuiz && quizRequired && normalized.quizRequired !== false;
          videoCompleted = normalized.videoCompleted ?? videoCompleted;
          readingCompleted = normalized.readingCompleted ?? readingCompleted;
          quizCompleted = normalized.quizCompleted ?? quizCompleted;
          quizId = normalized.quizId ?? quizId;
          quizLockedUntil = normalized.quizLockedUntil;
          if (skipCompleted && normalized.completed) {
            skipped += 1;
            sendEvent({
              type: "step",
              action: "study",
              lessonId: lesson.id,
              lessonName: lesson.name ?? lesson.id,
              index: i,
              total: lessonList.length,
              trace: studyRes.trace,
            });
            sendEvent({
              type: "skip",
              lessonId: lesson.id,
              lessonName: lesson.name ?? lesson.id,
              reason: "Study detail xác nhận bài học đã COMPLETED",
              index: i,
              total: lessonList.length,
            });
            return;
          }
        }
      } else {
        const kind = classifyTranslateError(
          studyRes.status,
          studyRes.error,
          studyRes.trace.messageCode
        );
        if (kind === "skip_cleanly") {
          skipped += 1;
          sendEvent({
            type: "skip",
            lessonId: lesson.id,
            lessonName: lesson.name ?? lesson.id,
            reason: `Bỏ qua tự động (${studyRes.error})`,
            index: i,
            total: lessonList.length,
          });
          return;
        }
        failed += 1;
        if (stopOnError) shouldStop = true;
      }

      sendEvent({
        type: "step",
        action: "study",
        lessonId: lesson.id,
        lessonName: lesson.name ?? lesson.id,
        index: i,
        total: lessonList.length,
        trace: studyRes.trace,
      });
    }

    const noTypeHint = !hasVideo && !hasReading && !hasQuiz;
    const quizLock = isQuizLockedNow(quizLockedUntil);
    const shouldRunReading =
      stepConfig.submitReading &&
      (forceAllLessonSteps || hasReading || noTypeHint) &&
      !(skipCompleted && readingCompleted && !forceAllLessonSteps) &&
      !aborted &&
      !shouldStop;
    const shouldRunQuiz =
      stepConfig.submitQuiz &&
      (forceAllLessonSteps || hasQuiz) &&
      !(skipCompleted && quizCompleted && !forceAllLessonSteps) &&
      !quizLock.locked &&
      !aborted &&
      !shouldStop;
    const shouldRunVideo =
      stepConfig.submitVideo &&
      (forceAllLessonSteps || hasVideo || noTypeHint) &&
      !(skipCompleted && videoCompleted && !forceAllLessonSteps) &&
      !aborted &&
      !shouldStop;

    if (stepConfig.submitQuiz && hasQuiz && !quizCompleted && quizLock.locked) {
      skipped += 1;
      sendEvent({
        type: "skip",
        lessonId: lesson.id,
        lessonName: lesson.name ?? lesson.id,
        reason: `Quiz đang bị khóa đến ${quizLock.untilText} — bỏ qua`,
        index: i,
        total: lessonList.length,
      });
    }

    // SPEED BOOST: Run Reading + Quiz Chain IN PARALLEL with full Video pipeline (AI Qs + instant Auto-Fix + exact ms 3x wait)!
    const readingPromise = shouldRunReading
      ? completeLessonReading({
          client,
          lessonId: lesson.id,
          lessonName: lesson.name ?? lesson.id,
          sessionId,
          courseId,
          courseName: typeof courseName === "string" ? courseName : undefined,
          labelPrefix: `[${i + 1}/${lessonList.length}]`,
          rawReading,
          readingAiGrading,
          durationTime: durationTime ?? 600,
          progressCreatedAtMs,
          readingTemplate: payloadTemplates.reading,
          aiConfig: (aiConfig as AiConfig | null) ?? null,
          aiReady: Boolean(useAiForQuiz && aiConfig),
          isAborted: () => aborted,
          onEvent: (ev) =>
            sendEvent({
              ...ev,
              index: i,
              total: lessonList.length,
            }),
        }).then((rStats) => {
          executed += rStats.executed;
          succeeded += rStats.succeeded;
          failed += rStats.failed;
          readingCompleted = rStats.done;
        })
      : Promise.resolve();

    const videoFullPromise = shouldRunVideo
      ? completeLessonVideo({
          client,
          lessonId: lesson.id,
          lessonName: lesson.name ?? lesson.id,
          sessionId,
          courseId,
          courseName: typeof courseName === "string" ? courseName : undefined,
          labelPrefix: `[${i + 1}/${lessonList.length}]`,
          durationTime: durationTime ?? 600,
          minWatchPercent: videoMinWatchPercent,
          progressCreatedAtMs,
          videoQuestions,
          existingVideoProgress,
          preSolvedVideoAnswers: null,
          videoTemplate: payloadTemplates.video,
          aiConfig: (aiConfig as AiConfig | null) ?? null,
          aiReady: Boolean(useAiForQuiz && aiConfig),
          waitForVideoDone: waitForVideoDone !== false,
          retryIntervalSec: typeof videoRetryIntervalSec === "number" ? videoRetryIntervalSec : 5,
          maxVideoWaitSec: typeof maxVideoWaitSec === "number" ? maxVideoWaitSec : 360,
          stopOnError: Boolean(stopOnError),
          isAborted: () => aborted,
          onEvent: (ev) =>
            sendEvent({
              ...ev,
              index: i,
              total: lessonList.length,
            }),
        }).then((vRes) => {
          executed += vRes.executed;
          succeeded += vRes.succeeded;
          failed += vRes.failed;
          skipped += vRes.skipped;
          if (vRes.shouldStop) shouldStop = true;
        })
      : Promise.resolve();

    let preSolvedQuiz: Awaited<ReturnType<typeof solveQuizWithAi>> | null = null;
    const quizPreSolvePromise =
      shouldRunQuiz && useAiForQuiz && aiConfig && quizId
        ? (async () => {
            executed += 1;
            const [quizFetchRes, unlockReadingContext] = await Promise.all([
              traceCall(
                {
                  label: `[${i + 1}/${lessonList.length}] Get Quiz · ${lesson.name ?? lesson.id}`,
                  method: "GET",
                  endpoint: API_ENDPOINTS.STUDENT.QUIZ_BY_ID(quizId!),
                },
                () => client.getQuizById(quizId!)
              ),
              rawReading ? extractReadingPlainText(rawReading).catch(() => "") : Promise.resolve(""),
            ]);
            if (quizFetchRes.ok) succeeded += 1;
            else {
              failed += 1;
              if (stopOnError) shouldStop = true;
            }
            sendEvent({
              type: "step",
              action: "quiz-fetch",
              lessonId: lesson.id,
              lessonName: lesson.name ?? lesson.id,
              index: i,
              total: lessonList.length,
              trace: quizFetchRes.trace,
            });
            if (!quizFetchRes.ok || aborted || shouldStop) return;

            executed += 1;
            const aiStartedAt = Date.now();
            let solved: Awaited<ReturnType<typeof solveQuizWithAi>> | null = null;
            let aiError: string | undefined;
            try {
              solved = await solveQuizWithAi(
                aiConfig as AiConfig,
                quizFetchRes.data as QuizInput,
                {
                  courseName: typeof courseName === "string" ? courseName : undefined,
                  lessonName: lesson.name,
                  highAccuracy: true,
                  readingContext: unlockReadingContext || undefined,
                }
              );
            } catch (err: unknown) {
              aiError = err instanceof Error ? err.message : String(err);
            }

            const aiOk = Boolean(solved && solved.missingQuestionIds.length === 0);
            if (aiOk) {
              succeeded += 1;
              preSolvedQuiz = solved;
            } else {
              failed += 1;
              if (stopOnError) shouldStop = true;
            }

            sendEvent({
              type: "step",
              action: "quiz-ai",
              lessonId: lesson.id,
              lessonName: lesson.name ?? lesson.id,
              index: i,
              total: lessonList.length,
              trace: {
                id: crypto.randomUUID(),
                timestamp: new Date().toISOString(),
                label: `[${i + 1}/${lessonList.length}] AI Solve Quiz (${solved?.usedModel ?? (aiConfig as AiConfig).model}) · ${lesson.name ?? lesson.id}`,
                method: "POST",
                endpoint: `/api/ai/solve-quiz [${solved?.usedModel ?? (aiConfig as AiConfig).provider}]`,
                status: aiOk ? 200 : 502,
                ok: aiOk,
                durationMs: Date.now() - aiStartedAt,
                response: solved
                  ? {
                      usedModel: solved.usedModel,
                      attemptedModels: solved.attemptedModels,
                      solvedCount: solved.solvedCount,
                      totalQuestions: solved.totalQuestions,
                      missingQuestionIds: solved.missingQuestionIds,
                      missingDetails: solved.missingDetails,
                      answers: solved.answers,
                      reasons: solved.reasons,
                    }
                  : undefined,
                error:
                  aiError ||
                  (solved && solved.missingQuestionIds.length > 0
                    ? `AI bỏ sót ${solved.missingQuestionIds.length}/${solved.totalQuestions} câu${
                        solved.missingDetails?.length
                          ? ` [${solved.missingDetails.map((d) => `${d.shortKey}:${d.type}/${d.kind}`).join(", ")}]`
                          : ""
                      } — hủy nộp để không tốn lượt maxAttempts.`
                    : undefined),
              },
            });
          })()
        : Promise.resolve();

    const readingAndQuizChain = (async () => {
      await Promise.all([readingPromise, quizPreSolvePromise]);

      // Step 4: Submit Quiz ONLY AFTER Reading has passed
      if (shouldRunQuiz && !aborted && !shouldStop) {
        if (useAiForQuiz && aiConfig && quizId) {
          if (preSolvedQuiz && (!hasReading || readingCompleted)) {
            executed += 1;
            const body = { answers: (preSolvedQuiz as Awaited<ReturnType<typeof solveQuizWithAi>>).answers };
            const quizRes = await traceCall(
              {
                label: `[${i + 1}/${lessonList.length}] Submit AI Quiz · ${lesson.name ?? lesson.id}`,
                method: "POST",
                endpoint: API_ENDPOINTS.STUDENT.PROGRESS_SUBMIT_QUIZ(lesson.id),
                requestBody: body,
              },
              () => client.submitQuizProgress(lesson.id, body)
            );
            if (quizRes.ok) {
              succeeded += 1;
              sendEvent({
                type: "step",
                action: "quiz",
                lessonId: lesson.id,
                lessonName: lesson.name ?? lesson.id,
                index: i,
                total: lessonList.length,
                trace: quizRes.trace,
              });
            } else {
              const kind = classifyTranslateError(
                quizRes.status,
                quizRes.error,
                quizRes.trace.messageCode
              );
              if (kind === "skip_cleanly") {
                skipped += 1;
                sendEvent({
                  type: "skip",
                  lessonId: lesson.id,
                  lessonName: lesson.name ?? lesson.id,
                  reason: `Bỏ qua Quiz (${quizRes.error})`,
                  index: i,
                  total: lessonList.length,
                });
              } else {
                failed += 1;
                if (stopOnError) shouldStop = true;
                sendEvent({
                  type: "step",
                  action: "quiz",
                  lessonId: lesson.id,
                  lessonName: lesson.name ?? lesson.id,
                  index: i,
                  total: lessonList.length,
                  trace: quizRes.trace,
                });
              }
            }
          }
        } else {
          executed += 1;
          const body = interpolatePayload(payloadTemplates.quiz ?? {}, {
            lessonId: lesson.id,
            sessionId,
            courseId,
            quizId,
          });
          const quizRes = await traceCall(
            {
              label: `[${i + 1}/${lessonList.length}] Quiz · ${lesson.name ?? lesson.id}`,
              method: "POST",
              endpoint: API_ENDPOINTS.STUDENT.PROGRESS_SUBMIT_QUIZ(lesson.id),
              requestBody: body,
            },
            () => client.submitQuizProgress(lesson.id, body)
          );
          if (quizRes.ok) succeeded += 1;
          else {
            failed += 1;
            if (stopOnError) shouldStop = true;
          }
          sendEvent({
            type: "step",
            action: "quiz",
            lessonId: lesson.id,
            lessonName: lesson.name ?? lesson.id,
            index: i,
            total: lessonList.length,
            trace: quizRes.trace,
          });
        }
      }
    })();

    await Promise.all([readingAndQuizChain, videoFullPromise]);
  };

  // SPEED BOOST: Run ALL pre-opened unlocked lessons IN PARALLEL at t=0 so every video timer counts down simultaneously!
  const processedSessionLessonIds = new Set<string>();
  const parallelLessonBatch = lessonList
    .map((lesson, i) => ({ lesson, i }))
    .filter(
      ({ lesson }) =>
        lesson?.id &&
        !(skipCompleted && lesson.completed) &&
        (preOpenedIds.has(lesson.id) ||
          (!stepConfig.openLesson && !(lesson as unknown as { locked?: boolean }).locked))
    );

  if (parallelLessonBatch.length > 1 && !aborted && !shouldStop) {
    sendEvent({
      type: "wait",
      message: `⚡ Pre-Open song song ${parallelLessonBatch.length} bài trong buổi — đang chạy đếm giờ ${parallelLessonBatch.length} video cùng lúc!`,
    });
  }

  if (parallelLessonBatch.length > 0 && !aborted && !shouldStop) {
    for (const item of parallelLessonBatch) {
      processedSessionLessonIds.add(item.lesson.id);
    }
    const maxConcurrent = Math.min(3, parallelLessonBatch.length);
    let cursor = 0;
    await Promise.all(
      Array.from({ length: maxConcurrent }, async (_, wIdx) => {
        if (wIdx > 0) await new Promise((r) => setTimeout(r, wIdx * 180));
        while (cursor < parallelLessonBatch.length && !aborted && !shouldStop) {
          const item = parallelLessonBatch[cursor];
          cursor += 1;
          await processSessionLesson(item.lesson, item.i);
        }
      })
    );
  }

  // Sequentially finish any remaining locked lessons that unlock after earlier lessons complete
  for (let i = 0; i < lessonList.length && !aborted && !shouldStop; i += 1) {
    const lesson = lessonList[i];
    if (!lesson?.id || processedSessionLessonIds.has(lesson.id)) continue;
    processedSessionLessonIds.add(lesson.id);
    await processSessionLesson(lesson, i);
  }

  await sessionFlashcardPromise;

  // Practices in session
  if (stepConfig.submitPractice && !aborted && !shouldStop) {
    for (let pIdx = 0; pIdx < practiceList.length && !aborted && !shouldStop; pIdx += 1) {
      const practice = practiceList[pIdx];
      if (!practice?.id) continue;
      if (skipCompleted && practice.completed) {
        skipped += 1;
        sendEvent({
          type: "skip",
          practiceId: practice.id,
          lessonName: practice.name ?? practice.id,
          reason: "Practice đã hoàn thành",
        });
        continue;
      }

      executed += 1;
      const body = interpolatePayload(payloadTemplates.practice ?? {}, {
        sessionId,
        practiceId: practice.id,
        courseId,
      });
      const pracRes = await traceCall(
        {
          label: `Practice · ${practice.name ?? practice.id}`,
          method: "POST",
          endpoint: API_ENDPOINTS.STUDENT.PROGRESS_SUBMIT_PRACTICE(sessionId, practice.id),
          requestBody: body,
        },
        () => client.submitPracticeProgress(sessionId, practice.id, body)
      );
      if (pracRes.ok) succeeded += 1;
      else {
        failed += 1;
        if (stopOnError) shouldStop = true;
      }
      sendEvent({
        type: "step",
        action: "practice",
        practiceId: practice.id,
        lessonName: practice.name ?? practice.id,
        trace: pracRes.trace,
      });
    }
  }

  sendEvent({
    type: "done",
    sessionId,
    executed,
    succeeded,
    failed,
    skipped,
    aborted,
    stoppedOnError: shouldStop,
    durationMs: Date.now() - runStartedAt,
  });

  res.end();
});

// ----------------------------------------------------------------------------
// Full Course Auto-Sync & Sequential Auto-Progress Runner (NDJSON Streaming)
// ----------------------------------------------------------------------------

app.post("/api/lms/courses/:courseId/sync-run", async (req: Request, res: Response) => {
  const courseId = String(req.params.courseId);
  const {
    courseName,
    maxSessions = 0,
    includeCompletedFlashcards = true,
    steps = {},
    waitForVideoDone = true,
    videoRetryIntervalSec = 5,
    maxVideoWaitSec = 360,
    stopOnError = false,
    delayMs = 50,
    payloadTemplates = {},
    aiConfig = null,
    useAiForQuiz = true,
    debugSequential = false,
  } = req.body ?? {};

  const client = createLmsClient(req, {
    delayMs: typeof delayMs === "number" && delayMs >= 0 ? delayMs : 15,
    maxRequests: 5000,
  });

  if (!client.hasCredentials()) {
    res.status(401).json({ ok: false, error: "Chưa cấu hình Access Token." });
    return;
  }

  await runCourseAutoSync(req, res, client, {
    courseId,
    courseName: typeof courseName === "string" ? courseName : undefined,
    maxSessions: typeof maxSessions === "number" ? maxSessions : 0,
    includeCompletedFlashcards: includeCompletedFlashcards !== false,
    steps: {
      openLesson: steps.openLesson !== false,
      submitVideo: steps.submitVideo !== false,
      submitReading: steps.submitReading !== false,
      submitQuiz: steps.submitQuiz !== false,
      submitPractice: Boolean(steps.submitPractice),
      submitFlashcard: steps.submitFlashcard !== false,
    },
    waitForVideoDone: waitForVideoDone !== false,
    videoRetryIntervalSec:
      typeof videoRetryIntervalSec === "number" ? videoRetryIntervalSec : 5,
    maxVideoWaitSec:
      typeof maxVideoWaitSec === "number" ? maxVideoWaitSec : 360,
    stopOnError: Boolean(stopOnError),
    payloadTemplates: payloadTemplates ?? {},
    aiConfig: aiConfig ?? null,
    useAiForQuiz: useAiForQuiz !== false,
    debugSequential: Boolean(debugSequential),
  });
});

// ----------------------------------------------------------------------------
// Multi-Course Parallel Unlock Runner (NDJSON Streaming — overlaps video timers across courses!)
// ----------------------------------------------------------------------------

app.get("/api/lms/telemetry/metrics", (_req: Request, res: Response) => {
  res.json({ ok: true, metrics: globalSyncMetrics.getSnapshot() });
});

app.post("/api/lms/courses/:courseId/shadow-check", async (req: Request, res: Response) => {
  const courseId = String(req.params.courseId || "").trim();
  if (!courseId) {
    res.status(400).json({ ok: false, error: "Thiếu courseId." });
    return;
  }
  const client = createLmsClient(req, { delayMs: 0, maxRequests: 10 });
  if (!client.hasCredentials()) {
    res.status(401).json({ ok: false, error: "Chưa cấu hình Access Token." });
    return;
  }
  const t0 = Date.now();
  try {
    const progressDetail = await client.getCourseProgressDetail(courseId);
    const apiRttMs = Date.now() - t0;
    const clockOffsetMs = client.getServerClockOffsetMs();
    const sessions = normalizeCourseSessions(courseId, {
      sessionsList: [],
      progressDetail,
    });
    let unlockedLessons = 0;
    let videoLessons = 0;
    let readingLessons = 0;
    let quizLessons = 0;
    let flashcardDecks = 0;
    let totalVideoSec = 0;
    for (const s of sessions) {
      if (s.locked || s.completed) continue;
      if (s.flashcardDeckId) flashcardDecks += 1;
      for (const l of s.lessons) {
        if (l.completed || l.locked) continue;
        unlockedLessons += 1;
        if (l.hasVideo && !l.videoCompleted) {
          videoLessons += 1;
          totalVideoSec += l.durationTime ?? 0;
        }
        if (l.hasReading && !l.readingCompleted) readingLessons += 1;
        if (l.hasQuiz && !l.quizCompleted) quizLessons += 1;
      }
    }
    const bottleneck =
      apiRttMs > 450
        ? "network_latency"
        : videoLessons > 0
          ? "server_3x_video_clock"
          : quizLessons > 0
            ? "ai_quiz_inference"
            : "none";
    res.json({
      ok: true,
      courseId,
      apiRttMs,
      serverClockOffsetMs: clockOffsetMs,
      bottleneck,
      unlockedBreakdown: {
        unlockedLessons,
        videoLessons,
        readingLessons,
        quizLessons,
        flashcardDecks,
        estimated3xVideoSumSec: Math.ceil((totalVideoSec * 0.8) / 3),
      },
      metrics: globalSyncMetrics.getSnapshot(),
    });
  } catch (err) {
    res.status(502).json({
      ok: false,
      error: err instanceof Error ? err.message : String(err),
      apiRttMs: Date.now() - t0,
    });
  }
});

app.post("/api/lms/courses/multi-sync-run", async (req: Request, res: Response) => {
  // Optional Internal HMAC Anti-Replay verification (enforced whenever INTERNAL_HMAC_SECRET is configured)
  const hmacSecret = (process.env.INTERNAL_HMAC_SECRET || "").trim();
  if (hmacSecret) {
    const check = globalAntiReplayGuard.verify(hmacSecret, req.method, req.path, {
      timestamp: req.header("x-internal-ts") || undefined,
      nonce: req.header("x-internal-nonce") || undefined,
      signature: req.header("x-internal-sig") || undefined,
    });
    if (!check.ok) {
      res.status(401).json({ ok: false, error: `Internal signature rejected (${check.reason}).` });
      return;
    }
  }
  const {
    courses = [],
    maxSessions = 1,
    includeCompletedFlashcards = true,
    steps = {},
    waitForVideoDone = true,
    videoRetryIntervalSec = 5,
    maxVideoWaitSec = 360,
    stopOnError = false,
    delayMs = 50,
    payloadTemplates = {},
    aiConfig = null,
    useAiForQuiz = true,
    debugSequential = false,
  } = req.body ?? {};

  const targetCourses = Array.isArray(courses)
    ? (courses as Array<{ courseId?: string; courseName?: string }>).filter(
        (c) => typeof c?.courseId === "string" && c.courseId.trim()
      )
    : [];

  if (targetCourses.length === 0) {
    res.status(400).json({ ok: false, error: "Chọn ít nhất 1 khóa học để chạy song song." });
    return;
  }

  const checkClient = createLmsClient(req);
  if (!checkClient.hasCredentials()) {
    res.status(401).json({ ok: false, error: "Chưa cấu hình Access Token." });
    return;
  }

  res.setHeader("Content-Type", "application/x-ndjson; charset=utf-8");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  res.flushHeaders?.();

  let aborted = false;
  res.on("close", () => {
    if (!res.writableEnded) aborted = true;
  });

  const sendEvent = (event: Record<string, unknown>) => {
    if (res.writableEnded) return;
    res.write(`${JSON.stringify(event)}\n`);
  };

  const startedAt = Date.now();
  sendEvent({
    type: "multi-start",
    courses: targetCourses,
    timestamp: new Date().toISOString(),
  });

  // #1 + #2 + Per-Account Isolation: up to 5 concurrent courses sharing this account's AIMD governor!
  const acctHash = hashAccountKey(req.header("x-rikkei-access-token"));
  const sharedGovernor = globalAccountGovernorRegistry.getForAccount(acctHash, {
    initialStaggerMs: 140,
    minStaggerMs: 80,
    maxStaggerMs: 600,
    initialConcurrency: 5,
    minConcurrency: 2,
    maxConcurrency: 6,
  });
  const MAX_PARALLEL_COURSES = Math.min(5, targetCourses.length);
  let courseCursor = 0;
  await Promise.all(
    Array.from({ length: MAX_PARALLEL_COURSES }, async (_, workerIdx) => {
      if (workerIdx > 0) await new Promise((r) => setTimeout(r, workerIdx * 220));
      while (courseCursor < targetCourses.length && !aborted) {
        const tc = targetCourses[courseCursor];
        courseCursor += 1;
        const courseId = tc.courseId!.trim();
        const courseName = typeof tc.courseName === "string" ? tc.courseName : courseId;
        const client = createLmsClient(req, {
          delayMs: typeof delayMs === "number" && delayMs >= 0 ? delayMs : 15,
          maxRequests: 3000,
        });
        try {
          await runCourseAutoSync(
            req,
            res,
            client,
            {
              courseId,
              courseName,
              maxSessions: typeof maxSessions === "number" ? maxSessions : 1,
              includeCompletedFlashcards: includeCompletedFlashcards !== false,
              sharedGovernor,
              steps: {
                openLesson: steps.openLesson !== false,
                submitVideo: steps.submitVideo !== false,
                submitReading: steps.submitReading !== false,
                submitQuiz: steps.submitQuiz !== false,
                submitPractice: Boolean(steps.submitPractice),
                submitFlashcard: steps.submitFlashcard !== false,
              },
              waitForVideoDone: waitForVideoDone !== false,
              videoRetryIntervalSec:
                typeof videoRetryIntervalSec === "number" ? videoRetryIntervalSec : 5,
              maxVideoWaitSec:
                typeof maxVideoWaitSec === "number" ? maxVideoWaitSec : 360,
              stopOnError: Boolean(stopOnError),
              payloadTemplates: payloadTemplates ?? {},
              aiConfig: aiConfig ?? null,
              useAiForQuiz: useAiForQuiz !== false,
            },
            {
              sendEvent: (ev) => sendEvent({ ...ev, courseId, courseName }),
              isAborted: () => aborted,
            }
          );
        } catch (err) {
          sendEvent({
            type: "status",
            courseId,
            courseName,
            message: `[${courseName}] Lỗi: ${err instanceof Error ? err.message : String(err)}`,
          });
        }
      }
    })
  );

  sendEvent({
    type: "multi-done",
    totalCourses: targetCourses.length,
    aborted,
    durationMs: Date.now() - startedAt,
  });
  res.end();
});

// ----------------------------------------------------------------------------
// Class Quiz Sessions (Quiz Đầu Giờ PRE_CLASS / Cuối Giờ POST_CLASS / Retake)
// ----------------------------------------------------------------------------

function extractActiveClasses(rawClasses: unknown[]): Array<{
  classId: string;
  className: string;
  classCode: string;
  status: string;
  courseIds: string[];
}> {
  const out: Array<{
    classId: string;
    className: string;
    classCode: string;
    status: string;
    courseIds: string[];
  }> = [];
  const seen = new Set<string>();
  for (const row of rawClasses) {
    if (!row || typeof row !== "object") continue;
    const r = row as Record<string, unknown>;
    const cls = r.class && typeof r.class === "object" ? (r.class as Record<string, unknown>) : {};
    const classId = String(r.classId ?? cls.id ?? "").trim();
    if (!classId || seen.has(classId)) continue;
    seen.add(classId);
    const courseIds = Array.isArray(cls.courseIds)
      ? cls.courseIds.filter((x): x is string => typeof x === "string")
      : [];
    out.push({
      classId,
      className: String(cls.name ?? classId),
      classCode: String(cls.classCode ?? cls.name ?? classId),
      status: String(r.status ?? ""),
      courseIds,
    });
  }
  return out;
}

// ============================================================================
// Smart "Today's Class & Active Quiz Radar" from Access Token (Timetable + Sessions + Live Quiz)
// ============================================================================
app.get("/api/lms/today-class", async (req: Request, res: Response) => {
  const client = createLmsClient(req, { delayMs: 0, maxRequests: 30 });
  if (!client.hasCredentials()) {
    res.status(401).json({ ok: false, error: "Chưa cấu hình Access Token LMS." });
    return;
  }

  try {
    // Compute Vietnam (UTC+7) day-of-week & date cleanly
    const nowVn = new Date(Date.now() + 7 * 60 * 60 * 1000);
    const jsDay = nowVn.getUTCDay(); // 0=Sun, 1=Mon ... 6=Sat
    const vnIsoDate = nowVn.toISOString().slice(0, 10);
    const dayNames = ["Chủ Nhật", "Thứ 2", "Thứ 3", "Thứ 4", "Thứ 5", "Thứ 6", "Thứ 7"];
    const todayLabel = `${dayNames[jsDay]}, ${String(nowVn.getUTCDate()).padStart(2, "0")}/${String(
      nowVn.getUTCMonth() + 1
    ).padStart(2, "0")}`;

    const [timetables, myClasses] = await Promise.all([
      client.getMyTimetables().catch(() => []),
      client.getMyClasses().catch(() => []),
    ]);

    // Match timetable rows for today (supports both JS 0..6 and VN 2..8 dayOfWeek conventions)
    const todaySlots = timetables.filter((t) => {
      const inRange =
        (!t.startDate || vnIsoDate >= String(t.startDate).slice(0, 10)) &&
        (!t.endDate || vnIsoDate <= String(t.endDate).slice(0, 10));
      if (!inRange) return false;
      const dow = Number(t.dayOfWeek);
      if (dow === jsDay) return true;
      if (jsDay === 0 && (dow === 7 || dow === 8)) return true;
      if (jsDay >= 1 && dow === jsDay + 1) return true;
      return false;
    });

    const isScheduledToday = todaySlots.length > 0;
    const rawTargets = isScheduledToday
      ? todaySlots.slice(0, 3).map((t) => ({
          courseId: t.course?.id || "",
          courseName: t.course?.name || t.class?.name || "Môn học hôm nay",
          classId: t.class?.id || "",
          className: t.class?.name || "",
          timeRange:
            t.startTime && t.endTime ? `${t.startTime.slice(0, 5)} – ${t.endTime.slice(0, 5)}` : null,
          room: t.room || (t.mode === "ONLINE" ? "Online" : ""),
          onlineUrl: t.onlineUrl || null,
          teacherName: t.teacherName || null,
          progressLabel: t.progressLabel || null,
        }))
      : (Array.isArray(myClasses) ? myClasses : [])
          .slice(0, 2)
          .map((c: unknown) => {
            const obj = (c && typeof c === "object" ? c : {}) as Record<string, unknown>;
            const courseObj = (obj.course && typeof obj.course === "object"
              ? obj.course
              : {}) as Record<string, unknown>;
            return {
              courseId: String(courseObj.id ?? obj.courseId ?? ""),
              courseName: String(courseObj.name ?? obj.name ?? "Môn đang học"),
              classId: String(obj.id ?? obj.classId ?? ""),
              className: String(obj.name ?? obj.className ?? ""),
              timeRange: null as string | null,
              room: "",
              onlineUrl: null as string | null,
              teacherName: null as string | null,
              progressLabel: null as string | null,
            };
          })
          .filter((x) => Boolean(x.courseId));

    const enriched = await Promise.all(
      rawTargets.map(async (item) => {
        let latestSession: {
          id: string;
          position: number;
          name: string;
          completed: boolean;
          completedLessons: number;
          totalLessons: number;
        } | null = null;
        let activeQuiz: {
          quizSessionId: string;
          title: string;
          questionCount: number;
        } | null = null;

        const [progRes, quizRes] = await Promise.allSettled([
          item.courseId ? client.getCourseProgressDetail(item.courseId) : Promise.resolve(null),
          item.classId ? client.getCurrentClassQuizSession({ classId: item.classId }) : Promise.resolve(null),
        ]);

        if (progRes.status === "fulfilled" && progRes.value) {
          const sessions = normalizeCourseSessions(item.courseId, {
            sessionsList: [],
            progressDetail: progRes.value,
          });
          // Latest unlocked incomplete session (or highest unlocked session if all completed)
          const unlocked = sessions.filter((s) => !s.locked);
          const latestPending = [...unlocked].reverse().find((s) => !s.completed);
          const pick = latestPending ?? unlocked[unlocked.length - 1] ?? null;
          if (pick) {
            latestSession = {
              id: pick.id,
              position: pick.position,
              name: pick.name,
              completed: Boolean(pick.completed),
              completedLessons: pick.lessons.filter((l) => l.completed).length,
              totalLessons: pick.lessons.length || pick.totalLessons || 0,
            };
          }
        }

        if (quizRes.status === "fulfilled" && quizRes.value && typeof quizRes.value === "object") {
          const qData = quizRes.value as Record<string, unknown>;
          const qObj =
            qData.quiz && typeof qData.quiz === "object"
              ? (qData.quiz as Record<string, unknown>)
              : null;
          const sObj =
            qData.session && typeof qData.session === "object"
              ? (qData.session as Record<string, unknown>)
              : null;
          const qSessId = String(sObj?.id ?? qData.quizSessionId ?? "");
          if (qSessId) {
            activeQuiz = {
              quizSessionId: qSessId,
              title: String(qObj?.title ?? "Quiz Lớp đang mở"),
              questionCount: Array.isArray(qObj?.questions) ? qObj!.questions.length : 0,
            };
          }
        }

        return {
          ...item,
          latestSession,
          activeQuiz,
        };
      })
    );

    res.json({
      ok: true,
      todayLabel,
      isScheduledToday,
      items: enriched,
    });
  } catch (err) {
    res.status(502).json({
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    });
  }
});

app.get("/api/lms/class-quizzes/live", async (req: Request, res: Response) => {
  const client = createLmsClient(req, { delayMs: 0, maxRequests: 200 });
  if (!client.hasCredentials()) {
    res.status(401).json({ ok: false, error: "Chưa cấu hình Access Token LMS." });
    return;
  }

  const classesCall = await traceCall(
    {
      label: "Class Quiz · My Classes",
      method: "GET",
      endpoint: API_ENDPOINTS.STUDENT.STUDENT_CLASSES_MY,
    },
    () => client.getMyClasses()
  );

  const traces: ApiTraceEntry[] = [classesCall.trace];
  if (!classesCall.ok) {
    res.status(classesCall.status || 502).json({
      ok: false,
      error: classesCall.error,
      traces,
    });
    return;
  }

  const classes = extractActiveClasses(classesCall.data);
  const studyingClasses = classes.filter(
    (c) => !c.status || c.status.toUpperCase() === "STUDYING"
  );
  const checkTargets = studyingClasses.length > 0 ? studyingClasses : classes;

  // Check /current with no param + each studying classId in parallel
  const checks = await Promise.allSettled([
    client.getCurrentClassQuizSession(),
    ...checkTargets.map((c) => client.getCurrentClassQuizSession({ classId: c.classId })),
  ]);

  const activeMap = new Map<string, Record<string, unknown>>();
  for (let i = 0; i < checks.length; i += 1) {
    const ch = checks[i];
    if (ch.status !== "fulfilled" || !ch.value || typeof ch.value !== "object") continue;
    const data = ch.value as Record<string, unknown>;
    const sess = data.session && typeof data.session === "object"
      ? (data.session as Record<string, unknown>)
      : null;
    const qsid = typeof sess?.id === "string" ? sess.id : "";
    if (qsid && !activeMap.has(qsid)) {
      const matchedClass = checkTargets.find((c) => c.classId === String(sess?.classId ?? ""));
      activeMap.set(qsid, {
        ...data,
        className: matchedClass?.className ?? String(sess?.classId ?? ""),
      });
    }
  }

  res.json({
    ok: true,
    classes: checkTargets,
    activeQuizzes: Array.from(activeMap.values()),
    checkedAt: new Date().toISOString(),
    traces,
  });
});

const classQuizByCourseCache = new Map<
  string,
  { expiresAt: number; payload: { ok: true; courseId: string; classInfo: unknown; items: unknown[] } }
>();
const CLASS_QUIZ_COURSE_CACHE_TTL_MS = 120_000;

app.get("/api/lms/class-quizzes/by-course/:courseId", async (req: Request, res: Response) => {
  const courseId = String(req.params.courseId);
  const forceRefresh = req.query.refresh === "1" || req.query.refresh === "true";
  const client = createLmsClient(req, { delayMs: 0, maxRequests: 500 });
  if (!client.hasCredentials()) {
    res.status(401).json({ ok: false, error: "Chưa cấu hình Access Token LMS." });
    return;
  }

  const rawAuthToken = String(req.headers["x-lms-access-token"] || "").slice(-24);
  const cacheKey = `${courseId}:${rawAuthToken}`;
  const cached = !forceRefresh ? classQuizByCourseCache.get(cacheKey) : null;
  if (cached && cached.expiresAt > Date.now()) {
    res.json({ ...cached.payload, cached: true, traces: [] });
    return;
  }

  const [clsCall, pdCall, slCall] = await Promise.all([
    traceCall(
      {
        label: "Class Quiz · My Classes",
        method: "GET",
        endpoint: API_ENDPOINTS.STUDENT.STUDENT_CLASSES_MY,
      },
      () => client.getMyClasses()
    ),
    traceCall(
      {
        label: "Class Quiz · Course Progress",
        method: "GET",
        endpoint: API_ENDPOINTS.STUDENT.PROGRESS_COURSE_DETAIL(courseId),
      },
      () => client.getCourseProgressDetail(courseId)
    ),
    traceCall(
      {
        label: "Class Quiz · Sessions",
        method: "GET",
        endpoint: API_ENDPOINTS.STUDENT.SESSIONS_BY_COURSE(courseId),
      },
      () => client.getSessionsByCourse(courseId)
    ),
  ]);

  const traces: ApiTraceEntry[] = [clsCall.trace, pdCall.trace, slCall.trace];
  const classes = clsCall.ok ? extractActiveClasses(clsCall.data) : [];
  const matchedClass =
    classes.find((c) => c.courseIds.includes(courseId)) ?? classes[0] ?? null;

  if (!matchedClass) {
    res.json({
      ok: true,
      courseId,
      classInfo: null,
      items: [],
      traces,
    });
    return;
  }

  const sessions = normalizeCourseSessions(courseId, {
    progressDetail: pdCall.ok ? pdCall.data : undefined,
    sessionsList: slCall.ok ? slCall.data : undefined,
  });

  const targetSessions = sessions.filter((s) => !s.locked);
  const allItems: Array<Record<string, unknown>> = [];
  const BATCH = 24;

  for (let i = 0; i < targetSessions.length; i += BATCH) {
    const slice = targetSessions.slice(i, i + BATCH);
    const batchRes = await Promise.all(
      slice.map(async (s) => {
        try {
          const data = (await client.getClassQuizSessionsBySession(
            matchedClass.classId,
            courseId,
            s.id
          )) as Record<string, unknown> | null;
          const items = Array.isArray(data?.items) ? data!.items : [];
          return items
            .filter((it): it is Record<string, unknown> => Boolean(it && typeof it === "object"))
            .map((it) => ({
              ...it,
              classId: matchedClass.classId,
              className: matchedClass.className,
              courseId,
              sessionId: s.id,
              sessionPosition: s.position,
              sessionName: s.name,
            }));
        } catch {
          return [];
        }
      })
    );
    for (const list of batchRes) {
      allItems.push(...list);
    }
  }

  allItems.sort((a, b) => {
    const aActive = String(a.sessionStatus ?? "").toUpperCase() === "ACTIVE" ? 1 : 0;
    const bActive = String(b.sessionStatus ?? "").toUpperCase() === "ACTIVE" ? 1 : 0;
    if (aActive !== bActive) return bActive - aActive;
    return Number(b.sessionPosition ?? 0) - Number(a.sessionPosition ?? 0);
  });

  const responsePayload = {
    ok: true as const,
    courseId,
    classInfo: matchedClass,
    items: allItems,
  };
  classQuizByCourseCache.set(cacheKey, {
    expiresAt: Date.now() + CLASS_QUIZ_COURSE_CACHE_TTL_MS,
    payload: responsePayload,
  });

  res.json({
    ...responsePayload,
    traces,
  });
});

app.post("/api/lms/class-quizzes/ai-solve-submit", async (req: Request, res: Response) => {
  const {
    classId,
    quizSessionId,
    isRetake = false,
    autoSubmit = true,
    aiConfig,
    courseName,
  } = req.body ?? {};

  if (!quizSessionId || typeof quizSessionId !== "string") {
    res.status(400).json({ ok: false, error: "Thiếu quizSessionId." });
    return;
  }
  if (!aiConfig || !aiConfig.provider) {
    res.status(400).json({ ok: false, error: "Chưa cấu hình AI ở mục Cài Đặt." });
    return;
  }

  const client = createLmsClient(req, { delayMs: 0, maxRequests: 100 });
  if (!client.hasCredentials()) {
    res.status(401).json({ ok: false, error: "Chưa cấu hình Access Token LMS." });
    return;
  }

  const traces: ApiTraceEntry[] = [];
  const startedAt = Date.now();

  // 1. Fetch active quiz session (or start retake if requested)
  const loadCall = await traceCall(
    {
      label: isRetake ? "Class Quiz · Start Retake" : "Class Quiz · Load Active",
      method: isRetake ? "POST" : "GET",
      endpoint: isRetake
        ? API_ENDPOINTS.STUDENT.CLASS_QUIZ_SESSION_RETAKE
        : API_ENDPOINTS.STUDENT.CLASS_QUIZ_SESSION_CURRENT,
    },
    () =>
      isRetake
        ? client.retakeClassQuizSession(quizSessionId)
        : client.getCurrentClassQuizSession({
            classId: typeof classId === "string" ? classId : undefined,
            quizSessionId,
          })
  );
  traces.push(loadCall.trace);

  if (!loadCall.ok || !loadCall.data || typeof loadCall.data !== "object") {
    res.status(loadCall.ok ? 404 : loadCall.status || 502).json({
      ok: false,
      error: loadCall.ok
        ? "Quiz này hiện không còn mở (ACTIVE) hoặc đã hết thời gian."
        : loadCall.error,
      traces,
    });
    return;
  }

  const curData = loadCall.data as Record<string, unknown>;
  const quizObj = curData.quiz && typeof curData.quiz === "object"
    ? (curData.quiz as Record<string, unknown>)
    : null;
  const sessObj = curData.session && typeof curData.session === "object"
    ? (curData.session as Record<string, unknown>)
    : null;
  const resolvedQuizSessionId = String(sessObj?.id ?? quizSessionId);
  const rawQuestions = Array.isArray(quizObj?.questions) ? quizObj!.questions : [];

  if (rawQuestions.length === 0) {
    res.status(400).json({
      ok: false,
      error: "Không tìm thấy câu hỏi nào trong phiên Quiz lớp này.",
      traces,
    });
    return;
  }

  // 2. Mark quiz session as opened (matches Rikkei LMS web flow)
  await client.markClassQuizOpened(resolvedQuizSessionId).catch(() => {});

  // 3. Normalize questions (embed mediaUrl as markdown image so multimodal Gemini inspects images!)
  const quizInput: QuizInput = {
    id: typeof quizObj?.id === "string" ? quizObj.id : resolvedQuizSessionId,
    title: typeof quizObj?.title === "string" ? quizObj.title : "Class Quiz",
    passThreshold: 100,
    maxAttempts: 1,
    questions: rawQuestions
      .filter((q): q is Record<string, unknown> => Boolean(q && typeof q === "object"))
      .map((q) => {
        const baseContent = String(q.content ?? q.question ?? "");
        const mediaUrl = typeof q.mediaUrl === "string" && q.mediaUrl.trim() ? q.mediaUrl.trim() : "";
        const content = mediaUrl ? `${baseContent}\n![media](${mediaUrl})` : baseContent;
        return {
          ...(q as QuizQuestionInput),
          id: String(q.id ?? q._id ?? ""),
          content,
        };
      }),
  };

  // 4. Precision Class Quiz Solver:
  //    (a) Check Verified Anonymous Question-Hash Bank first (0ms verified answers!)
  //    (b) Solve remaining questions with STRONGEST reasoning model (`fastMode: false, highAccuracy: true`)
  //    (c) If ANY question is missing, run targeted Pass 2 ONLY on missing questions!
  const normalizedQuizQuestions = quizInput.questions ?? [];
  const bankMatchedAnswers: QuizAnswerPayload[] = [];
  const remainingQuestions: QuizQuestionInput[] = [];
  for (const q of normalizedQuizQuestions) {
    const bankHit = globalVerifiedQuestionBank.lookup(q);
    if (bankHit) bankMatchedAnswers.push(bankHit);
    else remainingQuestions.push(q);
  }

  let solved: Awaited<ReturnType<typeof solveQuizWithAi>>;
  try {
    if (remainingQuestions.length === 0) {
      solved = {
        usedModel: "Verified-Bank-Cache (0ms)",
        attemptedModels: [],
        solvedCount: bankMatchedAnswers.length,
        totalQuestions: normalizedQuizQuestions.length,
        missingQuestionIds: [],
        answers: bankMatchedAnswers,
        reasons: {},
        durationMs: 0,
      } as unknown as Awaited<ReturnType<typeof solveQuizWithAi>>;
    } else {
      const strongAiConfig: AiConfig = { ...(aiConfig as AiConfig), fastMode: false };
      const pass1 = await solveQuizWithAi(
        strongAiConfig,
        { ...quizInput, questions: remainingQuestions },
        {
          courseName: typeof courseName === "string" ? courseName : undefined,
          lessonName: quizInput.title,
          highAccuracy: true,
        }
      );

      let mergedAnswers = [...bankMatchedAnswers, ...pass1.answers];
      let missingIds = [...pass1.missingQuestionIds];
      let usedModel = pass1.usedModel;
      let totalDurMs = pass1.durationMs ?? 0;
      const mergedReasons = { ...(pass1.reasons ?? {}) };

      // Targeted Pass 2 ONLY for missing questions so we NEVER submit an incomplete Class Quiz!
      if (missingIds.length > 0) {
        const missingSet = new Set(missingIds);
        const retryQs = remainingQuestions.filter((q) => missingSet.has(String(q.id ?? q._id ?? "")));
        if (retryQs.length > 0) {
          try {
            const pass2 = await solveQuizWithAi(
              strongAiConfig,
              { ...quizInput, questions: retryQs },
              {
                courseName: typeof courseName === "string" ? courseName : undefined,
                lessonName: `${quizInput.title} (Bổ sung câu thiếu)`,
                highAccuracy: true,
              }
            );
            const ansMap = new Map(mergedAnswers.map((a) => [a.questionId, a]));
            for (const a2 of pass2.answers) ansMap.set(a2.questionId, a2);
            mergedAnswers = Array.from(ansMap.values());
            missingIds = pass2.missingQuestionIds;
            usedModel = `${usedModel} + ${pass2.usedModel}`;
            totalDurMs += pass2.durationMs ?? 0;
            Object.assign(mergedReasons, pass2.reasons ?? {});
          } catch {
            // Keep Pass 1 answers if Pass 2 fails
          }
        }
      }

      solved = {
        ...pass1,
        usedModel,
        solvedCount: mergedAnswers.length,
        totalQuestions: normalizedQuizQuestions.length,
        missingQuestionIds: missingIds,
        answers: mergedAnswers,
        reasons: mergedReasons,
        durationMs: totalDurMs,
      };
    }
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    res.status(502).json({ ok: false, error: msg, traces });
    return;
  }

  traces.push({
    id: crypto.randomUUID(),
    timestamp: new Date().toISOString(),
    label: `AI Solve Class Quiz (${solved.usedModel}) · ${solved.solvedCount}/${solved.totalQuestions}`,
    method: "POST",
    endpoint: `/api/lms/class-quizzes/ai-solve-submit [${solved.usedModel}]`,
    status: 200,
    ok: solved.missingQuestionIds.length === 0,
    durationMs: solved.durationMs,
    response: {
      usedModel: solved.usedModel,
      solvedCount: solved.solvedCount,
      totalQuestions: solved.totalQuestions,
      missingQuestionIds: solved.missingQuestionIds,
    },
  });

  // Preserve ALL question answer formats (single/multi choice, ordering, fill-in-blank, matching, text)
  const submitAnswers = solved.answers.map((a) => ({
    questionId: a.questionId,
    selectedOptionIds: a.selectedOptionIds ?? [],
    ...(a.orderedBlockIds?.length ? { orderedBlockIds: a.orderedBlockIds } : {}),
    ...(a.blankAnswers?.length ? { blankAnswers: a.blankAnswers } : {}),
    ...(a.matchedPairs?.length ? { matchedPairs: a.matchedPairs } : {}),
    ...(a.textAnswer ? { textAnswer: a.textAnswer } : {}),
  }));

  const submitPayload = {
    quizSessionId: resolvedQuizSessionId,
    answers: submitAnswers,
  };

  // Always save Draft first so answers are safely persisted even if network drops before Submit!
  await client.saveClassQuizDraft(submitPayload).catch(() => {});

  // HARD SAFETY GUARD: NEVER burn a 1-attempt live Class Quiz if AI still missed questions!
  if (!autoSubmit || solved.missingQuestionIds.length > 0) {
    res.json({
      ok: true,
      submitted: false,
      draftSaved: true,
      warning:
        solved.missingQuestionIds.length > 0
          ? `Đã lưu nháp an toàn (chưa nộp) vì AI còn thiếu ${solved.missingQuestionIds.length}/${solved.totalQuestions} câu — tránh mất lượt làm Quiz Lớp.`
          : undefined,
      quizSessionId: resolvedQuizSessionId,
      quizTitle: quizInput.title,
      usedModel: solved.usedModel,
      solvedCount: solved.solvedCount,
      totalQuestions: solved.totalQuestions,
      missingQuestionIds: solved.missingQuestionIds,
      answers: submitAnswers,
      reasons: solved.reasons,
      durationMs: Date.now() - startedAt,
      traces,
    });
    return;
  }

  // 5. Submit directly to POST /v1/student/class-quiz-sessions/submit
  const submitCall = await traceCall(
    {
      label: `Class Quiz · Submit (${submitAnswers.length} câu)`,
      method: "POST",
      endpoint: API_ENDPOINTS.STUDENT.CLASS_QUIZ_SESSION_SUBMIT,
      requestBody: submitPayload,
    },
    () => client.submitClassQuizSession(submitPayload)
  );
  traces.push(submitCall.trace);

  if (!submitCall.ok) {
    res.status(submitCall.status || 502).json({
      ok: false,
      error: submitCall.error,
      usedModel: solved.usedModel,
      solvedCount: solved.solvedCount,
      totalQuestions: solved.totalQuestions,
      traces,
    });
    return;
  }

  res.json({
    ok: true,
    submitted: true,
    quizSessionId: resolvedQuizSessionId,
    quizTitle: quizInput.title,
    usedModel: solved.usedModel,
    solvedCount: solved.solvedCount,
    totalQuestions: solved.totalQuestions,
    missingQuestionIds: solved.missingQuestionIds,
    result: submitCall.data,
    durationMs: Date.now() - startedAt,
    traces,
  });
});

// ----------------------------------------------------------------------------
// LMS Homework Viewer, AI Solution Solver (with AI-0 / 0đ Striker) & GitHub PAT Pusher
// ----------------------------------------------------------------------------

const sessionHomeworkCache = new Map<
  string,
  { expiresAt: number; payload: Record<string, unknown> }
>();
const SESSION_HOMEWORK_CACHE_TTL_MS = 60_000;

app.get("/api/lms/sessions/:sessionId/homeworks", async (req: Request, res: Response) => {
  const sessionId = String(req.params.sessionId);
  const forceRefresh = req.query.refresh === "1" || req.query.refresh === "true";
  const client = createLmsClient(req, { delayMs: 0 });
  if (!client.hasCredentials()) {
    res.status(401).json({ ok: false, error: "Chưa cấu hình Access Token." });
    return;
  }

  const rawAuthToken = String(req.headers["x-lms-access-token"] || "").slice(-24);
  const cacheKey = `${sessionId}:${rawAuthToken}`;
  const cached = !forceRefresh ? sessionHomeworkCache.get(cacheKey) : null;
  if (cached && cached.expiresAt > Date.now()) {
    res.json({ ...cached.payload, cached: true, traces: [] });
    return;
  }

  const [hwCall, subsCall, orderOptCall, reviewsCall] = await Promise.all([
    traceCall(
      {
        label: `Homework Session ${sessionId.slice(-6)}`,
        method: "GET",
        endpoint: API_ENDPOINTS.STUDENT.HOMEWORK_BY_SESSION(sessionId),
      },
      () => client.getHomeworkBySession(sessionId)
    ),
    traceCall(
      {
        label: `Homework Submissions ${sessionId.slice(-6)}`,
        method: "GET",
        endpoint: API_ENDPOINTS.STUDENT.HOMEWORK_SUBMISSIONS(sessionId),
      },
      () => client.getHomeworkSubmissions(sessionId)
    ),
    traceCall(
      {
        label: `Homework Order Options ${sessionId.slice(-6)}`,
        method: "GET",
        endpoint: API_ENDPOINTS.STUDENT.HOMEWORK_ORDER_OPTIONS(sessionId),
      },
      () => client.getHomeworkOrderOptions(sessionId)
    ),
    traceCall(
      {
        label: `Teacher Reviews ${sessionId.slice(-6)}`,
        method: "GET",
        endpoint: API_ENDPOINTS.STUDENT.HOMEWORK_TEACHER_REVIEWS(sessionId),
      },
      () => client.getHomeworkTeacherReviews(sessionId)
    ),
  ]);

  const traces = [hwCall.trace, subsCall.trace, orderOptCall.trace, reviewsCall.trace];
  if (!hwCall.ok) {
    res.status(hwCall.status || 502).json({
      ok: false,
      error: hwCall.error,
      traces,
    });
    return;
  }

  const rawData =
    hwCall.data && typeof hwCall.data === "object"
      ? (hwCall.data as Record<string, unknown>)
      : {};
  const rawItems = Array.isArray(rawData.items) ? rawData.items : [];
  const submissions = subsCall.ok && Array.isArray(subsCall.data) ? subsCall.data : [];

  // Enrich every homework item with FULL details (complete description, images, attachments)
  // via GET /v1/student/homework/:homeworkId using the user's LMS token in parallel!
  const enrichedItems = await Promise.all(
    rawItems
      .filter((x): x is Record<string, unknown> => Boolean(x && typeof x === "object"))
      .map(async (item) => {
        const hwId = String(item.id ?? item._id ?? "");
        let detail: Record<string, unknown> | null = null;
        if (hwId) {
          try {
            const d = await client.getHomeworkById(hwId);
            if (d && typeof d === "object") {
              detail = d as Record<string, unknown>;
            }
          } catch {
            // Keep summary item if detail fetch fails
          }
        }
        const merged: Record<string, unknown> = detail ? { ...item, ...detail } : { ...item };
        const sumDesc = typeof item.description === "string" ? item.description : "";
        const detDesc = typeof detail?.description === "string" ? detail.description : "";
        const detContent = typeof detail?.content === "string" ? detail.content : "";
        const description =
          detDesc.length >= sumDesc.length && detDesc.length >= detContent.length
            ? detDesc
            : detContent.length >= sumDesc.length
              ? detContent
              : sumDesc;

        const attachments = Array.isArray(merged.attachments)
          ? merged.attachments
          : Array.isArray(merged.images)
            ? merged.images
            : [];
        const sanitized = sanitizeHomeworkDescription(description);
        const starterUrls = extractGithubStarterUrls(
          `${description}\n${JSON.stringify(attachments)}`
        );
        return {
          ...merged,
          id: hwId,
          description,
          attachments,
          sanitized,
          starterUrls,
        };
      })
  );
  const items = enrichedItems;

  const orderData =
    orderOptCall.ok && orderOptCall.data && typeof orderOptCall.data === "object"
      ? (orderOptCall.data as Record<string, unknown>)
      : null;

  // Normalize teacher reviews from flexible API shapes
  const rawReviewPayload = reviewsCall.ok ? reviewsCall.data : null;
  const rawReviewList: unknown[] = Array.isArray(rawReviewPayload)
    ? rawReviewPayload
    : rawReviewPayload && typeof rawReviewPayload === "object"
      ? Array.isArray((rawReviewPayload as Record<string, unknown>).items)
        ? ((rawReviewPayload as Record<string, unknown>).items as unknown[])
        : Array.isArray((rawReviewPayload as Record<string, unknown>).reviews)
          ? ((rawReviewPayload as Record<string, unknown>).reviews as unknown[])
          : Array.isArray((rawReviewPayload as Record<string, unknown>).data)
            ? ((rawReviewPayload as Record<string, unknown>).data as unknown[])
            : [rawReviewPayload]
      : [];

  const teacherReviews = rawReviewList
    .filter((x): x is Record<string, unknown> => Boolean(x && typeof x === "object"))
    .map((r, idx) => {
      const teacherObj =
        (r.teacher && typeof r.teacher === "object" ? (r.teacher as Record<string, unknown>) : null) ||
        (r.reviewer && typeof r.reviewer === "object" ? (r.reviewer as Record<string, unknown>) : null);
      const comment = String(
        r.comment ?? r.teacherNote ?? r.note ?? r.feedback ?? r.review ?? r.content ?? r.message ?? ""
      ).trim();
      const reviewerName = String(
        r.teacherName ??
          r.reviewerName ??
          teacherObj?.fullName ??
          teacherObj?.name ??
          "Giảng viên"
      ).trim();
      const rawScore = r.score ?? r.grade ?? r.point;
      return {
        id: String(r.id ?? r._id ?? `rev-${idx}`),
        homeworkId: r.homeworkId ? String(r.homeworkId) : r.assignmentId ? String(r.assignmentId) : undefined,
        homeworkTitle: typeof r.homeworkTitle === "string" ? r.homeworkTitle : typeof r.title === "string" ? r.title : undefined,
        reviewerName,
        comment,
        score: typeof rawScore === "number" || typeof rawScore === "string" ? rawScore : undefined,
        status: typeof r.status === "string" ? r.status : undefined,
        createdAt:
          typeof r.reviewedAt === "string"
            ? r.reviewedAt
            : typeof r.updatedAt === "string"
              ? r.updatedAt
              : typeof r.createdAt === "string"
                ? r.createdAt
                : undefined,
      };
    })
    .filter((r) => Boolean(r.comment || r.score !== undefined || r.status));

  const responsePayload = {
    ok: true,
    sessionId,
    items,
    progress: rawData.progress ?? null,
    canOrder: Boolean(rawData.canOrder),
    sessionResult: rawData.sessionResult ?? null,
    defaultDueAt: typeof rawData.defaultDueAt === "string" ? rawData.defaultDueAt : null,
    submissions,
    teacherReviews,
    orderOptions: orderData && Array.isArray(orderData.items) ? orderData.items : [],
  };

  sessionHomeworkCache.set(cacheKey, {
    expiresAt: Date.now() + SESSION_HOMEWORK_CACHE_TTL_MS,
    payload: responsePayload,
  });

  res.json({
    ...responsePayload,
    traces,
  });
});

// ----------------------------------------------------------------------------
// Course Slides & Class Learning Resources
// ----------------------------------------------------------------------------

app.get("/api/lms/courses/:courseId/resources", async (req: Request, res: Response) => {
  const courseId = String(req.params.courseId);
  const client = createLmsClient(req, { delayMs: 0, maxRequests: 100 });
  if (!client.hasCredentials()) {
    res.status(401).json({ ok: false, error: "Chưa cấu hình Access Token." });
    return;
  }

  const [slidesCall, classesCall] = await Promise.all([
    traceCall(
      {
        label: `Session Slides ${courseId.slice(-6)}`,
        method: "GET",
        endpoint: API_ENDPOINTS.STUDENT.COURSE_SESSION_SLIDES(courseId),
      },
      () => client.getCourseSessionSlides(courseId)
    ),
    traceCall(
      {
        label: "My Classes (Resources)",
        method: "GET",
        endpoint: "/v1/student/student-classes/my-classes",
      },
      () => client.getMyClasses()
    ),
  ]);

  const traces = [slidesCall.trace, classesCall.trace];

  // Find matching class for this course
  let matchedClassId = "";
  let matchedClassName = "";
  if (classesCall.ok && Array.isArray(classesCall.data)) {
    for (const rawCls of classesCall.data) {
      if (!rawCls || typeof rawCls !== "object") continue;
      const c = rawCls as Record<string, unknown>;
      const cid = String(c.id ?? c._id ?? c.classId ?? "");
      const cname = String(c.name ?? c.className ?? c.code ?? "");
      const cList = Array.isArray(c.courses) ? c.courses : Array.isArray(c.subjects) ? c.subjects : [];
      const hasMatch =
        String(c.courseId ?? "") === courseId ||
        cList.some((x) => {
          if (typeof x === "string") return x === courseId;
          if (x && typeof x === "object") {
            const xo = x as Record<string, unknown>;
            return String(xo.id ?? xo._id ?? xo.courseId ?? "") === courseId;
          }
          return false;
        });
      if (hasMatch && cid) {
        matchedClassId = cid;
        matchedClassName = cname;
        break;
      }
    }
  }

  let rawResources: unknown[] = [];
  if (matchedClassId) {
    const resCall = await traceCall(
      {
        label: `Class Resources ${matchedClassId.slice(-6)}`,
        method: "GET",
        endpoint: API_ENDPOINTS.STUDENT.CLASS_LEARNING_RESOURCES(matchedClassId),
      },
      () => client.getClassLearningResources(matchedClassId, { courseId })
    );
    traces.push(resCall.trace);
    if (resCall.ok && Array.isArray(resCall.data)) {
      rawResources = resCall.data;
    }
  }

  type ResourceItem = {
    id: string;
    sessionId?: string;
    sessionPosition?: number;
    sessionName?: string;
    title: string;
    url: string;
    fileType?: string;
    source: "slide" | "resource";
    description?: string;
  };

  const items: ResourceItem[] = [];
  const seenUrls = new Set<string>();

  const pushItem = (item: ResourceItem) => {
    const url = item.url.trim();
    if (!url || seenUrls.has(url)) return;
    seenUrls.add(url);
    items.push({ ...item, url });
  };

  const rawSlides = slidesCall.ok && Array.isArray(slidesCall.data) ? slidesCall.data : [];
  for (let i = 0; i < rawSlides.length; i++) {
    const entry = rawSlides[i];
    if (!entry || typeof entry !== "object") continue;
    const obj = entry as Record<string, unknown>;
    const sessionId = obj.sessionId ? String(obj.sessionId) : obj.id ? String(obj.id) : undefined;
    const sessionPos =
      typeof obj.position === "number"
        ? obj.position
        : typeof obj.sessionPosition === "number"
          ? obj.sessionPosition
          : undefined;
    const sessionName =
      typeof obj.sessionName === "string"
        ? obj.sessionName
        : typeof obj.name === "string"
          ? obj.name
          : undefined;

    // Direct slide url on entry
    const directUrl = String(
      obj.slideUrl ?? obj.fileUrl ?? obj.url ?? obj.link ?? obj.pdfUrl ?? obj.attachmentUrl ?? ""
    ).trim();
    if (directUrl) {
      pushItem({
        id: String(obj.id ?? obj._id ?? `slide-${i}`),
        sessionId,
        sessionPosition: sessionPos,
        sessionName,
        title: String(obj.title ?? obj.slideTitle ?? obj.fileName ?? sessionName ?? `Slide #${i + 1}`),
        url: directUrl,
        fileType: typeof obj.fileType === "string" ? obj.fileType : typeof obj.type === "string" ? obj.type : "SLIDE",
        source: "slide",
        description: typeof obj.description === "string" ? obj.description : undefined,
      });
    }

    // Nested slides/attachments arrays
    const nested = [
      ...(Array.isArray(obj.slides) ? obj.slides : []),
      ...(Array.isArray(obj.attachments) ? obj.attachments : []),
      ...(Array.isArray(obj.files) ? obj.files : []),
    ];
    nested.forEach((sub, j) => {
      if (typeof sub === "string" && sub.startsWith("http")) {
        pushItem({
          id: `slide-${i}-${j}`,
          sessionId,
          sessionPosition: sessionPos,
          sessionName,
          title: sessionName ? `${sessionName} — Slide ${j + 1}` : `Slide ${j + 1}`,
          url: sub,
          fileType: "SLIDE",
          source: "slide",
        });
      } else if (sub && typeof sub === "object") {
        const so = sub as Record<string, unknown>;
        const u = String(so.url ?? so.fileUrl ?? so.slideUrl ?? so.link ?? "").trim();
        if (u) {
          pushItem({
            id: String(so.id ?? so._id ?? `slide-${i}-${j}`),
            sessionId,
            sessionPosition: sessionPos,
            sessionName,
            title: String(so.title ?? so.name ?? so.fileName ?? (sessionName ? `${sessionName} — Slide ${j + 1}` : `Slide ${j + 1}`)),
            url: u,
            fileType: typeof so.fileType === "string" ? so.fileType : typeof so.type === "string" ? so.type : "SLIDE",
            source: "slide",
          });
        }
      }
    });
  }

  for (let i = 0; i < rawResources.length; i++) {
    const entry = rawResources[i];
    if (!entry || typeof entry !== "object") continue;
    const obj = entry as Record<string, unknown>;
    const url = String(
      obj.url ?? obj.fileUrl ?? obj.resourceUrl ?? obj.link ?? obj.attachmentUrl ?? ""
    ).trim();
    if (!url) continue;
    pushItem({
      id: String(obj.id ?? obj._id ?? `res-${i}`),
      sessionId: obj.sessionId ? String(obj.sessionId) : undefined,
      sessionPosition: typeof obj.sessionPosition === "number" ? obj.sessionPosition : undefined,
      sessionName: typeof obj.sessionName === "string" ? obj.sessionName : undefined,
      title: String(obj.title ?? obj.name ?? obj.fileName ?? `Tài liệu #${i + 1}`),
      url,
      fileType: typeof obj.fileType === "string" ? obj.fileType : typeof obj.type === "string" ? obj.type : "RESOURCE",
      source: "resource",
      description: typeof obj.description === "string" ? obj.description : undefined,
    });
  }

  res.json({
    ok: true,
    courseId,
    classId: matchedClassId || null,
    className: matchedClassName || null,
    items,
    traces,
  });
});

// ----------------------------------------------------------------------------
// Global Search (Ctrl+K) across sessions & lessons
// ----------------------------------------------------------------------------

app.get("/api/lms/search", async (req: Request, res: Response) => {
  const q = String(req.query.q ?? "").trim();
  const limit = Math.min(30, Math.max(1, Number(req.query.limit) || 15));
  if (!q) {
    res.json({ ok: true, query: "", sessions: [], lessons: [], traces: [] });
    return;
  }

  const client = createLmsClient(req, { delayMs: 0, maxRequests: 20 });
  if (!client.hasCredentials()) {
    res.status(401).json({ ok: false, error: "Chưa cấu hình Access Token." });
    return;
  }

  const searchCall = await traceCall(
    {
      label: `Search "${q.slice(0, 24)}"`,
      method: "GET",
      endpoint: API_ENDPOINTS.STUDENT.SEARCH(q, limit),
    },
    () => client.searchStudentContent(q, limit)
  );

  if (!searchCall.ok) {
    res.status(searchCall.status || 502).json({
      ok: false,
      error: searchCall.error || "Tìm kiếm thất bại.",
      traces: [searchCall.trace],
    });
    return;
  }

  const sessions = (searchCall.data.sessions || [])
    .filter((x): x is Record<string, unknown> => Boolean(x && typeof x === "object"))
    .map((s) => {
      const courseObj =
        s.course && typeof s.course === "object" ? (s.course as Record<string, unknown>) : null;
      return {
        id: String(s.id ?? s._id ?? ""),
        name: String(s.name ?? s.title ?? "Buổi học"),
        position: typeof s.position === "number" ? s.position : undefined,
        courseId: String(s.courseId ?? courseObj?.id ?? courseObj?._id ?? ""),
        courseName: String(s.courseName ?? courseObj?.name ?? courseObj?.title ?? ""),
      };
    })
    .filter((s) => Boolean(s.id));

  const lessons = (searchCall.data.lessons || [])
    .filter((x): x is Record<string, unknown> => Boolean(x && typeof x === "object"))
    .map((l) => {
      const sessionObj =
        l.session && typeof l.session === "object" ? (l.session as Record<string, unknown>) : null;
      const courseObj =
        l.course && typeof l.course === "object" ? (l.course as Record<string, unknown>) : null;
      return {
        id: String(l.id ?? l._id ?? ""),
        name: String(l.name ?? l.title ?? "Bài học"),
        position: typeof l.position === "number" ? l.position : undefined,
        sessionId: String(l.sessionId ?? sessionObj?.id ?? sessionObj?._id ?? ""),
        sessionName: String(l.sessionName ?? sessionObj?.name ?? sessionObj?.title ?? ""),
        courseId: String(l.courseId ?? sessionObj?.courseId ?? courseObj?.id ?? courseObj?._id ?? ""),
        courseName: String(l.courseName ?? courseObj?.name ?? courseObj?.title ?? ""),
      };
    })
    .filter((l) => Boolean(l.id));

  res.json({
    ok: true,
    query: q,
    sessions,
    lessons,
    traces: [searchCall.trace],
  });
});

const homeworkScanCache = new Map<
  string,
  { expiresAt: number; payload: { ok: true; courseId: string; sessionsWithHomework: unknown[] } }
>();
const HOMEWORK_SCAN_CACHE_TTL_MS = 120_000;

const handleHomeworkScan = async (req: Request, res: Response) => {
  const startedAt = Date.now();
  const courseId = String(req.params.courseId);
  const forceRefresh =
    req.query.refresh === "1" ||
    req.query.refresh === "true" ||
    Boolean((req.body as Record<string, unknown> | undefined)?.refresh);
  const client = createLmsClient(req, { delayMs: 0, maxRequests: 500 });
  if (!client.hasCredentials()) {
    res.status(401).json({ ok: false, error: "Chưa cấu hình Access Token." });
    return;
  }

  const rawAuthToken = String(req.headers["x-lms-access-token"] || "").slice(-24);
  const cacheKey = `${courseId}:${rawAuthToken}`;
  const cached = !forceRefresh ? homeworkScanCache.get(cacheKey) : null;
  if (cached && cached.expiresAt > Date.now()) {
    res.json({ ...cached.payload, cached: true, durationMs: Date.now() - startedAt, traces: [] });
    return;
  }

  const bodySessions = Array.isArray((req.body as Record<string, unknown> | undefined)?.sessions)
    ? ((req.body as { sessions: Array<{ id?: string; name?: string; position?: number }> }).sessions)
        .filter((s) => s && typeof s.id === "string" && s.id.trim())
        .map((s) => ({
          id: String(s.id).trim(),
          name: String(s.name ?? ""),
          position: Number(s.position) || 0,
        }))
    : [];

  let candidateSessions: Array<{ id: string; name: string; position: number }> = bodySessions;
  const traces: ApiTraceEntry[] = [];

  if (candidateSessions.length === 0) {
    const [pdCall, slCall] = await Promise.all([
      traceCall(
        {
          label: "HW Scan · Progress Detail",
          method: "GET",
          endpoint: API_ENDPOINTS.STUDENT.PROGRESS_COURSE_DETAIL(courseId),
        },
        () => client.getCourseProgressDetail(courseId)
      ),
      traceCall(
        {
          label: "HW Scan · Sessions",
          method: "GET",
          endpoint: API_ENDPOINTS.STUDENT.SESSIONS_BY_COURSE(courseId),
        },
        () => client.getSessionsByCourse(courseId)
      ),
    ]);
    traces.push(pdCall.trace, slCall.trace);
    const sessions = normalizeCourseSessions(courseId, {
      progressDetail: pdCall.ok ? pdCall.data : undefined,
      sessionsList: slCall.ok ? slCall.data : undefined,
    });
    candidateSessions = sessions
      .filter((s) => !s.locked)
      .map((s) => ({ id: s.id, name: s.name, position: s.position }));
  }

  // Controlled concurrency (6 workers) with 6.5s per-session timeout so Rikkei API never throttles/drops all sessions at once
  const withTimeout = <T,>(p: Promise<T>, ms: number): Promise<T | null> =>
    Promise.race([p, new Promise<null>((resolve) => setTimeout(() => resolve(null), ms))]);

  const classifyItemStatus = (
    raw: Record<string, unknown>,
    sessionStatus: string | null
  ): "passed" | "failed" | "submitted" | "unsubmitted" => {
    const comp =
      raw.completion && typeof raw.completion === "object"
        ? (raw.completion as Record<string, unknown>)
        : null;
    const subCount = Number(raw.submissionCount ?? 0);
    const hasUrl = Boolean(comp && typeof comp.githubUrl === "string" && comp.githubUrl.trim());
    const submitted = subCount > 0 || hasUrl;
    const decision = String(comp?.aiDecision ?? comp?.status ?? "").trim().toUpperCase();

    if (decision === "PASS" || decision === "PASSED") return "passed";
    if (
      decision &&
      /(?:FAIL|REJECT|INCOMPLETE|REVISION|NOT_PASS|ERROR)/.test(decision)
    ) {
      return "failed";
    }
    if (submitted) {
      const srUp = (sessionStatus || "").toUpperCase();
      if (srUp === "PASS" || srUp === "PASSED" || srUp === "COMPLETED") return "passed";
      if (srUp === "FAIL" || srUp === "FAILED" || srUp === "INCOMPLETE") return "failed";
      return "submitted";
    }
    return "unsubmitted";
  };

  const settled: Array<Record<string, unknown> | null> = new Array(candidateSessions.length).fill(null);
  let cursor = 0;
  const workerCount = Math.min(6, Math.max(1, candidateSessions.length));

  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (cursor < candidateSessions.length) {
        const idx = cursor;
        cursor += 1;
        const s = candidateSessions[idx];
        try {
          const data = (await withTimeout(client.getHomeworkBySession(s.id), 6500)) as Record<
            string,
            unknown
          > | null;
          if (!data || typeof data !== "object") continue;
          const rawItems = Array.isArray(data.items)
            ? (data.items as Array<Record<string, unknown>>)
            : [];
          const prog =
            data.progress && typeof data.progress === "object"
              ? (data.progress as Record<string, unknown>)
              : {};
          const sr =
            data.sessionResult && typeof data.sessionResult === "object"
              ? (data.sessionResult as Record<string, unknown>)
              : null;
          const sessionResultStatus = typeof sr?.status === "string" ? sr.status : null;
          const totalCount =
            typeof prog.totalCount === "number" && prog.totalCount > 0
              ? prog.totalCount
              : rawItems.length;
          if (totalCount === 0 && !data.canOrder) continue;

          let passedCount = 0;
          let failedCount = 0;
          let pendingCount = 0;
          let unsubmittedCount = 0;

          const itemsSummary = rawItems.map((it, i) => {
            const st = classifyItemStatus(it, sessionResultStatus);
            if (st === "passed") passedCount += 1;
            else if (st === "failed") failedCount += 1;
            else if (st === "submitted") pendingCount += 1;
            else unsubmittedCount += 1;

            const comp =
              it.completion && typeof it.completion === "object"
                ? (it.completion as Record<string, unknown>)
                : null;
            return {
              id: String(it.id ?? it._id ?? `hw-${i}`),
              title: String(it.title ?? `Bài ${i + 1}`),
              position: typeof it.position === "number" ? it.position : i + 1,
              difficultyLevel: typeof it.difficultyLevel === "string" ? it.difficultyLevel : undefined,
              status: st,
              submittedCount: Number(it.submissionCount ?? (st === "unsubmitted" ? 0 : 1)),
              maxSubmissions: Number(it.maxSubmissions ?? 2),
              aiScore: typeof comp?.aiScore === "number" ? comp.aiScore : undefined,
              aiMaxScore: typeof comp?.aiMaxScore === "number" ? comp.aiMaxScore : undefined,
            };
          });

          const submittedFromItems = passedCount + failedCount + pendingCount;
          const submittedCount =
            rawItems.length > 0
              ? submittedFromItems
              : typeof prog.submittedCount === "number"
                ? prog.submittedCount
                : 0;
          if (rawItems.length === 0) {
            unsubmittedCount = Math.max(0, totalCount - submittedCount);
            pendingCount = submittedCount;
          }

          settled[idx] = {
            sessionId: s.id,
            sessionName: s.name,
            position: s.position,
            totalCount,
            submittedCount,
            passedCount,
            failedCount,
            pendingCount,
            unsubmittedCount,
            progressPct:
              totalCount > 0
                ? Math.round((submittedCount / totalCount) * 100)
                : typeof prog.progressPct === "number"
                  ? prog.progressPct
                  : 0,
            canOrder: Boolean(data.canOrder),
            defaultDueAt: typeof data.defaultDueAt === "string" ? data.defaultDueAt : null,
            closed: Boolean(sr?.closedAt),
            sessionResultStatus,
            itemsSummary,
          };
        } catch {
          // skip failed session
        }
      }
    })
  );

  const results = settled
    .filter((r): r is NonNullable<typeof r> => Boolean(r))
    .sort((a, b) => Number(a.position) - Number(b.position));

  const responsePayload = {
    ok: true as const,
    courseId,
    sessionsWithHomework: results,
    durationMs: Date.now() - startedAt,
  };
  // Never poison cache with an empty scan (e.g., temporary network hiccup)
  if (results.length > 0) {
    homeworkScanCache.set(cacheKey, {
      expiresAt: Date.now() + HOMEWORK_SCAN_CACHE_TTL_MS,
      payload: responsePayload,
    });
  }

  res.json({
    ...responsePayload,
    traces,
  });
};

app.get("/api/lms/courses/:courseId/homeworks-scan", handleHomeworkScan);
app.post("/api/lms/courses/:courseId/homeworks-scan", handleHomeworkScan);

app.post("/api/lms/homework/submit", async (req: Request, res: Response) => {
  const { sessionId, homeworkId, githubUrl, branch = "main" } = req.body ?? {};
  if (!sessionId || !homeworkId || !githubUrl) {
    res.status(400).json({
      ok: false,
      error: "Thiếu sessionId, homeworkId hoặc githubUrl để nộp bài tập.",
    });
    return;
  }

  const cleanUrl = String(githubUrl).trim();
  if (!/^https?:\/\//i.test(cleanUrl)) {
    res.status(400).json({
      ok: false,
      error: "Đường dẫn bài làm phải bắt đầu bằng https:// hoặc http://",
    });
    return;
  }

  const client = createLmsClient(req);
  if (!client.hasCredentials()) {
    res.status(401).json({ ok: false, error: "Chưa cấu hình Access Token LMS." });
    return;
  }

  // Exact verified Rikkei LMS DTO: { sessionId, homeworkId, githubUrl, branch: "main" }
  const payload = {
    sessionId: String(sessionId),
    homeworkId: String(homeworkId),
    githubUrl: cleanUrl,
    branch: typeof branch === "string" && branch.trim() ? branch.trim() : "main",
  };

  const result = await traceCall(
    {
      label: `Submit Homework ${String(homeworkId).slice(-6)}`,
      method: "POST",
      endpoint: API_ENDPOINTS.STUDENT.HOMEWORK_SUBMIT,
      requestBody: payload,
    },
    () => client.submitHomework(payload)
  );

  res.status(result.ok ? 200 : result.status || 502).json({
    ok: result.ok,
    data: result.ok ? result.data : null,
    error: result.ok ? undefined : result.error,
    traces: [result.trace],
  });
});

app.post("/api/lms/homework/order", async (req: Request, res: Response) => {
  const { sessionId, homeworkId } = req.body ?? {};
  if (!sessionId || !homeworkId) {
    res.status(400).json({ ok: false, error: "Thiếu sessionId hoặc homeworkId." });
    return;
  }

  const client = createLmsClient(req);
  if (!client.hasCredentials()) {
    res.status(401).json({ ok: false, error: "Chưa cấu hình Access Token LMS." });
    return;
  }

  const payload = { sessionId: String(sessionId), homeworkId: String(homeworkId) };
  const result = await traceCall(
    {
      label: `Order Homework ${String(homeworkId).slice(-6)}`,
      method: "POST",
      endpoint: API_ENDPOINTS.STUDENT.HOMEWORK_ORDER,
      requestBody: payload,
    },
    () => client.orderHomework(payload)
  );

  res.status(result.ok ? 200 : result.status || 502).json({
    ok: result.ok,
    data: result.ok ? result.data : null,
    error: result.ok ? undefined : result.error,
    traces: [result.trace],
  });
});

app.post("/api/github/test-copilot", async (req: Request, res: Response) => {
  const token = String(req.body?.token ?? getHeaderString(req, "x-github-token") ?? "").trim();
  if (!token) {
    res.status(400).json({ ok: false, error: "Chưa nhập GitHub Copilot / Models Token." });
    return;
  }
  const result = await testGithubCopilotToken(token);
  res.status(result.ok ? 200 : 502).json(result);
});

app.post("/api/ai/code-complete", async (req: Request, res: Response) => {
  const { aiConfig, filePath, language, prefix, suffix, homeworkHint, githubToken, engine } =
    req.body ?? {};
  const ghTok =
    typeof githubToken === "string" && githubToken.trim()
      ? githubToken.trim()
      : getHeaderString(req, "x-github-token");
  if ((!aiConfig || !aiConfig.provider) && !ghTok) {
    res.status(400).json({ ok: false, error: "Chưa cấu hình AI Key hoặc GitHub Token." });
    return;
  }

  const ac = new AbortController();
  const onClose = () => {
    if (!res.writableEnded) ac.abort();
  };
  res.on("close", onClose);

  try {
    const result = await completeCodeWithAi(aiConfig as AiConfig | undefined, {
      filePath: typeof filePath === "string" ? filePath : "main.py",
      language: typeof language === "string" ? language : "plaintext",
      prefix: typeof prefix === "string" ? prefix : "",
      suffix: typeof suffix === "string" ? suffix : "",
      homeworkHint: typeof homeworkHint === "string" ? homeworkHint : undefined,
      githubToken: ghTok || undefined,
      engine: engine === "github" || engine === "ai" ? engine : "auto",
      signal: ac.signal,
    });
    if (!res.writableEnded) res.json({ ok: true, ...result });
  } catch (err) {
    if (ac.signal.aborted || res.writableEnded) return;
    res.status(502).json({
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    });
  } finally {
    res.off("close", onClose);
  }
});

app.post("/api/ai/inline-edit", async (req: Request, res: Response) => {
  const {
    aiConfig,
    filePath,
    language,
    selectedCode,
    instruction,
    surroundingContext,
    githubToken,
    engine,
  } = req.body ?? {};
  const ghTok =
    typeof githubToken === "string" && githubToken.trim()
      ? githubToken.trim()
      : getHeaderString(req, "x-github-token");
  if ((!aiConfig || !aiConfig.provider) && !ghTok) {
    res.status(400).json({ ok: false, error: "Chưa cấu hình AI Key hoặc GitHub Token." });
    return;
  }
  if (typeof selectedCode !== "string" || typeof instruction !== "string" || !instruction.trim()) {
    res.status(400).json({ ok: false, error: "Thiếu đoạn code hoặc yêu cầu chỉnh sửa." });
    return;
  }
  try {
    const result = await inlineEditCodeWithAi(aiConfig as AiConfig | undefined, {
      filePath: typeof filePath === "string" ? filePath : "main.py",
      language: typeof language === "string" ? language : "plaintext",
      selectedCode,
      instruction,
      surroundingContext:
        typeof surroundingContext === "string" ? surroundingContext : undefined,
      githubToken: ghTok || undefined,
      engine: engine === "github" || engine === "ai" ? engine : "auto",
    });
    res.json({ ok: true, ...result });
  } catch (err) {
    res.status(502).json({
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    });
  }
});

/**
 * Strict allowlist environment for running user/student code subprocesses.
 * NEVER leaks server secrets (CF_API_TOKEN, BACKEND_URL, LMS tokens, etc.) from process.env!
 */
function buildSafeRunnerEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const safe: NodeJS.ProcessEnv = {
    PATH: process.env.PATH || "/usr/local/bin:/usr/bin:/bin",
    LANG: process.env.LANG || "en_US.UTF-8",
    PYTHONIOENCODING: "utf-8",
    PYTHONUTF8: "1",
    NODE_ENV: "sandbox",
  };
  const allowedKeys =
    process.platform === "win32"
      ? ["SYSTEMROOT", "COMSPEC", "WINDIR", "TMP", "TEMP", "TMPDIR", "PATHEXT", "LOCALAPPDATA", "USERPROFILE", "HOMEDRIVE", "HOMEPATH"]
      : ["TMP", "TEMP", "TMPDIR"];
  for (const key of allowedKeys) {
    if (process.env[key]) safe[key] = process.env[key];
  }
  return { ...safe, ...extra };
}

/** Spawn a process with piped stdin, hard timeout, and capped output for Universal Runner */
function spawnWithStdin(
  cmd: string,
  args: string[],
  opts: { cwd: string; stdin?: string; timeoutMs?: number; env?: NodeJS.ProcessEnv }
): Promise<{ exitCode: number; stdout: string; stderr: string; timedOut: boolean; spawnError?: string }> {
  return new Promise((resolve) => {
    const MAX_OUT = 100_000;
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let finished = false;

    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(cmd, args, {
        cwd: opts.cwd,
        env: opts.env ?? buildSafeRunnerEnv(),
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (err) {
      resolve({
        exitCode: 1,
        stdout: "",
        stderr: err instanceof Error ? err.message : String(err),
        timedOut: false,
        spawnError: err instanceof Error ? err.message : String(err),
      });
      return;
    }

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
    }, opts.timeoutMs ?? 8000);

    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdout.length < MAX_OUT) {
        stdout += chunk.toString("utf-8").slice(0, MAX_OUT - stdout.length);
      }
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderr.length < MAX_OUT) {
        stderr += chunk.toString("utf-8").slice(0, MAX_OUT - stderr.length);
      }
    });

    child.on("error", (err) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      resolve({
        exitCode: 127,
        stdout,
        stderr: stderr || err.message,
        timedOut: false,
        spawnError: err.message,
      });
    });

    child.on("close", (code) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      resolve({
        exitCode: typeof code === "number" ? code : timedOut ? 124 : 1,
        stdout,
        stderr: timedOut ? `${stderr}\n[Timeout] Chương trình chạy quá ${(opts.timeoutMs ?? 8000) / 1000}s nên đã dừng tự động.`.trim() : stderr,
        timedOut,
      });
    });

    try {
      if (opts.stdin !== undefined) {
        child.stdin?.write(opts.stdin);
      }
      child.stdin?.end();
    } catch {
      // ignore EPIPE if process exited immediately
    }
  });
}

app.post("/api/homework/run-code", async (req: Request, res: Response) => {
  const { files, entryFile, stdin } = req.body ?? {};
  if (!Array.isArray(files) || files.length === 0) {
    res.status(400).json({ ok: false, error: "Chưa có tệp code nào để chạy." });
    return;
  }

  const startedAt = Date.now();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rk-uni-run-"));

  try {
    const writtenPaths: string[] = [];
    for (const raw of (files as Array<{ path?: string; content?: string }>).slice(0, 30)) {
      const rel = String(raw?.path ?? "")
        .replace(/\\/g, "/")
        .replace(/^\/+/, "");
      if (!rel || rel.includes("..") || path.isAbsolute(rel)) continue;
      const full = path.resolve(tmpDir, rel);
      if (!full.startsWith(tmpDir)) continue;
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, String(raw?.content ?? ""), "utf-8");
      writtenPaths.push(rel);
    }

    const cleanEntry = String(entryFile ?? "")
      .replace(/\\/g, "/")
      .replace(/^\/+/, "");
    const target =
      (cleanEntry && writtenPaths.includes(cleanEntry) ? cleanEntry : null) ||
      writtenPaths[0];
    if (!target) {
      res.status(400).json({ ok: false, error: "Không tìm thấy tệp cần chạy." });
      return;
    }

    const targetAbs = path.resolve(tmpDir, target);
    const targetDir = path.dirname(targetAbs);
    const targetBase = path.basename(targetAbs);
    const ext = path.extname(target).toLowerCase();
    const stdinText = typeof stdin === "string" ? stdin : "";
    const baseEnv = buildSafeRunnerEnv({
      PYTHONPATH: targetDir === tmpDir ? tmpDir : `${targetDir}${path.delimiter}${tmpDir}`,
    });

    let runner = ext.replace(".", "") || "unknown";
    let result: { exitCode: number; stdout: string; stderr: string; timedOut: boolean; spawnError?: string };

    if (ext === ".py") {
      runner = "python3";
      result = await spawnWithStdin(PYTHON_BIN, ["-X", "utf8", targetBase], {
        cwd: targetDir,
        stdin: stdinText,
        timeoutMs: 8000,
        env: baseEnv,
      });
    } else if (ext === ".js" || ext === ".mjs" || ext === ".cjs") {
      runner = "node";
      result = await spawnWithStdin(process.execPath, [targetBase], {
        cwd: targetDir,
        stdin: stdinText,
        timeoutMs: 8000,
        env: baseEnv,
      });
    } else if (ext === ".ts" || ext === ".tsx") {
      runner = "tsx";
      const localTsx = path.resolve(
        SERVER_DIR,
        "../node_modules/tsx/dist/cli.mjs"
      );
      if (fs.existsSync(localTsx)) {
        result = await spawnWithStdin(process.execPath, [localTsx, target], {
          cwd: tmpDir,
          stdin: stdinText,
          timeoutMs: 10000,
        });
      } else {
        result = await spawnWithStdin(
          process.platform === "win32" ? "npx.cmd" : "npx",
          ["tsx", target],
          { cwd: tmpDir, stdin: stdinText, timeoutMs: 10000 }
        );
      }
    } else if (ext === ".c" || ext === ".cpp" || ext === ".cc" || ext === ".cxx") {
      const isCpp = ext !== ".c";
      const compiler = isCpp ? "g++" : "gcc";
      runner = compiler;
      const outBin = path.join(tmpDir, process.platform === "win32" ? "a.exe" : "a.out");
      const compileArgs = isCpp
        ? ["-O2", "-std=c++17", target, "-o", outBin]
        : ["-O2", "-std=c11", target, "-o", outBin, "-lm"];
      const compileRes = await spawnWithStdin(compiler, compileArgs, {
        cwd: tmpDir,
        timeoutMs: 10000,
      });
      if (compileRes.spawnError) {
        res.json({
          ok: false,
          runner,
          entryFile: target,
          exitCode: 127,
          stdout: "",
          stderr: `Máy chủ hiện tại chưa cài ${compiler} (${compileRes.spawnError}). Trên bản deploy Docker Render đã tích hợp sẵn gcc/g++.`,
          durationMs: Date.now() - startedAt,
        });
        return;
      }
      if (compileRes.exitCode !== 0) {
        res.json({
          ok: false,
          runner,
          entryFile: target,
          exitCode: compileRes.exitCode,
          stdout: compileRes.stdout,
          stderr: `[Lỗi biên dịch ${compiler}]\n${compileRes.stderr || compileRes.stdout}`,
          durationMs: Date.now() - startedAt,
        });
        return;
      }
      result = await spawnWithStdin(outBin, [], {
        cwd: tmpDir,
        stdin: stdinText,
        timeoutMs: 6000,
      });
    } else if (ext === ".sql") {
      runner = "sqlite3";
      const sqlContent = fs.readFileSync(path.join(tmpDir, target), "utf-8");
      result = await spawnWithStdin("sqlite3", [":memory:", "-header", "-column"], {
        cwd: tmpDir,
        stdin: `${sqlContent}\n`,
        timeoutMs: 6000,
      });
      if (result.spawnError) {
        result.stderr = `Máy chủ hiện tại chưa cài sqlite3 (${result.spawnError}). Trên bản deploy Docker Render đã tích hợp sẵn sqlite3.`;
      }
    } else if (ext === ".sh") {
      runner = "sh";
      result = await spawnWithStdin("sh", [target], {
        cwd: tmpDir,
        stdin: stdinText,
        timeoutMs: 6000,
      });
    } else {
      res.json({
        ok: false,
        runner: "unsupported",
        entryFile: target,
        exitCode: 1,
        stdout: "",
        stderr: `Đuôi tệp "${ext || target}" không chạy trực tiếp ở Terminal (với .html/.css hãy dùng nút Live Preview).`,
        durationMs: Date.now() - startedAt,
      });
      return;
    }

    res.json({
      ok: result.exitCode === 0,
      runner,
      entryFile: target,
      exitCode: result.exitCode,
      stdout: result.stdout,
      stderr: result.stderr,
      durationMs: Date.now() - startedAt,
    });
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore cleanup errors
    }
  }
});

app.post("/api/ai/analyze-review", async (req: Request, res: Response) => {
  const {
    aiConfig,
    title,
    description,
    teacherFeedback,
    statusLabel,
    courseName,
    sessionName,
    codeFiles,
  } = req.body ?? {};

  if (!aiConfig || !aiConfig.provider) {
    res.status(400).json({ ok: false, error: "Chưa cấu hình AI ở mục Cài Đặt." });
    return;
  }
  if (!teacherFeedback || typeof teacherFeedback !== "string" || !teacherFeedback.trim()) {
    res.status(400).json({ ok: false, error: "Thiếu nội dung nhận xét của giảng viên." });
    return;
  }

  try {
    const analysis = await analyzeTeacherReviewWithAi(aiConfig as AiConfig, {
      title: typeof title === "string" ? title : "Bài tập lập trình",
      description: typeof description === "string" ? description : undefined,
      teacherFeedback,
      statusLabel: typeof statusLabel === "string" ? statusLabel : undefined,
      courseName: typeof courseName === "string" ? courseName : undefined,
      sessionName: typeof sessionName === "string" ? sessionName : undefined,
      codeFiles: Array.isArray(codeFiles) ? (codeFiles as GithubFileInput[]) : [],
    });
    res.json({ ok: true, ...analysis });
  } catch (err) {
    res.status(502).json({
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    });
  }
});

app.post("/api/ai/solve-homework", async (req: Request, res: Response) => {
  const {
    aiConfig,
    title,
    description,
    courseName,
    sessionName,
    sessionPosition,
    starterFiles,
    existingRepoFiles,
    extraInstruction,
    customStripLines,
    mode,
  } = req.body ?? {};

  if (!aiConfig || !aiConfig.provider) {
    res.status(400).json({ ok: false, error: "Chưa cấu hình AI ở mục Cài Đặt." });
    return;
  }
  if (!description || typeof description !== "string") {
    res.status(400).json({ ok: false, error: "Thiếu nội dung đề bài tập." });
    return;
  }

  const startedAt = Date.now();
  try {
    const solved = await solveHomeworkWithAi(aiConfig as AiConfig, {
      title: typeof title === "string" ? title : "Bài tập lập trình",
      description,
      courseName: typeof courseName === "string" ? courseName : undefined,
      sessionName: typeof sessionName === "string" ? sessionName : undefined,
      sessionPosition: typeof sessionPosition === "number" ? sessionPosition : undefined,
      starterFiles: Array.isArray(starterFiles)
        ? (starterFiles as GithubFileInput[])
        : undefined,
      existingRepoFiles: Array.isArray(existingRepoFiles)
        ? (existingRepoFiles as GithubFileInput[])
        : undefined,
      extraInstruction: typeof extraInstruction === "string" ? extraInstruction : undefined,
      customStripLines: Array.isArray(customStripLines)
        ? (customStripLines as string[])
        : undefined,
      mode: mode === "review-fix" || mode === "test-fix" || mode === "solve" ? mode : undefined,
    });

    const trace: ApiTraceEntry = {
      id: crypto.randomUUID(),
      timestamp: new Date().toISOString(),
      label: `AI Solve Homework (${solved.usedModel}) · ${solved.files.length} tệp`,
      method: "POST",
      endpoint: `/api/ai/solve-homework [${solved.usedModel}]`,
      status: 200,
      ok: true,
      durationMs: solved.durationMs,
      response: {
        usedModel: solved.usedModel,
        suggestedRepoName: solved.suggestedRepoName,
        removedPolicyLines: solved.removedPolicyLines,
        files: solved.files.map((f) => ({ path: f.path, length: f.content.length })),
      },
    };

    res.json({ ok: true, ...solved, traces: [trace] });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    res.status(502).json({
      ok: false,
      error: msg,
      traces: [
        {
          id: crypto.randomUUID(),
          timestamp: new Date().toISOString(),
          label: `AI Solve Homework`,
          method: "POST",
          endpoint: `/api/ai/solve-homework`,
          status: 502,
          ok: false,
          durationMs: Date.now() - startedAt,
          error: msg,
        },
      ],
    });
  }
});

app.post("/api/homework/run-python", async (req: Request, res: Response) => {
  const { files = [], entryFile, stdin = "" } = req.body ?? {};
  if (!Array.isArray(files) || files.length === 0 || typeof entryFile !== "string" || !entryFile.trim()) {
    res.status(400).json({ ok: false, error: "Thiếu danh sách tệp hoặc tên file Python cần chạy." });
    return;
  }

  const startedAt = Date.now();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rikkei-hw-run-"));
  try {
    const cleanEntry = entryFile.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
    if (!cleanEntry || cleanEntry.includes("..") || path.isAbsolute(cleanEntry)) {
      res.status(400).json({ ok: false, error: "Đường dẫn file không hợp lệ." });
      return;
    }

    for (const raw of files.slice(0, 30)) {
      if (!raw || typeof raw !== "object") continue;
      const f = raw as { path?: unknown; content?: unknown };
      const rel = String(f.path ?? "").replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
      if (!rel || rel.includes("..") || path.isAbsolute(rel)) continue;
      const dest = path.resolve(tmpDir, rel);
      if (!dest.startsWith(tmpDir)) continue;
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, String(f.content ?? ""), "utf8");
    }

    const { spawn } = await import("node:child_process");
    const entryAbs = path.resolve(tmpDir, cleanEntry);
    const entryDir = path.dirname(entryAbs);
    const entryBase = path.basename(entryAbs);
    const result = await new Promise<{ exitCode: number; stdout: string; stderr: string }>((resolve) => {
      const child = spawn(PYTHON_BIN, [entryBase], {
        cwd: entryDir,
        env: buildSafeRunnerEnv({
          PYTHONPATH: entryDir === tmpDir ? tmpDir : `${entryDir}${path.delimiter}${tmpDir}`,
        }),
        windowsHide: true,
      });
      let stdout = "";
      let stderr = "";
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try {
          child.kill();
        } catch {
          // ignore
        }
        resolve({
          exitCode: 124,
          stdout,
          stderr: `${stderr}\n[Timeout 8s: chương trình đang chờ thêm input() hoặc lặp vô hạn]`.trim(),
        });
      }, 8_000);

      child.stdout.on("data", (d) => {
        if (stdout.length < 256_000) stdout += String(d);
      });
      child.stderr.on("data", (d) => {
        if (stderr.length < 256_000) stderr += String(d);
      });
      child.on("error", (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ exitCode: 1, stdout, stderr: err.message });
      });
      child.on("close", (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ exitCode: typeof code === "number" ? code : 1, stdout, stderr });
      });

      if (typeof stdin === "string" && stdin.length > 0) {
        child.stdin.write(stdin.endsWith("\n") ? stdin : `${stdin}\n`);
      }
      child.stdin.end();
    });

    res.json({
      ok: result.exitCode === 0,
      entryFile: cleanEntry,
      exitCode: result.exitCode,
      stdout: result.stdout,
      stderr: result.stderr,
      durationMs: Date.now() - startedAt,
    });
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

app.post("/api/homework/test-python", async (req: Request, res: Response) => {
  const { files = [], testFile } = req.body ?? {};
  if (!Array.isArray(files) || files.length === 0) {
    res.status(400).json({ ok: false, error: "Chưa có tệp nào để chạy kiểm tra Python." });
    return;
  }

  const startedAt = Date.now();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rikkei-hw-test-"));
  try {
    const pyFiles: string[] = [];
    const fileContentMap = new Map<string, string>();
    const detectedTestFiles: string[] = [];
    const forcedTestFile = typeof testFile === "string" && testFile.trim() ? testFile.trim() : "";

    const allNormalizedFiles: Array<{ path: string; content: string }> = [];
    for (const raw of files.slice(0, 30)) {
      if (!raw || typeof raw !== "object") continue;
      const f = raw as { path?: unknown; content?: unknown };
      const rel = String(f.path ?? "")
        .replace(/\\/g, "/")
        .replace(/^\/+|\/+$/g, "");
      if (!rel || rel.includes("..") || path.isAbsolute(rel)) continue;
      const dest = path.resolve(tmpDir, rel);
      if (!dest.startsWith(tmpDir)) continue;
      const contentStr = String(f.content ?? "");
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, contentStr, "utf8");
      allNormalizedFiles.push({ path: rel, content: contentStr });
      if (rel.toLowerCase().endsWith(".py")) {
        pyFiles.push(rel);
        fileContentMap.set(rel, contentStr);
      }
    }

    for (const pyRel of pyFiles) {
      if (isActualTestHarnessFile(pyRel, allNormalizedFiles)) {
        detectedTestFiles.push(pyRel);
      }
    }

    const targets = forcedTestFile ? [forcedTestFile] : detectedTestFiles;
    if (targets.length === 0) {
      // No test file present: still verify Python syntax of every .py file so syntax errors are caught!
      const syntaxErrors: string[] = [];
      for (const pyRel of pyFiles) {
        try {
          await execFileAsync(PYTHON_BIN, ["-m", "py_compile", pyRel], {
            cwd: tmpDir,
            timeout: 8_000,
            maxBuffer: 256 * 1024,
            windowsHide: true,
          });
        } catch (err: unknown) {
          const e = err as { stderr?: string; message?: string };
          syntaxErrors.push(`[${pyRel}] ${String(e.stderr || e.message || err).trim()}`);
        }
      }
      const syntaxOk = syntaxErrors.length === 0;
      res.json({
        ok: syntaxOk,
        syntaxOk,
        ranTestFile: null,
        testRuns: [],
        totalPassedItems: 0,
        totalFailedItems: syntaxErrors.length,
        exitCode: syntaxOk ? 0 : 1,
        stdout: syntaxOk
          ? `Kiểm tra cú pháp ${pyFiles.length} tệp Python PASS ✓ (chưa có file test như kiem_tra.py / test_*.py).`
          : "",
        stderr: syntaxErrors.join("\n"),
        durationMs: Date.now() - startedAt,
      });
      return;
    }

    const runPyInDir = async (cwdDir: string, args: string[], timeoutMs = 20_000) => {
      const env = buildSafeRunnerEnv({
        PYTHONPATH: cwdDir === tmpDir ? tmpDir : `${cwdDir}${path.delimiter}${tmpDir}`,
      });
      try {
        const { stdout, stderr } = await execFileAsync(PYTHON_BIN, args, {
          cwd: cwdDir,
          timeout: timeoutMs,
          maxBuffer: 1024 * 1024,
          env,
          windowsHide: true,
        });
        return { exitCode: 0, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") };
      } catch (err: unknown) {
        const e = err as {
          code?: number | string;
          stdout?: string;
          stderr?: string;
          killed?: boolean;
          message?: string;
        };
        return {
          exitCode: typeof e.code === "number" ? e.code : 1,
          stdout: String(e.stdout ?? ""),
          stderr:
            String(e.stderr ?? "") ||
            (e.killed ? `Quá thời gian chạy ${Math.round(timeoutMs / 1000)} giây (timeout).` : e.message || String(err)),
        };
      }
    };

    const parseTestOutputItems = (stdout: string, stderr: string) => {
      const passedItems: string[] = [];
      const failedItems: string[] = [];
      let summaryIncomplete: { passed: number; total: number; line: string } | null = null;
      const lines = `${stdout}\n${stderr}`.split(/\r?\n/);

      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line) continue;

        if (/^(?:ĐẠT|DAT|PASS|\[PASS\]|✓|✔|✅)\s*[|:\-–]?\s*/i.test(line)) {
          const clean = line.replace(/^(?:ĐẠT|DAT|PASS|\[PASS\]|✓|✔|✅)\s*[|:\-–]?\s*/i, "").trim();
          if (clean) passedItems.push(clean);
          continue;
        }
        // Match explicit test-runner failure / not-done markers (never bare "Lỗi: ..." printed by student CLI code!)
        if (/^(?:KHÔNG ĐẠT|KHONG DAT|CHƯA ĐẠT|CHUA DAT|CHƯA LÀM|CHUA LAM|CHƯA HOÀN THÀNH|CHUA HOAN THANH|NOT DONE|\[FAIL\]|FAIL\s*[|:\-–]|FAILED\s*[|:\-–]|(?:✕|✖|✗|❌)\s*(?:LỖI|FAIL|CHƯA ĐẠT|CHƯA LÀM)?\s*[|:\-–]?)/i.test(line)) {
          const clean = line
            .replace(/^(?:KHÔNG ĐẠT|KHONG DAT|CHƯA ĐẠT|CHUA DAT|CHƯA LÀM|CHUA LAM|CHƯA HOÀN THÀNH|CHUA HOAN THANH|NOT DONE|\[FAIL\]|FAIL\s*[|:\-–]|FAILED\s*[|:\-–]|(?:✕|✖|✗|❌)\s*(?:LỖI|FAIL|CHƯA ĐẠT|CHƯA LÀM)?\s*[|:\-–]?)\s*/i, "")
            .trim();
          if (clean) failedItems.push(clean);
          continue;
        }

        // Catch summary lines like "Kết quả: 0/7 mục đạt" or "Đạt: 5/7 test"
        const sumMatch = line.match(/(?:kết\s*quả|ket\s*qua|tổng\s*kết|tong\s*ket|đạt|dat|passed)\s*[:\-]?\s*(\d+)\s*\/\s*(\d+)/i)
          ?? line.match(/(\d+)\s*\/\s*(\d+)\s*(?:mục|muc|bài|bai|câu|cau|test|tests|case|cases)\s*(?:đạt|dat|pass|passed)/i);
        if (sumMatch) {
          const p = Number(sumMatch[1]);
          const t = Number(sumMatch[2]);
          if (Number.isFinite(p) && Number.isFinite(t) && t > 0 && p < t) {
            summaryIncomplete = { passed: p, total: t, line };
          }
        }

        const utMatch = line.match(/^(\S+\s*(?:\([^)]+\))?)\s+\.\.\.\s+(ok|FAIL|ERROR|skipped.*)$/i);
        if (utMatch) {
          const name = utMatch[1].trim();
          const verdict = utMatch[2].toLowerCase();
          if (verdict === "ok") passedItems.push(name);
          else if (verdict.startsWith("fail") || verdict.startsWith("error")) failedItems.push(`${name} (${utMatch[2]})`);
          continue;
        }

        const ptMatch = line.match(/^([^\s]+::[^\s]+)\s+(PASSED|FAILED|ERROR)\b/i);
        if (ptMatch) {
          if (ptMatch[2].toUpperCase() === "PASSED") passedItems.push(ptMatch[1]);
          else failedItems.push(`${ptMatch[1]} (${ptMatch[2]})`);
        }
      }

      if (summaryIncomplete && failedItems.length === 0) {
        failedItems.push(
          `Chưa đạt đủ tất cả mục kiểm tra (${summaryIncomplete.passed}/${summaryIncomplete.total} mục đạt)`
        );
      }

      return { passedItems, failedItems, summaryIncomplete };
    };

    // Run ONLY the exact existing test files as-is (from each test file's own directory so relative imports & main.py work!)
    const testRuns: Array<{
      file: string;
      runner: string;
      ok: boolean;
      exitCode: number;
      durationMs: number;
      stdout: string;
      stderr: string;
      passedItems: string[];
      failedItems: string[];
    }> = [];

    // Minimal runner that ONLY executes existing `def test_*()` functions defined inside the test file (used when pytest isn't installed)
    const callExistingTestFnsCode = [
      "import importlib.util, inspect, os, sys, traceback",
      "path = sys.argv[1]",
      "sys.path.insert(0, os.path.dirname(os.path.abspath(path)))",
      "spec = importlib.util.spec_from_file_location('_user_test_mod', path)",
      "mod = importlib.util.module_from_spec(spec)",
      "spec.loader.exec_module(mod)",
      "fns = [(n, fn) for n, fn in inspect.getmembers(mod, inspect.isfunction) if n.startswith('test_') and fn.__module__ == mod.__name__]",
      "failed = 0",
      "for name, fn in fns:",
      "    try:",
      "        fn()",
      "        print(f'ĐẠT | {name}')",
      "    except Exception as e:",
      "        failed += 1",
      "        msg = str(e).strip() or type(e).__name__",
      "        print(f'CHƯA ĐẠT | {name}: {msg}')",
      "        traceback.print_exc()",
      "sys.exit(1 if failed else 0)",
    ].join("\n");

    for (const tf of targets) {
      const tfStart = Date.now();
      const absTf = path.resolve(tmpDir, tf);
      const tfDir = path.dirname(absTf);
      const tfBase = path.basename(absTf);
      const src = fileContentMap.get(tf) ?? "";
      const usesUnittest = /\b(?:import\s+unittest|from\s+unittest)\b/.test(src);
      const usesPytest = /\bimport\s+pytest\b|\bfrom\s+pytest\b/.test(src);
      const hasDefTest = /^\s*def\s+test_[a-zA-Z0-9_]*\s*\(/m.test(src);
      const hasMainGuard = /if\s+__name__\s*==\s*['"]__main__['"]/.test(src);

      let runner = "python";
      let runRes: { exitCode: number; stdout: string; stderr: string };

      if (usesUnittest) {
        runner = "unittest";
        runRes = await runPyInDir(tfDir, ["-m", "unittest", "-v", tfBase]);
      } else if (usesPytest || (hasDefTest && !hasMainGuard)) {
        // Pytest-style test file (e.g. `def test_...(): assert ...`): run pytest -v, fallback to calling its own test_*() functions
        runner = "pytest";
        runRes = await runPyInDir(tfDir, ["-m", "pytest", "-v", tfBase]);
        if (runRes.exitCode !== 0 && /no module named pytest/i.test(runRes.stderr)) {
          runner = "test-fn";
          runRes = await runPyInDir(tfDir, ["-c", callExistingTestFnsCode, tfBase]);
        }
      } else {
        runner = "python";
        runRes = await runPyInDir(tfDir, [tfBase]);
      }

      const { passedItems, failedItems } = parseTestOutputItems(runRes.stdout, runRes.stderr);
      const runOk = runRes.exitCode === 0 && failedItems.length === 0;
      testRuns.push({
        file: tf,
        runner,
        ok: runOk,
        exitCode: runRes.exitCode,
        durationMs: Date.now() - tfStart,
        stdout: runRes.stdout,
        stderr: runRes.stderr,
        passedItems,
        failedItems,
      });
    }

    const allOk = testRuns.every((r) => r.ok);
    const totalPassedItems = testRuns.reduce((acc, r) => acc + r.passedItems.length, 0);
    const totalFailedItems = testRuns.reduce((acc, r) => acc + r.failedItems.length, 0);
    const combinedStdout = testRuns
      .map((r) => `=== ${r.file} (${r.runner}, ${r.ok ? "PASS" : "FAIL"}) ===\n${r.stdout.trim()}`)
      .join("\n\n");
    const combinedStderr = testRuns
      .filter((r) => r.stderr.trim())
      .map((r) => `=== ${r.file} stderr ===\n${r.stderr.trim()}`)
      .join("\n\n");

    res.json({
      ok: allOk,
      syntaxOk: true,
      ranTestFile: targets.join(", "),
      testRuns,
      totalPassedItems,
      totalFailedItems,
      exitCode: allOk ? 0 : 1,
      stdout: combinedStdout,
      stderr: combinedStderr,
      durationMs: Date.now() - startedAt,
    });
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore cleanup errors
    }
  }
});

app.post("/api/github/folder-files", async (req: Request, res: Response) => {
  const token = String(req.body?.token ?? req.header("x-github-token") ?? "");
  const { owner, repo, branch, folderPath } = req.body ?? {};
  try {
    const result = await fetchGithubRepoFolderFiles(token, {
      owner: String(owner ?? ""),
      repo: String(repo ?? ""),
      branch: typeof branch === "string" ? branch : undefined,
      folderPath: typeof folderPath === "string" ? folderPath : undefined,
    });
    res.json({ ok: true, ...result });
  } catch (err: unknown) {
    res.status(502).json({
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    });
  }
});

app.post("/api/github/folders", async (req: Request, res: Response) => {
  const token = String(req.body?.token ?? req.header("x-github-token") ?? "");
  const { owner, repo, branch } = req.body ?? {};
  try {
    const result = await listGithubFolders(token, {
      owner: String(owner ?? ""),
      repo: String(repo ?? ""),
      branch: typeof branch === "string" ? branch : undefined,
    });
    res.json({ ok: true, ...result });
  } catch (err: unknown) {
    res.status(502).json({
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    });
  }
});

app.post("/api/github/verify", async (req: Request, res: Response) => {
  const token = String(req.body?.token ?? req.header("x-github-token") ?? "");
  try {
    const user = await verifyGithubToken(token);
    res.json({ ok: true, user });
  } catch (err: unknown) {
    res.status(401).json({
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    });
  }
});

app.post("/api/github/repos", async (req: Request, res: Response) => {
  const token = String(req.body?.token ?? req.header("x-github-token") ?? "");
  try {
    const repos = await listGithubRepos(token);
    res.json({ ok: true, repos });
  } catch (err: unknown) {
    res.status(502).json({
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    });
  }
});

app.post("/api/github/create-repo", async (req: Request, res: Response) => {
  const token = String(req.body?.token ?? req.header("x-github-token") ?? "");
  const { name, description, isPrivate = false } = req.body ?? {};
  try {
    const repo = await createGithubRepo(token, {
      name: String(name ?? ""),
      description: typeof description === "string" ? description : undefined,
      isPrivate: Boolean(isPrivate),
    });
    res.json({ ok: true, repo });
  } catch (err: unknown) {
    res.status(502).json({
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    });
  }
});

app.post("/api/github/fetch-starter", async (req: Request, res: Response) => {
  const token = String(req.body?.token ?? req.header("x-github-token") ?? "");
  const url = String(req.body?.url ?? "");
  if (!url) {
    res.status(400).json({ ok: false, error: "Thiếu đường dẫn starter GitHub." });
    return;
  }
  try {
    const result = await fetchGithubStarterFiles(url, token || undefined);
    res.json({ ok: true, ...result });
  } catch (err: unknown) {
    res.status(502).json({
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    });
  }
});

app.post("/api/github/push", async (req: Request, res: Response) => {
  const token = String(req.body?.token ?? req.header("x-github-token") ?? "");
  const { owner, repo, branch, folderPath, commitMessage, files, createIfMissing = true } =
    req.body ?? {};
  const startedAt = Date.now();
  try {
    const pushed = await pushFilesToGithub(token, {
      owner: typeof owner === "string" ? owner : undefined,
      repo: String(repo ?? ""),
      branch: typeof branch === "string" ? branch : undefined,
      folderPath: typeof folderPath === "string" ? folderPath : undefined,
      commitMessage: typeof commitMessage === "string" ? commitMessage : undefined,
      files: Array.isArray(files) ? (files as GithubFileInput[]) : [],
      createIfMissing: createIfMissing !== false,
    });
    res.json({
      ...pushed,
      traces: [
        {
          id: crypto.randomUUID(),
          timestamp: new Date().toISOString(),
          label: `GitHub Push · ${pushed.owner}/${pushed.repo} (${pushed.pushedFiles.length} tệp)`,
          method: "PUT",
          endpoint: pushed.submitUrl,
          status: 200,
          ok: true,
          durationMs: Date.now() - startedAt,
          response: {
            submitUrl: pushed.submitUrl,
            branch: pushed.branch,
            files: pushed.pushedFiles.map((f) => f.path),
          },
        },
      ],
    });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    res.status(502).json({
      ok: false,
      error: msg,
      traces: [
        {
          id: crypto.randomUUID(),
          timestamp: new Date().toISOString(),
          label: `GitHub Push · ${String(repo ?? "")}`,
          method: "PUT",
          endpoint: `https://api.github.com/repos/${String(repo ?? "")}`,
          status: 502,
          ok: false,
          durationMs: Date.now() - startedAt,
          error: msg,
        },
      ],
    });
  }
});

// ----------------------------------------------------------------------------
// #10 Ultra-Fast QR Phone Upload Relay (Binary upload + Phone-side JPEG compress + Instant SSE push!)
// ----------------------------------------------------------------------------
interface MobileRelayFile {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  buffer: Buffer;
  uploadedAt: number;
}
interface MobileRelaySession {
  expiresAt: number;
  label: string;
  files: MobileRelayFile[];
  sseClients: Set<Response>;
}
const mobileUploadSessions = new Map<string, MobileRelaySession>();

function pruneMobileUploadSessions() {
  const now = Date.now();
  for (const [token, sess] of mobileUploadSessions.entries()) {
    if (sess.expiresAt <= now) {
      for (const client of sess.sseClients) {
        try {
          client.end();
        } catch {
          // ignore
        }
      }
      mobileUploadSessions.delete(token);
    }
  }
}

function broadcastMobileFileEvent(sess: MobileRelaySession, item: MobileRelayFile) {
  const payload = `event: file\ndata: ${JSON.stringify({
    id: item.id,
    name: item.name,
    mimeType: item.mimeType,
    size: item.size,
    uploadedAt: item.uploadedAt,
  })}\n\n`;
  for (const client of sess.sseClients) {
    try {
      client.write(payload);
    } catch {
      sess.sseClients.delete(client);
    }
  }
}

app.post("/api/lang/mobile-session", (req: Request, res: Response) => {
  pruneMobileUploadSessions();
  const token = crypto.randomBytes(12).toString("hex");
  const expiresAt = Date.now() + 10 * 60_000;
  const label = String((req.body as { label?: string } | undefined)?.label || "Bài tập Ngoại ngữ").slice(0, 100);
  mobileUploadSessions.set(token, { expiresAt, label, files: [], sseClients: new Set() });
  res.json({ ok: true, token, expiresAt });
});

// Instant SSE push stream (0ms polling delay when phone uploads!)
app.get("/api/lang/mobile-session/:token/stream", (req: Request, res: Response) => {
  pruneMobileUploadSessions();
  const token = String(req.params.token || "").trim();
  const sess = mobileUploadSessions.get(token);
  if (!sess) {
    res.status(404).end();
    return;
  }
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no");
  res.flushHeaders?.();
  res.write(`event: ready\ndata: {"ok":true}\n\n`);

  sess.sseClients.add(res);
  // Flush any already-queued files immediately
  for (const item of sess.files) {
    res.write(
      `event: file\ndata: ${JSON.stringify({
        id: item.id,
        name: item.name,
        mimeType: item.mimeType,
        size: item.size,
        uploadedAt: item.uploadedAt,
      })}\n\n`
    );
  }

  const keepAlive = setInterval(() => {
    try {
      res.write(`: ping\n\n`);
    } catch {
      clearInterval(keepAlive);
      sess.sseClients.delete(res);
    }
  }, 20_000);

  req.on("close", () => {
    clearInterval(keepAlive);
    sess.sseClients.delete(res);
  });
});

// Metadata list fallback
app.get("/api/lang/mobile-session/:token/files", (req: Request, res: Response) => {
  pruneMobileUploadSessions();
  const token = String(req.params.token || "").trim();
  const sess = mobileUploadSessions.get(token);
  if (!sess) {
    res.status(404).json({ ok: false, error: "Phiên QR đã hết hạn hoặc không tồn tại." });
    return;
  }
  const metas = sess.files.map((f) => ({
    id: f.id,
    name: f.name,
    mimeType: f.mimeType,
    size: f.size,
    uploadedAt: f.uploadedAt,
  }));
  res.json({ ok: true, files: metas, expiresAt: sess.expiresAt });
});

// Zero-Base64 raw binary file download for desktop
app.get("/api/lang/mobile-session/:token/file/:fileId", (req: Request, res: Response) => {
  pruneMobileUploadSessions();
  const token = String(req.params.token || "").trim();
  const fileId = String(req.params.fileId || "").trim();
  const sess = mobileUploadSessions.get(token);
  if (!sess) {
    res.status(404).end();
    return;
  }
  const idx = sess.files.findIndex((f) => f.id === fileId);
  if (idx === -1) {
    res.status(404).end();
    return;
  }
  const item = sess.files[idx];
  // Files stay available until the 10-min session expires (no destructive consume → zero lost files on flaky networks)
  res.setHeader("Content-Type", item.mimeType || "application/octet-stream");
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Content-Disposition", `inline; filename*=UTF-8''${encodeURIComponent(item.name)}`);
  res.send(item.buffer);
});

function inferMimeFromName(name: string, fallback: string): string {
  if (fallback && fallback !== "application/octet-stream") return fallback;
  const ext = (name.split(".").pop() || "").toLowerCase();
  const map: Record<string, string> = {
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    png: "image/png",
    webp: "image/webp",
    heic: "image/heic",
    gif: "image/gif",
    pdf: "application/pdf",
    mp3: "audio/mpeg",
    m4a: "audio/mp4",
    wav: "audio/wav",
    ogg: "audio/ogg",
    webm: "audio/webm",
    aac: "audio/aac",
    txt: "text/plain",
  };
  return map[ext] || fallback || "application/octet-stream";
}

// Ultra-fast RAW binary upload endpoint (zero Base64 bloat!)
// File name/type are read from the QUERY STRING first (survives Vercel proxy header allowlist), then headers.
app.post(
  "/api/lang/mobile-session/:token/upload-raw",
  express.raw({ type: () => true, limit: "26mb" }),
  (req: Request, res: Response) => {
    pruneMobileUploadSessions();
    const token = String(req.params.token || "").trim();
    const sess = mobileUploadSessions.get(token);
    if (!sess) {
      res.status(404).json({ ok: false, error: "Phiên QR đã hết hạn. Hãy tạo lại mã QR mới trên máy tính." });
      return;
    }
    const rawBuf = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    if (rawBuf.length === 0) {
      res.status(400).json({ ok: false, error: "File tải lên bị rỗng." });
      return;
    }
    if (rawBuf.length > 25 * 1024 * 1024) {
      res.status(413).json({ ok: false, error: "File vượt quá giới hạn 25MB." });
      return;
    }
    if (sess.files.length >= 60) {
      res.status(400).json({ ok: false, error: "Tối đa 60 file mỗi phiên QR." });
      return;
    }
    const rawNameInput = String(req.query.name || req.headers["x-file-name"] || "mobile_upload.jpg");
    let decodedName = rawNameInput;
    try {
      decodedName = decodeURIComponent(rawNameInput);
    } catch {
      // keep raw
    }
    const name = decodedName.replace(/[\\/:*?"<>|]+/g, "_").slice(0, 120) || "mobile_upload.jpg";
    const declaredType = String(
      req.query.type || req.headers["x-file-type"] || req.headers["content-type"] || ""
    )
      .split(";")[0]
      .trim()
      .slice(0, 80);
    const mimeType = inferMimeFromName(name, declaredType);

    const item: MobileRelayFile = {
      id: crypto.randomUUID(),
      name,
      mimeType,
      size: rawBuf.length,
      buffer: rawBuf,
      uploadedAt: Date.now(),
    };
    sess.files.push(item);
    broadcastMobileFileEvent(sess, item);
    res.json({ ok: true, id: item.id, name: item.name, size: item.size, mimeType });
  }
);

// Legacy JSON/base64 upload fallback
app.post("/api/lang/mobile-session/:token/upload", (req: Request, res: Response) => {
  pruneMobileUploadSessions();
  const token = String(req.params.token || "").trim();
  const sess = mobileUploadSessions.get(token);
  if (!sess) {
    res.status(404).json({ ok: false, error: "Phiên QR đã hết hạn. Hãy tạo lại mã QR mới trên máy tính." });
    return;
  }
  const body = (req.body ?? {}) as { name?: string; mimeType?: string; dataBase64?: string };
  const name = String(body.name || "mobile_upload.bin").replace(/[\\/:*?"<>|]+/g, "_").slice(0, 120);
  const mimeType = String(body.mimeType || "application/octet-stream").slice(0, 80);
  const dataBase64 = String(body.dataBase64 || "").trim();
  if (!dataBase64) {
    res.status(400).json({ ok: false, error: "File tải lên bị rỗng." });
    return;
  }
  const buffer = Buffer.from(dataBase64, "base64");
  if (buffer.length > 25 * 1024 * 1024) {
    res.status(413).json({ ok: false, error: "File vượt quá giới hạn 25MB." });
    return;
  }
  const item: MobileRelayFile = {
    id: crypto.randomUUID(),
    name,
    mimeType,
    size: buffer.length,
    buffer,
    uploadedAt: Date.now(),
  };
  sess.files.push(item);
  broadcastMobileFileEvent(sess, item);
  res.json({ ok: true, id: item.id, name: item.name, size: item.size });
});

app.get("/api/lang/mobile-page/:token", (req: Request, res: Response) => {
  pruneMobileUploadSessions();
  const token = String(req.params.token || "").replace(/[^a-f0-9]/gi, "");
  const sess = mobileUploadSessions.get(token);
  const label = (sess?.label || "Bài tập Ngoại ngữ").replace(/[<>&"]/g, "");
  res.type("html").send(`<!doctype html>
<html lang="vi">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>TINH HOA RIKKEI · Gửi nhanh từ Điện Thoại</title>
<style>
  body{margin:0;padding:20px;background:#080b12;color:#f1f5f9;font-family:Inter,system-ui,sans-serif;}
  .card{max-width:440px;margin:0 auto;padding:20px;border-radius:16px;background:#111624;border:1px solid rgba(255,255,255,.1);}
  h2{margin:0 0 6px;font-size:18px;}
  p{margin:0 0 16px;font-size:13px;color:#94a3b8;line-height:1.5;}
  .btn{display:block;width:100%;padding:13px;margin-bottom:10px;border-radius:11px;border:0;font-weight:700;font-size:14px;cursor:pointer;text-align:center;box-sizing:border-box;user-select:none;-webkit-user-select:none;}
  .btn-w{background:#fff;color:#090a0f;}
  .btn-s{background:rgba(99,102,241,.2);color:#e0e7ff;border:1px solid rgba(129,140,248,.4);}
  .btn-g{background:rgba(16,185,129,.22);color:#d1fae5;border:1px solid rgba(52,211,153,.5);}
  .btn-f{background:rgba(245,158,11,.16);color:#fde68a;border:1px solid rgba(251,191,36,.4);}
  .sr-input{position:fixed;left:-9999px;top:-9999px;width:1px;height:1px;opacity:0;}
  .hint{margin:-4px 0 12px;font-size:11.5px;color:#94a3b8;line-height:1.45;}
  .counter{margin:6px 0;font-size:13px;color:#cbd5e1;}
  .counter strong{color:#6ee7b7;font-size:16px;}
  .thumbs{display:flex;flex-wrap:wrap;gap:6px;margin:6px 0;}
  .thumbs img{width:62px;height:62px;object-fit:cover;border-radius:8px;border:1px solid rgba(255,255,255,.15);}
  #log{margin-top:12px;font-size:13px;color:#6ee7b7;line-height:1.5;}
</style>
</head>
<body>
<div class="card">
  <h2>⚡ Gửi Siêu Tốc sang Máy tính</h2>
  <p>Bài: <strong>${label}</strong><br/>Ảnh chụp tự động nén siêu nhẹ (~200KB) &amp; đẩy thẳng sang máy tính trong chưa đầy 1 giây.</p>
  <button type="button" class="btn btn-g" onclick="document.getElementById('gal').click()">🖼️ Chọn NHIỀU ảnh từ Thư viện</button>
  <button type="button" class="btn btn-f" onclick="document.getElementById('galAll').click()">📁 Giữ lì chọn NHIỀU ảnh (Trình quản lý tệp)</button>
  <div class="hint">Mẹo Android (Samsung/Xiaomi/Oppo): Bấm nút vàng ở trên để <strong>giữ lì tích chọn 10–20 ảnh cùng lúc</strong> nếu thư viện mặc định bị giới hạn.</div>
  <button type="button" class="btn btn-w" onclick="document.getElementById('cam').click()">📷 Chụp ảnh mới (chụp liên tiếp từng trang)</button>
  <button type="button" class="btn btn-s" onclick="document.getElementById('aud').click()">🎙️ Chọn nhiều file ghi âm / PDF</button>
  <input id="gal" class="sr-input" type="file" accept="image/jpeg,image/png,image/webp,image/heic,image/heif,image/*" multiple />
  <input id="galAll" class="sr-input" type="file" multiple />
  <input id="cam" class="sr-input" type="file" accept="image/*" capture="environment" />
  <input id="aud" class="sr-input" type="file" accept="audio/*,application/pdf,.m4a,.mp3,.wav,.pdf" multiple />
  <div id="counter" class="counter">Đã gửi: <strong id="cnt">0</strong> tệp</div>
  <div id="thumbs" class="thumbs"></div>
  <div id="log">${sess ? "Sẵn sàng gửi siêu tốc..." : "⚠️ Phiên QR đã hết hạn — hãy tạo mã mới trên máy tính."}</div>
</div>
<script>
const token = ${JSON.stringify(token)};
const logEl = document.getElementById("log");
const cntEl = document.getElementById("cnt");
const thumbsEl = document.getElementById("thumbs");
let sentCount = 0;
let seq = 0;

function pad(n){ return String(n).padStart(2,"0"); }
function uniqueName(orig, type){
  const ext = ((orig.split(".").pop()||"").toLowerCase()) || (type && type.startsWith("image/") ? "jpg" : "bin");
  const d = new Date();
  seq += 1;
  const base = type && type.startsWith("image/") ? "anh_vo" : (orig.replace(/\\.[^.]+$/, "") || "tep");
  return base + "_" + pad(seq) + "_" + pad(d.getHours()) + pad(d.getMinutes()) + pad(d.getSeconds()) + "." + ext;
}

async function compressImageOnPhone(file) {
  if (!file.type || !file.type.startsWith("image/") || file.size < 260000) {
    return { blob: file, name: file.name, type: file.type || "application/octet-stream" };
  }
  try {
    const bmp = await createImageBitmap(file);
    const maxDim = 1600;
    let w = bmp.width, h = bmp.height;
    if (w > maxDim || h > maxDim) {
      const s = Math.min(maxDim / w, maxDim / h);
      w = Math.max(1, Math.round(w * s));
      h = Math.max(1, Math.round(h * s));
    }
    const c = document.createElement("canvas");
    c.width = w; c.height = h;
    const ctx = c.getContext("2d");
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, w, h);
    ctx.drawImage(bmp, 0, 0, w, h);
    bmp.close();
    const blob = await new Promise((res) => c.toBlob(res, "image/jpeg", 0.82));
    if (blob && blob.size < file.size) {
      return { blob, name: file.name.replace(/\\.[^.]+$/, "") + ".jpg", type: "image/jpeg" };
    }
  } catch {}
  return { blob: file, name: file.name, type: file.type || "application/octet-stream" };
}

async function sendFiles(list, fromCamera) {
  const arr = Array.from(list || []);
  if (!arr.length) return;
  const t0 = performance.now();
  logEl.style.color = "#a5b4fc";
  logEl.textContent = "⚡ Đang nén & gửi " + arr.length + " tệp...";
  let okCount = 0, totalKb = 0, lastErr = "";
  // Limited concurrency (3 at a time) keeps phones smooth even with 10+ photos
  let cursor = 0;
  const worker = async () => {
    while (cursor < arr.length) {
      const f = arr[cursor++];
      try {
        const ready = await compressImageOnPhone(f);
        const name = uniqueName(ready.name, ready.type);
        const r = await fetch("/api/lang/mobile-session/" + token + "/upload-raw?name=" + encodeURIComponent(name) + "&type=" + encodeURIComponent(ready.type), {
          method: "POST",
          headers: { "Content-Type": "application/octet-stream", "X-File-Name": encodeURIComponent(name), "X-File-Type": ready.type },
          body: ready.blob
        });
        const j = await r.json().catch(() => ({ ok: false, error: "Máy chủ trả dữ liệu không hợp lệ (HTTP " + r.status + ")" }));
        if (!r.ok || !j.ok) throw new Error(j.error || "Upload lỗi");
        okCount += 1;
        sentCount += 1;
        totalKb += Math.round(ready.blob.size / 1024);
        cntEl.textContent = String(sentCount);
        if (ready.type.startsWith("image/")) {
          const img = document.createElement("img");
          img.src = URL.createObjectURL(ready.blob);
          thumbsEl.appendChild(img);
        }
        logEl.textContent = "⚡ Đã gửi " + okCount + "/" + arr.length + "...";
      } catch (err) {
        lastErr = err && err.message ? err.message : String(err);
      }
    }
  };
  await Promise.all([worker(), worker(), worker()]);
  const sec = ((performance.now() - t0) / 1000).toFixed(2);
  if (okCount === arr.length) {
    logEl.style.color = "#6ee7b7";
    logEl.textContent = "✓ Đã gửi " + okCount + " tệp (" + totalKb + " KB) trong " + sec + "s!" + (fromCamera ? " Bấm “Chụp ảnh” để chụp thêm trang tiếp theo." : "");
  } else {
    logEl.style.color = "#f87171";
    logEl.textContent = "Gửi được " + okCount + "/" + arr.length + " tệp. Lỗi: " + lastErr;
  }
}
document.getElementById("cam").addEventListener("change", e => { sendFiles(e.target.files, true); e.target.value = ""; });
document.getElementById("gal").addEventListener("change", e => { sendFiles(e.target.files, false); e.target.value = ""; });
document.getElementById("galAll").addEventListener("change", e => { sendFiles(e.target.files, false); e.target.value = ""; });
document.getElementById("aud").addEventListener("change", e => { sendFiles(e.target.files, false); e.target.value = ""; });
</script>
</body>
</html>`);
});

// Register PTTC1 Moodle LMS routes (pointing directly to ../../lms-api/lms-api/)
registerPttc1Routes(app);

// ----------------------------------------------------------------------------
// Static Frontend (Production build in web/dist)
// ----------------------------------------------------------------------------

if (fs.existsSync(path.join(DIST_DIR, "index.html"))) {
  // Never cache index.html so browser refreshes immediately pick up new Vite hashed bundles
  app.use(
    "/assets",
    express.static(path.join(DIST_DIR, "assets"), {
      maxAge: "365d",
      immutable: true,
    })
  );
  app.use(
    express.static(DIST_DIR, {
      index: false,
      setHeaders: (res) => {
        res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
      },
    })
  );
  app.get("*", (req: Request, res: Response) => {
    if (req.path.startsWith("/api/")) {
      res.status(404).json({ ok: false, error: `Route not found: ${req.path}` });
      return;
    }
    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
    res.sendFile(path.join(DIST_DIR, "index.html"));
  });
} else {
  app.get("/", (_req: Request, res: Response) => {
    res.type("html").send(`<!doctype html>
<html><body style="font-family:system-ui;background:#0f172a;color:#e2e8f0;padding:32px">
<h2>Rikkei LMS Session Unlocker — API Bridge Running</h2>
<p>Frontend dev server: <a style="color:#38bdf8" href="http://127.0.0.1:5173">http://127.0.0.1:5173</a></p>
<p>Hoặc chạy <code>npm run build</code> rồi mở lại trang này.</p>
</body></html>`);
  });
}

app.listen(PORT, HOST, () => {
  console.log(`[lms-web-server] Bound to http://${HOST}:${PORT}`);
  console.log(`[lms-web-server] Direct API client: ${API_CLIENT_PATH}`);
  console.log(`[lms-web-server] API .env target:   ${API_ENV_PATH}`);
});
