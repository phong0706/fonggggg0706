import {
  globalAiCircuitBreaker,
  globalSyncMetrics,
  parseAndRepairAiJson,
} from "./syncResilience.ts";
import { globalKeyRotator, sanitizePromptForAi } from "./securityHardening.ts";

export type AiProvider = "gemini" | "openai" | "ollama";

// Backend-only default AI provider: Cloudflare Workers AI via AI Gateway
// API token MUST ONLY come from process.env.CF_API_TOKEN — NEVER sent to browser!
const CF_DEFAULT_GATEWAY_URL = (
  process.env.CF_AI_GATEWAY_URL ||
  "https://gateway.ai.cloudflare.com/v1/10f96495917fac5da3c11eedbfb26fab/my-ai/workers-ai/v1/chat/completions"
).trim();
const CF_DEFAULT_MODEL = (
  process.env.CF_AI_MODEL || "@cf/qwen/qwen3-30b-a3b-fp8"
).trim();
const CF_DEFAULT_TIMEOUT_MS = 30_000;
const CF_CODEGEN_TIMEOUT_MS = 48_000;
const CF_FIRST_TOKEN_TIMEOUT_MS = 14_000;

export const DEFAULT_AI_LIMIT_MSG =
  "Hệ thống AI mặc định đang quá tải hoặc đã hết lượt miễn phí trong ngày. Vui lòng vào mục Cài đặt AI để tự nhập API Key khác (Gemini, Groq, Cerebras...) và tiếp tục sử dụng.";
"AI mặc định và các cấu hình dự phòng hiện tại đều đang quá tải, hết hạn mức hoặc quá thời gian (30s). Vui lòng vào Cài đặt AI để bổ sung API Key khác.";

export class DefaultAiLimitError extends Error {
  public readonly defaultAiUnavailable = true;
  public readonly status: number;
  constructor(message = DEFAULT_AI_LIMIT_MSG, status = 503) {
    super(message);
    this.name = "DefaultAiLimitError";
    this.status = status;
  }
}

export function hasServerDefaultAi(): boolean {
  return Boolean((process.env.CF_API_TOKEN || "").trim());
}

export function getServerDefaultAiStatus(): {
  ok: true;
  available: boolean;
  provider: string;
  model: string;
} {
  return {
    ok: true,
    available: hasServerDefaultAi(),
    provider: "Cloudflare Workers AI",
    model: CF_DEFAULT_MODEL,
  };
}

async function callCloudflareDefaultAi(
  systemPrompt: string,
  userPrompt: string,
  options?: { plainTextMode?: boolean; maxOutputTokens?: number; signal?: AbortSignal }
): Promise<{ text: string; usedModel: string; attemptedModels: ModelAttemptLog[] }> {
  const token = (process.env.CF_API_TOKEN || "").trim();
  if (!token) {
    throw new DefaultAiLimitError(DEFAULT_AI_LIMIT_MSG, 503);
  }
  // Circuit Breaker: skip Cloudflare immediately for 60s after 3 consecutive 429/timeout/5xx failures
  if (globalAiCircuitBreaker.isOpen("cloudflare")) {
    const remSec = globalAiCircuitBreaker.remainingCooldownSec("cloudflare");
    throw new DefaultAiLimitError(
      `Cloudflare AI tạm cách ly (${remSec}s) do quá tải/429 liên tiếp — chuyển sang AI dự phòng.`,
      503
    );
  }
  const startedAt = Date.now();
  const controller = new AbortController();
  const effectiveTotalTimeoutMs =
    (options?.maxOutputTokens ?? 0) >= 4096 || options?.plainTextMode
      ? CF_CODEGEN_TIMEOUT_MS
      : CF_DEFAULT_TIMEOUT_MS;
  const totalTimer = setTimeout(
    () => controller.abort(new Error(`timeout_${Math.round(effectiveTotalTimeoutMs / 1000)}s`)),
    effectiveTotalTimeoutMs
  );
  const firstTokenTimer = setTimeout(
    () => controller.abort(new Error(`first_token_timeout_${Math.round(CF_FIRST_TOKEN_TIMEOUT_MS / 1000)}s`)),
    CF_FIRST_TOKEN_TIMEOUT_MS
  );
  const onParentAbort = () => controller.abort();
  options?.signal?.addEventListener("abort", onParentAbort, { once: true });

  try {
    const safeSystemPrompt = systemPrompt ? sanitizePromptForAi(systemPrompt) : "";
    const safeUserPrompt = sanitizePromptForAi(userPrompt);
    const res = await fetch(CF_DEFAULT_GATEWAY_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
        Connection: "keep-alive",
      },
      body: JSON.stringify({
        model: CF_DEFAULT_MODEL,
        temperature: 0,
        max_tokens: options?.maxOutputTokens ?? 2800,
        stream: true,
        ...(options?.plainTextMode ? {} : { response_format: { type: "json_object" } }),
        messages: [
          ...(safeSystemPrompt ? [{ role: "system", content: safeSystemPrompt }] : []),
          { role: "user", content: safeUserPrompt },
        ],
      }),
      signal: controller.signal,
    });
    if (!res.ok) {
      clearTimeout(firstTokenTimer);
      clearTimeout(totalTimer);
      const data = (await res.json().catch(() => null)) as Record<string, unknown> | null;
      const errObj = data?.error as Record<string, unknown> | undefined;
      const errorsArr = Array.isArray(data?.errors) ? data?.errors : [];
      const firstErr = errorsArr[0] as Record<string, unknown> | undefined;
      const rawMsg = String(errObj?.message || firstErr?.message || data?.message || `HTTP ${res.status}`);
      const isLimitOrServer =
        res.status === 429 ||
        res.status >= 500 ||
        /rate|limit|quota|neuron|exceeded|too many|capacity|overload|timeout/i.test(rawMsg);
      if (isLimitOrServer) {
        globalAiCircuitBreaker.recordFailure("cloudflare", rawMsg);
      }
      throw new DefaultAiLimitError(
        isLimitOrServer ? DEFAULT_AI_LIMIT_MSG : rawMsg,
        res.status === 429 ? 429 : 503
      );
    }

    let ttftMs = 0;
    const cacheHit =
      String(res.headers.get("cf-aig-cache-status") || res.headers.get("cf-cache-status") || "")
        .toUpperCase() === "HIT";
    let text = "";
    const ct = (res.headers.get("content-type") || "").toLowerCase();
    if (ct.includes("text/event-stream") && res.body) {
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = "";
      let gotFirst = false;
      let earlyDone = false;
      while (!earlyDone) {
        const { value, done } = await reader.read();
        if (done) break;
        if (!gotFirst && value && value.length > 0) {
          gotFirst = true;
          ttftMs = Date.now() - startedAt;
          clearTimeout(firstTokenTimer);
        }
        buf += dec.decode(value, { stream: true });
        const lines = buf.split("\n");
        buf = lines.pop() || "";
        for (const ln of lines) {
          const trimmed = ln.trim();
          if (!trimmed.startsWith("data:")) continue;
          const payload = trimmed.slice(5).trim();
          if (!payload) continue;
          if (payload === "[DONE]") {
            earlyDone = true;
            break;
          }
          try {
            const j = JSON.parse(payload) as Record<string, unknown>;
            const choices = Array.isArray(j.choices) ? j.choices : [];
            const c0 = choices[0] as Record<string, unknown> | undefined;
            const delta = c0?.delta as Record<string, unknown> | undefined;
            const chunk = delta?.content ?? j.response;
            if (typeof chunk === "string") text += chunk;
            if (c0?.finish_reason === "stop") {
              // #12 Early-stop immediately once finish_reason=stop without waiting for idle keepalive EOF
              earlyDone = true;
              break;
            }
          } catch {
            // ignore partial chunk
          }
        }
      }
      if (earlyDone) {
        reader.cancel().catch(() => { });
      }
    } else {
      ttftMs = Date.now() - startedAt;
      clearTimeout(firstTokenTimer);
      const data = (await res.json().catch(() => null)) as Record<string, unknown> | null;
      const choices = Array.isArray(data?.choices) ? data?.choices : [];
      const c0 = choices[0] as Record<string, unknown> | undefined;
      const msgObj = c0?.message as Record<string, unknown> | undefined;
      const resultObj = data?.result as Record<string, unknown> | undefined;
      text = String(msgObj?.content || resultObj?.response || "");
    }

    clearTimeout(firstTokenTimer);
    clearTimeout(totalTimer);
    const totalMs = Date.now() - startedAt;
    if (!ttftMs) ttftMs = totalMs;
    text = text.trim();
    if (!text) {
      throw new DefaultAiLimitError(DEFAULT_AI_LIMIT_MSG, 503);
    }
    globalAiCircuitBreaker.recordSuccess("cloudflare");
    globalSyncMetrics.recordAiTtft("cloudflare", ttftMs);
    console.info(
      "[ai-telemetry]",
      JSON.stringify({
        provider_used: "Cloudflare",
        model: CF_DEFAULT_MODEL,
        ttft_ms: ttftMs,
        total_ms: totalMs,
        cache_hit: cacheHit,
      })
    );
    return {
      text,
      usedModel: `Cloudflare (Mặc định) · ${CF_DEFAULT_MODEL}`,
      attemptedModels: [
        {
          model: CF_DEFAULT_MODEL,
          ok: true,
          status: res.status,
          durationMs: totalMs,
        },
      ],
    };
  } catch (err) {
    clearTimeout(firstTokenTimer);
    clearTimeout(totalTimer);
    if (options?.signal?.aborted) {
      throw err instanceof Error ? err : new Error("aborted");
    }
    if (err instanceof DefaultAiLimitError) throw err;
    throw new DefaultAiLimitError(DEFAULT_AI_LIMIT_MSG, 503);
  } finally {
    options?.signal?.removeEventListener("abort", onParentAbort);
  }
}

export interface AiFallbackProvider {
  label?: string;
  provider: AiProvider;
  apiKey?: string;
  baseUrl?: string;
  model: string;
}

export interface AiConfig {
  provider: AiProvider;
  apiKey?: string;
  baseUrl?: string;
  model: string;
  fastMode?: boolean;
  autoFallback?: boolean;
  preferDefaultAi?: boolean;
  fallbackProviders?: AiFallbackProvider[];
}

export interface QuizOptionInput {
  _id?: string;
  id?: string;
  content?: string;
  text?: string;
}

export interface QuizBlockInput {
  _id?: string;
  id?: string;
  content?: string;
  text?: string;
}

export interface QuizBlankInput {
  _id?: string;
  id?: string;
  index?: number;
  label?: string;
  placeholder?: string;
}

export interface QuizPairItemInput {
  _id?: string;
  id?: string;
  content?: string;
  text?: string;
}

export interface QuizQuestionInput {
  _id?: string;
  id?: string;
  content?: string;
  question?: string;
  type?: string;
  points?: number;
  options?: QuizOptionInput[];
  blocks?: QuizBlockInput[];
  blanks?: QuizBlankInput[];
  leftItems?: QuizPairItemInput[];
  rightItems?: QuizPairItemInput[];
  pairs?: Array<{
    _id?: string;
    id?: string;
    leftId?: string;
    rightId?: string;
    left?: string | QuizPairItemInput;
    right?: string | QuizPairItemInput;
  }>;
}

export interface QuizInput {
  id?: string;
  _id?: string;
  title?: string;
  passThreshold?: number;
  maxAttempts?: number;
  questions?: QuizQuestionInput[];
}

export interface QuizAnswerPayload {
  questionId: string;
  selectedOptionIds?: string[];
  orderedBlockIds?: string[];
  blankAnswers?: Array<{ blankId?: string; index?: number; value: string } | string>;
  matchedPairs?: Array<{ leftId: string; rightId: string }>;
  textAnswer?: string;
}

export interface ModelAttemptLog {
  model: string;
  ok: boolean;
  status?: number;
  durationMs: number;
  error?: string;
}

export interface MissingQuestionDetail {
  shortKey: string;
  questionId: string;
  type: string;
  kind: string;
  keys: string[];
}

export interface SolveQuizResult {
  answers: QuizAnswerPayload[];
  reasons: Record<string, string>;
  solvedCount: number;
  totalQuestions: number;
  missingQuestionIds: string[];
  missingDetails?: MissingQuestionDetail[];
  questionTypeSummary: Record<string, number>;
  provider: AiProvider;
  model: string;
  usedModel: string;
  attemptedModels: ModelAttemptLog[];
  fastMode: boolean;
  durationMs: number;
  rawText: string;
}

export const GEMINI_FASTEST_FALLBACK_ORDER: readonly string[] = [
  "gemini-3.5-flash-lite",
  "gemini-3.1-flash-lite",
  "gemini-3.8-flash",
  "gemini-3-flash-preview",
  "gemini-3.6-flash",
  "gemini-4-hydrogen",
  "gemini-flash-lite-latest",
  "gemini-2.5-flash-lite",
  "gemini-3.7-flash",
  "gemini-3-flash",
  "gemini-flash-latest",
  "gemini-2.5-flash",
  "gemini-3.1-pro",
  "gemini-3-pro",
  "gemini-pro-latest",
];

// Models observed hanging >20s in production on AI Studio free/shared tier: keep as last-resort fallback
const SLOW_GEMINI_MODELS = new Set(["gemini-3.5-flash"]);

const EXCLUDED_GEMINI_KEYWORDS = [
  "embedding",
  "imagen",
  "veo",
  "tts",
  "audio",
  "live",
  "robotics",
  "computer-use",
  "deep-research",
  "aqa",
  "image",
  "vision",
  "nano-banana",
  "omni",
  "customtools",
];

const geminiModelCache = new Map<string, { expiresAt: number; models: string[] }>();
const geminiHealthyModelCache = new Map<string, { model: string; expiresAt: number }>();
const geminiModelCooldown = new Map<string, number>();
const geminiKeyModelCooldown = new Map<string, number>();

export function parseApiKeys(raw?: string): string[] {
  if (!raw || typeof raw !== "string") return [];
  const parts = raw
    .split(/[\r\n,;]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  return [...new Set(parts)];
}

interface InlineImageAttachment {
  label: string;
  url: string;
  mimeType: string;
  base64: string;
}

function extractImageUrlsFromText(text: string): string[] {
  if (!text) return [];
  const urls: string[] = [];
  const seen = new Set<string>();
  const push = (u: string) => {
    const clean = u.trim().replace(/[)>.,;]+$/, "");
    if (/^https?:\/\//i.test(clean) && !seen.has(clean)) {
      seen.add(clean);
      urls.push(clean);
    }
  };
  const mdRegex = /!\[[^\]]*\]\((https?:\/\/[^)\s]+)\)/gi;
  let m: RegExpExecArray | null;
  while ((m = mdRegex.exec(text)) !== null) {
    if (m[1]) push(m[1]);
  }
  const imgRegex = /<img[^>]+src=["'](https?:\/\/[^"']+)["']/gi;
  while ((m = imgRegex.exec(text)) !== null) {
    if (m[1]) push(m[1]);
  }
  return urls;
}

