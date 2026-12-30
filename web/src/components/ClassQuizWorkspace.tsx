import { useCallback, useEffect, useRef, useState } from "react";
import {
  Bot,
  CheckCircle2,
  Clock,
  Loader2,
  Radio,
  RefreshCw,
  RotateCcw,
  Sparkles,
  Zap,
} from "lucide-react";
import {
  aiSolveSubmitClassQuiz,
  fetchCourseClassQuizzes,
  fetchLiveClassQuizzes,
  type ActiveClassQuizInfo,
  type ClassQuizHistoryItem,
} from "../api";
import type {
  AiConfig,
  ApiTraceEntry,
  ConnectionConfig,
  NormalizedCourse,
} from "../types";

interface ClassQuizWorkspaceProps {
  config: ConnectionConfig;
  course: NormalizedCourse | null;
  courseId: string | null;
  aiConfig: AiConfig;
  isAiReady: boolean;
  onOpenSettings: () => void;
  onTraces: (traces?: ApiTraceEntry[]) => void;
  onToast: (kind: "info" | "success" | "error", text: string) => void;
}

function formatKindLabel(kind?: string): { text: string; badge: string } {
  const k = (kind || "").toUpperCase();
  if (k === "PRE_CLASS") return { text: "Quiz đầu giờ", badge: "badge-accent" };
  if (k === "POST_CLASS") return { text: "Quiz cuối giờ", badge: "badge-warning" };
  if (k === "PRACTICE") return { text: "Luyện tập", badge: "badge-success" };
  return { text: kind || "Quiz lớp", badge: "" };
}

const CLASS_QUIZ_COURSE_CACHE = new Map<
  string,
  {
    expiresAt: number;
    classInfo: { classId: string; className: string } | null;
    items: ClassQuizHistoryItem[];
  }
>();
const CLASS_QUIZ_CACHE_TTL_MS = 180_000;

