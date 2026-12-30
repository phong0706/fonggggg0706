import { useEffect, useMemo, useRef, useState } from "react";
import {
  BookOpen,
  Bookmark,
  Bot,
  Check,
  CheckCircle2,
  ClipboardPaste,
  Copy,
  ExternalLink,
  Eye,
  EyeOff,
  FolderSync,
  Github,
  KeyRound,
  Loader2,
  RefreshCw,
  Save,
  ShieldCheck,
  Smartphone,
  Sparkles,
  Trash2,
  Zap,
} from "lucide-react";
import {
  fetchAiModelsApi,
  listGithubReposApi,
  testAiConfigApi,
  testGithubCopilotTokenApi,
  verifyGithubTokenApi,
} from "../api";
import type {
  AiConfig,
  AiFallbackProvider,
  AiProvider,
  ApiEnvStatus,
  ConnectionConfig,
  GithubConfig,
  GithubRepoSummary,
  GithubUserInfo,
  StudentProfile,
} from "../types";

interface SettingsPanelProps {
  config: ConnectionConfig;
  onChangeConfig: (next: ConnectionConfig) => void;
  profile: StudentProfile | null;
  envStatus: ApiEnvStatus | null;
  verifying: boolean;
  refreshing: boolean;
  savingEnv: boolean;
  onVerify: () => void;
  onQuickApplyLmsTokens: (accessToken: string, refreshToken?: string) => void;
  onRefreshToken: () => void;
  onLoadEnv: () => void;
  onSaveEnv: () => void;
  onClearBrowserSession: () => void;
  aiConfig: AiConfig;
  onChangeAiConfig: (next: AiConfig) => void;
  isAiReady: boolean;
  githubConfig: GithubConfig;
  onChangeGithubConfig: (next: GithubConfig) => void;
  githubUser: GithubUserInfo | null;
  githubRepos: GithubRepoSummary[];
  onGithubVerified: (user: GithubUserInfo | null, repos: GithubRepoSummary[]) => void;
  onOpenGuide?: () => void;
}

type AiSlotId = "gemini" | "groq" | "openai" | "grok" | "ollama";

interface AiSlotData {
  apiKey: string;
  baseUrl: string;
  model: string;
}

interface AiSlotMeta {
  id: AiSlotId;
  provider: AiProvider;
  label: string;
  badge: string;
  badgeCls: string;
  placeholder: string;
  defaultBaseUrl: string;
  defaultModel: string;
  presets: string[];
  getKeyUrl?: string;
  getKeyLabel?: string;
  note: string;
}

const AI_SLOTS_META: AiSlotMeta[] = [
  {
    id: "gemini",
    provider: "gemini",
    label: "Google Gemini",
    badge: "Free / Pro / Ultra",
    badgeCls: "badge-success",
    placeholder: "AIzaSy... (nhiều key cách nhau dấu phẩy)",
    defaultBaseUrl: "https://generativelanguage.googleapis.com/v1beta",
    defaultModel: "auto-fastest",
    presets: [
      "auto-fastest",
      "gemini-3.5-flash-lite",
      "gemini-3.8-flash",
      "gemini-3.7-flash",
      "gemini-3.1-pro",
      "gemini-2.5-pro",
      "gemini-2.5-flash",
    ],
    getKeyUrl: "https://aistudio.google.com/app/apikey",
    getKeyLabel: "Lấy Gemini Key",
    note: "Auto: nhanh nhất dùng Flash-Lite/Flash · bài khó/phân tích sâu tự nâng Pro/mới nhất trên key của bạn.",
  },
  {
    id: "groq",
    provider: "openai",
    label: "Groq (Llama / Qwen / OSS)",
    badge: "Miễn phí · ~0.2s",
    badgeCls: "badge-warning",
    placeholder: "gsk_...",
    defaultBaseUrl: "https://api.groq.com/openai/v1",
    defaultModel: "auto-fastest",
    presets: [
      "auto-fastest",
      "llama-3.1-8b-instant",
      "openai/gpt-oss-20b",
      "llama-3.3-70b-versatile",
      "openai/gpt-oss-120b",
      "qwen/qwen3-32b",
    ],
    getKeyUrl: "https://console.groq.com/keys",
    getKeyLabel: "Lấy Groq Key",
    note: "Auto: Copilot dùng 8B (~0.2s) · bài khó tự nâng 70B / GPT-OSS-120B / Qwen3-32B.",
  },
  {
    id: "openai",
    provider: "openai",
    label: "ChatGPT / OpenAI",
    badge: "API · GPT-5 / Codex",
    badgeCls: "badge",
    placeholder: "sk-proj-... hoặc sk-...",
    defaultBaseUrl: "https://api.openai.com/v1",
    defaultModel: "auto-fastest",
    presets: [
      "auto-fastest",
      "gpt-5-mini",
      "gpt-5-nano",
      "gpt-5.2",
      "gpt-5.3-codex",
      "gpt-5",
      "gpt-4o-mini",
    ],
    getKeyUrl: "https://platform.openai.com/api-keys",
    getKeyLabel: "Lấy ChatGPT Key",
    note: "Auto: nhanh nhất dùng GPT-5-Mini/Nano · bài khó/phân tích sâu tự nâng GPT-5.2 / GPT-5.3-Codex (bấm 'Tải ds model' để hiện cả GPT-6 nếu TK có quyền).",
  },
  {
    id: "grok",
    provider: "openai",
    label: "xAI Grok",
    badge: "API · Grok 4.7",
    badgeCls: "badge-purple",
    placeholder: "xai-...",
    defaultBaseUrl: "https://api.x.ai/v1",
    defaultModel: "auto-fastest",
    presets: [
      "auto-fastest",
      "grok-4.3-non-reasoning",
      "grok-4.7",
      "grok-4.5",
      "grok-4.3",
      "grok-3-mini",
      "grok-3",
    ],
    getKeyUrl: "https://console.x.ai",
    getKeyLabel: "Lấy Grok Key",
    note: "Auto: nhanh nhất dùng Grok-4.3 Non-Reasoning / Grok-3-Mini · bài khó tự nâng Grok-4.7 / Grok-4.5.",
  },
  {
    id: "ollama",
    provider: "ollama",
    label: "Ollama Local",
    badge: "Offline · Free",
    badgeCls: "badge-accent",
    placeholder: "http://127.0.0.1:11434",
    defaultBaseUrl: "http://127.0.0.1:11434",
    defaultModel: "qwen2.5:7b",
    presets: ["qwen2.5:7b", "llama3.1:8b", "gemma3:12b"],
    note: "Chạy AI trực tiếp trên máy tính cá nhân, không cần API Key.",
  },
];

const AI_SLOTS_STORAGE_KEY = "rikkei_ai_slots_v1";