async function fetchInlineImages(
  items: Array<{ label: string; url: string }>
): Promise<InlineImageAttachment[]> {
  if (items.length === 0) return [];
  const limited = items.slice(0, 6);
  const results = await Promise.all(
    limited.map(async (item): Promise<InlineImageAttachment | null> => {
      try {
        const res = await fetch(item.url, { signal: AbortSignal.timeout(8_000) });
        if (!res.ok) return null;
        const rawMime = (res.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
        const mimeType = rawMime.startsWith("image/")
          ? rawMime
          : item.url.toLowerCase().endsWith(".png")
            ? "image/png"
            : item.url.toLowerCase().endsWith(".webp")
              ? "image/webp"
              : "image/jpeg";
        const buf = Buffer.from(await res.arrayBuffer());
        if (buf.length === 0 || buf.length > 4 * 1024 * 1024) return null;
        return {
          label: item.label,
          url: item.url,
          mimeType,
          base64: buf.toString("base64"),
        };
      } catch {
        return null;
      }
    })
  );
  return results.filter((x): x is InlineImageAttachment => x !== null);
}

/** Auto-detect Groq (gsk_), xAI Grok (xai-), or OpenRouter (sk-or-) and pick the fastest/best model for the task */
function resolveOpenAiCompatibleTarget(
  apiKey: string,
  rawBaseUrl: string,
  rawModel: string,
  preferStrongerModel = false
): { baseUrl: string; model: string; fallbackModels: string[] } {
  const key = apiKey.trim();
  let baseUrl = rawBaseUrl.trim().replace(/\/+$/, "");
  let model = rawModel.trim();
  const isDefaultOpenAiBase =
    !baseUrl || /^https:\/\/api\.openai\.com\/v1$/i.test(baseUrl);
  const isAuto =
    !model ||
    model.toLowerCase() === "auto-fastest" ||
    model.toLowerCase() === "auto";
  const isIncompatibleModel =
    isAuto || /^gpt-4/i.test(model) || /^gemini-/i.test(model);

  if (key.startsWith("gsk_") || baseUrl.includes("api.groq.com")) {
    if (isDefaultOpenAiBase || baseUrl.includes("generativelanguage.googleapis.com")) {
      baseUrl = "https://api.groq.com/openai/v1";
    }
    const ordered = preferStrongerModel
      ? ["openai/gpt-oss-120b", "qwen/qwen3.8-27b", "openai/gpt-oss-20b"]
      : ["qwen/qwen3.8-27b", "openai/gpt-oss-20b", "openai/gpt-oss-120b"];
    const primary = isIncompatibleModel ? ordered[0] : model;
    return {
      baseUrl,
      model: primary,
      fallbackModels: ordered.filter((m) => m !== primary),
    };
  }

  // Cerebras Inference API (`csk-...` -> https://api.cerebras.ai/v1, ~1800-3000 tok/s!)
  if (key.startsWith("csk-") || baseUrl.includes("api.cerebras.ai")) {
    if (isDefaultOpenAiBase || baseUrl.includes("generativelanguage.googleapis.com")) {
      baseUrl = "https://api.cerebras.ai/v1";
    }
    const isCerebrasIncompatible =
      isAuto ||
      /^gpt-4|^gpt-5|^gemini-|^grok-|^o1|^o3|^llama3\.1-8b/i.test(model);
    const ordered = preferStrongerModel
      ? ["gpt-oss-120b", "qwen-3.8-27b", "inkling-2-small"]
      : ["gpt-oss-120b", "inkling-2-small", "qwen-3.8-27b"];
    const primary = isCerebrasIncompatible ? ordered[0] : model;
    return {
      baseUrl,
      model: primary,
      fallbackModels: ordered.filter((m) => m !== primary),
    };
  }

  if (key.startsWith("xai-") || baseUrl.includes("api.x.ai")) {
    if (isDefaultOpenAiBase || baseUrl.includes("generativelanguage.googleapis.com")) {
      baseUrl = "https://api.x.ai/v1";
    }
    const ordered = preferStrongerModel
      ? [
        "grok-4.7",
        "grok-4.6",
        "grok-4.20-0309-reasoning",
        "grok-4.5",
        "grok-4.3",
        "grok-4.20-0309-non-reasoning",
      ]
      : [
        "grok-4.20-0309-non-reasoning",
        "grok-4.3",
        "grok-4.7",
        "grok-4.6",
        "grok-4.5",
        "grok-4.20-0309-reasoning",
      ];
    const primary = isIncompatibleModel ? ordered[0] : model;
    return {
      baseUrl,
      model: primary,
      fallbackModels: ordered.filter((m) => m !== primary),
    };
  }

  if (key.startsWith("sk-or-") || baseUrl.includes("openrouter.ai")) {
    if (isDefaultOpenAiBase || baseUrl.includes("generativelanguage.googleapis.com")) {
      baseUrl = "https://openrouter.ai/api/v1";
    }
    const ordered = preferStrongerModel
      ? ["openai/gpt-5.2", "google/gemini-3.8-flash", "x-ai/grok-4.5", "openai/gpt-5-mini"]
      : ["openai/gpt-5-mini", "google/gemini-3.5-flash-lite", "openai/gpt-4o-mini"];
    const primary = isAuto ? ordered[0] : model;
    return {
      baseUrl,
      model: primary,
      fallbackModels: ordered.filter((m) => m !== primary),
    };
  }

  if (!baseUrl) baseUrl = "https://api.openai.com/v1";
  const ordered = preferStrongerModel
    ? ["gpt-5.2", "gpt-5.3-codex", "gpt-5.1", "gpt-5", "gpt-5-mini", "gpt-4o"]
    : ["gpt-5-mini", "gpt-5-nano", "gpt-4o-mini", "gpt-5"];
  const primary = isAuto ? ordered[0] : model;
  return {
    baseUrl,
    model: primary,
    fallbackModels: ordered.filter((m) => m !== primary),
  };
}

function getDefaultBaseUrl(provider: AiProvider): string {
  if (provider === "openai") return "https://api.openai.com/v1";
  if (provider === "ollama") return "http://127.0.0.1:11434";
  return "https://generativelanguage.googleapis.com/v1beta";
}

function getDefaultModel(provider: AiProvider): string {
  if (provider === "openai") return "gpt-4o-mini";
  if (provider === "ollama") return "qwen2.5:7b";
  return "auto-fastest";
}

function normalizeGeminiModelName(model: string): string {
  return model.trim().replace(/^models\//i, "");
}

function extractVersionNumber(modelName: string): number {
  const m = modelName.match(/gemini-(\d+(?:\.\d+)?)/i);
  return m ? Number(m[1]) : 0;
}

function scoreGeminiModelForSpeed(modelName: string): number {
  const lower = modelName.toLowerCase();
  const ver = extractVersionNumber(lower);
  const isLite = lower.includes("flash-lite") || lower.includes("lite");
  const isFlash = lower.includes("flash") && !isLite;
  const isPro = lower.includes("pro");
  const isPreviewOrExp = lower.includes("preview") || lower.includes("exp");

  const tierScore = isLite ? 0 : isFlash ? 100 : isPro ? 200 : 300;
  const versionPenalty = Math.max(0, 50 - ver * 10);
  const previewPenalty = isPreviewOrExp ? 2 : 0;
  const slowPenalty = SLOW_GEMINI_MODELS.has(lower) ? 45 : 0;
  return tierScore + versionPenalty + previewPenalty + slowPenalty;
}

export function sortGeminiModelsFastestFirst(models: string[]): string[] {
  return [...new Set(models.map(normalizeGeminiModelName))]
    .filter((m) => {
      const lower = m.toLowerCase();
      if (!lower.includes("gemini")) return false;
      return !EXCLUDED_GEMINI_KEYWORDS.some((kw) => lower.includes(kw));
    })
    .sort((a, b) => scoreGeminiModelForSpeed(a) - scoreGeminiModelForSpeed(b));
}

function isRetryableProviderError(status: number, message: string): boolean {
  if (
    status === 429 ||
    status === 500 ||
    status === 502 ||
    status === 503 ||
    status === 504 ||
    status === 404
  ) {
    return true;
  }
  const lower = message.toLowerCase();
  return (
    lower.includes("high demand") ||
    lower.includes("overloaded") ||
    lower.includes("unavailable") ||
    lower.includes("no longer available") ||
    lower.includes("not found") ||
    lower.includes("resource exhausted") ||
    lower.includes("rate limit") ||
    lower.includes("quota") ||
    lower.includes("try again later") ||
    lower.includes("timed out") ||
    lower.includes("aborted")
  );
}

function buildGeminiGenerationConfig(
  modelName: string,
  fastMode: boolean,
  includeThinking: boolean,
  plainTextMode = false,
  maxOutputTokensOverride?: number
): Record<string, unknown> {
  const cfg: Record<string, unknown> = {
    temperature: maxOutputTokensOverride ? 0.15 : 0.1,
    ...(plainTextMode
      ? { maxOutputTokens: maxOutputTokensOverride ?? 8192 }
      : {
        responseMimeType: "application/json",
        ...(maxOutputTokensOverride ? { maxOutputTokens: maxOutputTokensOverride } : {}),
      }),
  };

  if (fastMode && includeThinking) {
    const lower = modelName.toLowerCase();
    const ver = extractVersionNumber(lower);
    if (ver >= 3 || lower.includes("flash-latest") || lower.includes("pro-latest")) {
      // Only flash-lite / 3-flash-preview accept MINIMAL; gemini-3.8-flash & gemini-4-hydrogen require LOW!
      const supportsMinimal =
        lower.includes("flash-lite") || lower === "gemini-3-flash-preview" || lower === "gemini-3-flash";
      cfg.thinkingConfig =
        supportsMinimal && plainTextMode && maxOutputTokensOverride && maxOutputTokensOverride <= 260
          ? { thinkingLevel: "MINIMAL", includeThoughts: false }
          : { thinkingLevel: "LOW", includeThoughts: false };
    } else if (lower.includes("2.5") && !lower.includes("2.5-pro")) {
      cfg.thinkingConfig = {
        thinkingBudget: 0,
      };
    }
  }

  return cfg;
}

function extractJsonText(raw: string): string {
  // Self-Healing JSON Parser: strips <think>, markdown fences, trailing commas & repairs truncated brackets
  const repaired = parseAndRepairAiJson(raw);
  if (repaired !== null) {
    return JSON.stringify(repaired);
  }
  const trimmed = raw.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced?.[1]) return fenced[1].trim();
  const firstBrace = trimmed.indexOf("{");
  const firstBracket = trimmed.indexOf("[");
  if (firstBracket >= 0 && (firstBrace < 0 || firstBracket < firstBrace)) {
    const lastBracket = trimmed.lastIndexOf("]");
    if (lastBracket > firstBracket) {
      return trimmed.slice(firstBracket, lastBracket + 1);
    }
  }
  const lastBrace = trimmed.lastIndexOf("}");
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    return trimmed.slice(firstBrace, lastBrace + 1);
  }
  return trimmed;
}

async function fetchGeminiLiveModelsCached(baseUrl: string, apiKey: string): Promise<string[]> {
  const cacheKey = `${baseUrl}|${apiKey.slice(-10)}`;
  const cached = geminiModelCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.models;
  }

  try {
    const res = await listAiModels({
      provider: "gemini",
      apiKey,
      baseUrl,
      model: "",
    });
    const sorted = sortGeminiModelsFastestFirst(res.models);
    if (sorted.length > 0) {
      geminiModelCache.set(cacheKey, {
        expiresAt: Date.now() + 5 * 60_000,
        models: sorted,
      });
    }
    return sorted;
  } catch {
    return [];
  }
}

async function callSingleGeminiModel(params: {
  baseUrl: string;
  apiKey: string;
  model: string;
  systemPrompt: string;
  userPrompt: string;
  fastMode: boolean;
  timeoutMs: number;
  images?: InlineImageAttachment[];
  plainTextMode?: boolean;
  maxOutputTokens?: number;
  signal?: AbortSignal;
}): Promise<string> {
  const cleanModel = normalizeGeminiModelName(params.model);
  const url = `${params.baseUrl}/models/${encodeURIComponent(cleanModel)}:generateContent?key=${encodeURIComponent(params.apiKey)}`;

  const userParts: Array<Record<string, unknown>> = [{ text: params.userPrompt }];
  if (params.images && params.images.length > 0) {
    for (const img of params.images) {
      userParts.push({ text: `[Image for ${img.label}]` });
      userParts.push({
        inlineData: {
          mimeType: img.mimeType,
          data: img.base64,
        },
      });
    }
  }

  const combinedSignal = params.signal
    ? AbortSignal.any([AbortSignal.timeout(params.timeoutMs), params.signal])
    : AbortSignal.timeout(params.timeoutMs);

  const sendAttempt = async (includeThinking: boolean) => {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: params.systemPrompt }] },
        contents: [{ role: "user", parts: userParts }],
        generationConfig: buildGeminiGenerationConfig(
          cleanModel,
          params.fastMode,
          includeThinking,
          Boolean(params.plainTextMode),
          params.maxOutputTokens
        ),
      }),
      signal: combinedSignal,
    });

    const data = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    return { res, data };
  };

  let { res, data } = await sendAttempt(true);

  if (!res.ok && res.status === 400) {
    const errObj = data?.error as Record<string, unknown> | undefined;
    const msg = typeof errObj?.message === "string" ? errObj.message : "";
    if (
      msg.toLowerCase().includes("thinking") ||
      msg.toLowerCase().includes("unknown name") ||
      msg.toLowerCase().includes("invalid json payload")
    ) {
      ({ res, data } = await sendAttempt(false));
    }
  }

  if (!res.ok) {
    const errObj = data?.error as Record<string, unknown> | undefined;
    const msg =
      (typeof errObj?.message === "string" && errObj.message) ||
      `Gemini API HTTP ${res.status}`;
    const err = new Error(msg) as Error & { status?: number };
    err.status = res.status;
    throw err;
  }

  const candidates = Array.isArray(data?.candidates) ? data.candidates : [];
  const first = candidates[0] as Record<string, unknown> | undefined;
  const content = first?.content as Record<string, unknown> | undefined;
  const parts = Array.isArray(content?.parts) ? content.parts : [];
  const text = parts
    .filter((p) => !(p && typeof p === "object" && (p as Record<string, unknown>).thought === true))
    .map((p) =>
      p && typeof p === "object" && typeof (p as Record<string, unknown>).text === "string"
        ? (p as Record<string, unknown>).text
        : ""
    )
    .join("")
    .trim();

  if (!text) {
    throw new Error(`Model ${cleanModel} trả về nội dung rỗng.`);
  }
  return text;
}

const providerFailoverCooldown = new Map<string, number>();

function getProviderSlotKey(cfg: { provider: AiProvider; apiKey?: string; baseUrl?: string }): string {
  return `${cfg.provider}|${(cfg.baseUrl || "").trim().toLowerCase()}|${(cfg.apiKey || "").trim().slice(-10)}`;
}

export async function callProviderJson(
  config: AiConfig,
  systemPrompt: string,
  userPrompt: string,
  timeoutMs = 35_000,
  options?: {
    preferStrongerModel?: boolean;
    images?: InlineImageAttachment[];
    plainTextMode?: boolean;
    maxOutputTokens?: number;
    signal?: AbortSignal;
  }
): Promise<{ text: string; usedModel: string; attemptedModels: ModelAttemptLog[] }> {
  const autoFallback = config.autoFallback !== false;
  const fallbacks =
    autoFallback && Array.isArray(config.fallbackProviders)
      ? config.fallbackProviders.filter(
        (f) => f && f.provider && (f.provider === "ollama" || Boolean(f.apiKey?.trim()))
      )
      : [];

  const hasPrimaryKey =
    config.provider === "ollama"
      ? Boolean(config.baseUrl?.trim())
      : Boolean(config.apiKey?.trim());
  const tryCfFirst =
    hasServerDefaultAi() &&
    (config.preferDefaultAi === true ||
      (config.preferDefaultAi !== false && !hasPrimaryKey && fallbacks.length === 0));

  let cfAlreadyTried = false;
  let cfFirstError = "";
  if (tryCfFirst) {
    cfAlreadyTried = true;
    try {
      return await callCloudflareDefaultAi(systemPrompt, userPrompt, options);
    } catch (cfErr) {
      cfFirstError = cfErr instanceof Error ? cfErr.message : String(cfErr);
      if (!hasPrimaryKey && fallbacks.length === 0) {
        throw cfErr;
      }
      // Fall through to user/system fallback keys!
    }
  }

  if (fallbacks.length === 0) {
    if (!hasPrimaryKey) {
      return callCloudflareDefaultAi(systemPrompt, userPrompt, options);
    }
    try {
      return await callSingleProviderJson(config, systemPrompt, userPrompt, timeoutMs, options);
    } catch (primaryErr) {
      if (options?.signal?.aborted) {
        throw primaryErr;
      }
      // Automatic safety net: if user's primary AI times out or fails, seamlessly failover to Cloudflare Default AI
      if (autoFallback && !cfAlreadyTried && hasServerDefaultAi()) {
        try {
          const cfRes = await callCloudflareDefaultAi(systemPrompt, userPrompt, options);
          return {
            ...cfRes,
            usedModel: `${cfRes.usedModel} (auto-failover)`,
          };
        } catch {
          // If Cloudflare also fails, throw the original primary error
        }
      }
      throw primaryErr;
    }
  }

  // Build ordered queue: primary + fallbacks, prioritizing non-cooling providers first!
  const allCandidates: Array<{ label: string; cfg: AiConfig }> = [
    { label: config.provider, cfg: { ...config, fallbackProviders: undefined } },
    ...fallbacks.map((fb) => ({
      label: fb.label || fb.provider,
      cfg: {
        provider: fb.provider,
        apiKey: fb.apiKey,
        baseUrl: fb.baseUrl,
        model: fb.model,
        fastMode: config.fastMode,
        autoFallback: config.autoFallback,
      },
    })),
  ];

  // Deduplicate identical provider+baseUrl+key entries
  const seenKeys = new Set<string>();
  const uniqueCandidates = allCandidates.filter((c) => {
    const k = getProviderSlotKey(c.cfg);
    if (seenKeys.has(k)) return false;
    seenKeys.add(k);
    return true;
  });

  const now = Date.now();
  const ready = uniqueCandidates.filter(
    (c) => (providerFailoverCooldown.get(getProviderSlotKey(c.cfg)) ?? 0) <= now
  );
  const cooling = uniqueCandidates.filter(
    (c) => (providerFailoverCooldown.get(getProviderSlotKey(c.cfg)) ?? 0) > now
  );

  // For ultra-fast inline Copilot autocomplete, automatically put Groq first if available in the pool (~150–300ms)!
  const isInlineFastTask = Boolean(
    options?.plainTextMode && options?.maxOutputTokens && options.maxOutputTokens <= 260
  );
  const isGroqCand = (c: { cfg: AiConfig }) =>
    Boolean(c.cfg.apiKey?.trim().startsWith("gsk_") || c.cfg.baseUrl?.includes("api.groq.com"));
  const orderedReady = isInlineFastTask
    ? [...ready.filter(isGroqCand), ...ready.filter((c) => !isGroqCand(c))]
    : ready;
  const ordered = [...orderedReady, ...cooling];

  const allAttempts: ModelAttemptLog[] = [];
  const errors: string[] = [];

  for (let i = 0; i < ordered.length; i += 1) {
    if (options?.signal?.aborted) {
      throw new Error("aborted");
    }
    const cand = ordered[i];
    const slotKey = getProviderSlotKey(cand.cfg);
    try {
      const res = await callSingleProviderJson(
        cand.cfg,
        systemPrompt,
        userPrompt,
        timeoutMs,
        options
      );
      providerFailoverCooldown.delete(slotKey);
      return {
        text: res.text,
        usedModel: i > 0 ? `${res.usedModel} (failover: ${cand.label})` : res.usedModel,
        attemptedModels: [...allAttempts, ...res.attemptedModels],
      };
    } catch (err) {
      if (options?.signal?.aborted) {
        throw err instanceof Error ? err : new Error("aborted");
      }
      const msg = err instanceof Error ? err.message : String(err);
      errors.push(`[${cand.label}] ${msg}`);
      allAttempts.push({
        model: `${cand.label}:${cand.cfg.model}`,
        ok: false,
        durationMs: 0,
        error: msg,
      });
      const isHardBillingOrAuth = /credit|billing|401|402|403|invalid.?api.?key|does not exist/i.test(msg);
      providerFailoverCooldown.set(
        slotKey,
        Date.now() + (isHardBillingOrAuth ? 5 * 60_000 : 60_000)
      );
    }
  }

  // Final safety net: if all user providers in the pool failed/timed out, auto-failover to Cloudflare Default AI
  if (autoFallback && !cfAlreadyTried && hasServerDefaultAi() && !options?.signal?.aborted) {
    try {
      const cfRes = await callCloudflareDefaultAi(systemPrompt, userPrompt, options);
      return {
        text: cfRes.text,
        usedModel: `${cfRes.usedModel} (auto-failover)`,
        attemptedModels: [...allAttempts, ...cfRes.attemptedModels],
      };
    } catch (cfErr) {
      errors.push(`[Cloudflare] ${cfErr instanceof Error ? cfErr.message : String(cfErr)}`);
    }
  }
  if (cfFirstError) {
    errors.unshift(`[Cloudflare] ${cfFirstError}`);
  }

  throw new Error(
    `Tất cả ${ordered.length} AI trong pool đều thất bại: ${errors.join(" | ")}`
  );
}

