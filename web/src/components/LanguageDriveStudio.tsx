import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  CloudUpload,
  Eye,
  EyeOff,
  ExternalLink,
  FileAudio,
  FileText,
  FolderOpen,
  Image as ImageIcon,
  KeyRound,
  Loader2,
  Mic,
  Pause,
  Play,
  QrCode,
  RefreshCw,
  Scissors,
  Send,
  Smartphone,
  Sparkles,
  Square,
  Trash2,
  Upload,
} from "lucide-react";
import { resolveApiUrl, solveHomeworkWithAiApi, submitLmsHomework } from "../api";
import {
  deleteDriveFile,
  listHomeworkFolderFiles,
  loadStoredGoogleDriveConfig,
  pushFilesToGoogleDriveRepo,
  requestGoogleDriveAccessToken,
  sanitizeDriveFolderName,
  saveStoredGoogleDriveConfig,
  type DriveListedFile,
  type DriveUploadFileInput,
  type GoogleDriveStoredConfig,
} from "../lib/googleDriveRepo";
import {
  buildPdfFromJpegImages,
  computeSpeechMatchScore,
  enhanceAndCompressImageBlob,
  formatScriptForReading,
  formatStudentFileName,
  trimAndConvertAudioBlobToWav,
} from "../lib/languageMediaTools";
import type {
  AiConfig,
  ApiTraceEntry,
  ConnectionConfig,
  HomeworkItem,
} from "../types";

interface StagedAttachment {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  blob: Blob;
  previewUrl?: string;
  source: "mic" | "upload" | "phone" | "pdf";
}

interface LanguageDriveStudioProps {
  config: ConnectionConfig;
  aiConfig: AiConfig;
  isAiReady: boolean;
  courseName: string;
  sessionId: string | null;
  sessionPosition?: number;
  sessionName: string;
  homework: HomeworkItem;
  extraStripPhrases: string[];
  sessionClosed: boolean;
  outOfAttempts: boolean;
  initialSubmittedUrl: string;
  onOpenSettings: () => void;
  onTraces: (traces?: ApiTraceEntry[]) => void;
  onToast: (kind: "info" | "success" | "error", text: string) => void;
  onSubmittedSuccess: () => void;
}

const NAME_TPL_STORAGE_KEY = "tinh_hoa_lang_filename_tpl_v1";
const MAX_WARN_BYTES = 25 * 1024 * 1024;

