import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import Editor, { DiffEditor, type OnMount } from "@monaco-editor/react";
import type * as MonacoNS from "monaco-editor";
import {
  Blocks,
  Check,
  Eye,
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
  Wand2,
  X,
} from "lucide-react";
import {
  codeCompleteWithAiApi,
  inlineEditCodeWithAiApi,
  runUniversalCodeApi,
  type PythonTestRunDetail,
} from "../api";
import type { AiConfig, GithubFileInput } from "../types";
import {
  buildHtmlPreviewDocument,
  ensureBuiltInSnippetsRegistered,
  getRunnerLabel,
  isTerminalRunnableFile,
  isWebPreviewFile,
  loadVscExtensionPrefs,
  matchInstantLocalGhostText,
  matchPrefixSliceCache,
  saveVscExtensionPrefs,
  type CopilotEngineMode,
  type PrefixSliceEntry,
  type VscExtensionPrefs,
} from "./vscExtensions";

const COPILOT_LANGUAGES = [
  "python",
  "javascript",
  "typescript",
  "c",
  "cpp",
  "html",
  "css",
  "sql",
  "json",
  "markdown",
  "shell",
  "java",
  "plaintext",
];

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
  aiConfig?: AiConfig;
  isAiReady?: boolean;
  githubToken?: string;
  homeworkHint?: string;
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
  onAiFixFromRunError?: (info: {
    entryFile: string;
    runner: string;
    exitCode: number;
    stdout: string;
    stderr: string;
  }) => void;
  unrelatedPaths?: string[];
  onCleanUnrelatedFiles?: () => void;
}