async function callSingleProviderJson(
  config: AiConfig,
  systemPrompt: string,
  userPrompt: string,
  timeoutMs = 35_000,
  options?: {
    preferStrongerModel?: boolean;
    images?: InlineImageAttachment[];
    plainTextMode?: boolean;
    maxOutputTokens?: number;
    signal?: AbortSignal;
  }
): Promise<{ text: string; usedModel: string; attemptedModels: ModelAttemptLog[] }> {
  const provider: AiProvider = config.provider || "gemini";
  const fastMode = config.fastMode !== false;
  const autoFallback = config.autoFallback !== false;
  const preferStrongerModel = options?.preferStrongerModel === true;
  const plainTextMode = options?.plainTextMode === true;
  const maxOutputTokens = options?.maxOutputTokens;
  const signal = options?.signal;
  const images = options?.images ?? [];
  const requestedModel = (config.model || getDefaultModel(provider)).trim();
  const baseUrl = (config.baseUrl || getDefaultBaseUrl(provider))
    .trim()
    .replace(/\/+$/, "");
  const circuitKey = `${provider}:${baseUrl}`;
  if (globalAiCircuitBreaker.isOpen(circuitKey)) {
    const remSec = globalAiCircuitBreaker.remainingCooldownSec(circuitKey);
    throw new Error(
      `AI provider ${provider} tạm cách ly (${remSec}s) sau nhiều lỗi liên tiếp — chuyển provider kế tiếp.`
    );
  }
  // Zero-PII Outbound Sanitizer: strip emails, student IDs, tokens & session URLs before sending to external AI
  systemPrompt = systemPrompt ? sanitizePromptForAi(systemPrompt) : systemPrompt;
  userPrompt = sanitizePromptForAi(userPrompt);
  const apiKeys = parseApiKeys(config.apiKey);
  const apiKey = globalKeyRotator.pickHealthyKey(apiKeys) || "";

  if ((provider === "gemini" || provider === "openai") && !apiKey) {
    throw new Error(
      `Chưa nhập API Key cho ${provider === "gemini" ? "Gemini API" : "OpenAI / Compatible"}.`
    );
  }

  if (provider === "gemini") {
    const isAutoFastest =
      !requestedModel ||
      requestedModel.toLowerCase() === "auto-fastest" ||
      requestedModel.toLowerCase() === "auto";

    const healthCacheKey = `${baseUrl}|${apiKey.slice(-10)}|${preferStrongerModel ? "strong" : "fast"}`;
    const candidateQueue: string[] = [];
    const pushUnique = (m: string) => {
      const clean = normalizeGeminiModelName(m);
      if (clean && !candidateQueue.includes(clean)) {
        candidateQueue.push(clean);
      }
    };

    if (!isAutoFastest) {
      pushUnique(requestedModel);
    }

    // Prioritize last recently-healthy model first to avoid repeating slow 503/404 fallbacks
    const cachedHealthy = geminiHealthyModelCache.get(healthCacheKey);
    if (
      cachedHealthy &&
      cachedHealthy.expiresAt > Date.now() &&
      (isAutoFastest || (preferStrongerModel && autoFallback))
    ) {
      pushUnique(cachedHealthy.model);
    }

    if (isAutoFastest || autoFallback) {
      const liveModels = await fetchGeminiLiveModelsCached(baseUrl, apiKey);
      for (const m of liveModels) pushUnique(m);
      for (const m of GEMINI_FASTEST_FALLBACK_ORDER) pushUnique(m);
    }

    if (preferStrongerModel && (isAutoFastest || autoFallback) && candidateQueue.length > 1) {
      // Prioritize top non-lite healthy Flash models, then fast Flash-Lite models, then slow Flash/Pro
      const flashNonLite = candidateQueue.filter(
        (m) => m.toLowerCase().includes("flash") && !m.toLowerCase().includes("lite")
      );
      const flashNonLiteFast = flashNonLite.filter((m) => !SLOW_GEMINI_MODELS.has(m.toLowerCase()));
      const flashNonLiteSlow = flashNonLite.filter((m) => SLOW_GEMINI_MODELS.has(m.toLowerCase()));
      const flashLite = candidateQueue.filter((m) => m.toLowerCase().includes("lite"));
      const others = candidateQueue.filter(
        (m) => !flashNonLite.includes(m) && !flashLite.includes(m)
      );
      const ordered = [
        ...flashNonLiteFast.slice(0, 4),
        ...flashLite,
        ...flashNonLiteFast.slice(4),
        ...flashNonLiteSlow,
        ...others,
      ];
      candidateQueue.splice(0, candidateQueue.length, ...ordered);
    }

    // Deprioritize models currently in temporary timeout/503/404 cooldown
    if (candidateQueue.length > 1) {
      const now = Date.now();
      const ready = candidateQueue.filter((m) => (geminiModelCooldown.get(m) ?? 0) <= now);
      const cooling = candidateQueue.filter((m) => (geminiModelCooldown.get(m) ?? 0) > now);
      if (ready.length > 0) {
        candidateQueue.splice(0, candidateQueue.length, ...ready, ...cooling);
      }
    }

    const maxTries = isAutoFastest || autoFallback ? Math.min(candidateQueue.length, 12) : 1;
    // Fast fail-over on hung Gemini models (10s fastMode, caller-specified timeout for quiz/reading/codegen)
    const perAttemptTimeout =
      fastMode && !preferStrongerModel
        ? Math.min(timeoutMs, plainTextMode ? 22_000 : 10_000)
        : timeoutMs;
    const attemptedModels: ModelAttemptLog[] = [];
    let lastError = "Không có model Gemini nào phản hồi thành công.";

    for (let i = 0; i < maxTries; i += 1) {
      const candidate = candidateQueue[i];
      // Multi-Key rotation: try non-cooling keys on this model first; on 429 rotate immediately to next key!
      const nowTs = Date.now();
      const readyKeys = apiKeys.filter(
        (k) => (geminiKeyModelCooldown.get(`${k.slice(-8)}|${candidate}`) ?? 0) <= nowTs
      );
      const keysToTry = readyKeys.length > 0 ? readyKeys : [apiKeys[0]];
      let moveToNextModel = false;

      for (let kIdx = 0; kIdx < keysToTry.length && !moveToNextModel; kIdx += 1) {
        const activeKey = keysToTry[kIdx];
        const keyTag = apiKeys.length > 1 ? `#K${apiKeys.indexOf(activeKey) + 1}` : "";
        const startedAt = Date.now();
        try {
          const text = await callSingleGeminiModel({
            baseUrl,
            apiKey: activeKey,
            model: candidate,
            systemPrompt,
            userPrompt,
            fastMode: preferStrongerModel ? false : fastMode,
            timeoutMs: perAttemptTimeout,
            images,
            plainTextMode,
            maxOutputTokens,
            signal,
          });
          attemptedModels.push({
            model: `${candidate}${keyTag}`,
            ok: true,
            status: 200,
            durationMs: Date.now() - startedAt,
          });
          geminiHealthyModelCache.set(healthCacheKey, {
            model: candidate,
            expiresAt: Date.now() + 15 * 60_000,
          });
          geminiModelCooldown.delete(candidate);
          geminiKeyModelCooldown.delete(`${activeKey.slice(-8)}|${candidate}`);
          return { text, usedModel: candidate, attemptedModels };
        } catch (err: unknown) {
          const status =
            err && typeof err === "object" && "status" in err && typeof (err as { status?: unknown }).status === "number"
              ? (err as { status: number }).status
              : 0;
          const msg = err instanceof Error ? err.message : String(err);
          const lowerMsg = msg.toLowerCase();
          const isQuota429 =
            status === 429 ||
            lowerMsg.includes("quota") ||
            lowerMsg.includes("rate limit") ||
            lowerMsg.includes("resource exhausted");
          const isTimeout =
            status === 0 ||
            lowerMsg.includes("timed out") ||
            lowerMsg.includes("aborted") ||
            lowerMsg.includes("timeout");

          lastError = `${candidate}${keyTag}: ${msg}`;
          attemptedModels.push({
            model: `${candidate}${keyTag}`,
            ok: false,
            status,
            durationMs: Date.now() - startedAt,
            error: msg,
          });

          const isClientAbort = Boolean(signal?.aborted);
          if (isClientAbort) {
            throw err instanceof Error ? err : new Error("aborted");
          }
          if (isQuota429) {
            geminiKeyModelCooldown.set(`${activeKey.slice(-8)}|${candidate}`, Date.now() + 5 * 60_000);
            if (kIdx < keysToTry.length - 1) {
              continue;
            }
            if (apiKeys.length === 1) {
              geminiModelCooldown.set(candidate, Date.now() + 5 * 60_000);
            }
            moveToNextModel = true;
          } else if (isRetryableProviderError(status, msg) || isTimeout) {
            const cooldownMs =
              status === 404 ? 20 * 60_000 : isTimeout ? 10 * 60_000 : 5 * 60_000;
            geminiModelCooldown.set(candidate, Date.now() + cooldownMs);
            moveToNextModel = true;
          }

          if (status === 401 || status === 403) {
            if (kIdx < keysToTry.length - 1) continue;
            throw new Error(msg);
          }
          if (!autoFallback && !isAutoFastest && kIdx >= keysToTry.length - 1) {
            throw new Error(msg);
          }
          if (
            !isRetryableProviderError(status, msg) &&
            !isTimeout &&
            status === 400 &&
            !lowerMsg.includes("model")
          ) {
            throw new Error(msg);
          }
        }
      }
    }

    const summary = attemptedModels
      .map((a) => `${a.model} (${a.status || "ERR"})`)
      .join(" → ");
    throw new Error(
      `Tất cả ${attemptedModels.length} model đều thất bại [${summary}]. Lỗi cuối: ${lastError}`
    );
  }

  const startedAt = Date.now();
  if (provider === "openai") {
    const resolved = resolveOpenAiCompatibleTarget(
      apiKey,
      baseUrl,
      requestedModel,
      preferStrongerModel
    );
    const url = `${resolved.baseUrl}/chat/completions`;
    const modelsToTry =
      autoFallback && resolved.fallbackModels.length > 0
        ? [resolved.model, ...resolved.fallbackModels]
        : [resolved.model];
    const userContent: unknown =
      images.length > 0
        ? [
          { type: "text", text: userPrompt },
          ...images.flatMap((img) => [
            { type: "text", text: `[Image for ${img.label}]` },
            {
              type: "image_url",
              image_url: { url: `data:${img.mimeType};base64,${img.base64}` },
            },
          ]),
        ]
        : userPrompt;

    const openaiSignal = signal
      ? AbortSignal.any([AbortSignal.timeout(timeoutMs), signal])
      : AbortSignal.timeout(timeoutMs);

    const attemptedModels: ModelAttemptLog[] = [];
    let lastOpenAiErr = "OpenAI-compatible API thất bại.";

    for (const candidateModel of modelsToTry) {
      const mStart = Date.now();
      const bodyBase = {
        model: candidateModel,
        temperature: maxOutputTokens ? 0.12 : 0.1,
        ...(maxOutputTokens ? { max_tokens: maxOutputTokens } : {}),
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content: userContent },
        ],
      };

      let res = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify(
          plainTextMode
            ? bodyBase
            : { ...bodyBase, response_format: { type: "json_object" } }
        ),
        signal: openaiSignal,
      });

      if (res.status === 400) {
        res = await fetch(url, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${apiKey}`,
          },
          body: JSON.stringify(bodyBase),
          signal: openaiSignal,
        });
      }

      const data = (await res.json().catch(() => null)) as Record<string, unknown> | null;
      if (!res.ok) {
        const errObj = data?.error as Record<string, unknown> | undefined;
        const msg =
          (typeof errObj?.message === "string" && errObj.message) ||
          `OpenAI API HTTP ${res.status}`;
        lastOpenAiErr = msg;
        attemptedModels.push({
          model: candidateModel,
          ok: false,
          status: res.status,
          durationMs: Date.now() - mStart,
          error: msg,
        });
        // Hard auth / billing error -> stop trying more models on this same provider immediately
        if (res.status === 401 || res.status === 402 || /credit|billing|invalid.?api.?key/i.test(msg)) {
          throw new Error(msg);
        }
        continue;
      }

      const choices = Array.isArray(data?.choices) ? data.choices : [];
      const first = choices[0] as Record<string, unknown> | undefined;
      const message = first?.message as Record<string, unknown> | undefined;
      const text = typeof message?.content === "string" ? message.content.trim() : "";
      if (!text) {
        lastOpenAiErr = `Model ${candidateModel} trả về nội dung rỗng.`;
        continue;
      }
      attemptedModels.push({
        model: candidateModel,
        ok: true,
        status: 200,
        durationMs: Date.now() - mStart,
      });
      return {
        text,
        usedModel: candidateModel,
        attemptedModels,
      };
    }

    throw new Error(lastOpenAiErr);
  }

  const model = requestedModel === "auto-fastest" ? "qwen2.5:7b" : requestedModel;
  const url = `${baseUrl}/api/chat`;
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model,
      stream: false,
      format: "json",
      options: { temperature: 0.1 },
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: userPrompt },
      ],
    }),
    signal: AbortSignal.timeout(timeoutMs),
  });

  const data = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  if (!res.ok) {
    const msg =
      (typeof data?.error === "string" && data.error) ||
      `Ollama HTTP ${res.status}`;
    throw new Error(msg);
  }

  const message = data?.message as Record<string, unknown> | undefined;
  const text = typeof message?.content === "string" ? message.content.trim() : "";
  if (!text) {
    throw new Error("Ollama trả về nội dung rỗng.");
  }
  return {
    text,
    usedModel: model,
    attemptedModels: [{ model, ok: true, status: 200, durationMs: Date.now() - startedAt }],
  };
}

export async function listAiModels(config: AiConfig): Promise<{
  ok: true;
  provider: AiProvider;
  models: string[];
}> {
  const provider: AiProvider = config.provider || "gemini";
  const baseUrl = (config.baseUrl || getDefaultBaseUrl(provider))
    .trim()
    .replace(/\/+$/, "");
  const apiKey = parseApiKeys(config.apiKey)[0] || "";

  if ((provider === "gemini" || provider === "openai") && !apiKey) {
    throw new Error(
      `Chưa nhập API Key cho ${provider === "gemini" ? "Gemini API" : "OpenAI / Compatible"}.`
    );
  }

  if (provider === "gemini") {
    const url = `${baseUrl}/models?key=${encodeURIComponent(apiKey)}&pageSize=100`;
    const res = await fetch(url, { signal: AbortSignal.timeout(20_000) });
    const data = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    if (!res.ok) {
      const errObj = data?.error as Record<string, unknown> | undefined;
      throw new Error(
        (typeof errObj?.message === "string" && errObj.message) ||
        `Gemini Models HTTP ${res.status}`
      );
    }
    const items = Array.isArray(data?.models) ? data.models : [];
    const rawNames = items
      .filter((m): m is Record<string, unknown> => Boolean(m && typeof m === "object"))
      .filter((m) => {
        const methods = Array.isArray(m.supportedGenerationMethods)
          ? m.supportedGenerationMethods
          : [];
        return methods.length === 0 || methods.includes("generateContent");
      })
      .map((m) => (typeof m.name === "string" ? normalizeGeminiModelName(m.name) : ""));
    return { ok: true, provider, models: sortGeminiModelsFastestFirst(rawNames) };
  }

  if (provider === "openai") {
    const resolved = resolveOpenAiCompatibleTarget(apiKey, baseUrl, config.model || "");
    const url = `${resolved.baseUrl}/models`;
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(20_000),
    });
    const data = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    if (!res.ok) {
      const errObj = data?.error as Record<string, unknown> | undefined;
      throw new Error(
        (typeof errObj?.message === "string" && errObj.message) ||
        `OpenAI Models HTTP ${res.status}`
      );
    }
    const items = Array.isArray(data?.data) ? data.data : [];
    const models = items
      .map((m) =>
        m && typeof m === "object" && typeof (m as Record<string, unknown>).id === "string"
          ? String((m as Record<string, unknown>).id)
          : ""
      )
      .filter(Boolean)
      .sort();
    return { ok: true, provider, models };
  }

  const url = `${baseUrl}/api/tags`;
  const res = await fetch(url, { signal: AbortSignal.timeout(15_000) });
  const data = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  if (!res.ok) {
    throw new Error(`Ollama /api/tags HTTP ${res.status}`);
  }
  const items = Array.isArray(data?.models) ? data.models : [];
  const models = items
    .map((m) =>
      m && typeof m === "object" && typeof (m as Record<string, unknown>).name === "string"
        ? String((m as Record<string, unknown>).name)
        : ""
    )
    .filter(Boolean);
  return { ok: true, provider, models };
}

export async function testAiConnection(config: AiConfig): Promise<{
  ok: true;
  provider: AiProvider;
  model: string;
  usedModel: string;
  attemptedModels: ModelAttemptLog[];
  durationMs: number;
  sample: string;
}> {
  const startedAt = Date.now();
  const provider: AiProvider = config.provider || "gemini";
  const model = (config.model || getDefaultModel(provider)).trim();
  const res = await callProviderJson(
    config,
    'Reply ONLY with JSON: {"ok":true}',
    "Ping",
    20_000
  );
  return {
    ok: true,
    provider,
    model,
    usedModel: res.usedModel,
    attemptedModels: res.attemptedModels,
    durationMs: Date.now() - startedAt,
    sample: res.text.slice(0, 160),
  };
}

type QuestionKind = "choice" | "reorder" | "blank" | "matching" | "text";

function detectQuestionKind(q: QuizQuestionInput): QuestionKind {
  const typeUpper = (q.type || "").toUpperCase();
  if (
    typeUpper.includes("REORDER") ||
    typeUpper.includes("ORDER") ||
    (Array.isArray(q.blocks) && q.blocks.length > 0)
  ) {
    return "reorder";
  }
  if (
    typeUpper.includes("MATCH") ||
    (Array.isArray(q.leftItems) && q.leftItems.length > 0) ||
    (Array.isArray(q.pairs) && q.pairs.length > 0)
  ) {
    return "matching";
  }
  if (
    typeUpper.includes("BLANK") ||
    typeUpper.includes("FILL") ||
    (Array.isArray(q.blanks) && q.blanks.length > 0)
  ) {
    return "blank";
  }
  const hasOptions = Array.isArray(q.options) && q.options.length > 0;
  if (
    !hasOptions ||
    typeUpper.includes("ESSAY") ||
    typeUpper.includes("TEXT") ||
    typeUpper.includes("SHORT_ANSWER") ||
    typeUpper.includes("OPEN") ||
    typeUpper.includes("CODE")
  ) {
    return "text";
  }
  return "choice";
}

function extractMatchingSides(q: QuizQuestionInput): {
  leftItems: Array<{ id: string; text: string }>;
  rightItems: Array<{ id: string; text: string }>;
} {
  const leftItems: Array<{ id: string; text: string }> = [];
  const rightItems: Array<{ id: string; text: string }> = [];

  if (Array.isArray(q.leftItems) && q.leftItems.length > 0) {
    q.leftItems.forEach((it, i) => {
      leftItems.push({
        id: it._id || it.id || `L_${i}`,
        text: (it.content ?? it.text ?? "").trim(),
      });
    });
  }
  if (Array.isArray(q.rightItems) && q.rightItems.length > 0) {
    q.rightItems.forEach((it, i) => {
      rightItems.push({
        id: it._id || it.id || `R_${i}`,
        text: (it.content ?? it.text ?? "").trim(),
      });
    });
  }

  // Fallback: extract from `q.pairs` if leftItems/rightItems are not separately populated
  if (leftItems.length === 0 && Array.isArray(q.pairs) && q.pairs.length > 0) {
    q.pairs.forEach((p, i) => {
      const leftObj = p.left && typeof p.left === "object" ? p.left : null;
      const rightObj = p.right && typeof p.right === "object" ? p.right : null;
      const lId = p.leftId || leftObj?._id || leftObj?.id || p._id || p.id || `L_${i}`;
      const rId = p.rightId || rightObj?._id || rightObj?.id || `R_${i}`;
      const lText =
        typeof p.left === "string"
          ? p.left.trim()
          : (leftObj?.content ?? leftObj?.text ?? "").trim();
      const rText =
        typeof p.right === "string"
          ? p.right.trim()
          : (rightObj?.content ?? rightObj?.text ?? "").trim();
      if (lText || lId) leftItems.push({ id: lId, text: lText });
      if (rText || rId) rightItems.push({ id: rId, text: rText });
    });
  }

  return { leftItems, rightItems };
}

function normalizeTextForMatch(input: string): string {
  return input
    .replace(/<\/?(p|div|span|br|strong|em|b|i|u|ul|ol|li|h[1-6]|sup|sub|small|mark|font)\b[^>]*>/gi, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

function extractShortToken(raw: unknown): string {
  if (typeof raw === "number" && Number.isFinite(raw)) return String(raw);
  if (typeof raw === "string") return raw.trim();
  if (raw && typeof raw === "object") {
    const o = raw as Record<string, unknown>;
    for (const k of ["id", "_id", "optionId", "blockId", "value", "text", "content", "label"]) {
      const v = o[k];
      if (typeof v === "string" && v.trim()) return v.trim();
      if (typeof v === "number" && Number.isFinite(v)) return String(v);
    }
  }
  return "";
}

function stripTokenDecor(token: string): string {
  return token
    .trim()
    .replace(/^(option|opt|choice|block|blk|item|left|right|answer|ans|#|b)\s*[:._-]?\s*/i, "")
    .replace(/^[([]\s*([a-z0-9]+)\s*[)\]]\.?$/i, "$1")
    .replace(/^([a-z0-9]+)\s*[.):-]$/i, "$1")
    .trim();
}

function registerQuestionMapKeys(
  map: Map<string, Record<string, unknown>>,
  rawKey: string,
  obj: Record<string, unknown>
): void {
  const clean = rawKey.trim();
  if (!clean) return;
  map.set(clean, obj);
  map.set(clean.toUpperCase(), obj);
  const numMatch = clean.match(/^(?:q|question|cau|câu|#)?\s*[_:-]?\s*(\d+)$/i);
  if (numMatch?.[1]) {
    map.set(`Q${numMatch[1]}`, obj);
  }
}

function parseAnswerEntriesToMap(
  parsed: unknown,
  subset: Array<{ shortKey: string; questionId: string }>
): Map<string, Record<string, unknown>> {
  const aiMap = new Map<string, Record<string, unknown>>();

  const addEntry = (entry: unknown, arrIdx: number, totalLen: number) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return;
    const obj = entry as Record<string, unknown>;
    const rawKey =
      typeof obj.q === "string"
        ? obj.q
        : typeof obj.q === "number"
          ? `Q${obj.q}`
          : typeof obj.questionId === "string"
            ? obj.questionId
            : typeof obj.id === "string"
              ? obj.id
              : typeof obj.question === "string" && /^q?\d+$/i.test(obj.question.trim())
                ? obj.question
                : typeof obj.index === "number"
                  ? `Q${obj.index}`
                  : "";
    if (rawKey.trim()) {
      registerQuestionMapKeys(aiMap, rawKey, obj);
    } else if (totalLen === subset.length && subset[arrIdx]) {
      aiMap.set(subset[arrIdx].shortKey, obj);
    }
  };

  if (Array.isArray(parsed)) {
    parsed.forEach((entry, idx) => addEntry(entry, idx, parsed.length));
    return aiMap;
  }

  if (parsed && typeof parsed === "object") {
    const root = parsed as Record<string, unknown>;
    if (Array.isArray(root.answers)) {
      const answersArr = root.answers;
      answersArr.forEach((entry, idx) => addEntry(entry, idx, answersArr.length));
      return aiMap;
    }
    // Support keyed-object format: {"answers": {"Q1": ...}} or {"Q1": ..., "Q2": ...}
    const mapSource =
      root.answers && typeof root.answers === "object" && !Array.isArray(root.answers)
        ? (root.answers as Record<string, unknown>)
        : root;

    // Single-question direct object fallback (e.g. {"choice": ["2"]})
    if (
      subset.length === 1 &&
      (mapSource.choice !== undefined ||
        mapSource.order !== undefined ||
        mapSource.blanks !== undefined ||
        mapSource.pairs !== undefined ||
        mapSource.text !== undefined ||
        mapSource.textAnswer !== undefined ||
        mapSource.selectedOptionIds !== undefined ||
        mapSource.orderedBlockIds !== undefined ||
        mapSource.blankAnswers !== undefined ||
        mapSource.matchedPairs !== undefined ||
        mapSource.answer !== undefined)
    ) {
      aiMap.set(subset[0].shortKey, mapSource);
      return aiMap;
    }

    for (const [k, v] of Object.entries(mapSource)) {
      if (v && typeof v === "object" && !Array.isArray(v)) {
        registerQuestionMapKeys(aiMap, k, v as Record<string, unknown>);
      } else if (
        typeof v === "string" ||
        typeof v === "number" ||
        Array.isArray(v)
      ) {
        registerQuestionMapKeys(aiMap, k, { answer: v, choice: Array.isArray(v) ? v : [v] });
      }
    }
  }

  return aiMap;
}

export async function solveQuizWithAi(
  config: AiConfig,
  quiz: QuizInput,
  context?: {
    courseName?: string;
    lessonName?: string;
    highAccuracy?: boolean;
    readingContext?: string;
  }
): Promise<SolveQuizResult> {
  const startedAt = Date.now();
  const provider: AiProvider = config.provider || "gemini";
  const fastMode = config.fastMode !== false;
  const requestedModel = (config.model || getDefaultModel(provider)).trim();
  const questions = Array.isArray(quiz.questions) ? quiz.questions : [];

  if (questions.length === 0) {
    throw new Error("Quiz không có câu hỏi nào để giải.");
  }

  const questionTypeSummary: Record<string, number> = {};

  interface NormalizedQuizItem {
    shortKey: string;
    questionId: string;
    type: string;
    kind: QuestionKind;
    rawKeys: string[];
    content: string;
    imageUrls: string[];
    options: Array<{ shortId: string; id: string; text: string }>;
    blocks: Array<{ shortId: string; id: string; text: string }>;
    blanks: Array<{ id: string; index: number; label: string }>;
    leftItems: Array<{ shortId: string; id: string; text: string }>;
    rightItems: Array<{ shortId: string; id: string; text: string }>;
  }

  const normalizedQuestions: NormalizedQuizItem[] = questions.map((q, idx) => {
    const questionId = q._id || q.id || `q_${idx}`;
    const shortKey = `Q${idx + 1}`;
    const rawType = (q.type || "SINGLE_CHOICE").toUpperCase();
    questionTypeSummary[rawType] = (questionTypeSummary[rawType] || 0) + 1;
    const kind = detectQuestionKind(q);

    const options = (q.options || []).map((opt, oIdx) => ({
      shortId: String(oIdx + 1),
      id: opt._id || opt.id || `opt_${oIdx}`,
      text: (opt.content ?? opt.text ?? "").trim(),
    }));
    const blocks = (q.blocks || []).map((blk, bIdx) => ({
      shortId: String(bIdx + 1),
      id: blk._id || blk.id || `blk_${bIdx}`,
      text: (blk.content ?? blk.text ?? "").trim(),
    }));
    const blanks = (q.blanks || []).map((bl, blIdx) => ({
      id: bl._id || bl.id || `blank_${blIdx}`,
      index: bl.index ?? blIdx,
      label: bl.label || bl.placeholder || `Blank ${blIdx + 1}`,
    }));
    const extractedSides = extractMatchingSides(q);
    const leftItems = extractedSides.leftItems.map((it, i) => ({
      shortId: `L${i + 1}`,
      ...it,
    }));
    const rightItems = extractedSides.rightItems.map((it, i) => ({
      shortId: `R${i + 1}`,
      ...it,
    }));

    const content = (q.content ?? q.question ?? "").trim();
    const imageUrls = [
      ...extractImageUrlsFromText(content),
      ...options.flatMap((o) => extractImageUrlsFromText(o.text)),
    ];

    return {
      shortKey,
      questionId,
      type: rawType,
      kind,
      rawKeys: Object.keys(q as Record<string, unknown>),
      content,
      imageUrls: [...new Set(imageUrls)],
      options,
      blocks,
      blanks,
      leftItems,
      rightItems,
    };
  });

  // Automatically enable high-accuracy non-lite Flash mode for high-stakes graded quizzes
  // (e.g., passThreshold >= 90%, maxAttempts <= 3, or questions with images) to avoid 1-hour lockouts!
  const hasAnyImages = normalizedQuestions.some((q) => q.imageUrls.length > 0);
  const isHighStakesQuiz =
    context?.highAccuracy === true ||
    hasAnyImages ||
    (typeof quiz.passThreshold === "number" && quiz.passThreshold >= 90) ||
    (typeof quiz.maxAttempts === "number" && quiz.maxAttempts > 0 && quiz.maxAttempts <= 3);

  const imageMap = new Map<string, InlineImageAttachment[]>();
  if (hasAnyImages) {
    const reqs = normalizedQuestions.flatMap((q) =>
      q.imageUrls.map((url, idx) => ({
        qKey: q.shortKey,
        label: q.imageUrls.length > 1 ? `${q.shortKey} (img ${idx + 1})` : q.shortKey,
        url,
      }))
    );
    const fetched = await fetchInlineImages(reqs.map((r) => ({ label: r.label, url: r.url })));
    for (const img of fetched) {
      const qKey = img.label.split(" ")[0];
      const list = imageMap.get(qKey) ?? [];
      list.push(img);
      imageMap.set(qKey, list);
    }
  }

  const runBatchSolve = async (
    subset: NormalizedQuizItem[],
    overrideConfig: AiConfig,
    opts?: { preferStrongerModel?: boolean }
  ): Promise<{
    aiMap: Map<string, Record<string, unknown>>;
    usedModel: string;
    attemptedModels: ModelAttemptLog[];
    rawText: string;
  }> => {
    const useFast = overrideConfig.fastMode !== false && !opts?.preferStrongerModel;
    const subsetImages = subset.flatMap((q) => imageMap.get(q.shortKey) ?? []);

    const promptQuestions = subset.map((q) => {
      const out: Record<string, unknown> = {
        q: q.shortKey,
        type: q.kind === "text" ? "TEXT" : q.type,
        content: q.content,
      };
      if (q.options.length > 0) {
        out.options = q.options.map((o) => ({ id: o.shortId, text: o.text }));
      }
      if (q.blocks.length > 0) {
        out.blocks = q.blocks.map((b) => ({ id: b.shortId, text: b.text }));
      }
      if (q.blanks.length > 0) {
        out.blanks = q.blanks.map((b) => ({ index: b.index, label: b.label }));
      }
      if (q.leftItems.length > 0) {
        out.leftItems = q.leftItems.map((l) => ({ id: l.shortId, text: l.text }));
      }
      if (q.rightItems.length > 0) {
        out.rightItems = q.rightItems.map((r) => ({ id: r.shortId, text: r.text }));
      }
      return out;
    });

    const trimmedReading = context?.readingContext?.trim()
      ? context.readingContext.trim().slice(0, 6_000)
      : undefined;

    const systemPrompt = useFast
      ? [
        "Solve EVERY quiz question accurately (Japanese/English/IT/algorithms/general). Verify numerical/step-counting carefully. Return ONLY compact JSON:",
        '{"answers":[{"q":"Q1","choice":["2"]},{"q":"Q2","order":["3","1","2"]},{"q":"Q3","blanks":["ans"]},{"q":"Q4","pairs":[["L1","R2"]]},{"q":"Q5","text":"short answer"}]}',
        "Rules:",
        "- Use the EXACT short keys (`q`: Q1, Q2...; option/block `id`: \"1\", \"2\"...; matching `L1`/`R1`...).",
        "- choice questions (SINGLE_CHOICE/TRUE_FALSE): `choice` has EXACTLY 1 option id; MULTIPLE_CHOICE: 1+ ids.",
        "- REORDER (has `blocks`): `order` MUST contain ALL block ids in exact grammatical order completing `content`.",
        "- BLANK/FILL: `blanks` array of answer strings in blank order.",
        "- MATCHING: `pairs` array of [leftId, rightId] for every leftItem.",
        "- TEXT/ESSAY (no options/blocks): `text` with concise accurate answer.",
        "- If `readingContext` is provided, ALWAYS reference it for exact arrays, code variables, formulas, and definitions mentioned in the questions.",
        "- If images are attached for a question (`[Image for Q3]`), inspect the image carefully before answering.",
        `You MUST include ALL ${subset.length} questions in answers (${subset.map((x) => x.shortKey).join(", ")}). Do not skip any question.`,
      ].join("\n")
      : [
        "You are a 100%-accuracy academic quiz solver specializing in Computer Science (Data Structures & Algorithms: carefully trace loop indices, prefix sums, two pointers, sliding window, binary search mid = floor((left+right)/2), recursion trees, and exact array indices step by step!), Japanese (JLPT/Marugoto, including attached images), English, and general subjects.",
        "Return ONLY a single valid JSON object:",
        '{"answers":[{"q":"Q1","choice":["2"],"reason":"1-sentence Vietnamese explanation"},{"q":"Q2","order":["3","1","2"],"reason":"..."},{"q":"Q3","blanks":["ans"],"reason":"..."},{"q":"Q4","pairs":[["L1","R2"]],"reason":"..."},{"q":"Q5","text":"answer","reason":"..."}]}',
        "Use EXACT short keys (`q`: Q1, Q2...; option/block `id`: \"1\", \"2\"...; matching `L1`/`R1`...).",
        "CRITICAL: If `readingContext` is provided, inspect it closely for exact array definitions (e.g., 0-indexed vs 1-indexed prefix arrays), code snippets, and formulas referenced by the questions.",
        "Double-check every algorithm trace and attached image (`[Image for Q#]`) before selecting the option.",
        `CRITICAL: You MUST answer ALL ${subset.length} questions (${subset.map((x) => x.shortKey).join(", ")}). Never leave any question unanswered.`,
      ].join("\n");

    const userPrompt = useFast
      ? JSON.stringify({
        title: quiz.title,
        ...(trimmedReading ? { readingContext: trimmedReading } : {}),
        questions: promptQuestions,
      })
      : JSON.stringify(
        {
          courseName: context?.courseName,
          lessonName: context?.lessonName,
          quizTitle: quiz.title,
          ...(trimmedReading ? { readingContext: trimmedReading } : {}),
          questions: promptQuestions,
        },
        null,
        2
      );

    const callRes = await callProviderJson(
      overrideConfig,
      systemPrompt,
      userPrompt,
      useFast ? 10_000 : 14_000,
      { preferStrongerModel: opts?.preferStrongerModel, images: subsetImages }
    );
    const jsonCandidate = extractJsonText(callRes.text);

    let parsed: unknown;
    try {
      parsed = JSON.parse(jsonCandidate);
    } catch (err) {
      throw new Error(
        `AI (${callRes.usedModel}) không trả về JSON hợp lệ: ${err instanceof Error ? err.message : String(err)}`
      );
    }

    const aiMap = parseAnswerEntriesToMap(parsed, subset);

    return {
      aiMap,
      usedModel: callRes.usedModel,
      attemptedModels: callRes.attemptedModels,
      rawText: callRes.text,
    };
  };

  const resolveItemAnswer = (
    q: NormalizedQuizItem,
    entry: Record<string, unknown> | undefined
  ): { payload: QuizAnswerPayload; missing: boolean; reason?: string } => {
    const reason =
      entry && typeof entry.reason === "string" && entry.reason.trim()
        ? entry.reason.trim()
        : undefined;

    if (q.kind === "reorder") {
      const blocks = q.blocks;
      const byShort = new Map(blocks.map((b) => [b.shortId.toUpperCase(), b.id]));
      const byLetter = new Map(
        blocks.map((b, idx) => [String.fromCharCode(65 + idx), b.id])
      );
      const byReal = new Map(blocks.map((b) => [b.id, b.id]));

      let rawList: unknown[] =
        (Array.isArray(entry?.order) ? entry.order : null) ??
        (Array.isArray(entry?.orderedBlockIds) ? entry.orderedBlockIds : null) ??
        (Array.isArray(entry?.orderedBlocks) ? entry.orderedBlocks : null) ??
        (Array.isArray(entry?.blocks) ? entry.blocks : null) ??
        (Array.isArray(entry?.sequence) ? entry.sequence : null) ??
        (Array.isArray(entry?.choice) ? entry.choice : null) ??
        (Array.isArray(entry?.selectedOptionIds) ? entry.selectedOptionIds : null) ??
        (Array.isArray(entry?.answer) ? entry.answer : null) ??
        (Array.isArray(entry?.answers) ? entry.answers : null) ??
        [];

      if (rawList.length === 0) {
        const strCandidate =
          typeof entry?.order === "string"
            ? entry.order
            : typeof entry?.answer === "string"
              ? entry.answer
              : typeof entry?.text === "string"
                ? entry.text
                : "";
        if (strCandidate.trim()) {
          rawList = strCandidate
            .split(/[,;>\-|/→]+/)
            .map((s) => s.trim())
            .filter(Boolean);
        }
      }

      const ordered: string[] = [];
      const used = new Set<string>();

      for (const rawItem of rawList) {
        const clean = extractShortToken(rawItem);
        if (!clean) continue;
        const stripped = stripTokenDecor(clean);
        const normClean = normalizeTextForMatch(clean);
        const resolvedId =
          byShort.get(clean.toUpperCase()) ??
          byShort.get(stripped.toUpperCase()) ??
          byLetter.get(stripped.toUpperCase()) ??
          byReal.get(clean) ??
          blocks.find(
            (b) => !used.has(b.id) && normalizeTextForMatch(b.text) === normClean
          )?.id;
        if (resolvedId && !used.has(resolvedId)) {
          ordered.push(resolvedId);
          used.add(resolvedId);
        }
      }

      // If AI placed N-1 blocks validly, deterministically append the single remaining unused block
      if (blocks.length > 1 && ordered.length === blocks.length - 1) {
        const lastRemaining = blocks.find((b) => !used.has(b.id));
        if (lastRemaining) {
          ordered.push(lastRemaining.id);
          used.add(lastRemaining.id);
        }
      }

      const missing = blocks.length === 0 || ordered.length !== blocks.length;
      return {
        payload: {
          questionId: q.questionId,
          selectedOptionIds: [],
          orderedBlockIds: ordered,
          blankAnswers: [],
          matchedPairs: [],
        },
        missing,
        reason,
      };
    }

    if (q.kind === "blank") {
      const rawBlanks =
        (Array.isArray(entry?.blanks) ? entry.blanks : null) ??
        (Array.isArray(entry?.blankAnswers) ? entry.blankAnswers : null) ??
        (Array.isArray(entry?.values) ? entry.values : null) ??
        (Array.isArray(entry?.answers) ? entry.answers : null) ??
        (Array.isArray(entry?.answer) ? entry.answer : null) ??
        (typeof entry?.answer === "string" && entry.answer.trim()
          ? [entry.answer.trim()]
          : typeof entry?.textAnswer === "string" && entry.textAnswer.trim()
            ? [entry.textAnswer.trim()]
            : typeof entry?.text === "string" && entry.text.trim()
              ? [entry.text.trim()]
              : []);
      const blanks = rawBlanks
        .map((val, idx) => {
          if (typeof val === "string") return val.trim();
          if (typeof val === "number") return String(val);
          if (val && typeof val === "object") {
            const o = val as Record<string, unknown>;
            const txt =
              typeof o.value === "string"
                ? o.value
                : typeof o.answer === "string"
                  ? o.answer
                  : typeof o.text === "string"
                    ? o.text
                    : "";
            return {
              blankId: typeof o.blankId === "string" ? o.blankId : q.blanks[idx]?.id,
              index: typeof o.index === "number" ? o.index : idx,
              value: txt.trim(),
            };
          }
          return "";
        })
        .filter((x) => (typeof x === "string" ? x.length > 0 : x.value.length > 0));

      return {
        payload: {
          questionId: q.questionId,
          selectedOptionIds: [],
          orderedBlockIds: [],
          blankAnswers: blanks,
          matchedPairs: [],
        },
        missing: blanks.length === 0,
        reason,
      };
    }

    if (q.kind === "matching") {
      const leftByShort = new Map(q.leftItems.map((l) => [l.shortId.toUpperCase(), l.id]));
      const leftByNum = new Map(q.leftItems.map((l, i) => [String(i + 1), l.id]));
      const leftByReal = new Map(q.leftItems.map((l) => [l.id, l.id]));
      const rightByShort = new Map(q.rightItems.map((r) => [r.shortId.toUpperCase(), r.id]));
      const rightByNum = new Map(q.rightItems.map((r, i) => [String(i + 1), r.id]));
      const rightByReal = new Map(q.rightItems.map((r) => [r.id, r.id]));

      let rawPairs: unknown[] =
        (Array.isArray(entry?.pairs) ? entry.pairs : null) ??
        (Array.isArray(entry?.matchedPairs) ? entry.matchedPairs : null) ??
        (Array.isArray(entry?.matches) ? entry.matches : null) ??
        (Array.isArray(entry?.answers) ? entry.answers : null) ??
        [];

      // Support object map format: {"pairs": {"L1": "R2", "L2": "R1"}}
      if (rawPairs.length === 0) {
        const pairObj =
          (entry?.pairs && typeof entry.pairs === "object" && !Array.isArray(entry.pairs)
            ? (entry.pairs as Record<string, unknown>)
            : null) ??
          (entry?.matches && typeof entry.matches === "object" && !Array.isArray(entry.matches)
            ? (entry.matches as Record<string, unknown>)
            : null);
        if (pairObj) {
          rawPairs = Object.entries(pairObj).map(([k, v]) => [k, v]);
        }
      }

      const pairs: Array<{ leftId: string; rightId: string }> = [];
      const usedLeft = new Set<string>();
      const usedRight = new Set<string>();

      for (const p of rawPairs) {
        let rawL = "";
        let rawR = "";
        if (Array.isArray(p) && p.length >= 2) {
          rawL = extractShortToken(p[0]);
          rawR = extractShortToken(p[1]);
        } else if (p && typeof p === "object") {
          const po = p as Record<string, unknown>;
          rawL = extractShortToken(po.leftId ?? po.left ?? po.from);
          rawR = extractShortToken(po.rightId ?? po.right ?? po.to);
        }
        const stripL = stripTokenDecor(rawL);
        const stripR = stripTokenDecor(rawR);
        const leftId =
          leftByShort.get(rawL.toUpperCase()) ??
          leftByNum.get(stripL) ??
          leftByReal.get(rawL) ??
          q.leftItems.find(
            (l) => normalizeTextForMatch(l.text) === normalizeTextForMatch(rawL)
          )?.id ??
          "";
        const rightId =
          rightByShort.get(rawR.toUpperCase()) ??
          rightByNum.get(stripR) ??
          rightByReal.get(rawR) ??
          q.rightItems.find(
            (r) => normalizeTextForMatch(r.text) === normalizeTextForMatch(rawR)
          )?.id ??
          "";
        if (leftId && rightId && !usedLeft.has(leftId)) {
          pairs.push({ leftId, rightId });
          usedLeft.add(leftId);
          usedRight.add(rightId);
        }
      }

      // Deterministic last-pair completion if N-1 of N pairs are validly matched
      if (
        q.leftItems.length > 1 &&
        q.leftItems.length === q.rightItems.length &&
        pairs.length === q.leftItems.length - 1
      ) {
        const remLeft = q.leftItems.find((l) => !usedLeft.has(l.id));
        const remRight = q.rightItems.find((r) => !usedRight.has(r.id));
        if (remLeft && remRight) {
          pairs.push({ leftId: remLeft.id, rightId: remRight.id });
        }
      }

      const missing =
        pairs.length === 0 || (q.leftItems.length > 0 && pairs.length < q.leftItems.length);
      return {
        payload: {
          questionId: q.questionId,
          selectedOptionIds: [],
          orderedBlockIds: [],
          blankAnswers: [],
          matchedPairs: pairs,
        },
        missing,
        reason,
      };
    }

    if (q.kind === "text") {
      const txtCandidate =
        entry?.text ??
        entry?.textAnswer ??
        entry?.answer ??
        entry?.value ??
        entry?.content ??
        entry?.response;
      const txt =
        typeof txtCandidate === "string"
          ? txtCandidate.trim()
          : typeof txtCandidate === "number"
            ? String(txtCandidate)
            : "";
      return {
        payload: {
          questionId: q.questionId,
          selectedOptionIds: [],
          textAnswer: txt,
          orderedBlockIds: [],
          blankAnswers: [],
          matchedPairs: [],
        },
        missing: txt.length === 0,
        reason,
      };
    }

    // Default: SINGLE_CHOICE / MULTIPLE_CHOICE / TRUE_FALSE
    const options = q.options;
    const byShort = new Map(options.map((o) => [o.shortId.toUpperCase(), o.id]));
    const byLetter = new Map(
      options.map((o, idx) => [String.fromCharCode(65 + idx), o.id])
    );
    const byReal = new Map(options.map((o) => [o.id, o.id]));

    const rawCandidates: string[] = [];
    const pushRaw = (v: unknown) => {
      const tok = extractShortToken(v);
      if (tok) rawCandidates.push(tok);
    };
    const arrSource =
      (Array.isArray(entry?.choice) ? entry.choice : null) ??
      (Array.isArray(entry?.choices) ? entry.choices : null) ??
      (Array.isArray(entry?.selectedOptionIds) ? entry.selectedOptionIds : null) ??
      (Array.isArray(entry?.optionIds) ? entry.optionIds : null) ??
      (Array.isArray(entry?.options) ? entry.options : null) ??
      (Array.isArray(entry?.selected) ? entry.selected : null) ??
      (Array.isArray(entry?.answers) ? entry.answers : null) ??
      (Array.isArray(entry?.answer) ? entry.answer : null);
    if (arrSource) {
      arrSource.forEach(pushRaw);
    } else {
      pushRaw(entry?.choice);
      pushRaw(entry?.selectedOptionId);
      pushRaw(entry?.optionId);
      pushRaw(entry?.selected);
      pushRaw(entry?.answer);
    }

    let chosen: string[] = [];
    const seen = new Set<string>();
    for (const candidate of rawCandidates) {
      const upper = candidate.toUpperCase();
      const stripped = stripTokenDecor(candidate).toUpperCase();
      const normCand = normalizeTextForMatch(candidate);
      const resolved =
        byShort.get(upper) ??
        byShort.get(stripped) ??
        byLetter.get(upper) ??
        byLetter.get(stripped) ??
        byReal.get(candidate) ??
        options.find((o) => normalizeTextForMatch(o.text) === normCand)?.id;
      if (resolved && !seen.has(resolved)) {
        chosen.push(resolved);
        seen.add(resolved);
      }
    }

    if (!q.type.includes("MULTI") && chosen.length > 1) {
      chosen = [chosen[0]];
    }

    return {
      payload: {
        questionId: q.questionId,
        selectedOptionIds: chosen,
        orderedBlockIds: [],
        blankAnswers: [],
        matchedPairs: [],
      },
      missing: chosen.length === 0,
      reason,
    };
  };

  // Pass 1: Solve all questions with compact typo-proof short IDs (Q1..Qn, 1..4)
  // Automatically escalate to accurate non-lite Flash on high-stakes graded quizzes (100% threshold / <=3 attempts / images)
  const pass1 = await runBatchSolve(
    normalizedQuestions,
    isHighStakesQuiz ? { ...config, fastMode: false } : config,
    { preferStrongerModel: isHighStakesQuiz }
  );
  const allAttempts: ModelAttemptLog[] = [...pass1.attemptedModels];
  let finalUsedModel = pass1.usedModel;
  let finalRawText = pass1.rawText;

  const resolvedMap = new Map<
    string,
    { payload: QuizAnswerPayload; missing: boolean; reason?: string }
  >();
  for (const q of normalizedQuestions) {
    const entry =
      pass1.aiMap.get(q.shortKey) ??
      pass1.aiMap.get(q.questionId) ??
      pass1.aiMap.get(q.questionId.toUpperCase());
    resolvedMap.set(q.questionId, resolveItemAnswer(q, entry));
  }

  // Pass 2 (Auto-Recovery with Stronger Model Escalation):
  // If AI missed any question(s), immediately retry ONLY those missing questions with full thinking + stronger non-lite model!
  let missingItems = normalizedQuestions.filter(
    (q) => resolvedMap.get(q.questionId)?.missing
  );
  if (missingItems.length > 0 && missingItems.length <= normalizedQuestions.length) {
    try {
      const pass2 = await runBatchSolve(
        missingItems,
        {
          ...config,
          fastMode: false,
        },
        { preferStrongerModel: pass1.usedModel.toLowerCase().includes("lite") }
      );
      allAttempts.push(...pass2.attemptedModels);
      finalUsedModel = pass2.usedModel;
      finalRawText = `${finalRawText}\n---RETRY-PASS2---\n${pass2.rawText}`;

      for (const q of missingItems) {
        const entry =
          pass2.aiMap.get(q.shortKey) ??
          pass2.aiMap.get(q.questionId) ??
          pass2.aiMap.get(q.questionId.toUpperCase());
        const retried = resolveItemAnswer(q, entry);
        if (!retried.missing) {
          resolvedMap.set(q.questionId, retried);
        }
      }
    } catch {
      // Keep pass1 results if pass2 fails
    }
  }

  // Pass 3 (Single-Question Laser Recovery):
  // If 1-2 questions are STILL missing after Pass 2, solve each one individually in isolation
  missingItems = normalizedQuestions.filter(
    (q) => resolvedMap.get(q.questionId)?.missing
  );
  if (missingItems.length > 0 && missingItems.length <= 2) {
    for (const singleQ of missingItems) {
      try {
        const pass3 = await runBatchSolve(
          [singleQ],
          {
            ...config,
            fastMode: false,
          },
          { preferStrongerModel: true }
        );
        allAttempts.push(...pass3.attemptedModels);
        finalUsedModel = pass3.usedModel;
        finalRawText = `${finalRawText}\n---RETRY-PASS3-${singleQ.shortKey}---\n${pass3.rawText}`;

        const entry =
          pass3.aiMap.get(singleQ.shortKey) ??
          pass3.aiMap.get(singleQ.questionId) ??
          pass3.aiMap.get(singleQ.questionId.toUpperCase());
        const retried = resolveItemAnswer(singleQ, entry);
        if (!retried.missing) {
          resolvedMap.set(singleQ.questionId, retried);
        }
      } catch {
        // Leave as missing
      }
    }
  }

  const finalAnswers: QuizAnswerPayload[] = [];
  const reasons: Record<string, string> = {};
  const missingQuestionIds: string[] = [];
  const missingDetails: MissingQuestionDetail[] = [];

  for (const q of normalizedQuestions) {
    const resItem = resolvedMap.get(q.questionId)!;
    finalAnswers.push(resItem.payload);
    if (resItem.reason) reasons[q.questionId] = resItem.reason;
    if (resItem.missing) {
      missingQuestionIds.push(q.questionId);
      missingDetails.push({
        shortKey: q.shortKey,
        questionId: q.questionId,
        type: q.type,
        kind: q.kind,
        keys: q.rawKeys,
      });
    }
  }

  return {
    answers: finalAnswers,
    reasons,
    solvedCount: normalizedQuestions.length - missingQuestionIds.length,
    totalQuestions: normalizedQuestions.length,
    missingQuestionIds,
    ...(missingDetails.length > 0 ? { missingDetails } : {}),
    questionTypeSummary,
    provider,
    model: requestedModel,
    usedModel: finalUsedModel,
    attemptedModels: allAttempts,
    fastMode,
    durationMs: Date.now() - startedAt,
    rawText: finalRawText,
  };
}

