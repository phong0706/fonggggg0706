import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import Editor, { DiffEditor } from "@monaco-editor/react";
import {
  Check,
  FileCode2,
  FilePlus2,
  FileText,
  FlaskConical,
  GitCompare,
  Loader2,
  Lock,
  Maximize2,
  Minimize2,
  PanelLeft,
  Play,
  Plus,
  RefreshCw,
  Sparkles,
  Terminal,
  Trash2,
  X,
} from "lucide-react";
import { runPythonHomeworkApi, type PythonTestRunDetail } from "../api";
import type { GithubFileInput } from "../types";

export interface PyTestResultState {
  ok: boolean;
  syntaxOk?: boolean;
  ranTestFile?: string | null;
  testRuns?: PythonTestRunDetail[];
  totalPassedItems?: number;
  totalFailedItems?: number;
  stdout: string;
  stderr: string;
  durationMs?: number;
}

interface VsCodeEditorPaneProps {
  files: GithubFileInput[];
  activeFileIdx: number;
  repoBaseline: Record<string, string>;
  diffRequestKey?: number;
  isTestFile: (path: string) => boolean;
  hasTestFiles: boolean;
  testingPy: boolean;
  solvingAi: boolean;
  pyTestResult: PyTestResultState | null;
  onSelectFile: (idx: number) => void;
  onChangeFileContent: (idx: number, content: string) => void;
  onDeleteFile: (idx: number) => void;
  onAddFile: (path: string) => void;
  onRunTests: () => void;
  onAiFixFromTest: () => void;
}

function detectMonacoLanguage(filePath: string): string {
  const lower = filePath.toLowerCase();
  if (lower.endsWith(".py")) return "python";
  if (lower.endsWith(".md") || lower.endsWith(".markdown")) return "markdown";
  if (lower.endsWith(".ts") || lower.endsWith(".tsx")) return "typescript";
  if (lower.endsWith(".js") || lower.endsWith(".jsx") || lower.endsWith(".mjs")) return "javascript";
  if (lower.endsWith(".json")) return "json";
  if (lower.endsWith(".html") || lower.endsWith(".htm")) return "html";
  if (lower.endsWith(".css")) return "css";
  if (lower.endsWith(".c") || lower.endsWith(".h")) return "c";
  if (lower.endsWith(".cpp") || lower.endsWith(".hpp") || lower.endsWith(".cc")) return "cpp";
  if (lower.endsWith(".java")) return "java";
  if (lower.endsWith(".sql")) return "sql";
  if (lower.endsWith(".sh") || lower.endsWith(".bash")) return "shell";
  return "plaintext";
}

