import crypto from "node:crypto";
import type { Request, Response } from "express";
import {
  API_ENDPOINTS,
  RikkeiApiError,
  RikkeiLmsClient,
  type HttpMethod,
} from "../../api/api_client.ts";
import {
  interpolatePayload,
  normalizeCourseSessions,
  normalizeLesson,
  normalizeSessionDetail,
  type NormalizedSession,
} from "./normalizer.ts";
import {
  extractReadingPlainText,
  hasServerDefaultAi,
  solveQuizWithAi,
  solveReadingQuestionsWithAi,
  type AiConfig,
  type QuizAnswerPayload,
  type QuizInput,
  type QuizQuestionInput,
} from "./aiSolver.ts";
import {
  completeFlashcardDeck,
  extractFlashcardDeckId,
} from "./flashcardHelper.ts";
import {
  AdaptiveRateGovernor,
  MetadataCoalescer,
  globalAccountGovernorRegistry,
  globalVerifiedQuestionBank,
  initFastHttpTransport,
  prioritizeLessonsForExecution,
} from "./syncOptimizer.ts";
import {
  DeadLetterQueue,
  NegativeAnswerCache,
  computeBackoffWithJitterMs,
  globalCheckpointStore,
  globalSyncMetrics,
  hashAccountKey,
} from "./syncResilience.ts";
import { AccountAnomalyGuard, redactSensitiveString } from "./securityHardening.ts";

// #6 Initialize shared HTTP/2 + Keep-Alive connection pool once at module load
void initFastHttpTransport();

export interface SyncTraceEntry {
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

export interface CourseSyncOptions {
  courseId: string;
  courseName?: string;
  maxSessions?: number;
  includeCompletedFlashcards?: boolean;
  steps: {
    openLesson: boolean;
    submitVideo: boolean;
    submitReading: boolean;
    submitQuiz: boolean;
    submitPractice: boolean;
    submitFlashcard: boolean;
  };
  waitForVideoDone: boolean;
  videoRetryIntervalSec: number;
  maxVideoWaitSec: number;
  stopOnError: boolean;
  payloadTemplates: {
    video?: Record<string, unknown>;
    reading?: Record<string, unknown>;
    quiz?: Record<string, unknown>;
    practice?: Record<string, unknown>;
  };
  aiConfig: AiConfig | null;
  useAiForQuiz: boolean;
  sharedGovernor?: AdaptiveRateGovernor;
  accountKey?: string;
  debugSequential?: boolean;
}

type TraceResult<T> =
  | { ok: true; data: T; trace: SyncTraceEntry }
  | { ok: false; error: string; status: number; payload?: unknown; trace: SyncTraceEntry };

async function runWithConcurrency<T>(
  items: T[],
  limit: number,
  staggerMs: number,
  worker: (item: T, index: number) => Promise<void>
): Promise<void> {
  if (items.length === 0) return;
  const maxWorkers = Math.max(1, Math.min(limit, items.length));
  let cursor = 0;
  await Promise.all(
    Array.from({ length: maxWorkers }, async (_, workerIdx) => {
      if (staggerMs > 0 && workerIdx > 0) {
        await new Promise((r) => setTimeout(r, workerIdx * staggerMs));
      }
      while (cursor < items.length) {
        const idx = cursor;
        cursor += 1;
        await worker(items[idx], idx);
      }
    })
  );
}

function isTransientNetworkOrRateError(status: number, message: string): boolean {
  // Never blindly quick-retry server "too fast / wait X seconds" 429s — callers parse exact wait seconds!
  if (/hơi nhanh|nộp lại sau|too fast/i.test(message)) {
    return false;
  }
  if (status === 429 || status === 408 || status === 500 || status === 502 || status === 503 || status === 504) {
    return true;
  }
  if (status === 0) {
    return /fetch failed|network|timeout|econnreset|etimedout|socket|aborted|rate.?limit/i.test(message);
  }
  return false;
}

async function traceCall<T>(
  meta: {
    label: string;
    method: HttpMethod | string;
    endpoint: string;
    requestBody?: unknown;
  },
  fn: () => Promise<T>,
  maxRetries = 2
): Promise<TraceResult<T>> {
  const startedAt = Date.now();
  const id = crypto.randomUUID();
  const timestamp = new Date().toISOString();

  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    try {
      const data = await fn();
      const durationMs = Date.now() - startedAt;
      globalSyncMetrics.recordApiCall(200, durationMs);
      return {
        ok: true,
        data,
        trace: {
          id,
          timestamp,
          label: attempt > 0 ? `${meta.label} (retry #${attempt})` : meta.label,
          method: meta.method,
          endpoint: meta.endpoint,
          requestBody: meta.requestBody,
          status: 200,
          ok: true,
          durationMs,
          response: data,
        },
      };
    } catch (err: unknown) {
      const status = err instanceof RikkeiApiError ? err.status : 0;
      const message = err instanceof Error ? err.message : String(err);
      const shouldRetry = attempt < maxRetries && isTransientNetworkOrRateError(status, message);
      if (shouldRetry) {
        const backoffMs = computeBackoffWithJitterMs(attempt, 900, 10_000);
        await new Promise((r) => setTimeout(r, backoffMs));
        continue;
      }

      const durationMs = Date.now() - startedAt;
      globalSyncMetrics.recordApiCall(status, durationMs);
      const safeMessage = redactSensitiveString(message);
      globalSyncMetrics.recordApiCall(status, durationMs);
      if (err instanceof RikkeiApiError) {
        return {
          ok: false,
          error: safeMessage,
          status: err.status,
          payload: err.payload,
          trace: {
            id,
            timestamp,
            label: meta.label,
            method: meta.method,
            endpoint: meta.endpoint,
            requestBody: meta.requestBody,
            status: err.status,
            ok: false,
            durationMs,
            response: err.payload,
            error: safeMessage,
            messageCode: err.messageCode,
          },
        };
      }

      return {
        ok: false,
        error: safeMessage,
        status: 0,
        trace: {
          id,
          timestamp,
          label: meta.label,
          method: meta.method,
          endpoint: meta.endpoint,
          requestBody: meta.requestBody,
          status: 0,
          ok: false,
          durationMs,
          error: safeMessage,
        },
      };
    }
  }

  return {
    ok: false,
    error: "Unknown error",
    status: 0,
    trace: {
      id,
      timestamp,
      label: meta.label,
      method: meta.method,
      endpoint: meta.endpoint,
      requestBody: meta.requestBody,
      status: 0,
      ok: false,
      durationMs: Date.now() - startedAt,
      error: "Unknown error",
    },
  };
}

const QUIZ_AI_CACHE_TTL_MS = 30 * 60 * 1000;
const QUIZ_AI_CACHE_MAX_ENTRIES = 300;
const quizAiSessionCache = new Map<
  string,
  {
    result: Awaited<ReturnType<typeof solveQuizWithAi>>;
    expiresAt: number;
  }
>();

function buildQuizAiCacheKey(courseId: string, quizId: string, quizData: unknown): string {
  const qArr =
    isRecord(quizData) && Array.isArray(quizData.questions)
      ? (quizData.questions as Array<Record<string, unknown>>)
      : [];
  const qIds = qArr
    .map((q) => String(q._id ?? q.id ?? ""))
    .filter(Boolean)
    .sort()
    .join(",");
  return `${courseId}:${quizId}:${qIds}`;
}

function getCachedQuizAi(key: string): Awaited<ReturnType<typeof solveQuizWithAi>> | null {
  const hit = quizAiSessionCache.get(key);
  if (!hit) return null;
  if (Date.now() > hit.expiresAt) {
    quizAiSessionCache.delete(key);
    return null;
  }
  return hit.result;
}