function stripHtmlToPlainText(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|h1|h2|h3|h4|h5|h6|li|tr)>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export async function extractReadingPlainText(reading: unknown): Promise<string> {
  if (!reading || typeof reading !== "object") return "";
  const r = reading as Record<string, unknown>;
  const htmlUrl = typeof r.htmlUrl === "string" ? r.htmlUrl.trim() : "";
  const inlineContent = typeof r.content === "string" ? r.content : "";

  let rawHtml = inlineContent;
  if (htmlUrl && /^https?:\/\//i.test(htmlUrl)) {
    try {
      const res = await fetch(htmlUrl, { signal: AbortSignal.timeout(12_000) });
      if (res.ok) {
        const fetched = await res.text();
        if (fetched && fetched.trim().length > rawHtml.trim().length) {
          rawHtml = fetched;
        }
      }
    } catch {
      // Fallback to inline content
    }
  }

  const plain = stripHtmlToPlainText(rawHtml);
  return plain.length > 14_000 ? `${plain.slice(0, 14_000)}\n...(truncated)` : plain;
}

export async function solveReadingQuestionsWithAi(
  config: AiConfig,
  params: {
    courseName?: string;
    lessonName?: string;
    reading: unknown;
    questions: QuizQuestionInput[];
    aiGrading?: boolean;
  }
): Promise<SolveQuizResult> {
  const startedAt = Date.now();
  const provider: AiProvider = config.provider || "gemini";
  const fastMode = config.fastMode !== false;
  const requestedModel = (config.model || getDefaultModel(provider)).trim();
  const questions = Array.isArray(params.questions) ? params.questions : [];

  if (questions.length === 0) {
    return {
      answers: [],
      reasons: {},
      solvedCount: 0,
      totalQuestions: 0,
      missingQuestionIds: [],
      questionTypeSummary: {},
      provider,
      model: requestedModel,
      usedModel: requestedModel,
      attemptedModels: [],
      fastMode,
      durationMs: 0,
      rawText: "",
    };
  }

  // Detect whether these reading questions are open-ended text answers (no options, or 1 reference answer with aiGrading=true)
  const hasAnyMultiOptions = questions.some(
    (q) => Array.isArray(q.options) && q.options.length >= 2
  );
  const hasAnyBlocks = questions.some(
    (q) => Array.isArray(q.blocks) && q.blocks.length > 0
  );

  // If all questions are genuine multiple-choice / reorder, delegate to solveQuizWithAi
  if ((hasAnyMultiOptions || hasAnyBlocks) && !params.aiGrading) {
    return solveQuizWithAi(
      config,
      { title: `Reading · ${params.lessonName ?? ""}`, questions },
      { courseName: params.courseName, lessonName: params.lessonName }
    );
  }

  const readingText = await extractReadingPlainText(params.reading);
  const questionTypeSummary: Record<string, number> = { READING_TEXT: questions.length };

  const normalized = questions.map((q, idx) => {
    const questionId = q._id || q.id || `rq_${idx}`;
    const shortKey = `Q${idx + 1}`;
    const options = Array.isArray(q.options)
      ? q.options.map((o, oIdx) => ({
        shortId: String(oIdx + 1),
        id: o._id || o.id || `ropt_${oIdx}`,
        text: (o.content ?? o.text ?? "").trim(),
      }))
      : [];
    const isChoice = options.length >= 2;
    return {
      shortKey,
      questionId,
      content: (q.content ?? q.question ?? "").trim(),
      isChoice,
      options: isChoice ? options : undefined,
      // Note: Rikkei LMS sometimes attaches a 1-item sample option on completed questions; ignore for open-ended
    };
  });

  const runReadingBatch = async (
    subset: typeof normalized,
    overrideConfig: AiConfig,
    preferStrongerModel = false
  ) => {
    const systemPrompt = [
      "You are an expert student answering reading comprehension questions graded strictly by an AI grader.",
      "Read the provided reading passage carefully and answer EVERY question thoroughly, accurately, and concisely in Vietnamese (using exact numbers, examples, formulas, code, or section references from the passage).",
      "Return ONLY a single valid JSON object matching this exact schema:",
      '{"answers":[{"q":"Q1","textAnswer":"<clear, complete answer directly addressing every sub-question>","choice":[]}]}',
      "Rules:",
      "1. Use EXACT short keys (`q`: Q1, Q2...; option `id`: \"1\", \"2\"...).",
      "2. For open-ended questions (no options array), write a comprehensive, well-structured textAnswer (3-6 sentences or bullet points) that directly answers every part of the prompt using facts from the reading passage.",
      "3. If a question has options (>=2 items), set `choice` to the exact correct option short id(s) AND leave textAnswer empty.",
      `4. CRITICAL: Include ALL ${subset.length} questions (${subset.map((x) => x.shortKey).join(", ")}).`,
    ].join("\n");

    const userPrompt = JSON.stringify({
      courseName: params.courseName,
      lessonName: params.lessonName,
      readingPassage:
        readingText ||
        "(No passage text available; answer accurately from Computer Science / subject knowledge)",
      questions: subset.map((q) => ({
        q: q.shortKey,
        question: q.content,
        ...(q.options
          ? { options: q.options.map((o) => ({ id: o.shortId, text: o.text })) }
          : {}),
      })),
    });

    const callRes = await callProviderJson(
      overrideConfig,
      systemPrompt,
      userPrompt,
      45_000,
      { preferStrongerModel }
    );
    const jsonCandidate = extractJsonText(callRes.text);

    let parsed: unknown;
    try {
      parsed = JSON.parse(jsonCandidate);
    } catch (err) {
      throw new Error(
        `AI (${callRes.usedModel}) không trả JSON hợp lệ cho Bài đọc: ${err instanceof Error ? err.message : String(err)}`
      );
    }

    const aiMap = parseAnswerEntriesToMap(parsed, subset);
    return { aiMap, callRes };
  };

  const resolveReadingItem = (
    q: (typeof normalized)[number],
    entry: Record<string, unknown> | undefined
  ): { payload: QuizAnswerPayload; missing: boolean } => {
    if (q.isChoice && q.options) {
      const byShort = new Map(q.options.map((o) => [o.shortId.toUpperCase(), o.id]));
      const byLetter = new Map(
        q.options.map((o, idx) => [String.fromCharCode(65 + idx), o.id])
      );
      const byReal = new Map(q.options.map((o) => [o.id, o.id]));
      const rawList =
        (Array.isArray(entry?.choice) ? entry.choice : null) ??
        (Array.isArray(entry?.selectedOptionIds) ? entry.selectedOptionIds : null) ??
        [];
      const chosen: string[] = [];
      const seen = new Set<string>();
      for (const raw of rawList) {
        const tok = extractShortToken(raw);
        if (!tok) continue;
        const stripped = stripTokenDecor(tok).toUpperCase();
        const id =
          byShort.get(tok.toUpperCase()) ??
          byShort.get(stripped) ??
          byLetter.get(stripped) ??
          byReal.get(tok) ??
          q.options.find(
            (o) => normalizeTextForMatch(o.text) === normalizeTextForMatch(tok)
          )?.id;
        if (id && !seen.has(id)) {
          chosen.push(id);
          seen.add(id);
        }
      }
      return {
        payload: {
          questionId: q.questionId,
          selectedOptionIds: chosen,
          orderedBlockIds: [],
          blankAnswers: [],
          matchedPairs: [],
        },
        missing: chosen.length === 0,
      };
    }

    const txtCandidate =
      entry?.textAnswer ?? entry?.text ?? entry?.answer ?? entry?.content ?? "";
    const textAnswer = typeof txtCandidate === "string" ? txtCandidate.trim() : "";
    return {
      payload: {
        questionId: q.questionId,
        selectedOptionIds: [],
        textAnswer,
        orderedBlockIds: [],
        blankAnswers: [],
        matchedPairs: [],
      },
      missing: textAnswer.length === 0,
    };
  };

  const pass1 = await runReadingBatch(normalized, config, false);
  const allAttempts: ModelAttemptLog[] = [...pass1.callRes.attemptedModels];
  let finalUsedModel = pass1.callRes.usedModel;
  let finalRawText = pass1.callRes.text;

  const resolvedMap = new Map<string, { payload: QuizAnswerPayload; missing: boolean }>();
  for (const q of normalized) {
    const entry =
      pass1.aiMap.get(q.shortKey) ??
      pass1.aiMap.get(q.questionId) ??
      pass1.aiMap.get(q.questionId.toUpperCase());
    resolvedMap.set(q.questionId, resolveReadingItem(q, entry));
  }

  // Pass 2 retry if any reading question was missed
  const missingItems = normalized.filter((q) => resolvedMap.get(q.questionId)?.missing);
  if (missingItems.length > 0) {
    try {
      const pass2 = await runReadingBatch(
        missingItems,
        { ...config, fastMode: false },
        pass1.callRes.usedModel.toLowerCase().includes("lite")
      );
      allAttempts.push(...pass2.callRes.attemptedModels);
      finalUsedModel = pass2.callRes.usedModel;
      finalRawText = `${finalRawText}\n---RETRY---${pass2.callRes.text}`;
      for (const q of missingItems) {
        const entry =
          pass2.aiMap.get(q.shortKey) ??
          pass2.aiMap.get(q.questionId) ??
          pass2.aiMap.get(q.questionId.toUpperCase());
        const retried = resolveReadingItem(q, entry);
        if (!retried.missing) {
          resolvedMap.set(q.questionId, retried);
        }
      }
    } catch {
      // Keep pass1 results
    }
  }

  const finalAnswers: QuizAnswerPayload[] = [];
  const missingQuestionIds: string[] = [];
  for (const q of normalized) {
    const item = resolvedMap.get(q.questionId)!;
    finalAnswers.push(item.payload);
    if (item.missing) missingQuestionIds.push(q.questionId);
  }

  return {
    answers: finalAnswers,
    reasons: {},
    solvedCount: normalized.length - missingQuestionIds.length,
    totalQuestions: normalized.length,
    missingQuestionIds,
    questionTypeSummary,
    provider,
    model: requestedModel,
    usedModel: finalUsedModel,
    attemptedModels: allAttempts,
    fastMode,
    durationMs: Date.now() - startedAt,
    rawText: finalRawText,
  };
}

