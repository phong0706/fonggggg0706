import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  BookOpen,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Circle,
  Copy,
  ExternalLink,
  FileText,
  FolderOpen,
  KeyRound,
  Layers,
  Loader2,
  LogOut,
  MessageSquare,
  Play,
  RefreshCw,
  Save,
  Search,
  ShieldCheck,
  Square,
  Terminal,
  Trash2,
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
  type Pttc1CourseState,
  type Pttc1EnrolledCourse,
  type Pttc1UserProfile,
} from "../pttc1Api";
import type { AiConfig, ApiTraceEntry } from "../types";

const PTTC1_STORAGE_KEY = "pttc1_lms_unlocker_config_v1";
const PTTC1_USER_KEY = "pttc1_lms_last_user_v1";

const DEFAULT_PTTC1_CONFIG: Pttc1Config = {
  moodleSession: "",
  moodleId: "",
  baseUrl: "https://lms.pttc1.edu.vn",
  delayMs: 0,
};

interface LogLine {
  id: string;
  time: string;
  level: "info" | "success" | "warning" | "error";
  text: string;
}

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
  const [loggingIn, setLoggingIn] = useState(false);
  const [showToken, setShowToken] = useState(false);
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
  const [collapsedSections, setCollapsedSections] = useState<Record<number, boolean>>({});
  const [selectedSectionIds, setSelectedSectionIds] = useState<Set<number>>(new Set());
  const [moduleFilter, setModuleFilter] = useState<"all" | "incomplete" | "videotime">("all");

  // Unlock options (prioritize speed by default)
  const [turboParallel, setTurboParallel] = useState(true);
  const [autoForum, setAutoForum] = useState(true);
  const [autoQuiz, setAutoQuiz] = useState(true);
  const [forceUnlock, setForceUnlock] = useState(false);

  // Unlock running state
  const [unlockRunning, setUnlockRunning] = useState(false);
  const [activeCmId, setActiveCmId] = useState<number | null>(null);
  const [progress, setProgress] = useState({
    current: 0,
    total: 0,
    label: "",
    succeeded: 0,
    failed: 0,
    newlyCompleted: 0,
  });
  const [logs, setLogs] = useState<LogLine[]>([]);
  const abortRef = useRef<AbortController | null>(null);
  const logEndRef = useRef<HTMLDivElement | null>(null);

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

  useEffect(() => {
    logEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [logs]);

  const pushLog = useCallback((level: LogLine["level"], text: string) => {
    const now = new Date();
    const time = now.toTimeString().slice(0, 8);
    setLogs((prev) => [
      ...prev.slice(-249),
      { id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`, time, level, text },
    ]);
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
          pushLog("info", `Đã tải ${res.courses.length} khóa học (${cls}).`);
        } else {
          const msg = res.error || "Không thể tải danh sách khóa học.";
          pushLog("error", msg);
          onToast?.("error", msg);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        pushLog("error", msg);
        onToast?.("error", msg);
      } finally {
        setLoadingCourses(false);
      }
    },
    [onToast, onTraces, pushLog]
  );

  const isLocalHost =
    typeof window !== "undefined" &&
    (window.location.hostname === "localhost" || window.location.hostname === "127.0.0.1");

  const handleLogoutClear = () => {
    setProfile(null);
    setCourses([]);
    setSelectedCourseId(null);
    setCourseState(null);
    setSelectedSectionIds(new Set());
    setLoginUser("");
    setLoginPass("");
    setConfig(DEFAULT_PTTC1_CONFIG);
    try {
      localStorage.removeItem(PTTC1_STORAGE_KEY);
      localStorage.removeItem(PTTC1_USER_KEY);
    } catch {
      // ignore
    }
    pushLog("info", "Đã đăng xuất và xóa sạch token cục bộ.");
    onToast?.("info", "Đã xóa sạch phiên PTTC1 trên trình duyệt này.");
  };

  const handleVerifyAndLoad = useCallback(
    async (overrideCfg?: Pttc1Config) => {
      const targetCfg = overrideCfg ?? config;
      if (!targetCfg.moodleSession.trim()) {
        onToast?.("error", "Vui lòng dán cookie MoodleSession trước khi kết nối.");
        return;
      }
      setVerifying(true);
      try {
        const res = await verifyPttc1TokenApi(targetCfg);
        if (res.trace) onTraces?.([res.trace]);
        if (res.ok && res.profile) {
          setProfile(res.profile);
          pushLog("success", `Kết nối thành công (Ẩn danh): ${res.profile.maskedName}`);
          onToast?.("success", `Đã kết nối PTTC1 LMS (${res.profile.maskedName})`);
          await loadCourses(targetCfg, classification);
        } else {
          setProfile(null);
          const msg = res.error || "Token MoodleSession không hợp lệ hoặc đã hết hạn.";
          pushLog("error", msg);
          onToast?.("error", msg);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        setProfile(null);
        pushLog("error", msg);
        onToast?.("error", msg);
      } finally {
        setVerifying(false);
      }
    },
    [classification, config, loadCourses, onToast, onTraces, pushLog]
  );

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
        const nextCfg: Pttc1Config = { ...config, moodleSession: res.moodleSession };
        setConfig(nextCfg);
        setProfile(res.profile);
        setLoginPass("");
        pushLog(
          "success",
          `Đăng nhập thành công (Ẩn danh): ${res.profile.maskedName}`
        );
        onToast?.("success", `Đã đăng nhập & lấy token (${res.profile.maskedName})`);
        await loadCourses(nextCfg, classification);
      } else {
        const msg = res.error || "Đăng nhập PTTC1 thất bại.";
        pushLog("error", msg);
        onToast?.("error", msg);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      pushLog("error", msg);
      onToast?.("error", msg);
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
        pushLog("info", "Đã nạp MoodleSession từ lms-api/lms-api/.env");
        await handleVerifyAndLoad(nextCfg);
      } else {
        onToast?.("info", "Không tìm thấy MoodleSession trong lms-api/lms-api/.env.");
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
        pushLog("success", "Đã lưu MoodleSession vào lms-api/lms-api/.env");
        onToast?.("success", "Đã lưu token vào lms-api/lms-api/.env!");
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
      onToast?.("success", "Đã copy mã đồng bộ PTTC1SYNC! Dán mã này vào ô Token trên thiết bị khác để kết nối 1-click.");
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
          pushLog("success", "Đã nhập mã đồng bộ PTTC1SYNC thành công!");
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
      setLoadingState(true);
      try {
        const res = await fetchPttc1CourseStateApi(config, courseId);
        if (res.trace) onTraces?.([res.trace]);
        if (res.ok && res.state) {
          setCourseState(res.state);
          const s = res.state.completionSummary;
          pushLog(
            "info",
            `Mở khóa học #${courseId}: ${s.completedModules}/${s.trackedModules} hoạt động đã xong (${s.completionPercent}%).`
          );
        } else {
          const msg = res.error || "Không thể tải chi tiết khóa học.";
          pushLog("error", msg);
          onToast?.("error", msg);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        pushLog("error", msg);
        onToast?.("error", msg);
      } finally {
        setLoadingState(false);
      }
    },
    [config, onToast, onTraces, pushLog]
  );

  const handleRunUnlock = async (opts: {
    mode: "module" | "section" | "sections" | "course";
    cmId?: number;
    sectionId?: number;
    sectionIds?: number[];
    label: string;
  }) => {
    if (!selectedCourseId || unlockRunning) return;
    const controller = new AbortController();
    abortRef.current = controller;
    setUnlockRunning(true);
    setActiveCmId(opts.cmId ?? null);
    setProgress({
      current: 0,
      total: 0,
      label: `Khởi chạy: ${opts.label}...`,
      succeeded: 0,
      failed: 0,
      newlyCompleted: 0,
    });
    pushLog("info", `▶ Bắt đầu unlock (${opts.mode}): ${opts.label}`);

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
          } else if (ev.type === "plan") {
            setProgress((p) => ({
              ...p,
              total: ev.total ?? p.total,
              label: ev.message ?? p.label,
            }));
            if (ev.message) pushLog("info", ev.message);
          } else if (ev.type === "status" && ev.message) {
            setProgress((p) => ({ ...p, label: ev.message ?? p.label }));
            pushLog(ev.level ?? "info", ev.message);
          } else if (ev.type === "module-start") {
            setActiveCmId(ev.cmId ?? null);
            setProgress((p) => ({
              ...p,
              current: ev.index ?? p.current,
              total: ev.total ?? p.total,
              label: `[${ev.index}/${ev.total}] [${ev.module}] ${ev.name}`,
            }));
          } else if (ev.type === "module-done") {
            setProgress((p) => ({
              ...p,
              succeeded: p.succeeded + (ev.ok ? 1 : 0),
              failed: p.failed + (!ev.ok && !ev.skipped ? 1 : 0),
            }));
            pushLog(
              ev.ok ? "success" : ev.skipped ? "warning" : "error",
              `${ev.ok ? "✓" : ev.skipped ? "↷" : "✗"} [${ev.module}] ${ev.name} — ${ev.message ?? ""} (${ev.durationMs ?? 0}ms)`
            );
          } else if (ev.type === "error") {
            pushLog("error", ev.error || "Lỗi trong quá trình unlock.");
          } else if (ev.type === "done") {
            if (ev.state) setCourseState(ev.state);
            const newly = ev.newlyCompleted ?? 0;
            const sec = ((ev.durationMs ?? 0) / 1000).toFixed(1);
            setProgress((p) => ({
              ...p,
              newlyCompleted: newly,
              label: ev.aborted
                ? "Đã dừng theo yêu cầu."
                : `Hoàn tất trong ${sec}s · +${newly} mục hoàn thành mới`,
            }));
            pushLog(
              ev.aborted ? "warning" : "success",
              ev.aborted
                ? `⏹ Đã dừng (${sec}s).`
                : `✅ Xong (${sec}s): OK ${ev.succeeded ?? 0} · Lỗi ${ev.failed ?? 0} · Mới hoàn thành +${newly} mục.`
            );
            if (!ev.aborted) {
              onToast?.(
                "success",
                `Unlock xong! +${newly} mục được Moodle xác nhận hoàn thành.`
              );
            }
          }
        },
        controller.signal
      );

      // Refresh course list progress bar too
      if (profile) {
        await loadCourses(config, classification);
      }
    } catch (err) {
      const isAbort = err instanceof DOMException && err.name === "AbortError";
      if (isAbort) {
        pushLog("warning", "⏹ Đã hủy tiến trình unlock.");
      } else {
        const msg = err instanceof Error ? err.message : String(err);
        pushLog("error", `Lỗi stream: ${msg}`);
        onToast?.("error", msg);
      }
    } finally {
      setUnlockRunning(false);
      setActiveCmId(null);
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
        pushLog(
          "success",
          `✓ Đã cập nhật thủ công [${mod.name}] -> ${nextCompleted ? "Hoàn thành" : "Chưa xong"}`
        );
        await handleSelectCourse(selectedCourseId);
      } else {
        const msg = res.error || "Mục này không hỗ trợ đánh dấu thủ công.";
        pushLog("warning", msg);
        onToast?.("error", msg);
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

  const pctProgress =
    progress.total > 0 ? Math.round((progress.current / progress.total) * 100) : 0;

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 14, padding: "14px 16px 24px", height: "100%", overflow: "auto" }}>
      {/* Header + Token Connection Bar */}
      <div
        className="card"
        style={{
          padding: "14px 16px",
          display: "flex",
          flexDirection: "column",
          gap: 12,
          border: "1px solid rgba(56, 189, 248, 0.28)",
          background: "linear-gradient(135deg, rgba(16, 22, 36, 0.96), rgba(15, 29, 48, 0.92))",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, flexWrap: "wrap" }}>
          <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
            <div
              style={{
                width: 34,
                height: 34,
                borderRadius: 10,
                background: "rgba(56, 189, 248, 0.16)",
                border: "1px solid rgba(56, 189, 248, 0.4)",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                color: "#38bdf8",
              }}
            >
              <Layers size={18} />
            </div>
            <div>
              <div style={{ fontWeight: 700, fontSize: 15, display: "flex", alignItems: "center", gap: 8 }}>
                PTTC1 Moodle Session Unlocker
                <span className="badge badge-success" style={{ fontSize: 10.5 }}>
                  Ẩn danh · Stateless
                </span>
              </div>
              <div style={{ fontSize: 12, color: "var(--text-secondary)" }}>
                Token chỉ lưu cục bộ trên trình duyệt của bạn · Tự động che danh tính &amp; lọc IP gốc
              </div>
            </div>
          </div>

          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            {profile ? (
              <span className="badge badge-success" style={{ padding: "5px 10px", fontSize: 12 }} title="Thông tin cá nhân đã được ẩn tự động">
                <UserCheck size={13} />
                {profile.maskedName} {profile.maskedUsername ? `(${profile.maskedUsername})` : ""}
              </span>
            ) : (
              <span className="badge" style={{ color: "var(--text-muted)", fontSize: 11.5 }}>
                Chưa kết nối MoodleSession
              </span>
            )}
            <button
              type="button"
              className="btn btn-xs"
              onClick={handleCopySyncCode}
              disabled={!config.moodleSession.trim()}
              title="Copy mã PTTC1SYNC để đồng bộ token sang điện thoại hoặc máy tính khác"
            >
              <Copy size={12} /> Copy Mã Đồng Bộ
            </button>
            {isLocalHost && (
              <>
                <button
                  type="button"
                  className="btn btn-xs"
                  onClick={handleLoadFromEnv}
                  disabled={envLoading || verifying}
                  title="Đọc token từ .env local"
                >
                  <Upload size={12} /> Nạp .env
                </button>
                <button
                  type="button"
                  className="btn btn-xs"
                  onClick={handleSaveToEnv}
                  disabled={envLoading || !config.moodleSession.trim()}
                  title="Lưu token vào .env local"
                >
                  <Save size={12} /> Lưu .env
                </button>
              </>
            )}
            {(profile || config.moodleSession.trim()) && (
              <button
                type="button"
                className="btn btn-xs btn-ghost"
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
              {showAdvanced ? "Ẩn tùy chọn" : "Tùy chọn nâng cao"}
            </button>
          </div>
        </div>

        {/* Auth Mode Switcher + Input Row */}
        <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
          <button
            type="button"
            className={`btn btn-xs ${authMode === "token" ? "btn-primary" : ""}`}
            onClick={() => setAuthMode("token")}
          >
            Dán MoodleSession Token
          </button>
          <button
            type="button"
            className={`btn btn-xs ${authMode === "login" ? "btn-primary" : ""}`}
            onClick={() => setAuthMode("login")}
          >
            Đăng nhập TK / MK lấy Token
          </button>
        </div>

        {authMode === "token" ? (
          <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
            <div style={{ position: "relative", flex: "1 1 340px" }}>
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
          <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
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
                min={50}
                max={2000}
                step={50}
                className="input mono"
                value={config.delayMs}
                onChange={(e) => setConfig((c) => ({ ...c, delayMs: Number(e.target.value) || 200 }))}
              />
            </label>
          </div>
        )}
      </div>

      {/* Main 2-Column Body: Courses List + Section/Module Unlocker */}
      <div
        style={{
          display: "grid",
          gridTemplateColumns: "minmax(270px, 330px) 1fr",
          gap: 14,
          flex: 1,
          minHeight: 460,
        }}
      >
        {/* Left Column: Enrolled Courses */}
        <div
          className="card"
          style={{
            display: "flex",
            flexDirection: "column",
            padding: 12,
            gap: 10,
            overflow: "hidden",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
            <span style={{ fontWeight: 700, fontSize: 13 }}>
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

          <div style={{ display: "flex", gap: 4 }}>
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
                className={`btn btn-xs ${classification === key ? "btn-primary" : ""}`}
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

          <div style={{ flex: 1, overflowY: "auto", display: "flex", flexDirection: "column", gap: 6 }}>
            {loadingCourses && courses.length === 0 ? (
              <div style={{ padding: 24, textAlign: "center", color: "var(--text-muted)" }}>
                <Loader2 size={18} className="spin" />
                <div style={{ marginTop: 6 }}>Đang tải danh sách khóa học...</div>
              </div>
            ) : filteredCourses.length === 0 ? (
              <div style={{ padding: 20, textAlign: "center", color: "var(--text-muted)", fontSize: 12 }}>
                {profile
                  ? "Không có khóa học nào trong bộ lọc này."
                  : "Dán MoodleSession hoặc bấm Nạp .env ở trên để tải khóa học."}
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
                      <span>#{c.id} · {c.category || c.shortname}</span>
                      {c.hasProgress && (
                        <span className="mono" style={{ color: pct >= 100 ? "#34d399" : "#38bdf8", fontWeight: 700 }}>
                          {pct}%
                        </span>
                      )}
                    </div>
                    {c.hasProgress && (
                      <div style={{ height: 4, borderRadius: 99, background: "rgba(148,163,184,0.18)", overflow: "hidden" }}>
                        <div
                          style={{
                            width: `${Math.min(100, Math.max(0, pct))}%`,
                            height: "100%",
                            background: pct >= 100 ? "#34d399" : "linear-gradient(90deg, #38bdf8, #34d399)",
                          }}
                        />
                      </div>
                    )}
                    {c.activityProgressText && (
                      <div style={{ fontSize: 10.5, color: "var(--text-muted)" }}>
                        {c.activityProgressText}
                      </div>
                    )}
                  </button>
                );
              })
            )}
          </div>
        </div>

        {/* Right Column: Selected Course Sections/Modules + Live Log */}
        <div style={{ display: "flex", flexDirection: "column", gap: 12, minWidth: 0 }}>
          {/* Course Action Header */}
          <div className="card" style={{ padding: 14, display: "flex", flexDirection: "column", gap: 10 }}>
            {!selectedCourseId ? (
              <div style={{ padding: "28px 12px", textAlign: "center", color: "var(--text-secondary)" }}>
                <Zap size={24} style={{ color: "#38bdf8", marginBottom: 8 }} />
                <div style={{ fontWeight: 600, fontSize: 14, color: "var(--text-primary)" }}>
                  Chọn một khóa học ở cột bên trái để xem cấu trúc &amp; Unlock
                </div>
                <div style={{ fontSize: 12, marginTop: 4 }}>
                  Hỗ trợ VideoTime / VideoTime Pro, Resource, Folder, Forum, View URL &amp; Manual Completion.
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
                        <span>· {courseState.completionSummary.totalSections} chương</span>
                        <span>· {courseState.completionSummary.totalModules} hoạt động</span>
                        {selectedCourse?.viewUrl && (
                          <a
                            href={selectedCourse.viewUrl}
                            target="_blank"
                            rel="noreferrer"
                            style={{ color: "#38bdf8", display: "inline-flex", alignItems: "center", gap: 3 }}
                          >
                            Mở trên LMS <ExternalLink size={11} />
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
                              })
                            }
                          >
                            <Zap size={13} /> Unlock song song ({selectedSectionIds.size} chương)
                          </button>
                        )}
                        <button
                          type="button"
                          className="btn btn-primary"
                          disabled={!courseState || loadingState}
                          onClick={() =>
                            handleRunUnlock({
                              mode: "course",
                              label: selectedCourse?.fullname || `Khóa #${selectedCourseId}`,
                            })
                          }
                        >
                          <Zap size={14} /> UNLOCK TẤT CẢ
                        </button>
                      </>
                    )}
                  </div>
                </div>

                {/* Unlock Options + Module Filter */}
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 10,
                    flexWrap: "wrap",
                    paddingTop: 8,
                    borderTop: "1px solid var(--border)",
                    fontSize: 12,
                  }}
                >
                  <div style={{ display: "flex", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
                    <label style={{ display: "inline-flex", alignItems: "center", gap: 5, cursor: "pointer" }} title="Chạy song song 8 luồng, bỏ qua video tức thì (~0.5s/bài)">
                      <input
                        type="checkbox"
                        checked={turboParallel}
                        onChange={(e) => setTurboParallel(e.target.checked)}
                      />
                      ⚡ Turbo 8 luồng (Skip Video)
                    </label>
                    <label style={{ display: "inline-flex", alignItems: "center", gap: 5, cursor: "pointer" }} title="Tự dùng AI tạo chủ đề + trả lời diễn đàn tham luận">
                      <input
                        type="checkbox"
                        checked={autoForum}
                        onChange={(e) => setAutoForum(e.target.checked)}
                      />
                      💬 AI Diễn đàn tham luận
                    </label>
                    <label style={{ display: "inline-flex", alignItems: "center", gap: 5, cursor: "pointer" }} title="Tự dùng AI làm & nộp câu hỏi ôn tập (tự làm lại nếu chưa đạt)">
                      <input
                        type="checkbox"
                        checked={autoQuiz}
                        onChange={(e) => setAutoQuiz(e.target.checked)}
                      />
                      🧠 AI Giải Quiz
                    </label>
                    <label style={{ display: "inline-flex", alignItems: "center", gap: 5, cursor: "pointer" }}>
                      <input
                        type="checkbox"
                        checked={forceUnlock}
                        onChange={(e) => setForceUnlock(e.target.checked)}
                      />
                      Chạy lại mục đã xong
                    </label>
                  </div>

                  <div style={{ display: "flex", gap: 4 }}>
                    {(
                      [
                        ["all", "Tất cả"],
                        ["incomplete", "Chưa xong"],
                        ["videotime", "Chỉ Video"],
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
                </div>

                {/* Live Progress Bar while Running */}
                {(unlockRunning || progress.total > 0) && (
                  <div
                    style={{
                      padding: "8px 10px",
                      borderRadius: 8,
                      background: "rgba(56, 189, 248, 0.08)",
                      border: "1px solid rgba(56, 189, 248, 0.28)",
                      display: "flex",
                      flexDirection: "column",
                      gap: 5,
                    }}
                  >
                    <div style={{ display: "flex", justifyContent: "space-between", fontSize: 12 }}>
                      <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                        {unlockRunning && <Loader2 size={13} className="spin" />}
                        {progress.label}
                      </span>
                      <span className="mono" style={{ color: "#34d399", fontWeight: 700 }}>
                        {progress.current}/{progress.total} ({pctProgress}%)
                      </span>
                    </div>
                    <div style={{ height: 5, borderRadius: 99, background: "rgba(148,163,184,0.2)", overflow: "hidden" }}>
                      <div
                        style={{
                          width: `${Math.min(100, pctProgress)}%`,
                          height: "100%",
                          background: "linear-gradient(90deg, #38bdf8, #34d399)",
                          transition: "width 0.25s ease",
                        }}
                      />
                    </div>
                  </div>
                )}
              </>
            )}
          </div>

          {/* Sections & Modules Tree */}
          {selectedCourseId && (
            <div className="card" style={{ padding: 12, display: "flex", flexDirection: "column", gap: 8, maxHeight: 460, overflowY: "auto" }}>
              {loadingState && !courseState ? (
                <div style={{ padding: 28, textAlign: "center", color: "var(--text-muted)" }}>
                  <Loader2 size={18} className="spin" />
                  <div style={{ marginTop: 6 }}>Đang tải các chương &amp; bài học...</div>
                </div>
              ) : (
                courseState?.sections.map((sec) => {
                  const visibleMods = sec.modules.filter((m) => {
                    if (m.module === "label") return false;
                    if (moduleFilter === "incomplete") return m.isTrackedUser && !m.isOverallComplete;
                    if (moduleFilter === "videotime") return m.module === "videotime";
                    return true;
                  });
                  if (visibleMods.length === 0 && moduleFilter !== "all") return null;

                  const trackedInSec = sec.modules.filter((m) => m.isTrackedUser);
                  const doneInSec = trackedInSec.filter((m) => m.isOverallComplete);
                  const isCollapsed = Boolean(collapsedSections[sec.id]);

                  return (
                    <div
                      key={sec.id}
                      style={{
                        border: "1px solid var(--border)",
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
                          background: "rgba(15, 23, 42, 0.55)",
                        }}
                      >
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
                          title="Tick nhiều chương để Unlock song song cùng lúc"
                          style={{ cursor: "pointer", flexShrink: 0 }}
                        />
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
                          }}
                        >
                          {isCollapsed ? <ChevronRight size={14} /> : <ChevronDown size={14} />}
                          <span>
                            {sec.number > 0 ? `Chương ${sec.number}: ` : ""}
                            {sec.title || `Section ${sec.number}`}
                          </span>
                          <span className="badge" style={{ fontSize: 10.5, marginLeft: 4 }}>
                            {doneInSec.length}/{trackedInSec.length}
                          </span>
                        </button>

                        <button
                          type="button"
                          className="btn btn-xs"
                          disabled={unlockRunning || visibleMods.length === 0}
                          onClick={() =>
                            handleRunUnlock({
                              mode: "section",
                              sectionId: sec.id,
                              label: sec.title || `Section ${sec.number}`,
                            })
                          }
                        >
                          <Play size={11} /> Unlock chương
                        </button>
                      </div>

                      {!isCollapsed && (
                        <div style={{ display: "flex", flexDirection: "column" }}>
                          {visibleMods.length === 0 ? (
                            <div style={{ padding: "8px 12px", fontSize: 12, color: "var(--text-muted)" }}>
                              Không có hoạt động nào trong chương này.
                            </div>
                          ) : (
                            visibleMods.map((mod) => {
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
                                      title={`${mod.name} (cmId: ${mod.id})`}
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
                                      title="Đánh dấu hoàn thành thủ công (nếu Moodle cho phép)"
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
                                        })
                                      }
                                    >
                                      <Zap size={11} /> Unlock
                                    </button>
                                  </div>
                                </div>
                              );
                            })
                          )}
                        </div>
                      )}
                    </div>
                  );
                })
              )}
            </div>
          )}

          {/* Live Log Console */}
          <div className="card" style={{ padding: 10, display: "flex", flexDirection: "column", gap: 6 }}>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
              <span style={{ fontSize: 12, fontWeight: 600, display: "inline-flex", alignItems: "center", gap: 6 }}>
                <Terminal size={13} style={{ color: "#38bdf8" }} />
                Live Unlock Log ({logs.length})
              </span>
              <button
                type="button"
                className="btn btn-xs btn-ghost"
                onClick={() => setLogs([])}
                disabled={logs.length === 0}
              >
                <Trash2 size={11} /> Xóa log
              </button>
            </div>
            <div
              className="mono"
              style={{
                height: 150,
                overflowY: "auto",
                background: "var(--bg-input)",
                border: "1px solid var(--border)",
                borderRadius: 8,
                padding: "8px 10px",
                fontSize: 11.5,
                lineHeight: 1.5,
              }}
            >
              {logs.length === 0 ? (
                <div style={{ color: "var(--text-muted)" }}>
                  Chưa có hoạt động nào. Kết nối MoodleSession và bấm Unlock để theo dõi log real-time.
                </div>
              ) : (
                logs.map((l) => (
                  <div
                    key={l.id}
                    style={{
                      color:
                        l.level === "success"
                          ? "#34d399"
                          : l.level === "error"
                            ? "#f87171"
                            : l.level === "warning"
                              ? "#fbbf24"
                              : "#cbd5e1",
                    }}
                  >
                    <span style={{ color: "#64748b", marginRight: 8 }}>[{l.time}]</span>
                    {l.text}
                  </div>
                ))
              )}
              <div ref={logEndRef} />
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
