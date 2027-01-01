import { useCallback, useEffect, useRef, useState } from "react";
import {
  BookOpen,
  Bot,
  Clock,
  FileCode2,
  Github,
  Home,
  Loader2,
  MessageCircleHeart,
  Radio,
  Search,
  Settings,
  ShieldCheck,
  Sparkles,
  UserCheck,
  Users,
  X,
  Zap,
} from "lucide-react";
import {
  fetchCourseDetail,
  fetchCourseResources,
  fetchCourses,
  fetchSessionDetail,
  getHealth,
  getPresenceStreamUrl,
  listGithubReposApi,
  loadEnvTokens,
  refreshAuthToken,
  fetchDefaultAiStatusApi,
  runFlashcardAction,
  runSilentAiQuizAction,
  saveEnvTokens,
  sendPresenceHeartbeat,
  sendPresenceLeave,
  setActiveAiProviderListener,
  setDefaultAiLimitListener,
  setTokenRefreshListener,
  streamCourseAutoSync,
  streamCourseFlashcardsSync,
  streamMultiCourseSync,
  streamUnlockSession,
  verifyGithubTokenApi,
  verifyToken,
} from "./api";
import { CourseSidebar } from "./components/CourseSidebar";
import { GlobalSearchModal } from "./components/GlobalSearchModal";
import { HomeworkWorkspace } from "./components/HomeworkWorkspace";
import { IntroLandingPage } from "./components/IntroLandingPage";
import { LogDrawer } from "./components/LogDrawer";
import { QuizModal } from "./components/QuizModal";
import { SessionWorkspace } from "./components/SessionWorkspace";
import { SettingsPanel } from "./components/SettingsPanel";
import { TokenGuidePage } from "./components/TokenGuidePage";
import { ClassQuizWorkspace } from "./components/ClassQuizWorkspace";
import { Mascot3D } from "./components/Mascot3D";
import { CyberHudBackdrop } from "./components/CyberHudBackdrop";
import { DEFAULT_PAYLOAD_TEMPLATES, DEFAULT_UNLOCK_STEPS, tryParseJsonObject } from "./presets";
import {
  estimateCourseRemainingSec,
  estimateMultiCourseRemainingSec,
  estimateSessionRemainingSec,
  formatEtaMinutes,
  parseLiveWaitRemSec,
} from "./unlockEta";
import type {
  AiConfig,
  ApiEnvStatus,
  ApiTraceEntry,
  ConnectionConfig,
  CourseMeta,
  CourseResourceItem,
  CourseSyncConfig,
  CourseSyncRunState,
  GithubConfig,
  GithubRepoSummary,
  GithubUserInfo,
  LiveUserStats,
  MultiCourseProgressItem,
  NormalizedCourse,
  NormalizedLesson,
  NormalizedPractice,
  NormalizedSession,
  StudentProfile,
  UnlockRunState,
} from "./types";

const STORAGE_KEYS = {
  config: "rikkei_unlocker_config_v1",
  ai: "rikkei_unlocker_ai_v1",
  courseSync: "rikkei_unlocker_course_sync_v3",
  github: "rikkei_unlocker_github_v1",
};

const DEFAULT_CONFIG: ConnectionConfig = {
  accessToken: "",
  refreshToken: "",
  baseUrl: "https://lms-student.rikkei.edu.vn",
  delayMs: 15,
};

const DEFAULT_AI_CONFIG: AiConfig = {
  provider: "gemini",
  apiKey: "",
  baseUrl: "https://generativelanguage.googleapis.com/v1beta",
  model: "auto-fastest",
  autoSubmitInModal: false,
  fastMode: true,
  autoFallback: true,
  preferDefaultAi: true,
};

const DEFAULT_GITHUB_CONFIG: GithubConfig = {
  token: "",
  defaultRepo: "",
  defaultBranch: "main",
  defaultFolder: "",
};

const DEFAULT_COURSE_SYNC_CONFIG: CourseSyncConfig = {
  maxSessions: 0,
  waitForVideoDone: true,
  videoRetryIntervalSec: 5,
  maxVideoWaitSec: 360,
  autoWatchEnabled: false,
  autoWatchIntervalSec: 60,
  autoRunOnNewSession: true,
};

const INITIAL_COURSE_SYNC_RUN: CourseSyncRunState = {
  running: false,
  courseId: null,
  currentSessionLabel: "",
  currentStepLabel: "",
  sessionsProcessed: 0,
  sessionsCompletedNow: 0,
  completedTotal: 0,
  totalSessions: 0,
  executed: 0,
  succeeded: 0,
  failed: 0,
  skipped: 0,
  waitingMessage: null,
  done: false,
  aborted: false,
};

const INITIAL_RUN_STATE: UnlockRunState = {
  running: false,
  sessionId: null,
  sessionName: "",
  totalLessons: 0,
  currentIndex: 0,
  currentLabel: "",
  executed: 0,
  succeeded: 0,
  failed: 0,
  skipped: 0,
  done: false,
  aborted: false,
};

function readStorage<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return fallback;
    return { ...fallback, ...JSON.parse(raw) };
  } catch {
    return fallback;
  }
}

function getDefaultParsedTemplates() {
  const v = tryParseJsonObject(DEFAULT_PAYLOAD_TEMPLATES.video);
  const r = tryParseJsonObject(DEFAULT_PAYLOAD_TEMPLATES.reading);
  const q = tryParseJsonObject(DEFAULT_PAYLOAD_TEMPLATES.quiz);
  const p = tryParseJsonObject(DEFAULT_PAYLOAD_TEMPLATES.practice);
  return {
    video: v.ok ? v.value : { watchPercent: 100, watchedSeconds: "{{duration}}", answers: [] },
    reading: r.ok ? r.value : { answers: [] },
    quiz: q.ok ? q.value : { answers: [] },
    practice: p.ok ? p.value : { answers: [], isCompleted: true },
  };
}

type AppTab = "intro" | "home" | "unlock" | "classquiz" | "homework" | "settings" | "guide";

const TAB_TO_PATH: Record<AppTab, string> = {
  intro: "/intro",
  home: "/",
  unlock: "/unlock",
  classquiz: "/class-quiz",
  homework: "/homework",
  guide: "/guide",
  settings: "/settings",
};

const PATH_TO_TAB: Record<string, AppTab> = {
  "/": "home",
  "/home": "home",
  "/intro": "intro",
  "/gioi-thieu": "intro",
  "/unlock": "unlock",
  "/class-quiz": "classquiz",
  "/classquiz": "classquiz",
  "/homework": "homework",
  "/guide": "guide",
  "/huong-dan": "guide",
  "/settings": "settings",
  "/cai-dat": "settings",
};

const NAV_STORAGE_KEYS = {
  activeTab: "rikkei_active_tab_v1",
  selectedCourseId: "rikkei_selected_course_id_v1",
  splashSeen: "rikkei_splash_seen_v1",
};

function getInitialTab(): AppTab {
  if (typeof window === "undefined") return "home";
  const rawPath = window.location.pathname.replace(/\/+$/, "").toLowerCase() || "/";
  if (rawPath !== "/" && PATH_TO_TAB[rawPath]) {
    return PATH_TO_TAB[rawPath];
  }
  // Opening root "/" should always show Trang Chủ instead of jumping back to /intro
  return "home";
}

function getInitialCourseId(): string | null {
  if (typeof window === "undefined") return null;
  try {
    const params = new URLSearchParams(window.location.search);
    const fromQuery = params.get("course")?.trim();
    if (fromQuery) return fromQuery;
    const saved = localStorage.getItem(NAV_STORAGE_KEYS.selectedCourseId)?.trim();
    return saved || null;
  } catch {
    return null;
  }
}

