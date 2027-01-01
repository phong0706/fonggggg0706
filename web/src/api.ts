import type {
  AiConfig,
  AnalyzeReviewResult,
  ApiEnvStatus,
  ApiTraceEntry,
  ConnectionConfig,
  CourseHomeworkSessionSummary,
  CourseMeta,
  CourseResourceItem,
  CourseSyncConfig,
  DecodedJwtInfo,
  EndpointDescriptor,
  GithubFileInput,
  GithubRepoSummary,
  GithubUserInfo,
  GlobalSearchLessonHit,
  GlobalSearchSessionHit,
  HomeworkItem,
  HomeworkOrderOption,
  HomeworkSubmission,
  HomeworkTeacherReview,
  LiveUserStats,
  NormalizedCourse,
  NormalizedLesson,
  NormalizedPractice,
  NormalizedSession,
  QuizAnswerPayload,
  StudentProfile,
  UnlockStepConfig,
} from "./types";

// Base API URL: empty by default (same-origin `/api` via Vite dev proxy or Vercel `/api/[...path]` proxy -> zero CORS!).
// Optionally set `VITE_API_URL=https://your-backend.onrender.com` for direct long-running NDJSON streams.
const RAW_API_BASE = (
  (import.meta as unknown as { env?: Record<string, string | undefined> }).env?.VITE_API_URL || ""
)
  .trim()
  .replace(/\/+$/, "");

// Endpoints handled directly by Vercel Serverless (`web/api/proxy.js`) at ~0.2-3s with ZERO Render hop.
// Always route these to same-origin `/api/...` even when `VITE_API_URL` (Render) is configured!
const SAME_ORIGIN_SERVERLESS_RE =
  /^\/api\/(?:auth\/verify|pttc1\/(?:login|verify|courses)|github\/fetch-starter|ai\/(?:default-status|code-complete|inline-edit|analyze-review|solve-homework|benchmark-gemini|benchmark-grok|benchmark-cerebras)|lms\/courses\/[^/]+\/homeworks-scan)(?:\?|$)/;

export function resolveApiUrl(path: string): string {
  const normalized = path.startsWith("/") ? path : `/${path}`;
  if (SAME_ORIGIN_SERVERLESS_RE.test(normalized)) {
    return normalized;
  }
  return RAW_API_BASE ? `${RAW_API_BASE}${normalized}` : normalized;
}

type TokenRefreshListener = (tokens: { accessToken: string; refreshToken: string }) => void;
let tokenRefreshListener: TokenRefreshListener | null = null;
let inflightSilentRefresh: Promise<{ accessToken: string; refreshToken: string } | null> | null =
  null;

type DefaultAiLimitListener = (message: string) => void;
let defaultAiLimitListener: DefaultAiLimitListener | null = null;

type ActiveAiProviderListener = (label: string) => void;
let activeAiProviderListener: ActiveAiProviderListener | null = null;

export function setTokenRefreshListener(listener: TokenRefreshListener | null): void {
  tokenRefreshListener = listener;
}

export function setDefaultAiLimitListener(listener: DefaultAiLimitListener | null): void {
  defaultAiLimitListener = listener;
}

export function setActiveAiProviderListener(listener: ActiveAiProviderListener | null): void {
  activeAiProviderListener = listener;
}

export async function fetchDefaultAiStatusApi() {
  return fetchJson<{
    ok: boolean;
    available: boolean;
    provider: string;
    model: string;
  }>("/api/ai/default-status");
}

function buildAuthHeaders(config: ConnectionConfig): Record<string, string> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  if (config.accessToken.trim()) {
    headers["X-LMS-Access-Token"] = config.accessToken.trim();
  }
  if (config.refreshToken.trim()) {
    headers["X-LMS-Refresh-Token"] = config.refreshToken.trim();
  }
  if (config.baseUrl.trim()) {
    headers["X-LMS-Base-Url"] = config.baseUrl.trim();
  }
  headers["X-LMS-Delay-Ms"] = String(config.delayMs);
  return headers;
}

async function performSilentRefresh(
  refreshToken: string,
  baseUrl?: string
): Promise<{ accessToken: string; refreshToken: string } | null> {
  if (!refreshToken.trim()) return null;
  if (inflightSilentRefresh) return inflightSilentRefresh;

  inflightSilentRefresh = (async () => {
    try {
      const res = await fetch(resolveApiUrl("/api/auth/refresh"), {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-LMS-Refresh-Token": refreshToken.trim(),
          ...(baseUrl ? { "X-LMS-Base-Url": baseUrl } : {}),
        },
        body: JSON.stringify({ refreshToken: refreshToken.trim(), baseUrl }),
      });
      if (!res.ok) return null;
      const data = (await res.json().catch(() => null)) as {
        ok?: boolean;
        accessToken?: string;
        refreshToken?: string;
      } | null;
      if (data?.ok && data.accessToken) {
        const nextTokens = {
          accessToken: data.accessToken,
          refreshToken: data.refreshToken || refreshToken.trim(),
        };
        tokenRefreshListener?.(nextTokens);
        return nextTokens;
      }
      return null;
    } catch {
      return null;
    } finally {
      inflightSilentRefresh = null;
    }
  })();

  return inflightSilentRefresh;
}

async function fetchJson<T>(url: string, init?: RequestInit, allowRetry = true): Promise<T> {
  const fullUrl = resolveApiUrl(url);
  const res = await fetch(fullUrl, init);

  // Automatic 401 Silent Refresh Interceptor (prevents random logouts on mobile/desktop!)
  if (res.status === 401 && allowRetry && !url.includes("/api/auth/refresh")) {
    const headersObj = new Headers(init?.headers);
    const rt = headersObj.get("X-LMS-Refresh-Token") || "";
    const baseUrl = headersObj.get("X-LMS-Base-Url") || undefined;
    if (rt.trim()) {
      const refreshed = await performSilentRefresh(rt, baseUrl);
      if (refreshed?.accessToken) {
        headersObj.set("X-LMS-Access-Token", refreshed.accessToken);
        headersObj.set("X-LMS-Refresh-Token", refreshed.refreshToken);
        return fetchJson<T>(url, { ...init, headers: headersObj }, false);
      }
    }
  }

  const text = await res.text();
  let parsed: unknown;
  try {
    parsed = text ? JSON.parse(text) : {};
  } catch {
    parsed = { ok: false, error: text || `HTTP ${res.status}` };
  }
  if (
    parsed &&
    typeof parsed === "object" &&
    ((parsed as Record<string, unknown>).defaultAiUnavailable === true ||
      (parsed as Record<string, unknown>).code === "DEFAULT_AI_LIMIT")
  ) {
    const errMsg =
      typeof (parsed as Record<string, unknown>).error === "string"
        ? String((parsed as Record<string, unknown>).error)
        : "AI mặc định và các cấu hình dự phòng hiện tại đều đang quá tải, hết hạn mức hoặc quá thời gian (30s). Vui lòng vào Cài đặt AI để bổ sung API Key khác.";
    defaultAiLimitListener?.(errMsg);
  }
  if (parsed && typeof parsed === "object" && (parsed as Record<string, unknown>).ok === true) {
    const pObj = parsed as Record<string, unknown>;
    if (typeof pObj.activeProviderLabel === "string" && pObj.activeProviderLabel.trim()) {
      activeAiProviderListener?.(pObj.activeProviderLabel.trim());
    } else if (typeof pObj.usedModel === "string" && pObj.usedModel.trim()) {
      const m = pObj.usedModel.trim();
      if (m.toLowerCase().includes("cloudflare")) {
        activeAiProviderListener?.("Cloudflare (Mặc định)");
      } else if (m.toLowerCase().includes("fallback:")) {
        activeAiProviderListener?.(m.split("·")[0].trim());
      }
    }
  }
  return parsed as T;
}

