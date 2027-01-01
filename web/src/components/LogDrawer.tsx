import { useMemo, useState } from "react";
import {
  AlertCircle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Copy,
  Maximize2,
  TerminalSquare,
  Trash2,
} from "lucide-react";
import type { ApiTraceEntry } from "../types";

interface LogDrawerProps {
  logs: ApiTraceEntry[];
  onClearLogs: () => void;
}

type DrawerSize = "collapsed" | "open" | "tall";

function extractSafeStepSummary(response: unknown): string | null {
  if (!response || typeof response !== "object") return null;
  const obj = response as Record<string, unknown>;
  if (Array.isArray(obj.steps) && obj.steps.length > 0) {
    return obj.steps.map(String).join(" → ");
  }
  return null;
}

export function LogDrawer({ logs, onClearLogs }: LogDrawerProps) {
  const [size, setSize] = useState<DrawerSize>("collapsed");
  const [filter, setFilter] = useState<"all" | "ok" | "error">("all");
  const [search, setSearch] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [copiedErr, setCopiedErr] = useState(false);

  const okCount = useMemo(() => logs.filter((l) => l.ok).length, [logs]);
  const errCount = logs.length - okCount;

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return logs.filter((item) => {
      if (filter === "ok" && !item.ok) return false;
      if (filter === "error" && item.ok) return false;
      if (!q) return true;
      return (
        item.label.toLowerCase().includes(q) ||
        (item.error ?? "").toLowerCase().includes(q)
      );
    });
  }, [logs, filter, search]);

  const selected = useMemo(
    () => filtered.find((l) => l.id === selectedId) ?? filtered[0] ?? null,
    [filtered, selectedId]
  );

  const copyErrorText = (text: string) => {
    navigator.clipboard?.writeText(text);
    setCopiedErr(true);
    setTimeout(() => setCopiedErr(false), 1200);
  };

  return (
    <section className={`log-drawer ${size}`}>
      <div className="log-header">
        <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          <button
            type="button"
            className="btn btn-xs btn-ghost"
            onClick={() => setSize((s) => (s === "collapsed" ? "open" : "collapsed"))}
            style={{ color: "var(--text-primary)", fontWeight: 700 }}
          >
            <TerminalSquare size={14} style={{ color: "var(--accent)" }} />
            Nhật ký hoạt động &amp; lỗi
            {size === "collapsed" ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
          </button>

          <span className="badge">Tổng: {logs.length}</span>
          <span className="badge badge-success">OK: {okCount}</span>
          {errCount > 0 && <span className="badge badge-danger">Lỗi: {errCount}</span>}
        </div>

        <div className="btn-group">
          {size !== "collapsed" && (
            <>
              <input
                id="log-filter-input"
                name="logFilter"
                aria-label="Lọc nhật ký"
                type="text"
                className="input"
                placeholder="Tìm hoạt động / lỗi..."
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                style={{ width: 170, padding: "3px 8px", fontSize: 11.5 }}
              />
              <button
                type="button"
                className={`btn btn-xs ${filter === "all" ? "btn-primary" : ""}`}
                onClick={() => setFilter("all")}
              >
                Tất cả
              </button>
              <button
                type="button"
                className={`btn btn-xs ${filter === "ok" ? "btn-success" : ""}`}
                onClick={() => setFilter("ok")}
              >
                OK
              </button>
              <button
                type="button"
                className={`btn btn-xs ${filter === "error" ? "btn-danger" : ""}`}
                onClick={() => setFilter("error")}
              >
                Lỗi
              </button>
              <button
                type="button"
                className="btn btn-xs"
                onClick={() => setSize((s) => (s === "tall" ? "open" : "tall"))}
                title="Đổi chiều cao bảng nhật ký"
              >
                <Maximize2 size={11} />
                {size === "tall" ? "Thu gọn" : "Mở rộng"}
              </button>
              <button
                type="button"
                className="btn btn-xs btn-ghost"
                onClick={onClearLogs}
                disabled={logs.length === 0}
                title="Xóa toàn bộ nhật ký"
              >
                <Trash2 size={12} />
              </button>
            </>
          )}
          <span className="footer-sig">✦ Signature · Fong0706</span>
        </div>
      </div>

      {size !== "collapsed" && (
        <div className="log-split">
          <div className="log-list">
            {filtered.length === 0 ? (
              <div style={{ padding: 20, color: "var(--text-muted)", fontSize: 12 }}>
                {logs.length === 0
                  ? "Chưa có hoạt động nào. Tiến trình unlock bài học và thông báo lỗi sẽ hiển thị tại đây."
                  : "Không có dòng nào khớp bộ lọc hiện tại."}
              </div>
            ) : (
              filtered.map((item) => {
                const isSelected = selected?.id === item.id;
                const timeStr = new Date(item.timestamp).toLocaleTimeString("vi-VN", {
                  hour12: false,
                });
                const stepSummary = extractSafeStepSummary(item.response);
                return (
                  <div
                    key={item.id}
                    className={`log-row ${isSelected ? "selected" : ""}`}
                    onClick={() => setSelectedId(item.id)}
                  >
                    <span style={{ fontFamily: "var(--font-mono)", fontSize: 10.5, color: "var(--text-muted)" }}>
                      {timeStr}
                    </span>
                    <span
                      className={`badge ${item.ok ? "badge-success" : "badge-danger"}`}
                      style={{ minWidth: 42, justifyContent: "center" }}
                    >
                      {item.ok ? "OK" : "LỖI"}
                    </span>
                    <div style={{ minWidth: 0, flex: 1 }}>
                      <div
                        style={{
                          fontWeight: 500,
                          whiteSpace: "nowrap",
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                        }}
                      >
                        {item.label}
                      </div>
                      {!item.ok && item.error ? (
                        <div
                          style={{
                            fontSize: 11,
                            color: "var(--danger)",
                            whiteSpace: "nowrap",
                            overflow: "hidden",
                            textOverflow: "ellipsis",
                          }}
                        >
                          {item.error}
                        </div>
                      ) : stepSummary ? (
                        <div
                          style={{
                            fontSize: 11,
                            color: "var(--text-muted)",
                            whiteSpace: "nowrap",
                            overflow: "hidden",
                            textOverflow: "ellipsis",
                          }}
                        >
                          {stepSummary}
                        </div>
                      ) : null}
                    </div>
                    <span style={{ fontFamily: "var(--font-mono)", fontSize: 10.5, color: "var(--text-muted)" }}>
                      {item.durationMs}ms
                    </span>
                  </div>
                );
              })
            )}
          </div>

          <div className="log-detail">
            {!selected ? (
              <div style={{ color: "var(--text-muted)", fontSize: 12 }}>
                Chọn một dòng ở cột trái để xem trạng thái unlock hoặc nội dung lỗi.
              </div>
            ) : (
              <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
                  <div style={{ fontWeight: 700, fontSize: 13, color: "var(--text-primary)" }}>
                    {selected.label}
                  </div>
                  <div className="btn-group">
                    <span className={`badge ${selected.ok ? "badge-success" : "badge-danger"}`}>
                      {selected.ok ? "Thành công" : "Có lỗi"} · {selected.durationMs}ms
                    </span>
                    <span className="badge">
                      {new Date(selected.timestamp).toLocaleTimeString("vi-VN", { hour12: false })}
                    </span>
                  </div>
                </div>

                {selected.ok ? (
                  <div
                    className="alert alert-success"
                    style={{ display: "flex", alignItems: "flex-start", gap: 8 }}
                  >
                    <CheckCircle2 size={15} style={{ flexShrink: 0, marginTop: 2 }} />
                    <div>
                      <strong>Đã thực hiện thành công.</strong>
                      {extractSafeStepSummary(selected.response) && (
                        <div style={{ marginTop: 4, fontSize: 12, opacity: 0.9 }}>
                          {extractSafeStepSummary(selected.response)}
                        </div>
                      )}
                    </div>
                  </div>
                ) : (
                  <div
                    className="alert alert-error"
                    style={{ display: "flex", flexDirection: "column", gap: 8 }}
                  >
                    <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                      <span style={{ display: "inline-flex", alignItems: "center", gap: 6, fontWeight: 700 }}>
                        <AlertCircle size={14} /> Chi tiết lỗi
                      </span>
                      {selected.error && (
                        <button
                          type="button"
                          className="btn btn-xs btn-ghost"
                          onClick={() => copyErrorText(`${selected.label}: ${selected.error}`)}
                        >
                          <Copy size={11} /> {copiedErr ? "Đã copy" : "Copy lỗi"}
                        </button>
                      )}
                    </div>
                    <div style={{ fontSize: 12.5, lineHeight: 1.5 }}>
                      {selected.error || "Thao tác không thành công. Vui lòng kiểm tra lại token hoặc thử lại."}
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