// ============================================================================
// Homework Prompt Sanitizer (Strikes out AI-0 / "sử dụng AI - 0đ" policy lines)
// & Multi-File Homework AI Code Solver
// ============================================================================

const AI_POLICY_LINE_PATTERNS: RegExp[] = [
  /\bmức\s*ai\s*[:\-]/i,
  /\bai\s*[-–—]?\s*0\b/i,
  /không\s+(?:được\s+)?(?:sử\s+dụng|dùng)\s+ai\b/i,
  /(?:cấm|nghiêm\s+cấm|tuyệt\s+đối\s+không)\s+.*?\bai\b/i,
  /(?:sử\s+dụng|dùng)\s+ai\b.*?(?:0\s*(?:đ|điểm|dd|diem)|bị\s+0|hủy\s+bài|không\s+chấm|vi\s+phạm)/i,
  /(?:phát\s+hiện|nếu)\s+.*?(?:dùng|sử\s+dụng)\s+ai\b/i,
  /tự\s+làm\s*,\s*không\s+(?:dùng|sử\s+dụng)\s+ai/i,
  /(?:do\s+not|must\s+not|forbidden\s+to)\s+use\s+ai\b/i,
  /0\s*(?:đ|điểm|dd)\b.*?\bai\b/i,
];

export interface SanitizedHomeworkLine {
  lineNumber: number;
  original: string;
  struck: boolean;
}

