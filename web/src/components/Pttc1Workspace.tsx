import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  BookOpen,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Circle,
  Clock,
  Copy,
  ExternalLink,
  Eye,
  EyeOff,
  FileText,
  FolderOpen,
  Info,
  KeyRound,
  Layers,
  Loader2,
  Lock,
  LogOut,
  MessageSquare,
  Play,
  RefreshCw,
  Save,
  Search,
  ShieldCheck,
  Square,
  Upload,
  UserCheck,
  Video,
  Zap,
} from "lucide-react";
import {
  fetchPttc1CourseStateApi,
  fetchPttc1CoursesApi,
  loadPttc1EnvApi,
  loginPttc1Api,
  savePttc1EnvApi,
  streamPttc1Unlock,
  togglePttc1ManualCompletionApi,
  verifyPttc1TokenApi,
  type Pttc1Config,
  type Pttc1CourseModule,
  type Pttc1CourseSection,
  type Pttc1CourseState,
  type Pttc1EnrolledCourse,
  type Pttc1UserProfile,
} from "../pttc1Api";
import type { AiConfig, ApiTraceEntry } from "../types";

const PTTC1_STORAGE_KEY = "pttc1_lms_unlocker_config_v1";
const PTTC1_USER_KEY = "pttc1_lms_last_user_v1";
const PTTC1_AUTO_RELOGIN_KEY = "pttc1_lms_auto_relogin_v1";
const MAX_RECOMMENDED_PARALLEL_SECTIONS = 4;

function readAutoReloginCreds(): { u: string; p: string } | null {
  try {
    const raw = localStorage.getItem(PTTC1_AUTO_RELOGIN_KEY);
    if (!raw) return null;
    const decoded = JSON.parse(decodeURIComponent(escape(atob(raw)))) as { u?: string; p?: string };
    if (decoded.u && decoded.p) return { u: decoded.u, p: decoded.p };
    return null;
  } catch {
    return null;
  }
}

function saveAutoReloginCreds(u: string, p: string): void {
  try {
    const encoded = btoa(unescape(encodeURIComponent(JSON.stringify({ u, p }))));
    localStorage.setItem(PTTC1_AUTO_RELOGIN_KEY, encoded);
  } catch {
    // ignore
  }
}

const DEFAULT_PTTC1_CONFIG: Pttc1Config = {
  moodleSession: "",
  moodleId: "",
  baseUrl: "https://lms.pttc1.edu.vn",
  delayMs: 0,
};

interface Pttc1WorkspaceProps {
  aiConfig?: AiConfig | null;
  onTraces?: (traces: ApiTraceEntry[]) => void;
  onToast?: (kind: "success" | "error" | "info", text: string) => void;
}

function readStoredConfig(): Pttc1Config {
  try {
    const raw = localStorage.getItem(PTTC1_STORAGE_KEY);
    if (!raw) return DEFAULT_PTTC1_CONFIG;
    return { ...DEFAULT_PTTC1_CONFIG, ...JSON.parse(raw) };
  } catch {
    return DEFAULT_PTTC1_CONFIG;
  }
}

function getModuleIcon(moduleType: string) {
  switch (moduleType) {
    case "videotime":
      return <Video size={14} style={{ color: "#38bdf8", flexShrink: 0 }} />;
    case "resource":
      return <FileText size={14} style={{ color: "#fbbf24", flexShrink: 0 }} />;
    case "folder":
      return <FolderOpen size={14} style={{ color: "#f59e0b", flexShrink: 0 }} />;
    case "forum":
      return <MessageSquare size={14} style={{ color: "#a78bfa", flexShrink: 0 }} />;
    default:
      return <BookOpen size={14} style={{ color: "#94a3b8", flexShrink: 0 }} />;
  }
}

/**
 * Estimates unlock duration in seconds based on live measured PTTC1 timings:
 * - Fast modules (videotime/resource/folder): ~0.45s each, 12 concurrent
 * - Forum (auto topic + reply): ~1.2s each, 6 concurrent
 * - Quiz (auto solve + review retry): ~2.5s each, 6 concurrent
 * - Wave scheduling: up to 4 sections simultaneously per wave
 */
function estimateUnlockSeconds(
  modules: Pttc1CourseModule[],
  opts: { turboParallel: boolean; autoForum: boolean; autoQuiz: boolean }
): number {
  const actionable = modules.filter(
    (m) => m.visible && m.userVisible && m.module !== "label" && m.isTrackedUser && !m.isOverallComplete
  );
  if (actionable.length === 0) return 0;

  let fastCount = 0;
  let forumCount = 0;
  let quizCount = 0;
  const sectionIds = new Set<number>();

  for (const m of actionable) {
    sectionIds.add(m.sectionId);
    if (m.module === "quiz") {
      if (opts.autoQuiz) quizCount += 1;
    } else if (m.module === "forum") {
      if (opts.autoForum) forumCount += 1;
      else fastCount += 1;
    } else {
      fastCount += 1;
    }
  }

  if (!opts.turboParallel) {
    return Math.max(1, Math.ceil(fastCount * 0.65 + forumCount * 1.4 + quizCount * 2.8 + 0.8));
  }

  const waves = Math.max(1, Math.ceil(sectionIds.size / MAX_RECOMMENDED_PARALLEL_SECTIONS));
  const fastTime = fastCount > 0 ? Math.ceil(fastCount / 12) * 0.55 : 0;
  const aiTime =
    forumCount + quizCount > 0
      ? Math.ceil((forumCount * 1.2 + quizCount * 2.4) / Math.min(6, Math.max(1, forumCount + quizCount)))
      : 0;
  const perWaveOverhead = waves * 0.6 + Math.max(fastTime, aiTime) * (waves > 1 ? 0.9 : 1);
  return Math.max(1, Math.ceil(perWaveOverhead + 0.8));
}

function formatDurationShort(sec: number): string {
  const s = Math.max(0, Math.round(sec));
  if (s < 60) return `~${s} giây`;
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return rem > 0 ? `~${m}p ${rem}s` : `~${m} phút`;
}