export async function getHealth() {
  return fetchJson<{
    ok: boolean;
    apiClientPath: string;
    endpointCatalogCount: number;
    envStatus: ApiEnvStatus;
  }>("/api/health");
}

export async function sendPresenceHeartbeat(visitorId: string, userId?: string) {
  return fetchJson<{ ok: boolean } & LiveUserStats>("/api/stats/heartbeat", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ visitorId, userId }),
  });
}

export function sendPresenceLeave(visitorId: string, userId?: string) {
  const url = resolveApiUrl("/api/stats/leave");
  const payload = JSON.stringify({ visitorId, userId });
  try {
    if (typeof navigator !== "undefined" && typeof navigator.sendBeacon === "function") {
      navigator.sendBeacon(url, new Blob([payload], { type: "application/json" }));
      return;
    }
  } catch {
    // ignore
  }
  void fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: payload,
    keepalive: true,
  }).catch(() => {});
}

export function getPresenceStreamUrl(visitorId: string, userId?: string): string {
  const qs = new URLSearchParams();
  if (visitorId) qs.set("visitorId", visitorId);
  if (userId) qs.set("userId", userId);
  return resolveApiUrl(`/api/stats/stream?${qs.toString()}`);
}

export async function getCatalog() {
  return fetchJson<{
    ok: boolean;
    count: number;
    endpoints: EndpointDescriptor[];
  }>("/api/lms/catalog");
}

export async function loadEnvTokens() {
  return fetchJson<{
    ok: boolean;
    accessToken: string;
    refreshToken: string;
    baseUrl: string;
    delayMs: number;
    exists: boolean;
    accessJwt: DecodedJwtInfo | null;
    envStatus: ApiEnvStatus;
  }>("/api/env/load", { method: "POST" });
}

export async function saveEnvTokens(config: ConnectionConfig) {
  return fetchJson<{
    ok: boolean;
    envStatus?: ApiEnvStatus;
    error?: string;
  }>("/api/env/save", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(config),
  });
}

export async function checkPublicConnectivity(config: ConnectionConfig) {
  return fetchJson<{
    ok: boolean;
    baseUrl: string;
    courses: unknown[];
    error?: string;
    traces?: ApiTraceEntry[];
  }>("/api/lms/public-check", {
    headers: buildAuthHeaders(config),
  });
}

export async function verifyToken(config: ConnectionConfig) {
  return fetchJson<{
    ok: boolean;
    jwtInfo?: DecodedJwtInfo;
    profile?: StudentProfile | null;
    error?: string;
    traces?: ApiTraceEntry[];
  }>("/api/auth/verify", {
    method: "POST",
    headers: buildAuthHeaders(config),
    body: JSON.stringify(config),
  });
}

export async function refreshAuthToken(config: ConnectionConfig) {
  return fetchJson<{
    ok: boolean;
    accessToken?: string;
    refreshToken?: string;
    jwtInfo?: DecodedJwtInfo | null;
    error?: string;
    traces?: ApiTraceEntry[];
  }>("/api/auth/refresh", {
    method: "POST",
    headers: buildAuthHeaders(config),
    body: JSON.stringify({
      refreshToken: config.refreshToken,
      baseUrl: config.baseUrl,
    }),
  });
}

export async function fetchCourses(config: ConnectionConfig) {
  return fetchJson<{
    ok: boolean;
    courses?: NormalizedCourse[];
    raw?: unknown;
    error?: string;
    traces?: ApiTraceEntry[];
  }>("/api/lms/courses", {
    headers: buildAuthHeaders(config),
  });
}

export async function fetchCourseDetail(config: ConnectionConfig, courseId: string) {
  return fetchJson<{
    ok: boolean;
    courseId?: string;
    courseMeta?: CourseMeta | null;
    sessions?: NormalizedSession[];
    progressSummary?: unknown;
    raw?: unknown;
    error?: string;
    traces?: ApiTraceEntry[];
  }>(`/api/lms/courses/${encodeURIComponent(courseId)}`, {
    headers: buildAuthHeaders(config),
  });
}

export async function fetchSessionDetail(config: ConnectionConfig, sessionId: string) {
  return fetchJson<{
    ok: boolean;
    sessionId?: string;
    lessons?: NormalizedLesson[];
    practices?: NormalizedPractice[];
    raw?: unknown;
    error?: string;
    traces?: ApiTraceEntry[];
  }>(`/api/lms/sessions/${encodeURIComponent(sessionId)}`, {
    headers: buildAuthHeaders(config),
  });
}

export async function fetchLessonDetail(config: ConnectionConfig, lessonId: string) {
  return fetchJson<{
    ok: boolean;
    lessonId?: string;
    lesson?: NormalizedLesson | null;
    raw?: unknown;
    error?: string;
    traces?: ApiTraceEntry[];
  }>(`/api/lms/lessons/${encodeURIComponent(lessonId)}`, {
    headers: buildAuthHeaders(config),
  });
}

export async function fetchQuizDetail(config: ConnectionConfig, quizId: string) {
  return fetchJson<{
    ok: boolean;
    quiz?: unknown;
    error?: string;
    traces?: ApiTraceEntry[];
  }>(`/api/lms/quizzes/${encodeURIComponent(quizId)}`, {
    headers: buildAuthHeaders(config),
  });
}

export async function fetchAiModelsApi(aiConfig: AiConfig) {
  return fetchJson<{
    ok: boolean;
    provider?: string;
    models?: string[];
    error?: string;
  }>("/api/ai/models", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ aiConfig }),
  });
}

export async function testAiConfigApi(aiConfig: AiConfig) {
  return fetchJson<{
    ok: boolean;
    provider?: string;
    model?: string;
    usedModel?: string;
    attemptedModels?: Array<{ model: string; ok: boolean; status?: number; durationMs: number; error?: string }>;
    durationMs?: number;
    sample?: string;
    error?: string;
  }>("/api/ai/test", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ aiConfig }),
  });
}

export async function solveQuizWithAiApi(params: {
  aiConfig: AiConfig;
  quiz: unknown;
  courseName?: string;
  lessonName?: string;
}) {
  return fetchJson<{
    ok: boolean;
    answers?: QuizAnswerPayload[];
    reasons?: Record<string, string>;
    solvedCount?: number;
    totalQuestions?: number;
    missingQuestionIds?: string[];
    questionTypeSummary?: Record<string, number>;
    provider?: string;
    model?: string;
    usedModel?: string;
    attemptedModels?: Array<{ model: string; ok: boolean; status?: number; durationMs: number; error?: string }>;
    durationMs?: number;
    error?: string;
    traces?: ApiTraceEntry[];
  }>("/api/ai/solve-quiz", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(params),
  });
}

