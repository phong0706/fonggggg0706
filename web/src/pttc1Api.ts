import { resolveApiUrl } from "./api";
import type { AiConfig, ApiTraceEntry } from "./types";

export interface Pttc1Config {
  moodleSession: string;
  moodleId: string;
  baseUrl: string;
  delayMs: number;
}

export interface Pttc1UserProfile {
  maskedName: string;
  maskedUsername: string | null;
  authenticated: true;
}

export interface Pttc1EnrolledCourse {
  id: number;
  fullname: string;
  shortname: string;
  summary: string;
  viewUrl: string;
  courseImageUrl: string;
  progressPercent: number | null;
  hasProgress: boolean;
  isFavourite: boolean;
  category: string;
  instructor: { name: string; url: string; picture: string } | null;
  activityProgressText: string | null;
  completedActivities: number | null;
  totalActivities: number | null;
}

export interface Pttc1CourseModule {
  id: number;
  name: string;
  visible: boolean;
  sectionId: number;
  sectionNumber: number;
  userVisible: boolean;
  hasRestrictions: boolean;
  modNameLocalized: string;
  module: string;
  url: string | null;
  isTrackedUser: boolean;
  completionState: number;
  isOverallComplete: boolean;
}

export interface Pttc1CourseSection {
  id: number;
  section: number;
  number: number;
  title: string;
  visible: boolean;
  sectionUrl: string;
  hasRestrictions: boolean;
  modules: Pttc1CourseModule[];
}

export interface Pttc1CompletionSummary {
  courseId: number;
  totalSections: number;
  totalModules: number;
  trackedModules: number;
  completedModules: number;
  incompleteModules: number;
  completionPercent: number;
  moduleCountsByType: Record<string, number>;
}

export interface Pttc1CourseState {
  course: {
    id: number;
    numsections: number;
    baseurl: string;
  };
  sections: Pttc1CourseSection[];
  modules: Pttc1CourseModule[];
  completionSummary: Pttc1CompletionSummary;
}

export interface Pttc1UnlockStreamEvent {
  type: "status" | "state" | "plan" | "module-start" | "module-done" | "error" | "done";
  level?: "info" | "success" | "warning" | "error";
  message?: string;
  error?: string;
  state?: Pttc1CourseState;
  mode?: "module" | "section" | "sections" | "course";
  index?: number;
  total?: number;
  cmId?: number;
  module?: string;
  name?: string;
  sectionNumber?: number;
  ok?: boolean;
  skipped?: boolean;
  succeeded?: number;
  failed?: number;
  newlyCompleted?: number;
  aborted?: boolean;
  durationMs?: number;
  trace?: ApiTraceEntry;
}

function buildPttc1Headers(config: Pttc1Config): Record<string, string> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  if (config.moodleSession.trim()) {
    headers["X-PTTC1-Moodle-Session"] = config.moodleSession.trim();
  }
  if (config.moodleId.trim()) {
    headers["X-PTTC1-Moodle-Id"] = config.moodleId.trim();
  }
  if (config.baseUrl.trim()) {
    headers["X-PTTC1-Base-Url"] = config.baseUrl.trim();
  }
  headers["X-PTTC1-Delay-Ms"] = String(config.delayMs ?? 0);
  return headers;
}

async function fetchJson<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(resolveApiUrl(path), init);
  const text = await res.text();
  try {
    return (text ? JSON.parse(text) : {}) as T;
  } catch {
    return { ok: false, error: text || `HTTP ${res.status}` } as unknown as T;
  }
}

export async function loadPttc1EnvApi() {
  return fetchJson<{
    ok: boolean;
    envPath?: string;
    exists?: boolean;
    hasSession?: boolean;
    moodleSession?: string;
    moodleId?: string;
    error?: string;
  }>("/api/pttc1/env");
}

export async function savePttc1EnvApi(moodleSession: string, moodleId?: string) {
  return fetchJson<{
    ok: boolean;
    envPath?: string;
    moodleSession?: string;
    moodleId?: string;
    error?: string;
  }>("/api/pttc1/env", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ moodleSession, moodleId }),
  });
}