function detectSlotFromAiConfig(cfg: AiConfig): AiSlotId {
  if (cfg.provider === "ollama") return "ollama";
  if (cfg.provider === "gemini") return "gemini";
  const key = (cfg.apiKey || "").trim();
  const base = (cfg.baseUrl || "").toLowerCase();
  if (key.startsWith("gsk_") || base.includes("api.groq.com")) return "groq";
  if (key.startsWith("xai-") || base.includes("api.x.ai")) return "grok";
  return "openai";
}

function loadAiSlots(current: AiConfig): Record<AiSlotId, AiSlotData> {
  const defaults: Record<AiSlotId, AiSlotData> = {
    gemini: {
      apiKey: "",
      baseUrl: "https://generativelanguage.googleapis.com/v1beta",
      model: "auto-fastest",
    },
    groq: {
      apiKey: "",
      baseUrl: "https://api.groq.com/openai/v1",
      model: "auto-fastest",
    },
    openai: {
      apiKey: "",
      baseUrl: "https://api.openai.com/v1",
      model: "auto-fastest",
    },
    grok: {
      apiKey: "",
      baseUrl: "https://api.x.ai/v1",
      model: "auto-fastest",
    },
    ollama: {
      apiKey: "",
      baseUrl: "http://127.0.0.1:11434",
      model: "qwen2.5:7b",
    },
  };

  try {
    const raw = localStorage.getItem(AI_SLOTS_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<Record<AiSlotId, Partial<AiSlotData>>>;
      for (const meta of AI_SLOTS_META) {
        const s = parsed[meta.id];
        if (s) {
          defaults[meta.id] = {
            apiKey: typeof s.apiKey === "string" ? s.apiKey : defaults[meta.id].apiKey,
            baseUrl: typeof s.baseUrl === "string" && s.baseUrl ? s.baseUrl : defaults[meta.id].baseUrl,
            model: typeof s.model === "string" && s.model ? s.model : defaults[meta.id].model,
          };
        }
      }
    }
  } catch {
    // ignore
  }

  // Always seed the currently active slot from live aiConfig
  const activeSlot = detectSlotFromAiConfig(current);
  if (current.apiKey?.trim() || activeSlot === "ollama") {
    defaults[activeSlot] = {
      apiKey: current.apiKey || "",
      baseUrl: current.baseUrl || defaults[activeSlot].baseUrl,
      model: current.model || defaults[activeSlot].model,
    };
  }
  return defaults;
}