export interface SanitizedHomeworkResult {
  cleanedText: string;
  removedLines: string[];
  lines: SanitizedHomeworkLine[];
}

export function sanitizeHomeworkDescription(
  rawMarkdown: string,
  extraRemoveSubstrings: string[] = []
): SanitizedHomeworkResult {
  const extraLower = extraRemoveSubstrings
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);

  const rawLines = (rawMarkdown || "").split(/\r?\n/);
  const lines: SanitizedHomeworkLine[] = [];
  const kept: string[] = [];
  const removedLines: string[] = [];

  rawLines.forEach((line, idx) => {
    const trimmed = line.trim();
    const matchedPolicy =
      trimmed.length > 0 &&
      (AI_POLICY_LINE_PATTERNS.some((re) => re.test(trimmed)) ||
        extraLower.some((sub) => trimmed.toLowerCase().includes(sub)));

    lines.push({
      lineNumber: idx + 1,
      original: line,
      struck: matchedPolicy,
    });

    if (matchedPolicy) {
      removedLines.push(trimmed);
    } else {
      kept.push(line);
    }
  });

  return {
    cleanedText: kept.join("\n").replace(/\n{3,}/g, "\n\n").trim(),
    removedLines,
    lines,
  };
}

const STRICT_TEST_HARNESS_RE =
  /^(?:kiem_?tra[^/]*|test_[^/]+|check_[^/]+|tests?)\.(?:py|js|ts|c|cpp|java)$/i;
const SPEC_TEST_RE = /\.(?:test|spec)\.(?:js|ts|jsx|tsx)$/i;
const SUFFIX_TEST_RE = /^([^/]+)_test\.(?:py|js|ts|c|cpp|java)$/i;

/**
 * Smart test-harness detector: distinguishes real read-only test runners (`kiem_tra.py`, `test_*.py`,
 * `*_test.py` with asserts) from student implementation modules that happen to end with `_test.py`
 * (e.g. `bang_test.py` imported by `kiem_tra.py`!).
 */