export function ClassQuizWorkspace({
  config,
  course,
  courseId,
  aiConfig,
  isAiReady,
  onOpenSettings,
  onTraces,
  onToast,
}: ClassQuizWorkspaceProps) {
  const [checkingLive, setCheckingLive] = useState(false);
  const [activeQuizzes, setActiveQuizzes] = useState<ActiveClassQuizInfo[]>([]);
  const [classesCount, setClassesCount] = useState(0);
  const [lastCheckedAt, setLastCheckedAt] = useState<string | null>(null);

  // Live Radar Auto-Watch & Auto-Submit when lecturer opens a quiz!
  const [autoWatch, setAutoWatch] = useState(false);
  const [autoSolveOnDetect, setAutoSolveOnDetect] = useState(false);
  const autoSolvedIdsRef = useRef<Set<string>>(new Set());

  // Course history (PRE_CLASS / POST_CLASS across unlocked sessions)
  const [loadingHistory, setLoadingHistory] = useState(false);
  const [classInfo, setClassInfo] = useState<{ classId: string; className: string } | null>(null);
  const [historyItems, setHistoryItems] = useState<ClassQuizHistoryItem[]>([]);

  // Solving state
  const [solvingId, setSolvingId] = useState<string | null>(null);
  const [lastResultBanner, setLastResultBanner] = useState<string | null>(null);

  const handleSolveAndSubmit = useCallback(
    async (params: {
      quizSessionId: string;
      classId?: string;
      isRetake?: boolean;
      title?: string;
    }) => {
      if (!isAiReady) {
        onToast("error", "Chưa nhập AI API Key ở mục Cài Đặt.");
        onOpenSettings();
        return;
      }
      setSolvingId(params.quizSessionId);
      setLastResultBanner(null);
      try {
        const res = await aiSolveSubmitClassQuiz(config, {
          classId: params.classId,
          quizSessionId: params.quizSessionId,
          isRetake: params.isRetake,
          autoSubmit: true,
          aiConfig,
          courseName: course?.name,
        });
        onTraces(res.traces);
        if (res.ok && res.submitted) {
          const score = res.result?.score;
          const correct = res.result?.correctAnswersCount;
          const total = res.result?.totalQuestionsCount ?? res.totalQuestions;
          const sec = ((res.durationMs ?? 0) / 1000).toFixed(1);
          const msg = `Đã giải & nộp "${res.quizTitle || params.title || "Quiz lớp"}" bằng ${res.usedModel} trong ${sec}s → Điểm: ${score ?? "?"}% (${correct ?? "?"}/${total ?? "?"})`;
          setLastResultBanner(msg);
          onToast("success", msg);
          // Refresh live + history
          void handleCheckLive(true);
          if (courseId) void handleLoadCourseHistory(courseId, true);
        } else {
          onToast("error", res.error || "Không giải/nộp được Quiz lớp.");
        }
      } catch (err) {
        onToast("error", err instanceof Error ? err.message : String(err));
      } finally {
        setSolvingId(null);
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [aiConfig, config, course?.name, courseId, isAiReady, onOpenSettings, onToast, onTraces]
  );

  const handleCheckLive = useCallback(
    async (silent = false) => {
      if (!config.accessToken.trim()) return;
      if (!silent) setCheckingLive(true);
      try {
        const res = await fetchLiveClassQuizzes(config);
        if (!silent) onTraces(res.traces);
        if (res.ok) {
          const list = res.activeQuizzes ?? [];
          setActiveQuizzes(list);
          setClassesCount(res.classes?.length ?? 0);
          setLastCheckedAt(
            new Date().toLocaleTimeString("vi-VN", { hour12: false })
          );

          // If Auto-Solve is ON and lecturer just opened an unsubmitted ACTIVE quiz -> solve & submit immediately!
          if (autoSolveOnDetect && isAiReady && list.length > 0) {
            for (const aq of list) {
              const qsid = aq.session?.id;
              const alreadySubmitted =
                (aq.result?.status || "").toUpperCase() === "SUBMITTED";
              if (
                qsid &&
                !alreadySubmitted &&
                !autoSolvedIdsRef.current.has(qsid) &&
                solvingId === null
              ) {
                autoSolvedIdsRef.current.add(qsid);
                void handleSolveAndSubmit({
                  quizSessionId: qsid,
                  classId: aq.session.classId,
                  title: aq.quiz?.title,
                });
                break;
              }
            }
          }
        } else if (!silent) {
          onToast("error", res.error || "Không quét được Quiz đang mở.");
        }
      } catch (err) {
        if (!silent) onToast("error", err instanceof Error ? err.message : String(err));
      } finally {
        if (!silent) setCheckingLive(false);
      }
    },
    [autoSolveOnDetect, config, handleSolveAndSubmit, isAiReady, onToast, onTraces, solvingId]
  );

  const handleLoadCourseHistory = useCallback(
    async (cid: string, forceRefresh = false) => {
      if (!config.accessToken.trim()) return;
      const cached = !forceRefresh ? CLASS_QUIZ_COURSE_CACHE.get(cid) : null;
      if (cached && cached.expiresAt > Date.now()) {
        setClassInfo(cached.classInfo);
        setHistoryItems(cached.items);
        return;
      }
      setLoadingHistory(true);
      try {
        const res = await fetchCourseClassQuizzes(config, cid, forceRefresh);
        onTraces(res.traces);
        if (res.ok) {
          const info = res.classInfo ?? null;
          const items = res.items ?? [];
          CLASS_QUIZ_COURSE_CACHE.set(cid, {
            expiresAt: Date.now() + CLASS_QUIZ_CACHE_TTL_MS,
            classInfo: info,
            items,
          });
          setClassInfo(info);
          setHistoryItems(items);
        }
      } catch (err) {
        onToast("error", err instanceof Error ? err.message : String(err));
      } finally {
        setLoadingHistory(false);
      }
    },
    [config, onToast, onTraces]
  );

  // Initial live check on mount
  useEffect(() => {
    if (config.accessToken.trim()) {
      void handleCheckLive(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Load course quiz history when selected course changes
  useEffect(() => {
    if (courseId && config.accessToken.trim()) {
      void handleLoadCourseHistory(courseId);
    } else {
      setHistoryItems([]);
      setClassInfo(null);
    }
  }, [courseId, config.accessToken, handleLoadCourseHistory]);

  // Auto-watch radar interval (every 5 seconds)
  useEffect(() => {
    if (!autoWatch) return;
    const timer = setInterval(() => {
      void handleCheckLive(true);
    }, 5_000);
    return () => clearInterval(timer);
  }, [autoWatch, handleCheckLive]);

  return (
    <div className="clean-workspace" style={{ maxWidth: 1120, margin: "0 auto", width: "100%" }}>
      {/* Live Radar Card */}
      <section className="hero-card">
        <div className="hero-top">
          <div style={{ minWidth: 0, flex: 1 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
              <Radio
                size={17}
                style={{ color: autoWatch ? "var(--success)" : "var(--warning)" }}
              />
              <h2 style={{ margin: 0, fontSize: 18, fontWeight: 700 }}>
                Radar Quiz Đầu Giờ / Cuối Giờ (Live)
              </h2>
              <span className={`badge ${activeQuizzes.length > 0 ? "badge-success" : ""}`}>
                {activeQuizzes.length > 0
                  ? `${activeQuizzes.length} Quiz đang mở!`
                  : "Chưa có Quiz nào đang mở"}
              </span>
              {classesCount > 0 && (
                <span className="badge">Đang quét {classesCount} lớp</span>
              )}
              {lastCheckedAt && (
                <span style={{ fontSize: 11.5, color: "var(--text-muted)" }}>
                  Cập nhật lúc {lastCheckedAt}
                </span>
              )}
            </div>
            <div style={{ fontSize: 12.5, color: "var(--text-secondary)", marginTop: 6 }}>
              Khi giảng viên mở <b>Quiz đầu giờ (PRE_CLASS)</b> hoặc <b>Quiz cuối giờ (POST_CLASS)</b>, bấm quét (hoặc bật Radar tự canh 5s) → AI giải & nộp thẳng đúng API LMS.
            </div>
          </div>

          <div className="btn-group">
            <button
              type="button"
              className={`btn btn-sm ${autoWatch ? "btn-success" : ""}`}
              onClick={() => setAutoWatch((v) => !v)}
              title="Tự động kiểm tra mỗi 5 giây xem giảng viên đã mở Quiz chưa"
            >
              <Radio size={13} />
              {autoWatch ? "Đang canh Radar (5s)..." : "Bật canh Radar (5s)"}
            </button>
            <button
              type="button"
              className="btn btn-sm btn-primary"
              onClick={() => handleCheckLive(false)}
              disabled={checkingLive}
            >
              {checkingLive ? <Loader2 size={13} className="spin" /> : <RefreshCw size={13} />}
              Quét ngay
            </button>
          </div>
        </div>

        <div className="hero-controls">
          <label className="check-pill" style={{ fontSize: 12 }}>
            <input
              type="checkbox"
              checked={autoSolveOnDetect}
              onChange={() => setAutoSolveOnDetect((v) => !v)}
            />
            <Zap size={12} style={{ color: "var(--warning)" }} />
            Tự động AI giải & nộp NGAY LẬP TỨC ngay khi Radar phát hiện giảng viên mở Quiz
          </label>
        </div>

        {lastResultBanner && (
          <div className="alert alert-success" style={{ marginTop: 8 }}>
            <CheckCircle2 size={15} style={{ flexShrink: 0 }} />
            <span>{lastResultBanner}</span>
          </div>
        )}

        {/* Active Live Quizzes */}
        {activeQuizzes.length > 0 && (
          <div style={{ display: "flex", flexDirection: "column", gap: 10, marginTop: 10 }}>
            {activeQuizzes.map((aq) => {
              const qsid = aq.session.id;
              const submitted = (aq.result?.status || "").toUpperCase() === "SUBMITTED";
              const qCount = aq.quiz?.questions?.length ?? aq.result?.totalQuestionsCount ?? "?";
              const isBusy = solvingId === qsid;
              return (
                <div
                  key={qsid}
                  className="session-card"
                  style={{ padding: "14px 16px", borderColor: "var(--warning)" }}
                >
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, flexWrap: "wrap" }}>
                    <div>
                      <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                        <span className="badge badge-warning">ĐANG MỞ (ACTIVE)</span>
                        {aq.className && <span className="badge">{aq.className}</span>}
                        <strong style={{ fontSize: 15 }}>{aq.quiz?.title || "Class Quiz"}</strong>
                      </div>
                      <div style={{ fontSize: 12, color: "var(--text-secondary)", marginTop: 5, display: "flex", gap: 12 }}>
                        <span>Số câu: <b>{qCount}</b></span>
                        {aq.quiz?.durationMinutes && (
                          <span><Clock size={11} /> Thời gian: <b>{aq.quiz.durationMinutes} phút</b></span>
                        )}
                        {submitted && (
                          <span style={{ color: "var(--success)", fontWeight: 700 }}>
                            Đã nộp: {aq.result?.score ?? "?"}% ({aq.result?.correctAnswersCount ?? "?"}/{aq.result?.totalQuestionsCount ?? qCount})
                          </span>
                        )}
                      </div>
                    </div>

                    <button
                      type="button"
                      className="btn btn-primary"
                      disabled={isBusy || submitted}
                      onClick={() =>
                        handleSolveAndSubmit({
                          quizSessionId: qsid,
                          classId: aq.session.classId,
                          title: aq.quiz?.title,
                        })
                      }
                    >
                      {isBusy ? <Loader2 size={14} className="spin" /> : <Sparkles size={14} />}
                      {submitted
                        ? "Đã nộp xong"
                        : isBusy
                          ? "AI đang giải & nộp..."
                          : "1-Click AI Giải & Nộp Ngay"}
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* Course Session Quiz History (PRE_CLASS / POST_CLASS) */}
      <section className="hero-card" style={{ flex: 1, minHeight: 0, display: "flex", flexDirection: "column" }}>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, marginBottom: 10, flexWrap: "wrap" }}>
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <Bot size={16} style={{ color: "var(--accent)" }} />
            <h3 style={{ margin: 0, fontSize: 15.5, fontWeight: 700 }}>
              Danh sách Quiz đầu giờ / cuối giờ theo môn{" "}
              {course ? `· ${course.name}` : "(chọn môn ở cột trái)"}
            </h3>
            {classInfo && <span className="badge">{classInfo.className}</span>}
          </div>
          {courseId && (
            <button
              type="button"
              className="btn btn-xs"
              onClick={() => handleLoadCourseHistory(courseId, true)}
              disabled={loadingHistory}
            >
              {loadingHistory ? <Loader2 size={12} className="spin" /> : <RefreshCw size={12} />}
              Quét lại môn này
            </button>
          )}
        </div>

        <div style={{ flex: 1, overflowY: "auto", display: "flex", flexDirection: "column", gap: 8 }}>
          {!courseId ? (
            <div className="empty-state">
              <div>Chọn 1 môn ở cột trái để xem toàn bộ Quiz đầu giờ / cuối giờ của các buổi trong môn đó.</div>
            </div>
          ) : loadingHistory ? (
            <div className="empty-state">
              <Loader2 size={22} className="spin" style={{ color: "var(--accent)" }} />
              <div>Đang quét danh sách Quiz đầu giờ / cuối giờ...</div>
            </div>
          ) : historyItems.length === 0 ? (
            <div className="empty-state">
              <div>Chưa thấy Quiz đầu giờ / cuối giờ nào được mở trong môn này.</div>
            </div>
          ) : (
            historyItems.map((item) => {
              const kindInfo = formatKindLabel(item.kind);
              const isActive = item.sessionStatus?.toUpperCase() === "ACTIVE";
              const submitted = (item.result?.status || "").toUpperCase() === "SUBMITTED";
              const canSolveNow = isActive && !submitted;
              const canRetakeNow = Boolean(item.canRetake);
              const isBusy = solvingId === item.quizSessionId;

              return (
                <div key={item.quizSessionId} className="session-card" style={{ padding: "11px 14px" }}>
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, flexWrap: "wrap" }}>
                    <div style={{ minWidth: 0, flex: 1 }}>
                      <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                        <span className="badge">S{item.sessionPosition}</span>
                        <span className={`badge ${kindInfo.badge}`}>{kindInfo.text}</span>
                        {isActive && <span className="badge badge-warning">ĐANG MỞ</span>}
                        {canRetakeNow && <span className="badge badge-success">Cho làm lại</span>}
                        <strong style={{ fontSize: 13.5 }}>{item.quizTitle}</strong>
                      </div>
                      <div style={{ fontSize: 11.5, color: "var(--text-secondary)", marginTop: 4, display: "flex", gap: 12, flexWrap: "wrap" }}>
                        <span>{item.questionCount ?? "?"} câu · {item.durationMinutes ?? "?"} phút</span>
                        {submitted ? (
                          <span style={{ color: "var(--success)", fontWeight: 700 }}>
                            Điểm: {item.result?.score ?? "?"}% ({item.result?.correctAnswersCount ?? "?"}/{item.result?.totalQuestionsCount ?? item.questionCount ?? "?"})
                          </span>
                        ) : (
                          <span style={{ color: isActive ? "var(--warning)" : "var(--text-muted)" }}>
                            {isActive ? "Chưa nộp (đang mở)" : "Đã đóng · chưa nộp"}
                          </span>
                        )}
                      </div>
                    </div>

                    <div className="btn-group">
                      {canSolveNow && (
                        <button
                          type="button"
                          className="btn btn-xs btn-primary"
                          disabled={isBusy}
                          onClick={() =>
                            handleSolveAndSubmit({
                              quizSessionId: item.quizSessionId,
                              classId: item.classId,
                              title: item.quizTitle,
                            })
                          }
                        >
                          {isBusy ? <Loader2 size={12} className="spin" /> : <Sparkles size={12} />}
                          AI Giải & Nộp
                        </button>
                      )}
                      {canRetakeNow && (
                        <button
                          type="button"
                          className="btn btn-xs btn-success"
                          disabled={isBusy}
                          onClick={() =>
                            handleSolveAndSubmit({
                              quizSessionId: item.quizSessionId,
                              classId: item.classId,
                              isRetake: true,
                              title: item.quizTitle,
                            })
                          }
                        >
                          {isBusy ? <Loader2 size={12} className="spin" /> : <RotateCcw size={12} />}
                          AI Làm lại & Nộp
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              );
            })
          )}
        </div>
      </section>
    </div>
  );
}
