import { useEffect, useState } from "react";
import {
  ArrowRight,
  BookOpen,
  Bot,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  ExternalLink,
  FileCode2,
  FileText,
  HelpCircle,
  Layers,
  Loader2,
  Lock,
  MessageCircleHeart,
  Play,
  Radio,
  RefreshCw,
  Rocket,
  Search,
  ShieldAlert,
  Sparkles,
  Square,
  Unlock,
  Video,
  X,
  Zap,
} from "lucide-react";
import type { TodayClassSummaryResponse } from "../api";
import type {
  CourseMeta,
  CourseResourceItem,
  CourseSyncConfig,
  CourseSyncRunState,
  LiveLessonActivity,
  LiveUnlockFeedItem,
  LiveUserStats,
  MultiCourseProgressItem,
  NormalizedCourse,
  NormalizedLesson,
  NormalizedSession,
  StudentProfile,
  UnlockRunState,
} from "../types";
import {
  estimateCourseRemainingSec,
  estimateSessionRemainingSec,
  formatEtaMinutes,
} from "../unlockEta";

interface SessionWorkspaceProps {
  forceHome?: boolean;
  liveUserStats?: LiveUserStats;
  todayClass?: TodayClassSummaryResponse | null;
  loadingTodayClass?: boolean;
  onRefreshTodayClass?: () => void;
  onJumpToCourseTab?: (courseId: string, tab: "unlock" | "classquiz" | "homework") => void;
  profile?: StudentProfile | null;
  courses?: NormalizedCourse[];
  onSelectCourse?: (courseId: string) => void;
  onQuickStartAllActive?: () => void;
  onOpenClassQuizTab?: () => void;
  onOpenHomeworkTab?: () => void;
  onOpenPttc1Tab?: () => void;
  onOpenGuide?: () => void;
  course: NormalizedCourse | null;
  courseMeta: CourseMeta | null;
  courseId: string | null;
  sessions: NormalizedSession[];
  courseResources: CourseResourceItem[];
  loadingResources: boolean;
  onReloadResources: () => void;
  focusSessionId?: string | null;
  onClearFocusSession?: () => void;
  loadingCourse: boolean;
  loadingSessionIds: Record<string, boolean>;
  busyActionKey: string | null;
  syncConfig: CourseSyncConfig;
  courseSyncRun: CourseSyncRunState;
  multiSyncRunning: boolean;
  multiSyncItems: MultiCourseProgressItem[];
  selectedMultiCourseIds: Set<string>;
  isAiReady: boolean;
  onChangeSyncConfig: (next: CourseSyncConfig) => void;
  onStartCourseSync: () => void;
  onAbortCourseSync: () => void;
  onStartMultiSync: () => void;
  onAbortMultiSync: () => void;
  onSyncAllFlashcards: () => void;
  syncingFlashcards: boolean;
  unlockRun: UnlockRunState;
  liveLessonMap?: Record<string, LiveLessonActivity>;
  liveUnlockFeed?: LiveUnlockFeedItem[];
  onReloadCourse: () => void;
  onLoadSessionDetail: (sessionId: string) => void;
  onUnlockSession: (session: NormalizedSession) => void;
  onAbortUnlock: () => void;
  onFlashcardAction: (session: NormalizedSession) => void;
  onSilentAiQuiz: (lesson: NormalizedLesson, sessionId: string) => void;
  onOpenQuizModal: (lesson: NormalizedLesson, sessionId: string) => void;
  onOpenSessionHomework: (sessionId: string) => void;
  onOpenSettings: () => void;
}

function formatQuizLockTime(lockedUntil?: string): string | null {
  if (!lockedUntil) return null;
  const ts = Date.parse(lockedUntil);
  if (!Number.isFinite(ts) || ts <= Date.now()) return null;
  return new Date(ts).toLocaleTimeString("vi-VN", { hour12: false });
}

function formatDuration(sec?: number): string | null {
  if (!sec || sec <= 0) return null;
  const mins = Math.floor(sec / 60);
  const rem = Math.round(sec % 60);
  if (mins === 0) return `${rem}s`;
  return rem > 0 ? `${mins}m ${rem}s` : `${mins}m`;
}