function formatDuration(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function detectSpeechLang(courseName: string, title: string, script: string): string {
  const text = `${courseName} ${title} ${script}`;
  if (/[\u3040-\u30FF\u4E00-\u9FFF]|nhật|japanese|jlpt/i.test(text)) return "ja-JP";
  if (/hàn|korean|[\uAC00-\uD7AF]/i.test(text)) return "ko-KR";
  return "en-US";
}

export function LanguageDriveStudio({
  config,
  aiConfig,
  isAiReady,
  courseName,
  sessionId,
  sessionPosition,
  sessionName,
  homework,
  extraStripPhrases,
  sessionClosed,
  outOfAttempts,
  initialSubmittedUrl,
  onOpenSettings,
  onTraces,
  onToast,
  onSubmittedSuccess,
}: LanguageDriveStudioProps) {
  // #1, #8, #9: AI Script + Teleprompter + Pronunciation Check + Hide Romaji/IPA
  const [aiScript, setAiScript] = useState("");
  const [solvingAi, setSolvingAi] = useState(false);
  const [aiUsedModel, setAiUsedModel] = useState<string | null>(null);
  const [includeScriptFile, setIncludeScriptFile] = useState(false);
  const [hideHints, setHideHints] = useState(false);
  const [teleprompterOn, setTeleprompterOn] = useState(false);
  const [teleprompterSpeed, setTeleprompterSpeed] = useState<1 | 2 | 3>(2);
  const scriptRef = useRef<HTMLTextAreaElement | null>(null);

  // #8: Speech Pronunciation Check
  const [checkingSpeech, setCheckingSpeech] = useState(false);
  const [speechLang, setSpeechLang] = useState<string>("ja-JP");
  const [speechResult, setSpeechResult] = useState<{
    scorePct: number;
    matchedCount: number;
    totalCount: number;
    phrases: Array<{ phrase: string; matched: boolean }>;
    transcript: string;
  } | null>(null);
  const speechRecRef = useRef<{ stop: () => void } | null>(null);

  // #2, #3: Mic Recorder + Pause/Resume + Live Waveform + Silence Warning
  const [isRecording, setIsRecording] = useState(false);
  const [isPaused, setIsPaused] = useState(false);
  const [recordingSec, setRecordingSec] = useState(0);
  const [micLevel, setMicLevel] = useState(0);
  const [micSilentWarn, setMicSilentWarn] = useState(false);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const mediaStreamRef = useRef<MediaStream | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const animFrameRef = useRef<number | null>(null);
  const silentFramesRef = useRef(0);
  const audioChunksRef = useRef<Blob[]>([]);
  const timerRef = useRef<number | null>(null);

  // #4, #5, #6, #7, #14: Staged files + Audio Trim/WAV + Image Enhance/PDF
  const [attachments, setAttachments] = useState<StagedAttachment[]>([]);
  const [isDragging, setIsDragging] = useState(false);
  const [enhanceHandwriting, setEnhanceHandwriting] = useState(true);
  const [processingMediaId, setProcessingMediaId] = useState<string | null>(null);
  const [mergingPdf, setMergingPdf] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  // #10: QR Phone Upload Relay
  const [qrSession, setQrSession] = useState<{ token: string; url: string } | null>(null);
  const [creatingQr, setCreatingQr] = useState(false);
  const [phoneReceivedCount, setPhoneReceivedCount] = useState(0);
  const [qrExpired, setQrExpired] = useState(false);
  const phoneSeenRef = useRef<Record<string, Set<string>>>({});

  // #11, #12, #13, #15: Google Drive Repo + Silent Refresh + Folder Manager + Public Verify + Filename Template
  const [driveCfg, setDriveCfg] = useState<GoogleDriveStoredConfig>(() =>
    loadStoredGoogleDriveConfig()
  );
  const [showClientIdInput, setShowClientIdInput] = useState(
    () => !loadStoredGoogleDriveConfig().clientId
  );
  const [connectingDrive, setConnectingDrive] = useState(false);
  const [uploadingDrive, setUploadingDrive] = useState(false);
  const [submittingLms, setSubmittingLms] = useState(false);
  const [driveUrlInput, setDriveUrlInput] = useState(initialSubmittedUrl || "");
  const [lastDriveFolderUrl, setLastDriveFolderUrl] = useState<string | null>(null);
  const [publicVerified, setPublicVerified] = useState(false);
  const [driveFiles, setDriveFiles] = useState<DriveListedFile[]>([]);
  const [loadingDriveFiles, setLoadingDriveFiles] = useState(false);
  const [showDriveManager, setShowDriveManager] = useState(false);
  const [filenameTemplate, setFilenameTemplate] = useState<string>(() => {
    try {
      return localStorage.getItem(NAME_TPL_STORAGE_KEY) || "{student}_{session}_{bai}";
    } catch {
      return "{student}_{session}_{bai}";
    }
  });

  const isDriveConnected = Boolean(
    driveCfg.accessToken && driveCfg.expiresAt > Date.now() + 15_000
  );

  const sessionTag = sessionPosition ? `S${String(sessionPosition).padStart(2, "0")}` : "Buoi";
  const homeworkTag = homework.position ? `Bai${homework.position}` : "BaiTap";

  const sessionFolderLabel = useMemo(
    () => sanitizeDriveFolderName(`${sessionTag} - ${sessionName}`, sessionTag),
    [sessionName, sessionTag]
  );

  const homeworkFolderLabel = useMemo(
    () => sanitizeDriveFolderName(`${homeworkTag} - ${homework.title}`, homeworkTag),
    [homework.title, homeworkTag]
  );

  const displayedScript = useMemo(
    () => formatScriptForReading(aiScript, hideHints),
    [aiScript, hideHints]
  );

  const imageAttachments = useMemo(
    () => attachments.filter((a) => a.mimeType.startsWith("image/")),
    [attachments]
  );

  // Listen for same-tab OAuth callback sync
  useEffect(() => {
    const onSynced = () => setDriveCfg(loadStoredGoogleDriveConfig());
    window.addEventListener("gdrive-token-synced", onSynced);
    return () => window.removeEventListener("gdrive-token-synced", onSynced);
  }, []);

  // Reset per-homework local state cleanly when switching homework item
  useEffect(() => {
    setAiScript("");
    setAiUsedModel(null);
    setSpeechResult(null);
    setDriveUrlInput(initialSubmittedUrl || "");
    setLastDriveFolderUrl(null);
    setPublicVerified(false);
    setDriveFiles([]);
    setQrSession(null);
    setPhoneReceivedCount(0);
    setQrExpired(false);
    setAttachments((prev) => {
      for (const a of prev) {
        if (a.previewUrl) URL.revokeObjectURL(a.previewUrl);
      }
      return [];
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [homework.id]);

  // Keep the Drive link box synced with the latest LMS-submitted URL WITHOUT wiping staged/received files
  useEffect(() => {
    if (initialSubmittedUrl) setDriveUrlInput((cur) => cur || initialSubmittedUrl);
  }, [initialSubmittedUrl]);

  // #1: Teleprompter auto-scroll while recording (and not paused)
  useEffect(() => {
    if (!teleprompterOn || !isRecording || isPaused) return;
    const el = scriptRef.current;
    if (!el) return;
    const stepPx = teleprompterSpeed === 1 ? 0.6 : teleprompterSpeed === 2 ? 1.2 : 2.1;
    const id = window.setInterval(() => {
      if (el.scrollTop + el.clientHeight < el.scrollHeight) {
        el.scrollTop += stepPx;
      }
    }, 50);
    return () => window.clearInterval(id);
  }, [teleprompterOn, isRecording, isPaused, teleprompterSpeed]);

  // #10: Instant SSE Push Stream + Fast Poll Safety-Net + Zero-Base64 Binary Download
  useEffect(() => {
    if (!qrSession) return;
    const token = qrSession.token;
    let disposed = false;
    if (!phoneSeenRef.current[token]) phoneSeenRef.current[token] = new Set<string>();
    const seenIds = phoneSeenRef.current[token];
    const inflight = new Set<string>();

    const guessMime = (name: string, declared: string, blobType: string): string => {
      const pick = [declared, blobType].find((t) => t && t !== "application/octet-stream");
      if (pick) return pick;
      const ext = (name.split(".").pop() || "").toLowerCase();
      const map: Record<string, string> = {
        jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", webp: "image/webp", heic: "image/heic",
        pdf: "application/pdf", mp3: "audio/mpeg", m4a: "audio/mp4", wav: "audio/wav", ogg: "audio/ogg",
        webm: "audio/webm", aac: "audio/aac",
      };
      return map[ext] || "application/octet-stream";
    };

    const pullBinaryFile = async (meta: { id: string; name: string; mimeType: string; size: number }) => {
      if (disposed || seenIds.has(meta.id) || inflight.has(meta.id)) return;
      inflight.add(meta.id);
      try {
        const res = await fetch(
          resolveApiUrl(
            `/api/lang/mobile-session/${encodeURIComponent(token)}/file/${encodeURIComponent(meta.id)}`
          )
        );
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const blob = await res.blob();
        if (blob.size === 0) throw new Error("empty");
        const mime = guessMime(meta.name, meta.mimeType, blob.type);
        const typedBlob = blob.type === mime ? blob : new Blob([blob], { type: mime });
        // Mark as seen ONLY after a fully successful download → failed downloads are retried automatically
        seenIds.add(meta.id);
        const item: StagedAttachment = {
          id: `ph-${meta.id}`,
          name: meta.name,
          mimeType: mime,
          size: typedBlob.size,
          blob: typedBlob,
          previewUrl:
            mime.startsWith("audio/") || mime.startsWith("image/")
              ? URL.createObjectURL(typedBlob)
              : undefined,
          source: "phone",
        };
        setAttachments((prev) =>
          prev.some((p) => p.id === item.id) ? prev : [...prev, item]
        );
        setPhoneReceivedCount((n) => n + 1);
        onToast("success", `⚡ Đã nhận ${meta.name} (${formatBytes(typedBlob.size)}) từ Điện thoại!`);
      } catch {
        // will be retried on next poll tick
      } finally {
        inflight.delete(meta.id);
      }
    };

    // 1. Primary: Instant SSE push
    let es: EventSource | null = null;
    try {
      es = new EventSource(
        resolveApiUrl(`/api/lang/mobile-session/${encodeURIComponent(token)}/stream`)
      );
      es.addEventListener("file", (ev) => {
        try {
          const meta = JSON.parse((ev as MessageEvent).data) as {
            id: string;
            name: string;
            mimeType: string;
            size: number;
          };
          void pullBinaryFile(meta);
        } catch {
          // ignore malformed SSE chunk
        }
      });
      // If proxy/browser cannot hold SSE, close it quietly — the 1.2s poll below keeps syncing!
      es.onerror = () => {
        es?.close();
        es = null;
      };
    } catch {
      es = null;
    }

    // 2. Fast safety-net poll (every 1.2s) — works through ANY proxy/CDN/serverless layer
    const fallbackPoll = async () => {
      if (disposed) return;
      try {
        const res = await fetch(
          resolveApiUrl(`/api/lang/mobile-session/${encodeURIComponent(token)}/files`),
          { cache: "no-store" }
        );
        if (res.status === 404) {
          setQrExpired(true);
          return;
        }
        if (!res.ok) return;
        const rawText = await res.text();
        if (!rawText || rawText.trim().startsWith("<")) return;
        const data = JSON.parse(rawText) as {
          ok?: boolean;
          files?: Array<{ id: string; name: string; mimeType: string; size: number }>;
        };
        if (data.ok && data.files && data.files.length > 0) {
          await Promise.all(data.files.map((m) => pullBinaryFile(m)));
        }
      } catch {
        // ignore transient poll errors
      }
    };
    void fallbackPoll();
    const timer = window.setInterval(() => void fallbackPoll(), 1200);

    return () => {
      disposed = true;
      window.clearInterval(timer);
      if (es) es.close();
    };
  }, [qrSession, onToast]);

  // Cleanup recorder, waveform & speech recognizer on unmount
  useEffect(() => {
    return () => {
      if (timerRef.current) window.clearInterval(timerRef.current);
      if (animFrameRef.current) cancelAnimationFrame(animFrameRef.current);
      if (audioCtxRef.current) void audioCtxRef.current.close().catch(() => {});
      if (mediaStreamRef.current) {
        mediaStreamRef.current.getTracks().forEach((t) => t.stop());
      }
      speechRecRef.current?.stop();
    };
  }, []);

  const stopWaveformMonitor = useCallback(() => {
    if (animFrameRef.current) {
      cancelAnimationFrame(animFrameRef.current);
      animFrameRef.current = null;
    }
    if (audioCtxRef.current) {
      void audioCtxRef.current.close().catch(() => {});
      audioCtxRef.current = null;
    }
    setMicLevel(0);
    setMicSilentWarn(false);
    silentFramesRef.current = 0;
  }, []);

  const handleAiSolveLanguage = async () => {
    if (!isAiReady) {
      onToast("error", "Chưa cấu hình AI API Key. Mở tab Cài Đặt để kết nối trước.");
      onOpenSettings();
      return;
    }
    setSolvingAi(true);
    try {
      const langInstruction = [
        "CHẾ ĐỘ BÀI TẬP NGOẠI NGỮ (KHÔNG VIẾT CODE LẬP TRÌNH):",
        "1. Giải đầy đủ, chính xác 100% yêu cầu của ĐỀ BÀI NGOẠI NGỮ (Tiếng Nhật / Tiếng Anh / v.v.).",
        "2. Nếu là Tiếng Nhật: ghi rõ từng câu gồm [Chữ Nhật (Kanji/Kana)] + (Phiên âm Romaji trong ngoặc đơn) + [Dịch nghĩa Tiếng Việt].",
        "3. Nếu là Tiếng Anh: ghi rõ bài làm/kịch bản nói tự nhiên + /phiên âm IPA/ cho từ khó + [Dịch nghĩa Tiếng Việt].",
        "4. Trình bày cực kỳ rõ ràng theo từng câu/đoạn để sinh viên nhìn đọc trực tiếp vào Micro thu âm ngay lập tức.",
        "5. Xuất toàn bộ nội dung bài làm vào đúng 1 tệp duy nhất `===FILE: bai_lam_ngoai_ngu.md===` ... `===END_FILE===`.",
      ].join("\n");

      const res = await solveHomeworkWithAiApi({
        aiConfig,
        title: homework.title,
        description: homework.description,
        courseName,
        sessionName,
        sessionPosition,
        extraInstruction: langInstruction,
        customStripLines: extraStripPhrases,
        mode: "solve",
      });
      onTraces(res.traces);
      if (res.ok && res.files && res.files.length > 0) {
        const combined = res.files
          .map((f) => f.content.trim())
          .filter(Boolean)
          .join("\n\n");
        setAiScript(combined);
        setAiUsedModel(res.usedModel || "AI");
        onToast(
          "success",
          `✨ AI (${res.usedModel || "AI"}) đã soạn xong bài & kịch bản đọc! Bật Teleprompter hoặc bấm Thu âm ngay.`
        );
      } else {
        onToast("error", res.error || "AI chưa tạo được bài giải ngoại ngữ.");
      }
    } catch (err) {
      onToast("error", err instanceof Error ? err.message : String(err));
    } finally {
      setSolvingAi(false);
    }
  };

  // #8: Live Pronunciation Check via Web Speech API
  const handleTogglePronunciationCheck = () => {
    if (checkingSpeech) {
      speechRecRef.current?.stop();
      setCheckingSpeech(false);
      return;
    }
    const SpeechRecCtor =
      (window as unknown as { SpeechRecognition?: new () => unknown }).SpeechRecognition ||
      (window as unknown as { webkitSpeechRecognition?: new () => unknown }).webkitSpeechRecognition;
    if (!SpeechRecCtor) {
      onToast("error", "Trình duyệt chưa hỗ trợ Web Speech API (hãy dùng Chrome/Edge để chấm phát âm).");
      return;
    }
    if (!aiScript.trim()) {
      onToast("info", "Hãy bấm 'AI Giải & Soạn kịch bản' hoặc nhập đoạn văn mẫu trước khi chấm phát âm.");
      return;
    }
    const rec = new SpeechRecCtor() as {
      lang: string;
      continuous: boolean;
      interimResults: boolean;
      onresult: (ev: { results: ArrayLike<{ 0: { transcript: string } }> }) => void;
      onerror: () => void;
      onend: () => void;
      start: () => void;
      stop: () => void;
    };
    const detectedLang = detectSpeechLang(courseName, homework.title, aiScript);
    setSpeechLang(detectedLang);
    rec.lang = detectedLang;
    rec.continuous = true;
    rec.interimResults = true;
    rec.onresult = (ev) => {
      let full = "";
      for (let i = 0; i < ev.results.length; i += 1) {
        full += `${ev.results[i][0].transcript} `;
      }
      const scored = computeSpeechMatchScore(aiScript, full, detectedLang);
      setSpeechResult({
        scorePct: scored.scorePct,
        matchedCount: scored.matchedCount,
        totalCount: scored.totalCount,
        phrases: scored.phrases,
        transcript: full.trim(),
      });
    };
    rec.onerror = () => setCheckingSpeech(false);
    rec.onend = () => setCheckingSpeech(false);
    speechRecRef.current = rec;
    const initialScore = computeSpeechMatchScore(aiScript, "", detectedLang);
    setSpeechResult({
      scorePct: 0,
      matchedCount: 0,
      totalCount: initialScore.totalCount,
      phrases: initialScore.phrases,
      transcript: "",
    });
    setCheckingSpeech(true);
    rec.start();
  };

  // Cách A + #2 Waveform + #3 Pause/Resume: Start real microphone recording
  const handleStartRecording = async () => {
    if (typeof navigator === "undefined" || !navigator.mediaDevices?.getUserMedia) {
      onToast("error", "Trình duyệt không hỗ trợ ghi âm trực tiếp (cần HTTPS hoặc Chrome mới).");
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      mediaStreamRef.current = stream;
      audioChunksRef.current = [];

      // #2: Live Audio Waveform + Silence detector
      try {
        const AudioCtx =
          window.AudioContext ||
          (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
        const ctx = new AudioCtx();
        audioCtxRef.current = ctx;
        const src = ctx.createMediaStreamSource(stream);
        const analyser = ctx.createAnalyser();
        analyser.fftSize = 256;
        src.connect(analyser);
        const dataArr = new Uint8Array(analyser.frequencyBinCount);
        const tick = () => {
          analyser.getByteTimeDomainData(dataArr);
          let maxDev = 0;
          for (let i = 0; i < dataArr.length; i += 1) {
            const dev = Math.abs(dataArr[i] - 128) / 128;
            if (dev > maxDev) maxDev = dev;
          }
          const pct = Math.min(100, Math.round(maxDev * 260));
          setMicLevel(pct);
          if (pct < 4) {
            silentFramesRef.current += 1;
            if (silentFramesRef.current > 180) setMicSilentWarn(true);
          } else {
            silentFramesRef.current = 0;
            setMicSilentWarn(false);
          }
          animFrameRef.current = requestAnimationFrame(tick);
        };
        animFrameRef.current = requestAnimationFrame(tick);
      } catch {
        // waveform optional
      }

      const preferredMime = MediaRecorder.isTypeSupported("audio/webm;codecs=opus")
        ? "audio/webm;codecs=opus"
        : MediaRecorder.isTypeSupported("audio/webm")
          ? "audio/webm"
          : MediaRecorder.isTypeSupported("audio/mp4")
            ? "audio/mp4"
            : "";
      const recorder = preferredMime
        ? new MediaRecorder(stream, { mimeType: preferredMime })
        : new MediaRecorder(stream);
      mediaRecorderRef.current = recorder;

      recorder.ondataavailable = (ev) => {
        if (ev.data && ev.data.size > 0) {
          audioChunksRef.current.push(ev.data);
        }
      };
      recorder.onstop = () => {
        stopWaveformMonitor();
        const mime = recorder.mimeType || "audio/webm";
        const ext = mime.includes("mp4") ? "m4a" : mime.includes("ogg") ? "ogg" : "webm";
        const blob = new Blob(audioChunksRef.current, { type: mime });
        const previewUrl = URL.createObjectURL(blob);
        const fileName = formatStudentFileName({
          template: filenameTemplate,
          courseName,
          sessionTag,
          homeworkTag,
          ext,
        });

        setAttachments((prev) => {
          const filtered = prev.filter((item) => {
            if (item.source === "mic" && item.name === fileName) {
              if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
              return false;
            }
            return true;
          });
          return [
            {
              id: `mic-${Date.now()}`,
              name: fileName,
              mimeType: mime,
              size: blob.size,
              blob,
              previewUrl,
              source: "mic",
            },
            ...filtered,
          ];
        });
        stream.getTracks().forEach((t) => t.stop());
        mediaStreamRef.current = null;
        onToast("success", `✓ Đã lưu bản thu âm ${fileName} (${formatBytes(blob.size)})!`);
      };

      recorder.start(250);
      setIsRecording(true);
      setIsPaused(false);
      setRecordingSec(0);
      timerRef.current = window.setInterval(() => {
        setRecordingSec((s) => s + 1);
      }, 1000);
    } catch (err) {
      stopWaveformMonitor();
      onToast(
        "error",
        `Không mở được Micro: ${err instanceof Error ? err.message : "Hãy cấp quyền Micro cho trình duyệt."}`
      );
    }
  };

  // #3: Pause / Resume Recording
  const handleTogglePauseRecording = () => {
    const rec = mediaRecorderRef.current;
    if (!rec) return;
    if (rec.state === "recording") {
      rec.pause();
      setIsPaused(true);
      if (timerRef.current) {
        window.clearInterval(timerRef.current);
        timerRef.current = null;
      }
    } else if (rec.state === "paused") {
      rec.resume();
      setIsPaused(false);
      timerRef.current = window.setInterval(() => {
        setRecordingSec((s) => s + 1);
      }, 1000);
    }
  };

  const handleStopRecording = () => {
    if (timerRef.current) {
      window.clearInterval(timerRef.current);
      timerRef.current = null;
    }
    setIsRecording(false);
    setIsPaused(false);
    if (mediaRecorderRef.current && mediaRecorderRef.current.state !== "inactive") {
      mediaRecorderRef.current.stop();
    }
  };

  // #4 & #5: Trim silence + Convert audio to universal .WAV
  const handleTrimAndConvertToWav = async (item: StagedAttachment) => {
    setProcessingMediaId(item.id);
    try {
      const { blob, originalDurationSec, trimmedDurationSec } =
        await trimAndConvertAudioBlobToWav(item.blob, true);
      const newName = item.name.replace(/\.[^.]+$/, "") + ".wav";
      const previewUrl = URL.createObjectURL(blob);
      setAttachments((prev) =>
        prev.map((a) => {
          if (a.id !== item.id) return a;
          if (a.previewUrl) URL.revokeObjectURL(a.previewUrl);
          return {
            ...a,
            name: newName,
            mimeType: "audio/wav",
            size: blob.size,
            blob,
            previewUrl,
          };
        })
      );
      onToast(
        "success",
        `✂️ Đã cắt im lặng (${originalDurationSec.toFixed(1)}s → ${trimmedDurationSec.toFixed(1)}s) & xuất ${newName} chuẩn mọi thiết bị!`
      );
    } catch (err) {
      onToast("error", `Không xử lý được file audio: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setProcessingMediaId(null);
    }
  };

  // Cách C + #7/#14: Add uploaded files with automatic image compression & >25MB warning
  const addFilesList = async (fileList: FileList | File[]) => {
    const arr = Array.from(fileList);
    if (arr.length === 0) return;
    const added: StagedAttachment[] = [];
    for (const f of arr) {
      let finalBlob: Blob = f;
      let finalName = f.name;
      let finalMime = f.type || "application/octet-stream";

      // #7 & #14: Auto-compress & optionally enhance handwritten notebook photos
      if (f.type.startsWith("image/") && f.size > 350_000) {
        try {
          const enhanced = await enhanceAndCompressImageBlob(f, {
            enhanceHandwriting,
            maxDim: 1920,
            quality: 0.85,
          });
          finalBlob = enhanced.blob;
          finalMime = "image/jpeg";
          finalName = f.name.replace(/\.[^.]+$/, "") + ".jpg";
        } catch {
          // fallback to original image
        }
      }
      if (finalBlob.size > MAX_WARN_BYTES) {
        onToast(
          "info",
          `⚠ Tệp ${finalName} khá nặng (${formatBytes(finalBlob.size)}) — có thể upload hơi chậm trên 4G.`
        );
      }
      added.push({
        id: `up-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        name: finalName,
        mimeType: finalMime,
        size: finalBlob.size,
        blob: finalBlob,
        previewUrl:
          finalMime.startsWith("audio/") || finalMime.startsWith("image/")
            ? URL.createObjectURL(finalBlob)
            : undefined,
        source: "upload",
      });
    }
    setAttachments((prev) => [...prev, ...added]);
    onToast("info", `Đã thêm ${added.length} tệp (ảnh lớn đã tự động nén nhẹ).`);
  };

  // #6 & #7: Merge all staged handwritten images into 1 crisp A4 PDF
  const handleMergeImagesToPdf = async () => {
    if (imageAttachments.length === 0) return;
    setMergingPdf(true);
    try {
      const pages: Array<{ bytes: Uint8Array; width: number; height: number }> = [];
      for (const img of imageAttachments) {
        const res = await enhanceAndCompressImageBlob(img.blob, {
          enhanceHandwriting,
          maxDim: 1650,
          quality: 0.85,
        });
        pages.push({ bytes: res.bytes, width: res.width, height: res.height });
      }
      const pdfBytes = buildPdfFromJpegImages(pages);
      const pdfBlob = new Blob([pdfBytes.buffer as ArrayBuffer], { type: "application/pdf" });
      const pdfName = formatStudentFileName({
        template: filenameTemplate,
        courseName,
        sessionTag,
        homeworkTag,
        ext: "pdf",
      });
      const imgIds = new Set(imageAttachments.map((i) => i.id));
      setAttachments((prev) => {
        const kept = prev.filter((item) => {
          if (imgIds.has(item.id)) {
            if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
            return false;
          }
          return true;
        });
        return [
          ...kept,
          {
            id: `pdf-${Date.now()}`,
            name: pdfName,
            mimeType: "application/pdf",
            size: pdfBlob.size,
            blob: pdfBlob,
            source: "pdf",
          },
        ];
      });
      onToast(
        "success",
        `📄 Đã gộp ${pages.length} ảnh thành 1 file ${pdfName} (${formatBytes(pdfBlob.size)})!`
      );
    } catch (err) {
      onToast("error", `Lỗi gộp PDF: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setMergingPdf(false);
    }
  };

  const handleRemoveAttachment = (id: string) => {
    setAttachments((prev) =>
      prev.filter((item) => {
        if (item.id === id && item.previewUrl) {
          URL.revokeObjectURL(item.previewUrl);
        }
        return item.id !== id;
      })
    );
  };

  // #10: Create QR Phone Upload Session
  const handleToggleQrPanel = async () => {
    if (qrSession) {
      setQrSession(null);
      return;
    }
    setCreatingQr(true);
    setPhoneReceivedCount(0);
    setQrExpired(false);
    try {
      const endpoint = resolveApiUrl("/api/lang/mobile-session");
      const res = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ label: `${sessionTag} · ${homework.title}` }),
      });
      const rawText = await res.text();
      if (!rawText || rawText.trim().startsWith("<")) {
        throw new Error(
          "Máy chủ backend chưa cập nhật tuyến QR mới nhất — hãy khởi động lại server (hoặc đợi Render deploy xong sau khi git push)."
        );
      }
      const data = JSON.parse(rawText) as { ok?: boolean; token?: string; error?: string };
      if (!res.ok || !data.ok || !data.token) {
        throw new Error(data.error || `Không tạo được phiên QR (HTTP ${res.status}).`);
      }
      const pagePath = resolveApiUrl(`/api/lang/mobile-page/${data.token}`);
      const fullQrUrl = /^https?:\/\//i.test(pagePath)
        ? pagePath
        : `${window.location.origin}${pagePath}`;
      setQrSession({
        token: data.token,
        url: fullQrUrl,
      });
    } catch (err) {
      onToast("error", err instanceof Error ? err.message : String(err));
    } finally {
      setCreatingQr(false);
    }
  };

  // Phương án A + #11 Silent Refresh: Get or refresh Google Drive OAuth token
  const ensureDriveAccessToken = async (interactiveOnly = false): Promise<string | null> => {
    if (!interactiveOnly && isDriveConnected) {
      return driveCfg.accessToken;
    }
    const cleanClientId = driveCfg.clientId.trim();
    if (!cleanClientId) {
      setShowClientIdInput(true);
      onToast(
        "error",
        "Hãy nhập Google OAuth Client ID (hoặc cấu hình VITE_GOOGLE_CLIENT_ID trên Vercel) để kết nối 1-Click."
      );
      return null;
    }
    setConnectingDrive(true);
    try {
      // #11: Try silent refresh first if user previously connected
      let tokenRes: { accessToken: string; expiresAt: number } | null = null;
      if (!interactiveOnly && driveCfg.accessToken) {
        try {
          tokenRes = await requestGoogleDriveAccessToken(cleanClientId, { silent: true });
        } catch {
          tokenRes = null;
        }
      }
      if (!tokenRes) {
        tokenRes = await requestGoogleDriveAccessToken(cleanClientId, { silent: false });
      }
      const updated: GoogleDriveStoredConfig = {
        ...driveCfg,
        clientId: cleanClientId,
        accessToken: tokenRes.accessToken,
        expiresAt: tokenRes.expiresAt,
      };
      setDriveCfg(updated);
      saveStoredGoogleDriveConfig(updated);
      setShowClientIdInput(false);
      onToast("success", "✓ Đã kết nối Google Drive (quyền an toàn drive.file)!");
      return tokenRes.accessToken;
    } catch (err) {
      onToast("error", err instanceof Error ? err.message : String(err));
      return null;
    } finally {
      setConnectingDrive(false);
    }
  };

  // #12: Load existing files inside the homework's Drive Repo folder
  const handleLoadDriveFolderFiles = async () => {
    const token = await ensureDriveAccessToken(false);
    if (!token) return;
    setShowDriveManager(true);
    setLoadingDriveFiles(true);
    try {
      const res = await listHomeworkFolderFiles({
        accessToken: token,
        courseName,
        sessionLabel: sessionFolderLabel,
        homeworkLabel: homeworkFolderLabel,
      });
      setDriveFiles(res.files);
      if (res.folderUrl) setLastDriveFolderUrl(res.folderUrl);
    } catch (err) {
      onToast("error", err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingDriveFiles(false);
    }
  };

  const handleDeleteDriveFile = async (fileId: string, name: string) => {
    const token = await ensureDriveAccessToken(false);
    if (!token) return;
    try {
      await deleteDriveFile({ accessToken: token, fileId });
      setDriveFiles((prev) => prev.filter((f) => f.id !== fileId));
      onToast("success", `Đã xóa ${name} khỏi Google Drive.`);
    } catch (err) {
      onToast("error", err instanceof Error ? err.message : String(err));
    }
  };

  const handlePushDriveAndMaybeSubmit = async (autoSubmitToLms: boolean) => {
    const filesToPush: DriveUploadFileInput[] = attachments.map((a) => ({
      name: a.name,
      mimeType: a.mimeType,
      content: a.blob,
    }));
    if (includeScriptFile && aiScript.trim()) {
      filesToPush.push({
        name: formatStudentFileName({
          template: `${filenameTemplate}_kichban`,
          courseName,
          sessionTag,
          homeworkTag,
          ext: "txt",
        }),
        mimeType: "text/plain; charset=utf-8",
        content: aiScript.trim(),
      });
    }
    if (filesToPush.length === 0) {
      onToast(
        "error",
        "Chưa có file thu âm hoặc file tải lên nào. Hãy thu âm bằng Mic (Cách A) hoặc kéo thả file (Cách C) trước."
      );
      return;
    }

    const token = await ensureDriveAccessToken(false);
    if (!token) return;

    setUploadingDrive(true);
    try {
      const pushRes = await pushFilesToGoogleDriveRepo({
        accessToken: token,
        courseName,
        sessionLabel: sessionFolderLabel,
        homeworkLabel: homeworkFolderLabel,
        files: filesToPush,
        makePublic: true,
      });

      setDriveUrlInput(pushRes.primarySubmitUrl);
      setLastDriveFolderUrl(pushRes.folderUrl);
      setPublicVerified(pushRes.publicVerified);

      if (!autoSubmitToLms) {
        onToast(
          "success",
          `☁️ Đã đẩy ${pushRes.uploadedFiles.length} file lên Google Drive${pushRes.publicVerified ? " (đã xác minh quyền Public)" : ""}!`
        );
        return;
      }

      if (!sessionId) {
        onToast("error", "Không xác định được buổi học để nộp bài lên LMS.");
        return;
      }

      setSubmittingLms(true);
      const subRes = await submitLmsHomework(config, {
        sessionId,
        homeworkId: homework.id,
        githubUrl: pushRes.primarySubmitUrl,
        branch: "main",
      });
      onTraces(subRes.traces);
      if (subRes.ok) {
        onToast(
          "success",
          `🎉 Đã Upload Google Drive (${pushRes.publicVerified ? "Public Verified" : "Public"}) & Tự động nộp bài lên Rikkei LMS thành công!`
        );
        onSubmittedSuccess();
      } else {
        onToast(
          "error",
          `Đã Upload Drive thành công nhưng nộp LMS lỗi: ${subRes.error || "Thử bấm Nộp lại."}`
        );
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/401|hết hạn/i.test(msg)) {
        const cleared = { ...driveCfg, accessToken: "", expiresAt: 0 };
        setDriveCfg(cleared);
        saveStoredGoogleDriveConfig(cleared);
      }
      onToast("error", msg);
    } finally {
      setUploadingDrive(false);
      setSubmittingLms(false);
    }
  };

  const handleManualSubmitDriveUrl = async () => {
    const cleanUrl = driveUrlInput.trim();
    if (!cleanUrl || !/^https?:\/\//i.test(cleanUrl)) {
      onToast("error", "Hãy dán đường dẫn Google Drive hợp lệ (bắt đầu bằng https://).");
      return;
    }
    if (!sessionId) {
      onToast("error", "Không xác định được buổi học.");
      return;
    }
    setSubmittingLms(true);
    try {
      const subRes = await submitLmsHomework(config, {
        sessionId,
        homeworkId: homework.id,
        githubUrl: cleanUrl,
        branch: "main",
      });
      onTraces(subRes.traces);
      if (subRes.ok) {
        onToast("success", "🎉 Đã nộp link Google Drive lên Rikkei LMS thành công!");
        onSubmittedSuccess();
      } else {
        onToast("error", subRes.error || "Nộp bài lên LMS thất bại.");
      }
    } catch (err) {
      onToast("error", err instanceof Error ? err.message : String(err));
    } finally {
      setSubmittingLms(false);
    }
  };

  const totalStagedCount =
    attachments.length + (includeScriptFile && aiScript.trim() ? 1 : 0);

  return (
    <div className="lang-studio">
      {/* 1. AI Script + Teleprompter (#1) + Speech Check (#8) + Hide Hints (#9) */}
      <div className="lang-card">
        <div className="lang-card-head">
          <div className="lang-card-title">
            <Sparkles size={14} />
            <span>1. AI Giải Đề &amp; Kịch Bản Đọc</span>
            {aiUsedModel && <span className="lang-mini-pill">{aiUsedModel}</span>}
          </div>
          <div style={{ display: "flex", gap: 5, flexWrap: "wrap" }}>
            <button
              type="button"
              className={`btn btn-xs ${teleprompterOn ? "btn-primary" : ""}`}
              onClick={() => setTeleprompterOn((v) => !v)}
              title="Phóng to chữ & tự động cuộn mượt khi đang thu âm"
            >
              📜 Teleprompter
            </button>
            <button
              type="button"
              className={`btn btn-xs ${hideHints ? "btn-primary" : ""}`}
              onClick={() => setHideHints((v) => !v)}
              title="Ẩn/Hiện phiên âm Romaji hoặc IPA để luyện đọc tự nhiên"
            >
              {hideHints ? <Eye size={11} /> : <EyeOff size={11} />}
              {hideHints ? "Hiện phiên âm" : "Ẩn phiên âm"}
            </button>
            <button
              type="button"
              className={`btn btn-xs ${checkingSpeech ? "btn-danger" : ""}`}
              onClick={handleTogglePronunciationCheck}
              title="Đọc thử để chấm % phát âm khớp kịch bản"
            >
              🎯 {checkingSpeech ? "Dừng chấm" : "Chấm phát âm"}
            </button>
            <button
              type="button"
              className="btn btn-xs btn-primary"
              onClick={handleAiSolveLanguage}
              disabled={solvingAi}
            >
              {solvingAi ? <Loader2 size={12} className="spin" /> : <Sparkles size={12} />}
              {aiScript ? "AI soạn lại" : "AI Giải bài"}
            </button>
          </div>
        </div>

        {teleprompterOn && (
          <div className="lang-tp-bar">
            <span>Tốc độ cuộn Teleprompter khi thu âm:</span>
            {([1, 2, 3] as const).map((spd) => (
              <button
                key={spd}
                type="button"
                className={`btn btn-xs ${teleprompterSpeed === spd ? "btn-primary" : ""}`}
                onClick={() => setTeleprompterSpeed(spd)}
              >
                {spd === 1 ? "Chậm" : spd === 2 ? "Vừa" : "Nhanh"}
              </button>
            ))}
          </div>
        )}

        <textarea
          ref={scriptRef}
          className={`lang-script-area ${teleprompterOn ? "is-teleprompter" : ""}`}
          rows={teleprompterOn ? 8 : 6}
          value={hideHints ? displayedScript : aiScript}
          readOnly={hideHints}
          onChange={(e) => {
            if (!hideHints) setAiScript(e.target.value);
          }}
          placeholder="Bấm 'AI Giải bài' để AI viết sẵn bài làm (có phiên âm Hiragana/Romaji hoặc IPA + dịch nghĩa) giúp bạn nhìn đọc thu âm ngay..."
        />

        {speechResult && (
          <div className="lang-speech-card">
            <div className="lang-speech-head">
              <div className="lang-speech-score-wrap">
                <span
                  className={`lang-speech-big-score ${
                    speechResult.scorePct >= 75
                      ? "is-good"
                      : speechResult.scorePct >= 40
                        ? "is-mid"
                        : ""
                  }`}
                >
                  {speechResult.scorePct}%
                </span>
                <div>
                  <div className="lang-speech-title">
                    {checkingSpeech ? "● Đang nghe & chấm phát âm..." : "Kết quả chấm phát âm"}
                  </div>
                  <div className="lang-speech-sub">
                    Đọc đúng <strong>{speechResult.matchedCount}/{speechResult.totalCount}</strong> từ/câu · Ngôn ngữ: <code>{speechLang}</code>
                  </div>
                </div>
              </div>
              <button
                type="button"
                className="btn btn-xs"
                onClick={() => {
                  const fresh = computeSpeechMatchScore(aiScript, "", speechLang);
                  setSpeechResult({
                    scorePct: 0,
                    matchedCount: 0,
                    totalCount: fresh.totalCount,
                    phrases: fresh.phrases,
                    transcript: "",
                  });
                }}
              >
                <RefreshCw size={10} /> Chấm lại
              </button>
            </div>

            <div className="lang-speech-bar-track">
              <div
                className="lang-speech-bar-fill"
                style={{ width: `${speechResult.scorePct}%` }}
              />
            </div>

            {speechResult.phrases.length > 0 && (
              <div className="lang-speech-chips">
                {speechResult.phrases.map((p, idx) => (
                  <span
                    key={`${p.phrase}-${idx}`}
                    className={`lang-speech-chip ${p.matched ? "is-hit" : ""}`}
                  >
                    {p.matched ? "✓ " : ""}
                    {p.phrase}
                  </span>
                ))}
              </div>
            )}

            <div className="lang-speech-heard">
              <span className="lang-speech-heard-label">Micro nghe được:</span>
              <span>{speechResult.transcript || "Hãy đọc to rõ từng từ/câu màu trắng ở trên..."}</span>
            </div>
          </div>
        )}

        <label className="lang-check-row">
          <input
            type="checkbox"
            checked={includeScriptFile}
            onChange={(e) => setIncludeScriptFile(e.target.checked)}
          />
          <span>Đính kèm thêm file kịch bản/bài viết (.txt) khi Upload lên Drive</span>
        </label>
      </div>

      {/* 2. Cách A (Mic + Waveform #2 + Pause/Resume #3 + Trim/WAV #4#5) & Cách C (Upload + Enhance/PDF #6#7#14 + QR #10) */}
      <div className="lang-card">
        <div className="lang-card-head">
          <div className="lang-card-title">
            <Mic size={14} />
            <span>2. Thu Âm Giọng Thật (A) &amp; Tải File / Ảnh Vở (C)</span>
          </div>
          <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
            <button
              type="button"
              className={`btn btn-xs ${qrSession ? "btn-primary" : ""}`}
              onClick={handleToggleQrPanel}
              disabled={creatingQr}
              title="Quét QR bằng điện thoại để chụp ảnh vở hoặc gửi file ghi âm sang máy tính"
            >
              {creatingQr ? <Loader2 size={11} className="spin" /> : <QrCode size={11} />}
              Chụp/Thu từ ĐT
            </button>
            {imageAttachments.length > 0 && (
              <button
                type="button"
                className="btn btn-xs btn-primary"
                onClick={handleMergeImagesToPdf}
                disabled={mergingPdf}
                title="Gộp tất cả ảnh chụp vở thành 1 file PDF A4 gọn nhẹ"
              >
                {mergingPdf ? <Loader2 size={11} className="spin" /> : <FileText size={11} />}
                Gộp {imageAttachments.length} ảnh → 1 PDF
              </button>
            )}
          </div>
        </div>

        {/* #10 QR Mobile Upload Panel */}
        {qrSession && (
          <div className="lang-qr-panel">
            <img
              src={`https://api.qrserver.com/v1/create-qr-code/?size=140x140&ecc=L&margin=4&data=${encodeURIComponent(qrSession.url)}`}
              alt="QR tải file từ điện thoại"
              className="lang-qr-img"
            />
            <div className="lang-qr-info">
              <div style={{ fontWeight: 700, fontSize: 12.5, color: "#f8fafc", display: "flex", alignItems: "center", gap: 6 }}>
                <Smartphone size={14} /> Quét QR bằng Điện Thoại (hiệu lực 10 phút)
              </div>
              <p style={{ margin: "4px 0 8px", fontSize: 11.5, color: "#94a3b8", lineHeight: 1.45 }}>
                Quét mã bên trái → chụp ảnh vở / chọn file ghi âm → file tự bay vào danh sách bên dưới (kiểm tra mỗi 1.2 giây).
              </p>
              <div
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 6,
                  fontSize: 12,
                  fontWeight: 700,
                  marginBottom: 6,
                  color: qrExpired ? "#f87171" : phoneReceivedCount > 0 ? "#6ee7b7" : "#a5b4fc",
                }}
              >
                {qrExpired ? (
                  <>⚠ Phiên QR đã hết hạn — bấm “Chụp/Thu từ ĐT” để tạo mã mới</>
                ) : phoneReceivedCount > 0 ? (
                  <>✓ Đã nhận {phoneReceivedCount} tệp từ điện thoại</>
                ) : (
                  <>
                    <Loader2 size={12} className="spin" /> Đang chờ file từ điện thoại...
                  </>
                )}
              </div>
              <br />
              <a href={qrSession.url} target="_blank" rel="noreferrer" className="lang-drive-link">
                Mở trang gửi file <ExternalLink size={11} />
              </a>
            </div>
          </div>
        )}

        <div className="lang-capture-grid">
          {/* Cách A: Direct Mic Recorder + Waveform + Pause/Resume */}
          <div className={`lang-mic-box ${isRecording ? "is-recording" : ""}`}>
            <div className="lang-mic-meta">
              <span className="lang-mic-label">
                {isRecording
                  ? isPaused
                    ? "⏸ Đã tạm dừng thu âm"
                    : "● Đang thu âm giọng thật..."
                  : "Thu âm trực tiếp bằng Micro"}
              </span>
              <span className="lang-mic-timer">{formatDuration(recordingSec)}</span>
            </div>

            {isRecording && (
              <div className="lang-wave-wrap">
                <div className="lang-wave-track">
                  <div
                    className="lang-wave-fill"
                    style={{ width: `${Math.max(4, micLevel)}%` }}
                  />
                </div>
                {micSilentWarn && (
                  <div className="lang-silent-warn">
                    <AlertTriangle size={11} /> Mic đang im lặng — hãy kiểm tra micro!
                  </div>
                )}
              </div>
            )}

            {!isRecording ? (
              <button
                type="button"
                className="btn btn-sm btn-primary"
                onClick={handleStartRecording}
                style={{ width: "100%" }}
              >
                <Mic size={14} /> Bắt đầu thu âm
              </button>
            ) : (
              <div style={{ display: "flex", gap: 6 }}>
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={handleTogglePauseRecording}
                  style={{ flex: 1 }}
                >
                  {isPaused ? <Play size={13} /> : <Pause size={13} />}
                  {isPaused ? "Tiếp tục" : "Tạm dừng"}
                </button>
                <button
                  type="button"
                  className="btn btn-sm btn-danger"
                  onClick={handleStopRecording}
                  style={{ flex: 1 }}
                >
                  <Square size={12} /> Dừng &amp; Lưu
                </button>
              </div>
            )}
          </div>

          {/* Cách C: Drag & Drop / Upload existing audio, handwritten photo, PDF */}
          <div
            className={`lang-dropzone ${isDragging ? "is-drag" : ""}`}
            onDragOver={(e) => {
              e.preventDefault();
              setIsDragging(true);
            }}
            onDragLeave={() => setIsDragging(false)}
            onDrop={(e) => {
              e.preventDefault();
              setIsDragging(false);
              if (e.dataTransfer.files?.length) void addFilesList(e.dataTransfer.files);
            }}
            onClick={() => fileInputRef.current?.click()}
            role="button"
            tabIndex={0}
            onKeyDown={(e) => {
              if (e.key === "Enter" || e.key === " ") fileInputRef.current?.click();
            }}
          >
            <input
              ref={fileInputRef}
              type="file"
              multiple
              accept="audio/*,image/*,.pdf,.doc,.docx,.txt"
              style={{ display: "none" }}
              onChange={(e) => {
                if (e.target.files?.length) void addFilesList(e.target.files);
                e.target.value = "";
              }}
            />
            <Upload size={16} />
            <div className="lang-drop-title">Kéo thả hoặc chọn file</div>
            <div className="lang-drop-sub">.mp3, .m4a, .wav · ảnh vở · PDF (tự nén nhẹ)</div>
          </div>
        </div>

        <label className="lang-check-row">
          <input
            type="checkbox"
            checked={enhanceHandwriting}
            onChange={(e) => setEnhanceHandwriting(e.target.checked)}
          />
          <span>Tự tăng độ nét &amp; nén gọn ảnh chụp vở viết tay (chữ rõ hơn, tải lên nhanh gấp 5×)</span>
        </label>

        {/* Staged files list with Audio Trim/WAV (#4#5) */}
        {attachments.length > 0 && (
          <div className="lang-file-list">
            {attachments.map((item) => (
              <div key={item.id} className="lang-file-item">
                <div className="lang-file-top">
                  <div className="lang-file-info">
                    {item.mimeType.startsWith("audio/") ? (
                      <FileAudio size={14} style={{ color: "#34d399", flexShrink: 0 }} />
                    ) : item.mimeType.startsWith("image/") ? (
                      <ImageIcon size={14} style={{ color: "#38bdf8", flexShrink: 0 }} />
                    ) : (
                      <FileText size={14} style={{ color: "#a5b4fc", flexShrink: 0 }} />
                    )}
                    <span className="lang-file-name">{item.name}</span>
                    <span className="lang-file-size">{formatBytes(item.size)}</span>
                  </div>
                  <div style={{ display: "flex", gap: 5, flexShrink: 0 }}>
                    {item.mimeType.startsWith("audio/") && item.mimeType !== "audio/wav" && (
                      <button
                        type="button"
                        className="btn btn-xs"
                        disabled={processingMediaId === item.id}
                        onClick={() => handleTrimAndConvertToWav(item)}
                        title="Cắt khoảng im lặng đầu/cuối và xuất file .WAV tương thích 100% Safari/iPhone/Drive"
                      >
                        {processingMediaId === item.id ? (
                          <Loader2 size={11} className="spin" />
                        ) : (
                          <Scissors size={11} />
                        )}
                        Cắt &amp; .WAV
                      </button>
                    )}
                    <button
                      type="button"
                      className="btn btn-xs"
                      onClick={() => handleRemoveAttachment(item.id)}
                      title="Xóa tệp này"
                    >
                      <Trash2 size={12} />
                    </button>
                  </div>
                </div>
                {item.previewUrl && item.mimeType.startsWith("audio/") && (
                  <audio controls src={item.previewUrl} className="lang-audio-player" />
                )}
              </div>
            ))}
          </div>
        )}
      </div>

      {/* 3. Google Drive Repo (Phương án A + #11 Silent Refresh + #12 Folder Manager + #13 Public Verify + #15 Naming Template) */}
      <div className="lang-card lang-drive-card">
        <div className="lang-card-head">
          <div className="lang-card-title">
            <CloudUpload size={14} />
            <span>3. Google Drive Repo &amp; Tự Động Nộp LMS</span>
            <span className={`lang-mini-pill ${isDriveConnected ? "ok" : ""}`}>
              {isDriveConnected ? "✓ Đã kết nối" : "Chưa kết nối"}
            </span>
            {publicVerified && <span className="lang-mini-pill ok">✓ Public Verified</span>}
          </div>
          <div style={{ display: "flex", gap: 5, flexWrap: "wrap" }}>
            <button
              type="button"
              className="btn btn-xs"
              onClick={handleLoadDriveFolderFiles}
              disabled={loadingDriveFiles}
              title="Xem & quản lý các file đã đẩy lên thư mục bài tập này trên Drive"
            >
              {loadingDriveFiles ? <Loader2 size={11} className="spin" /> : <FolderOpen size={11} />}
              File trên Drive
            </button>
            <button
              type="button"
              className="btn btn-xs"
              onClick={() => setShowClientIdInput((v) => !v)}
              title="Cấu hình Google OAuth Client ID & mẫu tên file"
            >
              <KeyRound size={11} /> Cấu hình
            </button>
            <button
              type="button"
              className="btn btn-xs btn-primary"
              onClick={() => void ensureDriveAccessToken(true)}
              disabled={connectingDrive}
            >
              {connectingDrive ? <Loader2 size={11} className="spin" /> : <CheckCircle2 size={11} />}
              {isDriveConnected ? "Đổi Gmail" : "Kết nối Drive"}
            </button>
          </div>
        </div>

        <div className="lang-repo-path" title="Cây thư mục tự động tạo trên Google Drive của bạn">
          <FolderOpen size={13} style={{ flexShrink: 0, color: "#fbbf24" }} />
          <span>
            TINH HOA RIKKEI - Ngoại Ngữ / {sanitizeDriveFolderName(courseName, "Ngoai_Ngu")} /{" "}
            {sessionFolderLabel} / {homeworkFolderLabel}
          </span>
        </div>

        {showClientIdInput && (
          <div className="lang-clientid-box">
            <label style={{ fontSize: 11, color: "#94a3b8", display: "block", marginBottom: 4 }}>
              Google OAuth Client ID (scope <code>drive.file</code> hoặc gắn <code>VITE_GOOGLE_CLIENT_ID</code> trên Vercel):
            </label>
            <input
              className="input"
              style={{ fontSize: 12, marginBottom: 8 }}
              value={driveCfg.clientId}
              onChange={(e) => {
                const next = { ...driveCfg, clientId: e.target.value };
                setDriveCfg(next);
                saveStoredGoogleDriveConfig(next);
              }}
              placeholder="xxxxxxxxxxxx-xxxxxxxxxxxxxxxx.apps.googleusercontent.com"
            />
            <label style={{ fontSize: 11, color: "#94a3b8", display: "block", marginBottom: 4 }}>
              Mẫu đặt tên file tự động (<code>{"{student}"}</code>, <code>{"{session}"}</code>, <code>{"{bai}"}</code>):
            </label>
            <input
              className="input"
              style={{ fontSize: 12 }}
              value={filenameTemplate}
              onChange={(e) => {
                setFilenameTemplate(e.target.value);
                try {
                  localStorage.setItem(NAME_TPL_STORAGE_KEY, e.target.value);
                } catch {
                  // ignore
                }
              }}
              placeholder="{student}_{session}_{bai}"
            />
          </div>
        )}

        {/* #12: Drive Folder File Manager */}
        {showDriveManager && (
          <div className="lang-drive-mgr">
            <div className="lang-drive-mgr-head">
              <span>Tệp hiện có trong thư mục Drive ({driveFiles.length})</span>
              <button
                type="button"
                className="btn btn-xs"
                onClick={handleLoadDriveFolderFiles}
                disabled={loadingDriveFiles}
              >
                <RefreshCw size={10} className={loadingDriveFiles ? "spin" : ""} /> Làm mới
              </button>
            </div>
            {driveFiles.length === 0 ? (
              <div style={{ fontSize: 11.5, color: "#94a3b8" }}>
                Thư mục bài tập này chưa có file nào trên Google Drive.
              </div>
            ) : (
              driveFiles.map((df) => (
                <div key={df.id} className="lang-drive-mgr-row">
                  <a href={df.webViewLink} target="_blank" rel="noreferrer" className="lang-drive-link">
                    {df.name} {df.size ? `(${formatBytes(df.size)})` : ""} <ExternalLink size={10} />
                  </a>
                  <button
                    type="button"
                    className="btn btn-xs"
                    onClick={() => void handleDeleteDriveFile(df.id, df.name)}
                    title="Xóa khỏi Drive"
                  >
                    <Trash2 size={11} />
                  </button>
                </div>
              ))
            )}
          </div>
        )}

        <div className="lang-action-row">
          <button
            type="button"
            className="btn btn-sm btn-primary"
            style={{ flex: 1 }}
            disabled={
              uploadingDrive ||
              submittingLms ||
              totalStagedCount === 0 ||
              sessionClosed ||
              outOfAttempts
            }
            onClick={() => handlePushDriveAndMaybeSubmit(true)}
          >
            {uploadingDrive || submittingLms ? (
              <Loader2 size={14} className="spin" />
            ) : (
              <CloudUpload size={14} />
            )}
            {uploadingDrive
              ? "Đang đẩy lên Drive & xác minh Public..."
              : submittingLms
                ? "Đang nộp link lên Rikkei LMS..."
                : `Upload Drive (${totalStagedCount} file) & Nộp LMS`}
          </button>
          <button
            type="button"
            className="btn btn-sm"
            disabled={uploadingDrive || totalStagedCount === 0}
            onClick={() => handlePushDriveAndMaybeSubmit(false)}
          >
            Chỉ Upload Drive
          </button>
        </div>

        {lastDriveFolderUrl && (
          <a
            href={lastDriveFolderUrl}
            target="_blank"
            rel="noreferrer"
            className="lang-drive-link"
          >
            <FolderOpen size={12} /> Mở thư mục bài làm trên Google Drive <ExternalLink size={11} />
          </a>
        )}

        <div className="lang-manual-submit">
          <input
            className="input"
            style={{ flex: 1, fontSize: 12 }}
            value={driveUrlInput}
            onChange={(e) => setDriveUrlInput(e.target.value)}
            placeholder="Hoặc dán sẵn link Google Drive công khai để nộp ngay lên LMS..."
          />
          <button
            type="button"
            className="btn btn-xs"
            disabled={submittingLms || !driveUrlInput.trim() || sessionClosed || outOfAttempts}
            onClick={handleManualSubmitDriveUrl}
          >
            <Send size={12} /> Nộp LMS
          </button>
        </div>
      </div>
    </div>
  );
}