export function SettingsPanel({
  config,
  onChangeConfig,
  profile,
  envStatus,
  verifying,
  refreshing,
  savingEnv,
  onVerify,
  onQuickApplyLmsTokens,
  onRefreshToken,
  onLoadEnv,
  onSaveEnv,
  onClearBrowserSession,
  aiConfig,
  onChangeAiConfig,
  isAiReady,
  githubConfig,
  onChangeGithubConfig,
  githubUser,
  githubRepos,
  onGithubVerified,
  onOpenGuide,
}: SettingsPanelProps) {
  const [showLmsToken, setShowLmsToken] = useState(false);
  const [showSlotKeys, setShowSlotKeys] = useState<Record<string, boolean>>({});
  const [showGhToken, setShowGhToken] = useState(false);
  const [showCopilotToken, setShowCopilotToken] = useState(false);

  const [aiSlots, setAiSlots] = useState<Record<AiSlotId, AiSlotData>>(() =>
    loadAiSlots(aiConfig)
  );
  const activeSlotId = detectSlotFromAiConfig(aiConfig);
  const activeSlotMeta =
    AI_SLOTS_META.find((m) => m.id === activeSlotId) ?? AI_SLOTS_META[0];

  useEffect(() => {
    try {
      localStorage.setItem(AI_SLOTS_STORAGE_KEY, JSON.stringify(aiSlots));
    } catch {
      // ignore
    }
  }, [aiSlots]);

  const [testingAi, setTestingAi] = useState(false);
  const [loadingModels, setLoadingModels] = useState(false);
  const [liveModels, setLiveModels] = useState<string[]>([]);
  const [aiStatus, setAiStatus] = useState<{ ok: boolean; text: string } | null>(null);

  const [verifyingGh, setVerifyingGh] = useState(false);
  const [ghStatus, setGhStatus] = useState<{ ok: boolean; text: string } | null>(null);
  const [testingCopilot, setTestingCopilot] = useState(false);
  const [copilotStatus, setCopilotStatus] = useState<{ ok: boolean; text: string } | null>(null);

  const [copiedBookmarklet, setCopiedBookmarklet] = useState(false);
  const [copiedSyncCode, setCopiedSyncCode] = useState(false);
  const [showSyncImport, setShowSyncImport] = useState(false);
  const [syncImportInput, setSyncImportInput] = useState("");
  const [quickTokenMsg, setQuickTokenMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const bookmarkletRef = useRef<HTMLAnchorElement | null>(null);

  const appOrigin =
    typeof window !== "undefined" ? window.location.origin : "http://127.0.0.1:3456";

  // Safe, user-initiated bookmarklet scoped strictly to rikkei.edu.vn
  // Checks document.cookie (lms_access_token / lms_refresh_token), localStorage, and sessionStorage
  const bookmarkletCode = useMemo(() => {
    const target = `${appOrigin}/#import-lms=`;
    return (
      `javascript:(()=>{` +
      `if(!location.hostname.includes('rikkei.edu.vn')){alert('Hãy mở trang lms-student.rikkei.edu.vn đã đăng nhập trước!');return;}` +
      `let at='',rt='';` +
      `const isJwt=(s)=>typeof s==='string'&&/^eyJ[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+$/.test(s.trim());` +
      `const tryPick=(o)=>{if(!o||typeof o!=='object')return;` +
      `for(const [k,v] of Object.entries(o)){` +
      `if(typeof v==='string'){` +
      `const cl=v.replace(/^Bearer\\s+/i,'').replace(/^"|"$/g,'').trim();` +
      `if(!at&&(/access/i.test(k)||k==='token'||k==='jwt')&&isJwt(cl))at=cl;` +
      `if(!rt&&/refresh/i.test(k)&&cl.length>15)rt=cl;` +
      `}else if(v&&typeof v==='object'){tryPick(v);}}};` +
      `for(const part of (document.cookie||'').split(';')){` +
      `const eq=part.indexOf('=');if(eq<0)continue;` +
      `const k=part.slice(0,eq).trim(),v=decodeURIComponent(part.slice(eq+1).trim()).replace(/^"|"$/g,'');` +
      `if(!at&&(/lms_access_token|access.?token|^token$/i.test(k)||isJwt(v))&&isJwt(v))at=v;` +
      `if(!rt&&/lms_refresh_token|refresh.?token/i.test(k)&&v.length>15)rt=v;}` +
      `for(const st of [localStorage,sessionStorage]){` +
      `for(let i=0;i<st.length;i++){` +
      `const k=st.key(i)||'',v=(st.getItem(k)||'').trim();` +
      `const cl=v.replace(/^Bearer\\s+/i,'').replace(/^"|"$/g,'').trim();` +
      `if(!at&&isJwt(cl)&&(/access|token|auth|jwt/i.test(k)||!rt))at=cl;` +
      `if(!rt&&/refresh/i.test(k)&&cl.length>15)rt=cl;` +
      `if(v.startsWith('{')){try{tryPick(JSON.parse(v));}catch{}}}}` +
      `if(!at){alert('Không đọc được Token từ Cookie/Storage (có thể cookie lms_access_token là HttpOnly). Hãy mở F12 -> Application -> Cookies -> copy giá trị lms_access_token!');return;}` +
      `const b64=btoa(unescape(encodeURIComponent(JSON.stringify({accessToken:at,refreshToken:rt})))).replace(/\\+/g,'-').replace(/\\//g,'_').replace(/=+$/,'');` +
      `window.open('${target}'+b64,'_blank');` +
      `})();`
    );
  }, [appOrigin]);

  useEffect(() => {
    if (bookmarkletRef.current) {
      bookmarkletRef.current.setAttribute("href", bookmarkletCode);
    }
  }, [bookmarkletCode]);

  const consoleCopySnippet = useMemo(
    () =>
      `(()=>{let a='',r='';const isJwt=s=>typeof s==='string'&&/^eyJ[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+$/.test(s.trim());for(const p of (document.cookie||'').split(';')){const e=p.indexOf('=');if(e<0)continue;const k=p.slice(0,e).trim(),v=decodeURIComponent(p.slice(e+1).trim()).replace(/^"|"$/g,'');if(!a&&isJwt(v))a=v;if(!r&&/refresh/i.test(k)&&v.length>15)r=v;}for(const st of [localStorage,sessionStorage]){for(let i=0;i<st.length;i++){const k=st.key(i)||'',v=(st.getItem(k)||'').trim(),c=v.replace(/^"|"$/g,'');if(!a&&isJwt(c))a=c;if(!r&&/refresh/i.test(k)&&c.length>15)r=c;if(v.startsWith('{')){try{const j=JSON.parse(v),p=j.state||j.data||j;if(!a&&(p.accessToken||p.access_token))a=p.accessToken||p.access_token;if(!r&&(p.refreshToken||p.refresh_token))r=p.refreshToken||p.refresh_token;}catch{}}}}copy(JSON.stringify({accessToken:a,refreshToken:r}));console.log('Đã copy Token!',{hasAccess:!!a,hasRefresh:!!r});})()`,
    []
  );

  const handleSmartTokenInput = (rawText: string) => {
    const trimmed = rawText.trim();
    if (!trimmed) {
      onChangeConfig({ ...config, accessToken: "" });
      return;
    }
    if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
      try {
        const parsed = JSON.parse(trimmed) as {
          accessToken?: string;
          access_token?: string;
          refreshToken?: string;
          refresh_token?: string;
        };
        const at = (parsed.accessToken || parsed.access_token || "").replace(/^Bearer\s+/i, "").trim();
        const rt = (parsed.refreshToken || parsed.refresh_token || "").trim();
        if (at) {
          setQuickTokenMsg({
            ok: true,
            text: rt
              ? "Đã tự tách Access Token + Refresh Token và đang xác thực..."
              : "Đã tự tách Access Token và đang xác thực...",
          });
          onQuickApplyLmsTokens(at, rt);
          return;
        }
      } catch {
        // Fallback to plain token
      }
    }
    onChangeConfig({
      ...config,
      accessToken: trimmed.replace(/^Bearer\s+/i, "").trim(),
    });
  };

  const handleCopySyncCode = async () => {
    try {
      const payload = {
        v: 1,
        lms: {
          accessToken: config.accessToken.trim(),
          refreshToken: config.refreshToken.trim(),
        },
        gh: {
          token: githubConfig.token.trim(),
          copilotToken: (githubConfig.copilotToken || "").trim(),
          defaultRepo: githubConfig.defaultRepo.trim(),
          defaultBranch: githubConfig.defaultBranch.trim(),
          defaultFolder: githubConfig.defaultFolder.trim(),
        },
        ai: {
          provider: aiConfig.provider,
          apiKey: aiConfig.apiKey.trim(),
          baseUrl: aiConfig.baseUrl.trim(),
          model: aiConfig.model.trim(),
        },
      };
      const encoded =
        "RKSYNC:" + btoa(unescape(encodeURIComponent(JSON.stringify(payload))));
      await navigator.clipboard.writeText(encoded);
      setCopiedSyncCode(true);
      setQuickTokenMsg({
        ok: true,
        text: "Đã copy mã đồng bộ RKSYNC (LMS + GitHub + AI) — dán vào điện thoại để nạp 1 giây!",
      });
      setTimeout(() => setCopiedSyncCode(false), 2200);
    } catch {
      setQuickTokenMsg({ ok: false, text: "Trình duyệt chặn clipboard. Hãy thử lại." });
    }
  };

  const handleApplySyncCode = () => {
    const raw = syncImportInput.trim();
    if (!raw) return;
    try {
      const clean = raw.startsWith("RKSYNC:") ? raw.slice("RKSYNC:".length).trim() : raw;
      const decoded = JSON.parse(decodeURIComponent(escape(atob(clean)))) as {
        lms?: { accessToken?: string; refreshToken?: string };
        gh?: Partial<GithubConfig>;
        ai?: Partial<AiConfig>;
      };
      if (decoded.ai?.apiKey) {
        onChangeAiConfig({ ...aiConfig, ...decoded.ai });
      }
      if (decoded.gh?.token || decoded.gh?.copilotToken) {
        onChangeGithubConfig({ ...githubConfig, ...decoded.gh });
      }
      if (decoded.lms?.accessToken) {
        onQuickApplyLmsTokens(decoded.lms.accessToken, decoded.lms.refreshToken);
      }
      setSyncImportInput("");
      setShowSyncImport(false);
      setQuickTokenMsg({
        ok: true,
        text: "Đã đồng bộ xong toàn bộ cấu hình (LMS + GitHub + AI)!",
      });
    } catch {
      setQuickTokenMsg({ ok: false, text: "Mã đồng bộ RKSYNC không hợp lệ." });
    }
  };

  const buildFallbackList = (
    primarySlotId: AiSlotId,
    slotsSnapshot: Record<AiSlotId, AiSlotData>
  ): AiFallbackProvider[] => {
    const order: AiSlotId[] = ["groq", "gemini", "grok", "openai"];
    const out: AiFallbackProvider[] = [];
    for (const sid of order) {
      if (sid === primarySlotId) continue;
      const s = slotsSnapshot[sid];
      const meta = AI_SLOTS_META.find((m) => m.id === sid);
      if (!meta || !s?.apiKey?.trim()) continue;
      out.push({
        label: meta.label,
        provider: meta.provider,
        apiKey: s.apiKey.trim(),
        baseUrl: s.baseUrl.trim() || meta.defaultBaseUrl,
        model: s.model.trim() || meta.defaultModel,
      });
    }
    return out;
  };

  const buildConfigForSlot = (
    slotId: AiSlotId,
    override?: Partial<AiSlotData>,
    slotsOverride?: Record<AiSlotId, AiSlotData>
  ): AiConfig => {
    const meta = AI_SLOTS_META.find((m) => m.id === slotId) ?? AI_SLOTS_META[0];
    const baseSlots = slotsOverride ?? aiSlots;
    const data = { ...baseSlots[slotId], ...override };
    const mergedSlots: Record<AiSlotId, AiSlotData> = {
      ...baseSlots,
      [slotId]: data,
    };
    return {
      ...aiConfig,
      provider: meta.provider,
      apiKey: data.apiKey.trim(),
      baseUrl: data.baseUrl.trim() || meta.defaultBaseUrl,
      model: data.model.trim() || meta.defaultModel,
      fallbackProviders: buildFallbackList(slotId, mergedSlots),
    };
  };

  const activateSlot = (slotId: AiSlotId, override?: Partial<AiSlotData>) => {
    const nextSlots: Record<AiSlotId, AiSlotData> = override
      ? { ...aiSlots, [slotId]: { ...aiSlots[slotId], ...override } }
      : aiSlots;
    if (override) setAiSlots(nextSlots);
    const nextCfg = buildConfigForSlot(slotId, override, nextSlots);
    onChangeAiConfig(nextCfg);
    setLiveModels([]);
    setAiStatus(null);
    return nextCfg;
  };

  const updateSlotField = (slotId: AiSlotId, patch: Partial<AiSlotData>) => {
    const updated = { ...aiSlots[slotId], ...patch };
    const nextSlots: Record<AiSlotId, AiSlotData> = { ...aiSlots, [slotId]: updated };
    setAiSlots(nextSlots);
    // Always sync fallbackProviders into aiConfig so entering ANY secondary AI key arms failover immediately!
    onChangeAiConfig(buildConfigForSlot(activeSlotId, undefined, nextSlots));
  };

  const armedPoolNames = useMemo(() => {
    const names: string[] = [];
    if (activeSlotId === "ollama" ? aiSlots.ollama.baseUrl.trim() : aiSlots[activeSlotId].apiKey.trim()) {
      names.push(activeSlotMeta.label);
    }
    for (const fb of buildFallbackList(activeSlotId, aiSlots)) {
      names.push(fb.label);
    }
    return names;
  }, [activeSlotId, activeSlotMeta.label, aiSlots]);

  const handleLoadModels = async () => {
    setLoadingModels(true);
    setAiStatus(null);
    try {
      const res = await fetchAiModelsApi(aiConfig);
      if (res.ok && res.models) {
        setLiveModels(res.models);
        setAiStatus({ ok: true, text: `Đã tải ${res.models.length} model khả dụng.` });
      } else {
        setAiStatus({ ok: false, text: res.error || "Không tải được danh sách model." });
      }
    } catch (err) {
      setAiStatus({ ok: false, text: err instanceof Error ? err.message : String(err) });
    } finally {
      setLoadingModels(false);
    }
  };

  const handleTestAi = async (overrideConfig?: AiConfig) => {
    const target = overrideConfig ?? aiConfig;
    setTestingAi(true);
    setAiStatus(null);
    try {
      const res = await testAiConfigApi(target);
      if (res.ok) {
        setAiStatus({
          ok: true,
          text: `Kết nối OK · ${res.usedModel || res.model} (${res.durationMs}ms)`,
        });
      } else {
        setAiStatus({ ok: false, text: res.error || "Test AI thất bại." });
      }
    } catch (err) {
      setAiStatus({ ok: false, text: err instanceof Error ? err.message : String(err) });
    } finally {
      setTestingAi(false);
    }
  };

  const handleVerifyGithub = async (overrideToken?: string) => {
    const targetToken = (overrideToken ?? githubConfig.token).trim();
    if (!targetToken) {
      setGhStatus({ ok: false, text: "Hãy dán GitHub Personal Access Token trước." });
      return;
    }
    setVerifyingGh(true);
    setGhStatus(null);
    try {
      const [userRes, reposRes] = await Promise.all([
        verifyGithubTokenApi(targetToken),
        listGithubReposApi(targetToken),
      ]);
      if (userRes.ok && userRes.user) {
        const repos = reposRes.ok && reposRes.repos ? reposRes.repos : [];
        onGithubVerified(userRes.user, repos);
        setGhStatus({
          ok: true,
          text: `Đã kết nối @${userRes.user.login} (${repos.length} repo).`,
        });
      } else {
        onGithubVerified(null, []);
        setGhStatus({ ok: false, text: userRes.error || "GitHub Token không hợp lệ." });
      }
    } catch (err) {
      setGhStatus({ ok: false, text: err instanceof Error ? err.message : String(err) });
    } finally {
      setVerifyingGh(false);
    }
  };

  const handleTestCopilotToken = async (overrideToken?: string) => {
    const targetToken = (
      overrideToken ??
      (githubConfig.copilotToken?.trim() || githubConfig.token.trim())
    ).trim();
    if (!targetToken) {
      setCopilotStatus({
        ok: false,
        text: "Hãy dán GitHub Copilot / Models Token (github_pat_... có quyền Models: Read) trước.",
      });
      return;
    }
    setTestingCopilot(true);
    setCopilotStatus(null);
    try {
      const res = await testGithubCopilotTokenApi(targetToken);
      if (res.ok) {
        setCopilotStatus({
          ok: true,
          text: `Copilot OK · ${res.usedModel || "github/gpt-4o-mini"} (${res.durationMs ?? 0}ms) — Gợi ý code sẵn sàng!`,
        });
      } else {
        setCopilotStatus({
          ok: false,
          text: res.error || "Token không truy cập được GitHub Models.",
        });
      }
    } catch (err) {
      setCopilotStatus({ ok: false, text: err instanceof Error ? err.message : String(err) });
    } finally {
      setTestingCopilot(false);
    }
  };

  const quickModels =
    liveModels.length > 0
      ? activeSlotId !== "ollama"
        ? ["auto-fastest", ...liveModels.filter((m) => m !== "auto-fastest").slice(0, 8)]
        : liveModels.slice(0, 8)
      : activeSlotMeta.presets;

  return (
    <div className="settings-page">
      {/* Quick Device Sync Bar (PC <-> Mobile) */}
      <section
        className="clean-card"
        style={{
          marginBottom: 14,
          borderColor: "rgba(249, 115, 22, 0.32)",
          background:
            "linear-gradient(125deg, rgba(249, 115, 22, 0.08) 0%, rgba(15, 20, 30, 0.92) 55%)",
        }}
      >
        <div className="clean-card-head" style={{ flexWrap: "wrap", gap: 10 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <Smartphone size={16} style={{ color: "var(--accent)" }} />
            <span className="clean-card-title">Đồng bộ nhanh Máy tính ↔ Điện thoại</span>
          </div>
          <div className="btn-group">
            {onOpenGuide && (
              <button
                type="button"
                className="btn btn-xs"
                onClick={onOpenGuide}
                style={{
                  borderColor: "rgba(56, 189, 248, 0.45)",
                  background: "rgba(56, 189, 248, 0.12)",
                  color: "#7dd3fc",
                  fontWeight: 700,
                }}
              >
                <BookOpen size={12} />
                Hướng dẫn lấy Token (có ảnh)
              </button>
            )}
            <button type="button" className="btn btn-xs btn-primary" onClick={handleCopySyncCode}>
              {copiedSyncCode ? <Check size={12} /> : <Copy size={12} />}
              {copiedSyncCode ? "Đã copy mã RKSYNC" : "Copy Mã Đồng Bộ (LMS + Git + AI)"}
            </button>
            <button
              type="button"
              className="btn btn-xs"
              onClick={() => setShowSyncImport((v) => !v)}
            >
              <ClipboardPaste size={12} />
              Dán Mã Đồng Bộ
            </button>
          </div>
        </div>
        {showSyncImport && (
          <div className="clean-card-body" style={{ paddingTop: 10 }}>
            <div style={{ display: "flex", gap: 8 }}>
              <input
                type="password"
                className="input mono"
                placeholder="Dán chuỗi RKSYNC:... đã copy từ máy tính..."
                value={syncImportInput}
                onChange={(e) => setSyncImportInput(e.target.value)}
              />
              <button
                type="button"
                className="btn btn-sm btn-primary"
                onClick={handleApplySyncCode}
                disabled={!syncImportInput.trim()}
              >
                Nạp ngay
              </button>
            </div>
          </div>
        )}
      </section>

      <div className="settings-grid">
        {/* Card 1: Rikkei LMS Token */}
        <section className="clean-card">
          <div className="clean-card-head">
            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <KeyRound size={16} style={{ color: "var(--accent)" }} />
              <span className="clean-card-title">1. Rikkei LMS Token</span>
            </div>
            {profile ? (
              <span className="badge badge-success">
                <CheckCircle2 size={11} />
                {profile.fullName}
              </span>
            ) : (
              <span className="badge badge-warning">Chưa xác thực</span>
            )}
          </div>

          <form className="clean-card-body" onSubmit={(e) => e.preventDefault()} autoComplete="off">
            {/* 1-Click Fast Get Token Box */}
            <div
              style={{
                padding: "10px 12px",
                borderRadius: 10,
                background: "rgba(249, 115, 22, 0.08)",
                border: "1px dashed rgba(249, 115, 22, 0.42)",
                display: "flex",
                flexDirection: "column",
                gap: 8,
              }}
            >
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 8,
                  flexWrap: "wrap",
                }}
              >
                <span
                  style={{
                    fontSize: 12,
                    fontWeight: 700,
                    color: "#fb923c",
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 6,
                  }}
                >
                  <Zap size={13} /> Lấy Token LMS nhanh (1-Click)
                </span>
                <a
                  href="https://lms-student.rikkei.edu.vn"
                  target="_blank"
                  rel="noreferrer"
                  className="btn btn-xs"
                  style={{ textDecoration: "none" }}
                >
                  <ExternalLink size={11} /> Mở Rikkei LMS
                </a>
              </div>
              <div style={{ fontSize: 11.5, color: "var(--text-secondary)", lineHeight: 1.45 }}>
                Kéo nút cam bên dưới thả lên <b>Thanh dấu trang (Bookmarks Bar)</b> của Chrome. Mỗi
                lần đang mở trang Rikkei LMS đã đăng nhập, bấm 1 cái là tự động nạp cả{" "}
                <b>Access Token + Refresh Token</b> về đây.
              </div>
              <div className="btn-group">
                <a
                  ref={bookmarkletRef}
                  href="#bookmarklet"
                  onClick={(e) => {
                    e.preventDefault();
                    setQuickTokenMsg({
                      ok: true,
                      text: "Hãy KÉO THẢ nút '⚡ Lấy Token LMS' này lên Thanh dấu trang Chrome (Ctrl+Shift+B để hiện thanh dấu trang)!",
                    });
                  }}
                  draggable
                  className="btn btn-xs btn-primary"
                  style={{ cursor: "grab", textDecoration: "none" }}
                  title="Kéo thả nút này lên Thanh dấu trang (Bookmarks Bar) của Chrome"
                >
                  <Bookmark size={12} /> ⚡ Lấy Token LMS (Kéo lên Bookmarks)
                </a>
                <button
                  type="button"
                  className="btn btn-xs"
                  onClick={async () => {
                    try {
                      await navigator.clipboard.writeText(consoleCopySnippet);
                      setCopiedBookmarklet(true);
                      setQuickTokenMsg({
                        ok: true,
                        text: "Đã copy lệnh 1 dòng — dán vào Console (F12) ở tab Rikkei LMS rồi dán kết quả vào ô Access Token bên dưới!",
                      });
                      setTimeout(() => setCopiedBookmarklet(false), 2000);
                    } catch {
                      setQuickTokenMsg({ ok: false, text: "Không copy được vào clipboard." });
                    }
                  }}
                >
                  {copiedBookmarklet ? <Check size={12} /> : <Copy size={12} />}
                  {copiedBookmarklet ? "Đã copy lệnh" : "Copy lệnh nhanh"}
                </button>
              </div>
              {quickTokenMsg && (
                <div
                  className={`alert ${quickTokenMsg.ok ? "alert-success" : "alert-error"}`}
                  style={{ padding: "6px 10px", fontSize: 11.5 }}
                >
                  {quickTokenMsg.text}
                </div>
              )}
            </div>

            <div className="field">
              <label className="field-label" htmlFor="lms-access-token">
                <span>Access Token (JWT hoặc dán JSON token)</span>
                <span style={{ fontSize: 11, color: "var(--text-muted)" }}>
                  Hỗ trợ tự tách Access + Refresh
                </span>
              </label>
              <div className="input-wrap">
                <input
                  id="lms-access-token"
                  name="lmsAccessToken"
                  autoComplete="off"
                  type={showLmsToken ? "text" : "password"}
                  className="input mono has-suffix"
                  placeholder="Dán JWT Access Token hoặc JSON {accessToken, refreshToken}..."
                  value={config.accessToken}
                  onChange={(e) => handleSmartTokenInput(e.target.value)}
                />
                <button
                  type="button"
                  className="input-suffix-btn"
                  onClick={() => setShowLmsToken((v) => !v)}
                  aria-label="Hiện/ẩn LMS Token"
                >
                  {showLmsToken ? <EyeOff size={14} /> : <Eye size={14} />}
                </button>
              </div>
            </div>

            <div className="field">
              <label className="field-label" htmlFor="lms-refresh-token">
                <span>Refresh Token (tùy chọn)</span>
              </label>
              <input
                id="lms-refresh-token"
                type="password"
                className="input mono"
                placeholder="Tự làm mới token khi hết hạn 401..."
                value={config.refreshToken}
                onChange={(e) =>
                  onChangeConfig({ ...config, refreshToken: e.target.value.trim() })
                }
              />
            </div>

            <div className="field">
              <label className="field-label" htmlFor="lms-delay-ms">
                <span>Delay giữa các request (ms)</span>
              </label>
              <input
                id="lms-delay-ms"
                type="number"
                min={0}
                max={5000}
                step={10}
                className="input mono"
                value={config.delayMs}
                onChange={(e) =>
                  onChangeConfig({ ...config, delayMs: Math.max(0, Number(e.target.value) || 0) })
                }
              />
            </div>

            <div className="btn-group" style={{ marginTop: 4 }}>
              <button
                type="button"
                className="btn btn-primary btn-sm"
                onClick={onVerify}
                disabled={verifying || !config.accessToken.trim()}
              >
                {verifying ? <Loader2 size={13} className="spin" /> : <ShieldCheck size={13} />}
                Xác thực & Tải khóa học
              </button>
              <button
                type="button"
                className="btn btn-sm"
                onClick={onRefreshToken}
                disabled={refreshing || !config.refreshToken.trim()}
              >
                {refreshing ? <Loader2 size={13} className="spin" /> : <RefreshCw size={13} />}
                Refresh
              </button>
              <button type="button" className="btn btn-sm" onClick={onLoadEnv}>
                <FolderSync size={13} />
                Đọc .env
              </button>
              <button
                type="button"
                className="btn btn-sm"
                onClick={onSaveEnv}
                disabled={savingEnv || !config.accessToken.trim()}
              >
                {savingEnv ? <Loader2 size={13} className="spin" /> : <Save size={13} />}
                Lưu .env
              </button>
              <button
                type="button"
                className="btn btn-sm btn-ghost"
                onClick={onClearBrowserSession}
                title="Xóa token khỏi trình duyệt"
              >
                <Trash2 size={13} />
              </button>
            </div>

            {envStatus && (
              <div style={{ fontSize: 11, color: "var(--text-muted)" }}>
                api/.env: {envStatus.hasAccessToken ? "Đã có token" : "Chưa có token"}
              </div>
            )}
          </form>
        </section>

        {/* Card 2: GitHub PAT Token */}
        <section className="clean-card">
          <div className="clean-card-head">
            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <Github size={16} style={{ color: "var(--purple)" }} />
              <span className="clean-card-title">2. GitHub Token (Nộp Bài Tập)</span>
            </div>
            {githubUser ? (
              <span className="badge badge-success">
                <CheckCircle2 size={11} />@{githubUser.login}
              </span>
            ) : (
              <span className="badge">Chưa kết nối</span>
            )}
          </div>

          <form className="clean-card-body" onSubmit={(e) => e.preventDefault()} autoComplete="off">
            <div className="btn-group">
              <a
                href="https://github.com/settings/tokens/new?scopes=repo&description=Rikkei-LMS-Studio"
                target="_blank"
                rel="noreferrer"
                className="btn btn-xs btn-primary"
                style={{ textDecoration: "none" }}
                title="Mở trang tạo GitHub Token đã tick sẵn quyền repo"
              >
                <ExternalLink size={12} /> ⚡ Tạo GitHub Token nhanh (1-Click)
              </a>
              <button
                type="button"
                className="btn btn-xs"
                disabled={verifyingGh}
                onClick={async () => {
                  try {
                    const clip = (await navigator.clipboard.readText()).trim();
                    if (!clip) {
                      setGhStatus({ ok: false, text: "Clipboard đang trống." });
                      return;
                    }
                    onChangeGithubConfig({ ...githubConfig, token: clip });
                    await handleVerifyGithub(clip);
                  } catch {
                    setGhStatus({ ok: false, text: "Trình duyệt chưa cấp quyền đọc clipboard — hãy dán trực tiếp vào ô bên dưới." });
                  }
                }}
              >
                <ClipboardPaste size={12} /> Dán & Kết nối ngay
              </button>
            </div>

            <div className="field">
              <label className="field-label" htmlFor="gh-pat-token">
                <span>GitHub Personal Access Token</span>
                <span style={{ fontSize: 11, color: "var(--text-muted)" }}>
                  Cần quyền <code>repo</code>
                </span>
              </label>
              <div className="input-wrap">
                <input
                  id="gh-pat-token"
                  type={showGhToken ? "text" : "password"}
                  className="input mono has-suffix"
                  placeholder="ghp_... hoặc github_pat_..."
                  value={githubConfig.token}
                  onChange={(e) =>
                    onChangeGithubConfig({ ...githubConfig, token: e.target.value.trim() })
                  }
                />
                <button
                  type="button"
                  className="input-suffix-btn"
                  onClick={() => setShowGhToken((v) => !v)}
                  aria-label="Hiện/ẩn GitHub Token"
                >
                  {showGhToken ? <EyeOff size={14} /> : <Eye size={14} />}
                </button>
              </div>
            </div>

            <div style={{ display: "grid", gridTemplateColumns: "1fr 110px", gap: 8 }}>
              <div className="field">
                <label className="field-label" htmlFor="gh-default-repo">
                  Repo mặc định (tùy chọn)
                </label>
                <input
                  id="gh-default-repo"
                  type="text"
                  className="input mono"
                  placeholder="Để trống để tự tạo repo theo tên bài"
                  value={githubConfig.defaultRepo}
                  onChange={(e) =>
                    onChangeGithubConfig({ ...githubConfig, defaultRepo: e.target.value })
                  }
                />
              </div>
              <div className="field">
                <label className="field-label" htmlFor="gh-default-branch">
                  Branch
                </label>
                <input
                  id="gh-default-branch"
                  type="text"
                  className="input mono"
                  value={githubConfig.defaultBranch}
                  onChange={(e) =>
                    onChangeGithubConfig({
                      ...githubConfig,
                      defaultBranch: e.target.value.trim() || "main",
                    })
                  }
                />
              </div>
            </div>

            <div className="btn-group">
              <button
                type="button"
                className="btn btn-primary btn-sm"
                onClick={() => handleVerifyGithub()}
                disabled={verifyingGh || !githubConfig.token.trim()}
              >
                {verifyingGh ? <Loader2 size={13} className="spin" /> : <Github size={13} />}
                Kiểm tra & Tải danh sách Repo
              </button>
              {githubRepos.length > 0 && (
                <span className="badge badge-purple">{githubRepos.length} repo đã sẵn sàng</span>
              )}
            </div>

            {ghStatus && (
              <div className={`alert ${ghStatus.ok ? "alert-success" : "alert-error"}`}>
                {ghStatus.text}
              </div>
            )}

            <div style={{ fontSize: 11.5, color: "var(--text-muted)", lineHeight: 1.5 }}>
              Tạo token tại{" "}
              <a
                href="https://github.com/settings/tokens/new?scopes=repo&description=Rikkei-LMS-Homework"
                target="_blank"
                rel="noreferrer"
                style={{ color: "var(--accent)" }}
              >
                github.com/settings/tokens
              </a>{" "}
              (tick quyền <code>repo</code>). Hệ thống sẽ tự đẩy code lên repo <b>public</b> và nộp link thẳng lên Rikkei LMS.
            </div>

            {/* Dedicated 1-Click GitHub Copilot / Models Token Block */}
            <div
              style={{
                marginTop: 6,
                padding: "10px 12px",
                borderRadius: 10,
                background: "rgba(139, 92, 246, 0.08)",
                border: "1px dashed rgba(167, 139, 250, 0.42)",
                display: "flex",
                flexDirection: "column",
                gap: 8,
              }}
            >
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 8,
                  flexWrap: "wrap",
                }}
              >
                <span
                  style={{
                    fontSize: 12,
                    fontWeight: 700,
                    color: "#c4b5fd",
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 6,
                  }}
                >
                  <Sparkles size={13} /> GitHub Copilot Token (Models GPT-4o-mini · 1-Click)
                </span>
                <span className="badge badge-purple" style={{ fontSize: 10 }}>
                  models:read
                </span>
              </div>

              <div className="btn-group">
                <a
                  href="https://github.com/settings/personal-access-tokens/new"
                  target="_blank"
                  rel="noreferrer"
                  className="btn btn-xs btn-primary"
                  style={{ textDecoration: "none" }}
                  title="Mở trang tạo Fine-grained PAT (lưu ý: GitHub đã ngừng models.github.ai từ 30/07/2026)"
                >
                  <ExternalLink size={12} /> ⚡ Mở GitHub PAT (1-Click)
                </a>
                <button
                  type="button"
                  className="btn btn-xs"
                  disabled={testingCopilot}
                  onClick={async () => {
                    try {
                      const clip = (await navigator.clipboard.readText()).trim();
                      if (!clip) {
                        setCopilotStatus({ ok: false, text: "Clipboard đang trống." });
                        return;
                      }
                      onChangeGithubConfig({ ...githubConfig, copilotToken: clip });
                      await handleTestCopilotToken(clip);
                    } catch {
                      setCopilotStatus({
                        ok: false,
                        text: "Trình duyệt chưa cấp quyền clipboard — hãy dán trực tiếp vào ô bên dưới.",
                      });
                    }
                  }}
                >
                  <ClipboardPaste size={12} /> Dán & Test Copilot
                </button>
              </div>
              <div style={{ fontSize: 11, color: "#fbbf24", lineHeight: 1.45 }}>
                ⚠ <b>Lưu ý mới (2026):</b> GitHub đã ngừng dịch vụ miễn phí{" "}
                <code>models.github.ai</code> từ <b>30/07/2026</b>. Để gợi ý code chuẩn &amp; siêu nhanh,
                hãy dùng <b>Gemini Key</b>, <b>ChatGPT Key</b> hoặc <b>Groq Key (miễn phí, ~0.3s)</b> ở mục 3 bên phải.
              </div>

              <div className="input-wrap">
                <input
                  id="gh-copilot-token"
                  type={showCopilotToken ? "text" : "password"}
                  className="input mono has-suffix"
                  placeholder="github_pat_... (bỏ trống nếu GitHub Token trên đã có models:read)"
                  value={githubConfig.copilotToken ?? ""}
                  onChange={(e) =>
                    onChangeGithubConfig({
                      ...githubConfig,
                      copilotToken: e.target.value.trim(),
                    })
                  }
                />
                <button
                  type="button"
                  className="input-suffix-btn"
                  onClick={() => setShowCopilotToken((v) => !v)}
                  aria-label="Hiện/ẩn GitHub Copilot Token"
                >
                  {showCopilotToken ? <EyeOff size={14} /> : <Eye size={14} />}
                </button>
              </div>

              <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                <button
                  type="button"
                  className="btn btn-xs btn-success"
                  onClick={() => handleTestCopilotToken()}
                  disabled={
                    testingCopilot ||
                    !(githubConfig.copilotToken?.trim() || githubConfig.token.trim())
                  }
                >
                  {testingCopilot ? <Loader2 size={11} className="spin" /> : <Sparkles size={11} />}
                  Test Copilot Token
                </button>
                <span style={{ fontSize: 11, color: "var(--text-muted)" }}>
                  Trong trang GitHub: chọn <b>Account / Repository permissions → Models → Read-only</b> → Generate.
                </span>
              </div>

              {copilotStatus && (
                <div
                  className={`alert ${copilotStatus.ok ? "alert-success" : "alert-error"}`}
                  style={{ padding: "6px 10px", fontSize: 11.5 }}
                >
                  {copilotStatus.text}
                </div>
              )}
            </div>
          </form>
        </section>

        {/* Card 3: AI Solver */}
        <section className="clean-card">
          <div className="clean-card-head">
            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <Bot size={16} style={{ color: "var(--success)" }} />
              <span className="clean-card-title">3. AI Giải Quiz · Bài Đọc · Bài Tập</span>
            </div>
            {isAiReady ? (
              <span className="badge badge-success">
                <Sparkles size={11} />
                Sẵn sàng
              </span>
            ) : (
              <span className="badge badge-warning">Chưa có key</span>
            )}
          </div>

          <form className="clean-card-body" onSubmit={(e) => e.preventDefault()} autoComplete="off">
            <div style={{ fontSize: 11.5, color: "var(--text-secondary)", lineHeight: 1.45 }}>
              Mỗi AI có <b>ô nhập &amp; lưu key riêng biệt</b> — nhập nhiều AI cùng lúc sẽ tự bật <b>Failover Pool</b>: con đang dùng lỗi (hết credit / 429 / chậm) sẽ <b>tự nhảy sang con kế tiếp ngay lập tức</b>!
            </div>

            {armedPoolNames.length >= 2 && (
              <div
                style={{
                  padding: "7px 10px",
                  borderRadius: 8,
                  background: "rgba(16, 185, 129, 0.1)",
                  border: "1px solid rgba(52, 211, 153, 0.4)",
                  fontSize: 11.5,
                  color: "#a7f3d0",
                  display: "flex",
                  alignItems: "center",
                  gap: 6,
                  flexWrap: "wrap",
                }}
              >
                <Zap size={13} style={{ color: "#34d399", flexShrink: 0 }} />
                <span>
                  <b>Đang kích hoạt cùng lúc {armedPoolNames.length} AI:</b>{" "}
                  {armedPoolNames.join(" → ")}
                </span>
              </div>
            )}

            {/* 5 Independent AI Provider Boxes */}
            <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              {AI_SLOTS_META.map((slot) => {
                const isActive = activeSlotId === slot.id;
                const data = aiSlots[slot.id];
                const hasKey = slot.id === "ollama" ? Boolean(data.baseUrl.trim()) : Boolean(data.apiKey.trim());
                const showing = Boolean(showSlotKeys[slot.id]);
                return (
                  <div
                    key={slot.id}
                    style={{
                      padding: "9px 11px",
                      borderRadius: 10,
                      border: isActive
                        ? "1px solid rgba(52, 211, 153, 0.55)"
                        : "1px solid rgba(148, 163, 184, 0.18)",
                      background: isActive
                        ? "rgba(16, 185, 129, 0.08)"
                        : "rgba(15, 23, 42, 0.55)",
                      display: "flex",
                      flexDirection: "column",
                      gap: 7,
                    }}
                  >
                    <div
                      style={{
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: 6,
                        flexWrap: "wrap",
                      }}
                    >
                      <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                        <span style={{ fontWeight: 700, fontSize: 12.5, color: "#f8fafc" }}>
                          {slot.label}
                        </span>
                        <span className={`badge ${slot.badgeCls}`} style={{ fontSize: 10 }}>
                          {slot.badge}
                        </span>
                        {isActive && (
                          <span className="badge badge-success" style={{ fontSize: 10 }}>
                            ✓ Đang dùng
                          </span>
                        )}
                      </div>

                      <div style={{ display: "flex", alignItems: "center", gap: 5 }}>
                        {slot.getKeyUrl && (
                          <a
                            href={slot.getKeyUrl}
                            target="_blank"
                            rel="noreferrer"
                            className="btn btn-xs"
                            style={{ textDecoration: "none" }}
                            title={`Mở trang tạo API Key cho ${slot.label}`}
                          >
                            <ExternalLink size={11} /> {slot.getKeyLabel}
                          </a>
                        )}
                        {!isActive && (
                          <button
                            type="button"
                            className="btn btn-xs btn-primary"
                            onClick={() => activateSlot(slot.id)}
                          >
                            Chọn dùng
                          </button>
                        )}
                      </div>
                    </div>

                    <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
                      {slot.id === "ollama" ? (
                        <input
                          id="ai-slot-ollama-url"
                          type="text"
                          className="input mono"
                          style={{ flex: 1 }}
                          placeholder={slot.placeholder}
                          value={data.baseUrl}
                          onChange={(e) => updateSlotField("ollama", { baseUrl: e.target.value })}
                        />
                      ) : (
                        <div className="input-wrap" style={{ flex: 1 }}>
                          <input
                            id={`ai-slot-${slot.id}`}
                            type={showing ? "text" : "password"}
                            className="input mono has-suffix"
                            placeholder={slot.placeholder}
                            value={data.apiKey}
                            onChange={(e) =>
                              updateSlotField(slot.id, { apiKey: e.target.value.trim() })
                            }
                          />
                          <button
                            type="button"
                            className="input-suffix-btn"
                            onClick={() =>
                              setShowSlotKeys((p) => ({ ...p, [slot.id]: !p[slot.id] }))
                            }
                            aria-label={`Hiện/ẩn key ${slot.label}`}
                          >
                            {showing ? <EyeOff size={13} /> : <Eye size={13} />}
                          </button>
                        </div>
                      )}

                      {slot.id !== "ollama" && (
                        <button
                          type="button"
                          className="btn btn-xs"
                          disabled={testingAi}
                          title={`Dán key từ clipboard vào ${slot.label}, chọn làm AI chính và test ngay`}
                          onClick={async () => {
                            try {
                              const clip = (await navigator.clipboard.readText()).trim();
                              if (!clip) {
                                setAiStatus({ ok: false, text: "Clipboard đang trống." });
                                return;
                              }
                              const nextCfg = activateSlot(slot.id, { apiKey: clip });
                              await handleTestAi(nextCfg);
                            } catch {
                              setAiStatus({
                                ok: false,
                                text: "Trình duyệt chưa cấp quyền clipboard — hãy dán trực tiếp vào ô.",
                              });
                            }
                          }}
                        >
                          <ClipboardPaste size={11} /> Dán
                        </button>
                      )}

                      <button
                        type="button"
                        className="btn btn-xs btn-success"
                        disabled={testingAi || !hasKey}
                        title={`Chuyển sang ${slot.label} và test kết nối`}
                        onClick={() => {
                          const nextCfg = activateSlot(slot.id);
                          void handleTestAi(nextCfg);
                        }}
                      >
                        {testingAi && isActive ? (
                          <Loader2 size={11} className="spin" />
                        ) : (
                          <Bot size={11} />
                        )}
                        Test
                      </button>
                    </div>

                    <div style={{ fontSize: 11, color: "var(--text-muted)" }}>{slot.note}</div>
                  </div>
                );
              })}
            </div>

            {/* Active AI Model Selector */}
            <div className="field" style={{ marginTop: 4 }}>
              <div className="field-label">
                <label htmlFor="ai-model-input">
                  Model đang dùng ({activeSlotMeta.label})
                </label>
                <button
                  type="button"
                  className="btn btn-xs"
                  onClick={handleLoadModels}
                  disabled={loadingModels}
                >
                  {loadingModels ? <Loader2 size={11} className="spin" /> : <RefreshCw size={11} />}
                  Tải ds model
                </button>
              </div>
              <input
                id="ai-model-input"
                type="text"
                className="input mono"
                value={aiConfig.model}
                onChange={(e) => {
                  const val = e.target.value;
                  updateSlotField(activeSlotId, { model: val });
                }}
              />
              <div className="btn-group" style={{ marginTop: 4 }}>
                {quickModels.map((m) => (
                  <button
                    key={m}
                    type="button"
                    className={`btn btn-xs ${aiConfig.model === m ? "btn-primary" : ""}`}
                    onClick={() => updateSlotField(activeSlotId, { model: m })}
                  >
                    {m}
                  </button>
                ))}
              </div>
            </div>

            <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
              <label className="check-pill">
                <input
                  type="checkbox"
                  checked={aiConfig.fastMode}
                  onChange={() => onChangeAiConfig({ ...aiConfig, fastMode: !aiConfig.fastMode })}
                />
                ⚡ Chế độ nhanh nhất (timeout nhảy model 10–14s, ưu tiên model không treo)
              </label>
              <label className="check-pill">
                <input
                  type="checkbox"
                  checked={aiConfig.autoFallback}
                  onChange={() =>
                    onChangeAiConfig({ ...aiConfig, autoFallback: !aiConfig.autoFallback })
                  }
                />
                Tự chuyển model khi 503 High Demand / 429 / Timeout
              </label>
            </div>

            {aiStatus && (
              <div className={`alert ${aiStatus.ok ? "alert-success" : "alert-error"}`}>
                {aiStatus.text}
              </div>
            )}
          </form>
        </section>
      </div>
    </div>
  );
}
