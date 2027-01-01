import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Express, Request, Response } from "express";
import {
  Pttc1LmsClient as Pttc1DashboardClient,
  Pttc1LmsAuthError,
} from "../../lms-api/lms-api/api_client.ts";
import {
  Pttc1LmsClient as Pttc1CourseClient,
  type CourseClassification,
  type CourseModule,
  type CourseState,
} from "../../lms-api/lms-api/course_client.ts";
import {
  autoCompletePttc1Forum,
  autoCompletePttc1Quiz,
} from "./pttc1Automation.ts";
import type { AiConfig } from "./aiSolver.ts";

const SERVER_DIR = path.dirname(fileURLToPath(import.meta.url));
export const PTTC1_API_DIR = path.resolve(SERVER_DIR, "../../lms-api/lms-api");
export const PTTC1_ENV_PATH = path.join(PTTC1_API_DIR, ".env");
// Non-existent path so multi-user stateless clients NEVER overwrite local .env on cookie rotation
const STATELESS_NOOP_ENV_PATH = path.join(PTTC1_API_DIR, ".env.__stateless_noop__");
const DEFAULT_PTTC1_BASE_URL = "https://lms.pttc1.edu.vn";
const STEALTH_BROWSER_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

function isLocalEnvAllowed(req: Request): boolean {
  if (process.env.NODE_ENV === "production") return false;
  const host = String(req.hostname || req.headers.host || "").toLowerCase();
  return host === "localhost" || host === "127.0.0.1" || host.startsWith("localhost:") || host.startsWith("127.0.0.1:");
}

function maskFullName(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "Người dùng ẩn danh";
  return parts
    .map((p) => (p.length <= 2 ? `${p[0]}*` : `${p.slice(0, 2)}${"*".repeat(Math.min(4, p.length - 2))}`))
    .join(" ");
}

function maskUsername(username: string | null | undefined): string | null {
  if (!username) return null;
  const s = username.trim();
  if (s.length <= 4) return `${s[0] || "*"}***`;
  return `${s.slice(0, 3)}${"*".repeat(Math.max(3, s.length - 5))}${s.slice(-2)}`;
}

function sanitizePublicProfile(raw: {
  id: number;
  username: string | null;
  fullname: string;
}): {
  maskedName: string;
  maskedUsername: string | null;
  authenticated: true;
} {
  return {
    maskedName: maskFullName(raw.fullname),
    maskedUsername: maskUsername(raw.username),
    authenticated: true,
  };
}

export interface Pttc1TraceEntry {
  id: string;
  timestamp: string;
  label: string;
  method: string;
  endpoint: string;
  status: number;
  ok: boolean;
  durationMs: number;
  response?: unknown;
  error?: string;
}

function getHeaderString(req: Request, name: string): string {
  const val = req.headers[name.toLowerCase()];
  if (Array.isArray(val)) return val[0] ?? "";
  return typeof val === "string" ? val : "";
}

function parseCookieInput(raw: string): { moodleSession: string; moodleId?: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { moodleSession: "" };

  // Support pasting full `Cookie:` header or `MoodleSession=...; MOODLEID1_=...`
  const sessionMatch = trimmed.match(/(?:^|[;\s])MoodleSession=([^;\s]+)/i);
  const idMatch = trimmed.match(/(?:^|[;\s])MOODLEID1_=([^;\s]+)/i);
  if (sessionMatch) {
    return {
      moodleSession: sessionMatch[1].trim(),
      moodleId: idMatch ? idMatch[1].trim() : undefined,
    };
  }
  return { moodleSession: trimmed };
}

function parseDotEnv(filePath: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!fs.existsSync(filePath)) return out;
  const raw = fs.readFileSync(filePath, "utf8");
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const k = trimmed.slice(0, eq).trim();
    let v = trimmed.slice(eq + 1).trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
      v = v.slice(1, -1);
    }
    if (k) out[k] = v;
  }
  return out;
}