export async function runSingleAction(
  config: ConnectionConfig,
  action: "open" | "video" | "reading" | "quiz" | "practice",
  body: Record<string, unknown>
) {
  return fetchJson<{
    ok: boolean;
    videoDone?: boolean;
    warning?: string;
    data?: unknown;
    resolvedPayload?: unknown;
    error?: string;
    traces?: ApiTraceEntry[];
  }>(`/api/lms/actions/${action}`, {
    method: "POST",
    headers: buildAuthHeaders(config),
    body: JSON.stringify(body),
  });
}

export async function runSilentAiQuizAction(
  config: ConnectionConfig,
  params: {
    lessonId: string;
    sessionId?: string;
    courseId?: string;
    courseName?: string;
    lessonName?: string;
    quizId?: string;
    aiConfig: AiConfig;
  }
) {
  return fetchJson<{
    ok: boolean;
    usedModel?: string;
    score?: number;
    correctCount?: number;
    totalCount?: number;
    passed?: boolean;
    data?: unknown;
    error?: string;
    traces?: ApiTraceEntry[];
  }>("/api/lms/actions/ai-quiz-silent", {
    method: "POST",
    headers: buildAuthHeaders(config),
    body: JSON.stringify(params),
  });
}

export async function runFlashcardAction(
  config: ConnectionConfig,
  params: { deckId: string; sessionName?: string }
) {
  return fetchJson<{
    ok: boolean;
    deckId?: string;
    deckName?: string;
    totalCount?: number;
    knownBefore?: number;
    knownAfter?: number;
    markedNow?: number;
    failedCount?: number;
    alreadyCompleted?: boolean;
    error?: string;
    traces?: ApiTraceEntry[];
  }>("/api/lms/actions/flashcard", {
    method: "POST",
    headers: buildAuthHeaders(config),
    body: JSON.stringify(params),
  });
}

export async function streamCourseFlashcardsSync(
  config: ConnectionConfig,
  courseId: string,
  onEvent: (event: {
    type: "start" | "status" | "deck-done" | "done";
    totalDecks?: number;
    index?: number;
    total?: number;
    sessionId?: string;
    deckId?: string;
    knownAfter?: number;
    totalCount?: number;
    markedNow?: number;
    alreadyCompleted?: boolean;
    ok?: boolean;
    message?: string;
    completedDecks?: number;
    failedDecks?: number;
    totalCardsMarked?: number;
    durationMs?: number;
    trace?: ApiTraceEntry;
  }) => void,
  signal: AbortSignal
): Promise<void> {
  const res = await fetch(
    resolveApiUrl(`/api/lms/courses/${encodeURIComponent(courseId)}/flashcards-sync`),
    {
      method: "POST",
      headers: buildAuthHeaders(config),
      body: JSON.stringify({ includeLocked: false, delayMs: Math.min(config.delayMs, 30) }),
      signal,
    }
  );
  if (!res.ok) {
    const errBody = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
    throw new Error(errBody.error || `HTTP ${res.status}`);
  }
  if (!res.body) return;

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let nl = buffer.indexOf("\n");
    while (nl >= 0) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (line) {
        try {
          onEvent(JSON.parse(line));
        } catch {
          // ignore
        }
      }
      nl = buffer.indexOf("\n");
    }
  }
  if (buffer.trim()) {
    try {
      onEvent(JSON.parse(buffer.trim()));
    } catch {
      // ignore
    }
  }
}

export async function runRawEndpoint(
  config: ConnectionConfig,
  params: {
    method: string;
    endpointPath: string;
    body?: unknown;
    requireAuth: boolean;
  }
) {
  return fetchJson<{
    ok: boolean;
    data?: unknown;
    error?: string;
    traces?: ApiTraceEntry[];
  }>("/api/lms/actions/raw", {
    method: "POST",
    headers: buildAuthHeaders(config),
    body: JSON.stringify(params),
  });
}

export interface StreamUnlockEvent {
  type: "start" | "step" | "skip" | "wait" | "status" | "done";
  sessionId?: string;
  totalLessons?: number;
  totalPractices?: number;
  lessonId?: string;
  practiceId?: string;
  lessonName?: string;
  action?: string;
  reason?: string;
  message?: string;
  index?: number;
  total?: number;
  videoDone?: boolean;
  readingDone?: boolean;
  quizPassed?: boolean;
  quizScore?: number;
  knownCount?: number;
  totalCount?: number;
  warning?: string;
  trace?: ApiTraceEntry;
  executed?: number;
  succeeded?: number;
  failed?: number;
  skipped?: number;
  quizFailed?: boolean;
  aborted?: boolean;
  stoppedOnError?: boolean;
  durationMs?: number;
}

export async function streamUnlockSession(
  config: ConnectionConfig,
  params: {
    sessionId: string;
    courseId?: string;
    courseName?: string;
    flashcardDeckId?: string;
    lessons: NormalizedLesson[];
    practices: NormalizedPractice[];
    steps: UnlockStepConfig;
    payloadTemplates: {
      video: Record<string, unknown>;
      reading: Record<string, unknown>;
      quiz: Record<string, unknown>;
      practice: Record<string, unknown>;
    };
    aiConfig?: AiConfig | null;
    useAiForQuiz?: boolean;
  },
  onEvent: (event: StreamUnlockEvent) => void,
  signal: AbortSignal
): Promise<void> {
  const res = await fetch(
    resolveApiUrl(`/api/lms/sessions/${encodeURIComponent(params.sessionId)}/unlock-run`),
    {
      method: "POST",
      headers: buildAuthHeaders(config),
      body: JSON.stringify({
        courseId: params.courseId,
        courseName: params.courseName,
        flashcardDeckId: params.flashcardDeckId,
        lessons: params.lessons.map((l) => ({
          id: l.id,
          name: l.name,
          durationTime: l.durationTime,
          hasVideo: l.hasVideo,
          hasReading: l.hasReading,
          hasQuiz: l.hasQuiz,
          quizId: l.quizId,
          locked: l.locked,
          completed: l.completed,
          videoCompleted: l.videoCompleted,
          readingCompleted: l.readingCompleted,
          quizCompleted: l.quizCompleted,
        })),
        practices: params.practices.map((p) => ({
          id: p.id,
          name: p.name,
          completed: p.completed,
        })),
        steps: {
          fetchStudyDetail: params.steps.fetchStudyDetail,
          openLesson: params.steps.openLesson,
          submitVideo: params.steps.submitVideo,
          submitReading: params.steps.submitReading,
          submitQuiz: params.steps.submitQuiz,
          submitPractice: params.steps.submitPractice,
          submitFlashcard: params.steps.submitFlashcard,
        },
        skipCompleted: params.steps.skipCompleted,
        forceAllLessonSteps: params.steps.forceAllLessonSteps,
        stopOnError: params.steps.stopOnError,
        delayMs: config.delayMs,
        payloadTemplates: params.payloadTemplates,
        aiConfig: params.aiConfig ?? null,
        useAiForQuiz: Boolean(params.useAiForQuiz),
      }),
      signal,
    }
  );

  if (!res.ok) {
    const errBody = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
    throw new Error(errBody.error || `HTTP ${res.status}`);
  }

  if (!res.body) {
    throw new Error("Trình duyệt không hỗ trợ đọc stream phản hồi.");
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let newlineIndex = buffer.indexOf("\n");
    while (newlineIndex >= 0) {
      const line = buffer.slice(0, newlineIndex).trim();
      buffer = buffer.slice(newlineIndex + 1);
      if (line) {
        try {
          onEvent(JSON.parse(line) as StreamUnlockEvent);
        } catch {
          // Ignore malformed chunk
        }
      }
      newlineIndex = buffer.indexOf("\n");
    }
  }

  if (buffer.trim()) {
    try {
      onEvent(JSON.parse(buffer.trim()) as StreamUnlockEvent);
    } catch {
      // Ignore trailing partial line
    }
  }
}

