import { useCallback, useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  BookOpen,
  Bot,
  CheckCircle2,
  Clock,
  FileCode2,
  Github,
  Home,
  Info,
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
  fetchTodayClassSummary,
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
  type TodayClassSummaryResponse,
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
import {
  WHATS_NEW_STORAGE_KEY,
  WhatsNewModal,
} from "./components/WhatsNewModal";
import { ClassQuizWorkspace } from "./components/ClassQuizWorkspace";
import { Pttc1Workspace } from "./components/Pttc1Workspace";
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
  LiveLessonActivity,
  LiveUnlockFeedItem,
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

type AppTab = "intro" | "home" | "unlock" | "pttc1" | "classquiz" | "homework" | "settings" | "guide";

const TAB_TO_PATH: Record<AppTab, string> = {
  intro: "/intro",
  home: "/",
  unlock: "/unlock",
  pttc1: "/pttc1",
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
  "/pttc1": "pttc1",
  "/moodle": "pttc1",
  "/lms-api": "pttc1",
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
  const [todayClass, setTodayClass] = useState<TodayClassSummaryResponse | null>(null);
  const [loadingTodayClass, setLoadingTodayClass] = useState(false);

  const handleLoadTodayClass = useCallback(async (overrideCfg?: ConnectionConfig) => {
    const activeCfg = overrideCfg ?? config;
    if (!activeCfg.accessToken.trim()) {
      setTodayClass(null);
      return;
    }
    setLoadingTodayClass(true);
    try {
      const res = await fetchTodayClassSummary(activeCfg);
      if (res.ok) setTodayClass(res);
    } catch {
      // non-fatal
    } finally {
      setLoadingTodayClass(false);
    }
  }, [config]);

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
  const [profile, setProfile] = useState<StudentProfile | null>(null);
  const [githubUser, setGithubUser] = useState<GithubUserInfo | null>(null);
  const [githubRepos, setGithubRepos] = useState<GithubRepoSummary[]>([]);

  const [courses, setCourses] = useState<NormalizedCourse[]>([]);

  // Purge any legacy stale profile/courses cache from localStorage so unauthenticated users never see old data
  useEffect(() => {
    try {
      localStorage.removeItem("rikkei_unlocker_profile_cache_v1");
      localStorage.removeItem("rikkei_unlocker_courses_cache_v1");
    } catch {
      // ignore
    }
  }, []);
  const [selectedCourseId, setSelectedCourseId] = useState<string | null>(() => getInitialCourseId());
  const [courseResources, setCourseResources] = useState<CourseResourceItem[]>([]);
  const [loadingResources, setLoadingResources] = useState(false);
  const [globalSearchOpen, setGlobalSearchOpen] = useState(false);
  const [whatsNewOpen, setWhatsNewOpen] = useState<boolean>(() => {
    try {
      return !localStorage.getItem(WHATS_NEW_STORAGE_KEY);
    } catch {
      return false;
    }
  });
  const [hasUnseenWhatsNew, setHasUnseenWhatsNew] = useState<boolean>(() => {
    try {
      return !localStorage.getItem(WHATS_NEW_STORAGE_KEY);
    } catch {
      return false;
    }
  });
  const handleCloseWhatsNew = useCallback(() => {
    setWhatsNewOpen(false);
    setHasUnseenWhatsNew(false);
    try {
      localStorage.setItem(WHATS_NEW_STORAGE_KEY, "1");
    } catch {
      // ignore
    }
  }, []);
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
  const [liveLessonMap, setLiveLessonMap] = useState<Record<string, LiveLessonActivity>>({});
  const [liveUnlockFeed, setLiveUnlockFeed] = useState<LiveUnlockFeedItem[]>([]);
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
  const [fx8dEnabled] = useState(false);
  const [showIntroSplash, setShowIntroSplash] = useState<boolean>(false);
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

  // Handle Google Drive OAuth 2.0 callback (#access_token=...&state=gdrive_oauth_...)
  useEffect(() => {
    const hash = window.location.hash || "";
    if (!hash.includes("state=gdrive_oauth_")) return;
    const params = new URLSearchParams(hash.replace(/^#/, ""));
    const accessToken = (params.get("access_token") || "").trim();
    const error = (params.get("error") || "").trim();
    const expiresInSec = Number(params.get("expires_in")) || 3500;
    const expiresAt = Date.now() + Math.max(60, expiresInSec - 60) * 1000;

    // Immediately clean token from address bar
    window.history.replaceState(null, "", window.location.pathname + window.location.search);

    if (accessToken) {
      try {
        const raw = localStorage.getItem("tinh_hoa_gdrive_config_v1");
        const prev = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
        localStorage.setItem(
          "tinh_hoa_gdrive_config_v1",
          JSON.stringify({ ...prev, accessToken, expiresAt })
        );
      } catch {
        // ignore
      }
      if (window.opener && window.opener !== window) {
        try {
          window.opener.postMessage(
            { type: "TINH_HOA_GDRIVE_OAUTH", accessToken, expiresAt },
            window.location.origin
          );
          window.close();
          return;
        } catch {
          // ignore
        }
      }
      window.dispatchEvent(new CustomEvent("gdrive-token-synced"));
      showToast("success", "✓ Đã kết nối Google Drive thành công!");
      setActiveTab("homework");
    } else if (error) {
      if (window.opener && window.opener !== window) {
        try {
          window.opener.postMessage(
            { type: "TINH_HOA_GDRIVE_OAUTH", error },
            window.location.origin
          );
          window.close();
          return;
        } catch {
          // ignore
        }
      }
      showToast("error", `Kết nối Google Drive bị hủy: ${error}`);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Auto-import LMS tokens from #import-lms=<base64> OR Dual-LMS #dual_sync=<base64url> (100% client-only)
  useEffect(() => {
    const processAuthHash = () => {
      const hash = window.location.hash || "";
      if (!hash.startsWith("#import-lms=") && !hash.startsWith("#dual_sync=")) return;

      const isDual = hash.startsWith("#dual_sync=");
      const rawEncoded = hash
        .slice(isDual ? "#dual_sync=".length : "#import-lms=".length)
        .trim();
      // Immediately wipe token from browser address bar & history
      window.history.replaceState(null, "", window.location.pathname + window.location.search);
      if (!rawEncoded) return;

      try {
        const normalizedB64 = rawEncoded.replace(/-/g, "+").replace(/_/g, "/");
        const padLen = (4 - (normalizedB64.length % 4)) % 4;
        const b64 = normalizedB64 + "=".repeat(padLen);
        const jsonStr = decodeURIComponent(escape(atob(b64)));

        if (isDual) {
          const parsed = JSON.parse(jsonStr) as {
            rkAccess?: string;
            rkRefresh?: string;
            ptitSession?: string;
            ghToken?: string;
            geminiKey?: string;
          };
          const syncedPlatforms: string[] = [];

          if (parsed.ptitSession?.trim()) {
            const cleanPtit = parsed.ptitSession.trim();
            try {
              const rawPrev = localStorage.getItem("pttc1_lms_config_v1");
              const prevObj = rawPrev ? (JSON.parse(rawPrev) as Record<string, unknown>) : {};
              localStorage.setItem(
                "pttc1_lms_config_v1",
                JSON.stringify({
                  baseUrl: "https://lms.pttc1.edu.vn",
                  moodleId: "",
                  delayMs: 0,
                  ...prevObj,
                  moodleSession: cleanPtit,
                })
              );
            } catch {
              // ignore storage errors
            }
            window.dispatchEvent(
              new CustomEvent("pttc1-token-synced", { detail: { moodleSession: cleanPtit } })
            );
            syncedPlatforms.push("LMS PTIT");
          }

          if (parsed.rkAccess?.trim()) {
            void handleQuickApplyLmsTokens(parsed.rkAccess, parsed.rkRefresh);
            syncedPlatforms.push("Rikkei LMS");
          }

          if (parsed.ghToken?.trim()) {
            const cleanGh = parsed.ghToken.trim();
            setGithubConfig((prev) => ({ ...prev, token: cleanGh }));
            void verifyGithubTokenApi(cleanGh)
              .then((res) => {
                if (res.ok && res.user) {
                  setGithubUser(res.user);
                  void listGithubReposApi(cleanGh).then((r) => {
                    if (r.ok && r.repos) setGithubRepos(r.repos);
                  });
                }
              })
              .catch(() => {});
            syncedPlatforms.push("GitHub");
          }

          if (parsed.geminiKey?.trim()) {
            const cleanGem = parsed.geminiKey.trim();
            setAiConfig((prev) => ({
              ...prev,
              provider: "gemini",
              apiKey: cleanGem,
              preferDefaultAi: false,
            }));
            syncedPlatforms.push("Gemini AI");
          }

          if (syncedPlatforms.length > 0) {
            showToast(
              "success",
              `⚡ Đã tự động kết nối ${syncedPlatforms.join(" · ")} qua Extension 1-Click!`
            );
            if (
              !parsed.rkAccess?.trim() &&
              !parsed.ghToken?.trim() &&
              !parsed.geminiKey?.trim() &&
              parsed.ptitSession?.trim()
            ) {
              setActiveTab("pttc1");
            }
          }
          return;
        }

        const parsed = JSON.parse(jsonStr) as { accessToken?: string; refreshToken?: string };
        if (parsed.accessToken) {
          void handleQuickApplyLmsTokens(parsed.accessToken, parsed.refreshToken);
        }
      } catch {
        showToast("error", "Không đọc được mã token import từ Extension/Bookmarklet.");
      }
    };

    processAuthHash();
    window.addEventListener("hashchange", processAuthHash);
    return () => window.removeEventListener("hashchange", processAuthHash);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Auto-detect GitHub Token (ghp_...), Gemini Key (AIza...) or Rikkei LMS JWT from clipboard when returning to Web
  const clipboardImportedRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    const checkClipboardForCredentials = async () => {
      if (document.visibilityState === "hidden") return;
      if (!navigator.clipboard || typeof navigator.clipboard.readText !== "function") return;
      try {
        const raw = (await navigator.clipboard.readText()).trim();
        if (!raw || raw.length > 4096 || clipboardImportedRef.current.has(raw)) return;

        // 1. GitHub Personal Access Token
        if (/^(?:ghp_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,})$/.test(raw)) {
          if (raw === githubConfig.token.trim()) return;
          clipboardImportedRef.current.add(raw);
          setGithubConfig((prev) => ({ ...prev, token: raw }));
          void verifyGithubTokenApi(raw)
            .then((res) => {
              if (res.ok && res.user) {
                setGithubUser(res.user);
                void listGithubReposApi(raw).then((r) => {
                  if (r.ok && r.repos) setGithubRepos(r.repos);
                });
              }
            })
            .catch(() => {});
          showToast("success", "✓ Đã tự động nhận & lưu GitHub Token từ bộ nhớ tạm!");
          return;
        }

        // 2. Google Gemini API Key
        if (/^AIza[0-9A-Za-z\-_]{25,}$/.test(raw)) {
          if (raw === (aiConfig.apiKey || "").trim() && !aiConfig.preferDefaultAi) return;
          clipboardImportedRef.current.add(raw);
          setAiConfig((prev) => ({
            ...prev,
            provider: "gemini",
            apiKey: raw,
            preferDefaultAi: false,
          }));
          showToast("success", "✓ Đã tự động nhận & gắn Gemini API Key cá nhân!");
          return;
        }

        // 3. Rikkei LMS JWT Access Token (only when not yet logged in or token changed)
        const cleanJwt = raw.replace(/^Bearer\s+/i, "").trim();
        if (/^eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}$/.test(cleanJwt)) {
          if (cleanJwt === config.accessToken.trim()) return;
          try {
            const payloadPart = cleanJwt.split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
            const payloadJson = atob(payloadPart + "=".repeat((4 - (payloadPart.length % 4)) % 4));
            if (/"(?:sub|userId|studentId|email|exp)"/i.test(payloadJson)) {
              clipboardImportedRef.current.add(raw);
              clipboardImportedRef.current.add(cleanJwt);
              void handleQuickApplyLmsTokens(cleanJwt);
              showToast("success", "✓ Đã tự động nhận & kết nối Rikkei LMS Token từ bộ nhớ tạm!");
            }
          } catch {
            // ignore non-JSON JWT
          }
        }
      } catch {
        // Browser denied silent clipboard read — ignore silently
      }
    };

    const onFocusOrVisible = () => {
      void checkClipboardForCredentials();
    };
    window.addEventListener("focus", onFocusOrVisible);
    document.addEventListener("visibilitychange", onFocusOrVisible);
    return () => {
      window.removeEventListener("focus", onFocusOrVisible);
      document.removeEventListener("visibilitychange", onFocusOrVisible);
    };
  }, [aiConfig.apiKey, aiConfig.preferDefaultAi, config.accessToken, githubConfig.token, handleQuickApplyLmsTokens, showToast]);

  // Auto-verify once on startup if token already saved in localStorage
  const autoVerifiedRef = useRef(false);
  useEffect(() => {
    if (!autoVerifiedRef.current && config.accessToken.trim()) {
      autoVerifiedRef.current = true;
      handleVerify();
    }
  }, [config.accessToken, handleVerify]);

  // Auto-fetch Today's Class + Live Quiz Radar whenever user logs in
  useEffect(() => {
    if (profile && config.accessToken.trim()) {
      void handleLoadTodayClass(config);
    } else {
      setTodayClass(null);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [profile, config.accessToken]);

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

  const applyLiveUnlockEvent = useCallback(
    (
      ev: {
        type?: string;
        action?: string;
        sessionId?: string;
        sessionName?: string;
        position?: number;
        lessonId?: string;
        lessonName?: string;
        videoDone?: boolean;
        readingDone?: boolean;
        quizPassed?: boolean;
        quizFailed?: boolean;
        completed?: boolean;
        knownCount?: number;
        totalCount?: number;
        warning?: string;
        message?: string;
        reason?: string;
        trace?: ApiTraceEntry;
      },
      fallbackSessionId?: string
    ) => {
      const targetSessionId = ev.sessionId || fallbackSessionId;
      const lessonId = ev.lessonId;
      const action = ev.action || "";
      const traceOk = ev.trace?.ok === true;
      const lessonTitle = ev.lessonName || "";
      const nowTime = new Date().toLocaleTimeString("vi-VN", { hour12: false });

      const pushFeed = (text: string, kind: LiveUnlockFeedItem["kind"]) => {
        if (!text.trim()) return;
        setLiveUnlockFeed((prev) => {
          const last = prev[0];
          // Avoid spamming identical consecutive wait lines
          if (last && last.kind === "wait" && kind === "wait" && last.text.slice(0, 28) === text.slice(0, 28)) {
            return [{ id: last.id, time: nowTime, text, kind }, ...prev.slice(1)];
          }
          return [
            { id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`, time: nowTime, text, kind },
            ...prev,
          ].slice(0, 12);
        });
      };

      // 1. Update live per-lesson activity indicator
      if (lessonId) {
        let nextStatus: LiveLessonActivity["status"] = "running";
        let nextMsg = ev.message || ev.warning || ev.trace?.label || "Đang xử lý...";

        if (ev.type === "wait") {
          nextStatus = "waiting";
          nextMsg = ev.message || "Đang chờ ngưỡng hệ thống...";
        } else if (ev.type === "skip") {
          nextStatus = "done";
          nextMsg = ev.reason || "Đã hoàn thành / bỏ qua";
        } else if (ev.type === "step") {
          if (action === "open" && traceOk) {
            nextStatus = "running";
            nextMsg = "Đã mở khóa bài · đang chạy Video/Bài đọc...";
          } else if (action === "video") {
            if (ev.videoDone) {
              nextStatus = "done";
              nextMsg = "Video ✓ Đã chốt hoàn thành";
            } else if (traceOk) {
              nextStatus = "waiting";
              nextMsg = ev.warning || "Đang chờ chốt video.done...";
            } else {
              nextStatus = "error";
              nextMsg = ev.trace?.error || "Lỗi nộp Video";
            }
          } else if (action === "video-ai") {
            nextStatus = traceOk ? "running" : "error";
            nextMsg = traceOk ? "AI đã giải câu hỏi trong Video ✓" : "AI giải câu hỏi Video lỗi";
          } else if (action === "reading" || action === "reading-grade") {
            const rDone = ev.readingDone === true || (traceOk && !ev.warning);
            if (rDone) {
              nextStatus = "done";
              nextMsg = "Bài đọc ✓ Đã hoàn thành";
            } else if (traceOk) {
              nextStatus = "waiting";
              nextMsg = ev.warning || "Đang chờ AI LMS chấm Bài đọc...";
            } else {
              nextStatus = "error";
              nextMsg = ev.trace?.error || "Lỗi nộp Bài đọc";
            }
          } else if (action === "reading-ai") {
            nextStatus = traceOk ? "running" : "error";
            nextMsg = traceOk ? "AI đã trả lời câu hỏi Bài đọc ✓" : "AI giải Bài đọc lỗi";
          } else if (action === "quiz-fetch" || action === "quiz-ai") {
            nextStatus = traceOk ? "running" : "error";
            nextMsg = action === "quiz-ai" ? "AI đã giải xong Quiz · đang nộp..." : "Đang lấy đề Quiz cho AI...";
          } else if (action === "quiz") {
            const qDone = ev.quizPassed === true || (traceOk && !ev.quizFailed && !ev.warning);
            nextStatus = qDone ? "done" : traceOk ? "running" : "error";
            nextMsg = qDone ? "Quiz ✓ Đã đạt" : ev.warning || ev.trace?.error || "Đã nộp Quiz";
          } else if (action === "study") {
            nextStatus = "running";
            nextMsg = "Đã tải chi tiết bài · đang xử lý...";
          }
        }

        setLiveLessonMap((prev) => ({
          ...prev,
          [lessonId]: {
            lessonId,
            sessionId: targetSessionId,
            action,
            message: nextMsg,
            status: nextStatus,
            updatedAt: Date.now(),
          },
        }));
      }

      // 2. Push concise Vietnamese item into live unlock feed
      if (ev.type === "session-start" && ev.sessionName) {
        pushFeed(`Bắt đầu mở khóa S${ev.position ?? "?"} · ${ev.sessionName}`, "info");
      } else if (ev.type === "session-done" && ev.completed) {
        pushFeed(`Hoàn thành buổi S${ev.position ?? "?"} · ${ev.sessionName ?? ""}`, "ok");
      } else if (ev.type === "step") {
        const shortName = lessonTitle ? ` · ${lessonTitle}` : "";
        if (action === "open" && traceOk) {
          pushFeed(`Mở khóa bài${shortName}`, "ok");
        } else if (action === "video" && ev.videoDone) {
          pushFeed(`Xong Video ✓${shortName}`, "ok");
        } else if ((action === "reading" || action === "reading-grade") && (ev.readingDone || (traceOk && !ev.warning))) {
          pushFeed(`Xong Bài đọc ✓${shortName}`, "ok");
        } else if (action === "quiz" && (ev.quizPassed || (traceOk && !ev.quizFailed && !ev.warning))) {
          pushFeed(`Xong Quiz ✓${shortName}`, "ok");
        } else if (action === "flashcard" && traceOk) {
          pushFeed(`Xong Flashcard ✓ (${ev.knownCount ?? "?"}/${ev.totalCount ?? "?"})`, "ok");
        } else if (ev.trace && !ev.trace.ok) {
          pushFeed(`Lỗi ${action || "bước"}${shortName}: ${ev.trace.error || `HTTP ${ev.trace.status}`}`, "err");
        }
      } else if (ev.type === "wait" && ev.message) {
        pushFeed(ev.message, "wait");
      }

      // 3. Immediately update `sessions` state so badges (Mở khóa / Video ✓ / Bài đọc ✓ / Quiz ✓ / Hoàn thành) flip LIVE!
      if (!targetSessionId && !lessonId) return;

      const isVideoNowDone = ev.type === "step" && action === "video" && ev.videoDone === true;
      const isReadingNowDone =
        ev.type === "step" &&
        (action === "reading" || action === "reading-grade") &&
        (ev.readingDone === true || (traceOk && !ev.warning));
      const isQuizNowDone =
        ev.type === "step" &&
        action === "quiz" &&
        (ev.quizPassed === true || (traceOk && !ev.quizFailed && !ev.warning));
      const isOpenedNow = ev.type === "step" && action === "open" && traceOk;
      const isSkippedCompleted =
        ev.type === "skip" && Boolean(ev.reason && /completed|hoàn thành/i.test(ev.reason));
      const isFlashcardDone = ev.type === "step" && action === "flashcard" && traceOk;
      const isSessionDone = ev.type === "session-done" && ev.completed === true;

      if (
        !isVideoNowDone &&
        !isReadingNowDone &&
        !isQuizNowDone &&
        !isOpenedNow &&
        !isSkippedCompleted &&
        !isFlashcardDone &&
        !isSessionDone
      ) {
        return;
      }

      setSessions((prev) =>
        prev.map((sess) => {
          const matchSession =
            (targetSessionId && sess.id === targetSessionId) ||
            (lessonId && sess.lessons.some((l) => l.id === lessonId));
          if (!matchSession) return sess;

          let nextSess = sess;
          if (isSessionDone) {
            nextSess = {
              ...nextSess,
              locked: false,
              completed: true,
              progressPercent: 100,
              completedLessons: Math.max(nextSess.completedLessons, nextSess.totalLessons),
            };
          }
          if (isFlashcardDone) {
            nextSess = {
              ...nextSess,
              flashcardKnownCount: ev.knownCount ?? nextSess.flashcardCardCount,
              flashcardCardCount: ev.totalCount ?? nextSess.flashcardCardCount,
            };
          }
          if (lessonId && nextSess.lessons.length > 0) {
            let changed = false;
            const updatedLessons = nextSess.lessons.map((l) => {
              if (l.id !== lessonId) return l;
              changed = true;
              const nextVideoDone = l.videoCompleted || isVideoNowDone || isSkippedCompleted;
              const nextReadingDone = l.readingCompleted || isReadingNowDone || isSkippedCompleted;
              const nextQuizDone = l.quizCompleted || isQuizNowDone || isSkippedCompleted;
              const allPartsDone =
                (!l.hasVideo || nextVideoDone) &&
                (!l.hasReading || nextReadingDone) &&
                (!l.hasQuiz || nextQuizDone) &&
                (l.hasVideo || l.hasReading || l.hasQuiz);
              return {
                ...l,
                locked: isOpenedNow || isVideoNowDone || isReadingNowDone || isQuizNowDone || isSkippedCompleted ? false : l.locked,
                videoCompleted: nextVideoDone,
                readingCompleted: nextReadingDone,
                quizCompleted: nextQuizDone,
                completed: l.completed || isSkippedCompleted || allPartsDone,
              };
            });
            if (changed) {
              const doneCount = updatedLessons.filter((l) => l.completed).length;
              const totalCount = Math.max(nextSess.totalLessons, updatedLessons.length);
              const pct = totalCount > 0 ? Math.round((doneCount / totalCount) * 100) : nextSess.progressPercent;
              nextSess = {
                ...nextSess,
                locked: false,
                lessons: updatedLessons,
                completedLessons: Math.max(nextSess.completedLessons, doneCount),
                totalLessons: totalCount,
                progressPercent: pct !== undefined ? Math.max(nextSess.progressPercent ?? 0, pct) : nextSess.progressPercent,
              };
            }
          }
          return nextSess;
        })
      );
    },
    []
  );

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
    setLiveLessonMap({});
    setLiveUnlockFeed([]);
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
          applyLiveUnlockEvent(event, session.id);
          if (event.type === "step" && event.trace) {
            appendTraces([event.trace]);
            setUnlockRun((prev) => ({
              ...prev,
              currentIndex: event.index !== undefined ? Math.max(prev.currentIndex, event.index + 1) : prev.currentIndex,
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
            setLiveLessonMap({});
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
      setLiveLessonMap({});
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
    setLiveLessonMap({});
    setLiveUnlockFeed([]);

    setCourseSyncRun({
      running: true,
      courseId: selectedCourseId,
      currentSessionId: null,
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
          applyLiveUnlockEvent(event, event.sessionId);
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
              currentSessionId: event.sessionId ?? prev.currentSessionId,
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
            setLiveLessonMap({});
            setCourseSyncRun((prev) => ({
              ...prev,
              running: false,
              currentSessionId: null,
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
      setLiveLessonMap({});
      setCourseSyncRun((prev) => ({ ...prev, running: false, currentSessionId: null, done: true, aborted: isAbort }));
      if (!isAbort) showToast("error", err instanceof Error ? err.message : String(err));
    } finally {
      courseSyncAbortRef.current = null;
    }
  };

  const handleStartMultiSync = async (overrideCourseIds?: string[]) => {
    const idSet = overrideCourseIds ? new Set(overrideCourseIds) : selectedMultiCourseIds;
    const picked = courses.filter((c) => idSet.has(c.id));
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

      {/* Minimal Vercel/Linear Style Top Navigation Bar */}
      <header className="clean-topbar swiss-topbar">
        <button
          type="button"
          className="brand brand-home-btn"
          onClick={handleGoHome}
          title="Về Trang chủ"
        >
          <div className="brand-icon swiss-brand-mark">
            <Zap size={14} />
          </div>
          <div className="brand-title swiss-brand-name">TINH HOA RIKKEI</div>
        </button>

        <nav className="top-nav-tabs swiss-nav" aria-label="Điều hướng chính">
          <button
            type="button"
            className={`top-nav-tab ${activeTab === "home" ? "active" : ""}`}
            onClick={handleGoHome}
          >
            <Home size={14} />
            <span>Trang Chủ</span>
          </button>
          <button
            type="button"
            className={`top-nav-tab ${activeTab === "unlock" ? "active" : ""}`}
            onClick={() => setActiveTab("unlock")}
          >
            <Zap size={14} />
            <span>Unlock</span>
          </button>
          <button
            type="button"
            className={`top-nav-tab ${activeTab === "classquiz" ? "active" : ""}`}
            onClick={() => setActiveTab("classquiz")}
          >
            <Radio size={14} />
            <span>Quiz Lớp</span>
          </button>
          <button
            type="button"
            className={`top-nav-tab ${activeTab === "homework" ? "active" : ""}`}
            onClick={() => setActiveTab("homework")}
          >
            <FileCode2 size={14} />
            <span>Bài Tập</span>
            <span className="sig-new-tag">NEW</span>
          </button>

          <span className="top-nav-divider" aria-hidden="true" />

          <button
            type="button"
            className={`top-nav-tab top-nav-tab-pttc1 ${activeTab === "pttc1" ? "active" : ""}`}
            onClick={() => setActiveTab("pttc1")}
            title="Unlock Session LMS PTIT"
          >
            <Zap size={14} className="pttc1-nav-icon" />
            <span>LMS PTIT</span>
            <span className="sig-new-tag is-emerald">NEW</span>
          </button>

          <span className="top-nav-divider" aria-hidden="true" />

          <button
            type="button"
            className={`top-nav-tab ${activeTab === "guide" ? "active" : ""}`}
            onClick={() => setActiveTab("guide")}
          >
            <BookOpen size={14} />
            <span>Hướng Dẫn</span>
            <span className="sig-new-tag">NEW</span>
          </button>
          <button
            type="button"
            className={`top-nav-tab ${activeTab === "settings" ? "active" : ""}`}
            onClick={() => setActiveTab("settings")}
          >
            <Settings size={14} />
            <span>Cài Đặt</span>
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
            className={`wn-topbar-btn ${hasUnseenWhatsNew ? "has-dot" : ""}`}
            onClick={() => setWhatsNewOpen(true)}
            title="Xem các tính năng mới nhất (v2.3)"
          >
            <Sparkles size={12} aria-hidden="true" />
            <span>Mới</span>
            {hasUnseenWhatsNew && <span className="wn-topbar-dot" aria-hidden="true" />}
          </button>
          <button
            type="button"
            className="btn btn-xs"
            onClick={() => setGlobalSearchOpen(true)}
            aria-label="Tìm nhanh khóa học, buổi học, bài học (Ctrl + K)"
            title="Tìm nhanh khóa học, buổi học, bài học (Ctrl + K)"
            style={{ padding: "4px 7px" }}
          >
            <Search size={13} aria-hidden="true" />
          </button>
          <a
            href="https://www.facebook.com/nguyen.tan.phong.546333"
            target="_blank"
            rel="noreferrer"
            className="btn btn-xs support-topbar-btn"
            aria-label="Hỗ trợ và góp ý qua Facebook"
            title="Hỗ trợ & báo lỗi qua Facebook — Những góp ý của bạn rất cần thiết cho sự phát triển web !"
            style={{ padding: "4px 7px" }}
          >
            <MessageCircleHeart size={13} aria-hidden="true" />
          </a>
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
              {lastAiProviderLabel || "AI Ready"}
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

        const activeSingleSession = unlockRun.sessionId
          ? sessions.find((s) => s.id === unlockRun.sessionId)
          : null;
        const singleLessonPct =
          activeSingleSession && activeSingleSession.totalLessons > 0
            ? Math.round((activeSingleSession.completedLessons / activeSingleSession.totalLessons) * 100)
            : unlockRun.totalLessons > 0
              ? Math.round((unlockRun.currentIndex / unlockRun.totalLessons) * 100)
              : 0;
        const singleStepPct =
          unlockRun.totalLessons > 0
            ? Math.min(95, Math.round((unlockRun.succeeded / Math.max(1, unlockRun.totalLessons * 4)) * 100))
            : Math.min(95, unlockRun.succeeded * 5);

        const activeCourseSess = courseSyncRun.currentSessionId
          ? sessions.find((s) => s.id === courseSyncRun.currentSessionId)
          : null;
        const partialSessFrac =
          activeCourseSess && activeCourseSess.totalLessons > 0
            ? activeCourseSess.completedLessons / activeCourseSess.totalLessons
            : 0;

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
                Math.max(
                  courseSyncRun.succeeded > 0 ? 5 : 0,
                  Math.round(
                    ((courseSyncRun.completedTotal +
                      courseSyncRun.sessionsCompletedNow +
                      partialSessFrac) /
                      courseSyncRun.totalSessions) *
                    100
                  )
                )
              )
              : 15
            : Math.min(99, Math.max(singleLessonPct, singleStepPct, unlockRun.succeeded > 0 ? 5 : 0));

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
          role="alert"
          aria-live="assertive"
          className={`global-toast-banner toast-${toast.kind}`}
        >
          <div className="global-toast-icon">
            {toast.kind === "error" ? (
              <AlertTriangle size={20} />
            ) : toast.kind === "success" ? (
              <CheckCircle2 size={20} />
            ) : (
              <Info size={20} />
            )}
          </div>
          <div className="global-toast-body">
            <div className="global-toast-label">
              {toast.kind === "error"
                ? "CẢNH BÁO / LỖI"
                : toast.kind === "success"
                  ? "THÀNH CÔNG"
                  : "THÔNG BÁO"}
            </div>
            <div className="global-toast-text">{toast.text}</div>
          </div>
          <button
            type="button"
            className="global-toast-close"
            onClick={() => setToast(null)}
            aria-label="Đóng thông báo"
          >
            <X size={16} />
          </button>
        </div>
      )}

      {/* Main 2-Column Workspace */}
      {(() => {
        const isRikkeiGatedTab =
          activeTab === "unlock" ||
          activeTab === "classquiz" ||
          activeTab === "homework";
        const isRikkeiAuthed = Boolean(profile && config.accessToken.trim());
        const showSidebar = isRikkeiGatedTab && isRikkeiAuthed;

        return (
          <div className={`clean-body ${!showSidebar ? "full-width" : sidebarCollapsed ? "sidebar-collapsed" : ""}`}>
            {showSidebar && (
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
              {isRikkeiGatedTab && !isRikkeiAuthed && (
                <div
                  style={{
                    height: "100%",
                    display: "flex",
                    flexDirection: "column",
                    alignItems: "center",
                    justifyContent: "center",
                    gap: 16,
                    padding: 24,
                  }}
                >
                  <div
                    className="auth-gate-card spatial-card"
                  >
                    <div className="auth-gate-icon">
                      <ShieldCheck size={28} />
                    </div>
                    <div className="auth-gate-title">VUI LÒNG ĐĂNG NHẬP</div>
                    <p className="auth-gate-desc">
                      Bạn chưa đăng nhập Token LMS Rikkei. Hãy kết nối token trong mục Cài Đặt để xem khóa học và sử dụng đầy đủ tính năng.
                    </p>
                    <div className="auth-gate-actions">
                      <button
                        type="button"
                        className="btn btn-primary"
                        onClick={() => setActiveTab("settings")}
                      >
                        <ShieldCheck size={15} /> Đăng nhập Token
                      </button>
                      <button
                        type="button"
                        className="btn"
                        onClick={() => setActiveTab("guide")}
                      >
                        <BookOpen size={15} /> Hướng Dẫn
                      </button>
                    </div>
                  </div>
                </div>
              )}

              {(activeTab === "home" || (isRikkeiAuthed && activeTab === "unlock")) && (
                <SessionWorkspace
                  forceHome={activeTab === "home"}
                  liveUserStats={liveUserStats}
                  todayClass={todayClass}
                  loadingTodayClass={loadingTodayClass}
                  onRefreshTodayClass={() => void handleLoadTodayClass()}
                  onJumpToCourseTab={(cid, targetTab) => {
                    handleSelectCourse(cid);
                    setActiveTab(targetTab);
                  }}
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
                      .slice(0, 5)
                      .map((c) => c.id);
                    if (activeIds.length >= 2) {
                      setSelectedMultiCourseIds(new Set(activeIds));
                      setActiveTab("unlock");
                      handleSelectCourse(activeIds[0]);
                      showToast("success", `Đang chạy song song ${activeIds.length} môn cùng lúc (chồng đồng hồ 3×)...`);
                      void handleStartMultiSync(activeIds);
                    }
                  }}
                  onOpenClassQuizTab={() => setActiveTab("classquiz")}
                  onOpenHomeworkTab={() => setActiveTab("homework")}
                  onOpenPttc1Tab={() => setActiveTab("pttc1")}
                  onOpenGuide={() => setActiveTab("guide")}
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
                  onStartMultiSync={() => void handleStartMultiSync()}
                  onAbortMultiSync={() => multiSyncAbortRef.current?.abort()}
                  onSyncAllFlashcards={handleSyncAllFlashcards}
                  syncingFlashcards={syncingFlashcards}
                  unlockRun={unlockRun}
                  liveLessonMap={liveLessonMap}
                  liveUnlockFeed={liveUnlockFeed}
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

              {activeTab === "pttc1" && (
                <Pttc1Workspace
                  aiConfig={aiConfig}
                  onTraces={appendTraces}
                  onToast={showToast}
                />
              )}

              {isRikkeiAuthed && activeTab === "classquiz" && (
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

              {isRikkeiAuthed && activeTab === "homework" && (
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
        );
      })()}

      {/* Slim Collapsible Footer Log (collapsed by default!) */}
      <LogDrawer
        logs={logs}
        onClearLogs={() => setLogs([])}
        isSyncRunning={anyUnlockRunning}
      />

      <WhatsNewModal
        open={whatsNewOpen}
        onClose={handleCloseWhatsNew}
        onNavigate={(tab) => setActiveTab(tab)}
      />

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