function setCachedQuizAi(
  key: string,
  result: Awaited<ReturnType<typeof solveQuizWithAi>>
): void {
  if (quizAiSessionCache.size >= QUIZ_AI_CACHE_MAX_ENTRIES) {
    const oldestKey = quizAiSessionCache.keys().next().value;
    if (oldestKey) quizAiSessionCache.delete(oldestKey);
  }
  quizAiSessionCache.set(key, {
    result,
    expiresAt: Date.now() + QUIZ_AI_CACHE_TTL_MS,
  });
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

function extractVideoDone(data: unknown): boolean {
  if (!isRecord(data)) return false;
  const prog = isRecord(data.progress) ? data.progress : undefined;
  const comps = prog && isRecord(prog.components) ? prog.components : undefined;
  const vid = comps && isRecord(comps.video) ? comps.video : undefined;
  return vid?.done === true;
}

function extractVideoQuestionResults(
  data: unknown
): Array<{ questionId: string; isCorrect: boolean; selectedOptionIds?: string[] }> {
  if (!isRecord(data)) return [];
  const out: Array<{ questionId: string; isCorrect: boolean; selectedOptionIds?: string[] }> = [];
  const seen = new Set<string>();

  const pushList = (arr: unknown) => {
    if (!Array.isArray(arr)) return;
    for (const item of arr) {
      if (!isRecord(item)) continue;
      const qId = typeof item.questionId === "string" ? item.questionId : "";
      if (!qId || seen.has(qId)) continue;
      if (typeof item.isCorrect === "boolean") {
        seen.add(qId);
        out.push({
          questionId: qId,
          isCorrect: item.isCorrect,
          selectedOptionIds: Array.isArray(item.selectedOptionIds)
            ? item.selectedOptionIds.filter((x): x is string => typeof x === "string")
            : undefined,
        });
      }
    }
  };

  pushList(data.results);
  const prog = isRecord(data.progress) ? data.progress : undefined;
  const comps = prog && isRecord(prog.components) ? prog.components : undefined;
  const vid = comps && isRecord(comps.video) ? comps.video : undefined;
  if (vid) {
    pushList(vid.answers);
  }
  return out;
}

export function isQuizLockedNow(lockedUntil?: string): {
  locked: boolean;
  untilText?: string;
} {
  if (!lockedUntil) return { locked: false };
  const ts = Date.parse(lockedUntil);
  if (!Number.isFinite(ts) || ts <= Date.now()) return { locked: false };
  return {
    locked: true,
    untilText: new Date(ts).toLocaleTimeString("vi-VN", { hour12: false }),
  };
}

function parseReadingTooFastDelaySec(
  error?: string,
  messageCode?: string,
  payload?: unknown
): { isTooFast: boolean; explicitSec: number | null } {
  const payloadText =
    payload && typeof payload === "object" ? JSON.stringify(payload) : "";
  const combined = `${messageCode ?? ""} ${error ?? ""} ${payloadText}`;
  const lower = combined.toLowerCase();
  const isTooFast =
    lower.includes("hơi nhanh") ||
    lower.includes("hoi nhanh") ||
    lower.includes("nộp lại sau") ||
    lower.includes("thử lại") ||
    lower.includes("too fast") ||
    lower.includes("rate limit") ||
    lower.includes("too_many_requests");

  if (!isTooFast) {
    return { isTooFast: false, explicitSec: null };
  }

  // Check structured JSON fields first (e.g. retryAfter / remainingSeconds / waitSeconds)
  if (isRecord(payload)) {
    const dataObj = isRecord(payload.data) ? payload.data : payload;
    for (const k of ["retryAfter", "remainingSeconds", "waitSeconds", "retryAfterSeconds", "delaySeconds"]) {
      const v = Number(dataObj[k]);
      if (Number.isFinite(v) && v > 0) {
        return { isTooFast: true, explicitSec: Math.min(45, Math.max(2, Math.ceil(v) + 1)) };
      }
    }
  }

  const m =
    combined.match(/sau\s+(\d+(?:\.\d+)?)\s*(?:giây|giay|s|sec|seconds?)/i) ??
    combined.match(/(\d+(?:\.\d+)?)\s*(?:giây|giay|sec|seconds?)/i);
  if (m?.[1]) {
    const parsed = Number(m[1]);
    if (Number.isFinite(parsed) && parsed > 0) {
      return { isTooFast: true, explicitSec: Math.min(45, Math.max(2, Math.ceil(parsed) + 1)) };
    }
  }
  return { isTooFast: true, explicitSec: null };
}

function extractReadingState(data: unknown): {
  done: boolean;
  aiStatus?: string;
  aiAverageScore?: number;
} {
  if (!isRecord(data)) return { done: false };
  const prog = isRecord(data.progress) ? data.progress : data;
  const comps = isRecord(prog.components) ? prog.components : undefined;
  const read = comps && isRecord(comps.reading) ? comps.reading : undefined;
  return {
    done: read?.done === true,
    aiStatus: typeof read?.aiStatus === "string" ? read.aiStatus : undefined,
    aiAverageScore:
      typeof read?.aiAverageScore === "number" ? read.aiAverageScore : undefined,
  };
}

async function abortableSleep(ms: number, isAborted: () => boolean): Promise<void> {
  const step = 200;
  let elapsed = 0;
  while (elapsed < ms && !isAborted()) {
    const chunk = Math.min(step, ms - elapsed);
    await new Promise((resolve) => setTimeout(resolve, chunk));
    elapsed += chunk;
  }
}

function isAiConfigReady(aiConfig: AiConfig | null): aiConfig is AiConfig {
  if (!aiConfig) return false;
  if (aiConfig.provider === "ollama") {
    return Boolean(aiConfig.baseUrl?.trim() && aiConfig.model?.trim());
  }
  return Boolean(aiConfig.apiKey?.trim()) || hasServerDefaultAi();
}

export type TranslateLessonAction = "needs_open" | "needs_reading" | "skip_cleanly" | "fatal";

export function classifyTranslateError(
  status: number,
  error?: string,
  messageCode?: string
): TranslateLessonAction {
  const combined = `${messageCode ?? ""} ${error ?? ""}`.trim();
  const lower = combined.toLowerCase();

  if (status === 401) return "fatal";

  // Reading prerequisite error -> auto-complete reading then retry
  if (
    lower.includes("bài đọc chưa đạt") ||
    lower.includes("chưa thể làm trắc nghiệm") ||
    lower.includes("reading_not_completed")
  ) {
    return "needs_reading";
  }

  // Lesson not opened yet -> auto-call POST /open then retry
  if (
    lower.includes("translate.lesson") &&
    (lower.includes("chưa mở") ||
      lower.includes("chưa bắt đầu") ||
      lower.includes("not open") ||
      lower.includes("not started"))
  ) {
    return "needs_open";
  }

  // Any other translate.Lesson / translate.Session / translate.<lesson locked or missing> -> skip cleanly so system never errors out
  if (
    lower.includes("translate.lesson") ||
    lower.includes("translate.session") ||
    (lower.includes("translate.") &&
      (lower.includes("lesson") ||
        lower.includes("session") ||
        lower.includes("buổi") ||
        lower.includes("bài học") ||
        lower.includes("bài đọc") ||
        lower.includes("trắc nghiệm") ||
        lower.includes("video") ||
        lower.includes("hoàn thành") ||
        lower.includes("không có") ||
        lower.includes("chưa có") ||
        lower.includes("bị khóa") ||
        lower.includes("không tồn tại") ||
        lower.includes("không khả dụng") ||
        status === 403 ||
        status === 404)) ||
    lower.includes("lesson_locked") ||
    lower.includes("lesson_not_found") ||
    lower.includes("session_locked") ||
    lower.includes("video_unavailable") ||
    lower.includes("no_reading") ||
    lower.includes("no_quiz") ||
    lower.includes("unapproved")
  ) {
    return "skip_cleanly";
  }

  return "fatal";
}

/**
 * Shared smart Reading handler:
 * - Handles 0-question readings (`{ answers: [] }`) AND AI-graded open-ended `reading.questions` (extracting full text from `reading.htmlUrl` / `reading.content`)
 * - Polls `GET /v1/student/progress/lessons/:id` if backend AI grading is async (`PENDING`/`GRADING`) until `reading.done === true` so subsequent Quiz never fails with "Bài đọc chưa đạt"!
 */
export async function completeLessonReading(params: {
  client: RikkeiLmsClient;
  lessonId: string;
  lessonName: string;
  sessionId: string;
  courseId?: string;
  courseName?: string;
  labelPrefix: string;
  rawReading: Record<string, unknown> | null;
  readingAiGrading: boolean;
  durationTime: number;
  progressCreatedAtMs?: number;
  readingTemplate?: Record<string, unknown>;
  aiConfig: AiConfig | null;
  aiReady: boolean;
  isAborted: () => boolean;
  onEvent: (event: Record<string, unknown>) => void;
}): Promise<{ done: boolean; executed: number; succeeded: number; failed: number }> {
  const { client, lessonId, lessonName, sessionId, courseId, courseName, labelPrefix, rawReading, aiConfig, aiReady, isAborted, onEvent } = params;
  let executed = 0;
  let succeeded = 0;
  let failed = 0;

  const readingQuestions = Array.isArray(rawReading?.questions)
    ? (rawReading.questions as QuizQuestionInput[])
    : [];

  let readingBody: Record<string, unknown> = interpolatePayload(
    params.readingTemplate ?? { answers: [] },
    { lessonId, sessionId, courseId, duration: params.durationTime }
  );

  // Solve reading questions with AI (supports open-ended textAnswer from htmlUrl + multiple choice)
  if (readingQuestions.length > 0) {
    if (aiReady && aiConfig) {
      executed += 1;
      const aiStart = Date.now();
      try {
        const solvedReading = await solveReadingQuestionsWithAi(aiConfig, {
          courseName,
          lessonName,
          reading: rawReading,
          questions: readingQuestions,
          aiGrading: params.readingAiGrading,
        });
        succeeded += 1;
        readingBody = { answers: solvedReading.answers };
        onEvent({
          type: "step",
          action: "reading-ai",
          sessionId,
          lessonId,
          lessonName,
          trace: {
            id: crypto.randomUUID(),
            timestamp: new Date().toISOString(),
            label: `${labelPrefix} · AI Giải Bài đọc (${solvedReading.usedModel}) · ${solvedReading.solvedCount}/${solvedReading.totalQuestions}`,
            method: "POST",
            endpoint: `/api/ai/solve-reading [${solvedReading.usedModel}]`,
            status: 200,
            ok: solvedReading.missingQuestionIds.length === 0,
            durationMs: Date.now() - aiStart,
            response: {
              usedModel: solvedReading.usedModel,
              solvedCount: solvedReading.solvedCount,
              totalQuestions: solvedReading.totalQuestions,
              answers: solvedReading.answers,
            },
          },
        });
      } catch (err) {
        failed += 1;
        onEvent({
          type: "step",
          action: "reading-ai",
          sessionId,
          lessonId,
          lessonName,
          trace: {
            id: crypto.randomUUID(),
            timestamp: new Date().toISOString(),
            label: `${labelPrefix} · AI Giải Bài đọc · ${lessonName}`,
            method: "POST",
            endpoint: `/api/ai/solve-reading`,
            status: 502,
            ok: false,
            durationMs: Date.now() - aiStart,
            error: err instanceof Error ? err.message : String(err),
          },
        });
        return { done: false, executed, succeeded, failed };
      }
    } else {
      onEvent({
        type: "status",
        sessionId,
        lessonId,
        message: `${labelPrefix} · Bài đọc có ${readingQuestions.length} câu hỏi tự luận (AI Grading) nhưng chưa nhập AI API Key!`,
      });
    }
  }

  // Smart pre-submit pacing so POST /reading passes on Attempt #1 with ZERO HTTP 429 "đọc bài hơi nhanh"!
  // Runs in parallel with Video (30-120s), so waiting 11.5s-16.5s adds ZERO extra total time on video lessons!
  if (
    typeof params.progressCreatedAtMs === "number" &&
    Number.isFinite(params.progressCreatedAtMs) &&
    !isAborted()
  ) {
    const rawReadLen = rawReading ? JSON.stringify(rawReading).length : 0;
    const minReadWindowMs =
      readingQuestions.length > 0 || rawReadLen > 4500 ? 16_500 : 11_500;
    // Use server-calibrated clock so clock skew between client/Render and Rikkei never triggers 429 or excess wait
    const serverNow = client.getServerNowMs();
    const effectiveOpenedAt = Math.min(params.progressCreatedAtMs, serverNow);
    const remReadMs = effectiveOpenedAt + minReadWindowMs - serverNow;
    if (remReadMs > 350) {
      const clampedWaitMs = Math.min(remReadMs, minReadWindowMs);
      onEvent({
        type: "wait",
        sessionId,
        lessonId,
        lessonName,
        message: `${labelPrefix} · Canh nhịp đọc tự nhiên (${(clampedWaitMs / 1000).toFixed(1)}s) để nộp 1 lần không bị chặn 429...`,
      });
      await abortableSleep(clampedWaitMs, isAborted);
    }
  }

  // Submit POST /v1/student/progress/lessons/:id/reading (maxRetries=0 here so exact server wait seconds are respected!)
  const fallbackWaitSchedule = [6, 10, 14, 18, 22];
  let readRes: TraceResult<unknown> | null = null;
  for (let submitAttempt = 1; submitAttempt <= 6 && !isAborted(); submitAttempt += 1) {
    executed += 1;
    const attemptRes = await traceCall(
      {
        label:
          submitAttempt === 1
            ? `${labelPrefix} · Submit Reading · ${lessonName}`
            : `${labelPrefix} · Submit Reading Retry #${submitAttempt} · ${lessonName}`,
        method: "POST",
        endpoint: API_ENDPOINTS.STUDENT.PROGRESS_SUBMIT_READING(lessonId),
        requestBody: readingBody,
      },
      () => client.submitReadingProgress(lessonId, readingBody),
      0
    );
    readRes = attemptRes;

    if (attemptRes.ok) {
      break;
    }

    const parsedTooFast = parseReadingTooFastDelaySec(
      attemptRes.error,
      attemptRes.trace.messageCode,
      attemptRes.payload
    );
    const shouldWaitRetry = attemptRes.status === 429 || parsedTooFast.isTooFast;

    if (shouldWaitRetry && submitAttempt < 6) {
      const waitSec =
        parsedTooFast.explicitSec ??
        fallbackWaitSchedule[Math.min(submitAttempt - 1, fallbackWaitSchedule.length - 1)];
      onEvent({
        type: "wait",
        sessionId,
        lessonId,
        lessonName,
        message: `${labelPrefix} · Server báo đọc hơi nhanh (HTTP ${attemptRes.status}) — tự chờ ${waitSec}s rồi nộp lại Bài đọc (lần ${submitAttempt + 1}/6)...`,
      });
      await abortableSleep((waitSec + 0.5) * 1000, isAborted);
      continue;
    }

    break;
  }

  if (!readRes || !readRes.ok) {
    const errText = readRes && !readRes.ok ? readRes.error : "Đã hủy";
    const errStatus = readRes && !readRes.ok ? readRes.status : 0;
    const errCode = readRes && !readRes.ok ? readRes.trace.messageCode : undefined;
    const kind = classifyTranslateError(errStatus, errText, errCode);
    if (kind === "skip_cleanly") {
      onEvent({
        type: "skip",
        sessionId,
        lessonId,
        lessonName,
        reason: `Bỏ qua Bài đọc (${errText})`,
      });
      return { done: true, executed, succeeded, failed };
    }
    failed += 1;
    if (readRes) {
      onEvent({
        type: "step",
        action: "reading",
        sessionId,
        lessonId,
        lessonName,
        trace: readRes.trace,
      });
    }
    return { done: false, executed, succeeded, failed };
  }

  succeeded += 1;
  let state = extractReadingState(readRes.data);
  onEvent({
    type: "step",
    action: "reading",
    sessionId,
    lessonId,
    lessonName,
    readingDone: state.done,
    warning:
      !state.done && state.aiStatus
        ? `Bài đọc đang chờ AI LMS chấm (${state.aiStatus})...`
        : undefined,
    trace: readRes.trace,
  });

  if (state.done || readingQuestions.length === 0) {
    return { done: state.done || readingQuestions.length === 0, executed, succeeded, failed };
  }

  // If Rikkei LMS grades reading asynchronously (aiStatus: PENDING / GRADING), poll until GRADED/done!
  const pollDeadline = Date.now() + 45_000;
  let pollAttempt = 0;
  while (!isAborted() && !state.done && Date.now() < pollDeadline) {
    const upperStatus = (state.aiStatus ?? "").toUpperCase();
    if (upperStatus === "FAILED" || (upperStatus === "GRADED" && !state.done)) {
      break;
    }
    pollAttempt += 1;
    onEvent({
      type: "wait",
      sessionId,
      lessonId,
      lessonName,
      message: `${labelPrefix} · Đang chờ AI của Rikkei LMS chấm Bài đọc (lần ${pollAttempt})...`,
    });
    const pollDelayMs = pollAttempt === 1 ? 650 : pollAttempt === 2 ? 900 : 1200;
    await abortableSleep(pollDelayMs, isAborted);
    if (isAborted()) break;

    const checkRes = await traceCall(
      {
        label: `${labelPrefix} · Check Reading Grade #${pollAttempt}`,
        method: "GET",
        endpoint: API_ENDPOINTS.STUDENT.PROGRESS_LESSON_FOR_STUDY(lessonId),
      },
      () => client.getLessonForStudy(lessonId)
    );
    if (checkRes.ok) {
      state = extractReadingState(checkRes.data);
      if (state.done || (state.aiStatus ?? "").toUpperCase() === "GRADED") {
        onEvent({
          type: "step",
          action: "reading-grade",
          sessionId,
          lessonId,
          lessonName,
          readingDone: state.done,
          warning: !state.done
            ? `AI LMS chấm bài đọc ${state.aiAverageScore ?? 0} điểm — chưa đạt`
            : undefined,
          trace: checkRes.trace,
        });
        break;
      }
    }
  }

  return { done: state.done, executed, succeeded, failed };
}

/**
 * Shared smart Video completion engine:
 * 1. Reuses already-correct in-video answers from student progress.
 * 2. Immediately detects `results[].isCorrect === false` and auto-rotates untried options in ~150ms
 *    (eliminates the old 360-second infinite wrong-answer loop!).
 * 3. Calculates the exact server 3x watch-time threshold from `progress.createdAt` + `video.durationTime` + `minWatchPercent`
 *    so it waits cleanly with live countdown and submits RIGHT at target time (zero polling spam, zero 10s overshoot!).
 */
export async function completeLessonVideo(params: {
  client: RikkeiLmsClient;
  lessonId: string;
  lessonName: string;
  sessionId: string;
  courseId?: string;
  courseName?: string;
  labelPrefix: string;
  durationTime: number;
  hasKnownDuration?: boolean;
  minWatchPercent?: number;
  progressCreatedAtMs?: number;
  videoQuestions: QuizQuestionInput[];
  existingVideoProgress?: Record<string, unknown> | null;
  preSolvedVideoAnswers?: QuizAnswerPayload[] | null;
  videoTemplate?: Record<string, unknown>;
  aiConfig: AiConfig | null;
  aiReady: boolean;
  waitForVideoDone: boolean;
  retryIntervalSec: number;
  maxVideoWaitSec: number;
  stopOnError: boolean;
  isAborted: () => boolean;
  onEvent: (event: Record<string, unknown>) => void;
}): Promise<{
  done: boolean;
  executed: number;
  succeeded: number;
  failed: number;
  skipped: number;
  shouldStop: boolean;
}> {
  const {
    client,
    lessonId,
    lessonName,
    sessionId,
    courseId,
    courseName,
    labelPrefix,
    durationTime,
    hasKnownDuration = true,
    videoQuestions,
    existingVideoProgress,
    preSolvedVideoAnswers,
    aiConfig,
    aiReady,
    waitForVideoDone,
    maxVideoWaitSec,
    stopOnError,
    isAborted,
    onEvent,
  } = params;

  const minWatchPercent =
    typeof params.minWatchPercent === "number" && params.minWatchPercent > 0
      ? params.minWatchPercent
      : 80;
  const retryIntervalSec = Math.max(4, Math.min(60, Math.round(params.retryIntervalSec || 5)));
  const createdAtMs =
    typeof params.progressCreatedAtMs === "number" && Number.isFinite(params.progressCreatedAtMs)
      ? params.progressCreatedAtMs
      : Date.now();

  let executed = 0;
  let succeeded = 0;
  let failed = 0;
  let skipped = 0;
  let shouldStop = false;
  let videoDone = false;

  const baseVideoBody = interpolatePayload(
    params.videoTemplate ?? {
      watchPercent: 100,
      watchedSeconds: "{{duration}}",
      watchedDuration: "{{duration}}",
      duration: "{{duration}}",
      currentTime: "{{duration}}",
      answers: [],
    },
    { lessonId, sessionId, courseId, duration: durationTime }
  );

  // Build map of questionId -> question definition & already-known correct answers
  const questionById = new Map<string, QuizQuestionInput>();
  for (const q of videoQuestions) {
    const qId = q._id || q.id;
    if (qId) questionById.set(qId, q);
  }

  const alreadyCorrectMap = new Map<string, string[]>();
  if (existingVideoProgress && Array.isArray(existingVideoProgress.answers)) {
    for (const ans of existingVideoProgress.answers) {
      if (!isRecord(ans)) continue;
      const qId = typeof ans.questionId === "string" ? ans.questionId : "";
      if (qId && ans.isCorrect === true && Array.isArray(ans.selectedOptionIds)) {
        const opts = ans.selectedOptionIds.filter((x): x is string => typeof x === "string");
        if (opts.length > 0) alreadyCorrectMap.set(qId, opts);
      }
    }
  }

  const answerByQ = new Map<string, QuizAnswerPayload>();
  if (preSolvedVideoAnswers) {
    for (const a of preSolvedVideoAnswers) {
      if (a.questionId) answerByQ.set(a.questionId, a);
    }
  }

  // Fill already-correct answers first (highest priority!)
  for (const [qId, optIds] of alreadyCorrectMap.entries()) {
    answerByQ.set(qId, {
      questionId: qId,
      selectedOptionIds: optIds,
      orderedBlockIds: [],
      blankAnswers: [],
      matchedPairs: [],
    });
  }

  // #13 Check Verified Anonymous Question-Hash Bank (0ms instant hit on repeated video Qs!)
  for (const q of videoQuestions) {
    const qId = q._id || q.id;
    if (!qId || answerByQ.has(qId)) continue;
    const bankHit = globalVerifiedQuestionBank.lookup(q);
    globalSyncMetrics.recordCacheLookup(Boolean(bankHit));
    if (bankHit) {
      answerByQ.set(qId, bankHit);
    }
  }

  // Solve any still-unanswered video questions via AI (or seed first option for instant auto-fix)
  const unansweredVideoQs = videoQuestions.filter((q) => {
    const qId = q._id || q.id || "";
    if (!qId) return false;
    const existing = answerByQ.get(qId);
    return !existing || !(existing.selectedOptionIds?.length || existing.orderedBlockIds?.length);
  });

  if (unansweredVideoQs.length > 0 && aiReady && aiConfig && !isAborted()) {
    executed += 1;
    const aiStart = Date.now();
    try {
      const solvedVid = await solveQuizWithAi(
        aiConfig,
        { title: `Video Questions · ${lessonName}`, questions: unansweredVideoQs },
        { courseName, lessonName, highAccuracy: false }
      );
      succeeded += 1;
      for (const a of solvedVid.answers) {
        if (a.questionId) answerByQ.set(a.questionId, a);
      }
      onEvent({
        type: "step",
        action: "video-ai",
        sessionId,
        lessonId,
        lessonName,
        trace: {
          id: crypto.randomUUID(),
          timestamp: new Date().toISOString(),
          label: `${labelPrefix} · AI Video Qs (${solvedVid.usedModel}) · ${solvedVid.solvedCount}/${solvedVid.totalQuestions}`,
          method: "POST",
          endpoint: `/api/ai/solve-quiz [${solvedVid.usedModel}]`,
          status: 200,
          ok: true,
          durationMs: Date.now() - aiStart,
          response: solvedVid.answers,
        },
      });
    } catch (err) {
      failed += 1;
      onEvent({
        type: "step",
        action: "video-ai",
        sessionId,
        lessonId,
        lessonName,
        trace: {
          id: crypto.randomUUID(),
          timestamp: new Date().toISOString(),
          label: `${labelPrefix} · AI Video Qs · ${lessonName}`,
          method: "POST",
          endpoint: `/api/ai/solve-quiz`,
          status: 502,
          ok: false,
          durationMs: Date.now() - aiStart,
          error: err instanceof Error ? err.message : String(err),
        },
      });
    }
  }

  // Fallback seed option[0] for any remaining single-choice video Q so instant auto-fix can resolve it
  for (const q of videoQuestions) {
    const qId = q._id || q.id;
    if (!qId) continue;
    const cur = answerByQ.get(qId);
    if (!cur || !(cur.selectedOptionIds?.length || cur.orderedBlockIds?.length)) {
      const firstOptId = q.options?.[0]?._id || q.options?.[0]?.id;
      if (firstOptId) {
        answerByQ.set(qId, {
          questionId: qId,
          selectedOptionIds: [firstOptId],
          orderedBlockIds: [],
          blankAnswers: [],
          matchedPairs: [],
        });
      }
    }
  }

  const buildVideoBody = (): Record<string, unknown> => {
    if (videoQuestions.length === 0) return baseVideoBody;
    const orderedAnswers = videoQuestions
      .map((q) => {
        const qId = q._id || q.id || "";
        return answerByQ.get(qId);
      })
      .filter((a): a is QuizAnswerPayload => Boolean(a));
    return { ...baseVideoBody, answers: orderedAnswers };
  };

  const rejectedByQ = new Map<string, Set<string>>();
  const videoLoopStart = Date.now();
  let attemptNum = 0;
  let answerFixRounds = 0;
  let usedSmartTargetWait = false;
  let postTargetChecks = 0;
  let allVideoQsVerifiedCorrect = videoQuestions.length === 0;

  // Empirical Rikkei LMS server formula: elapsed >= (durationTime * minWatchPercent/100) / 3 (3x speed tolerance)
  // Only pre-wait before 1st POST /video when real durationTime is reported by API (never blind-sleep 160s on synthetic 600s fallback!).
  const targetWatchMs =
    hasKnownDuration && durationTime > 0
      ? Math.ceil(((durationTime * (minWatchPercent / 100)) / 3) * 1000) + 250
      : 0;
  const targetWatchSec = Math.ceil(targetWatchMs / 1000);
  const targetReadyAtMs = createdAtMs + targetWatchMs;

  // If video has NO in-video quiz questions and timer hasn't reached the 3x server threshold yet,
  // wait directly to targetReadyAtMs (calibrated to Rikkei server clock!) BEFORE firing POST /video so we submit ONCE cleanly!
  if (
    waitForVideoDone &&
    hasKnownDuration &&
    videoQuestions.length === 0 &&
    targetReadyAtMs - client.getServerNowMs() > 1200 &&
    !isAborted()
  ) {
    usedSmartTargetWait = true;
    let remMs = Math.min(targetReadyAtMs - client.getServerNowMs(), maxVideoWaitSec * 1000);
    while (remMs > 0 && !isAborted()) {
      const curElapsedSec = Math.max(0, Math.floor((client.getServerNowMs() - createdAtMs) / 1000));
      const remSecDisplay = Math.max(1, Math.ceil(remMs / 1000));
      onEvent({
        type: "wait",
        sessionId,
        lessonId,
        lessonName,
        waitedSec: curElapsedSec,
        maxWaitSec: targetWatchSec,
        nextRetryInSec: remSecDisplay,
        attempt: 0,
        message: `${labelPrefix} · Video ${durationTime}s · Chờ đúng ngưỡng 3×: ${curElapsedSec}s/${targetWatchSec}s (còn ${remSecDisplay}s — nộp 1 lần chuẩn)...`,
      });
      const tickMs = Math.min(5000, remMs);
      await abortableSleep(tickMs, isAborted);
      remMs = Math.min(
        Math.max(0, targetReadyAtMs - client.getServerNowMs()),
        Math.max(0, maxVideoWaitSec * 1000 - (Date.now() - videoLoopStart))
      );
    }
  }

  while (!isAborted() && !shouldStop && !videoDone) {
    attemptNum += 1;
    executed += 1;
    const videoBody = buildVideoBody();
    const vidRes = await traceCall(
      {
        label:
          answerFixRounds > 0 && !allVideoQsVerifiedCorrect
            ? `${labelPrefix} · Video Auto-Fix Qs #${answerFixRounds} · ${lessonName}`
            : attemptNum === 1
              ? `${labelPrefix} · Video · ${lessonName}`
              : `${labelPrefix} · Video Check #${attemptNum} · ${lessonName}`,
        method: "POST",
        endpoint: API_ENDPOINTS.STUDENT.PROGRESS_SUBMIT_VIDEO(lessonId),
        requestBody: videoBody,
      },
      () => client.submitVideoProgress(lessonId, videoBody)
    );

    if (vidRes.ok) {
      succeeded += 1;
      videoDone = extractVideoDone(vidRes.data);
      const qResults = extractVideoQuestionResults(vidRes.data);
      const wrongResults = qResults.filter((r) => r.isCorrect === false);
      const correctCount = qResults.filter((r) => r.isCorrect === true).length;

      if (videoQuestions.length > 0 && qResults.length > 0) {
        allVideoQsVerifiedCorrect = wrongResults.length === 0;
        // #13 Record server-verified correct video answers into anonymous Question-Hash Bank
        for (const r of qResults) {
          if (r.isCorrect === true && r.selectedOptionIds?.length) {
            const qDef = questionById.get(r.questionId);
            if (qDef) {
              globalVerifiedQuestionBank.recordVerified(qDef, {
                questionId: r.questionId,
                selectedOptionIds: r.selectedOptionIds,
                orderedBlockIds: [],
                blankAnswers: [],
                matchedPairs: [],
              });
            }
          }
        }
      }

      // CRITICAL FIX: Immediately detect & auto-correct wrong in-video question answers in ~150ms!
      let rotatedAnyAnswer = false;
      if (!videoDone && wrongResults.length > 0 && answerFixRounds < 4) {
        for (const wr of wrongResults) {
          const qDef = questionById.get(wr.questionId);
          const curAns = answerByQ.get(wr.questionId);
          const submittedIds = wr.selectedOptionIds ?? curAns?.selectedOptionIds ?? [];
          let rejSet = rejectedByQ.get(wr.questionId);
          if (!rejSet) {
            rejSet = new Set<string>();
            rejectedByQ.set(wr.questionId, rejSet);
          }
          for (const sid of submittedIds) rejSet.add(sid);

          const nextOpt = (qDef?.options ?? []).find((opt) => {
            const optId = opt._id || opt.id;
            return optId && !rejSet!.has(optId);
          });
          const nextOptId = nextOpt?._id || nextOpt?.id;
          if (nextOptId) {
            answerByQ.set(wr.questionId, {
              questionId: wr.questionId,
              selectedOptionIds: [nextOptId],
              orderedBlockIds: [],
              blankAnswers: [],
              matchedPairs: [],
            });
            rotatedAnyAnswer = true;
          }
        }
      }

      onEvent({
        type: "step",
        action: "video",
        sessionId,
        lessonId,
        lessonName,
        videoDone,
        attempt: attemptNum,
        warning: !videoDone
          ? rotatedAnyAnswer
            ? `Phát hiện ${wrongResults.length}/${qResults.length} câu trong video sai — tự đổi đáp án ngay!`
            : videoQuestions.length > 0 && qResults.length > 0
              ? `Câu hỏi video ${correctCount}/${qResults.length} ✓ — đang chờ đủ ngưỡng thời gian xem (${targetWatchSec}s)`
              : `Server giữ video.done=false (đang chờ đủ ngưỡng thời gian xem ~${targetWatchSec}s)`
          : undefined,
        trace: vidRes.trace,
      });

      if (videoDone) {
        break;
      }

      // Immediately re-submit corrected in-video answers with ZERO wait!
      if (rotatedAnyAnswer) {
        answerFixRounds += 1;
        continue;
      }
    } else {
      const kind = classifyTranslateError(
        vidRes.status,
        vidRes.error,
        vidRes.trace.messageCode
      );
      if (kind === "needs_open" && attemptNum === 1) {
        await client.openLesson(lessonId).catch(() => { });
        continue;
      }
      if (kind === "skip_cleanly") {
        skipped += 1;
        onEvent({
          type: "skip",
          sessionId,
          lessonId,
          lessonName,
          reason: `Bỏ qua Video (${vidRes.error})`,
        });
        break;
      }
      if (isTransientNetworkOrRateError(vidRes.status, vidRes.error) && attemptNum <= 4) {
        onEvent({
          type: "wait",
          sessionId,
          lessonId,
          lessonName,
          message: `${labelPrefix} · Server LMS tạm bận (HTTP ${vidRes.status || "network"}) — tự chờ 2.5s rồi nộp lại Video...`,
        });
        await abortableSleep(2500, isAborted);
        continue;
      }
      failed += 1;
      if (stopOnError) shouldStop = true;
      onEvent({
        type: "step",
        action: "video",
        sessionId,
        lessonId,
        lessonName,
        videoDone: false,
        attempt: attemptNum,
        trace: vidRes.trace,
      });
      break;
    }

    if (!waitForVideoDone) {
      break;
    }

    const waitedSec = Math.round((Date.now() - videoLoopStart) / 1000);
    if (waitedSec >= maxVideoWaitSec) {
      onEvent({
        type: "status",
        sessionId,
        lessonId,
        message: `${labelPrefix} · Đã chờ ${waitedSec}s nhưng server vẫn chưa bật video.done=true.`,
      });
      break;
    }

    // SMART EXACT-MILLISECOND TARGET WAIT (calibrated with serverClockOffsetMs):
    // Sleep directly to `createdAtMs + ceil((duration * minWatchPercent/100)/3 * 1000) + 250ms`
    // with 5s UI countdown ticks and exact sub-second final tick -> ~99% 1-shot video.done=true!
    const remainingToTargetMs = targetReadyAtMs - client.getServerNowMs();
    const maxRemainingMs = Math.max(0, maxVideoWaitSec * 1000 - (Date.now() - videoLoopStart));
    if (!usedSmartTargetWait && remainingToTargetMs > 250 && maxRemainingMs > 0) {
      usedSmartTargetWait = true;
      let remMs = Math.min(remainingToTargetMs, maxRemainingMs);
      while (remMs > 0 && !isAborted()) {
        const curElapsedSec = Math.max(0, Math.floor((client.getServerNowMs() - createdAtMs) / 1000));
        const remSecDisplay = Math.max(1, Math.ceil(remMs / 1000));
        onEvent({
          type: "wait",
          sessionId,
          lessonId,
          lessonName,
          waitedSec: curElapsedSec,
          maxWaitSec: targetWatchSec,
          nextRetryInSec: remSecDisplay,
          attempt: attemptNum,
          message: `${labelPrefix} · Video ${durationTime}s${videoQuestions.length > 0 && allVideoQsVerifiedCorrect ? " (câu hỏi ✓)" : ""
            } · Chờ đúng ngưỡng 3×: ${curElapsedSec}s/${targetWatchSec}s (còn ${remSecDisplay}s)...`,
        });
        const tickMs = Math.min(5000, remMs);
        await abortableSleep(tickMs, isAborted);
        remMs = Math.min(
          Math.max(0, targetReadyAtMs - client.getServerNowMs()),
          Math.max(0, maxVideoWaitSec * 1000 - (Date.now() - videoLoopStart))
        );
      }
      continue;
    }

    // Fast clock-skew recovery (1.5s -> 2s -> 3s -> retryIntervalSec) if 1st check at target missed by ms
    postTargetChecks += 1;
    const backoffMs =
      postTargetChecks === 1
        ? 1500
        : postTargetChecks === 2
          ? 2000
          : postTargetChecks === 3
            ? 3000
            : retryIntervalSec * 1000;
    const sleepMs = Math.min(backoffMs, Math.max(1000, maxRemainingMs));
    const sleepSecDisplay = (sleepMs / 1000).toFixed(1);
    onEvent({
      type: "wait",
      sessionId,
      lessonId,
      lessonName,
      waitedSec,
      maxWaitSec: maxVideoWaitSec,
      nextRetryInSec: Math.ceil(sleepMs / 1000),
      attempt: attemptNum,
      message: `${labelPrefix} · Đang chốt video.done (${waitedSec}s/${maxVideoWaitSec}s, kiểm tra lại sau ${sleepSecDisplay}s)...`,
    });
    await abortableSleep(sleepMs, isAborted);
  }

  return { done: videoDone, executed, succeeded, failed, skipped, shouldStop };
}

export async function runCourseAutoSync(
  _req: Request,
  res: Response,
  client: RikkeiLmsClient,
  opts: CourseSyncOptions,
  externalStream?: {
    sendEvent: (event: Record<string, unknown>) => void;
    isAborted: () => boolean;
  }
): Promise<void> {
  let localAborted = false;
  if (!externalStream) {
    res.setHeader("Content-Type", "application/x-ndjson; charset=utf-8");
    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.setHeader("Connection", "keep-alive");
    res.flushHeaders?.();

    res.on("close", () => {
      if (!res.writableEnded) {
        localAborted = true;
      }
    });
  }

  const runId = crypto.randomBytes(3).toString("hex");
  const isDebugSequential = opts.debugSequential === true;
  const isAborted = () => (externalStream ? externalStream.isAborted() : localAborted);
  const sendEvent = (event: Record<string, unknown>) => {
    const tagged = { runId, ...event };
    if (externalStream) {
      externalStream.sendEvent({ courseId: opts.courseId, ...tagged });
      return;
    }
    if (res.writableEnded) return;
    res.write(`${JSON.stringify(tagged)}\n`);
  };

  // Alias kept so inner closures check live abort state cleanly
  const checkAborted = isAborted;
  const startedAt = Date.now();
  let executed = 0;
  let succeeded = 0;
  let failed = 0;
  let skipped = 0;
  let quizFailedCount = 0;
  let sessionsProcessed = 0;
  let sessionsCompletedNow = 0;
  let shouldStop = false;

  const maxSessions =
    typeof opts.maxSessions === "number" && opts.maxSessions > 0
      ? Math.round(opts.maxSessions)
      : 999;
  const retryIntervalSec = Math.max(4, Math.min(60, Math.round(opts.videoRetryIntervalSec || 5)));
  const maxVideoWaitSec = Math.max(0, Math.min(900, Math.round(opts.maxVideoWaitSec ?? 360)));
  const aiReady = opts.useAiForQuiz && isAiConfigReady(opts.aiConfig);

  sendEvent({
    type: "start",
    courseId: opts.courseId,
    maxSessions,
    waitForVideoDone: opts.waitForVideoDone,
    aiEnabled: aiReady,
    timestamp: new Date().toISOString(),
  });

  const fetchLatestCourseState = async (
    cachedSessionsList?: unknown
  ): Promise<{
    sessions: NormalizedSession[];
    sessionsListRaw: unknown;
    courseMeta: {
      id: string;
      name?: string;
      accessMode?: string;
      openLearning?: boolean;
    } | null;
  } | null> => {
    executed += 1;
    const needSessionsList = cachedSessionsList === undefined;
    if (needSessionsList) executed += 1;

    const [pdCall, slCall] = await Promise.all([
      traceCall(
        {
          label: `Sync Course Progress (${opts.courseId})`,
          method: "GET",
          endpoint: API_ENDPOINTS.STUDENT.PROGRESS_COURSE_DETAIL(opts.courseId),
        },
        () => client.getCourseProgressDetail(opts.courseId)
      ),
      needSessionsList
        ? traceCall(
          {
            label: `Sync Sessions & Flashcards (${opts.courseId})`,
            method: "GET",
            endpoint: API_ENDPOINTS.STUDENT.SESSIONS_BY_COURSE(opts.courseId),
          },
          () => client.getSessionsByCourse(opts.courseId)
        )
        : Promise.resolve(null),
    ]);

    if (pdCall.ok) succeeded += 1;
    else {
      failed += 1;
      sendEvent({ type: "step", action: "sync", trace: pdCall.trace });
      return null;
    }

    let sessionsListRaw = cachedSessionsList;
    if (slCall) {
      if (slCall.ok) {
        succeeded += 1;
        sessionsListRaw = slCall.data;
      } else {
        failed += 1;
        sessionsListRaw = [];
      }
      sendEvent({ type: "step", action: "sync-sessions-meta", trace: slCall.trace });
    }

    const sessions = normalizeCourseSessions(opts.courseId, {
      sessionsList: sessionsListRaw,
      progressDetail: pdCall.data,
    });

    const pdCourse =
      isRecord(pdCall.data) && isRecord(pdCall.data.course)
        ? pdCall.data.course
        : null;

    const courseMeta = pdCourse
      ? {
        id: typeof pdCourse.id === "string" ? pdCourse.id : opts.courseId,
        name: typeof pdCourse.name === "string" ? pdCourse.name : opts.courseName,
        accessMode:
          typeof pdCourse.accessMode === "string" ? pdCourse.accessMode : undefined,
        openLearning:
          typeof pdCourse.openLearning === "boolean"
            ? pdCourse.openLearning
            : undefined,
      }
      : null;

    sendEvent({
      type: "sync",
      courseId: opts.courseId,
      courseMeta,
      sessions,
      completedSessions: sessions.filter((s) => s.completed).length,
      totalSessions: sessions.length,
      lockedSessions: sessions.filter((s) => s.locked).length,
      trace: pdCall.trace,
    });

    return { sessions, sessionsListRaw, courseMeta };
  };

  const attemptedSessionIds = new Set<string>();
  const completedFlashcardDecks = new Set<string>();
  // Course-wide pre-open registry for Pipelined createdAt Warm-Up + Checkpoint Smart Resume!
  const rawAuthToken =
    opts.accountKey ??
    (isRecord(_req) && isRecord(_req.headers) && typeof _req.headers["x-rikkei-access-token"] === "string"
      ? _req.headers["x-rikkei-access-token"]
      : "");
  const accountHash = hashAccountKey(rawAuthToken);
  const coursePreOpenedLessonIds = new Set<string>();
  const courseOpenedAtByLessonId = new Map<string, number>();

  // Hydrate Checkpoint & Smart Resume state from previous run/restart
  const savedCheckpoints = globalCheckpointStore.getCourseCheckpoints(accountHash, opts.courseId);
  for (const [lId, cp] of Object.entries(savedCheckpoints)) {
    if (typeof cp.openedAtMs === "number" && Number.isFinite(cp.openedAtMs)) {
      coursePreOpenedLessonIds.add(lId);
      courseOpenedAtByLessonId.set(lId, cp.openedAtMs);
    }
  }

  const warmedUpSessionIds = new Set<string>();
  // Per-Account Rate-Limit Isolation: each hashed account gets its own AIMD governor!
  const governor =
    opts.sharedGovernor ??
    globalAccountGovernorRegistry.getForAccount(accountHash, {
      initialStaggerMs: 120,
      minStaggerMs: 70,
      maxStaggerMs: 550,
      initialConcurrency: 6,
      minConcurrency: 2,
      maxConcurrency: 6,
    });
  const metadataCoalescer = new MetadataCoalescer(8_000);
  const negativeAnswerCache = new NegativeAnswerCache();
  // Per-Session Context Isolation + Anomaly Auto-Pause Guard (protects this account from lockouts!)
  const anomalyGuard = new AccountAnomalyGuard();
  const lessonDlq = new DeadLetterQueue<{
    session: NormalizedSession;
    lesson: NormalizedSession["lessons"][number];
    lIdx: number;
  }>(2);
  const backgroundLanePromises: Promise<void>[] = [];
  let resolvedCourseName = opts.courseName;
  let cachedSessionsList: unknown = undefined;
  let sweptPriorFlashcards = false;
  let priorFlashcardsPromise: Promise<void> | null = null;

  const MAX_PARALLEL_SESSIONS = isDebugSequential ? 1 : 4;
  const getEffectiveConcurrency = () => (isDebugSequential ? 1 : governor.getConcurrency());
  let latestState = await fetchLatestCourseState(cachedSessionsList);
  if (latestState) {
    cachedSessionsList = latestState.sessionsListRaw;
    if (latestState.courseMeta?.name) {
      resolvedCourseName = latestState.courseMeta.name;
    }

    // SPEED BOOST: Sweep prior completed sessions' Flashcards IN THE BACKGROUND (non-blocking!)
    // Skip sweeping unrelated old sessions when running a targeted 1-session unlock
    if (
      !sweptPriorFlashcards &&
      maxSessions > 1 &&
      opts.steps.submitFlashcard &&
      opts.includeCompletedFlashcards !== false
    ) {
      sweptPriorFlashcards = true;
      const priorDecks = latestState.sessions.filter(
        (s) =>
          !s.locked &&
          s.completed &&
          s.flashcardDeckId &&
          !completedFlashcardDecks.has(s.flashcardDeckId)
      );
      if (priorDecks.length > 0) {
        for (const ps of priorDecks) {
          completedFlashcardDecks.add(ps.flashcardDeckId!);
        }
        priorFlashcardsPromise = (async () => {
          for (const ps of priorDecks) {
            if (checkAborted() || shouldStop) break;
            const deckId = ps.flashcardDeckId!;
            const fcRes = await completeFlashcardDeck(client, deckId, {
              labelPrefix: `S${ps.position} · Flashcard`,
              isAborted: checkAborted,
            });
            if (!fcRes.alreadyCompleted) {
              executed += 1;
              if (fcRes.ok) succeeded += 1;
              else failed += 1;
              const summaryTrace = fcRes.traces[fcRes.traces.length - 1];
              if (summaryTrace) {
                sendEvent({
                  type: "step",
                  action: "flashcard",
                  sessionId: ps.id,
                  flashcardDeckId: deckId,
                  knownCount: fcRes.knownAfter,
                  totalCount: fcRes.totalCount,
                  trace: summaryTrace,
                });
              }
            }
          }
        })();
      }
    }

    // Helper: Estimate session total video duration for Longest-Job-First (LPT) ordering
    const estimateSessionVideoWeight = (s: NormalizedSession): number =>
      s.lessons.reduce((sum, l) => sum + (!l.completed ? l.durationTime ?? 0 : 0), 0);

    // Dynamic Sliding-Window Queue & Worker Coordination (ZERO wave-barrier idle time!)
    const readyQueue: Array<{ session: NormalizedSession; index: number }> = [];
    const startedSessionIds = new Set<string>();
    const workerWakeResolvers: Array<() => void> = [];
    const notifyWorkers = () => {
      while (workerWakeResolvers.length > 0) {
        const resolve = workerWakeResolvers.shift();
        resolve?.();
      }
    };
    const waitForWorkOrDone = () =>
      new Promise<void>((resolve) => {
        let settled = false;
        const done = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(done, 1000);
        workerWakeResolvers.push(done);
      });

    // PIPELINED createdAt WARM-UP (Full-budget across ALL queued unlocked sessions beyond active workers):
    // Gently pre-opens unlocked incomplete lessons sitting behind the active sliding window so their
    // `progress.createdAt` starts ticking at t=0 -> 0s wait when a worker picks them up!
    const triggerWarmupForSessions = (sessionsSnapshot: NormalizedSession[]) => {
      if (isDebugSequential || !opts.steps.openLesson || checkAborted() || shouldStop) return;
      const queuedWaiting = readyQueue
        .slice(MAX_PARALLEL_SESSIONS)
        .map((q) => q.session)
        .filter((s) => !warmedUpSessionIds.has(s.id) && !startedSessionIds.has(s.id));
      const extraUnlocked = sessionsSnapshot.filter(
        (s) =>
          !s.locked &&
          !s.completed &&
          !warmedUpSessionIds.has(s.id) &&
          !startedSessionIds.has(s.id) &&
          !attemptedSessionIds.has(s.id)
      );
      const seenWarm = new Set<string>();
      const scopedWarm: NormalizedSession[] = [];
      for (const s of [...queuedWaiting, ...extraUnlocked]) {
        if (!seenWarm.has(s.id)) {
          seenWarm.add(s.id);
          scopedWarm.push(s);
        }
      }
      if (scopedWarm.length === 0) return;

      for (const us of scopedWarm) warmedUpSessionIds.add(us.id);
      void (async () => {
        const lessonsToWarm: Array<{ id: string; duration: number }> = [];
        for (const us of scopedWarm) {
          for (const l of us.lessons) {
            if (
              l?.id &&
              !l.completed &&
              !l.locked &&
              (l.status ?? "").toUpperCase() !== "LOCKED" &&
              !coursePreOpenedLessonIds.has(l.id)
            ) {
              lessonsToWarm.push({ id: l.id, duration: l.durationTime ?? 0 });
            }
          }
        }
        // Warm longest videos first (LPT)
        lessonsToWarm.sort((a, b) => b.duration - a.duration);
        if (lessonsToWarm.length > 0) {
          sendEvent({
            type: "status",
            message: `🚀 Pipeline Warm-Up: Đang mở trước ${lessonsToWarm.length} bài ở ${scopedWarm.length} buổi mở kế tiếp để đồng hồ 3× chạy ngầm sẵn...`,
          });
          await runWithConcurrency(
            lessonsToWarm,
            2,
            Math.max(120, governor.getJitteredStaggerMs()),
            async (l) => {
              if (checkAborted() || shouldStop || coursePreOpenedLessonIds.has(l.id)) return;
              try {
                const openData = await client.openLesson(l.id);
                governor.recordSuccess();
                coursePreOpenedLessonIds.add(l.id);
                const ts =
                  isRecord(openData) && typeof openData.createdAt === "string"
                    ? Date.parse(openData.createdAt)
                    : NaN;
                const openedAtMs = Number.isFinite(ts) ? ts : client.getServerNowMs();
                courseOpenedAtByLessonId.set(l.id, openedAtMs);
                globalCheckpointStore.updateLesson(accountHash, opts.courseId, l.id, {
                  openedAtMs,
                });
              } catch (err) {
                if (err instanceof RikkeiApiError && err.status === 429) {
                  governor.recordRateLimit();
                }
                // ignore locked/transient warm-up errors; main worker handles cleanly
              }
            }
          );
        }
      })();
    };

    const enqueueReadyFromState = (sessionsSnapshot: NormalizedSession[]): number => {
      const remainingBudget = Math.max(0, maxSessions - sessionsProcessed);
      if (remainingBudget <= 0) return 0;
      const candidates = sessionsSnapshot
        .filter((s) => !s.locked && !s.completed && !attemptedSessionIds.has(s.id))
        .sort((a, b) => estimateSessionVideoWeight(b) - estimateSessionVideoWeight(a))
        .slice(0, remainingBudget);

      for (const s of candidates) {
        attemptedSessionIds.add(s.id);
        sessionsProcessed += 1;
        readyQueue.push({ session: s, index: sessionsProcessed });
      }
      if (candidates.length > 0) {
        notifyWorkers();
      }
      return candidates.length;
    };

    type CourseStateResult = Awaited<ReturnType<typeof fetchLatestCourseState>>;
    let inFlightRefresh: Promise<CourseStateResult> | null = null;
    const refreshCourseStateSerialized = async (): Promise<CourseStateResult> => {
      if (inFlightRefresh) return inFlightRefresh;
      inFlightRefresh = (async () => {
        try {
          const fresh = await fetchLatestCourseState(cachedSessionsList);
          if (fresh) {
            latestState = fresh;
            cachedSessionsList = fresh.sessionsListRaw;
            enqueueReadyFromState(fresh.sessions);
            triggerWarmupForSessions(fresh.sessions);
          }
          return fresh;
        } finally {
          inFlightRefresh = null;
        }
      })();
      return inFlightRefresh;
    };

    const processSingleSession = async (
      nextSession: NormalizedSession,
      sessionIndex: number
    ): Promise<void> => {
      if (checkAborted() || shouldStop) return;

      sendEvent({
        type: "session-start",
        sessionId: nextSession.id,
        sessionName: nextSession.name,
        position: nextSession.position,
        sessionIndex,
        totalLessons: nextSession.lessons.length,
      });

      let lessons = nextSession.lessons;
      let practices = nextSession.practices;
      if (lessons.length === 0 || opts.steps.submitPractice) {
        executed += 1;
        const detailCall = await traceCall(
          {
            label: `S${nextSession.position} · Load Content`,
            method: "GET",
            endpoint: API_ENDPOINTS.STUDENT.SESSION_CONTENT(nextSession.id),
          },
          async () => {
            const [lRes, cRes] = await Promise.allSettled([
              client.getLessonsBySession(nextSession.id),
              client.getSessionContent(nextSession.id),
            ]);
            return {
              lessons: lRes.status === "fulfilled" ? lRes.value : [],
              content: cRes.status === "fulfilled" ? cRes.value : null,
            };
          }
        );
        if (detailCall.ok) {
          succeeded += 1;
          const norm = normalizeSessionDetail(nextSession.id, {
            lessons: detailCall.data.lessons,
            content: detailCall.data.content,
          });
          if (lessons.length === 0) lessons = norm.lessons;
          if (practices.length === 0) practices = norm.practices;
        } else {
          failed += 1;
        }
        sendEvent({
          type: "step",
          action: "session-detail",
          sessionId: nextSession.id,
          trace: detailCall.trace,
        });
      }

      // SPEED BOOST 1: Pre-open ONLY currently UNLOCKED incomplete lessons in parallel at t=0
      // Prioritized by #4 Critical-Path -> #5 Fast-Track -> #14 Reading-Only -> LPT Longest Video!
      const preOpenedLessonIds = coursePreOpenedLessonIds;
      const openedAtByLessonId = courseOpenedAtByLessonId;
      const unlockedRawCandidates = lessons
        .map((lesson, lIdx) => ({ lesson, lIdx }))
        .filter(
          ({ lesson }) =>
            lesson?.id &&
            !lesson.completed &&
            !lesson.locked &&
            (lesson.status ?? "").toUpperCase() !== "LOCKED" &&
            !preOpenedLessonIds.has(lesson.id)
        );
      const unlockedPendingLessons = prioritizeLessonsForExecution(
        lessons,
        unlockedRawCandidates,
        openedAtByLessonId,
        client.getServerNowMs()
      ).map((p) => p.lesson);
      if (opts.steps.openLesson && unlockedPendingLessons.length > 0 && !checkAborted() && !shouldStop) {
        await runWithConcurrency(
          unlockedPendingLessons,
          governor.getConcurrency(),
          governor.getJitteredStaggerMs(),
          async (l) => {
            executed += 1;
            const openRes = await traceCall(
              {
                label: `S${nextSession.position} · Open · ${l.name}`,
                method: "POST",
                endpoint: API_ENDPOINTS.STUDENT.PROGRESS_OPEN_LESSON(l.id),
              },
              () => client.openLesson(l.id)
            );
            if (openRes.ok) {
              governor.recordSuccess();
              succeeded += 1;
              preOpenedLessonIds.add(l.id);
              const openCreatedAt =
                isRecord(openRes.data) && typeof openRes.data.createdAt === "string"
                  ? Date.parse(openRes.data.createdAt)
                  : NaN;
              const openedAtMs = Number.isFinite(openCreatedAt)
                ? openCreatedAt
                : client.getServerNowMs();
              openedAtByLessonId.set(l.id, openedAtMs);
              globalCheckpointStore.updateLesson(accountHash, opts.courseId, l.id, { openedAtMs });
              sendEvent({
                type: "step",
                action: "open",
                sessionId: nextSession.id,
                lessonId: l.id,
                lessonName: l.name,
                trace: openRes.trace,
              });
            } else {
              const anom = anomalyGuard.recordStatus(openRes.status);
              if (anom.paused) {
                shouldStop = true;
                sendEvent({
                  type: "status",
                  sessionId: nextSession.id,
                  message: `🛡️ ${anom.reason}`,
                });
                return;
              }
              const kind = classifyTranslateError(
                openRes.status,
                openRes.error,
                openRes.trace.messageCode
              );
              if (kind === "skip_cleanly") {
                skipped += 1;
                sendEvent({
                  type: "skip",
                  sessionId: nextSession.id,
                  lessonId: l.id,
                  lessonName: l.name,
                  reason: `Bỏ qua Open (${openRes.error})`,
                });
              } else {
                failed += 1;
                sendEvent({
                  type: "step",
                  action: "open",
                  sessionId: nextSession.id,
                  lessonId: l.id,
                  lessonName: l.name,
                  trace: openRes.trace,
                });
              }
            }
          });
      }

      // SPEED BOOST 2: Kick off session-level Flashcard Deck in parallel right away!
      let sessionFlashcardPromise: Promise<void> | null = null;
      if (
        opts.steps.submitFlashcard &&
        nextSession.flashcardDeckId &&
        !completedFlashcardDecks.has(nextSession.flashcardDeckId) &&
        !checkAborted() &&
        !shouldStop
      ) {
        const deckId = nextSession.flashcardDeckId;
        completedFlashcardDecks.add(deckId);
        sessionFlashcardPromise = (async () => {
          executed += 1;
          const fcRes = await completeFlashcardDeck(client, deckId, {
            labelPrefix: `S${nextSession.position} · Flashcard`,
            isAborted: checkAborted,
          });
          if (fcRes.ok) succeeded += 1;
          else failed += 1;
          const summaryTrace = fcRes.traces[fcRes.traces.length - 1];
          if (summaryTrace) {
            sendEvent({
              type: "step",
              action: "flashcard",
              sessionId: nextSession.id,
              flashcardDeckId: deckId,
              knownCount: fcRes.knownAfter,
              totalCount: fcRes.totalCount,
              trace: summaryTrace,
            });
          }
        })();
      }

      // Process a single lesson with PARALLEL Reading + Quiz Pre-Solve (with Reading Context!) + Video!
      const processSingleLesson = async (
        lesson: NormalizedSession["lessons"][number],
        lIdx: number,
        laneTag: "FAST" | "CRIT" | "READ" | "LPT" | "SEQ" | "DLQ" = "SEQ"
      ): Promise<void> => {
        if (!lesson?.id || checkAborted() || shouldStop) return;
        const tracePrefix = `[${runId}·${laneTag}] S${nextSession.position}`;

        if (lesson.completed) {
          skipped += 1;
          sendEvent({
            type: "skip",
            sessionId: nextSession.id,
            lessonId: lesson.id,
            lessonName: lesson.name,
            reason: "Bài học đã hoàn thành",
          });
          return;
        }

        // If this lesson was LOCKED when session started (e.g. Lesson 02 waiting for Lesson 01),
        // probe POST /open now to see if previous lesson unlocked it — if still translate.Lesson locked, skip cleanly!
        if (opts.steps.openLesson && !preOpenedLessonIds.has(lesson.id) && !checkAborted() && !shouldStop) {
          executed += 1;
          const lateOpenRes = await traceCall(
            {
              label: `S${nextSession.position} · Open · ${lesson.name}`,
              method: "POST",
              endpoint: API_ENDPOINTS.STUDENT.PROGRESS_OPEN_LESSON(lesson.id),
            },
            () => client.openLesson(lesson.id)
          );
          if (lateOpenRes.ok) {
            succeeded += 1;
            preOpenedLessonIds.add(lesson.id);
            const openCreatedAt =
              isRecord(lateOpenRes.data) && typeof lateOpenRes.data.createdAt === "string"
                ? Date.parse(lateOpenRes.data.createdAt)
                : NaN;
            openedAtByLessonId.set(
              lesson.id,
              Number.isFinite(openCreatedAt) ? openCreatedAt : Date.now()
            );
            sendEvent({
              type: "step",
              action: "open",
              sessionId: nextSession.id,
              lessonId: lesson.id,
              lessonName: lesson.name,
              trace: lateOpenRes.trace,
            });
          } else {
            const kind = classifyTranslateError(
              lateOpenRes.status,
              lateOpenRes.error,
              lateOpenRes.trace.messageCode
            );
            if (kind === "skip_cleanly") {
              skipped += 1;
              sendEvent({
                type: "skip",
                sessionId: nextSession.id,
                lessonId: lesson.id,
                lessonName: lesson.name,
                reason: `Bỏ qua tự động (${lateOpenRes.error})`,
              });
              return;
            }
            failed += 1;
            sendEvent({
              type: "step",
              action: "open",
              sessionId: nextSession.id,
              lessonId: lesson.id,
              lessonName: lesson.name,
              trace: lateOpenRes.trace,
            });
            if (opts.stopOnError) shouldStop = true;
            return;
          }
        }

        executed += 1;
        const studyRes = await traceCall(
          {
            label: `${tracePrefix} · Study Detail · ${lesson.name}`,
            method: "GET",
            endpoint: API_ENDPOINTS.STUDENT.PROGRESS_LESSON_FOR_STUDY(lesson.id),
          },
          () =>
            metadataCoalescer.getOrFetch(
              `study:${lesson.id}`,
              () => client.getLessonForStudy(lesson.id),
              5_000
            )
        );
        if (studyRes.ok) {
          succeeded += 1;
          sendEvent({
            type: "step",
            action: "study",
            sessionId: nextSession.id,
            lessonId: lesson.id,
            lessonName: lesson.name,
            trace: studyRes.trace,
          });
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
              sessionId: nextSession.id,
              lessonId: lesson.id,
              lessonName: lesson.name,
              reason: `Bỏ qua bài học (${studyRes.error})`,
            });
            return;
          }
          failed += 1;
          sendEvent({
            type: "step",
            action: "study",
            sessionId: nextSession.id,
            lessonId: lesson.id,
            lessonName: lesson.name,
            trace: studyRes.trace,
          });
          if (opts.stopOnError) shouldStop = true;
          return;
        }

        const normLesson = normalizeLesson(studyRes.data, lIdx, nextSession.id);
        if (normLesson?.completed) {
          skipped += 1;
          return;
        }

        const studyObj = isRecord(studyRes.data) ? studyRes.data : {};
        const rawLesson = isRecord(studyObj.lesson) ? studyObj.lesson : {};
        const rawProgress = isRecord(studyObj.progress) ? studyObj.progress : {};
        const rawProgComps = isRecord(rawProgress.components) ? rawProgress.components : {};
        const existingVideoProgress = isRecord(rawProgComps.video) ? rawProgComps.video : null;
        const rawVideo = isRecord(rawLesson.video) ? rawLesson.video : null;
        const rawReading = isRecord(rawLesson.reading) ? rawLesson.reading : null;
        const completionSettings = isRecord(rawLesson.completionSettings)
          ? rawLesson.completionSettings
          : {};
        const videoSettings = isRecord(completionSettings.video)
          ? completionSettings.video
          : {};
        const videoRequired =
          videoSettings.required !== false && normLesson?.videoRequired !== false;
        const videoMinWatchPercent =
          typeof videoSettings.minWatchPercent === "number" && videoSettings.minWatchPercent > 0
            ? videoSettings.minWatchPercent
            : 80;
        const readingSettings = isRecord(completionSettings.reading)
          ? completionSettings.reading
          : {};
        const readingRequired =
          readingSettings.required !== false && normLesson?.readingRequired !== false;
        const readingAiGrading = readingSettings.aiGrading !== false;
        const quizSettings = isRecord(completionSettings.quiz)
          ? completionSettings.quiz
          : {};
        const quizRequired =
          quizSettings.required !== false && normLesson?.quizRequired !== false;
        const videoQuestions = Array.isArray(rawVideo?.questions)
          ? (rawVideo.questions as QuizQuestionInput[])
          : [];

        const studyCreatedAtMs =
          typeof rawProgress.createdAt === "string" ? Date.parse(rawProgress.createdAt) : NaN;
        const progressCreatedAtMs = Number.isFinite(studyCreatedAtMs)
          ? studyCreatedAtMs
          : openedAtByLessonId.get(lesson.id) ?? Date.now();

        const rawDurationCandidate = normLesson?.durationTime ?? lesson.durationTime;
        const hasKnownDuration =
          typeof rawDurationCandidate === "number" &&
          Number.isFinite(rawDurationCandidate) &&
          rawDurationCandidate > 0;
        const durationTime = hasKnownDuration ? rawDurationCandidate : 600;
        const videoUnavailable = rawLesson.videoUnavailable === true;
        const hasUsableVideo =
          !videoUnavailable &&
          Boolean(
            (rawVideo && (typeof rawVideo.url === "string" && rawVideo.url.trim())) ||
            videoQuestions.length > 0 ||
            (typeof rawLesson.videoUrl === "string" && rawLesson.videoUrl.trim())
          );
        const rawHasVideo = (normLesson?.hasVideo ?? lesson.hasVideo) && hasUsableVideo;
        if (rawHasVideo && !videoRequired) {
          skipped += 1;
          sendEvent({
            type: "skip",
            sessionId: nextSession.id,
            lessonId: lesson.id,
            lessonName: lesson.name,
            reason: "Video không bắt buộc (required=false) — tự bỏ qua, vẫn tính 100%",
          });
        }
        const hasVideo = rawHasVideo && videoRequired;
        const hasReading =
          (normLesson?.hasReading ?? lesson.hasReading) && Boolean(rawReading) && readingRequired;
        const hasQuiz =
          (normLesson?.hasQuiz ?? lesson.hasQuiz) &&
          Boolean(normLesson?.quizId ?? lesson.quizId) &&
          quizRequired;
        let videoDone = normLesson?.videoCompleted ?? lesson.videoCompleted ?? false;
        let readingDone = normLesson?.readingCompleted ?? lesson.readingCompleted ?? false;
        let quizDone = normLesson?.quizCompleted ?? lesson.quizCompleted ?? false;
        const quizId = normLesson?.quizId ?? lesson.quizId;
        const quizAttemptsUsed = normLesson?.quizAttempts ?? 0;
        const quizLockState = isQuizLockedNow(normLesson?.quizLockedUntil ?? lesson.quizLockedUntil);

        if (hasQuiz && !quizDone && quizLockState.locked) {
          skipped += 1;
          quizFailedCount += 1;
          sendEvent({
            type: "skip",
            sessionId: nextSession.id,
            lessonId: lesson.id,
            lessonName: lesson.name,
            reason: `Quiz đang bị server khóa đến ${quizLockState.untilText} — bỏ qua để không tốn AI/lỗi`,
          });
        }

        // Lesson-level Flashcard if present
        const lessonDeckId =
          normLesson?.flashcardDeckId ??
          lesson.flashcardDeckId ??
          extractFlashcardDeckId(rawLesson);
        const lessonFlashcardPromise =
          opts.steps.submitFlashcard &&
            lessonDeckId &&
            !completedFlashcardDecks.has(lessonDeckId) &&
            !checkAborted()
            ? (async () => {
              completedFlashcardDecks.add(lessonDeckId);
              executed += 1;
              const fcRes = await completeFlashcardDeck(client, lessonDeckId, {
                labelPrefix: `S${nextSession.position} · ${lesson.name}`,
                isAborted: checkAborted,
              });
              if (fcRes.ok) succeeded += 1;
              else failed += 1;
              const st = fcRes.traces[fcRes.traces.length - 1];
              if (st) {
                sendEvent({
                  type: "step",
                  action: "flashcard",
                  sessionId: nextSession.id,
                  lessonId: lesson.id,
                  flashcardDeckId: lessonDeckId,
                  trace: st,
                });
              }
            })()
            : Promise.resolve();

        // Pre-extract lesson reading plain text so Quiz AI can see exact arrays/code/formulas!
        const readingContextPromise =
          rawReading && hasQuiz && !quizDone && !quizLockState.locked
            ? extractReadingPlainText(rawReading).catch(() => "")
            : Promise.resolve("");

        // SPEED BOOST 3: Run Reading + Quiz Pre-Solve + Video (full pipeline!) + Lesson Flashcard ALL IN PARALLEL!
        const readingPromise =
          opts.steps.submitReading && hasReading && !readingDone && !checkAborted() && !shouldStop
            ? completeLessonReading({
              client,
              lessonId: lesson.id,
              lessonName: lesson.name,
              sessionId: nextSession.id,
              courseId: opts.courseId,
              courseName: resolvedCourseName,
              labelPrefix: tracePrefix,
              rawReading,
              readingAiGrading,
              durationTime,
              progressCreatedAtMs,
              readingTemplate: opts.payloadTemplates.reading,
              aiConfig: opts.aiConfig,
              aiReady,
              isAborted: checkAborted,
              onEvent: sendEvent,
            }).then((r) => {
              executed += r.executed;
              succeeded += r.succeeded;
              failed += r.failed;
              readingDone = r.done;
            })
            : Promise.resolve();

        // Run ENTIRE Video pipeline (AI Qs + instant Auto-Fix + exact 3x wait) IN PARALLEL with Reading & Quiz!
        const videoFullPromise =
          opts.steps.submitVideo && hasVideo && !videoDone && !checkAborted() && !shouldStop
            ? completeLessonVideo({
              client,
              lessonId: lesson.id,
              lessonName: lesson.name,
              sessionId: nextSession.id,
              courseId: opts.courseId,
              courseName: resolvedCourseName,
              labelPrefix: tracePrefix,
              durationTime,
              hasKnownDuration,
              minWatchPercent: videoMinWatchPercent,
              progressCreatedAtMs,
              videoQuestions,
              existingVideoProgress,
              preSolvedVideoAnswers: null,
              videoTemplate: opts.payloadTemplates.video,
              aiConfig: opts.aiConfig,
              aiReady,
              waitForVideoDone: opts.waitForVideoDone,
              retryIntervalSec,
              maxVideoWaitSec,
              stopOnError: opts.stopOnError,
              isAborted: checkAborted,
              onEvent: sendEvent,
            }).then((vRes) => {
              executed += vRes.executed;
              succeeded += vRes.succeeded;
              failed += vRes.failed;
              skipped += vRes.skipped;
              videoDone = vRes.done;
              if (vRes.shouldStop) shouldStop = true;
            })
            : Promise.resolve();

        // Pre-fetch & AI-solve Quiz in parallel with Reading & Video AI (does NOT submit yet until Reading passes!)
        let preSolvedQuiz: Awaited<ReturnType<typeof solveQuizWithAi>> | null = null;
        const quizPreSolvePromise =
          opts.steps.submitQuiz &&
            hasQuiz &&
            !quizDone &&
            !quizLockState.locked &&
            aiReady &&
            opts.aiConfig &&
            quizId &&
            !checkAborted() &&
            !shouldStop
            ? (async () => {
              executed += 1;
              const [qFetch, readingContext] = await Promise.all([
                traceCall(
                  {
                    label: `S${nextSession.position} · Get Quiz · ${lesson.name}`,
                    method: "GET",
                    endpoint: API_ENDPOINTS.STUDENT.QUIZ_BY_ID(quizId),
                  },
                  () => client.getQuizById(quizId)
                ),
                readingContextPromise,
              ]);
              if (qFetch.ok) succeeded += 1;
              else {
                failed += 1;
                quizFailedCount += 1;
                sendEvent({
                  type: "step",
                  action: "quiz-fetch",
                  sessionId: nextSession.id,
                  lessonId: lesson.id,
                  lessonName: lesson.name,
                  trace: qFetch.trace,
                });
                return;
              }
              sendEvent({
                type: "step",
                action: "quiz-fetch",
                sessionId: nextSession.id,
                lessonId: lesson.id,
                lessonName: lesson.name,
                trace: qFetch.trace,
              });

              const quizObj = isRecord(qFetch.data) ? qFetch.data : {};
              const maxAttempts =
                typeof quizObj.maxAttempts === "number" ? quizObj.maxAttempts : 99;
              if (quizAttemptsUsed >= maxAttempts) {
                quizFailedCount += 1;
                sendEvent({
                  type: "status",
                  sessionId: nextSession.id,
                  lessonId: lesson.id,
                  message: `S${nextSession.position} · Quiz đã hết lượt (${quizAttemptsUsed}/${maxAttempts}).`,
                });
                return;
              }

              executed += 1;
              const aiStart = Date.now();
              const quizCacheKey = buildQuizAiCacheKey(opts.courseId, quizId, qFetch.data);
              const cachedSolved = getCachedQuizAi(quizCacheKey);
              let solved: Awaited<ReturnType<typeof solveQuizWithAi>> | null = cachedSolved;
              let aiErr: string | undefined;
              let usedAiCache = Boolean(cachedSolved);

              // #13 Check Verified Anonymous Question-Hash Bank before calling AI (0ms instant hit!)
              const rawQuizQuestions =
                isRecord(qFetch.data) && Array.isArray(qFetch.data.questions)
                  ? (qFetch.data.questions as QuizQuestionInput[])
                  : [];
              if (!solved && rawQuizQuestions.length > 0) {
                const bankAnswers: QuizAnswerPayload[] = [];
                for (const rq of rawQuizQuestions) {
                  const hit = globalVerifiedQuestionBank.lookup(rq);
                  globalSyncMetrics.recordCacheLookup(Boolean(hit));
                  if (hit) bankAnswers.push(hit);
                }
                if (bankAnswers.length === rawQuizQuestions.length) {
                  solved = {
                    usedModel: "Verified-Bank-Cache (0ms)",
                    attemptedModels: [],
                    solvedCount: bankAnswers.length,
                    totalQuestions: rawQuizQuestions.length,
                    missingQuestionIds: [],
                    answers: bankAnswers,
                  } as unknown as Awaited<ReturnType<typeof solveQuizWithAi>>;
                  usedAiCache = true;
                }
              }

              if (!solved) {
                // Inject Negative/Fail Cache hints so AI avoids repeating previously-rejected wrong answers
                const negHints = rawQuizQuestions
                  .map((rq) => negativeAnswerCache.buildExclusionPromptHint(String(rq._id ?? rq.id ?? "")))
                  .filter(Boolean)
                  .join("\n");
                const enrichedReadingContext = [readingContext || "", negHints]
                  .filter(Boolean)
                  .join("\n\n");
                try {
                  solved = await solveQuizWithAi(opts.aiConfig!, qFetch.data as QuizInput, {
                    courseName: resolvedCourseName,
                    lessonName: lesson.name,
                    highAccuracy: true,
                    readingContext: enrichedReadingContext || undefined,
                  });
                } catch (err) {
                  aiErr = err instanceof Error ? err.message : String(err);
                }
              }

              const aiOk = Boolean(solved && solved.missingQuestionIds.length === 0);
              if (aiOk) {
                succeeded += 1;
                preSolvedQuiz = solved;
                if (!usedAiCache && solved) {
                  setCachedQuizAi(quizCacheKey, solved);
                }
              } else {
                failed += 1;
                quizFailedCount += 1;
              }

              sendEvent({
                type: "step",
                action: "quiz-ai",
                sessionId: nextSession.id,
                lessonId: lesson.id,
                lessonName: lesson.name,
                trace: {
                  id: crypto.randomUUID(),
                  timestamp: new Date().toISOString(),
                  label: `S${nextSession.position} · AI Quiz (${solved?.usedModel ?? opts.aiConfig!.model}) · ${solved?.solvedCount ?? 0}/${solved?.totalQuestions ?? "?"}`,
                  method: "POST",
                  endpoint: `/api/ai/solve-quiz [${solved?.usedModel ?? opts.aiConfig!.provider}]`,
                  status: aiOk ? 200 : 502,
                  ok: aiOk,
                  durationMs: Date.now() - aiStart,
                  response: solved
                    ? {
                      usedModel: solved.usedModel,
                      attemptedModels: solved.attemptedModels,
                      solvedCount: solved.solvedCount,
                      totalQuestions: solved.totalQuestions,
                      questionTypeSummary: solved.questionTypeSummary,
                      missingQuestionIds: solved.missingQuestionIds,
                      missingDetails: solved.missingDetails,
                      usedReadingContext: Boolean(readingContext),
                    }
                    : undefined,
                  error:
                    aiErr ||
                    (solved && solved.missingQuestionIds.length > 0
                      ? `AI thiếu ${solved.missingQuestionIds.length}/${solved.totalQuestions} câu${solved.missingDetails?.length
                        ? ` [${solved.missingDetails.map((d) => `${d.shortKey}:${d.type}/${d.kind}`).join(", ")}]`
                        : ""
                      } — hủy nộp để bảo vệ maxAttempts.`
                      : undefined),
                },
              });
            })()
            : Promise.resolve();

        // Reading + Quiz chain runs concurrently with Video pipeline & Lesson Flashcard!
        const readingAndQuizChain = (async () => {
          await Promise.all([readingPromise, quizPreSolvePromise]);

          // Submit Pre-Solved Quiz ONLY AFTER Reading has passed (fixes "Bài đọc chưa đạt, chưa thể làm trắc nghiệm"!)
          if (
            opts.steps.submitQuiz &&
            hasQuiz &&
            !quizDone &&
            preSolvedQuiz &&
            !checkAborted() &&
            !shouldStop
          ) {
            if (hasReading && !readingDone) {
              quizFailedCount += 1;
              sendEvent({
                type: "status",
                sessionId: nextSession.id,
                lessonId: lesson.id,
                message: `S${nextSession.position} · Bài đọc chưa đạt (done=false) nên tạm hoãn nộp Quiz để tránh lỗi server.`,
              });
            } else {
              executed += 1;
              const body = { answers: (preSolvedQuiz as Awaited<ReturnType<typeof solveQuizWithAi>>).answers };
              const qSubmit = await traceCall(
                {
                  label: `S${nextSession.position} · Submit AI Quiz · ${lesson.name}`,
                  method: "POST",
                  endpoint: API_ENDPOINTS.STUDENT.PROGRESS_SUBMIT_QUIZ(lesson.id),
                  requestBody: body,
                },
                () => client.submitQuizProgress(lesson.id, body)
              );

              let quizPassed = false;
              let quizScore: number | undefined;
              if (qSubmit.ok) {
                succeeded += 1;
                const rObj =
                  isRecord(qSubmit.data) && isRecord(qSubmit.data.result)
                    ? qSubmit.data.result
                    : null;
                quizPassed = rObj?.passed === true;
                quizScore = typeof rObj?.score === "number" ? rObj.score : undefined;
                quizDone = quizPassed;
                const solvedQuizSnapshot = preSolvedQuiz as Awaited<ReturnType<typeof solveQuizWithAi>> | null;
                if (quizPassed && solvedQuizSnapshot?.answers?.length && quizId) {
                  // #13 Store verified passed quiz answers into anonymous Question-Hash Bank
                  const cachedQData = await metadataCoalescer
                    .getOrFetch(`quiz:${quizId}`, () => client.getQuizById(quizId), 30_000)
                    .catch(() => null);
                  const rawQs =
                    isRecord(cachedQData) && Array.isArray(cachedQData.questions)
                      ? (cachedQData.questions as QuizQuestionInput[])
                      : [];
                  const qMap = new Map<string, QuizQuestionInput>();
                  for (const q of rawQs) {
                    const id = q._id || q.id;
                    if (id) qMap.set(id, q);
                  }
                  for (const ans of solvedQuizSnapshot.answers) {
                    const qDef = qMap.get(ans.questionId);
                    if (qDef) globalVerifiedQuestionBank.recordVerified(qDef, ans);
                  }
                }
                if (!quizPassed) {
                  quizFailedCount += 1;
                  if (quizId) {
                    for (const k of quizAiSessionCache.keys()) {
                      if (k.startsWith(`${opts.courseId}:${quizId}:`)) {
                        quizAiSessionCache.delete(k);
                      }
                    }
                  }
                }
                sendEvent({
                  type: "step",
                  action: "quiz",
                  sessionId: nextSession.id,
                  lessonId: lesson.id,
                  lessonName: lesson.name,
                  quizPassed,
                  quizScore,
                  warning:
                    !quizPassed
                      ? `Quiz đạt ${quizScore ?? 0}% (chưa qua ngưỡng)`
                      : undefined,
                  trace: qSubmit.trace,
                });
              } else {
                const kind = classifyTranslateError(
                  qSubmit.status,
                  qSubmit.error,
                  qSubmit.trace.messageCode
                );
                if (kind === "skip_cleanly") {
                  skipped += 1;
                  sendEvent({
                    type: "skip",
                    sessionId: nextSession.id,
                    lessonId: lesson.id,
                    lessonName: lesson.name,
                    reason: `Bỏ qua Quiz (${qSubmit.error})`,
                  });
                } else {
                  failed += 1;
                  quizFailedCount += 1;
                  if (opts.stopOnError) shouldStop = true;
                  sendEvent({
                    type: "step",
                    action: "quiz",
                    sessionId: nextSession.id,
                    lessonId: lesson.id,
                    lessonName: lesson.name,
                    trace: qSubmit.trace,
                  });
                }
              }
            }
          }
        })();

        // Wait for ALL lesson components concurrently (total time = exact max(videoServerThreshold, reading+quiz)!)
        await Promise.all([readingAndQuizChain, videoFullPromise, lessonFlashcardPromise]);

        // Update Checkpoint + Real-Time Metrics
        const thisLessonFullyDone =
          (!hasVideo || videoDone) && (!hasReading || readingDone) && (!hasQuiz || quizDone);
        globalCheckpointStore.updateLesson(accountHash, opts.courseId, lesson.id, {
          videoDone,
          readingDone,
          quizDone,
        });
        if (thisLessonFullyDone) {
          globalSyncMetrics.recordLessonCompleted();
        }

        // #3 SPECULATIVE NEXT-LESSON PROBE (for SEQUENTIAL courses):
        // The instant lesson[i] finishes all required parts, immediately fire POST /open for lesson[i+1]
        // without waiting for a full course-progress refresh!
        const nextLesson = lessons[lIdx + 1];
        if (
          opts.steps.openLesson &&
          thisLessonFullyDone &&
          nextLesson?.id &&
          !nextLesson.completed &&
          !preOpenedLessonIds.has(nextLesson.id) &&
          !checkAborted() &&
          !shouldStop
        ) {
          void (async () => {
            try {
              const specOpen = await client.openLesson(nextLesson.id);
              governor.recordSuccess();
              preOpenedLessonIds.add(nextLesson.id);
              const ts =
                isRecord(specOpen) && typeof specOpen.createdAt === "string"
                  ? Date.parse(specOpen.createdAt)
                  : NaN;
              openedAtByLessonId.set(
                nextLesson.id,
                Number.isFinite(ts) ? ts : client.getServerNowMs()
              );
            } catch {
              // If still locked or transient, sequential loop will probe cleanly
            }
          })();
        }
      };

      // SPEED BOOST 4: Run ALL already-unlocked incomplete lessons IN PARALLEL prioritized by:
      // #5 Fast-Track (createdAt already elapsed) -> #4 Critical-Path (unlocks chain) -> #14 Reading-Only -> LPT Video!
      const processedLessonIds = new Set<string>();
      const rawParallelCandidates = lessons
        .map((lesson, lIdx) => ({ lesson, lIdx }))
        .filter(
          ({ lesson }) =>
            lesson?.id &&
            !lesson.completed &&
            (preOpenedLessonIds.has(lesson.id) ||
              (!opts.steps.openLesson &&
                !lesson.locked &&
                (lesson.status ?? "").toUpperCase() !== "LOCKED"))
        );
      const initialParallelBatch = prioritizeLessonsForExecution(
        lessons,
        rawParallelCandidates,
        openedAtByLessonId,
        client.getServerNowMs()
      );

      if (initialParallelBatch.length > 1 && !checkAborted() && !shouldStop) {
        const fastTrackCount = initialParallelBatch.filter((i) => i.lane === "fast-track").length;
        sendEvent({
          type: "status",
          sessionId: nextSession.id,
          message: `S${nextSession.position} · Chạy song song ${initialParallelBatch.length} bài${fastTrackCount > 0 ? ` (${fastTrackCount} bài Fast-Track <1s)` : ""
            } [AIMD: ${governor.getConcurrency()} luồng · ${governor.getStaggerMs()}ms]...`,
        });
      }

      if (initialParallelBatch.length > 0 && !checkAborted() && !shouldStop) {
        const laneCodeMap: Record<string, "FAST" | "CRIT" | "READ" | "LPT"> = {
          "fast-track": "FAST",
          "critical-path": "CRIT",
          "reading-only": "READ",
          "lpt-video": "LPT",
        };
        for (const item of initialParallelBatch) {
          processedLessonIds.add(item.lesson.id);
        }
        await runWithConcurrency(
          initialParallelBatch,
          getEffectiveConcurrency(),
          governor.getJitteredStaggerMs(),
          async ({ lesson, lIdx, lane }) => {
            const laneTag = laneCodeMap[lane] ?? "LPT";
            try {
              await processSingleLesson(lesson, lIdx, laneTag);
            } catch (err) {
              // DLQ: Never let 1 transient lesson crash block the worker pool — retry cleanly at end of session!
              lessonDlq.enqueue(
                lesson.id,
                { session: nextSession, lesson, lIdx },
                err instanceof Error ? err.message : String(err)
              );
            }
          }
        );
      }

      for (let lIdx = 0; lIdx < lessons.length && !checkAborted() && !shouldStop; lIdx += 1) {
        const lesson = lessons[lIdx];
        if (!lesson?.id || processedLessonIds.has(lesson.id)) continue;
        processedLessonIds.add(lesson.id);
        try {
          await processSingleLesson(lesson, lIdx, "SEQ");
        } catch (err) {
          lessonDlq.enqueue(
            lesson.id,
            { session: nextSession, lesson, lIdx },
            err instanceof Error ? err.message : String(err)
          );
        }
      }

      // Drain Dead-Letter Queue (DLQ) for any transient lesson failures in this session
      if (lessonDlq.size() > 0 && !checkAborted() && !shouldStop) {
        const dlqItems = lessonDlq.drain();
        sendEvent({
          type: "status",
          sessionId: nextSession.id,
          message: `[${runId}·DLQ] S${nextSession.position} · Thử lại ${dlqItems.length} bài gặp lỗi tạm thời...`,
        });
        for (const entry of dlqItems) {
          if (checkAborted() || shouldStop) break;
          await abortableSleep(computeBackoffWithJitterMs(entry.attempts, 700, 4_000), checkAborted);
          try {
            await processSingleLesson(entry.item.lesson, entry.item.lIdx, "DLQ");
          } catch {
            failed += 1;
          }
        }
      }

      // #15 Flashcard & Practice Background Lane:
      // Offload session Flashcard & Practice to non-blocking background lane so this worker slot
      // immediately picks up the next session without waiting! (Awaited cleanly before final `done`.)
      if (sessionFlashcardPromise) {
        backgroundLanePromises.push(sessionFlashcardPromise);
      }

      if (opts.steps.submitPractice && practices.length > 0 && !checkAborted() && !shouldStop) {
        const practiceLane = (async () => {
          for (const practice of practices) {
            if (!practice?.id || practice.completed || checkAborted() || shouldStop) continue;
            executed += 1;
            const pBody = interpolatePayload(
              opts.payloadTemplates.practice ?? { answers: [], isCompleted: true },
              {
                sessionId: nextSession.id,
                practiceId: practice.id,
                courseId: opts.courseId,
              }
            );
            const pRes = await traceCall(
              {
                label: `S${nextSession.position} · Practice · ${practice.name}`,
                method: "POST",
                endpoint: API_ENDPOINTS.STUDENT.PROGRESS_SUBMIT_PRACTICE(
                  nextSession.id,
                  practice.id
                ),
                requestBody: pBody,
              },
              () => client.submitPracticeProgress(nextSession.id, practice.id, pBody)
            );
            if (pRes.ok) succeeded += 1;
            else failed += 1;
            sendEvent({
              type: "step",
              action: "practice",
              sessionId: nextSession.id,
              practiceId: practice.id,
              trace: pRes.trace,
            });
          }
        })();
        backgroundLanePromises.push(practiceLane);
      }
    };

    // Enqueue initial unlocked sessions (LPT sorted) + launch background Warm-Up
    const initialEnqueued = enqueueReadyFromState(latestState.sessions);
    triggerWarmupForSessions(latestState.sessions);

    if (initialEnqueued > 1) {
      const labels = readyQueue
        .slice(0, MAX_PARALLEL_SESSIONS)
        .map((q) => `S${q.session.position}`)
        .join(", ");
      sendEvent({
        type: "status",
        message: `⚡ Sliding-Window Pool (${Math.min(initialEnqueued, MAX_PARALLEL_SESSIONS)} luồng song song: ${labels}) — buổi nào xong sẽ nạp ngay buổi tiếp theo, không chờ đợi!`,
      });
    }

    let activeWorkers = 0;
    const workerCount = Math.min(MAX_PARALLEL_SESSIONS, Math.max(1, maxSessions));
    await Promise.all(
      Array.from({ length: workerCount }, async (_, workerIdx) => {
        if (workerIdx > 0) {
          await abortableSleep(workerIdx * 200, checkAborted);
        }
        while (!checkAborted() && !shouldStop) {
          const item = readyQueue.shift();
          if (!item) {
            if (activeWorkers === 0) break;
            if (sessionsProcessed >= maxSessions) break;
            await waitForWorkOrDone();
            continue;
          }

          startedSessionIds.add(item.session.id);
          activeWorkers += 1;
          try {
            await processSingleSession(item.session, item.index);
            const verifyAfter = await refreshCourseStateSerialized();
            const updatedThis = verifyAfter?.sessions.find((s) => s.id === item.session.id);
            const isNowCompleted = Boolean(updatedThis?.completed);
            if (isNowCompleted) {
              sessionsCompletedNow += 1;
            }
            sendEvent({
              type: "session-done",
              sessionId: item.session.id,
              sessionName: item.session.name,
              position: item.session.position,
              completed: isNowCompleted,
            });
          } finally {
            activeWorkers -= 1;
            notifyWorkers();
          }
        }
      })
    );

    const finalSessions = latestState?.sessions ?? [];
    const remainingLocked = finalSessions.filter((s) => s.locked).length;
    const remainingIncomplete = finalSessions.filter((s) => !s.completed).length;
    sendEvent({
      type: "status",
      message:
        remainingIncomplete === 0
          ? "Toàn bộ các buổi trong khóa học đã hoàn thành!"
          : remainingLocked > 0
            ? `Hoàn tất vòng đồng bộ: còn ${remainingIncomplete} buổi chưa xong (${remainingLocked} buổi đang khóa).`
            : "Không còn buổi mở nào cần xử lý thêm.",
    });
  }

  if (priorFlashcardsPromise) {
    await priorFlashcardsPromise;
  }
  if (backgroundLanePromises.length > 0) {
    await Promise.allSettled(backgroundLanePromises);
  }

  sendEvent({
    type: "done",
    courseId: opts.courseId,
    sessionsProcessed,
    sessionsCompletedNow,
    executed,
    succeeded,
    failed,
    skipped,
    quizFailed: quizFailedCount > 0,
    aborted: checkAborted(),
    stoppedOnError: shouldStop,
    durationMs: Date.now() - startedAt,
  });

  if (!externalStream) {
    res.end();
  }
}