function detectMonacoLanguage(filePath: string): string {
  const lower = filePath.toLowerCase();
  if (lower.endsWith(".py")) return "python";
  if (lower.endsWith(".md") || lower.endsWith(".markdown")) return "markdown";
  if (lower.endsWith(".ts") || lower.endsWith(".tsx")) return "typescript";
  if (lower.endsWith(".js") || lower.endsWith(".jsx") || lower.endsWith(".mjs") || lower.endsWith(".cjs"))
    return "javascript";
  if (lower.endsWith(".json")) return "json";
  if (lower.endsWith(".html") || lower.endsWith(".htm")) return "html";
  if (lower.endsWith(".css")) return "css";
  if (lower.endsWith(".c") || lower.endsWith(".h")) return "c";
  if (lower.endsWith(".cpp") || lower.endsWith(".hpp") || lower.endsWith(".cc") || lower.endsWith(".cxx"))
    return "cpp";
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
  aiConfig,
  isAiReady = false,
  githubToken = "",
  homeworkHint = "",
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
  onAiFixFromRunError,
  unrelatedPaths = [],
  onCleanUnrelatedFiles,
}: VsCodeEditorPaneProps) {
  const [showExplorer, setShowExplorer] = useState(true);
  const [showExtensions, setShowExtensions] = useState(false);
  const [extPrefs, setExtPrefs] = useState<VscExtensionPrefs>(() => loadVscExtensionPrefs());
  const [showDiff, setShowDiff] = useState(false);
  const [showPreview, setShowPreview] = useState(false);
  const [previewKey, setPreviewKey] = useState(0);
  const [previewLogs, setPreviewLogs] = useState<Array<{ level: string; text: string }>>([]);
  const [showMinimap, setShowMinimap] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);
  const [showTerminal, setShowTerminal] = useState(false);
  const [tallTerminal, setTallTerminal] = useState(false);
  const [terminalTab, setTerminalTab] = useState<"test" | "run">("test");
  const [newFileName, setNewFileName] = useState("");

  // Copilot ghost-text + Inline AI Edit (Ctrl+I) state
  const [copilotBusy, setCopilotBusy] = useState(false);
  const [copilotStatus, setCopilotStatus] = useState<string>("");
  const [showInlineEdit, setShowInlineEdit] = useState(false);
  const [inlineInstruction, setInlineInstruction] = useState("");
  const [inlineBusy, setInlineBusy] = useState(false);
  const [inlineNote, setInlineNote] = useState<string | null>(null);

  // Universal Code Runner state
  const [stdinText, setStdinText] = useState("");
  const [runningCode, setRunningCode] = useState(false);
  const [runOutput, setRunOutput] = useState<{
    ok: boolean;
    runner: string;
    entryFile: string;
    exitCode: number;
    stdout: string;
    stderr: string;
    durationMs: number;
  } | null>(null);

  const editorRef = useRef<MonacoNS.editor.IStandaloneCodeEditor | null>(null);
  const monacoRef = useRef<typeof MonacoNS | null>(null);
  const copilotDisposableRef = useRef<MonacoNS.IDisposable | null>(null);
  const snippetsEnabledRef = useRef(extPrefs.snippets);
  const copilotCacheRef = useRef<{ key: string; text: string }>({ key: "", text: "" });
  const prefixSliceRef = useRef<PrefixSliceEntry | null>(null);
  const copilotAbortRef = useRef<AbortController | null>(null);
  const aiConfigRef = useRef(aiConfig);
  const isAiReadyRef = useRef(isAiReady);
  const githubTokenRef = useRef(githubToken);
  const homeworkHintRef = useRef(homeworkHint);
  const copilotEnabledRef = useRef(extPrefs.copilot);
  const copilotEngineRef = useRef<CopilotEngineMode>(extPrefs.copilotEngine);
  const activeGhostRef = useRef<{
    filePath: string;
    lineNumber: number;
    column: number;
    text: string;
  } | null>(null);
  const keydownDisposableRef = useRef<MonacoNS.IDisposable | null>(null);
  const activeFileRef = useRef<GithubFileInput | null>(null);
  const activeIsTestRef = useRef(false);
  const isComposingRef = useRef(false);
  const imeCleanupRef = useRef<(() => void) | null>(null);
  const copilotReady = Boolean(isAiReady || githubToken.trim());

  const activeFile = files[activeFileIdx] ?? null;
  const activeIsTest = activeFile ? isTestFile(activeFile.path) : false;
  const activeLang = activeFile ? detectMonacoLanguage(activeFile.path) : "plaintext";
  const baselineContent = activeFile ? repoBaseline[activeFile.path] : undefined;
  const hasBaselineDiff =
    activeFile !== null &&
    baselineContent !== undefined &&
    baselineContent !== activeFile.content;
  const activeCanPreview = Boolean(
    extPrefs.livePreview &&
      (activeFile && isWebPreviewFile(activeFile.path)
        ? true
        : files.some((f) => isWebPreviewFile(f.path)))
  );
  const activeCanRun = Boolean(
    activeFile && (isTerminalRunnableFile(activeFile.path) || isWebPreviewFile(activeFile.path))
  );

  // Keep refs fresh for Monaco providers
  useEffect(() => {
    snippetsEnabledRef.current = extPrefs.snippets;
    copilotEnabledRef.current = extPrefs.copilot;
    copilotEngineRef.current = extPrefs.copilotEngine;
    saveVscExtensionPrefs(extPrefs);
  }, [extPrefs]);

  useEffect(() => {
    aiConfigRef.current = aiConfig;
    isAiReadyRef.current = isAiReady;
    githubTokenRef.current = githubToken;
    homeworkHintRef.current = homeworkHint;
  }, [aiConfig, isAiReady, githubToken, homeworkHint]);

  useEffect(() => {
    activeFileRef.current = activeFile;
    activeIsTestRef.current = activeIsTest;
  }, [activeFile, activeIsTest]);

  // Listen for console.log / errors from Live Preview iframe
  useEffect(() => {
    if (!showPreview) return;
    const onMsg = (ev: MessageEvent) => {
      if (ev.data && typeof ev.data === "object" && ev.data.type === "vsc-preview-console") {
        setPreviewLogs((prev) => [
          ...prev.slice(-30),
          { level: String(ev.data.level || "log"), text: String(ev.data.text || "") },
        ]);
      }
    };
    window.addEventListener("message", onMsg);
    return () => window.removeEventListener("message", onMsg);
  }, [showPreview]);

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

  // Esc key exits fullscreen or inline edit cleanly
  useEffect(() => {
    if (!fullscreen && !showInlineEdit) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (showInlineEdit) setShowInlineEdit(false);
        else if (fullscreen) setFullscreen(false);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [fullscreen, showInlineEdit]);

  // Clean up Copilot inline provider, keydown handler, abort pending requests & IME listeners on unmount
  useEffect(() => {
    return () => {
      copilotAbortRef.current?.abort();
      copilotDisposableRef.current?.dispose();
      copilotDisposableRef.current = null;
      keydownDisposableRef.current?.dispose();
      keydownDisposableRef.current = null;
      imeCleanupRef.current?.();
      imeCleanupRef.current = null;
    };
  }, []);

  // Reset transient Copilot status & ghost state when switching files
  useEffect(() => {
    setCopilotStatus("");
    activeGhostRef.current = null;
  }, [activeFileIdx]);

  const handleEditorMount: OnMount = useCallback((editor, monaco) => {
    editorRef.current = editor;
    monacoRef.current = monaco;

    // 0. Track Vietnamese / CJK IME composition (UniKey / EVKey / Telex / VNI)
    // Pause suggestions while composing so accented letters aren't corrupted,
    // then immediately trigger Copilot right after the Vietnamese word finishes!
    imeCleanupRef.current?.();
    const domNode = editor.getDomNode();
    let imeTriggerTimer: ReturnType<typeof setTimeout> | null = null;
    let imeSafetyTimer: ReturnType<typeof setTimeout> | null = null;
    const onCompStart = () => {
      isComposingRef.current = true;
      if (imeTriggerTimer) {
        clearTimeout(imeTriggerTimer);
        imeTriggerTimer = null;
      }
      // Failsafe: if Windows IME leaves composition underlined (e.g. typing `import` with UniKey ON),
      // auto-release after 900ms so Copilot never stays blocked!
      if (imeSafetyTimer) clearTimeout(imeSafetyTimer);
      imeSafetyTimer = setTimeout(() => {
        isComposingRef.current = false;
      }, 900);
    };
    const onCompEnd = () => {
      isComposingRef.current = false;
      if (imeSafetyTimer) {
        clearTimeout(imeSafetyTimer);
        imeSafetyTimer = null;
      }
      if (imeTriggerTimer) clearTimeout(imeTriggerTimer);
      imeTriggerTimer = setTimeout(() => {
        if (!isComposingRef.current && copilotEnabledRef.current && !activeIsTestRef.current) {
          editor.trigger("copilot-ime", "editor.action.inlineSuggest.trigger", {});
        }
      }, 120);
    };
    if (domNode) {
      domNode.addEventListener("compositionstart", onCompStart, true);
      domNode.addEventListener("compositionend", onCompEnd, true);
      imeCleanupRef.current = () => {
        if (imeTriggerTimer) clearTimeout(imeTriggerTimer);
        if (imeSafetyTimer) clearTimeout(imeSafetyTimer);
        domNode.removeEventListener("compositionstart", onCompStart, true);
        domNode.removeEventListener("compositionend", onCompEnd, true);
      };
    }

    // 1. Register offline 0ms built-in Snippets Pack
    ensureBuiltInSnippetsRegistered(monaco, snippetsEnabledRef);

    // 2. Register Copilot Ghost-Text inline completions provider for ALL explicit languages
    copilotDisposableRef.current?.dispose();
    copilotDisposableRef.current = monaco.languages.registerInlineCompletionsProvider(
      COPILOT_LANGUAGES,
      {
        async provideInlineCompletions(
          model: MonacoNS.editor.ITextModel,
          position: MonacoNS.Position,
          context: MonacoNS.languages.InlineCompletionContext,
          token: MonacoNS.CancellationToken
        ) {
          const hasGh = Boolean(githubTokenRef.current.trim());
          const hasAi = Boolean(isAiReadyRef.current && aiConfigRef.current);
          const isExplicit =
            context.triggerKind === monaco.languages.InlineCompletionTriggerKind.Explicit;
          if (
            !copilotEnabledRef.current ||
            (!hasGh && !hasAi) ||
            activeIsTestRef.current ||
            (!isExplicit && isComposingRef.current)
          ) {
            return { items: [] };
          }

          const startLine = Math.max(1, position.lineNumber - 35);
          const endLine = Math.min(model.getLineCount(), position.lineNumber + 12);
          const prefix = model.getValueInRange({
            startLineNumber: startLine,
            startColumn: 1,
            endLineNumber: position.lineNumber,
            endColumn: position.column,
          });
          const suffix = model.getValueInRange({
            startLineNumber: position.lineNumber,
            startColumn: position.column,
            endLineNumber: endLine,
            endColumn: model.getLineMaxColumn(endLine),
          });

          const filePath = activeFileRef.current?.path || "main.py";
          const language = model.getLanguageId();
          const insertRange = new monaco.Range(
            position.lineNumber,
            position.column,
            position.lineNumber,
            position.column
          );

          // LAYER 1 (0ms): Prefix-Slice Continuation Cache — keep showing remaining ghost-text continuously as user types along!
          const sliceHit = matchPrefixSliceCache(prefixSliceRef.current, filePath, prefix);
          if (sliceHit && sliceHit.completion) {
            activeGhostRef.current = {
              filePath,
              lineNumber: position.lineNumber,
              column: position.column,
              text: sliceHit.completion,
            };
            setCopilotStatus(`⚡ 0ms · ${sliceHit.usedModel} · Bấm Enter hoặc Tab để chèn`);
            return { items: [{ insertText: sliceHit.completion, range: insertRange }] };
          }

          // LAYER 2 (0ms): High-confidence local real-time pattern ghost-text (zero network wait)
          if (!isExplicit) {
            const instantText = matchInstantLocalGhostText(language, prefix);
            if (instantText) {
              prefixSliceRef.current = {
                filePath,
                basePrefix: prefix,
                completion: instantText,
                usedModel: "local",
              };
              activeGhostRef.current = {
                filePath,
                lineNumber: position.lineNumber,
                column: position.column,
                text: instantText,
              };
              setCopilotStatus(`⚡ 0ms (local) · Bấm Enter hoặc Tab để chèn`);
              return { items: [{ insertText: instantText, range: insertRange }] };
            }
          }

          // Allow triggering on newly indented lines OR Vietnamese comments (`# tính tổng`), require >= 3 chars
          if (!isExplicit && prefix.trim().length < 3) {
            activeGhostRef.current = null;
            return { items: [] };
          }

          // Cancel any stale in-flight AI request immediately before debouncing
          copilotAbortRef.current?.abort();

          // Ultra-snappy 60ms debounce for near-instant responsiveness
          if (!isExplicit) {
            await new Promise((r) => setTimeout(r, 60));
            if (token.isCancellationRequested || isComposingRef.current) {
              return { items: [] };
            }
          }

          const engine = copilotEngineRef.current;
          const cacheKey = `${engine}|${filePath}|${prefix.slice(-200)}|${suffix.slice(0, 60)}`;
          if (copilotCacheRef.current.key === cacheKey && copilotCacheRef.current.text) {
            activeGhostRef.current = {
              filePath,
              lineNumber: position.lineNumber,
              column: position.column,
              text: copilotCacheRef.current.text,
            };
            setCopilotStatus(`⚡ 0ms (cache) · Bấm Enter hoặc Tab để chèn`);
            return {
              items: [{ insertText: copilotCacheRef.current.text, range: insertRange }],
            };
          }

          const ac = new AbortController();
          copilotAbortRef.current = ac;
          const cancelSub = token.onCancellationRequested(() => ac.abort());

          setCopilotBusy(true);
          try {
            const res = await codeCompleteWithAiApi(
              {
                aiConfig: hasAi ? aiConfigRef.current : undefined,
                githubToken: hasGh ? githubTokenRef.current : undefined,
                engine,
                filePath,
                language,
                prefix,
                suffix,
                homeworkHint: homeworkHintRef.current || undefined,
              },
              ac.signal
            );
            if (token.isCancellationRequested || ac.signal.aborted) {
              return { items: [] };
            }
            if (!res.ok) {
              const rawErr = res.error || "Không gợi ý được";
              const cleanErr = /<!doctype\s+html|<html/i.test(rawErr)
                ? "Backend production chưa cập nhật bản mới (hãy git push để Render deploy /api/ai/code-complete)"
                : rawErr;
              setCopilotStatus(`⚠ ${cleanErr}`);
              return { items: [] };
            }
            if (!res.completion || !res.completion.trim()) {
              activeGhostRef.current = null;
              return { items: [] };
            }
            copilotCacheRef.current = { key: cacheKey, text: res.completion };
            prefixSliceRef.current = {
              filePath,
              basePrefix: prefix,
              completion: res.completion,
              usedModel: res.usedModel || "AI",
            };
            activeGhostRef.current = {
              filePath,
              lineNumber: position.lineNumber,
              column: position.column,
              text: res.completion,
            };

            setCopilotStatus(
              `✓ ${res.usedModel || "AI"} · ${res.durationMs ?? 0}ms · Bấm Enter hoặc Tab để chèn (Esc để bỏ)${res.fallbackNote ? ` (${res.fallbackNote})` : ""}`
            );
            return {
              items: [{ insertText: res.completion, range: insertRange }],
            };
          } catch (err) {
            if (ac.signal.aborted || (err instanceof DOMException && err.name === "AbortError")) {
              return { items: [] };
            }
            const rawErr = err instanceof Error ? err.message : String(err);
            const cleanErr = /<!doctype\s+html|<html/i.test(rawErr)
              ? "Backend production chưa cập nhật bản mới (hãy git push để Render deploy /api/ai/code-complete)"
              : rawErr;
            setCopilotStatus(`⚠ ${cleanErr}`);
            return { items: [] };
          } finally {
            cancelSub.dispose();
            if (copilotAbortRef.current === ac) copilotAbortRef.current = null;
            setCopilotBusy(false);
          }
        },
        freeInlineCompletions() {
          // required by Monaco v0.4x/0.5x
        },
        disposeInlineCompletions() {
          // required by newer Monaco typings
        },
      } as MonacoNS.languages.InlineCompletionsProvider
    );

    // 3. Accept active ghost-text on Enter (only when ghost-text is visible at cursor!), dismiss on Esc
    keydownDisposableRef.current?.dispose();
    keydownDisposableRef.current = editor.onKeyDown((e) => {
      if (e.keyCode === monaco.KeyCode.Escape) {
        activeGhostRef.current = null;
        return;
      }
      if (
        e.keyCode === monaco.KeyCode.Enter &&
        !e.shiftKey &&
        !e.ctrlKey &&
        !e.altKey &&
        !e.metaKey &&
        !activeIsTestRef.current &&
        activeGhostRef.current
      ) {
        const ghost = activeGhostRef.current;
        const pos = editor.getPosition();
        const curPath = activeFileRef.current?.path || "main.py";
        if (
          pos &&
          ghost.filePath === curPath &&
          pos.lineNumber === ghost.lineNumber &&
          pos.column === ghost.column
        ) {
          e.preventDefault();
          e.stopPropagation();
          activeGhostRef.current = null;
          prefixSliceRef.current = null;
          const range = new monaco.Range(pos.lineNumber, pos.column, pos.lineNumber, pos.column);
          editor.pushUndoStop();
          editor.executeEdits("copilot-enter-accept", [
            { range, text: ghost.text, forceMoveMarkers: true },
          ]);
          editor.pushUndoStop();
          setCopilotStatus("✓ Đã chèn gợi ý (Ctrl+Z để hoàn tác)");
        } else {
          activeGhostRef.current = null;
        }
      }
    });

    // 4. Keyboard shortcuts: Ctrl+I -> Inline AI Edit, Alt+\ -> Trigger Copilot now
    editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyI, () => {
      if (!activeIsTestRef.current) {
        setShowInlineEdit(true);
        setInlineNote(null);
      }
    });
    editor.addCommand(monaco.KeyMod.Alt | monaco.KeyCode.Backslash, () => {
      editor.trigger("copilot", "editor.action.inlineSuggest.trigger", {});
    });
  }, []);

  const handleFormatDocument = () => {
    const editor = editorRef.current;
    if (!activeFile || activeIsTest) return;
    if (activeLang === "json") {
      try {
        const pretty = JSON.stringify(JSON.parse(activeFile.content), null, 2);
        onChangeFileContent(activeFileIdx, pretty);
        return;
      } catch {
        // fallback to Monaco formatter
      }
    }
    if (editor) {
      void editor.getAction("editor.action.formatDocument")?.run();
    }
  };

  const handleTriggerCopilotNow = () => {
    const editor = editorRef.current;
    if (!editor) return;
    if (!extPrefs.copilot) {
      setExtPrefs((p) => ({ ...p, copilot: true }));
    }
    editor.focus();
    editor.trigger("copilot", "editor.action.inlineSuggest.trigger", {});
  };

  const handleApplyInlineEdit = async () => {
    if (!activeFile || activeIsTest || !copilotReady || !inlineInstruction.trim()) return;
    const editor = editorRef.current;
    const model = editor?.getModel();
    const sel = editor?.getSelection();
    const hasSelection = Boolean(sel && !sel.isEmpty());
    const selectedCode =
      hasSelection && model && sel ? model.getValueInRange(sel) : activeFile.content;

    setInlineBusy(true);
    setInlineNote(null);
    try {
      const res = await inlineEditCodeWithAiApi({
        aiConfig: isAiReady ? aiConfig : undefined,
        githubToken: githubToken.trim() || undefined,
        engine: extPrefs.copilotEngine,
        filePath: activeFile.path,
        language: activeLang,
        selectedCode,
        instruction: inlineInstruction.trim(),
        surroundingContext: hasSelection ? activeFile.content : undefined,
      });
      if (!res.ok || typeof res.replacement !== "string") {
        setInlineNote(res.error || "Không sửa được đoạn code.");
        return;
      }
      if (hasSelection && editor && sel) {
        editor.executeEdits("ai-inline-edit", [
          { range: sel, text: res.replacement, forceMoveMarkers: true },
        ]);
      } else {
        onChangeFileContent(activeFileIdx, res.replacement);
      }
      setInlineNote(`✓ ${res.note || "Đã cập nhật code"} (${res.usedModel}, ${res.durationMs}ms)`);
      setInlineInstruction("");
    } catch (err) {
      setInlineNote(err instanceof Error ? err.message : String(err));
    } finally {
      setInlineBusy(false);
    }
  };

  const handleCreateFile = () => {
    const clean = newFileName.trim().replace(/^\/+/, "");
    if (!clean) return;
    onAddFile(clean);
    setNewFileName("");
  };

  const handleRunActiveCode = async () => {
    if (!activeFile) return;

    // 1. HTML / CSS -> Open Live Server Preview immediately (0ms in browser)
    if (isWebPreviewFile(activeFile.path)) {
      setPreviewLogs([]);
      setShowPreview(true);
      if (!fullscreen && typeof window !== "undefined" && window.innerWidth < 1440) {
        setShowExplorer(false);
      }
      setPreviewKey((k) => k + 1);
      return;
    }

    // 2. Python test file -> Run real test suite
    if (isTestFile(activeFile.path)) {
      setShowTerminal(true);
      setTerminalTab("test");
      onRunTests();
      return;
    }

    // 3. Universal Backend Runner (Python, Node.js, TypeScript, C, C++, SQL, Shell)
    if (!isTerminalRunnableFile(activeFile.path)) return;
    setRunningCode(true);
    setShowTerminal(true);
    setTerminalTab("run");
    try {
      const res = await runUniversalCodeApi({
        files,
        entryFile: activeFile.path,
        stdin: stdinText,
      });
      setRunOutput({
        ok: Boolean(res.ok),
        runner: res.runner || getRunnerLabel(activeFile.path),
        entryFile: res.entryFile || activeFile.path,
        exitCode: res.exitCode ?? (res.ok ? 0 : 1),
        stdout: res.stdout || "",
        stderr: res.stderr || res.error || "",
        durationMs: res.durationMs ?? 0,
      });
    } catch (err) {
      setRunOutput({
        ok: false,
        runner: getRunnerLabel(activeFile.path),
        entryFile: activeFile.path,
        exitCode: 1,
        stdout: "",
        stderr: err instanceof Error ? err.message : String(err),
        durationMs: 0,
      });
    } finally {
      setRunningCode(false);
    }
  };

  const previewSrcDoc = useMemo(() => {
    if (!showPreview) return "";
    return buildHtmlPreviewDocument(files, activeFile?.path ?? null);
  }, [showPreview, files, activeFile?.path, previewKey]);

  const toggleExt = (key: keyof VscExtensionPrefs) => {
    setExtPrefs((prev) => ({ ...prev, [key]: !prev[key] }));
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
          {/* Copilot Ghost-Text toggle */}
          <button
            type="button"
            className={`btn btn-xs ${extPrefs.copilot && copilotReady ? "vsc-copilot-on" : ""}`}
            onClick={() => toggleExt("copilot")}
            title={
              copilotReady
                ? "Bật/tắt AI Copilot chữ mờ (gõ theo không mất · bấm Enter hoặc Tab để chèn, Esc để bỏ)"
                : "Nhập AI API Key ở mục Cài Đặt để dùng Copilot"
            }
          >
            {copilotBusy ? <Loader2 size={11} className="spin" /> : <Sparkles size={11} />}
            Copilot {extPrefs.copilot ? "ON" : "OFF"}
          </button>

          {/* 1-click trigger Copilot ghost-text right now */}
          {activeFile && !activeIsTest && (
            <button
              type="button"
              className="btn btn-xs"
              onClick={handleTriggerCopilotNow}
              disabled={!copilotReady || copilotBusy}
              title="Gọi gợi ý Copilot ngay tại vị trí con trỏ (Alt+\)"
            >
              Gợi ý
            </button>
          )}

          {/* Inline AI Edit (Ctrl+I) */}
          {activeFile && !activeIsTest && (
            <button
              type="button"
              className={`btn btn-xs ${showInlineEdit ? "btn-primary" : ""}`}
              onClick={() => {
                setShowInlineEdit((v) => !v);
                setInlineNote(null);
              }}
              disabled={!copilotReady}
              title="Bôi đen đoạn code (hoặc để nguyên file) rồi gõ lệnh ngắn để AI sửa (Ctrl+I)"
            >
              <Wand2 size={11} /> AI Sửa
            </button>
          )}

          {/* Extensions Manager toggle */}
          <button
            type="button"
            className={`btn btn-xs ${showExtensions ? "btn-primary" : ""}`}
            onClick={() => setShowExtensions((v) => !v)}
            title="Quản lý Extension tích hợp (Copilot, Snippets, Live Preview, Word Wrap...)"
          >
            <Blocks size={12} /> Ext
          </button>

          {/* Live Server Preview toggle (HTML/CSS/JS) */}
          {activeCanPreview && (
            <button
              type="button"
              className={`btn btn-xs ${showPreview ? "btn-primary" : ""}`}
              onClick={() => {
                setShowPreview((v) => {
                  const next = !v;
                  if (next && !fullscreen && typeof window !== "undefined" && window.innerWidth < 1440) {
                    setShowExplorer(false);
                  }
                  return next;
                });
                setPreviewKey((k) => k + 1);
              }}
              title="Bật/tắt Live Server Preview cho HTML/CSS/JS"
            >
              <Eye size={12} /> Preview
            </button>
          )}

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
              {hasBaselineDiff ? "Diff" : "Diff"}
            </button>
          )}

          {/* Universal Run button (Python / C / C++ / JS / TS / SQL / HTML Preview) */}
          {activeFile && activeCanRun && (
            <button
              type="button"
              className="btn btn-xs btn-success"
              onClick={handleRunActiveCode}
              disabled={runningCode}
              title={`Chạy trực tiếp ${activeFile.path} (${getRunnerLabel(activeFile.path)})`}
            >
              {runningCode ? <Loader2 size={12} className="spin" /> : <Play size={12} />}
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

      {/* Inline AI Edit bar (Ctrl+I) */}
      {showInlineEdit && activeFile && !activeIsTest && (
        <div className="vsc-inline-edit-bar">
          <Sparkles size={13} style={{ color: "#fb923c", flexShrink: 0 }} />
          <input
            autoFocus
            type="text"
            className="input"
            style={{ flex: 1, padding: "4px 8px", fontSize: 12 }}
            placeholder="Gõ lệnh cho AI sửa đoạn đang bôi đen (hoặc cả file), vd: Tối ưu O(n), thêm xử lý ngoại lệ..."
            value={inlineInstruction}
            onChange={(e) => setInlineInstruction(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !inlineBusy) void handleApplyInlineEdit();
            }}
          />
          <button
            type="button"
            className="btn btn-xs btn-primary"
            disabled={inlineBusy || !inlineInstruction.trim()}
            onClick={() => void handleApplyInlineEdit()}
          >
            {inlineBusy ? <Loader2 size={11} className="spin" /> : <Wand2 size={11} />}
            Áp dụng
          </button>
          <button
            type="button"
            className="btn btn-xs btn-ghost"
            onClick={() => setShowInlineEdit(false)}
          >
            <X size={12} />
          </button>
          {inlineNote && <div className="vsc-inline-note">{inlineNote}</div>}
        </div>
      )}

      {/* Built-in Extensions Drawer */}
      {showExtensions && (
        <div className="vsc-ext-panel">
          <div className="vsc-ext-head">
            <span style={{ display: "inline-flex", alignItems: "center", gap: 6, fontWeight: 700, fontSize: 12 }}>
              <Blocks size={13} style={{ color: "var(--accent)" }} />
              Extensions tích hợp (VS Code Mini)
            </span>
            <div style={{ display: "flex", gap: 6 }}>
              {activeFile && !activeIsTest && (
                <>
                  <button
                    type="button"
                    className="btn btn-xs"
                    onClick={handleTriggerCopilotNow}
                    disabled={!copilotReady || copilotBusy}
                    title="Gọi gợi ý Copilot ngay tại con trỏ (Alt+\)"
                  >
                    <Sparkles size={11} /> Gợi ý ngay (Alt+\)
                  </button>
                  <button
                    type="button"
                    className="btn btn-xs"
                    onClick={handleFormatDocument}
                    title="Căn lề đẹp code hiện tại (Shift+Alt+F)"
                  >
                    Format Code
                  </button>
                </>
              )}
              <button
                type="button"
                className="btn btn-xs btn-ghost"
                onClick={() => setShowExtensions(false)}
              >
                <X size={12} />
              </button>
            </div>
          </div>

          <div className="vsc-ext-grid">
            <label className="vsc-ext-item">
              <input
                type="checkbox"
                checked={extPrefs.copilot}
                onChange={() => toggleExt("copilot")}
              />
              <div style={{ flex: 1 }}>
                <div className="vsc-ext-name">AI Copilot Ghost-Text</div>
                <div className="vsc-ext-desc">
                  Gợi ý mờ khi gõ, bấm <code>Tab</code> nhận · <code>Alt+\</code> gọi ngay
                  {!copilotReady && " (cần GitHub Token hoặc AI Key)"}
                </div>
                <div style={{ marginTop: 5, display: "flex", alignItems: "center", gap: 6 }}>
                  <span style={{ fontSize: 10.5, color: "var(--text-secondary)" }}>Nguồn:</span>
                  <select
                    className="select"
                    style={{ width: "auto", padding: "2px 6px", fontSize: 10.5 }}
                    value={extPrefs.copilotEngine}
                    onClick={(e) => e.stopPropagation()}
                    onChange={(e) =>
                      setExtPrefs((p) => ({
                        ...p,
                        copilotEngine: e.target.value as CopilotEngineMode,
                      }))
                    }
                  >
                    <option value="ai">AI API Key (Gemini / ChatGPT / Groq · Nhanh nhất)</option>
                    <option value="auto">Tự động (AI Key → GitHub fallback)</option>
                    <option value="github">GitHub Token (đã ngừng 30/07/2026)</option>
                  </select>
                </div>
              </div>
            </label>

            <label className="vsc-ext-item">
              <input
                type="checkbox"
                checked={extPrefs.snippets}
                onChange={() => toggleExt("snippets")}
              />
              <div>
                <div className="vsc-ext-name">Snippets &amp; IntelliSense Pack</div>
                <div className="vsc-ext-desc">
                  Gõ tắt <code>def</code>, <code>main</code>, <code>fori</code>, <code>html5</code>, <code>flexcenter</code>, <code>sel</code> (0ms offline)
                </div>
              </div>
            </label>

            <label className="vsc-ext-item">
              <input
                type="checkbox"
                checked={extPrefs.livePreview}
                onChange={() => toggleExt("livePreview")}
              />
              <div>
                <div className="vsc-ext-name">Live Server Preview</div>
                <div className="vsc-ext-desc">
                  Chạy thử HTML/CSS/JS trực tiếp + bắt <code>console.log</code> tức thì
                </div>
              </div>
            </label>

            <label className="vsc-ext-item">
              <input
                type="checkbox"
                checked={extPrefs.bracketColor}
                onChange={() => toggleExt("bracketColor")}
              />
              <div>
                <div className="vsc-ext-name">Bracket Pair Colorizer</div>
                <div className="vsc-ext-desc">Tô màu cặp ngoặc lồng nhau giúp đọc code nhanh</div>
              </div>
            </label>

            <label className="vsc-ext-item">
              <input
                type="checkbox"
                checked={extPrefs.wordWrap}
                onChange={() => toggleExt("wordWrap")}
              />
              <div>
                <div className="vsc-ext-name">Word Wrap</div>
                <div className="vsc-ext-desc">Tự động xuống dòng dài không cần cuộn ngang</div>
              </div>
            </label>
          </div>
          {copilotStatus && (
            <div style={{ fontSize: 11, color: "var(--text-muted)", marginTop: 4 }}>
              Copilot gần nhất: <span className="mono">{copilotStatus}</span>
            </div>
          )}
        </div>
      )}

      {/* VS Code Main Split: Mini Explorer + Monaco Editor (+ Optional Live Preview) & Terminal */}
      <div className="vsc-body">
        {showExplorer && (
          <aside className="vsc-explorer">
            <div className="vsc-explorer-head">
              <span className="vsc-explorer-title">EXPLORER ({files.length})</span>
              {unrelatedPaths.length > 0 && onCleanUnrelatedFiles && (
                <button
                  type="button"
                  className="vsc-clean-btn"
                  onClick={onCleanUnrelatedFiles}
                  title={`Xóa nhanh ${unrelatedPaths.length} file không liên quan: ${unrelatedPaths.join(", ")}`}
                >
                  <Trash2 size={10} /> Dọn thừa ({unrelatedPaths.length})
                </button>
              )}
            </div>
            <div className="vsc-file-list">
              {files.map((f, idx) => {
                const locked = isTestFile(f.path);
                const modified =
                  repoBaseline[f.path] !== undefined && repoBaseline[f.path] !== f.content;
                const isMd = f.path.toLowerCase().endsWith(".md");
                const isUnrelated = unrelatedPaths.includes(f.path);
                return (
                  <div
                    key={`${f.path}-${idx}`}
                    className={`vsc-file-row ${idx === activeFileIdx ? "active" : ""}`}
                    onClick={() => onSelectFile(idx)}
                    title={
                      locked
                        ? `${f.path} (File test gốc — chỉ đọc)`
                        : isUnrelated
                          ? `${f.path} (File không liên quan tới bài hiện tại — có thể xóa)`
                          : f.path
                    }
                  >
                    {locked ? (
                      <Lock size={12} style={{ color: "var(--warning)", flexShrink: 0 }} />
                    ) : isMd ? (
                      <FileText size={12} style={{ color: "var(--accent)", flexShrink: 0 }} />
                    ) : (
                      <FileCode2 size={12} style={{ color: isUnrelated ? "#f87171" : "#34d399", flexShrink: 0 }} />
                    )}
                    <span className="vsc-file-name mono">{f.path}</span>
                    {isUnrelated && (
                      <span className="vsc-unrelated-tag" title="Không liên quan tới đề/test bài này">
                        thừa
                      </span>
                    )}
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
                placeholder="+ main.py / index.html"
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
          <div className={`vsc-editor-split ${showPreview ? "with-preview" : ""}`}>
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
                    onMount={handleEditorMount}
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
                      wordWrap: extPrefs.wordWrap || activeLang === "markdown" ? "on" : "off",
                      minimap: { enabled: showMinimap },
                      scrollBeyondLastLine: false,
                      smoothScrolling: true,
                      automaticLayout: true,
                      bracketPairColorization: { enabled: extPrefs.bracketColor },
                      inlineSuggest: { enabled: extPrefs.copilot, mode: "subwordSmart" },
                      quickSuggestions: extPrefs.snippets,
                      suggestOnTriggerCharacters: true,
                      padding: { top: 8, bottom: 8 },
                    }}
                  />
                )
              ) : (
                <div className="empty-state" style={{ height: "100%" }}>
                  <FilePlus2 size={24} style={{ opacity: 0.45 }} />
                  <div style={{ fontSize: 12.5 }}>
                    Bấm <b>Đọc file repo</b>, <b>AI Giải Bài Tập</b>, hoặc tạo tệp mới (<code>.py</code>, <code>.c</code>, <code>.cpp</code>, <code>.js</code>, <code>.html</code>, <code>.sql</code>) ở góc trái dưới.
                  </div>
                </div>
              )}
            </div>

            {/* Live Server Preview Pane for HTML/CSS/JS */}
            {showPreview && (
              <div className="vsc-preview-pane">
                <div className="vsc-preview-bar">
                  <span style={{ display: "inline-flex", alignItems: "center", gap: 5, fontWeight: 700, fontSize: 11.5 }}>
                    <Eye size={12} style={{ color: "#34d399" }} /> Live Preview
                  </span>
                  <div style={{ display: "flex", gap: 5 }}>
                    <button
                      type="button"
                      className="btn btn-xs"
                      onClick={() => {
                        setPreviewLogs([]);
                        setPreviewKey((k) => k + 1);
                      }}
                    >
                      <RefreshCw size={10} /> Tải lại
                    </button>
                    <button
                      type="button"
                      className="btn btn-xs btn-ghost"
                      onClick={() => setShowPreview(false)}
                    >
                      <X size={12} />
                    </button>
                  </div>
                </div>
                <iframe
                  key={previewKey}
                  title="VS Code Mini Live Preview"
                  className="vsc-preview-iframe"
                  sandbox="allow-scripts"
                  srcDoc={previewSrcDoc}
                />
                {previewLogs.length > 0 && (
                  <div className="vsc-preview-console mono">
                    {previewLogs.map((entry, idx) => (
                      <div
                        key={idx}
                        style={{
                          color:
                            entry.level === "error"
                              ? "#fca5a5"
                              : entry.level === "warn"
                                ? "#fcd34d"
                                : "#cbd5e1",
                        }}
                      >
                        [{entry.level}] {entry.text}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>

          {/* Live Copilot Mini Status Bar */}
          {activeFile && !activeIsTest && (copilotBusy || copilotStatus) && (
            <div className="vsc-copilot-status mono">
              {copilotBusy ? (
                <span>✨ Copilot đang gợi ý code...</span>
              ) : (
                <span>{copilotStatus}</span>
              )}
            </div>
          )}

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
                    <Play size={11} /> Universal Runner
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
                  {terminalTab === "run" && runOutput && !runOutput.ok && onAiFixFromRunError && (
                    <button
                      type="button"
                      className="btn btn-xs btn-primary"
                      disabled={solvingAi}
                      onClick={() =>
                        onAiFixFromRunError({
                          entryFile: runOutput.entryFile,
                          runner: runOutput.runner,
                          exitCode: runOutput.exitCode,
                          stdout: runOutput.stdout,
                          stderr: runOutput.stderr,
                        })
                      }
                      title="Gửi lỗi biên dịch / runtime của file đang chạy cho AI sửa ngay"
                    >
                      <Sparkles size={11} /> Gửi lỗi {runOutput.runner} cho AI sửa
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
                    <div style={{ display: "flex", gap: 6, alignItems: "flex-start" }}>
                      <textarea
                        rows={2}
                        className="input mono"
                        style={{ flex: 1, padding: "4px 8px", fontSize: 11.5, resize: "vertical", minHeight: 34 }}
                        placeholder="Nhập Input (stdin) cho input() / scanf() / cin >> (mỗi dòng 1 giá trị)..."
                        value={stdinText}
                        onChange={(e) => setStdinText(e.target.value)}
                      />
                      <button
                        type="button"
                        className="btn btn-xs btn-success"
                        onClick={handleRunActiveCode}
                        disabled={runningCode || !activeCanRun}
                      >
                        {runningCode ? <Loader2 size={11} className="spin" /> : <Play size={11} />}
                        Chạy {activeFile ? getRunnerLabel(activeFile.path) : ""}
                      </button>
                    </div>
                    {runOutput ? (
                      <>
                        <div style={{ fontSize: 11.5, color: runOutput.ok ? "#34d399" : "#f87171", fontWeight: 600 }}>
                          $ {runOutput.runner} {runOutput.entryFile} → exit {runOutput.exitCode} ({runOutput.durationMs}ms)
                        </div>
                        <pre className="vsc-pre mono">
                          {[runOutput.stdout.trim(), runOutput.stderr.trim()]
                            .filter(Boolean)
                            .join("\n") || "(Không có output)"}
                        </pre>
                      </>
                    ) : (
                      <div style={{ fontSize: 12, color: "var(--text-muted)" }}>
                        Hỗ trợ chạy trực tiếp: <code>.py</code>, <code>.c</code>, <code>.cpp</code>, <code>.js</code>, <code>.ts</code>, <code>.sql</code>, <code>.sh</code> và Live Preview cho <code>.html/.css</code>.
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