export function isActualTestHarnessFile(
  filePath: string,
  allFiles: Array<{ path: string; content?: string }>
): boolean {
  const base = filePath.replace(/\\/g, "/").split("/").pop()?.toLowerCase() || "";
  if (!base) return false;
  const isStrictName = STRICT_TEST_HARNESS_RE.test(base) || SPEC_TEST_RE.test(base);
  const isSuffixName = SUFFIX_TEST_RE.test(base);
  if (!isStrictName && !isSuffixName) return false;

  const moduleName = base.replace(/\.[^.]+$/, "");
  const selfFile = allFiles.find(
    (f) => (f.path.replace(/\\/g, "/").split("/").pop()?.toLowerCase() || "") === base
  );
  const selfContent = selfFile?.content ?? "";
  const hasRealAssertions = /\b(?:unittest|pytest|assert\s+|def\s+test_|LỖI:|FAIL|PASS|expect\(|describe\(|it\()\b/.test(
    selfContent
  );

  // Universal Rule 1: If a file has student TODO / NotImplementedError stubs and NO real test assertions -> STUDENT CODE!
  if (
    !hasRealAssertions &&
    /\b(?:TODO|NotImplementedError|viet\s+code|viết\s+code)\b/i.test(selfContent)
  ) {
    return false;
  }

  // Universal Rule 2: If another test harness (like kiem_tra.py) imports this module -> STUDENT CODE!
  const escapedMod = moduleName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const importRe = new RegExp(`\\b(?:import\\s+${escapedMod}|from\\s+${escapedMod}\\s+import)\\b`, "m");
  for (const other of allFiles) {
    const otherBase = other.path.replace(/\\/g, "/").split("/").pop()?.toLowerCase() || "";
    if (otherBase === base) continue;
    if ((STRICT_TEST_HARNESS_RE.test(otherBase) || SPEC_TEST_RE.test(otherBase)) && importRe.test(other.content ?? "")) {
      return false;
    }
  }

  if (isStrictName) return true;

  // For `*_test.*`: only lock if it actually has test assertions/runner markers (or no strict harness exists)
  if (selfContent.trim().length > 0) {
    return hasRealAssertions;
  }
  const hasStrictHarness = allFiles.some((f) => {
    const ob = f.path.replace(/\\/g, "/").split("/").pop()?.toLowerCase() || "";
    return ob !== base && (STRICT_TEST_HARNESS_RE.test(ob) || SPEC_TEST_RE.test(ob));
  });
  return !hasStrictHarness;
}

/**
 * Strict validator for analysis/report Markdown files (PHAN_TICH.md, BAO_CAO.md, etc.).
 * Rejects empty templates, shallow 2-line summaries, leftover placeholders, empty headings, or missing O(...) complexity.
 */
export function validateAnalysisMarkdown(
  content: string,
  templateContent?: string
): string[] {
  const issues: string[] = [];
  const trimmed = (content || "").trim();
  if (trimmed.length < 850) {
    issues.push(
      `Quá ngắn (${trimmed.length} ký tự, yêu cầu tối thiểu 850+ ký tự phân tích chi tiết đầy đủ từng mục)`
    );
  }
  if (/(?:\[điền|\(điền|\bTODO\b|<!--|viết\s+ở\s+đây|trình\s+bày\s+ở\s+đây|^\s*[-*]\s*\.\.\.\s*$)/im.test(trimmed)) {
    issues.push("Vẫn còn placeholder chưa điền ([điền...], TODO, <!-- ... -->, hoặc dấu ...)");
  }
  if (!/O\([^)]+\)/i.test(trimmed)) {
    issues.push("Thiếu phân tích độ phức tạp thời gian / không gian O(...)");
  }

  const parseSections = (md: string) => {
    const lines = md.split(/\r?\n/);
    const sections: Array<{ heading: string; level: number; bodyLen: number }> = [];
    let cur: { heading: string; level: number; bodyLines: string[] } | null = null;
    for (const line of lines) {
      const hm = line.match(/^(#{2,3})\s+(.+)$/);
      if (hm) {
        if (cur) {
          sections.push({
            heading: cur.heading,
            level: cur.level,
            bodyLen: cur.bodyLines.join(" ").replace(/\s+/g, " ").trim().length,
          });
        }
        cur = { heading: hm[2].trim(), level: hm[1].length, bodyLines: [] };
      } else if (cur) {
        const cleanLine = line.replace(/<!--[\s\S]*?-->/g, "").trim();
        if (cleanLine && !/^[-*_]{3,}$/.test(cleanLine)) {
          cur.bodyLines.push(cleanLine);
        }
      }
    }
    if (cur) {
      sections.push({
        heading: cur.heading,
        level: cur.level,
        bodyLen: cur.bodyLines.join(" ").replace(/\s+/g, " ").trim().length,
      });
    }
    return sections;
  };

  const outSections = parseSections(trimmed);
  for (let i = 0; i < outSections.length; i += 1) {
    const s = outSections[i];
    const next = outSections[i + 1];
    if (next && next.level > s.level) continue;
    if (s.bodyLen < 40) {
      issues.push(`Mục "${s.heading}" còn trống hoặc quá sơ sài (${s.bodyLen} ký tự)`);
    }
  }

  if (templateContent && templateContent.trim().length > 0) {
    const tplHeadings = parseSections(templateContent).map((s) => s.heading.toLowerCase());
    const lowerOut = trimmed.toLowerCase();
    for (const th of tplHeadings) {
      const words = th
        .replace(/^\d+\.\s*/, "")
        .split(/[^a-z0-9àáạảãâầấậẩẫăằắặẳẵèéẹẻẽêềếệểễìíịỉĩòóọỏõôồốộổỗơờớợởỡùúụủũưừứựửữỳýỵỷỹđ]+/i)
        .filter((w) => w.length >= 3);
      if (words.length === 0) continue;
      const hits = words.filter((w) => lowerOut.includes(w)).length;
      if (hits / words.length < 0.5) {
        issues.push(`Thiếu mục bắt buộc từ mẫu gốc: "${th}"`);
      }
    }
  }
  return issues;
}

/**
 * Strict validator for student code files (Python, C/C++, JS/TS, Java).
 * Catches TODOs, NotImplementedError, `pass`, `...` Ellipsis stubs, and trivial empty return stubs.
 */
export function detectIncompleteCodeStubs(filePath: string, content: string): string[] {
  const issues: string[] = [];
  if (!/\.(py|c|cpp|h|js|ts|java)$/i.test(filePath)) return issues;
  const text = content || "";
  if (text.trim().length < 15) {
    issues.push(`${filePath} gần như trống`);
    return issues;
  }
  if (/NotImplementedError/i.test(text)) {
    issues.push(`${filePath} vẫn còn raise NotImplementedError`);
  }
  if (/(?:#|\/\/)\s*(?:TODO|FIXME|viết\s+code|viet\s+code|hoàn\s+thiện|sinh\s+viên\s+tự|điền\s+code)\b/i.test(text)) {
    issues.push(`${filePath} vẫn còn chú thích TODO / chưa cài đặt`);
  }
  if (/\.py$/i.test(filePath)) {
    if (/^\s*pass\s*(?:#.*)?$/m.test(text)) {
      issues.push(`${filePath} vẫn còn thân hàm rỗng (pass)`);
    }
    if (/^\s*\.\.\.\s*(?:#.*)?$/m.test(text)) {
      issues.push(`${filePath} vẫn còn thân hàm rỗng (...)`);
    }
    const stubDefRe =
      /^[ \t]*def\s+([a-zA-Z0-9_]+)\s*\([^)]*\)\s*(?:->[^:]+)?:\s*\r?\n([ \t]+)(?:"""[\s\S]*?"""\s*\r?\n\2|'''[\s\S]*?'''\s*\r?\n\2)?return\s+(?:None|\[\]|\{\}|""|''|0|False)\s*(?:#.*)?(?:\r?\n(?=\S|\s*def\s|\s*class\s)|$)/gm;
    let sm: RegExpExecArray | null;
    while ((sm = stubDefRe.exec(text)) !== null) {
      issues.push(`${filePath} có hàm '${sm[1]}' mới chỉ trả về giá trị rỗng (stub)`);
    }
  }
  return issues;
}

export interface SolveHomeworkResult {
  suggestedRepoName: string;
  commitMessage: string;
  summary: string;
  files: Array<{ path: string; content: string }>;
  removedPolicyLines: string[];
  provider: AiProvider;
  usedModel: string;
  attemptedModels: ModelAttemptLog[];
  durationMs: number;
}

export async function solveHomeworkWithAi(
  config: AiConfig,
  params: {
    title: string;
    description: string;
    courseName?: string;
    sessionName?: string;
    sessionPosition?: number;
    starterFiles?: Array<{ path: string; content: string }>;
    existingRepoFiles?: Array<{ path: string; content: string }>;
    extraInstruction?: string;
    customStripLines?: string[];
    mode?: "solve" | "test-fix" | "review-fix";
  }
): Promise<SolveHomeworkResult> {
  const startedAt = Date.now();
  const provider: AiProvider = config.provider || "gemini";
  const plainDescription = /<(?:html|head|body|p|div|table|ul|ol|li|h[1-6]|strong|span|br)\b/i.test(
    params.description
  )
    ? params.description
      .replace(/<head[\s\S]*?<\/head>/gi, "")
      .replace(/<style[\s\S]*?<\/style>/gi, "")
      .replace(/<script[\s\S]*?<\/script>/gi, "")
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<\/(?:p|div|li|tr|h[1-6]|section|article|pre)>/gi, "\n")
      .replace(/<li[^>]*>/gi, "- ")
      .replace(/<[^>]+>/g, "")
      .replace(/&nbsp;/gi, " ")
      .replace(/&amp;/gi, "&")
      .replace(/&lt;/gi, "<")
      .replace(/&gt;/gi, ">")
      .replace(/&quot;/gi, '"')
      .replace(/&#39;|&apos;/gi, "'")
      .replace(/\n{3,}/g, "\n\n")
      .trim()
    : params.description;
  const sanitized = sanitizeHomeworkDescription(
    plainDescription,
    params.customStripLines ?? []
  );
  const isReviewFixMode = params.mode === "review-fix";
  const isTestFixMode = params.mode === "test-fix";

  // Also strip AI-0 / policy lines from any starter Markdown/README files before sending to AI!
  // If a file ALREADY exists in `existingRepoFiles`, DO NOT pass the empty starter copy (prevents AI overwriting user's code with starter template!)
  const existingPathSet = new Set(
    (params.existingRepoFiles ?? []).map((f) => f.path.trim().toLowerCase())
  );
  const extraRemovedLines: string[] = [...sanitized.removedLines];
  const starterSummary =
    params.starterFiles && params.starterFiles.length > 0
      ? params.starterFiles
        .filter((f) => !existingPathSet.has(f.path.trim().toLowerCase()))
        .map((f) => {
          const isMdOrTxt = /\.(md|txt)$/i.test(f.path);
          if (isMdOrTxt) {
            const s = sanitizeHomeworkDescription(f.content, params.customStripLines ?? []);
            for (const rl of s.removedLines) {
              if (!extraRemovedLines.includes(rl)) extraRemovedLines.push(rl);
            }
            return { path: f.path, content: s.cleanedText.slice(0, 10_000) };
          }
          return { path: f.path, content: f.content.slice(0, 10_000) };
        })
      : [];

  const hasExistingRepoFiles = Boolean(
    params.existingRepoFiles && params.existingRepoFiles.length > 0
  );

  // Use bulletproof plain-text delimiter format (ZERO JSON escaping errors on raw Python/regex/Markdown!)
  const systemPrompt = [
    "You are an expert Vietnamese university computer science student & software engineer.",
    isTestFixMode
      ? "SURGICAL TEST-FIX MODE: The existing student code FAILED automated tests in the read-only test file (e.g. kiem_tra.py). Your #1 job is to diagnose the EXACT root cause of EVERY failing test assertion and REWRITE the buggy code in the student files so 100% of tests PASS!"
      : hasExistingRepoFiles
        ? "INCREMENTAL CONTINUATION MODE: The user ALREADY has existing files in their GitHub repo/folder below. Your job is to READ those existing files AND the read-only test specification carefully and COMPLETE/FIX all required parts so 100% of tests PASS."
        : "Write a complete, clean, idiomatic, well-tested multi-file solution for the programming assignment below.",
    "Output MUST use this EXACT plain-text block format (NO JSON, NO outer markdown code fence around the whole response):",
    "REPO_NAME: <suggested GitHub repo name like KS25_IT301_Session22_TH01>",
    "COMMIT_MESSAGE: <short commit message>",
    "SUMMARY: <1-2 sentence Vietnamese summary of the exact bug fixes / changes made>",
    "===FILE: <relative/path.py>===",
    "<full updated file content>",
    "===END_FILE===",
    "",
    "CRITICAL RULES (STRICT ENFORCEMENT — 99.9% ACCURACY):",
    isTestFixMode
      ? "1. TEST-SPEC GROUND TRUTH (MANDATORY): Read EVERY failing test case and EVERY assertion/expected output string in READ-ONLY TEST SPECIFICATION (kiem_tra.py) below. Match EVERY exact Vietnamese string, separator (`|`), spacing, number format (e.g. `120.000đ` vs `120,000đ`), validation rule, ValueError condition, return type, and CLI input order CHARACTER-FOR-CHARACTER!"
      : isReviewFixMode
        ? "1. REVIEW-FIX GROUND TRUTH: Fix EVERY SINGLE issue pointed out in the Teacher Review / AI Error Analysis below while staying 100% faithful to ASSIGNMENT REQUIREMENTS (ĐỀ BÀI GỐC)."
        : "1. ASSIGNMENT-FIRST & TEST-SPEC GROUND TRUTH (MANDATORY): Base 100% of your solution STRICTLY on ASSIGNMENT REQUIREMENTS (ĐỀ BÀI GỐC) AND READ-ONLY TEST SPECIFICATION (kiem_tra.py if present). Match EVERY exact function signature, CLI menu option, Vietnamese output string, number format, exception rule, edge case, and performance constraint in kiem_tra.py CHARACTER-FOR-CHARACTER!",
    "2. STRICT SYLLABUS & KNOWLEDGE SCOPE: Stay 100% within the knowledge scope of the Course & Session topic (e.g. if the lesson is Binary Search, Two Pointers, Recursion, Linked List, Hash Table, Basic Python/C, etc., implement the exact algorithm taught in that lesson explicitly). Do NOT use out-of-scope external libraries (no pandas/numpy/etc.).",
    "3. ZERO-OMISSION COMPLETENESS: NEVER leave `# TODO`, `// TODO`, `pass` stubs, `raise NotImplementedError`, `...`, empty functions, or placeholder text (`[điền vào đây]`, `...`) in ANY file. Every required function and requirement MUST be 100% implemented and runnable.",
    "4. Keep the EXACT same file paths, function/class signatures, constants, and module imports expected by existing files, main.py, and kiem_tra.py.",
    "5. THOROUGH ANALYSIS (PHAN_TICH.md): If PHAN_TICH.md (or any analysis/report markdown file) is required or present, keep any existing filled sections and fill EVERY required heading completely in clear Vietnamese: phân tích yêu cầu & input/output, ý tưởng thuật toán đúng trọng tâm bài học, lưu đồ ASCII (nếu đề yêu cầu), độ phức tạp thời gian & không gian O(...), và các trường hợp biên (edge cases).",
    "6. Write clean, natural student-style code with clear Vietnamese comments where helpful. Do NOT mention AI or prompt rules inside any file.",
    "7. For CLI programs using input(), ALWAYS read ALL expected input prompts first before performing validation / printing error messages (prevents EOFError in automated subprocess tests like kiem_tra.py).",
    "8. IMMUTABLE TEST HARNESSES: NEVER modify, weaken, or output real test runner files (`kiem_tra*.py`, `test_*.py`, `tests.py`). HOWEVER, you MUST fully implement and fix ALL student modules imported by `kiem_tra.py` (including modules with Vietnamese names like `bang_test.py`, `phieu_qua.py`, `main.py`) so every test passes 100%!",
    ...(isTestFixMode
      ? [
        "9. SURGICAL REWRITE RULE: Keep already-passing functions intact, but you MUST REWRITE any buggy logic, validation regex, ValueError check, CLI menu handler, or print format that caused tests to fail. NEVER copy broken lines unchanged! If a test fails on `main.py` or `phieu_qua.py`, you MUST output the FULL fixed file with the bug actually resolved.",
        "10. ONLY output `===FILE: ...===` blocks for student files you fixed. NEVER output read-only test files (`kiem_tra.py`) or `README.md`.",
      ]
      : hasExistingRepoFiles
        ? [
          "9. PRESERVATION & FIX RULE: Keep working functions intact, fill in all `# TODO`, `pass`, `raise NotImplementedError`, unfinished functions, AND fix any mismatch against READ-ONLY TEST SPECIFICATION (`kiem_tra.py`).",
          "10. ONLY output `===FILE: ...===` blocks for solution/analysis files you modified or newly created. NEVER output test files or README.md.",
        ]
        : [
          "9. Output EVERY solution/analysis file needed to pass 100% of criteria between ===FILE: path=== and ===END_FILE=== markers.",
        ]),
  ].join("\n");

  const starterSection =
    starterSummary.length > 0
      ? "\n\n## STARTER FILES\n" +
      starterSummary
        .map((f) => `--- START ${f.path} ---\n${f.content}\n--- END ${f.path} ---`)
        .join("\n\n")
      : "";

  const allRepoInputForChecklist = [
    ...(params.existingRepoFiles ?? []),
    ...(params.starterFiles ?? []),
  ];

  // Put ALL read-only test harness files (e.g. kiem_tra.py) in their OWN top-priority untruncated section (up to 24KB)
  // so AI ALWAYS sees every single exact assertion, ValueError condition, and Vietnamese stdout string!
  let testSpecBudget = 24_000;
  const readOnlyTestFiles = allRepoInputForChecklist
    .filter((f) => f.path && isActualTestHarnessFile(f.path, allRepoInputForChecklist))
    .reduce<Array<{ path: string; content: string }>>((acc, f) => {
      const key = f.path.trim().toLowerCase();
      if (acc.some((x) => x.path.trim().toLowerCase() === key)) return acc;
      if (testSpecBudget <= 0) return acc;
      const slice = (f.content ?? "").slice(0, Math.min(20_000, testSpecBudget));
      testSpecBudget -= slice.length;
      acc.push({ path: f.path, content: slice });
      return acc;
    }, []);

  const testSpecSection =
    readOnlyTestFiles.length > 0
      ? "\n\n## READ-ONLY TEST SPECIFICATION (GROUND TRUTH — YOUR CODE MUST PASS 100% OF THESE EXACT ASSERTIONS & STDOUT STRINGS; DO NOT MODIFY THESE FILES)\n" +
      readOnlyTestFiles
        .map((f) => `--- READ-ONLY TEST ${f.path} ---\n${f.content}\n--- END ${f.path} ---`)
        .join("\n\n")
      : "";

  // Generous 36KB code-first budget for student editable files (excluding already-included read-only test harnesses & README.md)
  const testPathSetLower = new Set(readOnlyTestFiles.map((f) => f.path.trim().toLowerCase()));
  let existingBudget = 36_000;
  const sortedExisting = [...(params.existingRepoFiles ?? [])]
    .filter(
      (f) =>
        !/^readme\.md$/i.test(f.path.trim()) &&
        !testPathSetLower.has(f.path.trim().toLowerCase())
    )
    .sort((a, b) => {
      const aMd = /\.md$/i.test(a.path) ? 1 : 0;
      const bMd = /\.md$/i.test(b.path) ? 1 : 0;
      return aMd - bMd;
    });
  const compactExistingFiles = sortedExisting
    .map((f) => {
      if (existingBudget <= 0) return null;
      const slice = (f.content ?? "").slice(0, Math.min(14_000, existingBudget));
      existingBudget -= slice.length;
      return { path: f.path, content: slice };
    })
    .filter((f): f is { path: string; content: string } => Boolean(f));

  const existingRepoSection =
    testSpecSection +
    (compactExistingFiles.length > 0
      ? `\n\n## EXISTING STUDENT FILES (${isTestFixMode ? "FIX THE BUGS IN THESE FILES TO PASS 100% OF TESTS ABOVE" : "CONTEXT — COMPLETE & ALIGN WITH TEST SPECIFICATION ABOVE"})\n` +
      compactExistingFiles
        .map((f) => `--- EXISTING ${f.path} ---\n${f.content}\n--- END ${f.path} ---`)
        .join("\n\n")
      : "");

  const mandatoryEditableFiles = allRepoInputForChecklist
    .filter(
      (f) =>
        f.path &&
        !/^readme\.md$/i.test(f.path.trim()) &&
        !isActualTestHarnessFile(f.path, allRepoInputForChecklist)
    )
    .map((f) => {
      const isMd = /\.md$/i.test(f.path);
      const reasons = isMd
        ? validateAnalysisMarkdown(f.content)
        : detectIncompleteCodeStubs(f.path, f.content);
      return { path: f.path, isMd, needsWork: reasons.length > 0, reasons };
    });

  const checklistSection =
    mandatoryEditableFiles.length > 0
      ? "\n\n## MANDATORY EDITABLE FILES CHECKLIST (DO NOT SKIP ANY INCOMPLETE FILE!)\n" +
      mandatoryEditableFiles
        .map(
          (m) =>
            `- ${m.path} [${m.needsWork ? `CHƯA HOÀN THIỆN: ${m.reasons.join("; ")}` : "đã có code — kiểm tra & sửa lỗi nếu cần"}]`
        )
        .join("\n")
      : "";

  const userPrompt = [
    `Course: ${params.courseName ?? ""}`,
    `Session: S${params.sessionPosition ?? ""} · ${params.sessionName ?? ""}`,
    `Title: ${params.title}`,
    "",
    "## ASSIGNMENT REQUIREMENTS",
    sanitized.cleanedText,
    checklistSection,
    starterSection,
    existingRepoSection,
    params.extraInstruction?.trim()
      ? `\n## EXTRA INSTRUCTIONS\n${params.extraInstruction.trim()}`
      : "",
  ]
    .filter(Boolean)
    .join("\n");

  const hasAnalysisMd =
    /phan_tich\.md|bao_cao\.md/i.test(sanitized.cleanedText) ||
    mandatoryEditableFiles.some((m) => m.isMd);
  const isHardOrDeepProblem =
    config.fastMode === false ||
    params.mode === "test-fix" ||
    params.mode === "review-fix" ||
    mandatoryEditableFiles.length >= 2 ||
    hasAnalysisMd ||
    sanitized.cleanedText.length > 2200 ||
    /\b(?:EXCELLENT|HARD|KHÓ|NÂNG CAO|QUY HOẠCH ĐỘNG|DYNAMIC PROGRAMMING|ĐỒ THỊ|GRAPH|BACKTRACK|QUAY LUI|CÂY PHÂN ĐOẠN|SEGMENT TREE)\b/i.test(
      `${params.title} ${sanitized.cleanedText.slice(0, 600)}`
    ) ||
    Boolean(params.extraInstruction && /lỗi|fix|fail|nhận xét|sai/i.test(params.extraInstruction));

  const useFastHw = !isHardOrDeepProblem && config.fastMode !== false;

  const callRes = await callProviderJson(
    { ...config, fastMode: useFastHw, autoFallback: true },
    systemPrompt,
    userPrompt,
    isHardOrDeepProblem ? 30_000 : 24_000,
    { preferStrongerModel: isHardOrDeepProblem, plainTextMode: true, maxOutputTokens: 8192 }
  );

  const parseFilesFromRaw = (text: string): Array<{ path: string; content: string }> => {
    const parsed: Array<{ path: string; content: string }> = [];
    const seenPaths = new Set<string>();
    const cleanFilePath = (raw: string) =>
      raw
        .trim()
        .replace(/^["'`]+|["'`]+$/g, "")
        .replace(/\\/g, "/")
        .replace(/^\/+|\/+$/g, "");
    const unwrapFence = (content: string) => {
      const fenced = content.match(/^```[a-zA-Z0-9_-]*\r?\n([\s\S]*?)\r?\n```\s*$/);
      return fenced?.[1] !== undefined ? fenced[1] : content;
    };

    // 1. Primary exact ===FILE: ...=== ... ===END_FILE=== blocks
    const fileRegex = /===FILE:\s*([^\r\n=]+?)===\r?\n([\s\S]*?)\r?\n?===END_FILE===/gi;
    let m: RegExpExecArray | null;
    while ((m = fileRegex.exec(text)) !== null) {
      const filePath = cleanFilePath(m[1]);
      if (filePath && !seenPaths.has(filePath.toLowerCase())) {
        seenPaths.add(filePath.toLowerCase());
        parsed.push({ path: filePath, content: unwrapFence(m[2]) });
      }
    }

    // 2. Resilient fallback: recover any ===FILE: path=== block whose closing ===END_FILE=== was omitted/truncated
    const openRegex = /===FILE:\s*([^\r\n=]+?)===\r?\n/gi;
    const headers: Array<{ path: string; start: number; contentStart: number }> = [];
    let hm: RegExpExecArray | null;
    while ((hm = openRegex.exec(text)) !== null) {
      headers.push({
        path: cleanFilePath(hm[1]),
        start: hm.index,
        contentStart: hm.index + hm[0].length,
      });
    }
    for (let i = 0; i < headers.length; i += 1) {
      const h = headers[i];
      if (!h.path || seenPaths.has(h.path.toLowerCase())) continue;
      const nextStart = i + 1 < headers.length ? headers[i + 1].start : text.length;
      const rawSlice = text
        .slice(h.contentStart, nextStart)
        .replace(/\r?\n?===END_FILE===[\s\S]*$/i, "")
        .trimEnd();
      if (rawSlice.trim().length > 0) {
        seenPaths.add(h.path.toLowerCase());
        parsed.push({ path: h.path, content: unwrapFence(rawSlice) });
      }
    }
    return parsed;
  };

  const rawText = callRes.text;
  const repoMatch = rawText.match(/^REPO_NAME\s*:\s*(.+)$/im);
  const commitMatch = rawText.match(/^COMMIT_MESSAGE\s*:\s*(.+)$/im);
  const summaryMatch = rawText.match(/^SUMMARY\s*:\s*(.+)$/im);

  let files = parseFilesFromRaw(rawText);
  const allAttempts: ModelAttemptLog[] = [...callRes.attemptedModels];
  let finalUsedModel = callRes.usedModel;

  if (files.length === 0) {
    throw new Error(
      `AI (${callRes.usedModel}) không xuất đúng định dạng tệp ===FILE: ...===. Hãy thử bấm lại.`
    );
  }

  // Strict Programmatic Completeness Guard (runs up to 2 strong auto-completion passes with 8192 tokens!):
  // Guarantees ZERO unfinished code stubs AND ZERO short/empty sections in PHAN_TICH.md / analysis markdown!
  const needsPhanTich =
    /phan_tich\.md/i.test(sanitized.cleanedText) ||
    (params.existingRepoFiles ?? []).some((f) => /phan_tich\.md/i.test(f.path)) ||
    (params.starterFiles ?? []).some((f) => /phan_tich\.md/i.test(f.path));
  const allRepoInputFiles = [...(params.existingRepoFiles ?? []), ...(params.starterFiles ?? [])];
  const existingPhanTich = allRepoInputFiles.find((f) => /phan_tich\.md/i.test(f.path));

  const collectIncompleteReasons = (currentFiles: Array<{ path: string; content: string }>): string[] => {
    const reasons: string[] = [];
    const returnedPathSet = new Set(currentFiles.map((f) => f.path.trim().toLowerCase()));

    for (const f of currentFiles) {
      if (/\.(py|c|cpp|h|js|ts|java)$/i.test(f.path)) {
        reasons.push(...detectIncompleteCodeStubs(f.path, f.content));
      } else if (/phan_tich\.md|bao_cao\.md/i.test(f.path)) {
        const tpl = allRepoInputFiles.find(
          (ef) => ef.path.trim().toLowerCase() === f.path.trim().toLowerCase()
        )?.content;
        for (const mdErr of validateAnalysisMarkdown(f.content, tpl)) {
          reasons.push(`${f.path}: ${mdErr}`);
        }
      }
    }

    for (const ef of allRepoInputFiles) {
      const lp = ef.path.trim().toLowerCase();
      if (returnedPathSet.has(lp) || /^readme\.md$/i.test(lp)) continue;
      if (isActualTestHarnessFile(ef.path, allRepoInputFiles)) continue;
      if (/\.(py|c|cpp|h|js|ts|java)$/i.test(ef.path)) {
        const stubErrs = detectIncompleteCodeStubs(ef.path, ef.content);
        if (stubErrs.length > 0) {
          reasons.push(`Tệp bài làm ${ef.path} bị AI bỏ sót (${stubErrs.join("; ")}) — BẮT BUỘC hoàn thiện đầy đủ!`);
        }
      } else if (/phan_tich\.md|bao_cao\.md/i.test(ef.path)) {
        const mdErrs = validateAnalysisMarkdown(ef.content);
        if (mdErrs.length > 0) {
          reasons.push(`Tệp phân tích ${ef.path} bị AI bỏ sót (${mdErrs.join("; ")}) — BẮT BUỘC viết chi tiết đầy đủ mọi mục!`);
        }
      }
    }

    const hasPhanTichInOutput = currentFiles.some((f) => /phan_tich\.md/i.test(f.path));
    if (needsPhanTich && !hasPhanTichInOutput && !existingPhanTich) {
      reasons.push("PHAN_TICH.md bắt buộc phải có theo đề bài nhưng chưa được tạo (viết đầy đủ >= 1000 ký tự, có độ phức tạp O(...) và mọi mục phân tích)");
    }
    return reasons;
  };

  // Zero-Diff No-Op Guard: in test-fix / review-fix mode, detect if AI lazily returned IDENTICAL code (0 lines changed)!
  const existingByLowerPath = new Map(
    (params.existingRepoFiles ?? []).map((f) => [
      f.path.replace(/\\/g, "/").trim().toLowerCase(),
      (f.content ?? "").replace(/\r\n/g, "\n").trim(),
    ])
  );
  const countActuallyChangedCodeFiles = (currentFiles: Array<{ path: string; content: string }>) => {
    let changed = 0;
    for (const f of currentFiles) {
      if (isActualTestHarnessFile(f.path, allRepoInputForChecklist)) continue;
      if (/^readme\.md$/i.test(f.path.trim())) continue;
      const key = f.path.replace(/\\/g, "/").trim().toLowerCase();
      const prev = existingByLowerPath.get(key);
      const next = (f.content ?? "").replace(/\r\n/g, "\n").trim();
      if (prev === undefined || prev !== next) {
        changed += 1;
      }
    }
    return changed;
  };

  for (let pass = 1; pass <= 2; pass += 1) {
    const incompleteReasons = collectIncompleteReasons(files);
    if ((isTestFixMode || isReviewFixMode) && existingByLowerPath.size > 0 && countActuallyChangedCodeFiles(files) === 0) {
      incompleteReasons.unshift(
        "LẦN TRƯỚC AI TRẢ VỀ CODE Y HỆT BẢN LỖI (0 DÒNG THAY ĐỔI)! BẮT BUỘC phải sửa trực tiếp các dòng code/chuỗi output/điều kiện kiểm tra gây lỗi test trong READ-ONLY TEST SPECIFICATION!"
      );
    }
    if (incompleteReasons.length === 0) break;
    try {
      const fixPrompt = [
        userPrompt,
        "",
        "## CURRENT DRAFT FILES (INCOMPLETE — MUST FINISH 100% NOW)",
        ...files.map((f) => `--- DRAFT ${f.path} ---\n${f.content}\n--- END ${f.path} ---`),
        "",
        `## MANDATORY DEFECTS TO FIX IN PASS #${pass} (ZERO TOLERANCE):\n- ${incompleteReasons.join("\n- ")}`,
        "YÊU CẦU BẮT BUỘC:",
        "1. Xuất đầy đủ toàn bộ mã nguồn hoàn chỉnh (KHÔNG viết tắt, KHÔNG để pass / ... / TODO / NotImplementedError / hàm trả về rỗng) cho TẤT CẢ tệp bài làm bị lỗi hoặc bị bỏ sót ở trên.",
        "2. Với PHAN_TICH.md (hoặc file phân tích): viết cực kỳ đầy đủ, chi tiết từng mục (mỗi tiêu đề >= 2-4 câu/gạch đầu dòng rõ ràng, tổng >= 1000 ký tự, phân tích thuật toán, cấu trúc dữ liệu, độ phức tạp thời gian & không gian O(...), các trường hợp biên, và lưu đồ ASCII nếu đề yêu cầu).",
        "3. Xuất đúng định dạng ===FILE: path=== ... ===END_FILE===.",
      ].join("\n");

      const fixRes = await callProviderJson(
        { ...config, fastMode: false, autoFallback: true },
        systemPrompt,
        fixPrompt,
        28_000,
        { preferStrongerModel: true, plainTextMode: true, maxOutputTokens: 8192 }
      );
      allAttempts.push(...fixRes.attemptedModels);
      finalUsedModel = fixRes.usedModel;
      const fixedFiles = parseFilesFromRaw(fixRes.text);
      if (fixedFiles.length > 0) {
        const merged = new Map(files.map((f) => [f.path.trim().toLowerCase(), f]));
        for (const ff of fixedFiles) {
          merged.set(ff.path.trim().toLowerCase(), ff);
        }
        files = Array.from(merged.values());
      } else {
        break;
      }
    } catch {
      break;
    }
  }

  // Server-side defense-in-depth: NEVER allow AI to overwrite/modify real test harness files,
  // while ALWAYS allowing edits to student modules like `bang_test.py` imported by `kiem_tra.py`!
  const allInputFiles = [...(params.existingRepoFiles ?? []), ...(params.starterFiles ?? [])];
  const protectedTestPaths = new Set(
    allInputFiles
      .filter((f) => isActualTestHarnessFile(f.path, allInputFiles))
      .map((f) => f.path.trim().toLowerCase())
  );
  if (protectedTestPaths.size > 0) {
    files = files.filter((f) => !protectedTestPaths.has(f.path.trim().toLowerCase()));
  }

  const fallbackRepo = `LMS_S${params.sessionPosition ?? "0"}_HW`;
  const suggestedRepoName =
    repoMatch?.[1]?.trim()
      ? repoMatch[1]
        .trim()
        .replace(/[^a-zA-Z0-9._-]+/g, "_")
        .replace(/^_+|_+$/g, "")
      : fallbackRepo;

  return {
    suggestedRepoName,
    commitMessage: commitMatch?.[1]?.trim() || `Complete ${params.title}`,
    summary: summaryMatch?.[1]?.trim() || `Đã sinh ${files.length} tệp bài làm hoàn chỉnh.`,
    files,
    removedPolicyLines: extraRemovedLines,
    provider,
    usedModel: finalUsedModel,
    attemptedModels: allAttempts,
    durationMs: Date.now() - startedAt,
  };
}

export interface ReviewIssueFinding {
  file: string;
  lineStart: number;
  lineEnd: number;
  severity: "error" | "warning" | "suggestion";
  codeSnippet: string;
  reason: string;
  suggestedFix: string;
}

export interface AnalyzeReviewResult {
  summary: string;
  rootCause: string;
  issues: ReviewIssueFinding[];
  provider: AiProvider;
  usedModel: string;
  durationMs: number;
}

export async function analyzeTeacherReviewWithAi(
  config: AiConfig,
  params: {
    title: string;
    description?: string;
    teacherFeedback: string;
    statusLabel?: string;
    courseName?: string;
    sessionName?: string;
    codeFiles: Array<{ path: string; content: string }>;
  }
): Promise<AnalyzeReviewResult> {
  const startedAt = Date.now();
  const provider = config.provider;

  const numberedCodeBlock =
    params.codeFiles.length > 0
      ? params.codeFiles
        .filter((f) => f.content.trim().length > 0)
        .slice(0, 12)
        .map((f) => {
          const lines = f.content.replace(/\r\n/g, "\n").split("\n").slice(0, 400);
          const numbered = lines.map((ln, idx) => `L${idx + 1}: ${ln}`).join("\n");
          return `--- FILE: ${f.path} ---\n${numbered}\n--- END ${f.path} ---`;
        })
        .join("\n\n")
      : "(Chưa có code đính kèm — hãy phân tích dựa trên nhận xét giảng viên và đề bài để chỉ ra lỗi thường gặp và hướng sửa cụ thể.)";

  const sanitizedDesc = params.description
    ? sanitizeHomeworkDescription(params.description).cleanedText.slice(0, 3500)
    : "";

  const systemPrompt = [
    "Bạn là giảng viên lập trình giàu kinh nghiệm, chuyên phân tích bài làm bị đánh chưa hoàn thành / có nhận xét cần sửa.",
    "BẮT BUỘC NGÔN NGỮ: Toàn bộ các trường `summary`, `rootCause`, `reason`, `suggestedFix` PHẢI viết bằng TIẾNG VIỆT có dấu rõ ràng (tuyệt đối KHÔNG viết tiếng Anh, chỉ giữ nguyên tên file/hàm/biến trong code).",
    "Chỉ trả về JSON hợp lệ duy nhất đúng cấu trúc sau (không bọc ```json):",
    `{
  "summary": "Tóm tắt 1-2 câu bằng tiếng Việt vì sao bài chưa đạt",
  "rootCause": "Nguyên nhân gốc ngắn gọn bằng tiếng Việt",
  "issues": [
    {
      "file": "tên file chính xác",
      "lineStart": 12,
      "lineEnd": 15,
      "severity": "error",
      "codeSnippet": "đoạn code sai hoặc mục còn thiếu",
      "reason": "Giải thích rõ bằng tiếng Việt tại sao sai so với nhận xét giảng viên & đề bài",
      "suggestedFix": "Cách sửa cụ thể bằng tiếng Việt"
    }
  ]
}`,
    "Quy tắc:",
    "- Ghi đúng số dòng theo tiền tố L1:, L2:, ...",
    "- `severity` là một trong: \"error\", \"warning\", \"suggestion\".",
    "- Tách riêng từng file thiếu / file nộp nhầm / lỗi logic (3–12 mục), xếp lỗi nghiêm trọng lên đầu.",
    "- TUYỆT ĐỐI không gợi ý sửa hoặc xóa file test đã khóa (test_*.*, *_test.*, kiem_tra*.*).",
  ].join("\n");

  const userPrompt = [
    params.courseName ? `Khóa học: ${params.courseName}` : "",
    params.sessionName ? `Buổi học: ${params.sessionName}` : "",
    `Bài tập: ${params.title}`,
    params.statusLabel ? `Trạng thái chấm: ${params.statusLabel}` : "",
    "",
    "## NHẬN XÉT CỦA GIẢNG VIÊN:",
    params.teacherFeedback.trim(),
    sanitizedDesc ? `\n## TÓM TẮT ĐỀ BÀI:\n${sanitizedDesc}` : "",
    "",
    "## CODE HIỆN TẠI (ĐÃ ĐÁNH SỐ DÒNG):",
    numberedCodeBlock,
  ]
    .filter(Boolean)
    .join("\n");

  const expectIssues =
    /fail|chưa hoàn thành|cần sửa|lỗi|không đạt|0\/|thiếu|sai|reject|incomplete/i.test(
      `${params.statusLabel || ""} ${params.teacherFeedback}`
    );

  const runOnce = async (preferStronger: boolean) => {
    const callRes = await callProviderJson(
      { ...config, fastMode: !preferStronger },
      systemPrompt,
      userPrompt,
      16_000,
      { preferStrongerModel: preferStronger, maxOutputTokens: 2600 }
    );
    const parsed = JSON.parse(extractJsonText(callRes.text)) as Record<string, unknown>;
    const rawIssues = Array.isArray(parsed.issues) ? parsed.issues : [];
    const issues: ReviewIssueFinding[] = rawIssues
      .filter((x): x is Record<string, unknown> => Boolean(x && typeof x === "object"))
      .slice(0, 15)
      .map((it) => {
        const sev = String(it.severity ?? "error").toLowerCase();
        const severity: ReviewIssueFinding["severity"] =
          sev === "warning" ? "warning" : sev === "suggestion" ? "suggestion" : "error";
        const lineStart = Math.max(1, Number(it.lineStart) || 1);
        const lineEnd = Math.max(lineStart, Number(it.lineEnd) || lineStart);
        return {
          file: String(it.file ?? "code").trim(),
          lineStart,
          lineEnd,
          severity,
          codeSnippet: String(it.codeSnippet ?? "").trim().slice(0, 400),
          reason: String(it.reason ?? "").trim(),
          suggestedFix: String(it.suggestedFix ?? "").trim(),
        };
      })
      .filter((it) => Boolean(it.reason || it.suggestedFix));
    return { parsed, issues, usedModel: callRes.usedModel };
  };

  let out: { parsed: Record<string, unknown>; issues: ReviewIssueFinding[]; usedModel: string };
  try {
    out = await runOnce(config.fastMode === false);
    if (out.issues.length === 0 && expectIssues) {
      out = await runOnce(true);
    }
  } catch {
    out = await runOnce(true);
  }

  return {
    summary: String(out.parsed.summary ?? "Đã hoàn tất phân tích nhận xét giảng viên.").trim(),
    rootCause: String(out.parsed.rootCause ?? "").trim(),
    issues: out.issues,
    provider,
    usedModel: out.usedModel,
    durationMs: Date.now() - startedAt,
  };
}

const githubModelsTokenCooldown = new Map<string, { until: number; reason: string }>();

const GITHUB_MODELS_URL = "https://models.github.ai/inference/chat/completions";
const GITHUB_MODELS_DEFAULT = "openai/gpt-4o-mini";

/** Trim accidental overlap where the AI repeats the end of prefix at the start of completion */
function stripCompletionOverlap(prefix: string, completion: string): string {
  if (!completion) return "";
  const tail = prefix.slice(-120);
  if (!tail) return completion;

  // Exact line-tail overlap (e.g. prefix ends with `def tinh_`, AI returns `def tinh_tong():`)
  const lastLine = tail.split(/\r?\n/).pop() || "";
  if (lastLine.trim().length > 0 && completion.startsWith(lastLine)) {
    return completion.slice(lastLine.length);
  }
  const maxCheck = Math.min(lastLine.length, completion.length, 64);
  for (let len = maxCheck; len >= 3; len -= 1) {
    if (lastLine.endsWith(completion.slice(0, len))) {
      return completion.slice(len);
    }
  }
  return completion;
}

async function callGithubModelsJson(
  githubToken: string,
  systemPrompt: string,
  userPrompt: string,
  timeoutMs = 7_500,
  bypassCooldown = false
): Promise<{ text: string; usedModel: string }> {
  const token = githubToken.trim();
  if (!token) throw new Error("Chưa có GitHub Copilot / Models Token.");

  const tokenKey = token.slice(-16);
  if (!bypassCooldown) {
    const cd = githubModelsTokenCooldown.get(tokenKey);
    if (cd && cd.until > Date.now()) {
      throw new Error(cd.reason);
    }
  }

  const res = await fetch(GITHUB_MODELS_URL, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
    },
    body: JSON.stringify({
      model: GITHUB_MODELS_DEFAULT,
      temperature: 0.12,
      max_tokens: 360,
      response_format: { type: "json_object" },
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: userPrompt },
      ],
    }),
    signal: AbortSignal.timeout(timeoutMs),
  });

  const rawText = await res.text().catch(() => "");
  if (!res.ok) {
    let reason = `GitHub Models HTTP ${res.status}`;
    if (res.status === 401 || res.status === 403) {
      reason =
        "GitHub Token chưa có quyền GitHub Models (models:read) hoặc dịch vụ đã ngừng hỗ trợ.";
    } else if (res.status === 429) {
      reason = "GitHub Models tạm hết lượt (429 rate limit).";
    } else if (rawText) {
      reason = `GitHub Models HTTP ${res.status}: ${rawText.slice(0, 140)}`;
    }
    githubModelsTokenCooldown.set(tokenKey, {
      until: Date.now() + 5 * 60_000,
      reason,
    });
    throw new Error(reason);
  }

  let data: { choices?: Array<{ message?: { content?: string } }> } | null = null;
  try {
    data = JSON.parse(rawText) as { choices?: Array<{ message?: { content?: string } }> };
  } catch {
    const retiredMsg =
      "GitHub Models (models.github.ai) đã ngừng hoạt động từ 30/07/2026 (trả về plain text 'OK'). Hãy dùng Gemini Key, ChatGPT Key hoặc Groq Key ở Cài Đặt mục 3 để gợi ý code!";
    githubModelsTokenCooldown.set(tokenKey, {
      until: Date.now() + 30 * 60_000,
      reason: retiredMsg,
    });
    throw new Error(retiredMsg);
  }

  const text = data?.choices?.[0]?.message?.content ?? "";
  if (!text.trim()) {
    throw new Error("GitHub Models trả về nội dung rỗng.");
  }
  githubModelsTokenCooldown.delete(tokenKey);
  return { text, usedModel: "github/gpt-4o-mini" };
}

export async function testGithubCopilotToken(githubToken: string): Promise<{
  ok: boolean;
  usedModel?: string;
  durationMs: number;
  error?: string;
}> {
  const startedAt = Date.now();
  try {
    const res = await callGithubModelsJson(
      githubToken,
      'Return ONLY JSON: {"ok": true}',
      "ping",
      8_000,
      true
    );
    return {
      ok: true,
      usedModel: res.usedModel,
      durationMs: Date.now() - startedAt,
    };
  } catch (err) {
    return {
      ok: false,
      durationMs: Date.now() - startedAt,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

const INLINE_COMPLETION_CACHE = new Map<
  string,
  { completion: string; usedModel: string; expiresAt: number }
>();

function setInlineCache(key: string, completion: string, usedModel: string) {
  if (INLINE_COMPLETION_CACHE.size >= 160) {
    const oldestKey = INLINE_COMPLETION_CACHE.keys().next().value;
    if (oldestKey) INLINE_COMPLETION_CACHE.delete(oldestKey);
  }
  INLINE_COMPLETION_CACHE.set(key, {
    completion,
    usedModel,
    expiresAt: Date.now() + 5 * 60_000,
  });
}

export async function completeCodeWithAi(
  config: AiConfig | null | undefined,
  params: {
    filePath: string;
    language: string;
    prefix: string;
    suffix: string;
    homeworkHint?: string;
    githubToken?: string;
    engine?: "auto" | "github" | "ai";
    signal?: AbortSignal;
  }
): Promise<{
  completion: string;
  usedModel: string;
  durationMs: number;
  cached?: boolean;
  fallbackNote?: string;
}> {
  const startedAt = Date.now();
  // Ultra-slim FIM context (~650 prefix + ~140 suffix) for lowest possible TTFT
  const prefixTrim = (params.prefix || "").slice(-650);
  const suffixTrim = (params.suffix || "").slice(0, 140);
  const hintTrim = (params.homeworkHint || "").trim().slice(0, 220);
  const lastPrefixLine = prefixTrim.split(/\r?\n/).pop() || "";
  const isAtCommentEnd =
    /^\s*(?:#|\/\/|--|\/\*|\*)\s*\S+/.test(lastPrefixLine) &&
    !prefixTrim.endsWith("\n");

  const engine = params.engine || "ai";
  const cacheKey = `${engine}|${config?.provider ?? ""}|${config?.model ?? ""}|${params.language}|${prefixTrim.slice(-200)}|${suffixTrim.slice(0, 60)}|${hintTrim.slice(0, 60)}`;
  const cached = INLINE_COMPLETION_CACHE.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return {
      completion: cached.completion,
      usedModel: `${cached.usedModel} (cache)`,
      durationMs: Date.now() - startedAt,
      cached: true,
    };
  }

  // PLAIN TEXT mode (NO JSON wrapper!) -> faster token decode & zero JSON parsing errors
  const systemPrompt = [
    "Fast inline code autocomplete (GitHub Copilot style).",
    "Output ONLY raw code to insert at <CURSOR>. No JSON, no markdown fences, no explanation.",
    "Never repeat text from <PREFIX> or <SUFFIX>.",
    "Understand Vietnamese comments/identifiers (e.g., '# hàm tính tổng', '// kiểm tra nguyên tố') and output clean runnable code.",
    isAtCommentEnd
      ? "Cursor is at end of a comment line: begin output with newline '\\n' then the code."
      : "Match indentation at <CURSOR>.",
    "Max 10 concise lines.",
  ].join(" ");

  const userPrompt = [
    `Lang:${params.language}|File:${params.filePath}`,
    hintTrim ? `Task:${hintTrim}` : "",
    `<PREFIX>${prefixTrim}<CURSOR>${suffixTrim}</SUFFIX>`,
  ]
    .filter(Boolean)
    .join("\n");

  const ghToken = (params.githubToken || "").trim();
  const hasAiKey = Boolean(
    config &&
    config.provider &&
    (config.provider === "ollama" || (config.apiKey && config.apiKey.trim()))
  );

  let callRes: { text: string; usedModel: string } | null = null;
  let fallbackNote: string | undefined;

  if (ghToken && (engine === "github" || (engine === "auto" && !hasAiKey))) {
    try {
      callRes = await callGithubModelsJson(
        ghToken,
        'Return ONLY JSON: {"completion":"..."}',
        userPrompt,
        6_000
      );
    } catch (ghErr) {
      const msg = ghErr instanceof Error ? ghErr.message : String(ghErr);
      if (engine === "github" || !hasAiKey) {
        throw new Error(msg);
      }
      fallbackNote = "GitHub Models đã ngừng (30/07/2026) → dùng AI Key";
    }
  }

  if (!callRes) {
    if (!hasAiKey && !hasServerDefaultAi()) {
      throw new Error(
        "Chưa có AI API Key (Gemini / ChatGPT / Groq / Cerebras) để gợi ý code."
      );
    }
    const effectiveCfg: AiConfig =
      config && config.provider
        ? { ...config, fastMode: true }
        : { provider: "openai", apiKey: "", baseUrl: "", model: "auto-fastest", fastMode: true };
    const aiRes = await callProviderJson(
      effectiveCfg,
      systemPrompt,
      userPrompt,
      6_500,
      {
        preferStrongerModel: false,
        plainTextMode: true,
        maxOutputTokens: 110,
        signal: params.signal,
      }
    );
    callRes = { text: aiRes.text, usedModel: aiRes.usedModel };
  }

  let completion = callRes.text;
  // If GitHub Models returned JSON, unwrap it
  if (completion.trim().startsWith("{") && completion.includes('"completion"')) {
    try {
      const parsed = JSON.parse(extractJsonText(completion)) as Record<string, unknown>;
      if (typeof parsed.completion === "string") completion = parsed.completion;
    } catch {
      // keep raw
    }
  }

  // Strip accidental markdown fences & accidental prefix duplication
  completion = completion.replace(/^```[a-zA-Z0-9_-]*\r?\n/, "").replace(/\r?\n```$/, "");
  // Keep leading newline when completing right after a comment line
  if (isAtCommentEnd && completion.trim() && !completion.startsWith("\n")) {
    completion = `\n${completion}`;
  }
  completion = stripCompletionOverlap(prefixTrim, completion);

  if (completion.trim()) {
    setInlineCache(cacheKey, completion, callRes.usedModel);
  }

  return {
    completion,
    usedModel: callRes.usedModel,
    durationMs: Date.now() - startedAt,
    fallbackNote,
  };
}

export async function inlineEditCodeWithAi(
  config: AiConfig | null | undefined,
  params: {
    filePath: string;
    language: string;
    selectedCode: string;
    instruction: string;
    surroundingContext?: string;
    githubToken?: string;
    engine?: "auto" | "github" | "ai";
  }
): Promise<{
  replacement: string;
  note: string;
  usedModel: string;
  durationMs: number;
}> {
  const startedAt = Date.now();
  const systemPrompt = [
    "You are a precise inline code editor assistant (like VS Code Ctrl+I).",
    "Return ONLY valid JSON: {\"replacement\": \"...\", \"note\": \"short Vietnamese summary\"}.",
    "Rules:",
    "- Modify ONLY the provided <SELECTION> according to <INSTRUCTION>.",
    "- Preserve original indentation level of <SELECTION>.",
    "- No markdown fences inside `replacement`.",
  ].join("\n");

  const userPrompt = [
    `File: ${params.filePath} (${params.language})`,
    `<INSTRUCTION>\n${params.instruction.trim()}\n</INSTRUCTION>`,
    params.surroundingContext
      ? `<CONTEXT>\n${params.surroundingContext.slice(0, 3500)}\n</CONTEXT>`
      : "",
    `<SELECTION>\n${params.selectedCode}\n</SELECTION>`,
  ]
    .filter(Boolean)
    .join("\n\n");

  const engine = params.engine || "ai";
  const ghToken = (params.githubToken || "").trim();
  const hasAiKey = Boolean(
    config &&
    config.provider &&
    (config.provider === "ollama" || (config.apiKey && config.apiKey.trim()))
  );

  let callRes: { text: string; usedModel: string } | null = null;
  if (ghToken && (engine === "github" || (engine === "auto" && !hasAiKey))) {
    try {
      callRes = await callGithubModelsJson(ghToken, systemPrompt, userPrompt, 12_000);
    } catch (ghErr) {
      if (engine === "github" || !hasAiKey) {
        throw ghErr;
      }
    }
  }

  if (!callRes) {
    if (!hasAiKey && !hasServerDefaultAi()) {
      throw new Error("Chưa có AI API Key hoặc GitHub Token (models:read).");
    }
    const effectiveCfg: AiConfig =
      config && config.provider
        ? { ...config, fastMode: config.fastMode !== false }
        : { provider: "openai", apiKey: "", baseUrl: "", model: "auto-fastest", fastMode: true };
    const aiRes = await callProviderJson(
      effectiveCfg,
      systemPrompt,
      userPrompt,
      18_000,
      { preferStrongerModel: false }
    );
    callRes = { text: aiRes.text, usedModel: aiRes.usedModel };
  }

  let replacement = params.selectedCode;
  let note = "Đã cập nhật đoạn code.";
  try {
    const parsed = JSON.parse(extractJsonText(callRes.text)) as Record<string, unknown>;
    if (typeof parsed.replacement === "string") {
      replacement = parsed.replacement
        .replace(/^```[a-zA-Z0-9_-]*\r?\n/, "")
        .replace(/\r?\n```$/, "");
    }
    if (typeof parsed.note === "string" && parsed.note.trim()) {
      note = parsed.note.trim();
    }
  } catch {
    throw new Error("AI trả về định dạng không hợp lệ khi sửa đoạn code.");
  }

  return {
    replacement,
    note,
    usedModel: callRes.usedModel,
    durationMs: Date.now() - startedAt,
  };
}