export function SessionWorkspace({
  forceHome = false,
  todayClass,
  loadingTodayClass = false,
  onRefreshTodayClass,
  onJumpToCourseTab,
  profile,
  courses = [],
  onQuickStartAllActive,
  onOpenClassQuizTab,
  onOpenHomeworkTab,
  onOpenPttc1Tab,
  onOpenGuide,
  course,
  courseMeta,
  courseId,
  sessions,
  courseResources,
  loadingResources,
  onReloadResources,
  focusSessionId,
  onClearFocusSession,
  loadingCourse,
  loadingSessionIds,
  busyActionKey,
  syncConfig,
  courseSyncRun,
  multiSyncRunning,
  multiSyncItems,
  selectedMultiCourseIds,
  isAiReady,
  onChangeSyncConfig,
  onStartCourseSync,
  onAbortCourseSync,
  onStartMultiSync,
  onAbortMultiSync,
  onSyncAllFlashcards,
  syncingFlashcards,
  unlockRun,
  liveLessonMap,
  liveUnlockFeed = [],
  onReloadCourse,
  onLoadSessionDetail,
  onUnlockSession,
  onAbortUnlock,
  onFlashcardAction,
  onSilentAiQuiz,
  onOpenQuizModal,
  onOpenSessionHomework,
  onOpenSettings,
}: SessionWorkspaceProps) {
  const [expandedSessions, setExpandedSessions] = useState<Record<string, boolean>>({});
  const [sessionFilter, setSessionFilter] = useState<"all" | "pending" | "done">("all");
  const [showResourcesDrawer, setShowResourcesDrawer] = useState(false);
  const [resourceSearch, setResourceSearch] = useState("");
  const [dismissedExtBanner, setDismissedExtBanner] = useState<boolean>(() => {
    try {
      return sessionStorage.getItem("dismiss_dual_ext_banner_v1") === "1";
    } catch {
      return false;
    }
  });

  // Reset slides drawer when switching course
  useEffect(() => {
    setShowResourcesDrawer(false);
    setResourceSearch("");
  }, [courseId]);

  // Auto-expand and scroll to session when jumping from Ctrl+K Global Search
  useEffect(() => {
    if (!focusSessionId || forceHome) return;
    const matched = sessions.find((s) => s.id === focusSessionId);
    if (!matched) return;
    setExpandedSessions((prev) => ({ ...prev, [focusSessionId]: true }));
    if (matched.lessons.length === 0 && !loadingSessionIds[focusSessionId]) {
      onLoadSessionDetail(focusSessionId);
    }
    setTimeout(() => {
      const el = document.getElementById(`session-card-${focusSessionId}`);
      el?.scrollIntoView({ behavior: "smooth", block: "center" });
    }, 80);
    onClearFocusSession?.();
  }, [focusSessionId, forceHome, loadingSessionIds, onClearFocusSession, onLoadSessionDetail, sessions]);

  // Auto-expand currently unlocking session (single or course-sync) so live per-lesson progress is immediately visible!
  const activeUnlockSessionId = unlockRun.running
    ? unlockRun.sessionId
    : courseSyncRun.running
      ? courseSyncRun.currentSessionId ?? null
      : null;

  useEffect(() => {
    if (!activeUnlockSessionId || forceHome) return;
    const matched = sessions.find((s) => s.id === activeUnlockSessionId);
    if (!matched) return;
    setExpandedSessions((prev) =>
      prev[activeUnlockSessionId] ? prev : { ...prev, [activeUnlockSessionId]: true }
    );
    if (matched.lessons.length === 0 && !loadingSessionIds[activeUnlockSessionId]) {
      onLoadSessionDetail(activeUnlockSessionId);
    }
  }, [activeUnlockSessionId, forceHome, loadingSessionIds, onLoadSessionDetail, sessions]);

  const toggleExpand = (session: NormalizedSession) => {
    const nextOpen = !expandedSessions[session.id];
    setExpandedSessions((prev) => ({ ...prev, [session.id]: nextOpen }));
    if (nextOpen && session.lessons.length === 0 && !loadingSessionIds[session.id]) {
      onLoadSessionDetail(session.id);
    }
  };

  const totalSessions = sessions.length;
  const completedSessions = sessions.filter((s) => s.completed).length;
  const lockedSessions = sessions.filter((s) => s.locked).length;
  const isSequential =
    courseMeta?.accessMode?.toUpperCase() === "SEQUENTIAL" ||
    (lockedSessions > 0 && courseMeta?.openLearning !== true);

  const currentActiveSession = sessions.find((s) => !s.locked && !s.completed) ?? null;
  const anyRunning =
    unlockRun.running || courseSyncRun.running || syncingFlashcards || multiSyncRunning;

  const unlockedFlashcardCount = sessions.filter(
    (s) => !s.locked && Boolean(s.flashcardDeckId)
  ).length;

  const visibleSessions = sessions.filter((s) => {
    if (sessionFilter === "pending") return !s.completed;
    if (sessionFilter === "done") return s.completed;
    return true;
  });

  const overallPct =
    totalSessions > 0 ? Math.round((completedSessions / totalSessions) * 100) : 0;

  return (
    <div className="clean-workspace">
      {/* Multi-Course Parallel Progress Banner (when running 2+ courses simultaneously) */}
      {(multiSyncRunning || multiSyncItems.length > 0) && (
        <section className="hero-card" style={{ borderColor: "var(--purple)" }}>
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 8, fontWeight: 700 }}>
              {multiSyncRunning ? (
                <Loader2 size={15} className="spin" style={{ color: "var(--purple)" }} />
              ) : (
                <CheckCircle2 size={15} style={{ color: "var(--success)" }} />
              )}
              <span>Unlock Song Song Nhiều Khóa ({multiSyncItems.length} khóa)</span>
            </div>
            {multiSyncRunning && (
              <button type="button" className="btn btn-xs btn-danger" onClick={onAbortMultiSync}>
                <Square size={11} /> Dừng tất cả
              </button>
            )}
          </div>
          <div className="multi-sync-grid">
            {multiSyncItems.map((item) => (
              <div key={item.courseId} className="multi-sync-item">
                <div style={{ display: "flex", justifyContent: "space-between", gap: 6, fontWeight: 600, fontSize: 12.5 }}>
                  <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                    {item.courseName}
                  </span>
                  <span
                    className={`badge ${
                      item.done
                        ? item.hasWarning
                          ? "badge-warning"
                          : "badge-success"
                        : "badge-accent"
                    }`}
                  >
                    {item.completedSessions}/{item.totalSessions} (+{item.sessionsCompletedNow})
                  </span>
                </div>
                <div
                  style={{
                    fontSize: 11.5,
                    color: item.waitingMessage || item.hasWarning
                      ? "var(--warning)"
                      : "var(--text-secondary)",
                    marginTop: 4,
                  }}
                >
                  {item.waitingMessage || item.status}
                </div>
              </div>
            ))}
          </div>
        </section>
      )}

      {/* Course Header & 1-Click Turbo Unlock Bar */}
      {courseId && !forceHome && (
        <section className="hero-card">
          <div className="hero-top">
            <div style={{ minWidth: 0, flex: 1 }}>
              <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                <h2 style={{ margin: 0, fontSize: 16, fontWeight: 700 }}>
                  {course?.name || `Course ${courseId}`}
                </h2>
                {totalSessions > 0 && (
                  <span className="badge badge-success">
                    {completedSessions}/{totalSessions} buổi ({overallPct}%)
                  </span>
                )}
                {lockedSessions > 0 && (
                  <span className="badge">
                    <Lock size={10} /> {lockedSessions} đang khóa
                  </span>
                )}
              </div>

              {totalSessions > 0 && (
                <div className="progress-track" style={{ marginTop: 8, height: 6 }}>
                  <div className="progress-fill" style={{ width: `${overallPct}%` }} />
                </div>
              )}
            </div>

            <div className="btn-group">
              {selectedMultiCourseIds.size >= 2 ? (
                <button
                  type="button"
                  className="btn btn-sm"
                  style={{
                    borderColor: "rgba(167, 139, 250, 0.5)",
                    background: "rgba(167, 139, 250, 0.14)",
                    color: "var(--purple)",
                    fontWeight: 600,
                  }}
                  disabled={anyRunning}
                  onClick={onStartMultiSync}
                  title="Chạy song song các khóa đã tick ở cột trái để chồng thời gian chờ video lên nhau (nhanh gấp 2-5x)"
                >
                  <Zap size={13} />
                  Unlock song song ({selectedMultiCourseIds.size} khóa)
                </button>
              ) : (
                (() => {
                  const activeMultiCount = courses.filter(
                    (c) =>
                      (c.totalSessions ?? 0) > 0 &&
                      (c.completedSessions ?? 0) < (c.totalSessions ?? 0) &&
                      ((c.completedSessions ?? 0) > 0 ||
                        (c.progressPercent ?? 0) > 0 ||
                        c.status === "in_progress")
                  ).length;
                  if (activeMultiCount < 2 || !onQuickStartAllActive) return null;
                  const capped = Math.min(5, activeMultiCount);
                  return (
                    <button
                      type="button"
                      className="btn btn-sm"
                      style={{
                        borderColor: "rgba(129, 140, 248, 0.45)",
                        background: "rgba(99, 102, 241, 0.14)",
                        color: "#c7d2fe",
                        fontWeight: 600,
                      }}
                      disabled={anyRunning}
                      onClick={onQuickStartAllActive}
                      title="1-Click chạy song song tối đa 5 môn đang học cùng lúc để phá trần 3× trên môn tuần tự"
                    >
                      <Rocket size={13} />
                      Song song {capped} môn đang học
                    </button>
                  );
                })()
              )}

              {courseSyncRun.running ? (
                <button type="button" className="btn btn-danger" onClick={onAbortCourseSync}>
                  <Square size={13} /> Dừng UNLOCK
                </button>
              ) : (
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={anyRunning || sessions.length === 0}
                  onClick={onStartCourseSync}
                >
                  <Zap size={14} />
                  UNLOCK TẤT CẢ
                </button>
              )}

              {unlockedFlashcardCount > 0 && (
                <button
                  type="button"
                  className="btn btn-sm btn-success"
                  disabled={anyRunning}
                  onClick={onSyncAllFlashcards}
                  title="Unlock nhanh toàn bộ bộ Flashcard các buổi đã mở"
                >
                  {syncingFlashcards ? <Loader2 size={13} className="spin" /> : <Layers size={13} />}
                  Flashcard ({unlockedFlashcardCount})
                </button>
              )}

              <button
                type="button"
                className={`btn btn-sm ${showResourcesDrawer ? "btn-primary" : ""}`}
                onClick={() => {
                  const next = !showResourcesDrawer;
                  setShowResourcesDrawer(next);
                  if (next && courseResources.length === 0 && !loadingResources) {
                    onReloadResources();
                  }
                }}
                title="Xem/tải nhanh toàn bộ Slide bài giảng & Tài liệu lớp học"
              >
                {loadingResources ? <Loader2 size={13} className="spin" /> : <BookOpen size={13} />}
                Slide & Tài liệu
                {courseResources.length > 0 && ` (${courseResources.length})`}
              </button>

              <button
                type="button"
                className="btn btn-sm"
                onClick={onReloadCourse}
                disabled={loadingCourse}
                title="Tải lại tiến độ mới nhất từ LMS"
              >
                {loadingCourse ? <Loader2 size={13} className="spin" /> : <RefreshCw size={13} />}
              </button>
            </div>
          </div>

          {/* Slim Control Row */}
          <div className="hero-controls">
            <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
              <label style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 12, color: "var(--text-secondary)" }}>
                <span>Số buổi/lượt:</span>
                <select
                  className="select"
                  style={{ width: 125, padding: "4px 8px", fontSize: 12 }}
                  value={syncConfig.maxSessions}
                  onChange={(e) =>
                    onChangeSyncConfig({ ...syncConfig, maxSessions: Number(e.target.value) || 0 })
                  }
                >
                  <option value={0}>Tất cả còn lại</option>
                  <option value={1}>1 buổi</option>
                  <option value={3}>3 buổi</option>
                  <option value={5}>5 buổi</option>
                  <option value={10}>10 buổi</option>
                </select>
              </label>

              <label className="check-pill">
                <input
                  type="checkbox"
                  checked={syncConfig.waitForVideoDone}
                  onChange={() =>
                    onChangeSyncConfig({
                      ...syncConfig,
                      waitForVideoDone: !syncConfig.waitForVideoDone,
                    })
                  }
                />
                Chờ chốt video (ngưỡng 3×)
              </label>

              <label
                className="check-pill"
                title="Chế độ Debug an toàn: chạy tuần tự 1 buổi × 1 bài để dễ lần dấu khi gặp môn lỗi lạ"
              >
                <input
                  type="checkbox"
                  checked={Boolean(syncConfig.debugSequential)}
                  onChange={() =>
                    onChangeSyncConfig({
                      ...syncConfig,
                      debugSequential: !syncConfig.debugSequential,
                    })
                  }
                />
                Debug 1 luồng
              </label>

              {!isAiReady && (
                <button
                  type="button"
                  className="btn btn-xs btn-ghost"
                  style={{ color: "var(--warning)" }}
                  onClick={onOpenSettings}
                >
                  ⚠ Chưa có AI Key — bấm để nhập
                </button>
              )}
            </div>

            <div className="btn-group">
              <button
                type="button"
                className={`btn btn-xs ${sessionFilter === "all" ? "btn-primary" : ""}`}
                onClick={() => setSessionFilter("all")}
              >
                Tất cả ({totalSessions})
              </button>
              <button
                type="button"
                className={`btn btn-xs ${sessionFilter === "pending" ? "btn-primary" : ""}`}
                onClick={() => setSessionFilter("pending")}
              >
                Chưa xong ({totalSessions - completedSessions})
              </button>
              <button
                type="button"
                className={`btn btn-xs ${sessionFilter === "done" ? "btn-success" : ""}`}
                onClick={() => setSessionFilter("done")}
              >
                Xong ({completedSessions})
              </button>
            </div>
          </div>

          {/* Live Run Progress (Course Sync or Single Session) */}
          {(courseSyncRun.running || courseSyncRun.done) && courseSyncRun.courseId === courseId && (
            <div className="run-status-banner">
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                <div style={{ display: "flex", alignItems: "center", gap: 8, fontWeight: 600 }}>
                  {courseSyncRun.running ? (
                    <Loader2 size={14} className="spin" style={{ color: "var(--accent)" }} />
                  ) : (
                    <CheckCircle2 size={14} style={{ color: "var(--success)" }} />
                  )}
                  <span>{courseSyncRun.currentSessionLabel || "Đang xử lý..."}</span>
                </div>
                <div className="btn-group">
                  {courseSyncRun.running && (() => {
                    const eta = formatEtaMinutes(
                      estimateCourseRemainingSec(sessions, syncConfig.maxSessions)
                    );
                    return (
                      <span className="badge badge-accent" title={`Dự kiến hoàn thành lúc ${eta.finishAtLabel}`}>
                        <Clock size={10} /> Còn {eta.durationLabel} (~{eta.finishAtLabel})
                      </span>
                    );
                  })()}
                  <span className="badge badge-success">+{courseSyncRun.sessionsCompletedNow} buổi</span>
                  <span className="badge">OK: {courseSyncRun.succeeded}</span>
                  {courseSyncRun.failed > 0 && (
                    <span className="badge badge-danger">Lỗi: {courseSyncRun.failed}</span>
                  )}
                  {courseSyncRun.durationMs !== undefined && (
                    <span className="badge">{(courseSyncRun.durationMs / 1000).toFixed(1)}s</span>
                  )}
                </div>
              </div>
              <div style={{ fontSize: 12, color: courseSyncRun.waitingMessage ? "var(--warning)" : "var(--text-secondary)" }}>
                {courseSyncRun.waitingMessage ? (
                  <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                    <Clock size={12} /> {courseSyncRun.waitingMessage}
                  </span>
                ) : (
                  courseSyncRun.currentStepLabel
                )}
              </div>
              {liveUnlockFeed.length > 0 && (
                <div
                  style={{
                    marginTop: 6,
                    paddingTop: 6,
                    borderTop: "1px solid rgba(148, 163, 184, 0.16)",
                    display: "flex",
                    flexDirection: "column",
                    gap: 3,
                    maxHeight: 86,
                    overflowY: "auto",
                  }}
                >
                  {liveUnlockFeed.slice(0, 5).map((item) => (
                    <div
                      key={item.id}
                      style={{
                        fontSize: 11.5,
                        display: "flex",
                        alignItems: "center",
                        gap: 6,
                        color:
                          item.kind === "ok"
                            ? "#34d399"
                            : item.kind === "err"
                              ? "#f87171"
                              : item.kind === "wait"
                                ? "#fbbf24"
                                : "#7dd3fc",
                      }}
                    >
                      <span className="mono" style={{ opacity: 0.65, fontSize: 10.5, flexShrink: 0 }}>
                        {item.time}
                      </span>
                      <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                        {item.kind === "ok" ? "✓" : item.kind === "err" ? "✕" : item.kind === "wait" ? "⏳" : "•"}{" "}
                        {item.text}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {(unlockRun.running || unlockRun.done) && unlockRun.sessionId && (
            <div className="run-status-banner">
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
                <div style={{ display: "flex", alignItems: "center", gap: 8, fontWeight: 600 }}>
                  {unlockRun.running ? (
                    <Loader2 size={14} className="spin" style={{ color: "var(--accent)" }} />
                  ) : (
                    <CheckCircle2 size={14} style={{ color: "var(--success)" }} />
                  )}
                  <span>{unlockRun.sessionName}</span>
                </div>
                <div className="btn-group">
                  {unlockRun.running && (() => {
                    const activeSess = sessions.find((s) => s.id === unlockRun.sessionId);
                    const eta = formatEtaMinutes(
                      activeSess ? estimateSessionRemainingSec(activeSess) : 90
                    );
                    return (
                      <span className="badge badge-accent" title={`Dự kiến hoàn thành lúc ${eta.finishAtLabel}`}>
                        <Clock size={10} /> Còn {eta.durationLabel} (~{eta.finishAtLabel})
                      </span>
                    );
                  })()}
                  <span className="badge badge-success">OK: {unlockRun.succeeded}</span>
                  {unlockRun.failed > 0 && <span className="badge badge-danger">Lỗi: {unlockRun.failed}</span>}
                  {unlockRun.durationMs !== undefined && (
                    <span className="badge">{(unlockRun.durationMs / 1000).toFixed(1)}s</span>
                  )}
                  {unlockRun.running && (
                    <button type="button" className="btn btn-xs btn-danger" onClick={onAbortUnlock}>
                      <Square size={10} /> Dừng
                    </button>
                  )}
                </div>
              </div>
              <div style={{ fontSize: 12, color: "var(--text-secondary)" }}>{unlockRun.currentLabel}</div>
              {liveUnlockFeed.length > 0 && (
                <div
                  style={{
                    marginTop: 6,
                    paddingTop: 6,
                    borderTop: "1px solid rgba(148, 163, 184, 0.16)",
                    display: "flex",
                    flexDirection: "column",
                    gap: 3,
                    maxHeight: 86,
                    overflowY: "auto",
                  }}
                >
                  {liveUnlockFeed.slice(0, 5).map((item) => (
                    <div
                      key={item.id}
                      style={{
                        fontSize: 11.5,
                        display: "flex",
                        alignItems: "center",
                        gap: 6,
                        color:
                          item.kind === "ok"
                            ? "#34d399"
                            : item.kind === "err"
                              ? "#f87171"
                              : item.kind === "wait"
                                ? "#fbbf24"
                                : "#7dd3fc",
                      }}
                    >
                      <span className="mono" style={{ opacity: 0.65, fontSize: 10.5, flexShrink: 0 }}>
                        {item.time}
                      </span>
                      <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                        {item.kind === "ok" ? "✓" : item.kind === "err" ? "✕" : item.kind === "wait" ? "⏳" : "•"}{" "}
                        {item.text}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </section>
      )}

      {/* Collapsible Slides & Class Resources Panel */}
      {courseId && !forceHome && showResourcesDrawer && (
        <section
          className="hero-card"
          style={{
            borderColor: "rgba(56, 189, 248, 0.42)",
            background: "linear-gradient(135deg, rgba(14, 165, 233, 0.08) 0%, rgba(14, 18, 28, 0.94) 60%)",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, flexWrap: "wrap" }}>
            <div style={{ display: "flex", alignItems: "center", gap: 8, fontWeight: 700, fontSize: 13.5 }}>
              <BookOpen size={15} style={{ color: "#38bdf8" }} />
              <span>Kho Slide & Tài nguyên buổi học ({courseResources.length})</span>
            </div>
            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <div style={{ position: "relative", display: "flex", alignItems: "center" }}>
                <Search size={12} style={{ position: "absolute", left: 9, color: "var(--text-muted)" }} />
                <input
                  type="text"
                  className="input"
                  style={{ paddingLeft: 26, height: 28, fontSize: 12, width: 200 }}
                  placeholder="Lọc slide / tài liệu..."
                  value={resourceSearch}
                  onChange={(e) => setResourceSearch(e.target.value)}
                />
              </div>
              <button
                type="button"
                className="btn btn-xs"
                onClick={onReloadResources}
                disabled={loadingResources}
                title="Tải lại slide & tài liệu"
              >
                {loadingResources ? <Loader2 size={12} className="spin" /> : <RefreshCw size={12} />}
              </button>
              <button
                type="button"
                className="btn btn-xs btn-ghost"
                onClick={() => setShowResourcesDrawer(false)}
              >
                <X size={13} />
              </button>
            </div>
          </div>

          {loadingResources && courseResources.length === 0 ? (
            <div style={{ padding: "16px 0", fontSize: 12.5, color: "var(--text-muted)", display: "flex", alignItems: "center", gap: 8 }}>
              <Loader2 size={14} className="spin" /> Đang tải kho slide & tài liệu từ LMS...
            </div>
          ) : (() => {
            const q = resourceSearch.trim().toLowerCase();
            const filtered = q
              ? courseResources.filter(
                  (r) =>
                    r.title.toLowerCase().includes(q) ||
                    (r.sessionName || "").toLowerCase().includes(q) ||
                    (r.description || "").toLowerCase().includes(q)
                )
              : courseResources;

            if (filtered.length === 0) {
              return (
                <div style={{ padding: "14px 0", fontSize: 12.5, color: "var(--text-muted)" }}>
                  {courseResources.length === 0
                    ? "Khóa học này chưa có slide hoặc tài nguyên đính kèm trên LMS."
                    : `Không có tài liệu nào khớp "${resourceSearch.trim()}".`}
                </div>
              );
            }

            return (
              <div
                style={{
                  display: "grid",
                  gridTemplateColumns: "repeat(auto-fill, minmax(260px, 1fr))",
                  gap: 8,
                  marginTop: 10,
                  maxHeight: 260,
                  overflowY: "auto",
                  paddingRight: 4,
                }}
              >
                {filtered.map((res) => (
                  <a
                    key={res.id}
                    href={res.url}
                    target="_blank"
                    rel="noreferrer"
                    style={{
                      display: "flex",
                      flexDirection: "column",
                      gap: 5,
                      padding: "10px 12px",
                      borderRadius: 10,
                      border: "1px solid var(--border)",
                      background: "rgba(15, 23, 42, 0.72)",
                      textDecoration: "none",
                      color: "var(--text-primary)",
                      transition: "border-color 0.15s ease",
                    }}
                  >
                    <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
                      <span
                        className={`badge ${res.source === "slide" ? "badge-accent" : "badge-purple"}`}
                        style={{ fontSize: 10 }}
                      >
                        {res.source === "slide" ? "SLIDE" : "TÀI LIỆU"}
                        {res.sessionPosition !== undefined ? ` · B${res.sessionPosition}` : ""}
                      </span>
                      <ExternalLink size={12} style={{ color: "#38bdf8", flexShrink: 0 }} />
                    </div>
                    <div style={{ fontSize: 12.5, fontWeight: 600, lineHeight: 1.35 }}>
                      {res.title}
                    </div>
                    {res.sessionName && res.sessionName !== res.title && (
                      <div style={{ fontSize: 11, color: "var(--text-muted)" }}>
                        {res.sessionName}
                      </div>
                    )}
                  </a>
                ))}
              </div>
            );
          })()}
        </section>
      )}

      {/* Sessions List */}
      <div className="sessions-scroll">
        {forceHome ? (
          (() => {
            const isCompleted = (c: NormalizedCourse) =>
              c.status === "completed" ||
              (c.progressPercent !== undefined && c.progressPercent >= 100) ||
              (c.totalSessions !== undefined &&
                c.totalSessions > 0 &&
                (c.completedSessions ?? 0) >= c.totalSessions);
            const isInProg = (c: NormalizedCourse) =>
              !isCompleted(c) &&
              ((c.completedSessions ?? 0) > 0 ||
                (c.progressPercent !== undefined && c.progressPercent > 0) ||
                c.status === "in_progress");

            const activeCourses = courses
              .filter(isInProg)
              .sort((a, b) => (b.completedSessions ?? 0) - (a.completedSessions ?? 0));
            const completedCount = courses.filter(isCompleted).length;
            const totalDoneSessions = courses.reduce((s, c) => s + (c.completedSessions ?? 0), 0);
            const totalAllSessions = courses.reduce((s, c) => s + (c.totalSessions ?? 0), 0);
            let ptitHasSession = false;
            try {
              const rawPtit = localStorage.getItem("pttc1_lms_config_v1");
              if (rawPtit) {
                const parsed = JSON.parse(rawPtit) as { moodleSession?: string };
                ptitHasSession = Boolean(parsed?.moodleSession?.trim());
              }
            } catch {
              // ignore storage errors
            }

            return (
              <div className="swiss-home">
                {/* 1. Futuristic Spatial Command Header + Glass Telemetry Cluster (~94px, stays above fold!) */}
                <header className="swiss-home-header spatial-card">
                  <div className="swiss-status-beam" aria-hidden="true" />
                  <div className="swiss-card-grid-bg" aria-hidden="true" />
                  <div className="swiss-home-brand-block">
                    <h1 className="swiss-home-h1">TINH HOA RIKKEI</h1>
                    <p className="swiss-home-sub">
                      {profile ? (
                        <>
                          <span className="swiss-status-dot dot-online has-ping" aria-hidden="true" />
                          <span>
                            Xin chào, <strong>{profile.fullName}</strong> · Hệ thống đã sẵn sàng
                          </span>
                        </>
                      ) : (
                        <>
                          <span className="swiss-status-dot dot-accent has-ping" aria-hidden="true" />
                          <span>
                            Tự động hóa tiến độ &amp; bài tập cho <strong>Rikkei</strong> và <strong>PTIT</strong>
                          </span>
                        </>
                      )}
                    </p>
                  </div>

                  {profile ? (
                    <div className="swiss-telemetry-cluster" aria-label="Tiến độ học tập">
                      <div className="swiss-tel-item">
                        <span className="swiss-tel-num tel-indigo mono">{activeCourses.length}</span>
                        <span className="swiss-tel-lbl">Đang học</span>
                      </div>
                      <span className="swiss-tel-sep" aria-hidden="true" />
                      <div className="swiss-tel-item">
                        <span className="swiss-tel-num tel-emerald mono">{completedCount}</span>
                        <span className="swiss-tel-lbl">Hoàn thành</span>
                      </div>
                      <span className="swiss-tel-sep" aria-hidden="true" />
                      <div className="swiss-tel-item">
                        <span className="swiss-tel-num mono">
                          {totalDoneSessions}
                          <small className="swiss-tel-denom">/{totalAllSessions || courses.length}</small>
                        </span>
                        <span className="swiss-tel-lbl">Buổi mở khóa</span>
                      </div>
                    </div>
                  ) : (
                    <div className="swiss-inline-kpis" aria-label="Trạng thái kết nối">
                      <button
                        type="button"
                        className="swiss-kpi-chip swiss-kpi-btn"
                        onClick={onOpenSettings}
                        title="Kết nối Token LMS Rikkei"
                      >
                        <span className="swiss-status-dot dot-muted" aria-hidden="true" />
                        Rikkei: Chưa đăng nhập
                      </button>
                      <button
                        type="button"
                        className="swiss-kpi-chip swiss-kpi-btn"
                        onClick={onOpenPttc1Tab}
                        title="Mở LMS PTIT"
                      >
                        <span
                          className={`swiss-status-dot ${ptitHasSession ? "dot-online" : "dot-accent"} has-ping`}
                          aria-hidden="true"
                        />
                        PTIT: {ptitHasSession ? "Đã kết nối" : "Sẵn sàng"}
                      </button>
                      <button
                        type="button"
                        className="swiss-kpi-chip swiss-kpi-btn"
                        onClick={onOpenSettings}
                        title="Cấu hình AI"
                      >
                        <span
                          className={`swiss-status-dot ${isAiReady ? "dot-online" : "dot-muted"}`}
                          aria-hidden="true"
                        />
                        AI: {isAiReady ? "Sẵn sàng" : "Chưa bật"}
                      </button>
                    </div>
                  )}
                </header>

                {/* 1B. Smart "Hôm nay học gì?" + Live Class Quiz Radar (auto-detected from Access Token!) */}
                {profile && (todayClass?.items?.length || loadingTodayClass) ? (
                  <section className="swiss-today-card spatial-card" aria-label="Lịch học & Quiz hôm nay">
                    <div className="swiss-today-top">
                      <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                        <span className="swiss-today-kicker">
                          <span className="swiss-status-dot dot-online has-ping" aria-hidden="true" />
                          {todayClass?.isScheduledToday ? "Lịch học hôm nay" : "Lớp đang theo học"}
                        </span>
                        {todayClass?.todayLabel && (
                          <span className="swiss-today-date mono">{todayClass.todayLabel}</span>
                        )}
                      </div>
                      {onRefreshTodayClass && (
                        <button
                          type="button"
                          className="btn btn-xs btn-ghost"
                          onClick={onRefreshTodayClass}
                          disabled={loadingTodayClass}
                          title="Quét lại buổi mới mở & Quiz Lớp đang mở"
                        >
                          <RefreshCw size={12} className={loadingTodayClass ? "spin" : ""} />
                          Quét buổi &amp; Quiz
                        </button>
                      )}
                    </div>

                    {loadingTodayClass && !todayClass?.items?.length ? (
                      <div style={{ fontSize: 12.5, color: "#94a3b8", display: "flex", alignItems: "center", gap: 8 }}>
                        <Loader2 size={14} className="spin" /> Đang quét lịch học, buổi mới mở &amp; Quiz Lớp từ token...
                      </div>
                    ) : (
                      <div className="swiss-today-list">
                        {(todayClass?.items ?? []).map((item, idx) => (
                          <div key={`${item.courseId}-${item.classId}-${idx}`} className="swiss-today-row">
                            <div className="swiss-today-info">
                              <div className="swiss-today-course">
                                <strong>{item.courseName}</strong>
                                {item.timeRange && (
                                  <span className="swiss-today-meta mono">{item.timeRange}</span>
                                )}
                                {item.room && <span className="swiss-today-meta">{item.room}</span>}
                                {item.activeQuiz && (
                                  <span className="swiss-today-quiz-live">
                                    ● Quiz đang mở ({item.activeQuiz.questionCount} câu)
                                  </span>
                                )}
                              </div>
                              <div className="swiss-today-session">
                                {item.latestSession ? (
                                  <>
                                    Buổi mới nhất: <strong>S{item.latestSession.position} · {item.latestSession.name}</strong>{" "}
                                    <span className="mono" style={{ color: "#94a3b8" }}>
                                      ({item.latestSession.completedLessons}/{item.latestSession.totalLessons} bài)
                                    </span>
                                  </>
                                ) : (
                                  <span>{item.progressLabel || item.className || "Đang hoạt động"}</span>
                                )}
                              </div>
                            </div>

                            <div className="swiss-today-actions">
                              {onJumpToCourseTab && item.courseId && (
                                <>
                                  <button
                                    type="button"
                                    className={`btn btn-xs ${item.activeQuiz ? "btn-primary" : ""}`}
                                    onClick={() => onJumpToCourseTab(item.courseId, "classquiz")}
                                  >
                                    <Radio size={12} /> {item.activeQuiz ? "Vào làm Quiz ngay" : "Quiz Lớp"}
                                  </button>
                                  <button
                                    type="button"
                                    className="btn btn-xs"
                                    onClick={() => onJumpToCourseTab(item.courseId, "unlock")}
                                  >
                                    <Zap size={12} /> Unlock
                                  </button>
                                  <button
                                    type="button"
                                    className="btn btn-xs"
                                    onClick={() => onJumpToCourseTab(item.courseId, "homework")}
                                  >
                                    <FileCode2 size={12} /> Bài Tập
                                  </button>
                                </>
                              )}
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </section>
                ) : null}

                {/* 2. Dismissible Dual-LMS Extension Spotlight Strip (with Mandatory Pre-Login Notice) */}
                {onOpenGuide && !dismissedExtBanner && (
                  <div className="swiss-ext-banner spatial-card">
                    <div className="swiss-status-beam" aria-hidden="true" />
                    <button
                      type="button"
                      className="swiss-ext-main-btn"
                      onClick={onOpenGuide}
                    >
                      <div className="swiss-ext-icon" aria-hidden="true">
                        <Zap size={17} />
                      </div>
                      <div className="swiss-ext-body">
                        <div className="swiss-ext-head">
                          <span className="swiss-ext-title">
                            Đã có Extension đăng nhập nhanh LMS RIKKEI &amp; LMS PTIT
                          </span>
                          <span className="swiss-ext-pill">Mới · 1-Click</span>
                        </div>
                        <p className="swiss-ext-note">
                          <span className="swiss-ext-note-label">Lưu ý bắt buộc:</span> Phải đăng nhập sẵn trên web{" "}
                          <code>lms-student.rikkei.edu.vn</code> / <code>lms.pttc1.edu.vn</code> trước trên Chrome mới lấy được token đăng nhập.
                        </p>
                      </div>
                      <span className="swiss-ext-cta">
                        Xem hướng dẫn
                        <ArrowRight size={14} className="swiss-cta-arrow" aria-hidden="true" />
                      </span>
                    </button>
                    <button
                      type="button"
                      className="swiss-ext-close"
                      title="Ẩn thông báo này trong phiên hiện tại"
                      aria-label="Ẩn thông báo Extension"
                      onClick={() => {
                        setDismissedExtBanner(true);
                        try {
                          sessionStorage.setItem("dismiss_dual_ext_banner_v1", "1");
                        } catch {
                          // ignore
                        }
                      }}
                    >
                      <X size={14} />
                    </button>
                  </div>
                )}

                {/* 3. 2 Symmetric Platform Cards (100% visible above the fold, ZERO redundant static chips!) */}
                <section className="swiss-platform-grid" aria-label="Nền tảng hỗ trợ">
                  {onOpenPttc1Tab && (
                    <div className="swiss-platform-card swiss-platform-featured spatial-card spatial-card-interactive">
                      <div className="swiss-card-grid-bg" aria-hidden="true" />
                      <div className="swiss-platform-top">
                        <span className="swiss-platform-tag">
                          <span className="swiss-status-dot dot-online has-ping" aria-hidden="true" />
                          Mới ra mắt
                        </span>
                        <span className="swiss-platform-speed mono">~2.5s / chương</span>
                      </div>
                      <h2 className="swiss-platform-title">Unlock LMS PTIT</h2>
                      <p className="swiss-platform-desc">
                        Bỏ qua video tức thì, tự động hoàn thành diễn đàn tham luận, giải quiz ôn tập 9–10/10 và mở khóa liên hoàn các chương bị khóa.
                      </p>
                      <div className="swiss-platform-links">
                        <button
                          type="button"
                          className="swiss-btn-primary"
                          onClick={onOpenPttc1Tab}
                        >
                          <Zap size={14} aria-hidden="true" />
                          Mở Unlock LMS PTIT
                          <ArrowRight size={14} className="swiss-cta-arrow" aria-hidden="true" />
                        </button>
                      </div>
                    </div>
                  )}

                  <div className="swiss-platform-card swiss-platform-rikkei spatial-card spatial-card-interactive">
                    <div className="swiss-card-grid-bg" aria-hidden="true" />
                    <div className="swiss-platform-top">
                      <span className="swiss-platform-tag swiss-tag-muted">
                        <span
                          className={`swiss-status-dot ${profile ? "dot-online has-ping" : "dot-accent"}`}
                          aria-hidden="true"
                        />
                        Rikkei LMS
                      </span>
                      <span className="swiss-platform-speed mono">
                        {profile ? "Đã kết nối" : "Multi-Course"}
                      </span>
                    </div>
                    <h2 className="swiss-platform-title">Rikkei LMS Studio</h2>
                    <p className="swiss-platform-desc">
                      Đồng bộ buổi học song song nhiều môn, canh Radar Quiz đầu/cuối giờ theo thời gian thực và giải bài tập lập trình trong VS Code Mini.
                    </p>
                    <div className="swiss-platform-links">
                      {!profile && onOpenSettings ? (
                        <button
                          type="button"
                          className="swiss-btn-primary"
                          onClick={onOpenSettings}
                        >
                          <Unlock size={14} aria-hidden="true" />
                          Đăng nhập Rikkei LMS
                        </button>
                      ) : (
                        <>
                          {onQuickStartAllActive && activeCourses.length >= 2 && (
                            <button
                              type="button"
                              className="swiss-btn-primary"
                              onClick={onQuickStartAllActive}
                              disabled={anyRunning}
                            >
                              <Rocket size={13} aria-hidden="true" /> Unlock song song ({activeCourses.length})
                            </button>
                          )}
                          {onOpenClassQuizTab && (
                            <button type="button" className="swiss-btn-secondary" onClick={onOpenClassQuizTab}>
                              <Radio size={13} aria-hidden="true" /> Quiz Lớp
                            </button>
                          )}
                          {onOpenHomeworkTab && (
                            <button type="button" className="swiss-btn-secondary" onClick={onOpenHomeworkTab}>
                              <FileCode2 size={13} aria-hidden="true" /> Bài Tập &amp; IDE
                            </button>
                          )}
                        </>
                      )}
                    </div>
                  </div>
                </section>

                {/* 3.5 Always-Visible What's New Updates Strip on Home */}
                <section className="home-updates-section spatial-card" aria-label="Cập nhật tính năng mới">
                  <div className="home-updates-head">
                    <div className="home-updates-title-row">
                      <Sparkles size={14} style={{ color: "#a5b4fc" }} />
                      <span className="home-updates-title">Tính năng vừa cập nhật · v2.3</span>
                      <span className="sig-new-tag is-emerald">NEW</span>
                    </div>
                    <span className="home-updates-sub">Bấm vào từng mục để trải nghiệm ngay</span>
                  </div>

                  <div className="home-updates-grid">
                    <button
                      type="button"
                      className="home-update-item"
                      onClick={() => onOpenHomeworkTab?.()}
                    >
                      <div className="home-update-top">
                        <span className="home-update-name">Ngoại Ngữ · Google Drive Repo</span>
                        <span className="sig-new-tag">NEW</span>
                      </div>
                      <p className="home-update-desc">
                        Thu âm giọng thật, Teleprompter, chấm phát âm, cắt im lặng .WAV, gộp ảnh vở PDF &amp; quét QR từ ĐT → tự mở Public trên Drive và nộp thẳng LMS.
                      </p>
                    </button>

                    <button
                      type="button"
                      className="home-update-item"
                      onClick={() => onOpenGuide?.()}
                    >
                      <div className="home-update-top">
                        <span className="home-update-name">Extension v2.3 · Tự copy Key/Token</span>
                        <span className="sig-new-tag is-emerald">NEW</span>
                      </div>
                      <p className="home-update-desc">
                        1-Click đăng nhập đồng thời Rikkei &amp; PTIT (Win/macOS/Android). Copy GitHub Token hoặc Gemini Key là tự bắn thẳng vào Web không cần dán tay.
                      </p>
                    </button>

                    <button
                      type="button"
                      className="home-update-item"
                      onClick={() => onOpenHomeworkTab?.()}
                    >
                      <div className="home-update-top">
                        <span className="home-update-name">AI Giải Bài Tập &amp; Bảng Lọc S1 → Sn</span>
                        <span className="sig-new-tag">NEW</span>
                      </div>
                      <p className="home-update-desc">
                        Đọc trọn vẹn kiem_tra.py, tự chuyển AI tốt nhất khi timeout, chặn lặp code cũ 3 vòng tự sửa và lọc Đạt · Không đạt · Đã nộp · Chưa nộp.
                      </p>
                    </button>

                    <button
                      type="button"
                      className="home-update-item"
                      onClick={() => onOpenPttc1Tab?.()}
                    >
                      <div className="home-update-top">
                        <span className="home-update-name">Unlock Song Song 15× &amp; LMS PTIT</span>
                        <span className="sig-new-tag is-emerald">NEW</span>
                      </div>
                      <p className="home-update-desc">
                        Mở khóa song song nhiều môn, đồng bộ đồng hồ máy chủ tự động, theo dõi Lịch học hôm nay &amp; quét Radar Quiz đầu/cuối giờ.
                      </p>
                    </button>
                  </div>
                </section>

                {/* 4. Quiet Single-Line Footer at the ABSOLUTE BOTTOM */}
                <footer className="swiss-home-footer">
                  <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                    <ShieldAlert size={13} />
                    Mục đích nghiên cứu học tập — người dùng tự chịu trách nhiệm với điều khoản sử dụng.
                  </span>
                  <a
                    href="https://www.facebook.com/nguyen.tan.phong.546333"
                    target="_blank"
                    rel="noreferrer"
                    className="swiss-footer-link"
                  >
                    <MessageCircleHeart size={13} />
                    Hỗ trợ &amp; Góp ý qua Facebook
                    <ExternalLink size={11} />
                  </a>
                </footer>
              </div>
            );
          })()
        ) : loadingCourse ? (
          <div className="empty-state">
            <Loader2 size={26} className="spin" style={{ color: "var(--accent)" }} />
            <div>Đang tải tiến độ khóa học...</div>
          </div>
        ) : !courseId ? (
          <div className="empty-state" style={{ gap: 14, padding: "48px 24px" }}>
            <div
              style={{
                width: 52,
                height: 52,
                borderRadius: 14,
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                background: "rgba(249, 115, 22, 0.14)",
                border: "1px solid rgba(249, 115, 22, 0.35)",
                color: "var(--accent)",
              }}
            >
              <Zap size={24} />
            </div>
            <div style={{ fontSize: 17, fontWeight: 700, color: "var(--text-primary)" }}>
              Chưa chọn khóa học để Unlock Tiến Độ
            </div>
            <div style={{ fontSize: 13, color: "var(--text-secondary)", maxWidth: 460, lineHeight: 1.55 }}>
              Hãy chọn một môn học ở cột bên trái để xem danh sách buổi học & chạy Turbo Unlock,
              hoặc tick từ 2 môn trở lên để chạy <b>Unlock song song</b>.
            </div>
            <div className="btn-group" style={{ marginTop: 4 }}>
              {selectedMultiCourseIds.size >= 2 && (
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={anyRunning}
                  onClick={onStartMultiSync}
                >
                  <Rocket size={15} />
                  Unlock song song {selectedMultiCourseIds.size} môn đã tick
                </button>
              )}
              {selectedMultiCourseIds.size < 2 && onQuickStartAllActive && (
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={anyRunning}
                  onClick={onQuickStartAllActive}
                >
                  <Rocket size={15} />
                  Chọn nhanh các môn đang học
                </button>
              )}
            </div>
          </div>
        ) : visibleSessions.length === 0 ? (
          <div className="empty-state">
            <div>Không có buổi học nào thuộc mục lọc này.</div>
          </div>
        ) : (
          visibleSessions.map((session) => {
            const isExpanded = Boolean(expandedSessions[session.id]);
            const isLoadingSession = Boolean(loadingSessionIds[session.id]);
            const isThisRunning =
              (unlockRun.running && unlockRun.sessionId === session.id) ||
              (courseSyncRun.running && courseSyncRun.currentSessionId === session.id);
            const pct =
              session.progressPercent !== undefined
                ? Math.max(0, Math.min(100, Math.round(session.progressPercent)))
                : session.totalLessons > 0
                  ? Math.round((session.completedLessons / session.totalLessons) * 100)
                  : session.completed
                    ? 100
                    : 0;

            const sessionSlides = courseResources.filter(
              (r) =>
                (r.sessionId && r.sessionId === session.id) ||
                (r.sessionPosition !== undefined && r.sessionPosition === session.position)
            );

            return (
              <div
                id={`session-card-${session.id}`}
                key={session.id}
                className={`session-card ${session.locked ? "locked" : ""} ${
                  session.completed ? "completed" : ""
                }`}
                style={
                  isThisRunning
                    ? {
                        borderColor: "rgba(56, 189, 248, 0.7)",
                        boxShadow: "0 0 0 1px rgba(56, 189, 248, 0.25)",
                      }
                    : undefined
                }
              >
                <div className="session-header" onClick={() => toggleExpand(session)}>
                  <div className="session-title-area">
                    {isExpanded ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
                    <span className="session-pos">S{session.position}</span>
                    <div style={{ minWidth: 0, flex: 1 }}>
                      <div className="session-name" title={session.name}>
                        {session.name}
                      </div>
                      <div style={{ display: "flex", alignItems: "center", gap: 6, marginTop: 2, flexWrap: "wrap" }}>
                        <span style={{ fontSize: 11.5, color: "var(--text-muted)" }}>
                          {session.completedLessons}/{session.totalLessons} bài · {pct}%
                        </span>
                        {session.flashcardDeckId && (
                          <span className="badge badge-purple">
                            Flashcard {session.flashcardKnownCount !== undefined
                              ? `${session.flashcardKnownCount}/${session.flashcardCardCount ?? "?"}`
                              : `${session.flashcardCardCount ?? "?"} thẻ`}
                          </span>
                        )}
                      </div>
                    </div>
                  </div>

                  <div className="btn-group" onClick={(e) => e.stopPropagation()}>
                    {isThisRunning ? (
                      <span className="badge badge-accent">
                        <Loader2 size={11} className="spin" /> Đang unlock...
                      </span>
                    ) : session.completed ? (
                      <span className="badge badge-success">
                        <CheckCircle2 size={11} /> Xong
                      </span>
                    ) : session.locked ? (
                      <span className="badge badge-danger">
                        <Lock size={11} /> Khóa
                      </span>
                    ) : (
                      <span className="badge badge-accent">
                        <Unlock size={11} /> Đang mở
                      </span>
                    )}

                    {sessionSlides.length > 0 && (
                      <a
                        href={sessionSlides[0].url}
                        target="_blank"
                        rel="noreferrer"
                        className="btn btn-xs"
                        style={{ textDecoration: "none", color: "#38bdf8", borderColor: "rgba(56, 189, 248, 0.35)" }}
                        title={`Mở nhanh slide: ${sessionSlides[0].title}`}
                      >
                        <BookOpen size={12} />
                        Slide{sessionSlides.length > 1 ? ` (${sessionSlides.length})` : ""}
                      </a>
                    )}

                    {!session.locked && (
                      <button
                        type="button"
                        className="btn btn-xs"
                        onClick={() => onOpenSessionHomework(session.id)}
                        title="Mở đề bài tập (BTVN) buổi này và nộp qua GitHub"
                      >
                        <FileCode2 size={12} />
                        Bài tập
                      </button>
                    )}

                    {session.flashcardDeckId && !session.locked && (
                      <button
                        type="button"
                        className="btn btn-xs btn-success"
                        disabled={busyActionKey !== null || anyRunning}
                        onClick={() => onFlashcardAction(session)}
                      >
                        {busyActionKey === `flashcard:${session.id}` ? (
                          <Loader2 size={12} className="spin" />
                        ) : (
                          <Layers size={12} />
                        )}
                        Flashcard
                      </button>
                    )}

                    {!(session.locked && isSequential) ? (
                      <button
                        type="button"
                        className="btn btn-xs btn-primary"
                        disabled={anyRunning}
                        onClick={() => {
                          setExpandedSessions((prev) => ({ ...prev, [session.id]: true }));
                          onUnlockSession(session);
                        }}
                      >
                        {isThisRunning ? <Loader2 size={12} className="spin" /> : <Play size={12} />}
                        {session.completed ? "Chạy lại" : "Unlock"}
                      </button>
                    ) : (
                      <span className="badge" style={{ fontSize: 10.5 }}>
                        {currentActiveSession ? `Cần xong S${currentActiveSession.position}` : "Khóa tuần tự"}
                      </span>
                    )}
                  </div>
                </div>

                {isExpanded && (
                  <div className="session-body">
                    {isLoadingSession ? (
                      <div style={{ padding: 10, color: "var(--text-muted)", display: "flex", alignItems: "center", gap: 8 }}>
                        <Loader2 size={14} className="spin" /> Đang tải bài học...
                      </div>
                    ) : session.lessons.length === 0 ? (
                      <div style={{ padding: 8, color: "var(--text-muted)", fontSize: 12 }}>
                        Buổi thực hành / không có bài học lý thuyết. Bấm <b>Bài tập</b> để xem đề BTVN và nộp GitHub.
                      </div>
                    ) : (
                      session.lessons.map((lesson) => {
                        const dur = formatDuration(lesson.durationTime);
                        const lockStr = formatQuizLockTime(lesson.quizLockedUntil);
                        const liveAct = liveLessonMap?.[lesson.id];
                        const isLessonActive =
                          liveAct && (liveAct.status === "running" || liveAct.status === "waiting");
                        return (
                          <div
                            key={lesson.id}
                            className={`lesson-row ${lesson.completed ? "completed" : ""}`}
                            style={
                              isLessonActive
                                ? {
                                    borderColor:
                                      liveAct.status === "waiting"
                                        ? "rgba(251, 191, 36, 0.65)"
                                        : "rgba(56, 189, 248, 0.65)",
                                    background:
                                      liveAct.status === "waiting"
                                        ? "rgba(251, 191, 36, 0.06)"
                                        : "rgba(56, 189, 248, 0.07)",
                                  }
                                : undefined
                            }
                          >
                            <div className="lesson-left">
                              <div style={{ minWidth: 0 }}>
                                <div className="lesson-name">
                                  <span style={{ color: "var(--text-muted)", marginRight: 6 }}>
                                    #{lesson.position}
                                  </span>
                                  {lesson.name}
                                </div>
                                <div className="lesson-sub">
                                  {lesson.completed ? (
                                    <span className="badge badge-success">Hoàn thành ✓</span>
                                  ) : isLessonActive ? (
                                    <span
                                      className={`badge ${
                                        liveAct.status === "waiting" ? "badge-warning" : "badge-accent"
                                      }`}
                                    >
                                      <Loader2 size={10} className="spin" />{" "}
                                      {liveAct.status === "waiting" ? "Đang chờ chốt" : "Đang mở khóa"}
                                    </span>
                                  ) : lesson.locked ? (
                                    <span className="badge badge-danger">Đang khóa</span>
                                  ) : (
                                    <span className="badge">Chưa xong</span>
                                  )}
                                  {lesson.hasVideo && (
                                    <span className={`badge ${lesson.videoCompleted ? "badge-success" : "badge-accent"}`}>
                                      <Video size={10} /> Video{dur ? ` ${dur}` : ""}
                                      {lesson.videoCompleted ? " ✓" : " ✗"}
                                    </span>
                                  )}
                                  {lesson.hasReading && (
                                    <span className={`badge ${lesson.readingCompleted ? "badge-success" : "badge-purple"}`}>
                                      <FileText size={10} /> Bài đọc
                                      {lesson.readingCompleted ? " ✓" : " ✗"}
                                    </span>
                                  )}
                                  {lesson.hasQuiz && (
                                    <span
                                      className={`badge ${
                                        lesson.quizCompleted
                                          ? "badge-success"
                                          : lockStr
                                            ? "badge-danger"
                                            : "badge-warning"
                                      }`}
                                    >
                                      {lockStr ? <Lock size={10} /> : <HelpCircle size={10} />} Quiz
                                      {lesson.quizCompleted ? " ✓" : lockStr ? ` khóa ${lockStr}` : " ✗"}
                                    </span>
                                  )}
                                </div>
                                {liveAct && (
                                  <div
                                    style={{
                                      marginTop: 5,
                                      fontSize: 11.5,
                                      display: "inline-flex",
                                      alignItems: "center",
                                      gap: 6,
                                      color:
                                        liveAct.status === "done"
                                          ? "#34d399"
                                          : liveAct.status === "error"
                                            ? "#f87171"
                                            : liveAct.status === "waiting"
                                              ? "#fbbf24"
                                              : "#7dd3fc",
                                    }}
                                  >
                                    {isLessonActive && <Loader2 size={11} className="spin" />}
                                    <span>{liveAct.message}</span>
                                  </div>
                                )}
                              </div>
                            </div>

                            <div className="btn-group">
                              {lesson.hasQuiz && isAiReady && !lesson.quizCompleted && (
                                <button
                                  type="button"
                                  className="btn btn-xs btn-primary"
                                  disabled={busyActionKey !== null || anyRunning || Boolean(lockStr)}
                                  onClick={() => onSilentAiQuiz(lesson, session.id)}
                                >
                                  {busyActionKey === `ai-quiz:${lesson.id}` ? (
                                    <Loader2 size={11} className="spin" />
                                  ) : (
                                    <Bot size={11} />
                                  )}
                                  AI Quiz
                                </button>
                              )}
                              {lesson.hasQuiz && (
                                <button
                                  type="button"
                                  className="btn btn-xs"
                                  disabled={busyActionKey !== null || anyRunning}
                                  onClick={() => onOpenQuizModal(lesson, session.id)}
                                >
                                  <HelpCircle size={11} />
                                  Mở Quiz
                                </button>
                              )}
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
    </div>
  );
}