export interface StreamCourseSyncEvent {
  type:
    | "start"
    | "sync"
    | "session-start"
    | "session-done"
    | "step"
    | "skip"
    | "wait"
    | "status"
    | "done";
  courseId?: string;
  courseMeta?: CourseMeta | null;
  sessions?: NormalizedSession[];
  completedSessions?: number;
  totalSessions?: number;
  lockedSessions?: number;
  sessionId?: string;
  sessionName?: string;
  position?: number;
  sessionIndex?: number;
  totalLessons?: number;
  lessonId?: string;
  lessonName?: string;
  action?: string;
  reason?: string;
  completed?: boolean;
  videoDone?: boolean;
  readingDone?: boolean;
  quizPassed?: boolean;
  quizScore?: number;
  knownCount?: number;
  totalCount?: number;
  warning?: string;
  message?: string;
  waitedSec?: number;
  maxWaitSec?: number;
  nextRetryInSec?: number;
  attempt?: number;
  trace?: ApiTraceEntry;
  sessionsProcessed?: number;
  sessionsCompletedNow?: number;
  executed?: number;
  succeeded?: number;
  failed?: number;
  skipped?: number;
  quizFailed?: boolean;
  aborted?: boolean;
  stoppedOnError?: boolean;
  durationMs?: number;
}

export async function streamCourseAutoSync(
  config: ConnectionConfig,
  params: {
    courseId: string;
    courseName?: string;
    syncConfig: CourseSyncConfig;
    steps: UnlockStepConfig;
    payloadTemplates: {
      video: Record<string, unknown>;
      reading: Record<string, unknown>;
      quiz: Record<string, unknown>;
      practice: Record<string, unknown>;
    };
    aiConfig?: AiConfig | null;
    useAiForQuiz: boolean;
  },
  onEvent: (event: StreamCourseSyncEvent) => void,
  signal: AbortSignal
): Promise<void> {
  const res = await fetch(
    resolveApiUrl(`/api/lms/courses/${encodeURIComponent(params.courseId)}/sync-run`),
    {
      method: "POST",
      headers: buildAuthHeaders(config),
      body: JSON.stringify({
        courseName: params.courseName,
        maxSessions: params.syncConfig.maxSessions,
        steps: {
          openLesson: params.steps.openLesson,
          submitVideo: params.steps.submitVideo,
          submitReading: params.steps.submitReading,
          submitQuiz: params.steps.submitQuiz,
          submitPractice: params.steps.submitPractice,
          submitFlashcard: params.steps.submitFlashcard,
        },
        waitForVideoDone: params.syncConfig.waitForVideoDone,
        videoRetryIntervalSec: params.syncConfig.videoRetryIntervalSec,
        maxVideoWaitSec: params.syncConfig.maxVideoWaitSec,
        stopOnError: params.steps.stopOnError,
        delayMs: config.delayMs,
        payloadTemplates: params.payloadTemplates,
        aiConfig: params.aiConfig ?? null,
        useAiForQuiz: params.useAiForQuiz,
        debugSequential: Boolean(params.syncConfig.debugSequential),
      }),
      signal,
    }
  );

  if (!res.ok) {
    const errBody = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
    throw new Error(errBody.error || `HTTP ${res.status}`);
  }

  if (!res.body) {
    throw new Error("Trình duyệt không hỗ trợ đọc stream phản hồi.");
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let newlineIndex = buffer.indexOf("\n");
    while (newlineIndex >= 0) {
      const line = buffer.slice(0, newlineIndex).trim();
      buffer = buffer.slice(newlineIndex + 1);
      if (line) {
        try {
          onEvent(JSON.parse(line) as StreamCourseSyncEvent);
        } catch {
          // Ignore malformed chunk
        }
      }
      newlineIndex = buffer.indexOf("\n");
    }
  }

  if (buffer.trim()) {
    try {
      onEvent(JSON.parse(buffer.trim()) as StreamCourseSyncEvent);
    } catch {
      // Ignore trailing partial line
    }
  }
}

export interface StreamMultiSyncEvent extends StreamCourseSyncEvent {
  courseName?: string;
  totalCourses?: number;
}

export async function streamMultiCourseSync(
  config: ConnectionConfig,
  params: {
    courses: Array<{ courseId: string; courseName: string }>;
    syncConfig: CourseSyncConfig;
    steps: UnlockStepConfig;
    payloadTemplates: {
      video: Record<string, unknown>;
      reading: Record<string, unknown>;
      quiz: Record<string, unknown>;
      practice: Record<string, unknown>;
    };
    aiConfig?: AiConfig | null;
    useAiForQuiz?: boolean;
  },
  onEvent: (event: StreamMultiSyncEvent) => void,
  signal: AbortSignal
): Promise<void> {
  const res = await fetch(resolveApiUrl(`/api/lms/courses/multi-sync-run`), {
    method: "POST",
    headers: buildAuthHeaders(config),
    body: JSON.stringify({
      courses: params.courses,
      maxSessions: params.syncConfig.maxSessions || 1,
      steps: {
        openLesson: params.steps.openLesson,
        submitVideo: params.steps.submitVideo,
        submitReading: params.steps.submitReading,
        submitQuiz: params.steps.submitQuiz,
        submitPractice: params.steps.submitPractice,
        submitFlashcard: params.steps.submitFlashcard,
      },
      waitForVideoDone: params.syncConfig.waitForVideoDone,
      videoRetryIntervalSec: params.syncConfig.videoRetryIntervalSec,
      maxVideoWaitSec: params.syncConfig.maxVideoWaitSec,
      stopOnError: params.steps.stopOnError,
      delayMs: config.delayMs,
      payloadTemplates: params.payloadTemplates,
      aiConfig: params.aiConfig ?? null,
      useAiForQuiz: Boolean(params.useAiForQuiz),
    }),
    signal,
  });

  if (!res.ok) {
    const errBody = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
    throw new Error(errBody.error || `HTTP ${res.status}`);
  }
  if (!res.body) throw new Error("Trình duyệt không hỗ trợ đọc stream.");

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let nl = buffer.indexOf("\n");
    while (nl >= 0) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (line) {
        try {
          onEvent(JSON.parse(line) as StreamMultiSyncEvent);
        } catch {
          // ignore
        }
      }
      nl = buffer.indexOf("\n");
    }
  }
  if (buffer.trim()) {
    try {
      onEvent(JSON.parse(buffer.trim()) as StreamMultiSyncEvent);
    } catch {
      // ignore
    }
  }
}

// ----------------------------------------------------------------------------
// Class Quiz Sessions (Quiz Đầu Giờ / Cuối Giờ / Live Radar)
// ----------------------------------------------------------------------------