export default function App() {
  const [activeTab, setActiveTab] = useState<AppTab>(() => getInitialTab());
  const [config, setConfig] = useState<ConnectionConfig>(() =>
    readStorage(STORAGE_KEYS.config, DEFAULT_CONFIG)
  );
  const [aiConfig, setAiConfig] = useState<AiConfig>(() => {
    const saved = readStorage(STORAGE_KEYS.ai, DEFAULT_AI_CONFIG);
    if (
      saved.provider === "gemini" &&
      (saved.model === "gemini-2.5-pro" || saved.model === "gemini-2.0-flash")
    ) {
      return { ...saved, model: "auto-fastest", fastMode: true, autoFallback: true };
    }
    return saved;
  });
  const [githubConfig, setGithubConfig] = useState<GithubConfig>(() =>
    readStorage(STORAGE_KEYS.github, DEFAULT_GITHUB_CONFIG)
  );
  const [syncConfig, setSyncConfig] = useState<CourseSyncConfig>(() =>
    readStorage(STORAGE_KEYS.courseSync, DEFAULT_COURSE_SYNC_CONFIG)
  );

  const [defaultAiStatus, setDefaultAiStatus] = useState<{
    available: boolean;
    provider: string;
    model: string;
  }>({
    available: false,
    provider: "Cloudflare Workers AI",
    model: "@cf/qwen/qwen3-30b-a3b-fp8",
  });
  const [defaultAiLimitAlert, setDefaultAiLimitAlert] = useState<string | null>(null);
  const [lastAiProviderLabel, setLastAiProviderLabel] = useState<string | null>(null);

  const hasPersonalAiKey =
    aiConfig.provider === "ollama"
      ? Boolean(aiConfig.baseUrl.trim() && aiConfig.model.trim())
      : Boolean(aiConfig.apiKey.trim() && aiConfig.model.trim()) ||
      Boolean(aiConfig.fallbackProviders?.some((fb) => fb.apiKey?.trim()));

  const isAiReady = hasPersonalAiKey || defaultAiStatus.available;

  useEffect(() => {
    let alive = true;
    fetchDefaultAiStatusApi()
      .then((res) => {
        if (!alive || !res?.ok) return;
        setDefaultAiStatus({
          available: Boolean(res.available),
          provider: res.provider || "Cloudflare Workers AI",
          model: res.model || "@cf/qwen/qwen3-30b-a3b-fp8",
        });
      })
      .catch(() => {
        // ignore
      });
    return () => {
      alive = false;
    };
  }, []);

  useEffect(() => {
    setDefaultAiLimitListener((msg) => {
      setDefaultAiLimitAlert(msg);
    });
    setActiveAiProviderListener((label) => {
      setLastAiProviderLabel(label);
    });
    return () => {
      setDefaultAiLimitListener(null);
      setActiveAiProviderListener(null);
    };
  }, []);

  useEffect(() => {
    if (hasPersonalAiKey && defaultAiLimitAlert) {
      setDefaultAiLimitAlert(null);
    }
  }, [hasPersonalAiKey, defaultAiLimitAlert]);

  const [envStatus, setEnvStatus] = useState<ApiEnvStatus | null>(null);
  const [profile, setProfile] = useState<StudentProfile | null>(() => {
    try {
      const raw = localStorage.getItem("rikkei_unlocker_profile_cache_v1");
      return raw ? (JSON.parse(raw) as StudentProfile) : null;
    } catch {
      return null;
    }
  });
  const [githubUser, setGithubUser] = useState<GithubUserInfo | null>(null);
  const [githubRepos, setGithubRepos] = useState<GithubRepoSummary[]>([]);

  const [courses, setCourses] = useState<NormalizedCourse[]>(() => {
    try {
      const raw = localStorage.getItem("rikkei_unlocker_courses_cache_v1");
      const parsed = raw ? JSON.parse(raw) : [];
      return Array.isArray(parsed) ? (parsed as NormalizedCourse[]) : [];
    } catch {
      return [];
    }
  });

  useEffect(() => {
    try {
      if (profile) localStorage.setItem("rikkei_unlocker_profile_cache_v1", JSON.stringify(profile));
      else localStorage.removeItem("rikkei_unlocker_profile_cache_v1");
    } catch {
      // ignore
    }
  }, [profile]);

  useEffect(() => {
    try {
      if (courses.length > 0) {
        localStorage.setItem("rikkei_unlocker_courses_cache_v1", JSON.stringify(courses));
      }
    } catch {
      // ignore
    }
  }, [courses]);
  const [selectedCourseId, setSelectedCourseId] = useState<string | null>(() => getInitialCourseId());
  const [courseResources, setCourseResources] = useState<CourseResourceItem[]>([]);
  const [loadingResources, setLoadingResources] = useState(false);
  const [globalSearchOpen, setGlobalSearchOpen] = useState(false);
  const [focusSessionId, setFocusSessionId] = useState<string | null>(null);
  const [liveUserStats, setLiveUserStats] = useState<LiveUserStats>({
    totalUsers: 0,
    onlineUsers: 0,
    offlineUsers: 0,
    guestOnline: 0,
    updatedAt: Date.now(),
  });
  const [visitorId] = useState<string>(() => {
    try {
      const key = "rikkei_lms_visitor_id_v1";
      const existing = localStorage.getItem(key);
      if (existing) return existing;
      const generated =
        typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
          ? crypto.randomUUID()
          : `v-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
      localStorage.setItem(key, generated);
      return generated;
    } catch {
      return `v-${Date.now()}`;
    }
  });
  const [sidebarCollapsed, setSidebarCollapsed] = useState<boolean>(() => {
    try {
      return localStorage.getItem("lms_sidebar_collapsed") === "1";
    } catch {
      return false;
    }
  });
  useEffect(() => {
    try {
      localStorage.setItem("lms_sidebar_collapsed", sidebarCollapsed ? "1" : "0");
    } catch {
      // ignore
    }
  }, [sidebarCollapsed]);

  const [selectedMultiCourseIds, setSelectedMultiCourseIds] = useState<Set<string>>(new Set());
  const [homeworkSessionTarget, setHomeworkSessionTarget] = useState<string | null>(null);

  const [courseMeta, setCourseMeta] = useState<CourseMeta | null>(null);
  const [sessions, setSessions] = useState<NormalizedSession[]>([]);

  const [verifying, setVerifying] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [savingEnv, setSavingEnv] = useState(false);
  const [loadingCourses, setLoadingCourses] = useState(false);
  const [loadingCourseDetail, setLoadingCourseDetail] = useState(false);
  const [loadingSessionIds, setLoadingSessionIds] = useState<Record<string, boolean>>({});
  const [busyActionKey, setBusyActionKey] = useState<string | null>(null);

  const [courseSyncRun, setCourseSyncRun] = useState<CourseSyncRunState>(INITIAL_COURSE_SYNC_RUN);
  const [multiSyncRunning, setMultiSyncRunning] = useState(false);
  const [multiSyncItems, setMultiSyncItems] = useState<MultiCourseProgressItem[]>([]);
  const [syncingFlashcards, setSyncingFlashcards] = useState(false);
  const [unlockRun, setUnlockRun] = useState<UnlockRunState>(INITIAL_RUN_STATE);
  const [unlockStartedAtMs, setUnlockStartedAtMs] = useState<number | null>(null);
  const [etaNowMs, setEtaNowMs] = useState<number>(() => Date.now());

  const anyUnlockRunning = unlockRun.running || courseSyncRun.running || multiSyncRunning;
  useEffect(() => {
    if (!anyUnlockRunning) {
      setUnlockStartedAtMs(null);
      return;
    }
    setUnlockStartedAtMs((prev) => prev ?? Date.now());
    setEtaNowMs(Date.now());
    const t = setInterval(() => setEtaNowMs(Date.now()), 1000);
    return () => clearInterval(t);
  }, [anyUnlockRunning]);

  const courseSyncAbortRef = useRef<AbortController | null>(null);
  const multiSyncAbortRef = useRef<AbortController | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  const [logs, setLogs] = useState<ApiTraceEntry[]>([]);
  const [fx8dEnabled, setFx8dEnabled] = useState(true);
  const [showIntroSplash, setShowIntroSplash] = useState<boolean>(() => {
    try {
      return sessionStorage.getItem(NAV_STORAGE_KEYS.splashSeen) !== "1";
    } catch {
      return true;
    }
  });
  const [introExiting, setIntroExiting] = useState(false);
  const shellRef = useRef<HTMLDivElement | null>(null);
  const initialCourseRestoredRef = useRef(false);

  // Sync activeTab & selectedCourseId to URL + localStorage so F5 ALWAYS restores the exact feature & course!
  useEffect(() => {
    try {
      localStorage.setItem(NAV_STORAGE_KEYS.activeTab, activeTab);
      if (selectedCourseId) {
        localStorage.setItem(NAV_STORAGE_KEYS.selectedCourseId, selectedCourseId);
      } else {
        localStorage.removeItem(NAV_STORAGE_KEYS.selectedCourseId);
      }
    } catch {
      // ignore
    }

    if (typeof window === "undefined") return;
    const basePath = TAB_TO_PATH[activeTab] || "/";
    const keepCourseInUrl =
      selectedCourseId && (activeTab === "unlock" || activeTab === "classquiz" || activeTab === "homework");
    const params = new URLSearchParams(window.location.search);
    if (keepCourseInUrl) params.set("course", selectedCourseId);
    else params.delete("course");
    const qs = params.toString();
    const nextUrl = `${basePath}${qs ? `?${qs}` : ""}${window.location.hash.startsWith("#import-lms=") ? "" : window.location.hash}`;
    const currentUrl = `${window.location.pathname}${window.location.search}${window.location.hash}`;
    if (nextUrl !== currentUrl && !window.location.hash.startsWith("#import-lms=")) {
      window.history.replaceState(null, "", nextUrl);
    }
  }, [activeTab, selectedCourseId]);

  // Support browser Back / Forward buttons cleanly
  useEffect(() => {
    const onPopState = () => {
      const rawPath = window.location.pathname.replace(/\/+$/, "").toLowerCase() || "/";
      const matched = PATH_TO_TAB[rawPath];
      if (matched) setActiveTab(matched);
      const fromQuery = new URLSearchParams(window.location.search).get("course");
      if (fromQuery) setSelectedCourseId(fromQuery);
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);

  useEffect(() => {
    if (!showIntroSplash) return;
    const tExit = setTimeout(() => setIntroExiting(true), 1700);
    const tHide = setTimeout(() => {
      try {
        sessionStorage.setItem(NAV_STORAGE_KEYS.splashSeen, "1");
      } catch {
        // ignore
      }
      setShowIntroSplash(false);
    }, 2150);
    return () => {
      clearTimeout(tExit);
      clearTimeout(tHide);
    };
  }, [showIntroSplash]);

  const dismissIntro = () => {
    try {
      sessionStorage.setItem(NAV_STORAGE_KEYS.splashSeen, "1");
    } catch {
      // ignore
    }
    setIntroExiting(true);
    setTimeout(() => setShowIntroSplash(false), 260);
  };
  const [toast, setToast] = useState<{ kind: "info" | "success" | "error"; text: string } | null>(
    null
  );

  // Silky-smooth 8D cursor-reactive spatial spotlight (--mx, --my)
  useEffect(() => {
    if (!fx8dEnabled) return;
    let rafId = 0;
    const onMove = (e: MouseEvent) => {
      if (rafId) return;
      rafId = requestAnimationFrame(() => {
        rafId = 0;
        const el = shellRef.current;
        if (el) {
          el.style.setProperty("--mx", `${e.clientX}px`);
          el.style.setProperty("--my", `${e.clientY}px`);
        }
      });
    };
    window.addEventListener("mousemove", onMove, { passive: true });
    return () => {
      window.removeEventListener("mousemove", onMove);
      if (rafId) cancelAnimationFrame(rafId);
    };
  }, [fx8dEnabled]);
  const [quizModal, setQuizModal] = useState<{
    lesson: NormalizedLesson;
    sessionId: string;
  } | null>(null);

  const showToast = useCallback((kind: "info" | "success" | "error", text: string) => {
    setToast({ kind, text });
  }, []);

  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), 4800);
    return () => clearTimeout(t);
  }, [toast]);

  const appendTraces = useCallback((traces?: ApiTraceEntry[]) => {
    if (!traces || traces.length === 0) return;
    setLogs((prev) => [...traces.slice().reverse(), ...prev].slice(0, 200));
  }, []);

  // Persist user settings in localStorage
  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEYS.config, JSON.stringify(config));
    } catch {
      // ignore
    }
  }, [config]);

  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEYS.ai, JSON.stringify(aiConfig));
    } catch {
      // ignore
    }
  }, [aiConfig]);

  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEYS.github, JSON.stringify(githubConfig));
    } catch {
      // ignore
    }
  }, [githubConfig]);

  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEYS.courseSync, JSON.stringify(syncConfig));
    } catch {
      // ignore
    }
  }, [syncConfig]);

  // Register global 401 silent refresh listener so React state + localStorage stay synced automatically
  useEffect(() => {
    setTokenRefreshListener(({ accessToken, refreshToken }) => {
      setConfig((prev) => ({
        ...prev,
        accessToken,
        refreshToken: refreshToken || prev.refreshToken,
      }));
    });
    return () => setTokenRefreshListener(null);
  }, []);

  // Initial health & silent GitHub token check
  useEffect(() => {
    getHealth()
      .then((res) => {
        if (res.ok) setEnvStatus(res.envStatus);
      })
      .catch(() => { });

    if (githubConfig.token.trim()) {
      Promise.all([
        verifyGithubTokenApi(githubConfig.token),
        listGithubReposApi(githubConfig.token),
      ])
        .then(([uRes, rRes]) => {
          if (uRes.ok && uRes.user) setGithubUser(uRes.user);
          if (rRes.ok && rRes.repos) setGithubRepos(rRes.repos);
        })
        .catch(() => { });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleLoadCourses = useCallback(
    async (activeConfig: ConnectionConfig = config) => {
      if (!activeConfig.accessToken.trim()) return;
      setLoadingCourses(true);
      try {
        const res = await fetchCourses(activeConfig);
        appendTraces(res.traces);
        if (res.ok && res.courses) {
          setCourses(res.courses);
          // Auto-prune 100%-completed courses from multi-course selection
          const completedIds = new Set(
            res.courses
              .filter(
                (c) =>
                  (typeof c.progressPercent === "number" && c.progressPercent >= 100) ||
                  (typeof c.totalSessions === "number" &&
                    c.totalSessions > 0 &&
                    (c.completedSessions ?? 0) >= c.totalSessions)
              )
              .map((c) => c.id)
          );
          if (completedIds.size > 0) {
            setSelectedMultiCourseIds((prev) => {
              let changed = false;
              const next = new Set<string>();
              for (const id of prev) {
                if (completedIds.has(id)) changed = true;
                else next.add(id);
              }
              return changed ? next : prev;
            });
          }
        } else {
          showToast("error", res.error || "Không tải được danh sách khóa học.");
        }
      } catch (err) {
        showToast("error", err instanceof Error ? err.message : String(err));
      } finally {
        setLoadingCourses(false);
      }
    },
    [config, appendTraces, showToast]
  );

  const handleVerifyWithConfig = useCallback(
    async (targetConfig: ConnectionConfig) => {
      if (!targetConfig.accessToken.trim()) {
        setActiveTab("settings");
        showToast("info", "Hãy dán Rikkei LMS Token ở mục Cài Đặt.");
        return;
      }
      setVerifying(true);
      try {
        const res = await verifyToken(targetConfig);
        appendTraces(res.traces);
        if (res.ok && res.profile) {
          setProfile(res.profile);
          showToast("success", `Đã xác thực: ${res.profile.fullName}`);
          await handleLoadCourses(targetConfig);
        } else {
          setProfile(null);
          showToast("error", res.error || "Token không hợp lệ hoặc đã hết hạn.");
        }
      } catch (err) {
        showToast("error", err instanceof Error ? err.message : String(err));
      } finally {
        setVerifying(false);
      }
    },
    [appendTraces, handleLoadCourses, showToast]
  );

  const handleVerify = useCallback(async () => {
    await handleVerifyWithConfig(config);
  }, [config, handleVerifyWithConfig]);

  const handleQuickApplyLmsTokens = useCallback(
    async (accessToken: string, refreshToken?: string) => {
      const cleanAccess = accessToken.replace(/^Bearer\s+/i, "").trim();
      const cleanRefresh = (refreshToken ?? "").trim();
      if (!cleanAccess) return;
      const nextConfig: ConnectionConfig = {
        ...config,
        accessToken: cleanAccess,
        refreshToken: cleanRefresh || config.refreshToken,
      };
      setConfig(nextConfig);
      await handleVerifyWithConfig(nextConfig);
    },
    [config, handleVerifyWithConfig]
  );

  // Auto-import LMS token from #import-lms=<base64> hash (1-click bookmarklet, client-only)
  useEffect(() => {
    const hash = window.location.hash || "";
    if (!hash.startsWith("#import-lms=")) return;
    const rawEncoded = hash.slice("#import-lms=".length).trim();
    // Immediately wipe token from browser address bar
    window.history.replaceState(null, "", window.location.pathname + window.location.search);
    if (!rawEncoded) return;
    try {
      const normalizedB64 = rawEncoded.replace(/-/g, "+").replace(/_/g, "/");
      const padLen = (4 - (normalizedB64.length % 4)) % 4;
      const b64 = normalizedB64 + "=".repeat(padLen);
      const jsonStr = decodeURIComponent(escape(atob(b64)));
      const parsed = JSON.parse(jsonStr) as { accessToken?: string; refreshToken?: string };
      if (parsed.accessToken) {
        void handleQuickApplyLmsTokens(parsed.accessToken, parsed.refreshToken);
      }
    } catch {
      showToast("error", "Không đọc được mã token import từ Bookmarklet.");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Auto-verify once on startup if token already saved in localStorage
  const autoVerifiedRef = useRef(false);
  useEffect(() => {
    if (!autoVerifiedRef.current && config.accessToken.trim()) {
      autoVerifiedRef.current = true;
      handleVerify();
    }
  }, [config.accessToken, handleVerify]);

  const handleRefreshToken = async () => {
    setRefreshing(true);
    try {
      const res = await refreshAuthToken(config);
      appendTraces(res.traces);
      if (res.ok && res.accessToken) {
        setConfig((prev) => ({
          ...prev,
          accessToken: res.accessToken!,
          refreshToken: res.refreshToken || prev.refreshToken,
        }));
        showToast("success", "Đã làm mới Access Token!");
      } else {
        showToast("error", res.error || "Làm mới token thất bại.");
      }
    } catch (err) {
      showToast("error", err instanceof Error ? err.message : String(err));
    } finally {
      setRefreshing(false);
    }
  };

  const handleLoadEnv = async () => {
    const res = await loadEnvTokens();
    if (res.ok) {
      setEnvStatus(res.envStatus);
      if (!res.accessToken && !res.refreshToken) {
        showToast("info", "File api/.env chưa có token.");
        return;
      }
      setConfig((prev) => ({
        ...prev,
        accessToken: res.accessToken || prev.accessToken,
        refreshToken: res.refreshToken || prev.refreshToken,
        baseUrl: res.baseUrl || prev.baseUrl,
        delayMs: res.delayMs ?? prev.delayMs,
      }));
      showToast("success", "Đã nạp token từ api/.env.");
    }
  };

  const handleSaveEnv = async () => {
    setSavingEnv(true);
    try {
      const res = await saveEnvTokens(config);
      if (res.ok && res.envStatus) {
        setEnvStatus(res.envStatus);
        showToast("success", "Đã lưu token vào ../api/.env.");
      } else {
        showToast("error", res.error || "Lưu thất bại.");
      }
    } finally {
      setSavingEnv(false);
    }
  };

  const handleClearBrowserSession = () => {
    localStorage.removeItem(STORAGE_KEYS.config);
    setConfig(DEFAULT_CONFIG);
    setProfile(null);
    setCourses([]);
    setSelectedCourseId(null);
    setSessions([]);
    showToast("info", "Đã xóa phiên LMS khỏi trình duyệt.");
  };

  const handleGoHome = useCallback(() => {
    setActiveTab("home");
  }, []);

  // Real-time user presence (SSE live stream + 15s heartbeat fallback + pagehide leave beacon)
  useEffect(() => {
    const verifiedUserId = profile?.id ? `stu:${profile.id}` : undefined;
    let closed = false;
    let es: EventSource | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

    const applyStats = (data: Partial<LiveUserStats>) => {
      if (
        typeof data.totalUsers === "number" &&
        typeof data.onlineUsers === "number" &&
        typeof data.offlineUsers === "number"
      ) {
        setLiveUserStats({
          totalUsers: data.totalUsers,
          onlineUsers: data.onlineUsers,
          offlineUsers: data.offlineUsers,
          guestOnline: typeof data.guestOnline === "number" ? data.guestOnline : 0,
          updatedAt: data.updatedAt ?? Date.now(),
        });
      }
    };

    const doHeartbeat = () => {
      void sendPresenceHeartbeat(visitorId, verifiedUserId)
        .then((res) => {
          if (!closed && res.ok) applyStats(res);
        })
        .catch(() => { });
    };

    const connectStream = () => {
      if (closed || typeof EventSource === "undefined") return;
      try {
        es = new EventSource(getPresenceStreamUrl(visitorId, verifiedUserId));
        es.onmessage = (ev) => {
          try {
            const parsed = JSON.parse(ev.data) as Partial<LiveUserStats>;
            applyStats(parsed);
          } catch {
            // ignore malformed frame
          }
        };
        es.onerror = () => {
          es?.close();
          es = null;
          if (!closed && !reconnectTimer) {
            reconnectTimer = setTimeout(() => {
              reconnectTimer = null;
              connectStream();
            }, 4000);
          }
        };
      } catch {
        // fallback to heartbeat interval
      }
    };

    doHeartbeat();
    connectStream();
    const hbInterval = setInterval(doHeartbeat, 15_000);

    const handleLeave = () => {
      sendPresenceLeave(visitorId, profile?.id ? `stu:${profile.id}` : undefined);
    };
    window.addEventListener("pagehide", handleLeave);

    return () => {
      closed = true;
      clearInterval(hbInterval);
      if (reconnectTimer) clearTimeout(reconnectTimer);
      es?.close();
      window.removeEventListener("pagehide", handleLeave);
    };
  }, [profile?.id, visitorId]);

  // Global Ctrl+K / Cmd+K shortcut for Global Search
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setGlobalSearchOpen((v) => !v);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const handleLoadCourseResources = useCallback(
    async (courseId: string) => {
      if (!config.accessToken.trim()) return;
      setLoadingResources(true);
      try {
        const res = await fetchCourseResources(config, courseId);
        appendTraces(res.traces);
        if (res.ok) {
          setCourseResources(res.items ?? []);
        }
      } catch {
        // non-blocking
      } finally {
        setLoadingResources(false);
      }
    },
    [appendTraces, config]
  );

  const handleSelectCourse = useCallback(
    async (
      courseId: string,
      opts?: { preserveTab?: boolean }
    ): Promise<NormalizedSession[] | null> => {
      setSelectedCourseId(courseId);
      if (!opts?.preserveTab) {
        setActiveTab((prev) => (prev === "home" ? "unlock" : prev));
      }
      setHomeworkSessionTarget(null);
      setCourseResources([]);
      setLoadingCourseDetail(true);
      void handleLoadCourseResources(courseId);
      try {
        const res = await fetchCourseDetail(config, courseId);
        appendTraces(res.traces);
        if (res.ok && res.sessions) {
          setSessions(res.sessions);
          setCourseMeta(res.courseMeta ?? null);
          return res.sessions;
        }
        setSessions([]);
        showToast("error", res.error || "Không tải được tiến độ khóa học.");
        return null;
      } catch (err) {
        showToast("error", err instanceof Error ? err.message : String(err));
        return null;
      } finally {
        setLoadingCourseDetail(false);
      }
    },
    [appendTraces, config, showToast]
  );

  // Auto-restore selected course sessions & resources on F5 reload once token is available
  // ALWAYS preserve the current tab so F5 on Trang Chủ / Giới Thiệu never jumps to Unlock!
  useEffect(() => {
    if (initialCourseRestoredRef.current) return;
    if (!selectedCourseId || !config.accessToken.trim()) return;
    initialCourseRestoredRef.current = true;
    void handleSelectCourse(selectedCourseId, { preserveTab: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [config.accessToken, selectedCourseId]);

  const handleLoadSessionDetail = useCallback(
    async (
      sessionId: string
    ): Promise<{ lessons: NormalizedLesson[]; practices: NormalizedPractice[] } | null> => {
      setLoadingSessionIds((prev) => ({ ...prev, [sessionId]: true }));
      try {
        const res = await fetchSessionDetail(config, sessionId);
        appendTraces(res.traces);
        if (res.ok) {
          const loadedLessons = res.lessons ?? [];
          const loadedPractices = res.practices ?? [];
          setSessions((prev) =>
            prev.map((s) => {
              if (s.id !== sessionId) return s;
              const existingById = new Map(s.lessons.map((l) => [l.id, l]));
              const mergedLessons: NormalizedLesson[] =
                loadedLessons.length > 0
                  ? loadedLessons.map((inc) => {
                    const prevL = existingById.get(inc.id);
                    if (!prevL) return inc;
                    return {
                      ...inc,
                      status: prevL.status ?? inc.status,
                      locked: prevL.locked,
                      completed: prevL.completed || inc.completed,
                      durationTime:
                        inc.durationTime && inc.durationTime > 0
                          ? inc.durationTime
                          : prevL.durationTime,
                      hasVideo: prevL.hasVideo || inc.hasVideo,
                      hasReading: prevL.hasReading || inc.hasReading,
                      hasQuiz: prevL.hasQuiz || inc.hasQuiz,
                      quizId: inc.quizId ?? prevL.quizId,
                      videoCompleted: prevL.videoCompleted ?? inc.videoCompleted,
                      readingCompleted: prevL.readingCompleted ?? inc.readingCompleted,
                      quizCompleted: prevL.quizCompleted ?? inc.quizCompleted,
                      quizLockedUntil: prevL.quizLockedUntil ?? inc.quizLockedUntil,
                      flashcardDeckId: inc.flashcardDeckId ?? prevL.flashcardDeckId,
                    };
                  })
                  : s.lessons;
              return {
                ...s,
                lessons: mergedLessons,
                practices: loadedPractices.length > 0 ? loadedPractices : s.practices,
                totalLessons: Math.max(s.totalLessons, mergedLessons.length),
                completedLessons: Math.max(
                  s.completedLessons,
                  mergedLessons.filter((l) => l.completed).length
                ),
              };
            })
          );
          return { lessons: loadedLessons, practices: loadedPractices };
        }
        return null;
      } finally {
        setLoadingSessionIds((prev) => ({ ...prev, [sessionId]: false }));
      }
    },
    [appendTraces, config]
  );

  const selectedCourse = courses.find((c) => c.id === selectedCourseId) ?? null;

  const handleSilentAiQuiz = async (lesson: NormalizedLesson, sessionId: string) => {
    if (!isAiReady) {
      setActiveTab("settings");
      showToast("error", "Chưa nhập AI Key ở mục Cài Đặt.");
      return;
    }
    setBusyActionKey(`ai-quiz:${lesson.id}`);
    try {
      const res = await runSilentAiQuizAction(config, {
        lessonId: lesson.id,
        sessionId,
        courseId: selectedCourseId ?? undefined,
        courseName: selectedCourse?.name ?? courseMeta?.name,
        lessonName: lesson.name,
        quizId: lesson.quizId,
        aiConfig,
      });
      appendTraces(res.traces);
      if (res.ok) {
        showToast(
          res.passed ? "success" : "info",
          `AI (${res.usedModel}) nộp Quiz: ${res.score ?? "?"}% (${res.correctCount ?? "?"}/${res.totalCount ?? "?"})${res.passed ? " — ĐẠT ✓" : ""}`
        );
        if (selectedCourseId) await handleSelectCourse(selectedCourseId);
      } else {
        showToast("error", res.error || "AI giải Quiz thất bại.");
      }
    } finally {
      setBusyActionKey(null);
    }
  };

  const handleFlashcardAction = async (session: NormalizedSession) => {
    if (!session.flashcardDeckId) return;
    setBusyActionKey(`flashcard:${session.id}`);
    try {
      const res = await runFlashcardAction(config, {
        deckId: session.flashcardDeckId,
        sessionName: `S${session.position} · ${session.name}`,
      });
      appendTraces(res.traces);
      if (res.ok) {
        setSessions((prev) =>
          prev.map((s) =>
            s.id === session.id
              ? {
                ...s,
                flashcardKnownCount: res.knownAfter ?? s.flashcardCardCount,
                flashcardCardCount: res.totalCount ?? s.flashcardCardCount,
              }
              : s
          )
        );
        showToast("success", `Flashcard S${session.position}: ${res.knownAfter}/${res.totalCount} thẻ ✓`);
      } else {
        showToast("error", res.error || "Unlock Flashcard thất bại.");
      }
    } finally {
      setBusyActionKey(null);
    }
  };

  const handleSyncAllFlashcards = async () => {
    if (!selectedCourseId || syncingFlashcards) return;
    setSyncingFlashcards(true);
    const controller = new AbortController();
    try {
      let summary = "Đã unlock toàn bộ Flashcard các buổi mở.";
      await streamCourseFlashcardsSync(
        config,
        selectedCourseId,
        (ev) => {
          if (ev.trace) appendTraces([ev.trace]);
          if (ev.type === "deck-done" && ev.sessionId) {
            setSessions((prev) =>
              prev.map((s) =>
                s.id === ev.sessionId
                  ? {
                    ...s,
                    flashcardKnownCount: ev.knownAfter ?? s.flashcardCardCount,
                    flashcardCardCount: ev.totalCount ?? s.flashcardCardCount,
                  }
                  : s
              )
            );
          } else if (ev.type === "done") {
            summary = `Đã xong ${ev.completedDecks}/${ev.totalDecks} bộ Flashcard (+${ev.totalCardsMarked} thẻ).`;
          }
        },
        controller.signal
      );
      showToast("success", summary);
    } finally {
      setSyncingFlashcards(false);
    }
  };

  const handleUnlockSession = async (session: NormalizedSession) => {
    let lessonsToRun = session.lessons;
    let practicesToRun = session.practices;
    if (lessonsToRun.length === 0) {
      const loaded = await handleLoadSessionDetail(session.id);
      if (loaded) {
        lessonsToRun = loaded.lessons;
        practicesToRun = loaded.practices;
      }
    }

    const controller = new AbortController();
    abortRef.current = controller;
    setUnlockRun({
      running: true,
      sessionId: session.id,
      sessionName: session.name,
      totalLessons: lessonsToRun.length,
      currentIndex: 0,
      currentLabel: "Đang khởi chạy song song...",
      executed: 0,
      succeeded: 0,
      failed: 0,
      skipped: 0,
      done: false,
      aborted: false,
    });

    try {
      await streamUnlockSession(
        config,
        {
          sessionId: session.id,
          courseId: selectedCourseId ?? undefined,
          courseName: selectedCourse?.name,
          flashcardDeckId: session.flashcardDeckId,
          lessons: lessonsToRun,
          practices: practicesToRun,
          steps: { ...DEFAULT_UNLOCK_STEPS, submitQuiz: isAiReady },
          payloadTemplates: getDefaultParsedTemplates(),
          aiConfig: isAiReady ? aiConfig : null,
          useAiForQuiz: isAiReady,
        },
        (event) => {
          if (event.type === "step" && event.trace) {
            appendTraces([event.trace]);
            setUnlockRun((prev) => ({
              ...prev,
              currentIndex: event.index ?? prev.currentIndex,
              currentLabel: event.warning ? `${event.trace!.label} — ${event.warning}` : event.trace!.label,
              executed: prev.executed + 1,
              succeeded: prev.succeeded + (event.trace!.ok ? 1 : 0),
              failed: prev.failed + (event.trace!.ok ? 0 : 1),
            }));
          } else if (event.type === "wait" || event.type === "status") {
            setUnlockRun((prev) => ({
              ...prev,
              currentLabel: event.message ?? prev.currentLabel,
            }));
          } else if (event.type === "done") {
            setUnlockRun((prev) => ({
              ...prev,
              running: false,
              done: true,
              aborted: Boolean(event.aborted),
              durationMs: event.durationMs,
              currentLabel: event.aborted ? "Đã dừng." : "Hoàn tất!",
            }));
          }
        },
        controller.signal
      );
      if (selectedCourseId) await handleSelectCourse(selectedCourseId);
    } catch (err) {
      const isAbort = err instanceof DOMException && err.name === "AbortError";
      setUnlockRun((prev) => ({ ...prev, running: false, done: true, aborted: isAbort }));
      if (!isAbort) showToast("error", err instanceof Error ? err.message : String(err));
    } finally {
      abortRef.current = null;
    }
  };

  const handleStartCourseSync = async () => {
    if (!selectedCourseId || courseSyncRun.running || unlockRun.running) return;
    const controller = new AbortController();
    courseSyncAbortRef.current = controller;

    setCourseSyncRun({
      running: true,
      courseId: selectedCourseId,
      currentSessionLabel: "Đang đồng bộ...",
      currentStepLabel: "Khởi chạy pipeline song song...",
      sessionsProcessed: 0,
      sessionsCompletedNow: 0,
      completedTotal: sessions.filter((s) => s.completed).length,
      totalSessions: sessions.length,
      executed: 0,
      succeeded: 0,
      failed: 0,
      skipped: 0,
      waitingMessage: null,
      done: false,
      aborted: false,
    });

    try {
      await streamCourseAutoSync(
        config,
        {
          courseId: selectedCourseId,
          courseName: selectedCourse?.name ?? courseMeta?.name,
          syncConfig,
          steps: { ...DEFAULT_UNLOCK_STEPS, submitQuiz: isAiReady },
          payloadTemplates: getDefaultParsedTemplates(),
          aiConfig: isAiReady ? aiConfig : null,
          useAiForQuiz: isAiReady,
        },
        (event) => {
          if (event.trace) appendTraces([event.trace]);
          if (event.type === "sync" && event.sessions) {
            setSessions(event.sessions);
            if (event.courseMeta) setCourseMeta(event.courseMeta);
            setCourseSyncRun((prev) => ({
              ...prev,
              completedTotal: event.completedSessions ?? prev.completedTotal,
              totalSessions: event.totalSessions ?? prev.totalSessions,
            }));
          } else if (event.type === "session-start") {
            setCourseSyncRun((prev) => ({
              ...prev,
              currentSessionLabel: `S${event.position} · ${event.sessionName}`,
              currentStepLabel: `Đang mở khóa Buổi ${event.position}...`,
              waitingMessage: null,
            }));
          } else if (event.type === "step" && event.trace) {
            setCourseSyncRun((prev) => ({
              ...prev,
              currentStepLabel: event.warning
                ? `${event.trace!.label} — ${event.warning}`
                : event.trace!.label,
              executed: prev.executed + 1,
              succeeded: prev.succeeded + (event.trace!.ok ? 1 : 0),
              failed: prev.failed + (event.trace!.ok ? 0 : 1),
              waitingMessage: null,
            }));
          } else if (event.type === "wait") {
            setCourseSyncRun((prev) => ({
              ...prev,
              waitingMessage: event.message ?? "Đang chờ ngưỡng video...",
            }));
          } else if (event.type === "status" && event.message) {
            setCourseSyncRun((prev) => ({
              ...prev,
              currentStepLabel: event.message || prev.currentStepLabel,
            }));
          } else if (event.type === "session-done") {
            setCourseSyncRun((prev) => ({
              ...prev,
              sessionsCompletedNow: prev.sessionsCompletedNow + (event.completed ? 1 : 0),
              waitingMessage: null,
            }));
            if (event.completed) {
              showToast("success", `✓ Đã unlock xong Buổi S${event.position}: ${event.sessionName}`);
            }
          } else if (event.type === "done") {
            setCourseSyncRun((prev) => ({
              ...prev,
              running: false,
              done: true,
              aborted: Boolean(event.aborted),
              durationMs: event.durationMs,
              waitingMessage: null,
              currentStepLabel: event.aborted
                ? "Đã dừng theo yêu cầu."
                : `Hoàn tất: xong thêm ${event.sessionsCompletedNow ?? 0} buổi.`,
            }));
          }
        },
        controller.signal
      );
      await handleSelectCourse(selectedCourseId);
      showToast("success", "Đã hoàn tất phiên Unlock!");
    } catch (err) {
      const isAbort = err instanceof DOMException && err.name === "AbortError";
      setCourseSyncRun((prev) => ({ ...prev, running: false, done: true, aborted: isAbort }));
      if (!isAbort) showToast("error", err instanceof Error ? err.message : String(err));
    } finally {
      courseSyncAbortRef.current = null;
    }
  };

  const handleStartMultiSync = async () => {
    const picked = courses.filter((c) => selectedMultiCourseIds.has(c.id));
    if (picked.length < 2 || multiSyncRunning) return;

    const controller = new AbortController();
    multiSyncAbortRef.current = controller;
    setMultiSyncRunning(true);
    setMultiSyncItems(
      picked.map((c) => ({
        courseId: c.id,
        courseName: c.name,
        status: "Đang khởi chạy song song...",
        waitingMessage: null,
        completedSessions: c.completedSessions ?? 0,
        totalSessions: c.totalSessions ?? 0,
        sessionsCompletedNow: 0,
        done: false,
      }))
    );

    try {
      await streamMultiCourseSync(
        config,
        {
          courses: picked.map((c) => ({ courseId: c.id, courseName: c.name })),
          syncConfig: { ...syncConfig, maxSessions: syncConfig.maxSessions || 1 },
          steps: { ...DEFAULT_UNLOCK_STEPS, submitQuiz: isAiReady },
          payloadTemplates: getDefaultParsedTemplates(),
          aiConfig: isAiReady ? aiConfig : null,
          useAiForQuiz: isAiReady,
        },
        (ev) => {
          if (ev.trace) appendTraces([ev.trace]);
          if (ev.courseId) {
            setMultiSyncItems((prev) =>
              prev.map((item) => {
                if (item.courseId !== ev.courseId) return item;
                if (ev.type === "sync") {
                  return {
                    ...item,
                    completedSessions: ev.completedSessions ?? item.completedSessions,
                    totalSessions: ev.totalSessions ?? item.totalSessions,
                  };
                }
                if (ev.type === "wait") {
                  return { ...item, waitingMessage: ev.message ?? item.waitingMessage };
                }
                if (ev.type === "step" && ev.trace) {
                  return { ...item, status: ev.trace.label, waitingMessage: null };
                }
                if (ev.type === "session-done") {
                  return {
                    ...item,
                    sessionsCompletedNow: item.sessionsCompletedNow + (ev.completed ? 1 : 0),
                    waitingMessage: null,
                  };
                }
                if (ev.type === "done") {
                  const completedNow = ev.sessionsCompletedNow ?? 0;
                  const hadIssue = Boolean(
                    ev.quizFailed || ((ev.failed ?? 0) > 0 && completedNow === 0)
                  );
                  return {
                    ...item,
                    done: true,
                    hasWarning: hadIssue,
                    waitingMessage: null,
                    status: hadIssue
                      ? `Chưa hoàn tất (+${completedNow} buổi · Quiz/Lỗi, ${((ev.durationMs ?? 0) / 1000).toFixed(1)}s)`
                      : `Hoàn tất (+${completedNow} buổi, ${((ev.durationMs ?? 0) / 1000).toFixed(1)}s)`,
                  };
                }
                return item;
              })
            );
          }
        },
        controller.signal
      );
      await handleLoadCourses(config);
      if (selectedCourseId) await handleSelectCourse(selectedCourseId);
      showToast("success", `Đã xong Unlock song song ${picked.length} khóa học!`);
    } catch (err) {
      const isAbort = err instanceof DOMException && err.name === "AbortError";
      if (!isAbort) showToast("error", err instanceof Error ? err.message : String(err));
    } finally {
      setMultiSyncRunning(false);
      multiSyncAbortRef.current = null;
    }
  };

  const toggleMultiCourse = (courseId: string) => {
    setSelectedMultiCourseIds((prev) => {
      const next = new Set(prev);
      if (next.has(courseId)) next.delete(courseId);
      else next.add(courseId);
      return next;
    });
  };

  return (
    <div ref={shellRef} className={`app-shell ${fx8dEnabled ? "fx-8d" : ""}`}>
      {/* Cinematic Mecha Glass Welcome Splash */}
      {showIntroSplash && (
        <div
          className={`intro-splash ${introExiting ? "is-exiting" : ""}`}
          onClick={dismissIntro}
          role="dialog"
          aria-label="Màn hình mở đầu"
        >
          <div className="intro-ambient-ring ring-a" aria-hidden="true" />
          <div className="intro-ambient-ring ring-b" aria-hidden="true" />

          <div className="intro-splash-card" onClick={(e) => e.stopPropagation()}>
            <div className="intro-mascot-halo">
              <Mascot3D size={118} />
            </div>

            <div className="intro-badge">
              <span className="intro-badge-dot" />
              RIKKEI LMS STUDIO · ✦ Fong0706
            </div>

            <h1 className="intro-headline">Welcome to the website !</h1>

            <p className="intro-subline">
              Unlock tiến độ · Radar Quiz · VS Code Mini · GitHub PAT
            </p>

            <div className="intro-progress-wrap">
              <div className="intro-progress-track">
                <div className="intro-progress-bar" />
              </div>
              <span className="intro-progress-label mono">SYSTEM READY</span>
            </div>

            <button
              type="button"
              className="intro-enter-btn"
              onClick={dismissIntro}
            >
              <span>Bắt đầu ngay</span>
              <span className="intro-enter-arrow">→</span>
            </button>

            <div className="intro-skip-hint">
              Nhấn bất kỳ đâu để bỏ qua
            </div>
          </div>
        </div>
      )}

      {/* Spatial 8D Ambient Aurora Orbs + Animated Cyber HUD Backdrop */}
      {fx8dEnabled && (
        <>
          <CyberHudBackdrop />
          <div className="ambient-8d-layer" aria-hidden="true">
            <div className="aurora-orb orb-cyan" />
            <div className="aurora-orb orb-violet" />
            <div className="aurora-orb orb-emerald" />
            <div className="spatial-grid" />
            <div className="cursor-spotlight" />
          </div>
        </>
      )}

      {/* Compact Clean 8D Top Navigation Bar */}
      <header className="clean-topbar">
        <button
          type="button"
          className="brand brand-home-btn"
          onClick={handleGoHome}
          title="Về Trang chủ"
        >
          <div className="brand-icon">
            <Zap size={17} />
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <div className="brand-title">Rikkei LMS</div>
            <span className="sig-pill" title="Signature: Fong0706">
              ✦ Fong0706
            </span>
          </div>
        </button>

        <nav className="top-nav-tabs">
          <button
            type="button"
            className={`top-nav-tab ${activeTab === "intro" ? "active" : ""}`}
            onClick={() => setActiveTab("intro")}
          >
            <Sparkles size={13} />
            Giới Thiệu
          </button>
          <button
            type="button"
            className={`top-nav-tab ${activeTab === "home" ? "active" : ""}`}
            onClick={handleGoHome}
          >
            <Home size={13} />
            Trang Chủ
          </button>
          <button
            type="button"
            className={`top-nav-tab ${activeTab === "unlock" ? "active" : ""}`}
            onClick={() => setActiveTab("unlock")}
          >
            <Zap size={13} />
            Unlock
          </button>
          <button
            type="button"
            className={`top-nav-tab ${activeTab === "classquiz" ? "active" : ""}`}
            onClick={() => setActiveTab("classquiz")}
          >
            <Radio size={13} />
            Quiz Lớp
          </button>
          <button
            type="button"
            className={`top-nav-tab ${activeTab === "homework" ? "active" : ""}`}
            onClick={() => setActiveTab("homework")}
          >
            <FileCode2 size={13} />
            Bài Tập
          </button>
          <button
            type="button"
            className={`top-nav-tab ${activeTab === "guide" ? "active" : ""}`}
            onClick={() => setActiveTab("guide")}
          >
            <BookOpen size={13} />
            Hướng Dẫn
          </button>
          <button
            type="button"
            className={`top-nav-tab ${activeTab === "settings" ? "active" : ""}`}
            onClick={() => setActiveTab("settings")}
          >
            <Settings size={13} />
            Cài Đặt
            {(!profile || !isAiReady || !githubUser) && <span className="dot-warn" />}
          </button>
        </nav>

        <div className="topbar-status-group">
          <span
            className="live-users-pill"
            title={`Tài khoản thật đang online: ${liveUserStats.onlineUsers} · Offline: ${liveUserStats.offlineUsers} · Tổng tài khoản duy nhất: ${liveUserStats.totalUsers}${liveUserStats.guestOnline ? ` · Khách chưa đăng nhập: ${liveUserStats.guestOnline}` : ""} (cập nhật real-time)`}
          >
            <span className="live-online-dot" />
            <span>{liveUserStats.onlineUsers}</span>
            <span style={{ opacity: 0.45 }}>/</span>
            <Users size={11} style={{ color: "#38bdf8" }} />
            <span>{liveUserStats.totalUsers}</span>
          </span>
          <button
            type="button"
            className="btn btn-xs"
            onClick={() => setGlobalSearchOpen(true)}
            title="Tìm nhanh khóa học, buổi học, bài học (Ctrl + K)"
            style={{ gap: 5 }}
          >
            <Search size={12} />
            <span className="topbar-hide-lg">Tìm nhanh</span>
            <kbd
              className="topbar-hide-xl"
              style={{
                fontSize: 9.5,
                padding: "1px 4px",
                borderRadius: 4,
                border: "1px solid var(--border)",
                opacity: 0.8,
              }}
            >
              Ctrl+K
            </kbd>
          </button>
          <a
            href="https://www.facebook.com/nguyen.tan.phong.546333"
            target="_blank"
            rel="noreferrer"
            className="btn btn-xs support-topbar-btn"
            title="Hỗ trợ & báo lỗi qua Facebook — Những góp ý của bạn rất cần thiết cho sự phát triển web !"
          >
            <MessageCircleHeart size={12} />
            <span className="topbar-hide-md">Hỗ trợ</span>
          </a>
          <button
            type="button"
            className={`btn btn-xs ${fx8dEnabled ? "btn-8d-on" : ""}`}
            onClick={() => setFx8dEnabled((v) => !v)}
            title="Bật/tắt hiệu ứng chiều sâu 8D"
          >
            8D {fx8dEnabled ? "ON" : "OFF"}
          </button>
          {githubUser && (
            <span className="badge badge-purple topbar-hide-xl" title={`GitHub đã kết nối: @${githubUser.login}`}>
              <Github size={11} />@{githubUser.login}
            </span>
          )}
          {isAiReady && (
            <span
              className="badge badge-accent"
              title={
                lastAiProviderLabel
                  ? `Request gần nhất chạy bằng: ${lastAiProviderLabel}`
                  : aiConfig.preferDefaultAi === true || !hasPersonalAiKey
                    ? `AI mặc định: ${defaultAiStatus.provider} (${defaultAiStatus.model})`
                    : `AI cá nhân: ${aiConfig.provider}/${aiConfig.model}`
              }
            >
              <Bot size={11} />{" "}
              {lastAiProviderLabel ||
                (aiConfig.preferDefaultAi === true || !hasPersonalAiKey
                  ? "Cloudflare (Mặc định)"
                  : "AI Ready")}
            </span>
          )}
          {profile ? (
            <span className="badge badge-success topbar-profile-badge" title={profile.fullName}>
              <UserCheck size={11} style={{ flexShrink: 0 }} />
              <span className="topbar-profile-name">{profile.fullName}</span>
            </span>
          ) : (
            <button
              type="button"
              className="btn btn-xs btn-primary"
              onClick={handleVerify}
              disabled={verifying}
            >
              {verifying ? <Loader2 size={12} className="spin" /> : <ShieldCheck size={12} />}
              Đăng nhập Token
            </button>
          )}
        </div>
      </header>

      {defaultAiLimitAlert && (
        <div
          style={{
            position: "fixed",
            top: 64,
            left: "50%",
            transform: "translateX(-50%)",
            zIndex: 9800,
            maxWidth: 640,
            width: "calc(100vw - 24px)",
            padding: "12px 14px",
            borderRadius: 12,
            border: "1px solid rgba(251, 146, 60, 0.65)",
            background: "linear-gradient(135deg, rgba(30, 20, 15, 0.97), rgba(15, 23, 42, 0.97))",
            boxShadow: "0 16px 40px rgba(0, 0, 0, 0.65)",
            display: "flex",
            alignItems: "center",
            gap: 12,
            flexWrap: "wrap",
            color: "#fed7aa",
            fontSize: 13,
            lineHeight: 1.45,
          }}
          role="alert"
        >
          <span style={{ flex: 1, minWidth: 240 }}>
            <strong>⚠ AI mặc định tạm hết lượt / quá tải:</strong> {defaultAiLimitAlert}
          </span>
          <div style={{ display: "flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
            <button
              type="button"
              className="btn btn-xs btn-primary"
              onClick={() => {
                setDefaultAiLimitAlert(null);
                setActiveTab("settings");
              }}
            >
              <Settings size={12} /> Mở Cài đặt AI
            </button>
            <button
              type="button"
              className="btn btn-xs btn-ghost"
              style={{ padding: 4 }}
              onClick={() => setDefaultAiLimitAlert(null)}
              aria-label="Đóng thông báo"
            >
              <X size={13} />
            </button>
          </div>
        </div>
      )}

      {/* Global Floating Live Unlock Progress Card (visible across ALL tabs!) */}
      {(unlockRun.running || courseSyncRun.running || multiSyncRunning) && (() => {
        const modeTitle = multiSyncRunning
          ? `Unlock song song ${multiSyncItems.length} khóa`
          : courseSyncRun.running
            ? `Auto-Sync · ${courseSyncRun.currentSessionLabel || "Đang đồng bộ"}`
            : `Unlock buổi · ${unlockRun.sessionName || "Đang chạy"}`;

        const detailText = multiSyncRunning
          ? (() => {
              const doneCnt = multiSyncItems.filter((x) => x.done).length;
              const activeItem = multiSyncItems.find((x) => !x.done);
              return activeItem
                ? `${doneCnt}/${multiSyncItems.length} khóa xong · ${activeItem.courseName}: ${activeItem.waitingMessage || activeItem.status || "Đang chạy..."}`
                : `${doneCnt}/${multiSyncItems.length} khóa đã hoàn thành`;
            })()
          : courseSyncRun.running
            ? courseSyncRun.waitingMessage || courseSyncRun.currentStepLabel || "Đang xử lý..."
            : unlockRun.currentLabel || "Đang xử lý...";

        const pct = multiSyncRunning
          ? multiSyncItems.length > 0
            ? Math.round(
                (multiSyncItems.filter((x) => x.done).length / multiSyncItems.length) * 100
              )
            : 10
          : courseSyncRun.running
            ? courseSyncRun.totalSessions > 0
              ? Math.min(
                  99,
                  Math.round(
                    ((courseSyncRun.completedTotal + courseSyncRun.sessionsCompletedNow) /
                      courseSyncRun.totalSessions) *
                      100
                  )
                )
              : 15
            : unlockRun.totalLessons > 0
              ? Math.min(99, Math.round((unlockRun.currentIndex / unlockRun.totalLessons) * 100))
              : 15;

        const okCount = multiSyncRunning
          ? multiSyncItems.reduce((a, b) => a + b.sessionsCompletedNow, 0)
          : courseSyncRun.running
            ? courseSyncRun.succeeded
            : unlockRun.succeeded;
        const failCount = multiSyncRunning
          ? multiSyncItems.filter((b) => b.hasWarning).length
          : courseSyncRun.running
            ? courseSyncRun.failed
            : unlockRun.failed;

        // Accurate live ETA in minutes based on real video durations + 3x server speed + parallelism
        const elapsedSinceStartSec = unlockStartedAtMs
          ? Math.max(0, Math.floor((etaNowMs - unlockStartedAtMs) / 1000))
          : 0;
        let rawEtaSec = 0;
        if (multiSyncRunning) {
          const baseMulti = estimateMultiCourseRemainingSec(multiSyncItems);
          rawEtaSec = Math.max(15, baseMulti - Math.min(elapsedSinceStartSec, Math.floor(baseMulti * 0.8)));
        } else if (courseSyncRun.running) {
          const baseCourse = estimateCourseRemainingSec(sessions, syncConfig.maxSessions);
          const liveWait = parseLiveWaitRemSec(courseSyncRun.waitingMessage);
          const adjusted = Math.max(
            liveWait ?? 10,
            baseCourse - Math.min(elapsedSinceStartSec, Math.floor(baseCourse * 0.85))
          );
          rawEtaSec = adjusted;
        } else if (unlockRun.sessionId) {
          const activeSess = sessions.find((s) => s.id === unlockRun.sessionId);
          const baseSess = activeSess ? estimateSessionRemainingSec(activeSess) : 90;
          rawEtaSec = Math.max(10, baseSess - Math.min(elapsedSinceStartSec, Math.floor(baseSess * 0.9)));
        }
        const eta = formatEtaMinutes(rawEtaSec);

        return (
          <div
            style={{
              position: "fixed",
              bottom: 46,
              left: 16,
              zIndex: 9450,
              width: "min(400px, calc(100vw - 32px))",
              padding: "10px 12px",
              borderRadius: 12,
              border: "1px solid rgba(56, 189, 248, 0.45)",
              background: "rgba(15, 23, 42, 0.96)",
              backdropFilter: "blur(10px)",
              boxShadow: "0 14px 36px rgba(0, 0, 0, 0.55)",
              display: "flex",
              flexDirection: "column",
              gap: 6,
            }}
          >
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
              <span
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 6,
                  fontSize: 12,
                  fontWeight: 700,
                  color: "#7dd3fc",
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                  whiteSpace: "nowrap",
                }}
              >
                <Loader2 size={13} className="spin" style={{ flexShrink: 0 }} />
                {modeTitle}
              </span>
              <span className="mono" style={{ fontSize: 11, color: "#34d399", fontWeight: 700, flexShrink: 0 }}>
                {pct}%
              </span>
            </div>

            <div
              style={{
                height: 5,
                borderRadius: 99,
                background: "rgba(148, 163, 184, 0.2)",
                overflow: "hidden",
              }}
            >
              <div
                style={{
                  width: `${Math.max(8, pct)}%`,
                  height: "100%",
                  borderRadius: 99,
                  background: "linear-gradient(90deg, #38bdf8, #34d399)",
                  transition: "width 0.35s ease",
                }}
              />
            </div>

            <div
              style={{
                fontSize: 11.5,
                color: "#cbd5e1",
                lineHeight: 1.35,
                overflow: "hidden",
                textOverflow: "ellipsis",
                whiteSpace: "nowrap",
              }}
              title={detailText}
            >
              {detailText}
            </div>

            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
              <span style={{ fontSize: 10.5, color: "#7dd3fc", display: "inline-flex", alignItems: "center", gap: 4 }}>
                <Clock size={11} />
                Dự báo: <strong>{eta.durationLabel}</strong> (xong ~{eta.finishAtLabel})
              </span>
              <span style={{ fontSize: 10.5, color: "var(--text-muted)" }}>
                OK: <strong style={{ color: "#34d399" }}>{okCount}</strong> · Lỗi:{" "}
                <strong style={{ color: failCount > 0 ? "#f87171" : "inherit" }}>{failCount}</strong>
              </span>
            </div>

            <div style={{ display: "flex", alignItems: "center", justifyContent: "flex-end", gap: 6 }}>
              {activeTab !== "unlock" && (
                <button
                  type="button"
                  className="btn btn-xs"
                  onClick={() => setActiveTab("unlock")}
                >
                  Xem tiến trình
                </button>
              )}
              <button
                type="button"
                className="btn btn-xs btn-danger"
                onClick={() => {
                  abortRef.current?.abort();
                  courseSyncAbortRef.current?.abort();
                  multiSyncAbortRef.current?.abort();
                }}
              >
                Dừng
              </button>
            </div>
          </div>
        );
      })()}

      {toast && (
        <div
          style={{
            position: "fixed",
            bottom: 46,
            right: 16,
            zIndex: 9500,
            maxWidth: 440,
            boxShadow: "0 12px 32px rgba(0,0,0,0.5)",
          }}
          className={`alert alert-${toast.kind}`}
        >
          <span style={{ flex: 1 }}>{toast.text}</span>
          <button
            type="button"
            className="btn btn-xs btn-ghost"
            style={{ padding: 2 }}
            onClick={() => setToast(null)}
          >
            <X size={13} />
          </button>
        </div>
      )}

      {/* Main 2-Column Workspace */}
      <div className={`clean-body ${activeTab === "settings" || activeTab === "guide" || activeTab === "intro" ? "full-width" : sidebarCollapsed ? "sidebar-collapsed" : ""}`}>
        {activeTab !== "settings" && activeTab !== "guide" && activeTab !== "intro" && (
          <CourseSidebar
            courses={courses}
            selectedCourseId={selectedCourseId}
            selectedMultiCourseIds={selectedMultiCourseIds}
            loading={loadingCourses}
            hasToken={Boolean(config.accessToken.trim())}
            onSelectCourse={handleSelectCourse}
            onToggleMultiCourse={toggleMultiCourse}
            onSelectMultiCourseIds={(ids) => setSelectedMultiCourseIds(new Set(ids))}
            onReloadCourses={() => handleLoadCourses(config)}
            collapsed={sidebarCollapsed}
            onToggleCollapse={() => setSidebarCollapsed((v) => !v)}
          />
        )}

        <main className="clean-main">
          {(activeTab === "home" || activeTab === "unlock") && (
            <SessionWorkspace
              forceHome={activeTab === "home"}
              liveUserStats={liveUserStats}
              profile={profile}
              courses={courses}
              onSelectCourse={handleSelectCourse}
              onQuickStartAllActive={() => {
                const activeIds = courses
                  .filter(
                    (c) =>
                      (c.totalSessions ?? 0) > 0 &&
                      (c.completedSessions ?? 0) < (c.totalSessions ?? 0) &&
                      ((c.completedSessions ?? 0) > 0 || (c.progressPercent ?? 0) > 0 || c.status === "in_progress")
                  )
                  .map((c) => c.id);
                if (activeIds.length >= 2) {
                  setSelectedMultiCourseIds(new Set(activeIds));
                  handleSelectCourse(activeIds[0]);
                  showToast("info", `Đã chọn ${activeIds.length} môn đang học — bấm 'Unlock song song' để chạy ngay!`);
                }
              }}
              onOpenClassQuizTab={() => setActiveTab("classquiz")}
              onOpenHomeworkTab={() => setActiveTab("homework")}
              course={selectedCourse}
              courseMeta={courseMeta}
              courseId={selectedCourseId}
              sessions={sessions}
              courseResources={courseResources}
              loadingResources={loadingResources}
              onReloadResources={() =>
                selectedCourseId && void handleLoadCourseResources(selectedCourseId)
              }
              focusSessionId={focusSessionId}
              onClearFocusSession={() => setFocusSessionId(null)}
              loadingCourse={loadingCourseDetail}
              loadingSessionIds={loadingSessionIds}
              busyActionKey={busyActionKey}
              syncConfig={syncConfig}
              courseSyncRun={courseSyncRun}
              multiSyncRunning={multiSyncRunning}
              multiSyncItems={multiSyncItems}
              selectedMultiCourseIds={selectedMultiCourseIds}
              isAiReady={isAiReady}
              onChangeSyncConfig={setSyncConfig}
              onStartCourseSync={handleStartCourseSync}
              onAbortCourseSync={() => courseSyncAbortRef.current?.abort()}
              onStartMultiSync={handleStartMultiSync}
              onAbortMultiSync={() => multiSyncAbortRef.current?.abort()}
              onSyncAllFlashcards={handleSyncAllFlashcards}
              syncingFlashcards={syncingFlashcards}
              unlockRun={unlockRun}
              onReloadCourse={() => selectedCourseId && handleSelectCourse(selectedCourseId)}
              onLoadSessionDetail={handleLoadSessionDetail}
              onUnlockSession={handleUnlockSession}
              onAbortUnlock={() => abortRef.current?.abort()}
              onFlashcardAction={handleFlashcardAction}
              onSilentAiQuiz={handleSilentAiQuiz}
              onOpenQuizModal={(lesson, sessionId) => setQuizModal({ lesson, sessionId })}
              onOpenSessionHomework={(sid) => {
                setHomeworkSessionTarget(sid);
                setActiveTab("homework");
              }}
              onOpenSettings={() => setActiveTab("settings")}
            />
          )}

          {activeTab === "classquiz" && (
            <ClassQuizWorkspace
              config={config}
              course={selectedCourse}
              courseId={selectedCourseId}
              aiConfig={aiConfig}
              isAiReady={isAiReady}
              onOpenSettings={() => setActiveTab("settings")}
              onTraces={appendTraces}
              onToast={showToast}
            />
          )}

          {activeTab === "homework" && (
            <HomeworkWorkspace
              config={config}
              course={selectedCourse}
              courseId={selectedCourseId}
              sessions={sessions}
              initialSessionId={homeworkSessionTarget}
              aiConfig={aiConfig}
              isAiReady={isAiReady}
              githubConfig={githubConfig}
              githubUser={githubUser}
              githubRepos={githubRepos}
              onUpdateGithubRepos={setGithubRepos}
              onOpenSettings={() => setActiveTab("settings")}
              onTraces={appendTraces}
              onToast={showToast}
            />
          )}

          {activeTab === "intro" && (
            <IntroLandingPage
              liveUserStats={liveUserStats}
              onNavigate={(tab) => setActiveTab(tab)}
            />
          )}

          {activeTab === "guide" && (
            <TokenGuidePage onOpenSettings={() => setActiveTab("settings")} />
          )}

          {activeTab === "settings" && (
            <SettingsPanel
              onOpenGuide={() => setActiveTab("guide")}
              config={config}
              onChangeConfig={setConfig}
              profile={profile}
              envStatus={envStatus}
              verifying={verifying}
              refreshing={refreshing}
              savingEnv={savingEnv}
              onVerify={handleVerify}
              onQuickApplyLmsTokens={handleQuickApplyLmsTokens}
              onRefreshToken={handleRefreshToken}
              onLoadEnv={handleLoadEnv}
              onSaveEnv={handleSaveEnv}
              onClearBrowserSession={handleClearBrowserSession}
              aiConfig={aiConfig}
              onChangeAiConfig={setAiConfig}
              isAiReady={isAiReady}
              defaultAiStatus={defaultAiStatus}
              githubConfig={githubConfig}
              onChangeGithubConfig={setGithubConfig}
              githubUser={githubUser}
              githubRepos={githubRepos}
              onGithubVerified={(u, repos) => {
                setGithubUser(u);
                setGithubRepos(repos);
              }}
            />
          )}
        </main>
      </div>

      {/* Slim Collapsible Footer Log (collapsed by default!) */}
      <LogDrawer logs={logs} onClearLogs={() => setLogs([])} />

      <GlobalSearchModal
        open={globalSearchOpen}
        config={config}
        courses={courses}
        onClose={() => setGlobalSearchOpen(false)}
        onTraces={appendTraces}
        onJumpToTarget={async ({ courseId: cid, sessionId: sid, lessonName }) => {
          setActiveTab("unlock");
          if (sid) setFocusSessionId(sid);
          if (cid !== selectedCourseId) {
            await handleSelectCourse(cid);
          }
          if (lessonName) {
            showToast("info", `Đã mở tới bài: ${lessonName}`);
          }
        }}
      />

      {quizModal && (
        <QuizModal
          config={config}
          aiConfig={aiConfig}
          isAiReady={isAiReady}
          courseName={selectedCourse?.name}
          lesson={quizModal.lesson}
          sessionId={quizModal.sessionId}
          courseId={selectedCourseId ?? undefined}
          autoSolveOnOpen={false}
          onClose={() => setQuizModal(null)}
          onTraces={appendTraces}
          onSubmittedSuccess={() => {
            if (selectedCourseId) handleSelectCourse(selectedCourseId);
          }}
        />
      )}
    </div>
  );
}