export function VsCodeEditorPane({
  files,
  activeFileIdx,
  repoBaseline,
  diffRequestKey = 0,
  isTestFile,
  hasTestFiles,
  testingPy,
  solvingAi,
  pyTestResult,
  onSelectFile,
  onChangeFileContent,
  onDeleteFile,
  onAddFile,
  onRunTests,
  onAiFixFromTest,
}: VsCodeEditorPaneProps) {
  const [showExplorer, setShowExplorer] = useState(true);
  const [showDiff, setShowDiff] = useState(false);
  const [showMinimap, setShowMinimap] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);
  const [showTerminal, setShowTerminal] = useState(false);
  const [tallTerminal, setTallTerminal] = useState(false);
  const [terminalTab, setTerminalTab] = useState<"test" | "run">("test");
  const [newFileName, setNewFileName] = useState("");

  // Quick Python file runner state
  const [stdinText, setStdinText] = useState("");
  const [runningPy, setRunningPy] = useState(false);
  const [runOutput, setRunOutput] = useState<{
    ok: boolean;
    entryFile: string;
    exitCode: number;
    stdout: string;
    stderr: string;
    durationMs: number;
  } | null>(null);

  const activeFile = files[activeFileIdx] ?? null;
  const activeIsTest = activeFile ? isTestFile(activeFile.path) : false;
  const activeLang = activeFile ? detectMonacoLanguage(activeFile.path) : "plaintext";
  const baselineContent = activeFile ? repoBaseline[activeFile.path] : undefined;
  const hasBaselineDiff =
    activeFile !== null &&
    baselineContent !== undefined &&
    baselineContent !== activeFile.content;

  // Auto-open Terminal on Test tab whenever new test results arrive
  useEffect(() => {
    if (pyTestResult) {
      setShowTerminal(true);
      setTerminalTab("test");
    }
  }, [pyTestResult]);

  // Turn on Diff view automatically whenever parent requests side-by-side comparison
  useEffect(() => {
    if (diffRequestKey > 0 && hasBaselineDiff) {
      setShowDiff(true);
    }
  }, [diffRequestKey, hasBaselineDiff]);

  // Turn off Diff view if switching to a file without baseline diff
  useEffect(() => {
    if (showDiff && !hasBaselineDiff) {
      setShowDiff(false);
    }
  }, [activeFileIdx, hasBaselineDiff, showDiff]);

  // Esc key exits fullscreen cleanly
  useEffect(() => {
    if (!fullscreen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setFullscreen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [fullscreen]);

  const handleCreateFile = () => {
    const clean = newFileName.trim().replace(/^\/+/, "");
    if (!clean) return;
    onAddFile(clean);
    setNewFileName("");
  };

  const handleRunActivePy = async () => {
    if (!activeFile || !activeFile.path.toLowerCase().endsWith(".py")) return;
    // If the open file is a test file (e.g. test_*.py / kiem_tra.py), run it via the real Test runner (pytest/unittest/script)!
    if (isTestFile(activeFile.path)) {
      setShowTerminal(true);
      setTerminalTab("test");
      onRunTests();
      return;
    }
    setRunningPy(true);
    setShowTerminal(true);
    setTerminalTab("run");
    try {
      const res = await runPythonHomeworkApi({
        files,
        entryFile: activeFile.path,
        stdin: stdinText,
      });
      setRunOutput({
        ok: Boolean(res.ok),
        entryFile: res.entryFile || activeFile.path,
        exitCode: res.exitCode ?? (res.ok ? 0 : 1),
        stdout: res.stdout || "",
        stderr: res.stderr || res.error || "",
        durationMs: res.durationMs ?? 0,
      });
    } catch (err) {
      setRunOutput({
        ok: false,
        entryFile: activeFile.path,
        exitCode: 1,
        stdout: "",
        stderr: err instanceof Error ? err.message : String(err),
        durationMs: 0,
      });
    } finally {
      setRunningPy(false);
    }
  };

  const workbenchContent = (
    <div className={`vsc-workbench ${fullscreen ? "vsc-fullscreen" : ""}`}>
      {/* VS Code Top Toolbar */}
      <div className="vsc-topbar">
        <div className="vsc-topbar-left">
          <button
            type="button"
            className={`btn btn-xs ${showExplorer ? "btn-primary" : ""}`}
            onClick={() => setShowExplorer((v) => !v)}
            title="Ẩn/hiện cây file Explorer"
          >
            <PanelLeft size={12} />
          </button>

          {activeFile ? (
            <>
              <span className="mono vsc-active-name" title={activeFile.path}>
                {activeFile.path}
              </span>
              <span className="badge">{activeLang}</span>
              {activeIsTest && (
                <span className="badge badge-warning" title="File test gốc — khóa chỉ đọc">
                  <Lock size={10} /> Chỉ đọc
                </span>
              )}
            </>
          ) : (
            <span style={{ fontSize: 12, color: "var(--text-muted)" }}>VS Code Mini</span>
          )}
        </div>

        <div className="vsc-topbar-right">
          {activeFile && (
            <button
              type="button"
              className={`btn btn-xs ${
                showDiff ? "btn-primary" : hasBaselineDiff ? "btn-success" : ""
              }`}
              onClick={() => {
                if (baselineContent === undefined) return;
                setShowDiff((v) => !v);
              }}
              disabled={baselineContent === undefined}
              title={
                hasBaselineDiff
                  ? "So sánh code cũ (trái) với code mới (phải)"
                  : baselineContent !== undefined
                    ? "Tệp này chưa thay đổi so với code cũ đã tải"
                    : "Bấm 'Đọc file repo' hoặc 'AI Giải Bài Tập' để lưu bản code cũ đối chiếu"
              }
            >
              <GitCompare size={12} />
              {hasBaselineDiff ? "Đối chiếu (Diff)" : "Diff"}
            </button>
          )}

          {activeFile && activeFile.path.toLowerCase().endsWith(".py") && (
            <button
              type="button"
              className="btn btn-xs btn-success"
              onClick={handleRunActivePy}
              disabled={runningPy}
              title={`Chạy trực tiếp ${activeFile.path} trong Terminal`}
            >
              {runningPy ? <Loader2 size={12} className="spin" /> : <Play size={12} />}
              Run
            </button>
          )}

          {hasTestFiles && (
            <button
              type="button"
              className="btn btn-xs"
              onClick={() => {
                setShowTerminal(true);
                setTerminalTab("test");
                onRunTests();
              }}
              disabled={testingPy || solvingAi}
              title="Chạy đúng file test có sẵn (kiem_tra.py, test_*.py...)"
            >
              {testingPy ? <Loader2 size={12} className="spin" /> : <FlaskConical size={12} />}
              Test
            </button>
          )}

          <button
            type="button"
            className={`btn btn-xs ${showMinimap ? "btn-primary" : ""}`}
            onClick={() => setShowMinimap((v) => !v)}
            title="Bật/tắt Minimap"
          >
            Map
          </button>

          <button
            type="button"
            className={`btn btn-xs ${showTerminal ? "btn-primary" : ""}`}
            onClick={() => setShowTerminal((v) => !v)}
            title="Bật/tắt Terminal tích hợp"
          >
            <Terminal size={12} />
          </button>

          <button
            type="button"
            className="btn btn-xs"
            onClick={() => setFullscreen((v) => !v)}
            title={fullscreen ? "Thoát toàn màn hình (Esc)" : "Phóng to toàn màn hình VS Code"}
          >
            {fullscreen ? <Minimize2 size={12} /> : <Maximize2 size={12} />}
          </button>
        </div>
      </div>

      {/* VS Code Main Split: Mini Explorer + Monaco Editor & Terminal */}
      <div className="vsc-body">
        {showExplorer && (
          <aside className="vsc-explorer">
            <div className="vsc-explorer-title">EXPLORER ({files.length})</div>
            <div className="vsc-file-list">
              {files.map((f, idx) => {
                const locked = isTestFile(f.path);
                const modified =
                  repoBaseline[f.path] !== undefined && repoBaseline[f.path] !== f.content;
                const isMd = f.path.toLowerCase().endsWith(".md");
                return (
                  <div
                    key={`${f.path}-${idx}`}
                    className={`vsc-file-row ${idx === activeFileIdx ? "active" : ""}`}
                    onClick={() => onSelectFile(idx)}
                    title={locked ? `${f.path} (File test gốc — chỉ đọc)` : f.path}
                  >
                    {locked ? (
                      <Lock size={12} style={{ color: "var(--warning)", flexShrink: 0 }} />
                    ) : isMd ? (
                      <FileText size={12} style={{ color: "var(--accent)", flexShrink: 0 }} />
                    ) : (
                      <FileCode2 size={12} style={{ color: "#34d399", flexShrink: 0 }} />
                    )}
                    <span className="vsc-file-name mono">{f.path}</span>
                    {modified && (
                      <span className="vsc-mod-dot" title="Đã cập nhật so với bản gốc repo">
                        ●
                      </span>
                    )}
                    {!locked && (
                      <button
                        type="button"
                        className="vsc-file-del"
                        onClick={(e) => {
                          e.stopPropagation();
                          onDeleteFile(idx);
                        }}
                        title="Xóa tệp"
                      >
                        <Trash2 size={10} />
                      </button>
                    )}
                  </div>
                );
              })}
            </div>

            <div className="vsc-add-file">
              <input
                type="text"
                className="input mono"
                style={{ flex: 1, padding: "3px 6px", fontSize: 11 }}
                placeholder="+ file.py"
                value={newFileName}
                onChange={(e) => setNewFileName(e.target.value)}
                onKeyDown={(e) => e.key === "Enter" && handleCreateFile()}
              />
              <button
                type="button"
                className="btn btn-xs"
                onClick={handleCreateFile}
                title="Thêm tệp mới"
              >
                <Plus size={11} />
              </button>
            </div>
          </aside>
        )}

        <div className="vsc-main">
          <div className="vsc-editor-host">
            {activeFile ? (
              showDiff && baselineContent !== undefined ? (
                <div style={{ display: "flex", flexDirection: "column", height: "100%", width: "100%" }}>
                  <div
                    style={{
                      display: "flex",
                      justifyContent: "space-between",
                      alignItems: "center",
                      padding: "4px 12px",
                      fontSize: 11,
                      fontWeight: 700,
                      background: "rgba(15, 23, 42, 0.96)",
                      borderBottom: "1px solid rgba(148, 163, 184, 0.2)",
                    }}
                  >
                    <span style={{ color: "#fca5a5" }}>← Code cũ (bản gốc trước khi sửa)</span>
                    <span style={{ color: "#6ee7b7" }}>Code mới (sau khi sửa) →</span>
                  </div>
                  <div style={{ flex: 1, minHeight: 0 }}>
                    <DiffEditor
                      height="100%"
                      theme="vs-dark"
                      language={activeLang}
                      original={baselineContent}
                      modified={activeFile.content}
                      options={{
                        readOnly: true,
                        renderSideBySide: true,
                        fontFamily: "'JetBrains Mono', Consolas, monospace",
                        fontLigatures: false,
                        fontSize: 12.5,
                        minimap: { enabled: false },
                        scrollBeyondLastLine: false,
                        automaticLayout: true,
                      }}
                    />
                  </div>
                </div>
              ) : (
                <Editor
                  height="100%"
                  theme="vs-dark"
                  path={activeFile.path}
                  language={activeLang}
                  value={activeFile.content}
                  onChange={(val) => {
                    if (activeIsTest) return;
                    onChangeFileContent(activeFileIdx, val ?? "");
                  }}
                  loading={
                    <div className="vsc-loading">
                      <Loader2 size={16} className="spin" /> Đang nạp VS Code Editor...
                    </div>
                  }
                  options={{
                    readOnly: activeIsTest,
                    fontFamily: "'JetBrains Mono', Consolas, monospace",
                    fontLigatures: false,
                    fontSize: 12.5,
                    lineHeight: 20,
                    tabSize: 4,
                    insertSpaces: true,
                    wordWrap: activeLang === "markdown" ? "on" : "off",
                    minimap: { enabled: showMinimap },
                    scrollBeyondLastLine: false,
                    smoothScrolling: true,
                    automaticLayout: true,
                    bracketPairColorization: { enabled: true },
                    padding: { top: 8, bottom: 8 },
                  }}
                />
              )
            ) : (
              <div className="empty-state" style={{ height: "100%" }}>
                <FilePlus2 size={24} style={{ opacity: 0.45 }} />
                <div style={{ fontSize: 12.5 }}>
                  Bấm <b>Đọc file repo</b> hoặc <b>AI Giải Bài Tập</b> để mở code trong VS Code Mini.
                </div>
              </div>
            )}
          </div>

          {/* Integrated VS Code Terminal */}
          {showTerminal && (
            <div className={`vsc-terminal ${tallTerminal ? "vsc-terminal-tall" : ""}`}>
              <div className="vsc-terminal-bar">
                <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                  <button
                    type="button"
                    className={`vsc-term-tab ${terminalTab === "test" ? "active" : ""}`}
                    onClick={() => setTerminalTab("test")}
                    style={{ display: "inline-flex", alignItems: "center", gap: 5 }}
                  >
                    <FlaskConical size={12} /> Kết quả Test
                    {pyTestResult && (
                      <span
                        style={{
                          marginLeft: 3,
                          color: pyTestResult.ok ? "#22c55e" : "#ef4444",
                        }}
                      >
                        {pyTestResult.ok ? "PASS" : "FAIL"}
                      </span>
                    )}
                  </button>
                  <button
                    type="button"
                    className={`vsc-term-tab ${terminalTab === "run" ? "active" : ""}`}
                    onClick={() => setTerminalTab("run")}
                    style={{ display: "inline-flex", alignItems: "center", gap: 5 }}
                  >
                    <Play size={11} /> Terminal Run
                  </button>
                </div>

                <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                  {terminalTab === "test" && pyTestResult && !pyTestResult.ok && (
                    <button
                      type="button"
                      className="btn btn-xs btn-primary"
                      disabled={solvingAi}
                      onClick={onAiFixFromTest}
                    >
                      <Sparkles size={11} /> Gửi lỗi cho AI tự sửa
                    </button>
                  )}
                  {terminalTab === "test" && hasTestFiles && (
                    <button
                      type="button"
                      className="btn btn-xs"
                      disabled={testingPy || solvingAi}
                      onClick={onRunTests}
                    >
                      <RefreshCw size={11} /> Chạy lại
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn btn-xs btn-ghost"
                    onClick={() => setTallTerminal((v) => !v)}
                    title={tallTerminal ? "Thu nhỏ Terminal" : "Mở rộng Terminal để xem đầy đủ log"}
                  >
                    {tallTerminal ? <Minimize2 size={11} /> : <Maximize2 size={11} />}
                  </button>
                  <button
                    type="button"
                    className="btn btn-xs btn-ghost"
                    onClick={() => setShowTerminal(false)}
                    title="Đóng Terminal"
                  >
                    <X size={12} />
                  </button>
                </div>
              </div>

              <div className="vsc-terminal-body">
                {terminalTab === "test" ? (
                  testingPy ? (
                    <div style={{ display: "flex", alignItems: "center", gap: 6, color: "var(--accent)", fontSize: 12 }}>
                      <Loader2 size={13} className="spin" /> Đang chạy file test gốc bằng Python...
                    </div>
                  ) : pyTestResult ? (
                    <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                      <div
                        style={{
                          fontWeight: 700,
                          fontSize: 12,
                          display: "flex",
                          alignItems: "center",
                          gap: 6,
                          color: pyTestResult.ok ? "#22c55e" : "#ef4444",
                        }}
                      >
                        {pyTestResult.ok ? <Check size={14} /> : <X size={14} />}
                        <span>
                          {pyTestResult.ok
                            ? "PASS — Code chạy đúng toàn bộ test"
                            : "FAIL — Code chưa đạt test"}
                          {pyTestResult.testRuns && pyTestResult.testRuns.length > 0
                            ? ` (${pyTestResult.testRuns.length} file · ${pyTestResult.totalPassedItems ?? 0} đạt / ${pyTestResult.totalFailedItems ?? 0} lỗi)`
                            : ""}
                          {pyTestResult.durationMs !== undefined ? ` · ${pyTestResult.durationMs}ms` : ""}
                        </span>
                      </div>

                      {pyTestResult.testRuns?.map((run) => (
                        <div key={run.file} className="vsc-test-card">
                          <div style={{ display: "flex", justifyContent: "space-between", gap: 6, marginBottom: 3 }}>
                            <span className="mono" style={{ fontWeight: 700 }}>
                              {run.ok ? "✓" : "✕"} {run.file}
                            </span>
                            <span style={{ fontSize: 11, color: "var(--text-muted)" }}>
                              {run.runner} · {run.passedItems.length} đạt
                              {run.failedItems.length > 0 ? ` · ${run.failedItems.length} lỗi` : ""} · {run.durationMs}ms
                            </span>
                          </div>
                          {run.passedItems.map((it, i) => (
                            <div key={`p-${i}`} style={{ color: "#6ee7b7", fontSize: 11.5 }}>
                              ✓ ĐẠT: {it}
                            </div>
                          ))}
                          {run.failedItems.map((it, i) => (
                            <div key={`f-${i}`} style={{ color: "#fca5a5", fontSize: 11.5 }}>
                              ✕ LỖI: {it}
                            </div>
                          ))}
                        </div>
                      ))}

                      {(pyTestResult.stdout || pyTestResult.stderr) && (
                        <details open>
                          <summary style={{ cursor: "pointer", fontSize: 11, color: "var(--text-secondary)" }}>
                            Log chạy thật đầy đủ (stdout / stderr)
                          </summary>
                          <pre className="vsc-pre mono">
                            {[pyTestResult.stdout.trim(), pyTestResult.stderr.trim()]
                              .filter(Boolean)
                              .join("\n")}
                          </pre>
                        </details>
                      )}
                    </div>
                  ) : (
                    <div style={{ fontSize: 12, color: "var(--text-muted)" }}>
                      Bấm <b>Test</b> ở thanh trên để chạy file test có sẵn.
                    </div>
                  )
                ) : (
                  <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                    <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
                      <input
                        type="text"
                        className="input mono"
                        style={{ flex: 1, padding: "4px 8px", fontSize: 11.5 }}
                        placeholder="Nhập stdin cho input() nếu cần (dùng \n để xuống dòng, vd: 1\n0)..."
                        value={stdinText}
                        onChange={(e) => setStdinText(e.target.value.replace(/\\n/g, "\n"))}
                      />
                      <button
                        type="button"
                        className="btn btn-xs btn-success"
                        onClick={handleRunActivePy}
                        disabled={runningPy || !activeFile?.path.toLowerCase().endsWith(".py")}
                      >
                        {runningPy ? <Loader2 size={11} className="spin" /> : <Play size={11} />}
                        Chạy {activeFile?.path ?? ""}
                      </button>
                    </div>
                    {runOutput ? (
                      <>
                        <div style={{ fontSize: 11.5, color: runOutput.ok ? "#34d399" : "#f87171", fontWeight: 600 }}>
                          $ python {runOutput.entryFile} → exit {runOutput.exitCode} ({runOutput.durationMs}ms)
                        </div>
                        <pre className="vsc-pre mono">
                          {[runOutput.stdout.trim(), runOutput.stderr.trim()]
                            .filter(Boolean)
                            .join("\n") || "(Không có output)"}
                        </pre>
                      </>
                    ) : (
                      <div style={{ fontSize: 12, color: "var(--text-muted)" }}>
                        Chọn 1 file <code>.py</code> rồi bấm <b>▶ Run</b> để chạy thử trực tiếp.
                      </div>
                    )}
                  </div>
                )}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );

  if (fullscreen && typeof document !== "undefined") {
    return createPortal(workbenchContent, document.body);
  }
  return workbenchContent;
}
