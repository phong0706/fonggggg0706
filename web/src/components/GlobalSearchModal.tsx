import { useEffect, useMemo, useRef, useState } from "react";
import {
  BookOpen,
  CornerDownLeft,
  FileText,
  FolderOpen,
  Loader2,
  Search,
  X,
} from "lucide-react";
import { searchStudentContentApi } from "../api";
import type {
  ApiTraceEntry,
  ConnectionConfig,
  GlobalSearchLessonHit,
  GlobalSearchSessionHit,
  NormalizedCourse,
} from "../types";

interface GlobalSearchModalProps {
  open: boolean;
  config: ConnectionConfig;
  courses: NormalizedCourse[];
  onClose: () => void;
  onJumpToTarget: (target: {
    courseId: string;
    sessionId?: string;
    lessonName?: string;
  }) => void;
  onTraces: (traces?: ApiTraceEntry[]) => void;
}

type SearchResultEntry =
  | { kind: "course"; id: string; title: string; subtitle: string; courseId: string }
  | {
      kind: "session";
      id: string;
      title: string;
      subtitle: string;
      courseId: string;
      sessionId: string;
    }
  | {
      kind: "lesson";
      id: string;
      title: string;
      subtitle: string;
      courseId: string;
      sessionId?: string;
    };

export function GlobalSearchModal({
  open,
  config,
  courses,
  onClose,
  onJumpToTarget,
  onTraces,
}: GlobalSearchModalProps) {
  const [query, setQuery] = useState("");
  const [loading, setLoading] = useState(false);
  const [apiSessions, setApiSessions] = useState<GlobalSearchSessionHit[]>([]);
  const [apiLessons, setApiLessons] = useState<GlobalSearchLessonHit[]>([]);
  const [apiError, setApiError] = useState<string | null>(null);
  const [activeIdx, setActiveIdx] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!open) return;
    setActiveIdx(0);
    setTimeout(() => inputRef.current?.focus(), 20);
  }, [open]);

  // Debounced live LMS API search
  useEffect(() => {
    if (!open) return;
    const q = query.trim();
    if (q.length < 2) {
      setApiSessions([]);
      setApiLessons([]);
      setApiError(null);
      setLoading(false);
      return;
    }
    if (!config.accessToken.trim()) {
      setApiSessions([]);
      setApiLessons([]);
      return;
    }

    let cancelled = false;
    const timer = setTimeout(async () => {
      setLoading(true);
      setApiError(null);
      try {
        const res = await searchStudentContentApi(config, q, 15);
        if (cancelled) return;
        onTraces(res.traces);
        if (res.ok) {
          setApiSessions(res.sessions ?? []);
          setApiLessons(res.lessons ?? []);
        } else {
          setApiError(res.error || "Không tìm kiếm được trên LMS.");
        }
      } catch (err) {
        if (!cancelled) {
          setApiError(err instanceof Error ? err.message : String(err));
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    }, 240);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [config, onTraces, open, query]);

  const entries = useMemo<SearchResultEntry[]>(() => {
    const q = query.trim().toLowerCase();
    const list: SearchResultEntry[] = [];

    // 1. Instant local course matches
    const matchedCourses = q
      ? courses.filter(
          (c) =>
            c.name.toLowerCase().includes(q) ||
            (c.code || "").toLowerCase().includes(q)
        )
      : courses.slice(0, 6);

    for (const c of matchedCourses.slice(0, 6)) {
      list.push({
        kind: "course",
        id: `c:${c.id}`,
        title: c.name,
        subtitle: `${c.code || "LMS"} · ${c.completedSessions ?? 0}/${c.totalSessions ?? "?"} buổi`,
        courseId: c.id,
      });
    }

    // 2. Live API session hits
    for (const s of apiSessions) {
      if (!s.courseId) continue;
      list.push({
        kind: "session",
        id: `s:${s.id}`,
        title: s.position !== undefined ? `Buổi ${s.position}: ${s.name}` : s.name,
        subtitle: s.courseName || `Khóa ${s.courseId.slice(-6)}`,
        courseId: s.courseId,
        sessionId: s.id,
      });
    }

    // 3. Live API lesson hits
    for (const l of apiLessons) {
      if (!l.courseId) continue;
      list.push({
        kind: "lesson",
        id: `l:${l.id}`,
        title: l.name,
        subtitle: [l.courseName, l.sessionName].filter(Boolean).join(" · ") || "Bài học LMS",
        courseId: l.courseId,
        sessionId: l.sessionId || undefined,
      });
    }

    return list;
  }, [apiLessons, apiSessions, courses, query]);

  useEffect(() => {
    setActiveIdx(0);
  }, [entries.length, query]);

  const triggerSelect = (entry: SearchResultEntry) => {
    onJumpToTarget({
      courseId: entry.courseId,
      sessionId: entry.kind === "course" ? undefined : entry.sessionId,
      lessonName: entry.kind === "lesson" ? entry.title : undefined,
    });
    onClose();
  };

  if (!open) return null;

  return (
    <div
      className="modal-backdrop"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-label="Tìm kiếm toàn cục Ctrl+K"
      style={{ alignItems: "flex-start", paddingTop: "10vh" }}
    >
      <div
        className="modal-card"
        style={{
          width: "min(680px, 94vw)",
          maxHeight: "76vh",
          display: "flex",
          flexDirection: "column",
          overflow: "hidden",
          padding: 0,
        }}
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.preventDefault();
            onClose();
          } else if (e.key === "ArrowDown") {
            e.preventDefault();
            setActiveIdx((i) => (entries.length > 0 ? (i + 1) % entries.length : 0));
          } else if (e.key === "ArrowUp") {
            e.preventDefault();
            setActiveIdx((i) => (entries.length > 0 ? (i - 1 + entries.length) % entries.length : 0));
          } else if (e.key === "Enter" && entries[activeIdx]) {
            e.preventDefault();
            triggerSelect(entries[activeIdx]);
          }
        }}
      >
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: 10,
            padding: "14px 16px",
            borderBottom: "1px solid var(--border)",
          }}
        >
          {loading ? (
            <Loader2 size={18} className="spin" style={{ color: "var(--accent)", flexShrink: 0 }} />
          ) : (
            <Search size={18} style={{ color: "var(--accent)", flexShrink: 0 }} />
          )}
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Tìm khóa học, buổi học, bài học toàn hệ thống LMS... (gõ từ 2 ký tự)"
            style={{
              flex: 1,
              background: "transparent",
              border: 0,
              outline: "none",
              color: "var(--text-primary)",
              fontSize: 14.5,
            }}
          />
          {query && (
            <button
              type="button"
              className="btn btn-xs btn-ghost"
              onClick={() => setQuery("")}
              title="Xóa từ khóa"
            >
              <X size={13} />
            </button>
          )}
          <kbd
            style={{
              fontSize: 10.5,
              padding: "3px 6px",
              borderRadius: 6,
              border: "1px solid var(--border)",
              color: "var(--text-muted)",
            }}
          >
            ESC
          </kbd>
        </div>

        <div style={{ overflowY: "auto", padding: "8px 10px 12px", flex: 1 }}>
          {apiError && (
            <div className="alert alert-error" style={{ marginBottom: 8, fontSize: 12 }}>
              {apiError}
            </div>
          )}

          {entries.length === 0 ? (
            <div style={{ padding: "32px 16px", textAlign: "center", color: "var(--text-muted)", fontSize: 13 }}>
              {loading
                ? "Đang tìm kiếm trên Rikkei LMS..."
                : query.trim().length >= 2
                  ? `Không tìm thấy kết quả nào cho "${query.trim()}".`
                  : "Nhập tên môn học, tên buổi học hoặc tên bài học để nhảy tới ngay."}
            </div>
          ) : (
            <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
              {entries.map((item, idx) => {
                const isActive = idx === activeIdx;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onMouseEnter={() => setActiveIdx(idx)}
                    onClick={() => triggerSelect(item)}
                    style={{
                      display: "flex",
                      alignItems: "center",
                      gap: 11,
                      width: "100%",
                      textAlign: "left",
                      padding: "10px 12px",
                      borderRadius: 10,
                      border: isActive
                        ? "1px solid rgba(249, 115, 22, 0.55)"
                        : "1px solid transparent",
                      background: isActive ? "rgba(249, 115, 22, 0.12)" : "transparent",
                      color: "var(--text-primary)",
                      cursor: "pointer",
                      transition: "background-color 0.12s ease",
                    }}
                  >
                    <div
                      style={{
                        width: 30,
                        height: 30,
                        borderRadius: 8,
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "center",
                        flexShrink: 0,
                        background:
                          item.kind === "course"
                            ? "rgba(56, 189, 248, 0.16)"
                            : item.kind === "session"
                              ? "rgba(249, 115, 22, 0.16)"
                              : "rgba(167, 139, 250, 0.16)",
                        color:
                          item.kind === "course"
                            ? "#38bdf8"
                            : item.kind === "session"
                              ? "#fb923c"
                              : "#c4b5fd",
                      }}
                    >
                      {item.kind === "course" ? (
                        <BookOpen size={15} />
                      ) : item.kind === "session" ? (
                        <FolderOpen size={15} />
                      ) : (
                        <FileText size={15} />
                      )}
                    </div>
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div
                        style={{
                          fontSize: 13.5,
                          fontWeight: 600,
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                          whiteSpace: "nowrap",
                        }}
                      >
                        {item.title}
                      </div>
                      <div
                        style={{
                          fontSize: 11.5,
                          color: "var(--text-muted)",
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                          whiteSpace: "nowrap",
                        }}
                      >
                        {item.subtitle}
                      </div>
                    </div>
                    <span className="badge" style={{ fontSize: 10, flexShrink: 0 }}>
                      {item.kind === "course"
                        ? "KHÓA HỌC"
                        : item.kind === "session"
                          ? "BUỔI HỌC"
                          : "BÀI HỌC"}
                    </span>
                    {isActive && (
                      <CornerDownLeft size={13} style={{ color: "var(--accent)", flexShrink: 0 }} />
                    )}
                  </button>
                );
              })}
            </div>
          )}
        </div>

        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            padding: "8px 14px",
            borderTop: "1px solid var(--border)",
            fontSize: 11,
            color: "var(--text-muted)",
          }}
        >
          <span>↑↓ di chuyển · Enter mở ngay · ESC đóng</span>
          <span>API: /v1/student/search</span>
        </div>
      </div>
    </div>
  );
}