export interface ActiveClassQuizInfo {
  className?: string;
  session: {
    id: string;
    classId: string;
    subjectId?: string;
    sessionId?: string;
    quizId?: string;
    status: string;
    startedAt?: string;
  };
  quiz: {
    id: string;
    title: string;
    durationMinutes?: number;
    questions?: Array<{
      id: string;
      content: string;
      type?: string;
      options?: Array<{ id: string; content: string }>;
    }>;
  };
  result?: {
    id?: string;
    status?: string;
    score?: number | null;
    correctAnswersCount?: number;
    totalQuestionsCount?: number;
    submittedAt?: string | null;
  } | null;
}

export interface ClassQuizHistoryItem {
  quizSessionId: string;
  quizId: string;
  quizTitle: string;
  kind: "PRE_CLASS" | "POST_CLASS" | "PRACTICE" | string;
  attempt?: number;
  durationMinutes?: number;
  questionCount?: number;
  sessionStatus: "ACTIVE" | "CLOSED" | "IDLE" | string;
  startedAt?: string;
  canRetake?: boolean;
  retakeEndsAt?: string | null;
  classId: string;
  className: string;
  courseId: string;
  sessionId: string;
  sessionPosition: number;
  sessionName: string;
  result?: {
    status?: string;
    score?: number | null;
    correctAnswersCount?: number;
    totalQuestionsCount?: number;
    submittedAt?: string | null;
  } | null;
}

export async function fetchLiveClassQuizzes(config: ConnectionConfig) {
  return fetchJson<{
    ok: boolean;
    classes?: Array<{ classId: string; className: string; classCode: string; courseIds: string[] }>;
    activeQuizzes?: ActiveClassQuizInfo[];
    checkedAt?: string;
    error?: string;
    traces?: ApiTraceEntry[];
  }>("/api/lms/class-quizzes/live", {
    headers: buildAuthHeaders(config),
  });
}

export async function fetchCourseClassQuizzes(
  config: ConnectionConfig,
  courseId: string,
  forceRefresh = false
) {
  const qs = forceRefresh ? "?refresh=1" : "";
  return fetchJson<{
    ok: boolean;
    courseId?: string;
    classInfo?: { classId: string; className: string; classCode: string } | null;
    items?: ClassQuizHistoryItem[];
    cached?: boolean;
    error?: string;
    traces?: ApiTraceEntry[];
  }>(`/api/lms/class-quizzes/by-course/${encodeURIComponent(courseId)}${qs}`, {
    headers: buildAuthHeaders(config),
  });
}

export async function aiSolveSubmitClassQuiz(
  config: ConnectionConfig,
  params: {
    classId?: string;
    quizSessionId: string;
    isRetake?: boolean;
    autoSubmit?: boolean;
    aiConfig: AiConfig;
    courseName?: string;
  }
) {
  return fetchJson<{
    ok: boolean;
    submitted?: boolean;
    quizSessionId?: string;
    quizTitle?: string;
    usedModel?: string;
    solvedCount?: number;
    totalQuestions?: number;
    missingQuestionIds?: string[];
    result?: {
      score?: number;
      correctAnswersCount?: number;
      totalQuestionsCount?: number;
      status?: string;
      submittedAt?: string;
    };
    durationMs?: number;
    error?: string;
    traces?: ApiTraceEntry[];
  }>("/api/lms/class-quizzes/ai-solve-submit", {
    method: "POST",
    headers: buildAuthHeaders(config),
    body: JSON.stringify(params),
  });
}

// ----------------------------------------------------------------------------
// Homework & GitHub PAT API Helpers
// ----------------------------------------------------------------------------

export async function scanCourseHomeworks(
  config: ConnectionConfig,
  courseId: string,
  forceRefresh = false,
  knownSessions?: Array<{ id: string; name: string; position: number }>
) {
  const qs = forceRefresh ? "?refresh=1" : "";
  const usePost = Array.isArray(knownSessions) && knownSessions.length > 0;
  return fetchJson<{
    ok: boolean;
    courseId?: string;
    sessionsWithHomework?: CourseHomeworkSessionSummary[];
    cached?: boolean;
    durationMs?: number;
    error?: string;
    traces?: ApiTraceEntry[];
  }>(`/api/lms/courses/${encodeURIComponent(courseId)}/homeworks-scan${qs}`, {
    method: usePost ? "POST" : "GET",
    headers: buildAuthHeaders(config),
    ...(usePost ? { body: JSON.stringify({ sessions: knownSessions, refresh: forceRefresh }) } : {}),
  });
}

export async function fetchSessionHomeworks(
  config: ConnectionConfig,
  sessionId: string,
  forceRefresh = false
) {
  const qs = forceRefresh ? "?refresh=1" : "";
  return fetchJson<{
    ok: boolean;
    sessionId?: string;
    items?: HomeworkItem[];
    progress?: { submittedCount: number; totalCount: number; progressPct: number } | null;
    canOrder?: boolean;
    sessionResult?: {
      status?: string;
      teacherNote?: string | null;
      closedAt?: string | null;
    } | null;
    defaultDueAt?: string | null;
    submissions?: HomeworkSubmission[];
    teacherReviews?: HomeworkTeacherReview[];
    orderOptions?: HomeworkOrderOption[];
    cached?: boolean;
    error?: string;
    traces?: ApiTraceEntry[];
  }>(`/api/lms/sessions/${encodeURIComponent(sessionId)}/homeworks${qs}`, {
    headers: buildAuthHeaders(config),
  });
}

export async function fetchCourseResources(config: ConnectionConfig, courseId: string) {
  return fetchJson<{
    ok: boolean;
    courseId?: string;
    classId?: string | null;
    className?: string | null;
    items?: CourseResourceItem[];
    error?: string;
    traces?: ApiTraceEntry[];
  }>(`/api/lms/courses/${encodeURIComponent(courseId)}/resources`, {
    headers: buildAuthHeaders(config),
  });
}

export async function searchStudentContentApi(
  config: ConnectionConfig,
  query: string,
  limit = 15
) {
  return fetchJson<{
    ok: boolean;
    query?: string;
    sessions?: GlobalSearchSessionHit[];
    lessons?: GlobalSearchLessonHit[];
    error?: string;
    traces?: ApiTraceEntry[];
  }>(`/api/lms/search?q=${encodeURIComponent(query)}&limit=${limit}`, {
    headers: buildAuthHeaders(config),
  });
}

export async function submitLmsHomework(
  config: ConnectionConfig,
  params: { sessionId: string; homeworkId: string; githubUrl: string; branch?: string }
) {
  return fetchJson<{
    ok: boolean;
    data?: unknown;
    error?: string;
    traces?: ApiTraceEntry[];
  }>("/api/lms/homework/submit", {
    method: "POST",
    headers: buildAuthHeaders(config),
    body: JSON.stringify(params),
  });
}

export async function orderLmsHomework(
  config: ConnectionConfig,
  params: { sessionId: string; homeworkId: string }
) {
  return fetchJson<{
    ok: boolean;
    data?: unknown;
    error?: string;
    traces?: ApiTraceEntry[];
  }>("/api/lms/homework/order", {
    method: "POST",
    headers: buildAuthHeaders(config),
    body: JSON.stringify(params),
  });
}