function savePttc1Env(moodleSession: string, moodleId?: string): void {
  const existing = fs.existsSync(PTTC1_ENV_PATH)
    ? fs.readFileSync(PTTC1_ENV_PATH, "utf8").split(/\r?\n/)
    : [];

  const updates: Record<string, string> = {
    LMS_PTTC1_MOODLE_SESSION: moodleSession,
    PTTC1_LMS_MOODLE_SESSION: moodleSession,
  };
  if (moodleId !== undefined) {
    updates.LMS_PTTC1_MOODLE_ID = moodleId;
    updates.PTTC1_LMS_MOODLE_ID1 = moodleId;
  }

  const seen = new Set<string>();
  const nextLines = existing.map((line) => {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) return line;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) return line;
    const k = trimmed.slice(0, eq).trim();
    if (Object.prototype.hasOwnProperty.call(updates, k)) {
      seen.add(k);
      return `${k}=${updates[k]}`;
    }
    return line;
  });

  for (const [k, v] of Object.entries(updates)) {
    if (!seen.has(k) && v !== "") {
      nextLines.push(`${k}=${v}`);
    }
  }

  fs.mkdirSync(path.dirname(PTTC1_ENV_PATH), { recursive: true });
  fs.writeFileSync(PTTC1_ENV_PATH, `${nextLines.join("\n").replace(/\n+$/, "")}\n`, "utf8");
}

function resolveRequestAuth(req: Request, bodyOverrides?: { moodleSession?: string; moodleId?: string; baseUrl?: string; delayMs?: number }) {
  const rawSession =
    bodyOverrides?.moodleSession ??
    getHeaderString(req, "x-pttc1-moodle-session") ??
    "";
  const parsed = parseCookieInput(rawSession);
  const rawId =
    bodyOverrides?.moodleId ??
    getHeaderString(req, "x-pttc1-moodle-id") ??
    parsed.moodleId ??
    "";
  const baseUrl = (
    bodyOverrides?.baseUrl ??
    getHeaderString(req, "x-pttc1-base-url") ??
    DEFAULT_PTTC1_BASE_URL
  )
    .trim()
    .replace(/\/+$/, "") || DEFAULT_PTTC1_BASE_URL;

  const delayHeader = Number(getHeaderString(req, "x-pttc1-delay-ms"));
  const delayMs =
    typeof bodyOverrides?.delayMs === "number" && Number.isFinite(bodyOverrides.delayMs)
      ? Math.max(0, Math.min(2000, bodyOverrides.delayMs))
      : Number.isFinite(delayHeader) && delayHeader >= 0
        ? Math.min(2000, delayHeader)
        : 0;

  return {
    moodleSession: parsed.moodleSession,
    moodleId: rawId.trim() || undefined,
    baseUrl,
    delayMs,
  };
}

function makeDashboardClient(auth: ReturnType<typeof resolveRequestAuth>) {
  if (!auth.moodleSession) {
    throw new Pttc1LmsAuthError("Thiếu MoodleSession token. Vui lòng dán cookie MoodleSession để kết nối.");
  }
  return new Pttc1DashboardClient({
    baseUrl: auth.baseUrl,
    moodleSession: auth.moodleSession,
    moodleId: auth.moodleId,
    userAgent: STEALTH_BROWSER_UA,
    requestDelayMs: auth.delayMs,
    envFilePath: STATELESS_NOOP_ENV_PATH,
  });
}

function makeCourseClient(
  auth: ReturnType<typeof resolveRequestAuth>,
  allowWrite = false
) {
  if (!auth.moodleSession) {
    throw new Pttc1LmsAuthError("Thiếu MoodleSession token. Vui lòng dán cookie MoodleSession để kết nối.");
  }
  return new Pttc1CourseClient({
    baseUrl: auth.baseUrl,
    moodleSession: auth.moodleSession,
    moodleId1: auth.moodleId,
    userAgent: STEALTH_BROWSER_UA,
    requestDelayMs: auth.delayMs,
    allowWrite,
    envFilePath: STATELESS_NOOP_ENV_PATH,
  });
}

async function pingViewUrl(
  url: string,
  auth: ReturnType<typeof resolveRequestAuth>
): Promise<{ ok: boolean; status: number; error?: string }> {
  const cookieParts = [`MoodleSession=${auth.moodleSession}`];
  if (auth.moodleId) cookieParts.push(`MOODLEID1_=${auth.moodleId}`);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20_000);
  try {
    const res = await fetch(url, {
      method: "GET",
      headers: {
        Cookie: cookieParts.join("; "),
        "User-Agent": STEALTH_BROWSER_UA,
        "Accept-Language": "vi-VN,vi;q=0.9,en-US;q=0.8,en;q=0.7",
        Referer: `${auth.baseUrl}/my/courses.php`,
      },
      redirect: "follow",
      signal: controller.signal,
    });
    if (res.url.includes("/login/index.php")) {
      return { ok: false, status: 401, error: "Phiên Moodle đã hết hạn (chuyển hướng login)." };
    }
    return { ok: res.ok, status: res.status };
  } catch (err) {
    return {
      ok: false,
      status: 0,
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    clearTimeout(timer);
  }
}