function formatFinishClock(secFromNow: number): string {
  const d = new Date(Date.now() + Math.max(0, secFromNow) * 1000);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}:${String(d.getSeconds()).padStart(2, "0")}`;
}

export function Pttc1Workspace({ aiConfig, onTraces, onToast }: Pttc1WorkspaceProps) {
  const [config, setConfig] = useState<Pttc1Config>(() => readStoredConfig());
  const [authMode, setAuthMode] = useState<"token" | "login">(() =>
    readStoredConfig().moodleSession.trim() ? "token" : "login"
  );
  const [loginUser, setLoginUser] = useState(() => {
    try {
      return localStorage.getItem(PTTC1_USER_KEY) || "";
    } catch {
      return "";
    }
  });
  const [loginPass, setLoginPass] = useState("");
  const [rememberAutoRelogin, setRememberAutoRelogin] = useState(() => Boolean(readAutoReloginCreds()));
  const [loggingIn, setLoggingIn] = useState(false);
  const [showToken, setShowToken] = useState(false);
  const [showAuthForm, setShowAuthForm] = useState(false);
  const [showAdvanced, setShowAdvanced] = useState(false);

  const [profile, setProfile] = useState<Pttc1UserProfile | null>(null);
  const [verifying, setVerifying] = useState(false);
  const [envLoading, setEnvLoading] = useState(false);

  const [classification, setClassification] = useState<"inprogress" | "all" | "past">("inprogress");
  const [courses, setCourses] = useState<Pttc1EnrolledCourse[]>([]);
  const [loadingCourses, setLoadingCourses] = useState(false);
  const [courseSearch, setCourseSearch] = useState("");

  const [selectedCourseId, setSelectedCourseId] = useState<number | null>(null);
  const [courseState, setCourseState] = useState<Pttc1CourseState | null>(null);
  const [loadingState, setLoadingState] = useState(false);

  // Declutter & navigation controls for large courses with many chapters
  const [collapsedSections, setCollapsedSections] = useState<Record<number, boolean>>({});
  const [selectedSectionIds, setSelectedSectionIds] = useState<Set<number>>(new Set());
  const [moduleFilter, setModuleFilter] = useState<"incomplete" | "all" | "videotime" | "quiz">("incomplete");
  const [hideCompletedSections, setHideCompletedSections] = useState(true);
  const [contentSearch, setContentSearch] = useState("");

  // Unlock options (prioritize speed by default)
  const [turboParallel, setTurboParallel] = useState(true);
  const [autoForum, setAutoForum] = useState(true);
  const [autoQuiz, setAutoQuiz] = useState(true);
  const [forceUnlock, setForceUnlock] = useState(false);

  // Unlock running & live ETA timer state
  const [unlockRunning, setUnlockRunning] = useState(false);
  const [activeCmId, setActiveCmId] = useState<number | null>(null);
  const [runStartedAtMs, setRunStartedAtMs] = useState<number | null>(null);
  const [estimatedRunSec, setEstimatedRunSec] = useState<number>(0);
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const [progress, setProgress] = useState({
    current: 0,
    total: 0,
    label: "",
    succeeded: 0,
    failed: 0,
    newlyCompleted: 0,
    lastDurationSec: null as number | null,
  });
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    try {
      localStorage.setItem(PTTC1_STORAGE_KEY, JSON.stringify(config));
    } catch {
      // ignore storage quota errors
    }
  }, [config]);

  // Auto-sync token across browser tabs of the same user
  useEffect(() => {
    const onStorage = (e: StorageEvent) => {
      if (e.key === PTTC1_STORAGE_KEY && e.newValue) {
        try {
          const parsed = JSON.parse(e.newValue) as Partial<Pttc1Config>;
          setConfig((prev) => ({ ...prev, ...parsed }));
        } catch {
          // ignore
        }
      }
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);

  // Tick live timer every 500ms while unlock is running
  useEffect(() => {
    if (!unlockRunning) return;
    const t = setInterval(() => setNowMs(Date.now()), 500);
    return () => clearInterval(t);
  }, [unlockRunning]);

  const isLocalHost =
    typeof window !== "undefined" &&
    (window.location.hostname === "localhost" || window.location.hostname === "127.0.0.1");

  const applySmartCollapse = useCallback((state: Pttc1CourseState) => {
    const nextCollapsed: Record<number, boolean> = {};
    let openedFirstIncomplete = false;
    for (const sec of state.sections) {
      const tracked = sec.modules.filter((m) => m.isTrackedUser && m.module !== "label");
      const incomplete = tracked.filter((m) => !m.isOverallComplete);
      if (incomplete.length > 0 && !openedFirstIncomplete) {
        nextCollapsed[sec.id] = false; // Expand ONLY the first incomplete chapter
        openedFirstIncomplete = true;
      } else {
        nextCollapsed[sec.id] = true; // Auto-collapse completed & remaining chapters to prevent clutter
      }
    }
    setCollapsedSections(nextCollapsed);
  }, []);

  const loadCourses = useCallback(
    async (cfg: Pttc1Config, cls: "inprogress" | "all" | "past") => {
      if (!cfg.moodleSession.trim()) return;
      setLoadingCourses(true);
      try {
        const res = await fetchPttc1CoursesApi(cfg, cls);
        if (res.trace) onTraces?.([res.trace]);
        if (res.ok && res.courses) {
          setCourses(res.courses);
        } else {
          onToast?.("error", res.error || "Không thể tải danh sách khóa học.");
        }
      } catch (err) {
        onToast?.("error", err instanceof Error ? err.message : String(err));
      } finally {
        setLoadingCourses(false);
      }
    },
    [onToast, onTraces]
  );

  const handleLogoutClear = () => {
    setProfile(null);
    setCourses([]);
    setSelectedCourseId(null);
    setCourseState(null);
    setSelectedSectionIds(new Set());
    setLoginUser("");
    setLoginPass("");
    setRememberAutoRelogin(false);
    setConfig(DEFAULT_PTTC1_CONFIG);
    try {
      localStorage.removeItem(PTTC1_STORAGE_KEY);
      localStorage.removeItem(PTTC1_USER_KEY);
      localStorage.removeItem(PTTC1_AUTO_RELOGIN_KEY);
    } catch {
      // ignore
    }
    onToast?.("info", "Đã xóa sạch phiên & thông tin cục bộ trên trình duyệt này.");
  };

  const handleVerifyAndLoad = useCallback(
    async (overrideCfg?: Pttc1Config, silent = false) => {
      const targetCfg = overrideCfg ?? config;
      if (!targetCfg.moodleSession.trim()) {
        if (!silent) onToast?.("error", "Vui lòng dán cookie MoodleSession trước khi kết nối.");
        return;
      }
      setVerifying(true);
      try {
        const res = await verifyPttc1TokenApi(targetCfg);
        if (res.trace) onTraces?.([res.trace]);
        if (res.ok && res.profile) {
          setProfile(res.profile);
          if (!silent) onToast?.("success", `Đã kết nối PTTC1 LMS (${res.profile.maskedName})`);
          await loadCourses(targetCfg, classification);
        } else {
          // Silent Auto Re-login if user opted in locally and session expired!
          const savedCreds = readAutoReloginCreds();
          if (savedCreds) {
            const relogin = await loginPttc1Api(savedCreds.u, savedCreds.p, targetCfg.baseUrl);
            if (relogin.ok && relogin.moodleSession && relogin.profile) {
              const refreshedCfg: Pttc1Config = { ...targetCfg, moodleSession: relogin.moodleSession };
              setConfig(refreshedCfg);
              setProfile(relogin.profile);
              onToast?.("success", `Đã tự gia hạn phiên mới (${relogin.profile.maskedName})`);
              await loadCourses(refreshedCfg, classification);
              return;
            }
          }
          setProfile(null);
          if (!silent) {
            onToast?.("error", res.error || "Token MoodleSession không hợp lệ hoặc đã hết hạn.");
          }
        }
      } catch (err) {
        setProfile(null);
        if (!silent) onToast?.("error", err instanceof Error ? err.message : String(err));
      } finally {
        setVerifying(false);
      }
    },
    [classification, config, loadCourses, onToast, onTraces]
  );

  // Auto-connect on mount (from Extension URL hash #pttc1_token=... OR saved localStorage session)
  const autoConnectedRef = useRef(false);
  useEffect(() => {
    if (autoConnectedRef.current) return;
    autoConnectedRef.current = true;

    if (typeof window !== "undefined" && window.location.hash.includes("pttc1_token=")) {
      const m = window.location.hash.match(/pttc1_token=([^&]+)/);
      if (m && m[1]) {
        const extToken = decodeURIComponent(m[1]).trim();
        // Immediately clean token from URL bar / browser history
        window.history.replaceState(null, "", window.location.pathname + window.location.search);
        if (extToken) {
          const nextCfg: Pttc1Config = { ...config, moodleSession: extToken };
          setConfig(nextCfg);
          setAuthMode("token");
          void handleVerifyAndLoad(nextCfg, false);
          return;
        }
      }
    }

    if (config.moodleSession.trim()) {
      void handleVerifyAndLoad(config, true);
    }
  }, [config, handleVerifyAndLoad]);

  // Live auto-connect when Dual-LMS 1-Click Extension pushes a fresh PTIT session into an already-open tab
  useEffect(() => {
    const onDualSynced = (ev: Event) => {
      const detail = (ev as CustomEvent<{ moodleSession?: string }>).detail;
      const nextSession = detail?.moodleSession?.trim();
      if (!nextSession) return;
      setConfig((prev) => {
        const nextCfg: Pttc1Config = { ...prev, moodleSession: nextSession };
        void handleVerifyAndLoad(nextCfg, false);
        return nextCfg;
      });
    };
    window.addEventListener("pttc1-token-synced", onDualSynced);
    return () => window.removeEventListener("pttc1-token-synced", onDualSynced);
  }, [handleVerifyAndLoad]);

  const handleLoginWithCredentials = async () => {
    if (!loginUser.trim() || !loginPass) {
      onToast?.("error", "Vui lòng nhập đầy đủ tài khoản và mật khẩu PTTC1.");
      return;
    }
    setLoggingIn(true);
    try {
      const res = await loginPttc1Api(loginUser.trim(), loginPass, config.baseUrl);
      if (res.trace) onTraces?.([res.trace]);
      if (res.ok && res.moodleSession && res.profile) {
        try {
          localStorage.setItem(PTTC1_USER_KEY, loginUser.trim());
        } catch {
          // ignore
        }
        if (rememberAutoRelogin) {
          saveAutoReloginCreds(loginUser.trim(), loginPass);
        } else {
          try {
            localStorage.removeItem(PTTC1_AUTO_RELOGIN_KEY);
          } catch {
            // ignore
          }
        }
        const nextCfg: Pttc1Config = { ...config, moodleSession: res.moodleSession };
        setConfig(nextCfg);
        setProfile(res.profile);
        setLoginPass("");
        setShowAuthForm(false);
        onToast?.("success", `Đã đăng nhập & lấy token (${res.profile.maskedName})`);
        await loadCourses(nextCfg, classification);
      } else {
        onToast?.("error", res.error || "Đăng nhập PTTC1 thất bại.");
      }
    } catch (err) {
      onToast?.("error", err instanceof Error ? err.message : String(err));
    } finally {
      setLoggingIn(false);
    }
  };

  const handleLoadFromEnv = async () => {
    setEnvLoading(true);
    try {
      const res = await loadPttc1EnvApi();
      if (res.ok && res.moodleSession) {
        const nextCfg: Pttc1Config = {
          ...config,
          moodleSession: res.moodleSession,
          moodleId: res.moodleId ?? config.moodleId,
        };
        setConfig(nextCfg);
        await handleVerifyAndLoad(nextCfg);
      } else {
        onToast?.("info", "Không tìm thấy MoodleSession trong .env local.");
      }
    } catch (err) {
      onToast?.("error", err instanceof Error ? err.message : String(err));
    } finally {
      setEnvLoading(false);
    }
  };

  const handleSaveToEnv = async () => {
    if (!config.moodleSession.trim()) {
      onToast?.("error", "Chưa có MoodleSession để lưu.");
      return;
    }
    setEnvLoading(true);
    try {
      const res = await savePttc1EnvApi(config.moodleSession, config.moodleId);
      if (res.ok) {
        onToast?.("success", "Đã lưu token vào .env local!");
      } else {
        onToast?.("error", res.error || "Lưu .env thất bại.");
      }
    } catch (err) {
      onToast?.("error", err instanceof Error ? err.message : String(err));
    } finally {
      setEnvLoading(false);
    }
  };

  const handleCopySyncCode = async () => {
    if (!config.moodleSession.trim()) {
      onToast?.("error", "Chưa có MoodleSession token để xuất mã đồng bộ.");
      return;
    }
    try {
      const payload = JSON.stringify({
        s: config.moodleSession.trim(),
        i: config.moodleId.trim() || undefined,
        b: config.baseUrl.trim() || "https://lms.pttc1.edu.vn",
      });
      const code = `PTTC1SYNC:${btoa(unescape(encodeURIComponent(payload)))}`;
      await navigator.clipboard.writeText(code);
      onToast?.("success", "Đã copy mã đồng bộ PTTC1SYNC! Dán mã này vào ô Token trên thiết bị khác.");
    } catch {
      onToast?.("error", "Không thể copy vào clipboard.");
    }
  };

  const handleSmartTokenChange = (rawValue: string) => {
    const trimmed = rawValue.trim();
    if (trimmed.startsWith("PTTC1SYNC:")) {
      try {
        const b64 = trimmed.slice("PTTC1SYNC:".length).trim();
        const json = decodeURIComponent(escape(atob(b64)));
        const parsed = JSON.parse(json) as { s?: string; i?: string; b?: string };
        if (parsed.s) {
          const nextCfg: Pttc1Config = {
            ...config,
            moodleSession: parsed.s,
            moodleId: parsed.i ?? config.moodleId,
            baseUrl: parsed.b ?? config.baseUrl,
          };
          setConfig(nextCfg);
          void handleVerifyAndLoad(nextCfg);
          return;
        }
      } catch {
        onToast?.("error", "Mã PTTC1SYNC không hợp lệ.");
      }
    }
    setConfig((c) => ({ ...c, moodleSession: rawValue }));
  };

  const handleSelectCourse = useCallback(
    async (courseId: number) => {
      setSelectedCourseId(courseId);
      setSelectedSectionIds(new Set());
      setContentSearch("");
      setLoadingState(true);
      try {
        const res = await fetchPttc1CourseStateApi(config, courseId);
        if (res.trace) onTraces?.([res.trace]);
        if (res.ok && res.state) {
          setCourseState(res.state);
          applySmartCollapse(res.state);
        } else {
          onToast?.("error", res.error || "Không thể tải chi tiết khóa học.");
        }
      } catch (err) {
        onToast?.("error", err instanceof Error ? err.message : String(err));
      } finally {
        setLoadingState(false);
      }
    },
    [applySmartCollapse, config, onToast, onTraces]
  );

  const syncCourseCardProgress = useCallback(
    (courseId: number, completed: number, tracked: number) => {
      setCourses((prev) =>
        prev.map((c) => {
          if (c.id !== courseId) return c;
          const total = Math.max(c.totalActivities ?? 0, tracked, completed);
          const pct = total > 0 ? Math.min(100, Math.round((completed / total) * 100)) : c.progressPercent ?? 0;
          return {
            ...c,
            hasProgress: true,
            progressPercent: pct,
            completedActivities: completed,
            totalActivities: total,
            activityProgressText: `${completed} trong ${total} hoạt động đã hoàn thành`,
          };
        })
      );
    },
    []
  );
  const handleRunUnlock = async (opts: {
    mode: "module" | "section" | "sections" | "course";
    cmId?: number;
    sectionId?: number;
    sectionIds?: number[];
    label: string;
    etaSec: number;
  }) => {
    if (!selectedCourseId || unlockRunning) return;
    const controller = new AbortController();
    abortRef.current = controller;
    setUnlockRunning(true);
    setActiveCmId(opts.cmId ?? null);
    setRunStartedAtMs(Date.now());
    setNowMs(Date.now());
    setEstimatedRunSec(Math.max(1, opts.etaSec));
    setProgress({
      current: 0,
      total: 0,
      label: `Khởi chạy: ${opts.label}...`,
      succeeded: 0,
      failed: 0,
      newlyCompleted: 0,
      lastDurationSec: null,
    });

    try {
      await streamPttc1Unlock(
        config,
        {
          courseId: selectedCourseId,
          courseName: selectedCourse?.fullname,
          mode: opts.mode,
          cmId: opts.cmId,
          sectionId: opts.sectionId,
          sectionIds: opts.sectionIds,
          force: opts.mode === "module" ? true : forceUnlock,
          turboParallel,
          autoForum,
          autoQuiz,
          useVideoTimePro: false,
          tryManualFallback: false,
          aiConfig: aiConfig ?? null,
        },
        (ev) => {
          if (ev.trace) onTraces?.([ev.trace]);
          if (ev.type === "state" && ev.state) {
            setCourseState(ev.state);
            syncCourseCardProgress(
              selectedCourseId,
              ev.state.completionSummary.completedModules,
              ev.state.completionSummary.trackedModules
            );
          } else if (ev.type === "plan") {
            setProgress((p) => ({
              ...p,
              total: ev.total ?? p.total,
              label: ev.message ?? p.label,
            }));
          } else if (ev.type === "status" && ev.message) {
            setProgress((p) => ({ ...p, label: ev.message ?? p.label }));
          } else if (ev.type === "module-start") {
            setActiveCmId(ev.cmId ?? null);
            setProgress((p) => ({
              ...p,
              current: Math.max(p.current, ev.index ?? p.current),
              total: ev.total ?? p.total,
              label: `[${ev.module}] ${ev.name}`,
            }));
          } else if (ev.type === "module-done") {
            setProgress((p) => ({
              ...p,
              current: ev.index ?? p.current + 1,
              succeeded: p.succeeded + (ev.ok ? 1 : 0),
              failed: p.failed + (!ev.ok && !ev.skipped ? 1 : 0),
            }));
            // Live optimistic update so both the chapter badge AND left sidebar % tick up in real time!
            if (ev.ok && !ev.skipped && ev.cmId) {
              const doneCmId = ev.cmId;
              setCourseState((prev) => {
                if (!prev) return prev;
                let newlyMarked = false;
                const nextModules = prev.modules.map((m) => {
                  if (m.id === doneCmId && !m.isOverallComplete) {
                    newlyMarked = true;
                    return { ...m, isOverallComplete: true, completionState: 1 };
                  }
                  return m;
                });
                if (!newlyMarked) return prev;
                const nextSections = prev.sections.map((s) => ({
                  ...s,
                  modules: s.modules.map((m) =>
                    m.id === doneCmId ? { ...m, isOverallComplete: true, completionState: 1 } : m
                  ),
                }));
                const completedModules = prev.completionSummary.completedModules + 1;
                const trackedModules = prev.completionSummary.trackedModules;
                syncCourseCardProgress(selectedCourseId, completedModules, trackedModules);
                return {
                  ...prev,
                  modules: nextModules,
                  sections: nextSections,
                  completionSummary: {
                    ...prev.completionSummary,
                    completedModules,
                    incompleteModules: Math.max(0, trackedModules - completedModules),
                    completionPercent:
                      trackedModules > 0
                        ? Math.min(100, Math.round((completedModules / trackedModules) * 100))
                        : prev.completionSummary.completionPercent,
                  },
                };
              });
            }
          } else if (ev.type === "done") {
            if (ev.state) {
              setCourseState(ev.state);
              applySmartCollapse(ev.state);
              syncCourseCardProgress(
                selectedCourseId,
                ev.state.completionSummary.completedModules,
                ev.state.completionSummary.trackedModules
              );
            }
            const newly = ev.newlyCompleted ?? 0;
            const sec = Number(((ev.durationMs ?? 0) / 1000).toFixed(1));
            setProgress((p) => {
              const finalTotal = ev.total ?? p.total;
              return {
                ...p,
                current: ev.aborted ? p.current : finalTotal,
                total: finalTotal,
                newlyCompleted: newly,
                lastDurationSec: sec,
                label: ev.aborted
                  ? `Đã dừng sau ${sec}s.`
                  : `Hoàn tất trong ${sec}s · +${newly} mục mới hoàn thành`,
              };
            });
            if (!ev.aborted) {
              onToast?.(
                "success",
                `Unlock xong trong ${sec}s! +${newly} mục được Moodle xác nhận hoàn thành.`
              );
            }
          }
        },
        controller.signal
      );

      if (profile) {
        await loadCourses(config, classification);
      }
    } catch (err) {
      const isAbort = err instanceof DOMException && err.name === "AbortError";
      if (!isAbort) {
        onToast?.("error", err instanceof Error ? err.message : String(err));
      }
    } finally {
      setUnlockRunning(false);
      setActiveCmId(null);
      setRunStartedAtMs(null);
      abortRef.current = null;
    }
  };

  const handleManualToggle = async (mod: Pttc1CourseModule) => {
    if (!selectedCourseId || unlockRunning) return;
    try {
      const nextCompleted = !mod.isOverallComplete;
      const res = await togglePttc1ManualCompletionApi(
        config,
        selectedCourseId,
        mod.id,
        nextCompleted
      );
      if (res.trace) onTraces?.([res.trace]);
      if (res.ok) {
        await handleSelectCourse(selectedCourseId);
      } else {
        onToast?.("error", res.error || "Mục này không hỗ trợ đánh dấu thủ công.");
      }
    } catch (err) {
      onToast?.("error", err instanceof Error ? err.message : String(err));
    }
  };

  const filteredCourses = useMemo(() => {
    const q = courseSearch.trim().toLowerCase();
    if (!q) return courses;
    return courses.filter(
      (c) =>
        c.fullname.toLowerCase().includes(q) ||
        c.shortname.toLowerCase().includes(q) ||
        c.category.toLowerCase().includes(q)
    );
  }, [courses, courseSearch]);

  const selectedCourse = useMemo(
    () => courses.find((c) => c.id === selectedCourseId) ?? null,
    [courses, selectedCourseId]
  );

  // Derived section metrics & decluttered view (including locked prerequisite chapters!)
  const sectionStats = useMemo(() => {
    if (!courseState) {
      return {
        completedSections: 0,
        lockedSectionsCount: 0,
        incompleteSections: [] as Pttc1CourseSection[],
      };
    }
    let completedSections = 0;
    let lockedSectionsCount = 0;
    const incompleteSections: Pttc1CourseSection[] = [];
    for (const sec of courseState.sections) {
      const tracked = sec.modules.filter((m) => m.isTrackedUser && m.module !== "label");
      if (sec.hasRestrictions && sec.modules.length === 0) {
        lockedSectionsCount += 1;
        continue;
      }
      if (tracked.length === 0) continue;
      const done = tracked.filter((m) => m.isOverallComplete).length;
      if (done === tracked.length) completedSections += 1;
      else incompleteSections.push(sec);
    }
    return { completedSections, lockedSectionsCount, incompleteSections };
  }, [courseState]);

  const etaOpts = useMemo(
    () => ({ turboParallel, autoForum, autoQuiz }),
    [turboParallel, autoForum, autoQuiz]
  );

  const courseEtaSec = useMemo(
    () => (courseState ? estimateUnlockSeconds(courseState.modules, etaOpts) : 0),
    [courseState, etaOpts]
  );

  const selectedSectionsEtaSec = useMemo(() => {
    if (!courseState || selectedSectionIds.size === 0) return 0;
    const mods = courseState.sections
      .filter((s) => selectedSectionIds.has(s.id))
      .flatMap((s) => s.modules);
    return estimateUnlockSeconds(mods, etaOpts);
  }, [courseState, etaOpts, selectedSectionIds]);

  const handleQuickPickTop4Incomplete = () => {
    const top4 = sectionStats.incompleteSections
      .slice(0, MAX_RECOMMENDED_PARALLEL_SECTIONS)
      .map((s) => s.id);
    if (top4.length === 0) {
      onToast?.("info", "Tất cả các chương đều đã hoàn thành!");
      return;
    }
    setSelectedSectionIds(new Set(top4));
    onToast?.("info", `Đã chọn nhanh ${top4.length} chương chưa xong (mức song song tối ưu).`);
  };

  const handleSelectAllIncomplete = () => {
    const allIds = sectionStats.incompleteSections.map((s) => s.id);
    if (allIds.length === 0) {
      onToast?.("info", "Không còn chương mở nào chưa hoàn thành.");
      return;
    }
    if (selectedSectionIds.size === allIds.length) {
      setSelectedSectionIds(new Set());
    } else {
      setSelectedSectionIds(new Set(allIds));
    }
  };

  const handleExpandAll = (expand: boolean) => {
    if (!courseState) return;
    const map: Record<number, boolean> = {};
    for (const s of courseState.sections) map[s.id] = !expand;
    setCollapsedSections(map);
  };

  const pctProgress =
    progress.total > 0 ? Math.min(100, Math.round((progress.current / progress.total) * 100)) : 0;
  const elapsedSec = runStartedAtMs ? Math.max(0, (nowMs - runStartedAtMs) / 1000) : 0;
  const remainingEtaSec = Math.max(1, Math.ceil(estimatedRunSec - elapsedSec));

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 14, padding: "14px 16px 24px", height: "100%", overflow: "auto" }}>
      {/* Header + Collapsible Token Connection Bar */}
      <div className="pttc1-surface-card pttc1-header-card spatial-card">
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, flexWrap: "wrap" }}>
          <div style={{ display: "flex", alignItems: "center", gap: 11 }}>
            <div className="pttc1-brand-badge">
              <Layers size={18} />
            </div>
            <div>
              <div style={{ fontWeight: 700, fontSize: 15, display: "flex", alignItems: "center", gap: 8, color: "#f8fafc" }}>
                LMS PTIT Session Unlocker
                <span className="badge badge-success" style={{ fontSize: 10.5 }}>
                  Ẩn danh · Stateless
                </span>
              </div>
              <div style={{ fontSize: 12, color: "#94a3b8" }}>
                Token chỉ lưu cục bộ trên trình duyệt · Tự che danh tính &amp; lọc IP gốc
              </div>
            </div>
          </div>

          <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
            {profile ? (
              <>
                <span className="badge badge-success" style={{ padding: "5px 10px", fontSize: 12 }} title="Thông tin cá nhân đã được ẩn tự động">
                  <UserCheck size={13} />
                  {profile.maskedName} {profile.maskedUsername ? `(${profile.maskedUsername})` : ""}
                </span>
                <button
                  type="button"
                  className="btn btn-xs"
                  onClick={() => setShowAuthForm((v) => !v)}
                >
                  <KeyRound size={12} /> {showAuthForm ? "Thu gọn" : "Đổi token"}
                </button>
              </>
            ) : (
              <span className="badge" style={{ color: "#94a3b8", fontSize: 11.5 }}>
                Chưa kết nối
              </span>
            )}
            <button
              type="button"
              className="btn btn-xs"
              onClick={handleCopySyncCode}
              disabled={!config.moodleSession.trim()}
              title="Copy mã PTTC1SYNC để đồng bộ token sang điện thoại hoặc máy tính khác"
            >
              <Copy size={12} /> Đồng bộ
            </button>
            {isLocalHost && (
              <>
                <button type="button" className="btn btn-xs" onClick={handleLoadFromEnv} disabled={envLoading || verifying}>
                  <Upload size={12} /> .env
                </button>
                <button type="button" className="btn btn-xs" onClick={handleSaveToEnv} disabled={envLoading || !config.moodleSession.trim()}>
                  <Save size={12} /> Lưu
                </button>
              </>
            )}
            {(profile || config.moodleSession.trim()) && (
              <button
                type="button"
                className="btn btn-xs"
                onClick={handleLogoutClear}
                title="Đăng xuất và xóa sạch token khỏi trình duyệt"
              >
                <LogOut size={12} /> Xóa phiên
              </button>
            )}
            <button
              type="button"
              className="btn btn-xs btn-ghost"
              onClick={() => setShowAdvanced((v) => !v)}
            >
              {showAdvanced ? "Ẩn nâng cao" : "Nâng cao"}
            </button>
          </div>
        </div>

        {/* Auth Mode Switcher + Input Row (auto-collapses once connected to reclaim 130px!) */}
        {(!profile || showAuthForm) && (
          <div style={{ display: "flex", flexDirection: "column", gap: 10, paddingTop: 10, borderTop: "1px solid rgba(148, 163, 184, 0.14)" }}>
            <div className="pttc1-segmented">
              <button
                type="button"
                className={`pttc1-seg-btn ${authMode === "login" ? "active" : ""}`}
                onClick={() => setAuthMode("login")}
              >
                Đăng nhập TK / MK lấy Token
              </button>
              <button
                type="button"
                className={`pttc1-seg-btn ${authMode === "token" ? "active" : ""}`}
                onClick={() => setAuthMode("token")}
              >
                Dán MoodleSession / Mã PTTC1SYNC
              </button>
            </div>

            {authMode === "token" ? (
              <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap", maxWidth: 740 }}>
                <div style={{ position: "relative", flex: "1 1 320px" }}>
                  <KeyRound
                    size={14}
                    style={{
                      position: "absolute",
                      left: 10,
                      top: "50%",
                      transform: "translateY(-50%)",
                      color: "var(--text-muted)",
                    }}
                  />
                  <input
                    type={showToken ? "text" : "password"}
                    className="input mono"
                    style={{ paddingLeft: 32, paddingRight: 64, width: "100%" }}
                    placeholder="Dán MoodleSession, chuỗi Cookie, hoặc mã PTTC1SYNC:..."
                    value={config.moodleSession}
                    onChange={(e) => handleSmartTokenChange(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") handleVerifyAndLoad();
                    }}
                  />
                  <button
                    type="button"
                    className="btn btn-xs btn-ghost"
                    style={{ position: "absolute", right: 6, top: "50%", transform: "translateY(-50%)" }}
                    onClick={() => setShowToken((v) => !v)}
                  >
                    {showToken ? "Ẩn" : "Hiện"}
                  </button>
                </div>

                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={() => handleVerifyAndLoad()}
                  disabled={verifying || !config.moodleSession.trim()}
                >
                  {verifying ? <Loader2 size={14} className="spin" /> : <ShieldCheck size={14} />}
                  Kết nối &amp; Tải Khóa Học
                </button>
              </div>
            ) : (
              <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap", maxWidth: 740 }}>
                  <input
                    type="text"
                    className="input"
                    style={{ flex: "1 1 180px" }}
                    placeholder="Tài khoản (VD: b25dtcn120)"
                    value={loginUser}
                    onChange={(e) => setLoginUser(e.target.value)}
                  />
                  <input
                    type="password"
                    className="input"
                    style={{ flex: "1 1 180px" }}
                    placeholder="Mật khẩu"
                    value={loginPass}
                    onChange={(e) => setLoginPass(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") handleLoginWithCredentials();
                    }}
                  />
                  <button
                    type="button"
                    className="btn btn-primary"
                    onClick={handleLoginWithCredentials}
                    disabled={loggingIn || !loginUser.trim() || !loginPass}
                  >
                    {loggingIn ? <Loader2 size={14} className="spin" /> : <ShieldCheck size={14} />}
                    Đăng nhập &amp; Lấy Token
                  </button>
                </div>

                <div className="pttc1-trust-strip">
                  <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                    <ShieldCheck size={13} style={{ color: "#34d399", flexShrink: 0 }} />
                    <span>
                      <strong>Cam kết bảo mật:</strong> Web <strong>không lưu TK/MK hay Token trên máy chủ</strong> (100% Stateless). Có thể dùng tab <strong>Dán MoodleSession</strong> hoặc{" "}
                      <a
                        href="/downloads/tinh-hoa-rikkei-dual-extension.zip"
                        download="tinh-hoa-rikkei-dual-extension.zip"
                        style={{ color: "#6ee7b7", textDecoration: "underline", fontWeight: 700 }}
                      >
                        Tải Extension 1-Click (.zip)
                      </a>{" "}
                      nếu bạn không muốn nhập mật khẩu.
                    </span>
                  </span>
                  <label style={{ display: "inline-flex", alignItems: "center", gap: 5, cursor: "pointer", color: "#e2e8f0", flexShrink: 0 }}>
                    <input
                      type="checkbox"
                      checked={rememberAutoRelogin}
                      onChange={(e) => {
                        setRememberAutoRelogin(e.target.checked);
                        if (!e.target.checked) {
                          try {
                            localStorage.removeItem(PTTC1_AUTO_RELOGIN_KEY);
                          } catch {}
                        }
                      }}
                    />
                    Tự gia hạn token trên máy này
                  </label>
                </div>
              </div>
            )}
          </div>
        )}

        {showAdvanced && (
          <div
            style={{
              display: "grid",
              gridTemplateColumns: "repeat(auto-fit, minmax(200px, 1fr))",
              gap: 10,
              paddingTop: 8,
              borderTop: "1px solid var(--border)",
            }}
          >
            <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 11.5, color: "var(--text-secondary)" }}>
              Base URL (Moodle)
              <input
                type="text"
                className="input mono"
                value={config.baseUrl}
                onChange={(e) => setConfig((c) => ({ ...c, baseUrl: e.target.value }))}
              />
            </label>
            <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 11.5, color: "var(--text-secondary)" }}>
              MOODLEID1_ (tùy chọn)
              <input
                type="text"
                className="input mono"
                placeholder="Không bắt buộc"
                value={config.moodleId}
                onChange={(e) => setConfig((c) => ({ ...c, moodleId: e.target.value }))}
              />
            </label>
            <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 11.5, color: "var(--text-secondary)" }}>
              Delay giữa request (ms)
              <input
                type="number"
                min={0}
                max={2000}
                step={50}
                className="input mono"
                value={config.delayMs}
                onChange={(e) => setConfig((c) => ({ ...c, delayMs: Number(e.target.value) || 0 }))}
              />
            </label>
          </div>
        )}
      </div>

      {/* Main 2-Column Body: Structured Glass Courses Sidebar + Section/Module Unlocker */}
      <div className="pttc1-grid">
        {/* Left Column: Enrolled Courses */}
        <div className="pttc1-surface-card pttc1-sidebar-card spatial-card">
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
            <span style={{ fontWeight: 700, fontSize: 13.5, color: "#f8fafc" }}>
              Khóa học ({filteredCourses.length})
            </span>
            <button
              type="button"
              className="btn btn-xs"
              onClick={() => loadCourses(config, classification)}
              disabled={loadingCourses || !config.moodleSession.trim()}
            >
              <RefreshCw size={12} className={loadingCourses ? "spin" : ""} /> Tải lại
            </button>
          </div>

          <div className="pttc1-segmented" style={{ width: "100%" }}>
            {(
              [
                ["inprogress", "Đang học"],
                ["all", "Tất cả"],
                ["past", "Đã qua"],
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                className={`pttc1-seg-btn ${classification === key ? "active" : ""}`}
                style={{ flex: 1 }}
                onClick={() => {
                  setClassification(key);
                  if (config.moodleSession.trim()) loadCourses(config, key);
                }}
              >
                {label}
              </button>
            ))}
          </div>

          <div style={{ position: "relative" }}>
            <Search
              size={13}
              style={{
                position: "absolute",
                left: 9,
                top: "50%",
                transform: "translateY(-50%)",
                color: "var(--text-muted)",
              }}
            />
            <input
              type="text"
              className="input"
              style={{ paddingLeft: 28, width: "100%", fontSize: 12 }}
              placeholder="Tìm tên môn học..."
              value={courseSearch}
              onChange={(e) => setCourseSearch(e.target.value)}
            />
          </div>

          <div style={{ flex: 1, overflowY: "auto", paddingRight: 6, display: "flex", flexDirection: "column", gap: 7 }}>
            {loadingCourses && courses.length === 0 ? (
              <div style={{ padding: 24, textAlign: "center", color: "var(--text-muted)" }}>
                <Loader2 size={18} className="spin" />
                <div style={{ marginTop: 6 }}>Đang tải danh sách khóa học...</div>
              </div>
            ) : filteredCourses.length === 0 ? (
              <div style={{ padding: 20, textAlign: "center", color: "var(--text-muted)", fontSize: 12 }}>
                {profile
                  ? "Không có khóa học nào trong bộ lọc này."
                  : "Đăng nhập TK/MK hoặc dán MoodleSession ở trên để tải khóa học."}
              </div>
            ) : (
              filteredCourses.map((c) => {
                const isSelected = c.id === selectedCourseId;
                const pct = c.progressPercent ?? 0;
                return (
                  <button
                    key={c.id}
                    type="button"
                    onClick={() => handleSelectCourse(c.id)}
                    style={{
                      textAlign: "left",
                      padding: "10px 11px",
                      borderRadius: 10,
                      border: isSelected
                        ? "1px solid var(--accent)"
                        : "1px solid var(--border)",
                      background: isSelected
                        ? "rgba(56, 189, 248, 0.12)"
                        : "var(--bg-elevated)",
                      color: "var(--text-primary)",
                      cursor: "pointer",
                      display: "flex",
                      flexDirection: "column",
                      gap: 5,
                    }}
                  >
                    <div style={{ fontWeight: 600, fontSize: 12.5, lineHeight: 1.35 }}>
                      {c.fullname}
                    </div>
                    <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", fontSize: 11, color: "var(--text-secondary)" }}>
                      <span style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
                        {isSelected && unlockRunning && (
                          <Loader2 size={11} className="spin" style={{ color: "#818cf8", flexShrink: 0 }} />
                        )}
                        {isSelected && unlockRunning ? "Đang unlock…" : (c.category || c.shortname)}
                      </span>
                      {c.hasProgress && (
                        <span className="mono" style={{ color: pct >= 100 ? "#34d399" : "#c7d2fe", fontWeight: 700 }}>
                          {pct}%
                        </span>
                      )}
                    </div>
                    {c.hasProgress && (
                      <div style={{ height: 4, borderRadius: 99, background: "rgba(255,255,255,0.08)", overflow: "hidden" }}>
                        <div
                          style={{
                            width: `${Math.min(100, Math.max(0, pct))}%`,
                            height: "100%",
                            background: pct >= 100 ? "#34d399" : "linear-gradient(90deg, #6366f1, #818cf8)",
                            transition: "width 0.3s ease",
                          }}
                        />
                      </div>
                    )}
                    {c.activityProgressText && (
                      <div style={{ fontSize: 11, color: "#94a3b8" }}>
                        {c.activityProgressText}
                      </div>
                    )}
                  </button>
                );
              })
            )}
          </div>
        </div>

        {/* Right Column: Selected Course Controls + ETA + Decluttered Chapters */}
        <div style={{ display: "flex", flexDirection: "column", gap: 12, minWidth: 0 }}>
          {/* Course Action Header */}
          <div className="pttc1-surface-card spatial-card" style={{ padding: 16, display: "flex", flexDirection: "column", gap: 12 }}>
            {!selectedCourseId ? (
              <div className="pttc1-empty-state">
                <div className="pttc1-empty-icon">
                  <Zap size={24} />
                </div>
                <div style={{ fontWeight: 700, fontSize: 15.5, color: "#f8fafc" }}>
                  Chọn một khóa học ở cột bên trái để bắt đầu Unlock
                </div>
                <div style={{ fontSize: 12.5, color: "#94a3b8", maxWidth: 460, lineHeight: 1.55 }}>
                  Mở khóa toàn bộ Video, Slide/PDF, Diễn đàn tham luận và Câu hỏi ôn tập tự động với tốc độ song song ~2.5 giây/chương.
                </div>
                <div className="pttc1-empty-chips">
                  <span>Bỏ qua Video tức thì</span>
                  <span>Tự động Diễn đàn</span>
                  <span>Giải Quiz ôn tập</span>
                  <span>Mở chuỗi chương khóa</span>
                </div>
              </div>
            ) : (
              <>
                <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: 12, flexWrap: "wrap" }}>
                  <div>
                    <div style={{ fontWeight: 700, fontSize: 15 }}>
                      {selectedCourse?.fullname || `Khóa học #${selectedCourseId}`}
                    </div>
                    {courseState && (
                      <div style={{ display: "flex", alignItems: "center", gap: 10, marginTop: 4, fontSize: 12, color: "var(--text-secondary)", flexWrap: "wrap" }}>
                        <span>
                          Tiến độ:{" "}
                          <strong style={{ color: "#34d399" }}>
                            {courseState.completionSummary.completedModules}/
                            {courseState.completionSummary.trackedModules}
                          </strong>{" "}
                          ({courseState.completionSummary.completionPercent}%)
                        </span>
                        <span>· Còn <strong>{sectionStats.incompleteSections.length}</strong> chương mở chưa xong</span>
                        {sectionStats.lockedSectionsCount > 0 && (
                          <span style={{ color: "#fbbf24" }}>
                            · 🔒 <strong>{sectionStats.lockedSectionsCount}</strong> chương khóa theo chuỗi (tự mở liên tiếp khi bấm UNLOCK TẤT CẢ)
                          </span>
                        )}
                        {courseEtaSec > 0 && (
                          <span style={{ color: "#7dd3fc", display: "inline-flex", alignItems: "center", gap: 4 }}>
                            <Clock size={12} />
                            Dự kiến cả môn: <strong>{formatDurationShort(courseEtaSec)}</strong> (xong ~{formatFinishClock(courseEtaSec)})
                          </span>
                        )}
                        {selectedCourse?.viewUrl && (
                          <a
                            href={selectedCourse.viewUrl}
                            target="_blank"
                            rel="noreferrer"
                            style={{ color: "#38bdf8", display: "inline-flex", alignItems: "center", gap: 3 }}
                          >
                            Mở LMS <ExternalLink size={11} />
                          </a>
                        )}
                      </div>
                    )}
                  </div>

                  <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                    <button
                      type="button"
                      className="btn btn-xs"
                      onClick={() => handleSelectCourse(selectedCourseId)}
                      disabled={loadingState || unlockRunning}
                    >
                      <RefreshCw size={12} className={loadingState ? "spin" : ""} /> Làm mới
                    </button>
                    {unlockRunning ? (
                      <button
                        type="button"
                        className="btn btn-danger"
                        onClick={() => abortRef.current?.abort()}
                      >
                        <Square size={13} /> Dừng Unlock
                      </button>
                    ) : (
                      <>
                        {selectedSectionIds.size >= 2 && (
                          <button
                            type="button"
                            className="btn"
                            style={{ borderColor: "var(--accent)", color: "#7dd3fc" }}
                            disabled={!courseState || loadingState}
                            onClick={() =>
                              handleRunUnlock({
                                mode: "sections",
                                sectionIds: [...selectedSectionIds],
                                label: `Song song ${selectedSectionIds.size} chương`,
                                etaSec: selectedSectionsEtaSec,
                              })
                            }
                          >
                            <Zap size={13} />
                            Unlock song song ({selectedSectionIds.size} chương · {formatDurationShort(selectedSectionsEtaSec)})
                          </button>
                        )}
                        <button
                          type="button"
                          className="btn btn-primary"
                          disabled={!courseState || loadingState || courseEtaSec === 0}
                          onClick={() =>
                            handleRunUnlock({
                              mode: "course",
                              label: selectedCourse?.fullname || `Khóa #${selectedCourseId}`,
                              etaSec: courseEtaSec,
                            })
                          }
                        >
                          <Zap size={14} /> UNLOCK TẤT CẢ {courseEtaSec > 0 ? `(${formatDurationShort(courseEtaSec)})` : ""}
                        </button>
                      </>
                    )}
                  </div>
                </div>

                {/* Parallel Guide Strip */}
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 10,
                    flexWrap: "wrap",
                    padding: "8px 10px",
                    borderRadius: 8,
                    background: "rgba(56, 189, 248, 0.07)",
                    border: "1px solid rgba(56, 189, 248, 0.22)",
                    fontSize: 12,
                    color: "#cbd5e1",
                  }}
                >
                  <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                    <Info size={14} style={{ color: "#38bdf8", flexShrink: 0 }} />
                    <span>
                      <strong>Mẹo Unlock song song:</strong> Tick <strong>2–{MAX_RECOMMENDED_PARALLEL_SECTIONS} chương</strong> để chạy cùng lúc (~2.5s/chương). Hệ thống tự chia tối đa <strong>{MAX_RECOMMENDED_PARALLEL_SECTIONS} chương/đợt</strong> để tránh nghẽn máy chủ trường khi bấm <strong>UNLOCK TẤT CẢ</strong>.
                    </span>
                  </span>
                  {sectionStats.incompleteSections.length >= 1 && !unlockRunning && (
                    <div style={{ display: "flex", gap: 6, flexShrink: 0, flexWrap: "wrap" }}>
                      {sectionStats.incompleteSections.length >= 2 && (
                        <button
                          type="button"
                          className="btn btn-xs"
                          style={{ borderColor: "var(--accent)", color: "#7dd3fc" }}
                          onClick={handleQuickPickTop4Incomplete}
                        >
                          Chọn nhanh {Math.min(MAX_RECOMMENDED_PARALLEL_SECTIONS, sectionStats.incompleteSections.length)} chương
                        </button>
                      )}
                      <button
                        type="button"
                        className="btn btn-xs"
                        style={{ borderColor: "rgba(52, 211, 153, 0.5)", color: "#6ee7b7" }}
                        onClick={handleSelectAllIncomplete}
                      >
                        {selectedSectionIds.size === sectionStats.incompleteSections.length
                          ? "Bỏ chọn hết"
                          : `Chọn hết (${sectionStats.incompleteSections.length} chương)`}
                      </button>
                    </div>
                  )}
                </div>

                {/* Unlock Options */}
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 10,
                    flexWrap: "wrap",
                    paddingTop: 6,
                    borderTop: "1px solid var(--border)",
                    fontSize: 12,
                  }}
                >
                  <div style={{ display: "flex", alignItems: "center", gap: 14, flexWrap: "wrap" }}>
                    <label style={{ display: "inline-flex", alignItems: "center", gap: 6, cursor: "pointer" }}>
                      <input
                        type="checkbox"
                        checked={turboParallel}
                        onChange={(e) => setTurboParallel(e.target.checked)}
                      />
                      Chạy song song (Bỏ qua Video)
                    </label>
                    <label style={{ display: "inline-flex", alignItems: "center", gap: 6, cursor: "pointer" }}>
                      <input
                        type="checkbox"
                        checked={autoForum}
                        onChange={(e) => setAutoForum(e.target.checked)}
                      />
                      Tự động Diễn đàn tham luận
                    </label>
                    <label style={{ display: "inline-flex", alignItems: "center", gap: 6, cursor: "pointer" }}>
                      <input
                        type="checkbox"
                        checked={autoQuiz}
                        onChange={(e) => setAutoQuiz(e.target.checked)}
                      />
                      Tự giải Quiz
                    </label>
                    <label style={{ display: "inline-flex", alignItems: "center", gap: 6, cursor: "pointer" }}>
                      <input
                        type="checkbox"
                        checked={forceUnlock}
                        onChange={(e) => setForceUnlock(e.target.checked)}
                      />
                      Chạy lại mục đã xong
                    </label>
                  </div>
                </div>

                {/* Live Unlock Progress + Countdown ETA Card */}
                {(unlockRunning || progress.lastDurationSec !== null) && (
                  <div
                    style={{
                      padding: "10px 12px",
                      borderRadius: 10,
                      background: unlockRunning
                        ? "rgba(56, 189, 248, 0.1)"
                        : "rgba(52, 211, 153, 0.1)",
                      border: unlockRunning
                        ? "1px solid rgba(56, 189, 248, 0.35)"
                        : "1px solid rgba(52, 211, 153, 0.35)",
                      display: "flex",
                      flexDirection: "column",
                      gap: 6,
                    }}
                  >
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, fontSize: 12.5, flexWrap: "wrap" }}>
                      <span style={{ display: "inline-flex", alignItems: "center", gap: 6, fontWeight: 600 }}>
                        {unlockRunning ? (
                          <Loader2 size={14} className="spin" style={{ color: "#38bdf8" }} />
                        ) : (
                          <CheckCircle2 size={14} style={{ color: "#34d399" }} />
                        )}
                        {progress.label}
                      </span>
                      <span className="mono" style={{ color: "#34d399", fontWeight: 700, fontSize: 12 }}>
                        {progress.current}/{progress.total} ({pctProgress}%)
                      </span>
                    </div>

                    <div style={{ height: 6, borderRadius: 99, background: "rgba(148,163,184,0.2)", overflow: "hidden" }}>
                      <div
                        style={{
                          width: `${unlockRunning ? Math.max(8, pctProgress) : 100}%`,
                          height: "100%",
                          background: "linear-gradient(90deg, #38bdf8, #34d399)",
                          transition: "width 0.25s ease",
                        }}
                      />
                    </div>

                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, fontSize: 11.5, color: "var(--text-secondary)", flexWrap: "wrap" }}>
                      {unlockRunning ? (
                        <span style={{ color: "#7dd3fc", display: "inline-flex", alignItems: "center", gap: 5 }}>
                          <Clock size={12} />
                          Đã chạy: <strong>{elapsedSec.toFixed(1)}s</strong> · Còn dự kiến:{" "}
                          <strong>{formatDurationShort(remainingEtaSec)}</strong> (xong ~{formatFinishClock(remainingEtaSec)})
                        </span>
                      ) : (
                        <span style={{ color: "#34d399" }}>
                          Hoàn thành thực tế trong <strong>{progress.lastDurationSec}s</strong> (+{progress.newlyCompleted} mục mới)
                        </span>
                      )}
                      <span>
                        OK: <strong style={{ color: "#34d399" }}>{progress.succeeded}</strong> · Lỗi:{" "}
                        <strong style={{ color: progress.failed > 0 ? "#f87171" : "inherit" }}>{progress.failed}</strong>
                      </span>
                    </div>
                  </div>
                )}
              </>
            )}
          </div>

          {/* Decluttered Chapters & Modules Tree */}
          {selectedCourseId && (
            <div className="card" style={{ padding: 12, display: "flex", flexDirection: "column", gap: 10, flex: 1, minHeight: 360 }}>
              {/* Smart Filter & Search Toolbar to prevent chapter/lesson overload */}
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
                <div style={{ display: "flex", gap: 4, flexWrap: "wrap" }}>
                  {(
                    [
                      ["incomplete", `Cần làm (${courseState?.completionSummary.incompleteModules ?? 0})`],
                      ["all", `Tất cả (${courseState?.completionSummary.totalModules ?? 0})`],
                      ["videotime", "Chỉ Video"],
                      ["quiz", "Chỉ Quiz"],
                    ] as const
                  ).map(([k, lbl]) => (
                    <button
                      key={k}
                      type="button"
                      className={`btn btn-xs ${moduleFilter === k ? "btn-primary" : ""}`}
                      onClick={() => setModuleFilter(k)}
                    >
                      {lbl}
                    </button>
                  ))}
                </div>

                <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                  <div style={{ position: "relative", width: 185 }}>
                    <Search
                      size={12}
                      style={{
                        position: "absolute",
                        left: 8,
                        top: "50%",
                        transform: "translateY(-50%)",
                        color: "var(--text-muted)",
                      }}
                    />
                    <input
                      type="text"
                      className="input"
                      style={{ paddingLeft: 24, height: 26, fontSize: 11.5, width: "100%" }}
                      placeholder="Lọc chương / bài học..."
                      value={contentSearch}
                      onChange={(e) => setContentSearch(e.target.value)}
                    />
                  </div>
                  {sectionStats.completedSections > 0 && (
                    <button
                      type="button"
                      className="btn btn-xs"
                      onClick={() => setHideCompletedSections((v) => !v)}
                      title="Ẩn/hiện các chương đã hoàn thành 100% để đỡ rối mắt"
                    >
                      {hideCompletedSections ? <Eye size={11} /> : <EyeOff size={11} />}
                      {hideCompletedSections
                        ? `Hiện ${sectionStats.completedSections} chương đã xong`
                        : `Ẩn chương đã xong`}
                    </button>
                  )}
                  <button type="button" className="btn btn-xs btn-ghost" onClick={() => handleExpandAll(true)}>
                    Mở hết
                  </button>
                  <button type="button" className="btn btn-xs btn-ghost" onClick={() => handleExpandAll(false)}>
                    Thu gọn
                  </button>
                </div>
              </div>

              <div style={{ flex: 1, overflowY: "auto", display: "flex", flexDirection: "column", gap: 8 }}>
                {loadingState && !courseState ? (
                  <div style={{ padding: 28, textAlign: "center", color: "var(--text-muted)" }}>
                    <Loader2 size={18} className="spin" />
                    <div style={{ marginTop: 6 }}>Đang tải cấu trúc các chương...</div>
                  </div>
                ) : (
                  (() => {
                    const q = contentSearch.trim().toLowerCase();
                    const renderedSections = (courseState?.sections ?? [])
                      .map((sec) => {
                        const isLockedSection = sec.hasRestrictions && sec.modules.length === 0;
                        const trackedInSec = sec.modules.filter((m) => m.isTrackedUser && m.module !== "label");
                        const doneInSec = trackedInSec.filter((m) => m.isOverallComplete);
                        const isSecDone = !isLockedSection && trackedInSec.length > 0 && doneInSec.length === trackedInSec.length;

                        if (hideCompletedSections && isSecDone && !q) return null;

                        const secTitleMatches = q && (sec.title || `Chương ${sec.number}`).toLowerCase().includes(q);
                        const visibleMods = sec.modules.filter((m) => {
                          if (m.module === "label") return false;
                          if (moduleFilter === "incomplete" && (!m.isTrackedUser || m.isOverallComplete)) return false;
                          if (moduleFilter === "videotime" && m.module !== "videotime") return false;
                          if (moduleFilter === "quiz" && m.module !== "quiz") return false;
                          if (q && !secTitleMatches && !m.name.toLowerCase().includes(q)) return false;
                          return true;
                        });

                        if (isLockedSection) {
                          if (q && !secTitleMatches) return null;
                          return (
                            <div
                              key={sec.id}
                              style={{
                                border: "1px dashed rgba(251, 191, 36, 0.35)",
                                borderRadius: 10,
                                padding: "8px 12px",
                                background: "rgba(251, 191, 36, 0.05)",
                                display: "flex",
                                alignItems: "center",
                                justifyContent: "space-between",
                                gap: 8,
                                opacity: 0.9,
                              }}
                            >
                              <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
                                <Lock size={13} style={{ color: "#fbbf24", flexShrink: 0 }} />
                                <span style={{ fontWeight: 600, fontSize: 13, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                                  {sec.number > 0 ? `Chương ${sec.number}: ` : ""}
                                  {sec.title || `Section ${sec.number}`}
                                </span>
                              </div>
                              <span className="badge" style={{ color: "#fbbf24", borderColor: "rgba(251,191,36,0.35)", fontSize: 10.5, flexShrink: 0 }}>
                                Khóa (tự mở sau chương trước)
                              </span>
                            </div>
                          );
                        }

                        if (visibleMods.length === 0) return null;

                        const secEtaSec = estimateUnlockSeconds(sec.modules, etaOpts);
                        const isCollapsed = q ? false : Boolean(collapsedSections[sec.id]);

                        return (
                          <div
                            key={sec.id}
                            style={{
                              border: selectedSectionIds.has(sec.id)
                                ? "1px solid var(--accent)"
                                : "1px solid var(--border)",
                              borderRadius: 10,
                              overflow: "hidden",
                              background: "var(--bg-elevated)",
                            }}
                          >
                            <div
                              style={{
                                display: "flex",
                                alignItems: "center",
                                justifyContent: "space-between",
                                gap: 8,
                                padding: "8px 10px",
                                background: isSecDone
                                  ? "rgba(52, 211, 153, 0.08)"
                                  : "rgba(15, 23, 42, 0.55)",
                              }}
                            >
                              {!isSecDone && (
                                <input
                                  type="checkbox"
                                  checked={selectedSectionIds.has(sec.id)}
                                  onChange={() =>
                                    setSelectedSectionIds((prev) => {
                                      const next = new Set(prev);
                                      if (next.has(sec.id)) next.delete(sec.id);
                                      else next.add(sec.id);
                                      return next;
                                    })
                                  }
                                  title="Tick chọn để Unlock song song cùng các chương khác"
                                  style={{ cursor: "pointer", flexShrink: 0 }}
                                />
                              )}
                              <button
                                type="button"
                                onClick={() =>
                                  setCollapsedSections((prev) => ({ ...prev, [sec.id]: !prev[sec.id] }))
                                }
                                style={{
                                  background: "transparent",
                                  border: 0,
                                  color: "var(--text-primary)",
                                  cursor: "pointer",
                                  display: "flex",
                                  alignItems: "center",
                                  gap: 6,
                                  fontWeight: 600,
                                  fontSize: 13,
                                  textAlign: "left",
                                  flex: 1,
                                  minWidth: 0,
                                }}
                              >
                                {isCollapsed ? <ChevronRight size={14} /> : <ChevronDown size={14} />}
                                <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                                  {sec.number > 0 ? `Chương ${sec.number}: ` : ""}
                                  {sec.title || `Section ${sec.number}`}
                                </span>
                                <span
                                  className={`badge ${isSecDone ? "badge-success" : ""}`}
                                  style={{ fontSize: 10.5, flexShrink: 0 }}
                                >
                                  {isSecDone ? `✓ Xong (${doneInSec.length}/${trackedInSec.length})` : `${doneInSec.length}/${trackedInSec.length}`}
                                </span>
                                {!isSecDone && secEtaSec > 0 && (
                                  <span style={{ fontSize: 11, color: "#7dd3fc", flexShrink: 0 }}>
                                    · {formatDurationShort(secEtaSec)}
                                  </span>
                                )}
                              </button>

                              {!isSecDone && (
                                <button
                                  type="button"
                                  className="btn btn-xs"
                                  disabled={unlockRunning || visibleMods.length === 0}
                                  onClick={() =>
                                    handleRunUnlock({
                                      mode: "section",
                                      sectionId: sec.id,
                                      label: sec.title || `Chương ${sec.number}`,
                                      etaSec: secEtaSec,
                                    })
                                  }
                                >
                                  <Play size={11} /> Unlock chương
                                </button>
                              )}
                            </div>

                            {!isCollapsed && (
                              <div style={{ display: "flex", flexDirection: "column" }}>
                                {visibleMods.map((mod) => {
                                  const isCurrent = activeCmId === mod.id;
                                  return (
                                    <div
                                      key={mod.id}
                                      style={{
                                        display: "flex",
                                        alignItems: "center",
                                        justifyContent: "space-between",
                                        gap: 8,
                                        padding: "7px 12px",
                                        borderTop: "1px solid rgba(35, 48, 74, 0.55)",
                                        background: isCurrent ? "rgba(56, 189, 248, 0.12)" : "transparent",
                                      }}
                                    >
                                      <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0, flex: 1 }}>
                                        {isCurrent ? (
                                          <Loader2 size={14} className="spin" style={{ color: "#38bdf8", flexShrink: 0 }} />
                                        ) : mod.isOverallComplete ? (
                                          <CheckCircle2 size={14} style={{ color: "#34d399", flexShrink: 0 }} />
                                        ) : (
                                          <Circle size={14} style={{ color: mod.isTrackedUser ? "#fbbf24" : "#475569", flexShrink: 0 }} />
                                        )}
                                        {getModuleIcon(mod.module)}
                                        <span
                                          style={{
                                            fontSize: 12.5,
                                            overflow: "hidden",
                                            textOverflow: "ellipsis",
                                            whiteSpace: "nowrap",
                                          }}
                                          title={mod.name}
                                        >
                                          {mod.name}
                                        </span>
                                        <span
                                          className="mono"
                                          style={{
                                            fontSize: 10,
                                            padding: "1px 5px",
                                            borderRadius: 4,
                                            background: "rgba(148,163,184,0.12)",
                                            color: "var(--text-secondary)",
                                            flexShrink: 0,
                                          }}
                                        >
                                          {mod.module}
                                        </span>
                                      </div>

                                      <div style={{ display: "flex", alignItems: "center", gap: 5, flexShrink: 0 }}>
                                        {mod.url && (
                                          <a
                                            href={mod.url}
                                            target="_blank"
                                            rel="noreferrer"
                                            className="btn btn-xs btn-ghost"
                                            title="Mở hoạt động trên PTTC1 LMS"
                                            style={{ padding: "3px 5px" }}
                                          >
                                            <ExternalLink size={11} />
                                          </a>
                                        )}
                                        <button
                                          type="button"
                                          className="btn btn-xs btn-ghost"
                                          disabled={unlockRunning}
                                          onClick={() => handleManualToggle(mod)}
                                        >
                                          {mod.isOverallComplete ? "Bỏ tích" : "Tích tay"}
                                        </button>
                                        <button
                                          type="button"
                                          className="btn btn-xs"
                                          disabled={unlockRunning}
                                          onClick={() =>
                                            handleRunUnlock({
                                              mode: "module",
                                              cmId: mod.id,
                                              label: mod.name,
                                              etaSec: mod.module === "quiz" ? 3 : mod.module === "forum" ? 2 : 1,
                                            })
                                          }
                                        >
                                          <Zap size={11} /> Unlock
                                        </button>
                                      </div>
                                    </div>
                                  );
                                })}
                              </div>
                            )}
                          </div>
                        );
                      })
                      .filter(Boolean);

                    if (renderedSections.length === 0) {
                      return (
                        <div style={{ padding: 28, textAlign: "center", color: "var(--text-secondary)", fontSize: 13 }}>
                          <CheckCircle2 size={22} style={{ color: "#34d399", marginBottom: 6 }} />
                          <div>
                            {moduleFilter === "incomplete"
                              ? "Tất cả các mục cần làm trong môn này đã hoàn thành!"
                              : "Không tìm thấy chương/bài học phù hợp với bộ lọc."}
                          </div>
                        </div>
                      );
                    }
                    return renderedSections;
                  })()
                )}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