export async function analyzeTeacherReviewWithAiApi(params: {
  aiConfig: AiConfig;
  title: string;
  description?: string;
  teacherFeedback: string;
  statusLabel?: string;
  courseName?: string;
  sessionName?: string;
  codeFiles: GithubFileInput[];
}) {
  return fetchJson<{ ok: boolean; error?: string } & Partial<AnalyzeReviewResult>>(
    "/api/ai/analyze-review",
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(params),
      signal: AbortSignal.timeout(75_000),
    }
  );
}

export async function solveHomeworkWithAiApi(params: {
  aiConfig: AiConfig;
  title: string;
  description: string;
  courseName?: string;
  sessionName?: string;
  sessionPosition?: number;
  starterFiles?: GithubFileInput[];
  existingRepoFiles?: GithubFileInput[];
  extraInstruction?: string;
  customStripLines?: string[];
  mode?: "solve" | "test-fix" | "review-fix";
}) {
  return fetchJson<{
    ok: boolean;
    suggestedRepoName?: string;
    commitMessage?: string;
    summary?: string;
    files?: GithubFileInput[];
    removedPolicyLines?: string[];
    usedModel?: string;
    durationMs?: number;
    error?: string;
    traces?: ApiTraceEntry[];
  }>("/api/ai/solve-homework", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(params),
    signal: AbortSignal.timeout(135_000),
  }).catch((err: unknown) => {
    const msg = err instanceof Error ? err.message : String(err);
    if (/timed?\s*out|aborted|TimeoutError/i.test(msg)) {
      throw new Error(
        "AI phản hồi quá lâu (timeout). Hệ thống đã tự đánh dấu model chậm — hãy bấm giải lại để tự động chạy bằng model nhanh nhất!"
      );
    }
    throw err;
  });
}

export interface PythonTestRunDetail {
  file: string;
  runner: string;
  ok: boolean;
  exitCode: number;
  durationMs: number;
  stdout: string;
  stderr: string;
  passedItems: string[];
  failedItems: string[];
}

export async function runPythonHomeworkApi(params: {
  files: GithubFileInput[];
  entryFile: string;
  stdin?: string;
}) {
  return fetchJson<{
    ok: boolean;
    entryFile?: string;
    exitCode?: number;
    stdout?: string;
    stderr?: string;
    durationMs?: number;
    error?: string;
  }>("/api/homework/run-python", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(params),
  });
}

export async function testPythonHomeworkApi(params: {
  files: GithubFileInput[];
  testFile?: string;
}) {
  return fetchJson<{
    ok: boolean;
    syntaxOk?: boolean;
    ranTestFile?: string | null;
    testRuns?: PythonTestRunDetail[];
    totalPassedItems?: number;
    totalFailedItems?: number;
    exitCode?: number;
    stdout?: string;
    stderr?: string;
    durationMs?: number;
    error?: string;
  }>("/api/homework/test-python", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(params),
  });
}

export async function verifyGithubTokenApi(token: string) {
  return fetchJson<{
    ok: boolean;
    user?: GithubUserInfo;
    error?: string;
  }>("/api/github/verify", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ token }),
  });
}

export async function listGithubReposApi(token: string) {
  return fetchJson<{
    ok: boolean;
    repos?: GithubRepoSummary[];
    error?: string;
  }>("/api/github/repos", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ token }),
  });
}

export async function createGithubRepoApi(
  token: string,
  params: { name: string; description?: string; isPrivate?: boolean }
) {
  return fetchJson<{
    ok: boolean;
    repo?: GithubRepoSummary;
    error?: string;
  }>("/api/github/create-repo", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ token, ...params }),
  });
}

export async function fetchGithubStarterApi(url: string, token?: string) {
  return fetchJson<{
    ok: boolean;
    url?: string;
    files?: GithubFileInput[];
    error?: string;
  }>("/api/github/fetch-starter", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ url, token }),
  });
}

export async function pushGithubFilesApi(
  token: string,
  params: {
    owner?: string;
    repo: string;
    branch?: string;
    folderPath?: string;
    commitMessage?: string;
    files: GithubFileInput[];
    createIfMissing?: boolean;
  }
) {
  return fetchJson<{
    ok: boolean;
    owner?: string;
    repo?: string;
    branch?: string;
    folderPath?: string;
    repoUrl?: string;
    submitUrl?: string;
    pushedFiles?: Array<{ path: string; sha: string; htmlUrl: string }>;
    error?: string;
    traces?: ApiTraceEntry[];
  }>("/api/github/push", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ token, ...params }),
  });
}

export async function listGithubFoldersApi(
  token: string,
  params: { owner: string; repo: string; branch?: string }
) {
  return fetchJson<{
    ok: boolean;
    branch?: string;
    folders?: string[];
    truncated?: boolean;
    error?: string;
  }>("/api/github/folders", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ token, ...params }),
  });
}

export async function fetchGithubFolderFilesApi(
  token: string,
  params: { owner: string; repo: string; branch?: string; folderPath?: string }
) {
  return fetchJson<{
    ok: boolean;
    branch?: string;
    folderPath?: string;
    files?: GithubFileInput[];
    skippedCount?: number;
    error?: string;
  }>("/api/github/folder-files", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ token, ...params }),
  });
}

export async function testGithubCopilotTokenApi(token: string) {
  return fetchJson<{
    ok: boolean;
    usedModel?: string;
    durationMs?: number;
    error?: string;
  }>("/api/github/test-copilot", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ token }),
  });
}

function stripDirectCompletionOverlap(prefix: string, completion: string): string {
  if (!completion) return "";
  const lastLine = prefix.slice(-120).split(/\r?\n/).pop() || "";
  if (lastLine.trim().length > 0 && completion.startsWith(lastLine)) {
    return completion.slice(lastLine.length);
  }
  const maxCheck = Math.min(lastLine.length, completion.length, 64);
  for (let len = maxCheck; len >= 3; len -= 1) {
    if (lastLine.endsWith(completion.slice(0, len))) {
      return completion.slice(len);
    }
  }
  return completion;
}