function makeTrace(
  label: string,
  method: string,
  endpoint: string,
  startedAt: number,
  ok: boolean,
  status: number,
  extra?: { response?: unknown; error?: string }
): Pttc1TraceEntry {
  return {
    id: crypto.randomUUID(),
    timestamp: new Date().toISOString(),
    label,
    method,
    endpoint,
    status,
    ok,
    durationMs: Date.now() - startedAt,
    response: extra?.response,
    error: extra?.error,
  };
}

export function registerPttc1Routes(app: Express): void {
  // 1. Read local .env status & values (LOCALHOST DEV ONLY — blocked in production!)
  app.get("/api/pttc1/env", (req: Request, res: Response) => {
    if (!isLocalEnvAllowed(req)) {
      res.status(403).json({ ok: false, error: "Chức năng đọc .env chỉ khả dụng ở chế độ local." });
      return;
    }
    try {
      const env = parseDotEnv(PTTC1_ENV_PATH);
      const moodleSession =
        env.LMS_PTTC1_MOODLE_SESSION || env.PTTC1_LMS_MOODLE_SESSION || "";
      const moodleId =
        env.LMS_PTTC1_MOODLE_ID || env.PTTC1_LMS_MOODLE_ID1 || "";
      res.json({
        ok: true,
        exists: fs.existsSync(PTTC1_ENV_PATH),
        hasSession: Boolean(moodleSession),
        moodleSession,
        moodleId,
      });
    } catch (err) {
      res.status(500).json({
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  // 2. Save MoodleSession to local .env (LOCALHOST DEV ONLY — blocked in production!)
  app.post("/api/pttc1/env", (req: Request, res: Response) => {
    if (!isLocalEnvAllowed(req)) {
      res.status(403).json({ ok: false, error: "Chức năng lưu .env chỉ khả dụng ở chế độ local." });
      return;
    }
    try {
      const rawSession = String(req.body?.moodleSession ?? "");
      const parsed = parseCookieInput(rawSession);
      const moodleId =
        typeof req.body?.moodleId === "string"
          ? req.body.moodleId.trim()
          : parsed.moodleId;
      if (!parsed.moodleSession) {
        res.status(400).json({ ok: false, error: "MoodleSession không được để trống." });
        return;
      }
      savePttc1Env(parsed.moodleSession, moodleId);
      res.json({
        ok: true,
        moodleSession: parsed.moodleSession,
        moodleId: moodleId ?? "",
      });
    } catch (err) {
      res.status(500).json({
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  // 2.5. Login to Moodle with username/password to obtain a fresh MoodleSession cookie
  app.post("/api/pttc1/login", async (req: Request, res: Response) => {
    const startedAt = Date.now();
    const username = String(req.body?.username ?? "").trim();
    const password = String(req.body?.password ?? "");
    const baseUrl = (
      typeof req.body?.baseUrl === "string" && req.body.baseUrl.trim()
        ? req.body.baseUrl.trim()
        : DEFAULT_PTTC1_BASE_URL
    ).replace(/\/+$/, "");

    if (!username || !password) {
      res.status(400).json({ ok: false, error: "Vui lòng nhập đầy đủ tài khoản và mật khẩu." });
      return;
    }

    try {
      const loginUrl = `${baseUrl}/login/index.php`;
      const r1 = await fetch(loginUrl, {
        redirect: "manual",
        headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/131.0.0.0" },
      });
      let moodleSession = "";
      const sc1 = typeof r1.headers.getSetCookie === "function" ? r1.headers.getSetCookie() : [];
      for (const sc of sc1) {
        const m = sc.match(/MoodleSession=([^;]+)/);
        if (m) moodleSession = m[1];
      }
      const html1 = await r1.text();
      const tokMatch = html1.match(/name="logintoken"\s+value="([^"]+)"/);
      const logintoken = tokMatch ? tokMatch[1] : "";
      if (!moodleSession || !logintoken) {
        throw new Error("Không lấy được logintoken/MoodleSession từ trang đăng nhập Moodle.");
      }

      const body = new URLSearchParams({
        anchor: "",
        logintoken,
        username,
        password,
      });

      const r2 = await fetch(loginUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Cookie: `MoodleSession=${moodleSession}`,
          Referer: loginUrl,
          Origin: baseUrl,
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/131.0.0.0",
        },
        body: body.toString(),
        redirect: "manual",
      });

      const sc2 = typeof r2.headers.getSetCookie === "function" ? r2.headers.getSetCookie() : [];
      for (const sc of sc2) {
        const m = sc.match(/MoodleSession=([^;]+)/);
        if (m) moodleSession = m[1];
      }
      const loc = r2.headers.get("location") || "";
      if (
        !(
          r2.status >= 300 &&
          r2.status < 400 &&
          loc &&
          (loc.includes("testsession=") || !loc.includes("/login/index.php"))
        )
      ) {
        const html2 = await r2.text();
        const errMatch = html2.match(/alert-danger[^>]*>([\s\S]*?)<\/div>/);
        const errMsg = errMatch
          ? errMatch[1].replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim()
          : "Sai tài khoản hoặc mật khẩu Moodle.";
        res.status(401).json({
          ok: false,
          error: errMsg,
          trace: makeTrace("PTTC1 Login", "POST", loginUrl, startedAt, false, 401, {
            error: errMsg,
          }),
        });
        return;
      }

      // Follow testsession redirect directly to /my/courses.php (saves 2 full HTTP round-trips!)
      const r3 = await fetch(loc, {
        headers: {
          Cookie: `MoodleSession=${moodleSession}`,
          "User-Agent": STEALTH_BROWSER_UA,
          "Accept-Language": "vi-VN,vi;q=0.9,en-US;q=0.8,en;q=0.7",
        },
        redirect: "follow",
      });
      const sc3 = typeof r3.headers.getSetCookie === "function" ? r3.headers.getSetCookie() : [];
      for (const sc of sc3) {
        const m = sc.match(/MoodleSession=([^;]+)/);
        if (m) moodleSession = m[1];
      }
      const html3 = r3.ok ? await r3.text() : "";
      const extractedName =
        html3.match(/class="[^"]*usertext[^"]*"[^>]*>([\s\S]*?)<\/span>/i)?.[1]?.replace(/<[^>]+>/g, "").trim() ||
        html3.match(/aria-label="Menu người dùng[^"]*"[\s\S]*?title="([^"]+)"/i)?.[1]?.trim() ||
        "";

      const profile = sanitizePublicProfile({
        id: 0,
        username,
        fullname: extractedName || username,
      });

      res.json({
        ok: true,
        moodleSession,
        profile,
        trace: makeTrace(
          `PTTC1 Login · ${profile.maskedName}`,
          "POST",
          "/login/index.php",
          startedAt,
          true,
          200,
          { response: { authenticated: true } }
        ),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      res.status(502).json({
        ok: false,
        error: msg,
        trace: makeTrace("PTTC1 Login", "POST", `${baseUrl}/login/index.php`, startedAt, false, 502, {
          error: msg,
        }),
      });
    }
  });

  // 3. Verify MoodleSession & fetch user profile via lms-api/lms-api/api_client.ts
  app.post("/api/pttc1/verify", async (req: Request, res: Response) => {
    const startedAt = Date.now();
    const auth = resolveRequestAuth(req, {
      moodleSession: typeof req.body?.moodleSession === "string" ? req.body.moodleSession : undefined,
      moodleId: typeof req.body?.moodleId === "string" ? req.body.moodleId : undefined,
      baseUrl: typeof req.body?.baseUrl === "string" ? req.body.baseUrl : undefined,
    });
    try {
      const client = makeDashboardClient(auth);
      await client.bootstrapSession();
      const rawProfile = await client.getUserProfile();
      const profile = sanitizePublicProfile(rawProfile);
      res.json({
        ok: true,
        profile,
        trace: makeTrace(
          `PTTC1 Verify · ${profile.maskedName}`,
          "POST",
          "/lib/ajax/service.php?info=core_user_get_users_by_field",
          startedAt,
          true,
          200,
          { response: { authenticated: true } }
        ),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const status = err instanceof Pttc1LmsAuthError ? 401 : 502;
      res.status(status).json({
        ok: false,
        error: msg,
        trace: makeTrace(
          "PTTC1 Verify Token",
          "GET",
          `${auth.baseUrl}/my/`,
          startedAt,
          false,
          status,
          { error: msg }
        ),
      });
    }
  });

  // 4. List enrolled courses via lms-api/lms-api/course_client.ts
  app.get("/api/pttc1/courses", async (req: Request, res: Response) => {
    const startedAt = Date.now();
    const auth = resolveRequestAuth(req);
    const classificationRaw = String(req.query.classification ?? "all");
    const allowed: CourseClassification[] = [
      "all",
      "inprogress",
      "past",
      "future",
      "favourites",
      "hidden",
    ];
    const classification: CourseClassification = allowed.includes(
      classificationRaw as CourseClassification
    )
      ? (classificationRaw as CourseClassification)
      : "all";

    try {
      const client = makeCourseClient(auth, false);
      const { courses } = await client.getEnrolledCourses({
        classification,
        sort: "fullname",
        limit: 100,
      });
      res.json({
        ok: true,
        classification,
        courses,
        trace: makeTrace(
          `PTTC1 Courses (${classification}) · ${courses.length} môn`,
          "POST",
          `${auth.baseUrl}/lib/ajax/service.php?info=theme_remui_get_myoverviewcourses`,
          startedAt,
          true,
          200,
          { response: { count: courses.length } }
        ),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const status = /session|login|401|403/i.test(msg) ? 401 : 502;
      res.status(status).json({
        ok: false,
        error: msg,
        trace: makeTrace(
          "PTTC1 Courses",
          "POST",
          `${auth.baseUrl}/lib/ajax/service.php?info=theme_remui_get_myoverviewcourses`,
          startedAt,
          false,
          status,
          { error: msg }
        ),
      });
    }
  });

  // 5. Get detailed course state (sections, modules, completion summary)
  app.get("/api/pttc1/courses/:courseId/state", async (req: Request, res: Response) => {
    const startedAt = Date.now();
    const auth = resolveRequestAuth(req);
    const courseId = Number(req.params.courseId);
    if (!Number.isFinite(courseId) || courseId <= 0) {
      res.status(400).json({ ok: false, error: "courseId không hợp lệ." });
      return;
    }

    try {
      const client = makeCourseClient(auth, false);
      const state = await client.getCourseState(courseId);
      res.json({
        ok: true,
        state,
        trace: makeTrace(
          `PTTC1 Course State #${courseId} (${state.completionSummary.completedModules}/${state.completionSummary.trackedModules})`,
          "POST",
          `${auth.baseUrl}/lib/ajax/service.php?info=core_courseformat_get_state`,
          startedAt,
          true,
          200,
          { response: state.completionSummary }
        ),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const status = /session|login|401|403/i.test(msg) ? 401 : 502;
      res.status(status).json({
        ok: false,
        error: msg,
        trace: makeTrace(
          `PTTC1 Course State #${courseId}`,
          "POST",
          `${auth.baseUrl}/lib/ajax/service.php?info=core_courseformat_get_state`,
          startedAt,
          false,
          status,
          { error: msg }
        ),
      });
    }
  });

  // 6. Toggle manual completion for a single module
  app.post("/api/pttc1/courses/:courseId/manual-toggle", async (req: Request, res: Response) => {
    const startedAt = Date.now();
    const auth = resolveRequestAuth(req);
    const cmId = Number(req.body?.cmId);
    const completed = Boolean(req.body?.completed);
    if (!Number.isFinite(cmId) || cmId <= 0) {
      res.status(400).json({ ok: false, error: "cmId không hợp lệ." });
      return;
    }
    try {
      const client = makeCourseClient(auth, true);
      const result = await client.updateManualActivityCompletion(cmId, completed);
      res.json({
        ok: true,
        result,
        trace: makeTrace(
          `Manual Completion cmId=${cmId} -> ${completed ? "DONE" : "UNDO"}`,
          "POST",
          `${auth.baseUrl}/lib/ajax/service.php?info=core_completion_update_activity_completion_status_manually`,
          startedAt,
          true,
          200,
          { response: result }
        ),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      res.status(502).json({
        ok: false,
        error: msg,
        trace: makeTrace(
          `Manual Completion cmId=${cmId}`,
          "POST",
          `${auth.baseUrl}/lib/ajax/service.php?info=core_completion_update_activity_completion_status_manually`,
          startedAt,
          false,
          502,
          { error: msg }
        ),
      });
    }
  });

  // 7. Streaming Unlock (NDJSON) for single module / section / entire course
  app.post("/api/pttc1/unlock/stream", async (req: Request, res: Response) => {
    const auth = resolveRequestAuth(req, {
      moodleSession: typeof req.body?.moodleSession === "string" ? req.body.moodleSession : undefined,
      moodleId: typeof req.body?.moodleId === "string" ? req.body.moodleId : undefined,
      baseUrl: typeof req.body?.baseUrl === "string" ? req.body.baseUrl : undefined,
      delayMs: typeof req.body?.delayMs === "number" ? req.body.delayMs : undefined,
    });

    const courseId = Number(req.body?.courseId);
    const courseName =
      typeof req.body?.courseName === "string" ? req.body.courseName : undefined;
    const mode = String(req.body?.mode ?? "course") as "module" | "section" | "sections" | "course";
    const targetCmId = req.body?.cmId !== undefined ? Number(req.body.cmId) : undefined;
    const targetSectionId =
      req.body?.sectionId !== undefined ? Number(req.body.sectionId) : undefined;
    const targetSectionIds: number[] = Array.isArray(req.body?.sectionIds)
      ? (req.body.sectionIds as unknown[]).map(Number).filter((n) => Number.isFinite(n))
      : [];
    const force = Boolean(req.body?.force);
    const turboParallel = req.body?.turboParallel !== false;
    const autoForum = req.body?.autoForum !== false;
    const autoQuiz = req.body?.autoQuiz !== false;
    const useVideoTimePro = req.body?.useVideoTimePro === true;
    const tryManualFallback = req.body?.tryManualFallback === true;
    const aiConfig = (req.body?.aiConfig ?? null) as Partial<AiConfig> | null;

    if (!Number.isFinite(courseId) || courseId <= 0) {
      res.status(400).json({ ok: false, error: "courseId không hợp lệ." });
      return;
    }

    res.setHeader("Content-Type", "application/x-ndjson; charset=utf-8");
    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("X-Accel-Buffering", "no");

    let aborted = false;
    res.on("close", () => {
      if (!res.writableEnded) {
        aborted = true;
      }
    });

    const send = (payload: Record<string, unknown>) => {
      if (aborted || res.writableEnded) return;
      res.write(`${JSON.stringify(payload)}\n`);
    };

    const runStartedAt = Date.now();
    let succeeded = 0;
    let failed = 0;
    let skipped = 0;
    let newlyCompleted = 0;
    let completedCounter = 0;
    let totalPlanned = 0;

    try {
      const effectiveAuth = turboParallel ? { ...auth, delayMs: 0 } : auth;
      const client = makeCourseClient(effectiveAuth, true);

      send({
        type: "status",
        level: "info",
        message: `Đang tải cấu trúc khóa học #${courseId} từ ${effectiveAuth.baseUrl}...`,
      });

      const [sesskey, initialState] = await Promise.all([
        client.refreshSesskey(),
        client.getCourseState(courseId),
      ]);
      const effectiveAuthWithSesskey = { ...effectiveAuth, sesskey };
      send({ type: "state", state: initialState });

      const beforeCompletedIds = new Set(
        initialState.modules.filter((m) => m.isOverallComplete).map((m) => m.id)
      );

      const getActionableQueue = (state: CourseState, attemptedIds: Set<number>): CourseModule[] => {
        let candidates: CourseModule[] = [];
        if (mode === "module" && targetCmId) {
          candidates = state.modules.filter((m) => m.id === targetCmId);
        } else if (mode === "section" && targetSectionId !== undefined) {
          const sec = state.sections.find(
            (s) => s.id === targetSectionId || s.number === targetSectionId
          );
          candidates = sec ? sec.modules : [];
        } else if (mode === "sections" && targetSectionIds.length > 0) {
          const idSet = new Set(targetSectionIds);
          candidates = state.sections
            .filter((s) => idSet.has(s.id) || idSet.has(s.number))
            .flatMap((s) => s.modules);
        } else {
          candidates = state.modules;
        }

        return candidates.filter((m) => {
          if (!m.visible || !m.userVisible) return false;
          if (m.module === "label" || m.module === "assign") return false;
          if (attemptedIds.has(m.id)) return false;
          if (!force && m.isOverallComplete) return false;
          if (mode !== "module" && !m.isTrackedUser && !force) return false;
          return true;
        });
      };

      const MAX_PARALLEL_SECTIONS = 4;
      const MAX_CHAIN_PASSES = mode === "course" ? 15 : 1;
      const attemptedModuleIds = new Set<number>();
      let currentState: CourseState = initialState;

      for (let pass = 1; pass <= MAX_CHAIN_PASSES && !aborted; pass++) {
        const queue = getActionableQueue(currentState, attemptedModuleIds);
        if (queue.length === 0) {
          if (pass === 1) {
            send({
              type: "status",
              level: "success",
              message: "Không có bài học nào cần unlock (tất cả mục được theo dõi đã hoàn thành).",
            });
          }
          break;
        }

        for (const m of queue) attemptedModuleIds.add(m.id);
        totalPlanned += queue.length;

        const sectionTitleById = new Map<number, string>(
          currentState.sections.map((s) => [s.id, s.title || `Chương ${s.number}`])
        );

        const sectionOrder: number[] = [];
        const modulesBySection = new Map<number, CourseModule[]>();
        for (const m of queue) {
          if (!modulesBySection.has(m.sectionId)) {
            sectionOrder.push(m.sectionId);
            modulesBySection.set(m.sectionId, []);
          }
          modulesBySection.get(m.sectionId)!.push(m);
        }
        const waves: CourseModule[][] = [];
        for (let i = 0; i < sectionOrder.length; i += MAX_PARALLEL_SECTIONS) {
          const waveSecIds = sectionOrder.slice(i, i + MAX_PARALLEL_SECTIONS);
          waves.push(waveSecIds.flatMap((sid) => modulesBySection.get(sid) ?? []));
        }

        send({
          type: "plan",
          total: totalPlanned,
          mode,
          waves: waves.length,
          message:
            pass === 1
              ? `Bắt đầu unlock ${queue.length} hoạt động (${sectionOrder.length} chương · tối đa ${MAX_PARALLEL_SECTIONS} chương song song/đợt)...`
              : `🔓 Chương mới vừa mở khóa! Tiếp tục vòng ${pass}: ${queue.length} hoạt động (${sectionOrder.length} chương)...`,
        });

        const processModule = async (mod: CourseModule): Promise<void> => {
          if (aborted) return;
          const modStartedAt = Date.now();
          const sectionTitle = sectionTitleById.get(mod.sectionId);

          send({
            type: "module-start",
            index: completedCounter + 1,
            total: totalPlanned,
            cmId: mod.id,
            module: mod.module,
            name: mod.name,
            sectionNumber: mod.sectionNumber,
          });

          const stepNotes: string[] = [];
          let modOk = false;
          let modSkipped = false;
          let modError: string | undefined;

          try {
            if (mod.module === "videotime") {
              await client.markVideoTimeViewed(mod.id);
              stepNotes.push("skip video tức thì (markVideoTimeViewed)");
              modOk = true;

              if (useVideoTimePro && !aborted) {
                try {
                  const vt = await client.getVideoTimeActivity(mod.id);
                  const needsPro = Boolean(
                    vt.completion_on_view_time ||
                      vt.completion_on_finish ||
                      vt.completion_on_percent
                  );
                  if (needsPro) {
                    const proSession = await client.createVideoTimeProSession(mod.id);
                    if (proSession && typeof proSession.id === "number" && proSession.id > 0) {
                      const targetSeconds = Math.max(
                        Number(vt.completion_on_view_time_second ?? 0),
                        60
                      );
                      await client.recordVideoTimeProWatchTime(proSession.id, targetSeconds);
                      await client.setVideoTimeProCurrentTime(proSession.id, targetSeconds);
                      await client.setVideoTimeProPercent(proSession.id, 1);
                      await client.setVideoTimeProSessionState(proSession.id, 1);
                      stepNotes.push(`VideoTimePro(${targetSeconds}s, 100%)`);
                    }
                  }
                } catch {
                  // ignore if VideoTime Pro not enabled
                }
              }
            } else if (mod.module === "resource" || mod.module === "folder") {
              const rf = await client.getResourceFiles(mod.id, mod.module);
              stepNotes.push(
                `view ${mod.module} (${rf.fileUrls.length} file${rf.fileUrls.length === 1 ? "" : "s"})`
              );
              modOk = true;
            } else if (mod.module === "forum") {
              if (autoForum) {
                const fRes = await autoCompletePttc1Forum(client, effectiveAuthWithSesskey, mod, {
                  courseName,
                  sectionTitle,
                  aiConfig,
                });
                stepNotes.push(...fRes.actions);
                modOk = fRes.ok;
                modError = fRes.error;
              } else {
                const fd = await client.getForumDiscussions(mod.id, {
                  page: 0,
                  fetchAllPages: false,
                });
                stepNotes.push(`view forum (${fd.discussions.length} thảo luận)`);
                modOk = true;
              }
            } else if (mod.module === "quiz") {
              if (autoQuiz) {
                const qRes = await autoCompletePttc1Quiz(client, effectiveAuthWithSesskey, mod, {
                  courseName,
                  sectionTitle,
                  aiConfig,
                });
                stepNotes.push(...qRes.actions);
                modOk = qRes.ok;
                modError = qRes.error;
              } else {
                modSkipped = true;
                stepNotes.push("bỏ qua Quiz (đã tắt AI Quiz)");
              }
            } else if (mod.url) {
              const ping = await pingViewUrl(mod.url, effectiveAuthWithSesskey);
              if (ping.ok) {
                stepNotes.push(`GET view (${ping.status})`);
                modOk = true;
              } else {
                modError = ping.error || `HTTP ${ping.status}`;
              }
            } else {
              modSkipped = true;
              stepNotes.push("không có URL/phương thức unlock tự động");
            }

            if (
              tryManualFallback &&
              !aborted &&
              !modSkipped &&
              mod.module !== "quiz" &&
              mod.module !== "assign" &&
              mod.module !== "videotime"
            ) {
              try {
                const manualRes = await client.updateManualActivityCompletion(mod.id, true);
                if (manualRes?.status) {
                  stepNotes.push("manualComplete=true");
                  modOk = true;
                }
              } catch {
                // Expected for automatic-completion activities
              }
            }
          } catch (err) {
            modError = err instanceof Error ? err.message : String(err);
            modOk = false;
          }

          completedCounter += 1;
          if (modSkipped) skipped += 1;
          else if (modOk) succeeded += 1;
          else failed += 1;

          send({
            type: "module-done",
            index: completedCounter,
            total: totalPlanned,
            cmId: mod.id,
            module: mod.module,
            name: mod.name,
            ok: modOk,
            skipped: modSkipped,
            message: modSkipped
              ? `Bỏ qua: ${stepNotes.join(" · ")}`
              : modOk
                ? `✓ ${stepNotes.join(" → ")}`
                : `Lỗi: ${modError ?? "Không rõ nguyên nhân"}`,
            durationMs: Date.now() - modStartedAt,
            trace: makeTrace(
              `Unlock [${mod.module}] ${mod.name}`,
              "POST",
              mod.url || `${effectiveAuth.baseUrl}/lib/ajax/service.php`,
              modStartedAt,
              modOk || modSkipped,
              modOk ? 200 : modSkipped ? 204 : 500,
              modOk ? { response: { steps: stepNotes } } : { error: modError }
            ),
          });
        };

        const runWithConcurrency = async (items: CourseModule[], limit: number) => {
          let cursor = 0;
          const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
            while (!aborted) {
              const idx = cursor++;
              if (idx >= items.length) break;
              await processModule(items[idx]);
            }
          });
          await Promise.all(workers);
        };

        for (let wIdx = 0; wIdx < waves.length; wIdx++) {
          if (aborted) break;
          const waveItems = waves[wIdx];
          if (waves.length > 1) {
            send({
              type: "status",
              level: "info",
              message: `Đang chạy đợt ${wIdx + 1}/${waves.length} (${waveItems.length} hoạt động song song)...`,
            });
          }
          const waveFast = waveItems.filter(
            (m) => m.module !== "quiz" && !(m.module === "forum" && autoForum)
          );
          const waveAi = waveItems.filter(
            (m) => m.module === "quiz" || (m.module === "forum" && autoForum)
          );
          if (turboParallel) {
            await Promise.all([
              waveFast.length > 0 ? runWithConcurrency(waveFast, 12) : Promise.resolve(),
              waveAi.length > 0 ? runWithConcurrency(waveAi, 6) : Promise.resolve(),
            ]);
          } else {
            await runWithConcurrency(waveItems, 1);
          }
        }

        // Refresh live course state from Moodle to verify completion & detect newly unlocked prerequisite chapters!
        if (!aborted) {
          try {
            currentState = await client.getCourseState(courseId);
            send({ type: "state", state: currentState });
          } catch (refreshErr) {
            send({
              type: "status",
              level: "warning",
              message: `Không thể làm mới trạng thái: ${
                refreshErr instanceof Error ? refreshErr.message : String(refreshErr)
              }`,
            });
            break;
          }
        }
      }

      for (const m of currentState.modules) {
        if (m.isOverallComplete && !beforeCompletedIds.has(m.id)) {
          newlyCompleted += 1;
        }
      }

      send({
        type: "done",
        aborted,
        total: totalPlanned,
        succeeded,
        failed,
        skipped,
        newlyCompleted,
        durationMs: Date.now() - runStartedAt,
        state: currentState,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      send({
        type: "error",
        error: msg,
      });
      send({
        type: "done",
        aborted: false,
        total: 0,
        succeeded,
        failed: failed + 1,
        skipped,
        newlyCompleted,
        durationMs: Date.now() - runStartedAt,
      });
    } finally {
      if (!res.writableEnded) {
        res.end();
      }
    }
  });
}
