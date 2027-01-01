import { useEffect, useMemo, useState } from "react";
import {
  Activity,
  AlertCircle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Copy,
  Maximize2,
  TerminalSquare,
  Trash2,
} from "lucide-react";
import { resolveApiUrl } from "../api";
import type { ApiTraceEntry } from "../types";

interface TelemetrySnapshot {
  lessonsPerMin: number;
  questionCacheHitRatePct: number;
  apiErrorRatePct: number;
  api429Count: number;
  api5xxCount: number;
  apiLatencyMs: { p50: number; p95: number };
  aiTtftByProvider: Record<string, { p50Ms: number; p95Ms: number; samples: number }>;
  aiCircuitBreakers: Record<
    string,
    { open: boolean; cooldownSec: number; consecutiveFailures: number; totalTrips: number }
  >;
}

interface LogDrawerProps {
  logs: ApiTraceEntry[];
  onClearLogs: () => void;
  isSyncRunning?: boolean;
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

export function LogDrawer({ logs, onClearLogs, isSyncRunning = false }: LogDrawerProps) {
  const [size, setSize] = useState<DrawerSize>("collapsed");
  const [filter, setFilter] = useState<"all" | "ok" | "error" | "dlq">("all");
  const [laneFilter, setLaneFilter] = useState<string>("ALL");
  const [search, setSearch] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [copiedErr, setCopiedErr] = useState(false);
  const [metrics, setMetrics] = useState<TelemetrySnapshot | null>(null);

  // Poll lightweight real-time telemetry ONLY while drawer is open or a sync is actively running
  useEffect(() => {
    if (size === "collapsed" && !isSyncRunning) return;
    let alive = true;
    const loadMetrics = async () => {
      try {
        const res = await fetch(resolveApiUrl("/api/lms/telemetry/metrics"));
        if (!res.ok) return;
        const json = (await res.json()) as { ok?: boolean; metrics?: TelemetrySnapshot };
        if (alive && json?.ok && json.metrics) {
          setMetrics(json.metrics);
        }
      } catch {
        // ignore transient telemetry polling errors
      }
    };
    void loadMetrics();
    const timer = setInterval(loadMetrics, 3000);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [size, isSyncRunning]);

  const okCount = useMemo(() => logs.filter((l) => l.ok).length, [logs]);
  const errCount = logs.length - okCount;

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return logs.filter((item) => {
      if (filter === "ok" && !item.ok) return false;
      if (filter === "error" && item.ok) return false;
      if (filter === "dlq" && !item.label.includes("·DLQ]")) return false;
      if (laneFilter !== "ALL" && !item.label.includes(`·${laneFilter}]`)) return false;
      if (!q) return true;
      return (
        item.label.toLowerCase().includes(q) ||
        (item.error ?? "").toLowerCase().includes(q)
      );
    });
  }, [logs, filter, laneFilter, search]);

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
              <select
                aria-label="Lọc theo làn xử lý"
                className="select"
                value={laneFilter}
                onChange={(e) => setLaneFilter(e.target.value)}
                style={{ width: 92, padding: "2px 6px", fontSize: 11 }}
              >
                <option value="ALL">Mọi làn</option>
                <option value="FAST">FAST</option>
                <option value="CRIT">CRIT</option>
                <option value="READ">READ</option>
                <option value="LPT">LPT</option>
                <option value="SEQ">SEQ</option>
                <option value="DLQ">DLQ</option>
              </select>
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
                className={`btn btn-xs ${filter === "dlq" ? "btn-primary" : ""}`}
                onClick={() => setFilter("dlq")}
                title="Chỉ hiện các bài được thử lại qua hàng đợi DLQ"
              >
                DLQ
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

      {size !== "collapsed" && metrics && (
        <div
          className="mono"
          style={{
            display: "flex",
            alignItems: "center",
            gap: 12,
            flexWrap: "wrap",
            padding: "6px 14px",
            fontSize: 11,
            borderBottom: "1px solid rgba(255, 255, 255, 0.07)",
            background: "rgba(13, 16, 24, 0.85)",
            color: "#cbd5e1",
          }}
        >
          <span style={{ display: "inline-flex", alignItems: "center", gap: 5, color: "#818cf8", fontWeight: 600 }}>
            <Activity size={12} /> Telemetry
          </span>
          <span>
            Tốc độ: <strong style={{ color: "#6ee7b7" }}>{metrics.lessonsPerMin}</strong> bài/phút
          </span>
          <span>
            Cache Q-Bank: <strong style={{ color: "#c7d2fe" }}>{metrics.questionCacheHitRatePct}%</strong>
          </span>
          <span>
            Lỗi 429/5xx:{" "}
            <strong style={{ color: metrics.apiErrorRatePct > 2 ? "#f87171" : "#6ee7b7" }}>
              {metrics.apiErrorRatePct}%
            </strong>
          </span>
          <span>
            API p50/p95:{" "}
            <strong style={{ color: "#f8fafc" }}>
              {metrics.apiLatencyMs.p50}/{metrics.apiLatencyMs.p95}ms
            </strong>
          </span>
          {Object.entries(metrics.aiTtftByProvider).map(([prov, stat]) => {
            const cb = metrics.aiCircuitBreakers[prov];
            return (
              <span
                key={prov}
                className="badge"
                style={{
                  fontSize: 10.5,
                  borderColor: cb?.open ? "rgba(248,113,113,0.45)" : "rgba(52,211,153,0.3)",
                  color: cb?.open ? "#fca5a5" : "#a7f3d0",
                }}
              >
                {prov}: {cb?.open ? `Cách ly ${cb.cooldownSec}s` : `TTFT ${stat.p50Ms}ms`}
              </span>
            );
          })}
        </div>
      )}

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