export async function codeCompleteWithAiApi(
  params: {
    aiConfig?: AiConfig;
    filePath: string;
    language: string;
    prefix: string;
    suffix: string;
    homeworkHint?: string;
    githubToken?: string;
    engine?: "auto" | "github" | "ai";
  },
  signal?: AbortSignal
) {
  // 0-hop Direct Browser Fast-Path (only when user chose personal AI over Cloudflare default!)
  const cfg = params.aiConfig;
  if (cfg && cfg.preferDefaultAi !== true) {
    const allCands = [cfg, ...(cfg.fallbackProviders || [])].filter(
      (c) => c && c.provider !== "ollama" && String(c.apiKey || "").trim()
    );
    const cerebrasCand = allCands.find(
      (c) =>
        String(c.apiKey || "").trim().startsWith("csk-") ||
        String(c.baseUrl || "").includes("api.cerebras.ai")
    );
    const groqCand = allCands.find(
      (c) =>
        String(c.apiKey || "").trim().startsWith("gsk_") ||
        String(c.baseUrl || "").includes("api.groq.com")
    );
    const geminiCand = allCands.find(
      (c) => c.provider === "gemini" || String(c.apiKey || "").trim().startsWith("AIza")
    );
    const fastCand = cerebrasCand || groqCand || geminiCand;

    if (fastCand) {
      const t0 = Date.now();
      const prefixTrim = params.prefix.slice(-1400);
      const suffixTrim = params.suffix.slice(0, 350);
      const isAtCommentEnd = /(?:^|\n)[ \t]*(?:#|\/\/|--)[^\n]*$/.test(prefixTrim);
      const sysPrompt =
        "Fast inline code autocomplete. Output ONLY raw code to insert at <CURSOR>. No markdown fences, no explanation, never repeat <PREFIX>. Max 6 concise lines." +
        (isAtCommentEnd ? " Cursor is at end of comment: start with '\\n'." : "");
      const usrPrompt = `Lang:${params.language}|File:${params.filePath}\n<PREFIX>${prefixTrim}<CURSOR>${suffixTrim}</SUFFIX>`;
      const apiKey = String(fastCand.apiKey || "").split(/[\r\n,;]+/)[0]?.trim() || "";

      try {
        let text = "";
        let usedModel = "";
        if ((cerebrasCand && fastCand === cerebrasCand) || (groqCand && fastCand === groqCand)) {
          const isCerebras = Boolean(cerebrasCand && fastCand === cerebrasCand);
          const chosen = String(fastCand.model || "").trim();
          const endpoint = isCerebras
            ? "https://api.cerebras.ai/v1/chat/completions"
            : "https://api.groq.com/openai/v1/chat/completions";
          usedModel = isCerebras
            ? chosen && chosen !== "auto-fastest" && chosen !== "auto" && /qwen|gpt-oss|inkling/i.test(chosen)
              ? chosen
              : "gpt-oss-120b"
            : chosen && chosen !== "auto-fastest" && chosen !== "auto" && /gpt-oss|qwen/i.test(chosen)
              ? chosen
              : "openai/gpt-oss-20b";
          const r = await fetch(endpoint, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${apiKey}`,
            },
            body: JSON.stringify({
              model: usedModel,
              temperature: 0.1,
              max_tokens: 96,
              stream: true,
              ...(!isCerebras && (usedModel.includes("gpt-oss") || usedModel.includes("qwen3"))
                ? { reasoning_effort: "low" }
                : {}),
              messages: [
                { role: "system", content: sysPrompt },
                { role: "user", content: usrPrompt },
              ],
            }),
            signal,
          });
          if (r.ok && r.body) {
            const reader = r.body.getReader();
            const dec = new TextDecoder();
            let buf = "";
            while (true) {
              const { value, done } = await reader.read();
              if (done) break;
              buf += dec.decode(value, { stream: true });
              const lines = buf.split("\n");
              buf = lines.pop() || "";
              for (const ln of lines) {
                const trimmed = ln.trim();
                if (!trimmed.startsWith("data:")) continue;
                const payload = trimmed.slice(5).trim();
                if (payload === "[DONE]") break;
                try {
                  const j = JSON.parse(payload);
                  const delta = j?.choices?.[0]?.delta?.content;
                  if (typeof delta === "string") text += delta;
                } catch {
                  // ignore partial chunk
                }
              }
              if (text.split("\n").length > 6) {
                try { await reader.cancel(); } catch {}
                break;
              }
            }
          }
        } else if (geminiCand) {
          const base = (geminiCand.baseUrl || "https://generativelanguage.googleapis.com/v1beta").replace(/\/+$/, "");
          const chosen = String(geminiCand.model || "").trim();
          usedModel =
            chosen && chosen !== "auto-fastest" && chosen !== "auto" && /flash-lite|3-flash/i.test(chosen)
              ? chosen
              : "gemini-3.1-flash-lite";
          const r = await fetch(
            `${base}/models/${encodeURIComponent(usedModel)}:generateContent?key=${encodeURIComponent(apiKey)}`,
            {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                systemInstruction: { parts: [{ text: sysPrompt }] },
                contents: [{ role: "user", parts: [{ text: usrPrompt }] }],
                generationConfig: {
                  temperature: 0.1,
                  maxOutputTokens: 96,
                  thinkingConfig: { thinkingLevel: "MINIMAL", includeThoughts: false },
                },
              }),
              signal,
            }
          );
          if (r.ok) {
            const d = await r.json();
            const parts = d?.candidates?.[0]?.content?.parts || [];
            text = parts
              .filter((p: { thought?: boolean; text?: string }) => p && !p.thought && typeof p.text === "string")
              .map((p: { text?: string }) => p.text)
              .join("");
          }
        }

        if (text.trim()) {
          let completion = text.replace(/^```[a-zA-Z0-9_-]*\r?\n/, "").replace(/\r?\n```$/, "");
          if (isAtCommentEnd && completion.trim() && !completion.startsWith("\n")) {
            completion = `\n${completion}`;
          }
          completion = stripDirectCompletionOverlap(prefixTrim, completion);
          return {
            ok: true,
            completion,
            usedModel: `${usedModel} (0-hop)`,
            durationMs: Date.now() - t0,
          };
        }
      } catch (err) {
        if (signal?.aborted) {
          throw err;
        }
        // Fall through to Vercel Serverless proxy
      }
    }
  }

  return fetchJson<{
    ok: boolean;
    completion?: string;
    usedModel?: string;
    durationMs?: number;
    cached?: boolean;
    fallbackNote?: string;
    error?: string;
  }>("/api/ai/code-complete", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(params),
    signal,
  });
}

export async function inlineEditCodeWithAiApi(params: {
  aiConfig?: AiConfig;
  filePath: string;
  language: string;
  selectedCode: string;
  instruction: string;
  surroundingContext?: string;
  githubToken?: string;
  engine?: "auto" | "github" | "ai";
}) {
  return fetchJson<{
    ok: boolean;
    replacement?: string;
    note?: string;
    usedModel?: string;
    durationMs?: number;
    error?: string;
  }>("/api/ai/inline-edit", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(params),
  });
}

export async function runUniversalCodeApi(params: {
  files: GithubFileInput[];
  entryFile: string;
  stdin?: string;
}) {
  return fetchJson<{
    ok: boolean;
    runner?: string;
    entryFile?: string;
    exitCode?: number;
    stdout?: string;
    stderr?: string;
    durationMs?: number;
    error?: string;
  }>("/api/homework/run-code", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(params),
  });
}

export async function benchmarkGeminiModelsApi(params: {
  apiKey: string;
  baseUrl?: string;
  models?: string[];
}) {
  // 0-hop Direct Browser SSE Streaming Benchmark (measures true TTFT in ms, eliminates Vercel hop!)
  const rawKey = String(params.apiKey || "").split(/[\r\n,;]+/)[0]?.trim() || "";
  if (rawKey) {
    const base = String(params.baseUrl || "https://generativelanguage.googleapis.com/v1beta")
      .trim()
      .replace(/\/+$/, "");
    const models =
      params.models && params.models.length > 0
        ? params.models
        : [
            "gemini-3.1-flash-lite",
            "gemini-3.5-flash-lite",
            "gemini-3-flash-preview",
            "gemini-3.8-flash",
            "gemini-3.6-flash",
            "gemini-4-hydrogen",
          ];
    try {
      const results = await Promise.all(
        models.map(async (m) => {
          const t0 = Date.now();
          try {
            const lower = m.toLowerCase();
            const isMinimalLite =
              lower.includes("flash-lite") ||
              lower === "gemini-3-flash-preview" ||
              lower === "gemini-3-flash";
            const genCfg: Record<string, unknown> = {
              temperature: 0.1,
              maxOutputTokens: isMinimalLite ? 8 : 256,
            };
            if (lower.includes("gemini-3") || lower.includes("gemini-4")) {
              genCfg.thinkingConfig = {
                thinkingLevel: isMinimalLite ? "MINIMAL" : "LOW",
                includeThoughts: false,
              };
            }
            const r = await fetch(
              `${base}/models/${encodeURIComponent(m)}:streamGenerateContent?alt=sse&key=${encodeURIComponent(rawKey)}`,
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
            if (!r.ok) {
              const durationMs = Date.now() - t0;
              const d = await r.json().catch(() => null);
              return {
                model: m,
                ok: false,
                status: r.status,
                durationMs,
                error: String(d?.error?.message || `HTTP ${r.status}`).slice(0, 120),
              };
            }
            // Measure TTFT: resolve on the VERY FIRST SSE data chunk!
            if (r.body) {
              const reader = r.body.getReader();
              const { value } = await reader.read();
              const ttftMs = Date.now() - t0;
              try { await reader.cancel(); } catch {}
              if (value && value.length > 0) {
                return { model: m, ok: true, status: r.status, durationMs: ttftMs };
              }
            }
            return { model: m, ok: true, status: r.status, durationMs: Date.now() - t0 };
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
      if (okSorted.length > 0) {
        return {
          ok: true,
          fastestModel: okSorted[0].model,
          fastestMs: okSorted[0].durationMs,
          results: [...okSorted, ...results.filter((x) => !x.ok)],
        };
      }
    } catch {
      // fallback to serverless endpoint
    }
  }

  return fetchJson<{
    ok: boolean;
    fastestModel: string | null;
    fastestMs: number | null;
    results: Array<{
      model: string;
      ok: boolean;
      status: number;
      durationMs: number;
      error?: string;
    }>;
    error?: string;
  }>("/api/ai/benchmark-gemini", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(params),
  });
}

export async function benchmarkGroqModelsApi(params: {
  apiKey: string;
  baseUrl?: string;
  models?: string[];
}) {
  // 0-hop Direct Browser SSE Streaming Benchmark for Groq (~150-250ms TTFT over HTTP/2 keep-alive!)
  const rawKey = String(params.apiKey || "").split(/[\r\n,;]+/)[0]?.trim() || "";
  const base = String(params.baseUrl || "https://api.groq.com/openai/v1")
    .trim()
    .replace(/\/+$/, "");
  const models =
    params.models && params.models.length > 0
      ? params.models
      : [
          "qwen/qwen3.8-27b",
          "openai/gpt-oss-20b",
          "openai/gpt-oss-120b",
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
            stream: true,
            ...(m.includes("gpt-oss") || m.includes("qwen3")
              ? { reasoning_effort: "low" }
              : {}),
            messages: [{ role: "user", content: "OK" }],
          }),
          signal: AbortSignal.timeout(10000),
        });
        if (!r.ok) {
          const durationMs = Date.now() - t0;
          const d = await r.json().catch(() => null);
          return {
            model: m,
            ok: false,
            status: r.status,
            durationMs,
            error: String(d?.error?.message || `HTTP ${r.status}`).slice(0, 120),
          };
        }
        if (r.body) {
          const reader = r.body.getReader();
          await reader.read();
          const ttftMs = Date.now() - t0;
          try { await reader.cancel(); } catch {}
          return { model: m, ok: true, status: r.status, durationMs: ttftMs };
        }
        return { model: m, ok: true, status: r.status, durationMs: Date.now() - t0 };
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
  return {
    ok: okSorted.length > 0,
    fastestModel: okSorted[0]?.model ?? null,
    fastestMs: okSorted[0]?.durationMs ?? null,
    results: [...okSorted, ...results.filter((x) => !x.ok)],
  };
}

export async function benchmarkCerebrasModelsApi(params: {
  apiKey: string;
  baseUrl?: string;
  models?: string[];
}) {
  // 0-hop Direct Browser SSE Streaming Benchmark for Cerebras (~1,800-3,000 tok/s!)
  const rawKey = String(params.apiKey || "").split(/[\r\n,;]+/)[0]?.trim() || "";
  if (rawKey) {
    const base = String(params.baseUrl || "https://api.cerebras.ai/v1")
      .trim()
      .replace(/\/+$/, "");
    const models =
      params.models && params.models.length > 0
        ? params.models
        : ["gpt-oss-120b", "inkling-2-small", "qwen-3.8-27b"];
    try {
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
                stream: true,
                messages: [{ role: "user", content: "OK" }],
              }),
              signal: AbortSignal.timeout(10000),
            });
            if (!r.ok) {
              const durationMs = Date.now() - t0;
              const d = await r.json().catch(() => null);
              return {
                model: m,
                ok: false,
                status: r.status,
                durationMs,
                error: String(d?.error?.message || d?.message || `HTTP ${r.status}`).slice(0, 120),
              };
            }
            if (r.body) {
              const reader = r.body.getReader();
              await reader.read();
              const ttftMs = Date.now() - t0;
              try { await reader.cancel(); } catch {}
              return { model: m, ok: true, status: r.status, durationMs: ttftMs };
            }
            return { model: m, ok: true, status: r.status, durationMs: Date.now() - t0 };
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
      if (okSorted.length > 0) {
        return {
          ok: true,
          fastestModel: okSorted[0].model,
          fastestMs: okSorted[0].durationMs,
          results: [...okSorted, ...results.filter((x) => !x.ok)],
        };
      }
    } catch {
      // fallback to serverless endpoint if browser CORS blocked
    }
  }

  return fetchJson<{
    ok: boolean;
    fastestModel: string | null;
    fastestMs: number | null;
    results: Array<{
      model: string;
      ok: boolean;
      status: number;
      durationMs: number;
      error?: string;
    }>;
    error?: string;
  }>("/api/ai/benchmark-cerebras", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(params),
  });
}

export async function benchmarkGrokModelsApi(params: {
  apiKey: string;
  baseUrl?: string;
  models?: string[];
}) {
  return fetchJson<{
    ok: boolean;
    fastestModel: string | null;
    fastestMs: number | null;
    results: Array<{
      model: string;
      ok: boolean;
      status: number;
      durationMs: number;
      error?: string;
    }>;
    error?: string;
  }>("/api/ai/benchmark-grok", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(params),
  });
}

export interface TodayClassEntry {
  courseId: string;
  courseName: string;
  classId: string;
  className: string;
  timeRange: string | null;
  room: string;
  onlineUrl: string | null;
  teacherName: string | null;
  progressLabel: string | null;
  latestSession: {
    id: string;
    position: number;
    name: string;
    completed: boolean;
    completedLessons: number;
    totalLessons: number;
  } | null;
  activeQuiz: {
    quizSessionId: string;
    title: string;
    questionCount: number;
  } | null;
}

export interface TodayClassSummaryResponse {
  ok: boolean;
  todayLabel?: string;
  isScheduledToday?: boolean;
  items?: TodayClassEntry[];
  error?: string;
}

export async function fetchTodayClassSummary(
  config: ConnectionConfig
): Promise<TodayClassSummaryResponse> {
  return fetchJson<TodayClassSummaryResponse>("/api/lms/today-class", {
    method: "GET",
    headers: buildAuthHeaders(config),
  });
}