export async function loginPttc1Api(
  username: string,
  password: string,
  baseUrl?: string
) {
  return fetchJson<{
    ok: boolean;
    moodleSession?: string;
    profile?: Pttc1UserProfile;
    trace?: ApiTraceEntry;
    error?: string;
  }>("/api/pttc1/login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username, password, baseUrl }),
  });
}

export async function verifyPttc1TokenApi(config: Pttc1Config) {
  return fetchJson<{
    ok: boolean;
    profile?: Pttc1UserProfile;
    trace?: ApiTraceEntry;
    error?: string;
  }>("/api/pttc1/verify", {
    method: "POST",
    headers: buildPttc1Headers(config),
    body: JSON.stringify({
      moodleSession: config.moodleSession,
      moodleId: config.moodleId,
      baseUrl: config.baseUrl,
    }),
  });
}

export async function fetchPttc1CoursesApi(
  config: Pttc1Config,
  classification: "all" | "inprogress" | "past" | "future" = "inprogress"
) {
  return fetchJson<{
    ok: boolean;
    courses?: Pttc1EnrolledCourse[];
    trace?: ApiTraceEntry;
    error?: string;
  }>(`/api/pttc1/courses?classification=${encodeURIComponent(classification)}`, {
    method: "GET",
    headers: buildPttc1Headers(config),
  });
}

export async function fetchPttc1CourseStateApi(config: Pttc1Config, courseId: number) {
  return fetchJson<{
    ok: boolean;
    state?: Pttc1CourseState;
    trace?: ApiTraceEntry;
    error?: string;
  }>(`/api/pttc1/courses/${courseId}/state`, {
    method: "GET",
    headers: buildPttc1Headers(config),
  });
}

export async function togglePttc1ManualCompletionApi(
  config: Pttc1Config,
  courseId: number,
  cmId: number,
  completed: boolean
) {
  return fetchJson<{
    ok: boolean;
    trace?: ApiTraceEntry;
    error?: string;
  }>(`/api/pttc1/courses/${courseId}/manual-toggle`, {
    method: "POST",
    headers: buildPttc1Headers(config),
    body: JSON.stringify({ cmId, completed }),
  });
}

export async function streamPttc1Unlock(
  config: Pttc1Config,
  payload: {
    courseId: number;
    courseName?: string;
    mode: "module" | "section" | "sections" | "course";
    cmId?: number;
    sectionId?: number;
    sectionIds?: number[];
    force?: boolean;
    turboParallel?: boolean;
    autoForum?: boolean;
    autoQuiz?: boolean;
    useVideoTimePro?: boolean;
    tryManualFallback?: boolean;
    aiConfig?: AiConfig | null;
  },
  onEvent: (event: Pttc1UnlockStreamEvent) => void,
  signal?: AbortSignal
): Promise<void> {
  const res = await fetch(resolveApiUrl("/api/pttc1/unlock/stream"), {
    method: "POST",
    headers: buildPttc1Headers(config),
    body: JSON.stringify({
      ...payload,
      moodleSession: config.moodleSession,
      moodleId: config.moodleId,
      baseUrl: config.baseUrl,
      delayMs: config.delayMs,
    }),
    signal,
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new Error(errText || `HTTP ${res.status}`);
  }

  const reader = res.body?.getReader();
  if (!reader) {
    throw new Error("Trình duyệt không hỗ trợ streaming response.");
  }

  const decoder = new TextDecoder();
  let buffer = "";

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let nlIdx = buffer.indexOf("\n");
    while (nlIdx !== -1) {
      const line = buffer.slice(0, nlIdx).trim();
      buffer = buffer.slice(nlIdx + 1);
      if (line) {
        try {
          const parsed = JSON.parse(line) as Pttc1UnlockStreamEvent;
          onEvent(parsed);
        } catch {
          // ignore malformed line
        }
      }
      nlIdx = buffer.indexOf("\n");
    }
  }

  const tail = buffer.trim();
  if (tail) {
    try {
      onEvent(JSON.parse(tail) as Pttc1UnlockStreamEvent);
    } catch {
      // ignore
    }
  }
}
