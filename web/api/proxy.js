import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { handleDirectPttc1Route } from "./pttc1Direct.js";

export const config = {
  api: {
    bodyParser: false,
  },
};

const WARM_COOLDOWN = new Map(); // persists across warm Vercel Serverless invocations

// Default backend-only AI Provider: Cloudflare Workers AI via AI Gateway
// API token MUST ONLY live in server env (`process.env.CF_API_TOKEN`) — NEVER sent to browser!
const CF_DEFAULT_GATEWAY_URL = (
  process.env.CF_AI_GATEWAY_URL ||
  "https://gateway.ai.cloudflare.com/v1/10f96495917fac5da3c11eedbfb26fab/my-ai/workers-ai/v1/chat/completions"
).trim();
const CF_DEFAULT_MODEL = (
  process.env.CF_AI_MODEL || "@cf/qwen/qwen3-30b-a3b-fp8"
).trim();
const CF_DEFAULT_TIMEOUT_MS = 30_000;
const CF_FIRST_TOKEN_TIMEOUT_MS = 10_000;
const DEFAULT_AI_LIMIT_MSG =
  "AI mặc định và các cấu hình dự phòng hiện tại đều đang quá tải, hết hạn mức hoặc quá thời gian (30s). Vui lòng vào Cài đặt AI để bổ sung API Key khác.";

function getCloudflareApiToken() {
  return String(process.env.CF_API_TOKEN || "").trim();
}

/**
 * Calls Cloudflare Workers AI via AI Gateway with:
 * - SSE streaming (`stream: true`) for fastest TTFT
 * - 10s first-token timeout (fast failover if endpoint stalls) + 30s total timeout
 * - Deterministic `temperature: 0` & stable prompts for high AI Gateway cache-hit rate
 * - Zero pre-ping / extra roundtrips; reuses keep-alive HTTP pool
 */
async function callCloudflareDefaultAi(systemPrompt, userPrompt, opts = {}) {
  const token = getCloudflareApiToken();
  if (!token) {
    const err = new Error(DEFAULT_AI_LIMIT_MSG);
    err.defaultAiUnavailable = true;
    err.httpStatus = 503;
    throw err;
  }
  const maxTokens = opts.maxTokens || 1536;
  const isJson = Boolean(opts.isJson);
  const startedAt = Date.now();
  let ttftMs = 0;
  let cacheHit = false;
  const controller = new AbortController();
  const totalTimer = setTimeout(() => controller.abort(new Error("timeout_30s")), CF_DEFAULT_TIMEOUT_MS);
  let firstTokenTimer = setTimeout(
    () => controller.abort(new Error("first_token_timeout_10s")),
    CF_FIRST_TOKEN_TIMEOUT_MS
  );

  try {
    const r = await fetch(CF_DEFAULT_GATEWAY_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
        Connection: "keep-alive",
      },
      body: JSON.stringify({
        model: CF_DEFAULT_MODEL,
        temperature: 0,
        max_tokens: maxTokens,
        stream: true,
        ...(isJson ? { response_format: { type: "json_object" } } : {}),
        messages: [
          ...(systemPrompt ? [{ role: "system", content: systemPrompt }] : []),
          { role: "user", content: userPrompt },
        ],
      }),
      signal: controller.signal,
    });

    cacheHit =
      String(r.headers.get("cf-aig-cache-status") || r.headers.get("cf-cache-status") || "")
        .toUpperCase() === "HIT";

    if (!r.ok) {
      clearTimeout(firstTokenTimer);
      clearTimeout(totalTimer);
      const d = await r.json().catch(() => null);
      const rawMsg = String(d?.error?.message || d?.errors?.[0]?.message || d?.message || `HTTP ${r.status}`);
      const isLimitOrServer =
        r.status === 429 ||
        r.status >= 500 ||
        /rate|limit|quota|neuron|exceeded|too many|capacity|overload|timeout/i.test(rawMsg);
      const err = new Error(isLimitOrServer ? DEFAULT_AI_LIMIT_MSG : rawMsg);
      err.defaultAiUnavailable = true;
      err.httpStatus = r.status === 429 ? 429 : 503;
      throw err;
    }

    let text = "";
    const contentType = String(r.headers.get("content-type") || "").toLowerCase();
    if (contentType.includes("text/event-stream") && r.body) {
      const reader = r.body.getReader();
      const dec = new TextDecoder();
      let buf = "";
      let gotFirstToken = false;
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        if (!gotFirstToken && value && value.length > 0) {
          gotFirstToken = true;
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
          if (!payload || payload === "[DONE]") continue;
          try {
            const j = JSON.parse(payload);
            const delta = j?.choices?.[0]?.delta?.content ?? j?.response;
            if (typeof delta === "string") text += delta;
          } catch {
            // ignore partial JSON chunk
          }
        }
      }
    } else {
      ttftMs = Date.now() - startedAt;
      clearTimeout(firstTokenTimer);
      const d = await r.json().catch(() => null);
      text = String(d?.choices?.[0]?.message?.content || d?.result?.response || "");
    }

    clearTimeout(firstTokenTimer);
    clearTimeout(totalTimer);
    const totalMs = Date.now() - startedAt;
    if (!ttftMs) ttftMs = totalMs;
    text = text.trim();
    if (!text) {
      const err = new Error(DEFAULT_AI_LIMIT_MSG);
      err.defaultAiUnavailable = true;
      err.httpStatus = 503;
      throw err;
    }
    const telemetry = {
      provider_used: "Cloudflare",
      model: CF_DEFAULT_MODEL,
      ttft_ms: ttftMs,
      total_ms: totalMs,
      cache_hit: cacheHit,
    };
    console.info("[ai-telemetry]", JSON.stringify(telemetry));
    return {
      text,
      usedModel: `Cloudflare (Mặc định) · ${CF_DEFAULT_MODEL}`,
      providerLabel: "Cloudflare",
      telemetry,
    };
  } catch (err) {
    clearTimeout(firstTokenTimer);
    clearTimeout(totalTimer);
    if (err && err.defaultAiUnavailable) throw err;
    const wrapped = new Error(DEFAULT_AI_LIMIT_MSG);
    wrapped.defaultAiUnavailable = true;
    wrapped.httpStatus = 503;
    throw wrapped;
  }
}

function shouldTryCloudflareFirst(aiConfig) {
  if (!getCloudflareApiToken()) return false;
  if (!aiConfig) return true;
  if (aiConfig.preferDefaultAi === true) return true;
  if (aiConfig.preferDefaultAi === false) return false;
  // Default for new users (unset): try Cloudflare first when no personal key is saved
  const hasPersonal =
    aiConfig.provider === "ollama" ||
    Boolean(String(aiConfig.apiKey || "").trim()) ||
    (Array.isArray(aiConfig.fallbackProviders) &&
      aiConfig.fallbackProviders.some((fb) => fb && String(fb.apiKey || "").trim()));
  return !hasPersonal;
}

function formatFallbackProviderLabel(cand) {
  const key = String(cand?.apiKey || "").trim();
  const base = String(cand?.baseUrl || "").toLowerCase();
  if (key.startsWith("gsk_") || base.includes("api.groq.com")) return "Groq";
  if (key.startsWith("csk-") || key.startsWith("csk_") || base.includes("api.cerebras.ai")) return "Cerebras";
  if (key.startsWith("xai-") || base.includes("api.x.ai")) return "Grok";
  if (cand?.provider === "gemini" || key.startsWith("AIza")) return "Gemini";
  return "OpenAI";
}

function isFastLowLatencyCandidate(cand) {
  const key = String(cand?.apiKey || "").trim();
  const base = String(cand?.baseUrl || "").toLowerCase();
  return (
    key.startsWith("csk-") ||
    key.startsWith("csk_") ||
    base.includes("api.cerebras.ai") ||
    key.startsWith("gsk_") ||
    base.includes("api.groq.com")
  );
}

function isValidCandidateKey(cand) {
  if (!cand || !cand.provider || cand.provider === "ollama") return false;
  const key = String(cand.apiKey || "").split(/[\r\n,;]+/)[0]?.trim() || "";
  if (!key) return false;
  const base = String(cand.baseUrl || "").trim().toLowerCase().replace(/\/+$/, "");
  const isDefaultOpenAi = !base || base === "https://api.openai.com/v1";
  if (isDefaultOpenAi && cand.provider !== "gemini") {
    return (
      key.startsWith("sk-") ||
      key.startsWith("gsk_") ||
      key.startsWith("csk-") ||
      key.startsWith("csk_") ||
      key.startsWith("xai-") ||
      key.startsWith("AIza")
    );
  }
  return true;
}

function sendDefaultAiLimitError(res, err) {
  const status = err && typeof err.httpStatus === "number" ? err.httpStatus : 503;
  res.setHeader("Cache-Control", "no-store, private");
  res.status(status).json({
    ok: false,
    defaultAiUnavailable: true,
    code: "DEFAULT_AI_LIMIT",
    error: (err && err.message) || DEFAULT_AI_LIMIT_MSG,
  });
}

function isCooling(key) {
  const until = WARM_COOLDOWN.get(key) || 0;
  return until > Date.now();
}

function setCooldown(key, ms) {
  WARM_COOLDOWN.set(key, Date.now() + ms);
}

function buildFastGeminiGenCfg(modelName, maxTokens, isJson = false) {
  const lower = modelName.toLowerCase();
  const cfg = {
    temperature: 0.1,
    maxOutputTokens: maxTokens,
    ...(isJson ? { responseMimeType: "application/json" } : {}),
  };
  const supportsMinimal =
    lower.includes("flash-lite") || lower === "gemini-3-flash-preview" || lower === "gemini-3-flash";
  if (lower.includes("gemini-3") || lower.includes("gemini-4")) {
    cfg.thinkingConfig = {
      thinkingLevel: supportsMinimal ? "MINIMAL" : "LOW",
      includeThoughts: false,
    };
  } else if (lower.includes("2.5") && !lower.includes("pro")) {
    cfg.thinkingConfig = { thinkingBudget: 0 };
  }
  return cfg;
}

function buildStrongGeminiGenCfg(modelName, maxTokens) {
  const lower = modelName.toLowerCase();
  const cfg = {
    temperature: 0.1,
    maxOutputTokens: maxTokens,
  };
  if (lower.includes("gemini-3") || lower.includes("gemini-4")) {
    cfg.thinkingConfig = { thinkingLevel: "MEDIUM", includeThoughts: false };
  } else if (lower.includes("2.5")) {
    cfg.thinkingConfig = { thinkingBudget: 2048 };
  }
  return cfg;
}

const GEMINI_BENCHMARK_MODELS = [
  "gemini-3.5-flash-lite",
  "gemini-3.1-flash-lite",
  "gemini-3.8-flash",
  "gemini-3.6-flash",
  "gemini-3-flash-preview",
  "gemini-4-hydrogen",
];

const GROK_BENCHMARK_MODELS = [
  "grok-4.20-0309-non-reasoning",
  "grok-4.3",
  "grok-4.7",
  "grok-4.6",
  "grok-4.5",
  "grok-4.20-0309-reasoning",
];

function pickGrokFastModels(reqModel) {
  const clean = String(reqModel || "").trim();
  const isAuto =
    !clean ||
    clean === "auto-fastest" ||
    clean === "auto" ||
    /^gpt-|^gemini-|^llama|^qwen|^grok-code-fast/i.test(clean);
  const baseList = [
    "grok-4.20-0309-non-reasoning",
    "grok-4.3",
    "grok-4.7",
    "grok-4.6",
    "grok-4.5",
    "grok-4.20-0309-reasoning",
  ];
  const full = isAuto ? baseList : [clean, ...baseList];
  const unique = [...new Set(full)];
  const ready = unique.filter((m) => !isCooling(`gk:${m}`));
  return ready.length > 0 ? ready : unique.slice(0, 2);
}

function pickGrokStrongModels(reqModel) {
  const clean = String(reqModel || "").trim();
  const isAuto =
    !clean ||
    clean === "auto-fastest" ||
    clean === "auto" ||
    /non-reasoning|^gpt-|^gemini-|^llama|^qwen|^grok-code-fast/i.test(clean);
  const baseList = [
    "grok-4.7",
    "grok-4.6",
    "grok-4.20-0309-reasoning",
    "grok-4.5",
    "grok-4.3",
    "grok-4.20-0309-non-reasoning",
  ];
  const full = isAuto ? baseList : [clean, ...baseList];
  const unique = [...new Set(full)];
  const ready = unique.filter((m) => !isCooling(`gk:${m}`));
  return ready.length > 0 ? ready : unique.slice(0, 2);
}

function pickGeminiFastModels(reqModel) {
  const clean = String(reqModel || "").trim().replace(/^models\//i, "");
  const isAuto = !clean || clean === "auto-fastest" || clean === "auto";
  // Ordered strictly by live Chrome QA latency & reliability (624ms -> 867ms -> 888ms)
  const baseList = [
    "gemini-3.1-flash-lite",
    "gemini-3-flash-preview",
    "gemini-3.5-flash-lite",
    "gemini-2.5-flash-lite",
    "gemini-2.5-flash",
    "gemini-3.8-flash",
    "gemini-3.6-flash",
    "gemini-4-hydrogen",
  ];
  const full = isAuto ? baseList : [clean, ...baseList];
  const unique = [...new Set(full)];
  const ready = unique.filter((m) => !isCooling(`gm:${m}`));
  return ready.length > 0 ? ready : unique.slice(0, 2);
}

function pickGeminiStrongModels(reqModel) {
  const clean = String(reqModel || "").trim().replace(/^models\//i, "");
  const isAuto = !clean || clean === "auto-fastest" || clean === "auto";
  // Fast reliable models first so thinking-timeout models never stall normal requests
  const baseList = [
    "gemini-3-flash-preview",
    "gemini-3.1-flash-lite",
    "gemini-3.5-flash-lite",
    "gemini-2.5-flash",
    "gemini-4-hydrogen",
    "gemini-3.8-flash",
    "gemini-3.6-flash",
    "gemini-2.5-pro",
  ];
  const full = isAuto || /lite/i.test(clean) ? baseList : [clean, ...baseList];
  const unique = [...new Set(full)];
  const ready = unique.filter((m) => !isCooling(`gm:${m}`));
  return ready.length > 0 ? ready : unique.slice(0, 2);
}

function filterReadyCandidates(rawCands) {
  const ready = rawCands.filter((c) => {
    const k = `cand:${c.provider}:${String(c.apiKey || "").slice(-10)}`;
    return !isCooling(k);
  });
  return ready.length > 0 ? ready : rawCands;
}

function markCandidateFailed(cand, errMsg) {
  const k = `cand:${cand.provider}:${String(cand.apiKey || "").slice(-10)}`;
  const hard = /credit|billing|401|402|403|invalid.?api.?key|quota/i.test(String(errMsg || ""));
  setCooldown(k, hard ? 10 * 60_000 : 45_000);
}

function stripOverlap(prefix, completion) {
  if (!completion) return "";
  const lastLine = (prefix.slice(-120).split(/\r?\n/).pop() || "");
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

async function callDirectAiForCompletion(cand, systemPrompt, userPrompt, maxTokens = 110, timeoutMs = 9000) {
  const apiKey = String(cand.apiKey || "").split(/[\r\n,;]+/)[0]?.trim() || "";
  if (!apiKey) throw new Error("Thiếu API Key.");

  const provider = cand.provider || (apiKey.startsWith("AIza") ? "gemini" : "openai");

  if (provider === "gemini" || apiKey.startsWith("AIza")) {
    const base = (cand.baseUrl || "https://generativelanguage.googleapis.com/v1beta").replace(/\/+$/, "");
    const models = pickGeminiFastModels(cand.model).slice(0, 2);

    let lastErr = "Gemini thất bại";
    for (const cleanM of models) {
      const url = `${base}/models/${encodeURIComponent(cleanM)}:generateContent?key=${encodeURIComponent(apiKey)}`;
      const r = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: systemPrompt }] },
          contents: [{ role: "user", parts: [{ text: userPrompt }] }],
          generationConfig: buildFastGeminiGenCfg(cleanM, maxTokens, false),
        }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      const d = await r.json().catch(() => null);
      if (!r.ok) {
        lastErr = d?.error?.message || `Gemini HTTP ${r.status}`;
        if (r.status === 404 || r.status === 429 || r.status === 503) {
          setCooldown(`gm:${cleanM}`, r.status === 404 ? 15 * 60_000 : 60_000);
        }
        continue;
      }
      const parts = d?.candidates?.[0]?.content?.parts || [];
      const text = parts
        .filter((p) => p && !p.thought && typeof p.text === "string")
        .map((p) => p.text)
        .join("");
      if (text.trim()) return { text, usedModel: cleanM };
    }
    throw new Error(lastErr);
  }

  // OpenAI-compatible: Groq (gsk_), xAI Grok (xai-), OpenRouter (sk-or-), OpenAI (sk-)
  let baseUrl = String(cand.baseUrl || "").trim().replace(/\/+$/, "");
  let reqModel = String(cand.model || "").trim();
  const isAuto = !reqModel || reqModel === "auto-fastest" || reqModel === "auto";
  const isOpenAiDefault = !baseUrl || /^https:\/\/api\.openai\.com\/v1$/i.test(baseUrl);
  let models = [];

  if (apiKey.startsWith("gsk_") || baseUrl.includes("api.groq.com")) {
    if (isOpenAiDefault) baseUrl = "https://api.groq.com/openai/v1";
    models = isAuto || /^gpt-4|^gemini-|^llama-3\.1-8b/i.test(reqModel)
      ? ["qwen/qwen3.8-27b", "openai/gpt-oss-20b", "openai/gpt-oss-120b"]
      : [reqModel, "qwen/qwen3.8-27b", "openai/gpt-oss-20b"];
  } else if (apiKey.startsWith("csk-") || baseUrl.includes("api.cerebras.ai")) {
    if (isOpenAiDefault) baseUrl = "https://api.cerebras.ai/v1";
    models = isAuto || /^gpt-4|^gemini-|^llama3\.1-8b/i.test(reqModel)
      ? ["gpt-oss-120b", "inkling-2-small", "qwen-3.8-27b"]
      : [reqModel, "gpt-oss-120b", "inkling-2-small"];
  } else if (apiKey.startsWith("xai-") || baseUrl.includes("api.x.ai")) {
    if (isOpenAiDefault) baseUrl = "https://api.x.ai/v1";
    models = pickGrokFastModels(reqModel).slice(0, 3);
  } else {
    if (!baseUrl) baseUrl = "https://api.openai.com/v1";
    models = isAuto ? ["gpt-5-mini", "gpt-4o-mini"] : [reqModel, "gpt-4o-mini"];
  }

  let lastErr = "AI API thất bại";
  for (const m of [...new Set(models)]) {
    const r = await fetch(`${baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model: m,
        temperature: maxTokens > 200 ? 0 : 0.12,
        max_tokens: maxTokens,
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content: userPrompt },
        ],
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const d = await r.json().catch(() => null);
    if (!r.ok) {
      lastErr = d?.error?.message || `HTTP ${r.status}`;
      if (r.status === 401 || r.status === 402 || /credit|billing/i.test(lastErr)) {
        throw new Error(lastErr);
      }
      continue;
    }
    const text = d?.choices?.[0]?.message?.content || "";
    if (text.trim()) return { text, usedModel: m };
  }
  throw new Error(lastErr);
}

async function handleDirectCodeComplete(bodyBuffer, res) {
  const startedAt = Date.now();
  let body = {};
  try {
    body = JSON.parse(bodyBuffer ? bodyBuffer.toString("utf-8") : "{}");
  } catch {
    res.status(400).json({ ok: false, error: "Invalid JSON body." });
    return;
  }

  const aiConfig = body.aiConfig;
  if (!aiConfig || !aiConfig.provider) {
    res.status(400).json({ ok: false, error: "Chưa cấu hình AI Key ở mục Cài Đặt." });
    return;
  }

  const prefixTrim = String(body.prefix || "").slice(-650);
  const suffixTrim = String(body.suffix || "").slice(0, 140);
  const hintTrim = String(body.homeworkHint || "").trim().slice(0, 220);
  const lastLine = prefixTrim.split(/\r?\n/).pop() || "";
  const isAtCommentEnd = /^\s*(?:#|\/\/|--|\/\*|\*)\s*\S+/.test(lastLine) && !prefixTrim.endsWith("\n");

  const systemPrompt = [
    "Fast inline code autocomplete (GitHub Copilot style).",
    "Output ONLY raw code to insert at <CURSOR>. No JSON, no markdown fences, no explanation.",
    "Never repeat text from <PREFIX> or <SUFFIX>.",
    "Understand Vietnamese comments/identifiers and output clean runnable code.",
    isAtCommentEnd
      ? "Cursor is at end of a comment line: begin output with newline '\\n' then the code."
      : "Match indentation at <CURSOR>.",
    "Max 10 concise lines.",
  ].join(" ");

  const userPrompt = [
    `Lang:${body.language || "plaintext"}|File:${body.filePath || "main.py"}`,
    hintTrim ? `Task:${hintTrim}` : "",
    `<PREFIX>${prefixTrim}<CURSOR>${suffixTrim}</SUFFIX>`,
  ]
    .filter(Boolean)
    .join("\n");

  const rawCands = [
    aiConfig,
    ...(Array.isArray(aiConfig.fallbackProviders) ? aiConfig.fallbackProviders : []),
  ].filter(isValidCandidateKey);

  // Prioritize ultra-fast Cerebras/Groq first, skipping cooling/dead/invalid keys!
  const prioritized = [
    ...rawCands.filter(isFastLowLatencyCandidate),
    ...rawCands.filter((c) => !isFastLowLatencyCandidate(c)),
  ];
  const candidates = filterReadyCandidates(prioritized);

  const errors = [];
  const cfFirst = shouldTryCloudflareFirst(aiConfig);
  if (cfFirst) {
    try {
      const out = await callCloudflareDefaultAi(systemPrompt, userPrompt, { maxTokens: 160 });
      let completion = out.text.replace(/^```[a-zA-Z0-9_-]*\r?\n/, "").replace(/\r?\n```$/, "");
      if (isAtCommentEnd && completion.trim() && !completion.startsWith("\n")) {
        completion = `\n${completion}`;
      }
      completion = stripOverlap(prefixTrim, completion);
      res.setHeader("Cache-Control", "no-store, private");
      res.status(200).json({
        ok: true,
        completion,
        usedModel: out.usedModel,
        activeProviderLabel: out.providerLabel,
        durationMs: Date.now() - startedAt,
      });
      return;
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err));
      if (candidates.length === 0) {
        sendDefaultAiLimitError(res, err);
        return;
      }
    }
  }

  for (const cand of candidates) {
    try {
      const out = await callDirectAiForCompletion(cand, systemPrompt, userPrompt);
      let completion = out.text.replace(/^```[a-zA-Z0-9_-]*\r?\n/, "").replace(/\r?\n```$/, "");
      if (isAtCommentEnd && completion.trim() && !completion.startsWith("\n")) {
        completion = `\n${completion}`;
      }
      completion = stripOverlap(prefixTrim, completion);
      const pLabel = formatFallbackProviderLabel(cand);
      res.setHeader("Cache-Control", "no-store, private");
      res.status(200).json({
        ok: true,
        completion,
        usedModel: cfFirst ? `Fallback: ${pLabel} · ${out.usedModel}` : out.usedModel,
        activeProviderLabel: cfFirst ? `Fallback: ${pLabel}` : pLabel,
        durationMs: Date.now() - startedAt,
      });
      return;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      markCandidateFailed(cand, msg);
      errors.push(msg);
    }
  }

  sendDefaultAiLimitError(res, new Error(DEFAULT_AI_LIMIT_MSG));
}

async function handleDirectInlineEdit(bodyBuffer, res) {
  const startedAt = Date.now();
  let body = {};
  try {
    body = JSON.parse(bodyBuffer ? bodyBuffer.toString("utf-8") : "{}");
  } catch {
    res.status(400).json({ ok: false, error: "Invalid JSON body." });
    return;
  }

  const aiConfig = body.aiConfig;
  if (!aiConfig || !aiConfig.provider) {
    res.status(400).json({ ok: false, error: "Chưa cấu hình AI Key ở mục Cài Đặt." });
    return;
  }
  if (typeof body.selectedCode !== "string" || typeof body.instruction !== "string" || !body.instruction.trim()) {
    res.status(400).json({ ok: false, error: "Thiếu đoạn code hoặc yêu cầu chỉnh sửa." });
    return;
  }

  const systemPrompt = [
    "You are a precise inline code editor assistant (like VS Code Ctrl+I).",
    "Output ONLY the replacement code for <SELECTION> following <INSTRUCTION>.",
    "Preserve indentation. No markdown fences, no explanation.",
  ].join(" ");

  const userPrompt = [
    `File: ${body.filePath || "main.py"} (${body.language || "plaintext"})`,
    `<INSTRUCTION>\n${body.instruction.trim()}\n</INSTRUCTION>`,
    body.surroundingContext ? `<CONTEXT>\n${String(body.surroundingContext).slice(0, 3000)}\n</CONTEXT>` : "",
    `<SELECTION>\n${body.selectedCode}\n</SELECTION>`,
  ]
    .filter(Boolean)
    .join("\n\n");

  const rawCands = [
    aiConfig,
    ...(Array.isArray(aiConfig.fallbackProviders) ? aiConfig.fallbackProviders : []),
  ].filter(isValidCandidateKey);
  const candidates = filterReadyCandidates([
    ...rawCands.filter(isFastLowLatencyCandidate),
    ...rawCands.filter((c) => !isFastLowLatencyCandidate(c)),
  ]);

  const cfFirst = shouldTryCloudflareFirst(aiConfig);
  if (cfFirst || candidates.length === 0) {
    try {
      const out = await callCloudflareDefaultAi(systemPrompt, userPrompt, { maxTokens: 1600 });
      const replacement = out.text
        .replace(/^```[a-zA-Z0-9_-]*\r?\n/, "")
        .replace(/\r?\n```$/, "");
      res.setHeader("Cache-Control", "no-store, private");
      res.status(200).json({
        ok: true,
        replacement,
        note: "Đã sửa đoạn code bằng AI mặc định (Cloudflare).",
        usedModel: out.usedModel,
        activeProviderLabel: out.providerLabel,
        telemetry: out.telemetry,
        durationMs: Date.now() - startedAt,
      });
      return;
    } catch (err) {
      if (candidates.length === 0) {
        sendDefaultAiLimitError(res, err);
        return;
      }
    }
  }

  const errors = [];
  for (const cand of candidates) {
    try {
      const out = await callDirectAiForCompletion(cand, systemPrompt, userPrompt, 1600, 18000);
      const replacement = out.text
        .replace(/^```[a-zA-Z0-9_-]*\r?\n/, "")
        .replace(/\r?\n```$/, "");
      const pLabel = formatFallbackProviderLabel(cand);
      res.setHeader("Cache-Control", "no-store, private");
      res.status(200).json({
        ok: true,
        replacement,
        note: "Đã cập nhật đoạn code.",
        usedModel: cfFirst ? `Fallback: ${pLabel} · ${out.usedModel}` : out.usedModel,
        activeProviderLabel: cfFirst ? `Fallback: ${pLabel}` : pLabel,
        durationMs: Date.now() - startedAt,
      });
      return;
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err));
    }
  }

  res.status(502).json({ ok: false, error: errors.join(" | ") || "Không sửa được đoạn code." });
}

async function handleDirectAnalyzeReview(bodyBuffer, res) {
  const startedAt = Date.now();
  let body = {};
  try {
    body = JSON.parse(bodyBuffer ? bodyBuffer.toString("utf-8") : "{}");
  } catch {
    res.status(400).json({ ok: false, error: "Invalid JSON body." });
    return;
  }

  const aiConfig = body.aiConfig;
  const teacherFeedback = String(body.teacherFeedback || "").trim();
  if (!aiConfig || !aiConfig.provider) {
    res.status(400).json({ ok: false, error: "Chưa cấu hình AI ở mục Cài Đặt." });
    return;
  }
  if (!teacherFeedback) {
    res.status(400).json({ ok: false, error: "Thiếu nội dung nhận xét của giảng viên." });
    return;
  }

  const rawFiles = Array.isArray(body.codeFiles) ? body.codeFiles : [];
  const feedbackMentionsMd = /\.md|phan_?tich|readme|báo cáo|mô tả/i.test(teacherFeedback);
  const filteredFiles = rawFiles
    .filter((f) => f && typeof f.content === "string" && f.content.trim().length > 0)
    .filter((f) => feedbackMentionsMd || !/\.md$/i.test(String(f.path || "")))
    .slice(0, 8);

  let codeBudget = 14000;
  const numberedParts = [];
  for (const f of filteredFiles) {
    if (codeBudget <= 300) break;
    const isTest = isReadOnlyTestPath(f.path);
    const lines = f.content.replace(/\r\n/g, "\n").split("\n").slice(0, 260);
    const tag = isTest
      ? `${f.path} [READ-ONLY TEST — đối chiếu TỪNG assertion, KHÔNG sửa file này]`
      : f.path;
    const block = `--- FILE: ${tag} ---\n${lines.map((ln, i) => `L${i + 1}: ${ln}`).join("\n")}\n--- END ${f.path} ---`;
    const clipped = block.length > codeBudget ? `${block.slice(0, codeBudget)}\n...(truncated)` : block;
    numberedParts.push(clipped);
    codeBudget -= clipped.length;
  }
  const numberedCodeBlock =
    numberedParts.length > 0
      ? numberedParts.join("\n\n")
      : "(Chưa có code đính kèm — phân tích dựa theo nhận xét & đề bài.)";

  const systemPrompt = [
    "Bạn là chuyên gia review code khó tính, chấm bài lập trình đạt chuẩn 100% PASS.",
    "BẮT BUỘC NGÔN NGỮ: Toàn bộ các trường `summary`, `rootCause`, `reason`, `suggestedFix` PHẢI viết bằng TIẾNG VIỆT tự nhiên, có dấu đầy đủ (tuyệt đối KHÔNG viết tiếng Anh, chỉ giữ nguyên tên file/hàm/biến trong code).",
    'Chỉ trả về JSON hợp lệ duy nhất: {"summary":"Tóm tắt ngắn gọn bằng tiếng Việt","rootCause":"Nguyên nhân gốc bằng tiếng Việt","issues":[{"file":"tên_file_chính_xác","lineStart":1,"lineEnd":1,"severity":"error","codeSnippet":"dòng code sai hoặc mô tả mục bị thiếu","reason":"Giải thích rõ bằng tiếng Việt tại sao sai","suggestedFix":"Hướng dẫn cách sửa cụ thể bằng tiếng Việt"}]}',
    "QUY TẮC PHÂN TÍCH ĐẦY ĐỦ:",
    "1. KHÔNG gộp nhiều lỗi/file thiếu vào 1 dòng chung trên README.md.",
    "2. Tách thành từng mục riêng trong `issues` cho MỖI vấn đề: từng file còn thiếu (vd: kho_trang_suc.py, main.py, PHAN_TICH.md, kiem_tra.py), từng file nộp nhầm cần xóa, từng lỗi logic/hiệu năng O(log n)/định dạng in ra/cú pháp, và từng ý trong nhận xét giảng viên.",
    "3. Trả về đầy đủ 3–12 mục lỗi cụ thể, sắp xếp lỗi nghiêm trọng lên đầu. TUYỆT ĐỐI không gợi ý sửa hoặc xóa file test đã khóa.",
  ].join("\n");

  const userPrompt = [
    `Bài tập: ${body.title || "Bài tập lập trình"}`,
    body.statusLabel ? `Trạng thái: ${body.statusLabel}` : "",
    `## NHẬN XÉT GIẢNG VIÊN / BÁO CÁO CHẤM:\n${teacherFeedback.slice(0, 3500)}`,
    body.description ? `## ĐỀ BÀI ĐẦY ĐỦ:\n${String(body.description).slice(0, 5500)}` : "",
    `## TOÀN BỘ CODE HIỆN TẠI (ĐÃ ĐÁNH SỐ DÒNG):\n${numberedCodeBlock}`,
  ]
    .filter(Boolean)
    .join("\n\n");

  const rawCands = [
    aiConfig,
    ...(Array.isArray(aiConfig.fallbackProviders) ? aiConfig.fallbackProviders : []),
  ].filter(isValidCandidateKey);

  // Prioritize Cerebras & Groq (442–580ms TTFT) ahead of Gemini/Grok/OpenAI for fastest accurate review!
  const candidates = filterReadyCandidates([
    ...rawCands.filter(isFastLowLatencyCandidate),
    ...rawCands.filter((c) => !isFastLowLatencyCandidate(c)),
  ]);

  const expectIssues =
    /fail|chưa hoàn thành|cần sửa|lỗi|không đạt|0\/|thiếu|sai|reject|incomplete/i.test(
      `${body.statusLabel || ""} ${teacherFeedback}`
    );

  const cfFirst = shouldTryCloudflareFirst(aiConfig);
  if (cfFirst || candidates.length === 0) {
    try {
      const out = await callCloudflareDefaultAi(systemPrompt, userPrompt, {
        maxTokens: 1536,
        isJson: true,
      });
      const firstBrace = out.text.indexOf("{");
      const lastBrace = out.text.lastIndexOf("}");
      const jsonStr =
        firstBrace >= 0 && lastBrace > firstBrace
          ? out.text.slice(firstBrace, lastBrace + 1)
          : out.text;
      let parsed = null;
      try {
        parsed = JSON.parse(jsonStr);
      } catch {
        throw new Error("Cloudflare trả JSON không hợp lệ — tự động chuyển AI dự phòng.");
      }
      if (!parsed || typeof parsed !== "object") {
        throw new Error("Cloudflare trả dữ liệu rỗng — tự động chuyển AI dự phòng.");
      }
      const rawIssues = Array.isArray(parsed.issues) ? parsed.issues : [];
      const issues = rawIssues
        .filter((x) => x && typeof x === "object")
        .slice(0, 12)
        .map((it) => {
          const sev = String(it.severity || "error").toLowerCase();
          const lineStart = Math.max(1, Number(it.lineStart) || 1);
          return {
            file: String(it.file || "code").trim(),
            lineStart,
            lineEnd: Math.max(lineStart, Number(it.lineEnd) || lineStart),
            severity: sev === "warning" ? "warning" : sev === "suggestion" ? "suggestion" : "error",
            codeSnippet: String(it.codeSnippet || "").trim().slice(0, 320),
            reason: String(it.reason || "").trim(),
            suggestedFix: String(it.suggestedFix || "").trim(),
          };
        })
        .filter((it) => it.reason || it.suggestedFix);
      if (issues.length === 0 && expectIssues && candidates.length > 0) {
        throw new Error("Cloudflare trả 0 lỗi trên bài FAIL — tự động chuyển AI dự phòng.");
      }
      res.setHeader("Cache-Control", "no-store, private");
      res.status(200).json({
        ok: true,
        summary: String(parsed.summary || "Đã hoàn tất phân tích nhận xét giảng viên.").trim(),
        rootCause: String(parsed.rootCause || "").trim(),
        issues,
        provider: "cloudflare",
        usedModel: out.usedModel,
        activeProviderLabel: out.providerLabel,
        telemetry: out.telemetry,
        durationMs: Date.now() - startedAt,
      });
      return;
    } catch (err) {
      if (candidates.length === 0) {
        sendDefaultAiLimitError(res, err);
        return;
      }
      // Fall through to user/configured fallback providers!
    }
  }

  let lastValidEmptyResult = null;
  const runCandidate = async (cand) => {
    const apiKey = String(cand.apiKey || "").split(/[\r\n,;]+/)[0]?.trim() || "";
    const provider = cand.provider || (apiKey.startsWith("AIza") ? "gemini" : "openai");
    let rawText = "";
    let usedModel = "";

    if (provider === "gemini" || apiKey.startsWith("AIza")) {
      const base = (cand.baseUrl || "https://generativelanguage.googleapis.com/v1beta").replace(/\/+$/, "");
      const gModels = pickGeminiFastModels(cand.model).slice(0, 4);
      let gErr = "Gemini thất bại";
      for (const m of gModels) {
        try {
          const r = await fetch(
            `${base}/models/${encodeURIComponent(m)}:generateContent?key=${encodeURIComponent(apiKey)}`,
            {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                systemInstruction: { parts: [{ text: systemPrompt }] },
                contents: [{ role: "user", parts: [{ text: userPrompt }] }],
                generationConfig: buildFastGeminiGenCfg(m, 2048, true),
              }),
              signal: AbortSignal.timeout(9000),
            }
          );
          const d = await r.json().catch(() => null);
          if (!r.ok) {
            gErr = d?.error?.message || `Gemini HTTP ${r.status}`;
            if (r.status === 404 || r.status === 429 || r.status === 503) {
              setCooldown(`gm:${m}`, r.status === 404 ? 15 * 60_000 : 60_000);
            }
            continue;
          }
          const parts = d?.candidates?.[0]?.content?.parts || [];
          rawText = parts.filter((p) => p && !p.thought && typeof p.text === "string").map((p) => p.text).join("");
          if (rawText.trim()) {
            usedModel = m;
            break;
          }
        } catch (mErr) {
          gErr = mErr instanceof Error ? mErr.message : String(mErr);
          setCooldown(`gm:${m}`, 60_000);
          continue;
        }
      }
      if (!rawText.trim()) throw new Error(gErr);
    } else {
      let baseUrl = String(cand.baseUrl || "").trim().replace(/\/+$/, "");
      const isOpenAiDefault = !baseUrl || /^https:\/\/api\.openai\.com\/v1$/i.test(baseUrl);
      const isGroqCand = apiKey.startsWith("gsk_") || baseUrl.includes("api.groq.com");
      const isCerebrasCand = apiKey.startsWith("csk-") || baseUrl.includes("api.cerebras.ai");
      const isGrokCand = apiKey.startsWith("xai-") || baseUrl.includes("api.x.ai");
      if (isOpenAiDefault && !isGroqCand && !isCerebrasCand && !isGrokCand && !apiKey.startsWith("sk-")) {
        throw new Error("API Key ở mục ChatGPT không đúng định dạng OpenAI (sk-...).");
      }
      let tryModels = ["gpt-5-mini"];
      if (isGroqCand) {
        if (isOpenAiDefault) baseUrl = "https://api.groq.com/openai/v1";
        tryModels = ["qwen/qwen3.8-27b", "openai/gpt-oss-20b", "openai/gpt-oss-120b"];
      } else if (isCerebrasCand) {
        if (isOpenAiDefault) baseUrl = "https://api.cerebras.ai/v1";
        tryModels = ["gpt-oss-120b", "qwen-3.8-27b", "inkling-2-small"];
      } else if (isGrokCand) {
        if (isOpenAiDefault) baseUrl = "https://api.x.ai/v1";
        tryModels = pickGrokFastModels(cand.model).slice(0, 3);
      } else {
        if (!baseUrl) baseUrl = "https://api.openai.com/v1";
      }
      let oErr = "AI thất bại";
      let promptCap = isGroqCand ? 10500 : 28000;
      let maxTok = isGroqCand ? 2000 : 2400;
      for (const model of tryModels) {
        try {
          const safeUserPrompt = userPrompt.length > promptCap ? userPrompt.slice(0, promptCap) : userPrompt;
          const r = await fetch(`${baseUrl}/chat/completions`, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${apiKey}`,
            },
            body: JSON.stringify({
              model,
              temperature: 0,
              max_tokens: maxTok,
              response_format: { type: "json_object" },
              messages: [
                { role: "system", content: systemPrompt },
                { role: "user", content: safeUserPrompt },
              ],
            }),
            signal: AbortSignal.timeout(9000),
          });
          const d = await r.json().catch(() => null);
          if (!r.ok) {
            oErr = d?.error?.message || `HTTP ${r.status}`;
            if (r.status === 413 || /too large|tokens per minute|tpm/i.test(oErr)) {
              promptCap = Math.max(5500, Math.floor(promptCap * 0.65));
              maxTok = Math.max(1400, Math.floor(maxTok * 0.75));
              continue;
            }
            if (r.status === 401 || r.status === 402 || r.status === 403) break;
            continue;
          }
          rawText = d?.choices?.[0]?.message?.content || "";
          if (rawText.trim()) {
            usedModel = model;
            break;
          }
        } catch (mErr) {
          oErr = mErr instanceof Error ? mErr.message : String(mErr);
          continue;
        }
      }
      if (!rawText.trim()) throw new Error(oErr);
    }

    const firstBrace = rawText.indexOf("{");
    const lastBrace = rawText.lastIndexOf("}");
    const jsonStr = firstBrace >= 0 && lastBrace > firstBrace ? rawText.slice(firstBrace, lastBrace + 1) : rawText;
    let parsed = null;
    try {
      parsed = JSON.parse(jsonStr);
    } catch {
      throw new Error("JSON không hợp lệ.");
    }
    if (!parsed || typeof parsed !== "object") {
      throw new Error("Dữ liệu rỗng.");
    }
    const rawIssues = Array.isArray(parsed.issues) ? parsed.issues : [];
    const issues = rawIssues
      .filter((x) => x && typeof x === "object")
      .slice(0, 12)
      .map((it) => {
        const sev = String(it.severity || "error").toLowerCase();
        const lineStart = Math.max(1, Number(it.lineStart) || 1);
        return {
          file: String(it.file || "code").trim(),
          lineStart,
          lineEnd: Math.max(lineStart, Number(it.lineEnd) || lineStart),
          severity: sev === "warning" ? "warning" : sev === "suggestion" ? "suggestion" : "error",
          codeSnippet: String(it.codeSnippet || "").trim().slice(0, 320),
          reason: String(it.reason || "").trim(),
          suggestedFix: String(it.suggestedFix || "").trim(),
        };
      })
      .filter((it) => it.reason || it.suggestedFix);

    const payload = {
      summary: String(parsed.summary || "Đã hoàn tất phân tích nhận xét giảng viên.").trim(),
      rootCause: String(parsed.rootCause || "").trim(),
      issues,
      provider,
      usedModel,
    };

    if (issues.length === 0 && expectIssues && candidates.length > 1) {
      lastValidEmptyResult = payload;
      throw new Error("0 lỗi trên bài FAIL — ưu tiên kết quả từ AI song song còn lại.");
    }
    return payload;
  };

  // Race top 2 ready providers in PARALLEL so fastest valid answer wins in ~1.5-3.5s!
  const errors = [];
  const primaryBatch = candidates.slice(0, 2);
  const restBatch = candidates.slice(2);

  try {
    const winner = await Promise.any(
      primaryBatch.map((cand) =>
        runCandidate(cand).catch((err) => {
          const msg = err instanceof Error ? err.message : String(err);
          if (!msg.includes("0 lỗi trên bài FAIL")) markCandidateFailed(cand, msg);
          errors.push(msg);
          throw err;
        })
      )
    );
    res.setHeader("Cache-Control", "no-store, private");
    res.status(200).json({ ok: true, ...winner, durationMs: Date.now() - startedAt });
    return;
  } catch {
    // Fallback to remaining candidates sequentially if both primary providers failed
    for (const cand of restBatch) {
      try {
        const winner = await runCandidate(cand);
        res.setHeader("Cache-Control", "no-store, private");
        res.status(200).json({ ok: true, ...winner, durationMs: Date.now() - startedAt });
        return;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (!msg.includes("0 lỗi trên bài FAIL")) markCandidateFailed(cand, msg);
        errors.push(msg);
      }
    }
  }

  if (lastValidEmptyResult) {
    res.setHeader("Cache-Control", "no-store, private");
    res.status(200).json({
      ok: true,
      ...lastValidEmptyResult,
      durationMs: Date.now() - startedAt,
    });
    return;
  }

  res.status(503).json({
    ok: false,
    defaultAiUnavailable: true,
    code: "DEFAULT_AI_LIMIT",
    error: cfFirst ? DEFAULT_AI_LIMIT_MSG : errors.join(" | ") || "Không phân tích được nhận xét.",
  });
}

const AI_POLICY_RE_LIST = [
  /\bmức\s*ai\s*[:\-]/i,
  /\bai\s*[-–—]?\s*0\b/i,
  /không\s+(?:được\s+)?(?:sử\s+dụng|dùng)\s+ai\b/i,
  /(?:cấm|nghiêm\s+cấm|tuyệt\s+đối\s+không)\s+.*?\bai\b/i,
  /(?:sử\s+dụng|dùng)\s+ai\b.*?(?:0\s*(?:đ|điểm|dd|diem)|bị\s+0|hủy\s+bài|không\s+chấm|vi\s+phạm)/i,
  /(?:do\s+not|must\s+not|forbidden\s+to)\s+use\s+ai\b/i,
];

function isReadOnlyTestPath(p) {
  const base = String(p || "").replace(/\\/g, "/").split("/").pop()?.toLowerCase() || "";
  return (
    /^test_[^/]+\.(?:py|js|ts|c|cpp|java)$/i.test(base) ||
    /_test\.(?:py|js|ts|c|cpp|java)$/i.test(base) ||
    /\.(?:test|spec)\.(?:js|ts|jsx|tsx)$/i.test(base) ||
    /^kiem_?tra[^/]*\.(?:py|js|ts|c|cpp)$/i.test(base) ||
    /^check_[^/]+\.(?:py|js|ts|c|cpp)$/i.test(base)
  );
}

/**
 * Language-agnostic target file detector (Python, C/C++, JS/TS, HTML/CSS, SQL, Java, Shell).
 * Works with ANY filename by checking test files, error logs, assignment prompt, starter files,
 * plus 1-hop imports/includes (#include, import/from, require, src=, href=).
 */
function detectTargetCodeFiles(mergedInputMap, starterFiles, combinedTests, extraInstr, cleanedDesc) {
  const allEditable = [];
  for (const fPath of mergedInputMap.keys()) {
    if (!isReadOnlyTestPath(fPath) && !/\.md$/i.test(fPath)) {
      allEditable.push(fPath);
    }
  }
  if (allEditable.length <= 1) return allEditable;

  const starterSet = new Set(
    (Array.isArray(starterFiles) ? starterFiles : [])
      .map((f) => String(f?.path || "").toLowerCase())
      .filter(Boolean)
  );
  const signalText = `${combinedTests}\n${extraInstr}\n${cleanedDesc}`;

  const isMentionedIn = (fPath, text) => {
    const base = fPath.replace(/\\/g, "/").split("/").pop() || fPath;
    const stem = base.replace(/\.[^.]+$/, "");
    const safeStem = stem.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const safeBase = base.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return (
      text.includes(base) ||
      new RegExp(`\\b(?:import|from)\\s+${safeStem}\\b`).test(text) ||
      new RegExp(`#include\\s*["<]${safeBase}[">]`).test(text) ||
      new RegExp(`(?:require|from)\\s*\\(?\\s*["']\\.?\\/?${safeStem}(?:\\.[a-z]+)?["']`).test(text) ||
      new RegExp(`(?:src|href)\\s*=\\s*["'][^"']*${safeBase}["']`, "i").test(text)
    );
  };

  const matched = new Set();
  for (const fPath of allEditable) {
    if (starterSet.has(fPath.toLowerCase()) || isMentionedIn(fPath, signalText)) {
      matched.add(fPath);
    }
  }

  // 1-hop dependency closure (e.g., index.html -> style.css/app.js, main.c -> helper.h/helper.c)
  if (matched.size > 0) {
    const matchedCode = Array.from(matched)
      .map((p) => mergedInputMap.get(p) || "")
      .join("\n");
    for (const fPath of allEditable) {
      if (!matched.has(fPath) && isMentionedIn(fPath, matchedCode)) {
        matched.add(fPath);
      }
    }
    return Array.from(matched);
  }

  // Fallback: if no specific file matched any signal, keep ALL editable code files
  return allEditable;
}

async function handleDirectSolveHomework(bodyBuffer, res) {
  const startedAt = Date.now();
  let body = {};
  try {
    body = JSON.parse(bodyBuffer ? bodyBuffer.toString("utf-8") : "{}");
  } catch {
    res.status(400).json({ ok: false, error: "Invalid JSON body." });
    return;
  }

  const aiConfig = body.aiConfig;
  if (!aiConfig || !aiConfig.provider) {
    res.status(400).json({ ok: false, error: "Chưa cấu hình AI ở mục Cài Đặt." });
    return;
  }
  const rawDesc = String(body.description || "");
  if (!rawDesc.trim()) {
    res.status(400).json({ ok: false, error: "Thiếu nội dung đề bài tập." });
    return;
  }

  const extraStrip = Array.isArray(body.customStripLines)
    ? body.customStripLines.map((s) => String(s || "").trim().toLowerCase()).filter(Boolean)
    : [];
  const removedPolicyLines = [];
  const stripHtmlForAi = (text) => {
    if (!/<(?:html|head|body|p|div|table|ul|ol|li|h[1-6]|strong|span|br)\b/i.test(text)) {
      return text;
    }
    return text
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
      .trim();
  };

  const normalizedRawDesc = stripHtmlForAi(rawDesc);
  const cleanedLines = normalizedRawDesc.split(/\r?\n/).filter((line) => {
    const t = line.trim();
    const struck =
      t.length > 0 &&
      (AI_POLICY_RE_LIST.some((re) => re.test(t)) ||
        extraStrip.some((sub) => t.toLowerCase().includes(sub)));
    if (struck) removedPolicyLines.push(line);
    return !struck;
  });
  const fullCleanDesc = cleanedLines.join("\n");
  // Keep FULL assignment specification (up to 14,000 chars) so AI NEVER misses a single requirement or sample I/O table!
  const cleanedDesc =
    fullCleanDesc.length > 14000
      ? `${fullCleanDesc.slice(0, 9000)}\n...(rút gọn phần giữa)...\n${fullCleanDesc.slice(-5000)}`
      : fullCleanDesc;

  const existingFiles = Array.isArray(body.existingRepoFiles) ? body.existingRepoFiles : [];
  const starterFiles = Array.isArray(body.starterFiles) ? body.starterFiles : [];
  const mergedInputMap = new Map();
  for (const f of starterFiles) {
    if (f?.path) mergedInputMap.set(String(f.path), String(f.content ?? ""));
  }
  for (const f of existingFiles) {
    if (f?.path) mergedInputMap.set(String(f.path), String(f.content ?? ""));
  }

  const extraInstr = String(body.extraInstruction || "").trim();
  const explicitMode =
    body.mode === "review-fix" || body.mode === "test-fix" || body.mode === "solve"
      ? body.mode
      : /nhận xét chấm bài|nhận xét giảng viên|danh sách dòng code lỗi/i.test(extraInstr)
        ? "review-fix"
        : /lỗi|fail|fix|sửa|chưa đạt|test/i.test(extraInstr)
          ? "test-fix"
          : "solve";
  const isReviewFixMode = explicitMode === "review-fix";
  const isFixMode = explicitMode === "test-fix" || explicitMode === "review-fix";

  const testContents = [];
  for (const [fPath, content] of mergedInputMap.entries()) {
    if (isReadOnlyTestPath(fPath)) testContents.push(content);
  }
  const combinedTests = testContents.join("\n");
  const requiredTargetFiles = detectTargetCodeFiles(
    mergedInputMap,
    starterFiles,
    combinedTests,
    extraInstr,
    cleanedDesc
  );
  const targetSet = new Set(requiredTargetFiles);

  const mentionsMd = /phan_tich|\.md\b/i.test(`${extraInstr}\n${cleanedDesc}`);
  const codeContextBlocks = [];
  for (const [fPath, content] of mergedInputMap.entries()) {
    const isTest = isReadOnlyTestPath(fPath);
    if (/^readme\.md$/i.test(fPath.trim())) continue;
    if (isFixMode && /\.md$/i.test(fPath) && !isReviewFixMode && !mentionsMd) continue;
    // In test-fix mode, skip unrelated leftover files from other exercises when we know the exact target files!
    if (isFixMode && !isTest && !/\.md$/i.test(fPath) && targetSet.size > 0 && !targetSet.has(fPath)) {
      continue;
    }
    const tag = isTest
      ? `${fPath} [READ-ONLY TEST FILE — NEVER EDIT OR OUTPUT THIS FILE! Study EVERY assertion & performance test inside!]`
      : isFixMode
        ? `${fPath} [REQUIRED TARGET FILE — MUST FIX & OUTPUT COMPLETE FILE]`
        : fPath;
    codeContextBlocks.push(
      `===EXISTING_FILE: ${tag}===\n${content.slice(0, isTest ? 18000 : 12000)}\n===END_EXISTING_FILE===`
    );
  }

  const editableFileNames = requiredTargetFiles;

  const systemPrompt = [
    "You are a 99.9%-accuracy principal software engineer solving & fixing programming assignments across ANY language (Python, C, C++, JS, TS, HTML, CSS, SQL, Java, Shell).",
    "STRICT OUTPUT FORMAT — use ONLY these markers for every file you create or update:",
    "===SUMMARY===",
    "1-2 short Vietnamese sentences summarizing ALL files solved/fixed.",
    "===END_SUMMARY===",
    "===FILE: exact/path/filename.ext===",
    "<complete runnable file content here — NO markdown ``` fences>",
    "===END_FILE===",
    "CRITICAL ACCURACY RULES (ZERO TOLERANCE FOR MISTAKES):",
    isReviewFixMode
      ? "0. REVIEW-FIX MODE (TEACHER FEEDBACK + ASSIGNMENT SPEC): Fix EVERY SINGLE issue pointed out in the Teacher Review / AI Error Analysis below while staying 100% faithful to the original ASSIGNMENT SPECIFICATION. Verify every line before outputting."
      : "0. ASSIGNMENT-FIRST GROUND TRUTH (MANDATORY): Base 100% of your solution and fixes STRICTLY on the ASSIGNMENT SPECIFICATION (ĐỀ BÀI) and the read-only test file (if present). Fulfill EVERY single requirement, formula, function signature, menu option, output format, Vietnamese wording, edge case, and time complexity stated in ĐỀ BÀI. If any existing file in the workspace belongs to a DIFFERENT exercise/topic than ĐỀ BÀI, IGNORE that unrelated file completely — NEVER confuse assignments!",
    "1. NEVER modify or output any test file (test_*.*, *_test.*, *.test.*, *.spec.*, kiem_tra*.*).",
    editableFileNames.length > 0
      ? isFixMode
        ? `2. MANDATORY MULTI-FILE OUTPUT: You MUST output a COMPLETE ===FILE: ...=== block for EVERY ONE of these target files: ${editableFileNames.join(", ")}. DO NOT stop after only 1 file — fix ALL failing tests/errors across ALL of them!`
        : `2. Use the EXACT existing filenames when updating code: ${editableFileNames.join(", ")}. Do NOT invent folder prefixes.`
      : "2. Output COMPLETE file contents (never leave TODO, pass, or NotImplementedError).",
    "3. DOUBLE-CHECK BEFORE OUTPUT: Mentally trace every function with edge cases (empty input, boundary values, duplicates, invalid input, large N=100,000) and verify exact stdout formatting character-by-character against ĐỀ BÀI and the read-only test file.",
    isFixMode
      ? [
          "4. FIX MODE — 100% PASS ENGINEERING CHECKLIST:",
          "   a) PERFORMANCE / TIME-LIMIT TESTS (e.g. 100,000 items in 2s): NEVER sort, copy, iterate O(N), or build key lists inside query functions! Use direct O(log N) binary search (e.g. Python `bisect_left` / `bisect_right` or pure index binary search without `key=lambda` overhead).",
          "   b) CLI / STDIN-STDOUT TESTS (e.g. main.py interactive menu): Trace EVERY simulated keystroke & expected output line inside ĐỀ BÀI and the READ-ONLY test file character-by-character! Match EXACT item numbering, `|` separators, currency formatting, ordering, and Vietnamese text.",
          "   c) CROSS-FILE CONSISTENCY: Ensure helper modules and entrypoints agree on every function name, return value, and tuple/object layout.",
          "   d) Rewrite EVERY broken section across ALL required target files so 100% of assertions PASS on the very next test run.",
        ].join("\n")
      : "4. Preserve working existing code and complete all missing parts cleanly so 100% of requirements in ĐỀ BÀI pass.",
    "5. ANALYSIS MARKDOWN: If the workspace or ĐỀ BÀI includes `PHAN_TICH.md` (or another analysis/design `.md` file) that has empty tables, placeholders, or TODOs, ALSO output a complete `===FILE: PHAN_TICH.md===` block filled out thoroughly in Vietnamese.",
  ].join("\n");

  const userPrompt = [
    `## BÀI TẬP: ${body.title || "Bài tập lập trình"}`,
    body.courseName ? `Khóa học: ${body.courseName}` : "",
    `## ĐỀ BÀI GỐC (NGUỒN CHÂN LÝ SỐ 1 — BẮT BUỘC BÁM SÁT 100%):\n${cleanedDesc}`,
    codeContextBlocks.length > 0 ? `## CÁC TỆP HIỆN CÓ TRONG WORKSPACE:\n${codeContextBlocks.join("\n\n")}` : "",
    extraInstr
      ? isReviewFixMode
        ? `## NHẬN XÉT GIẢNG VIÊN & PHÂN TÍCH LỖI CẦN SỬA:\n${extraInstr}`
        : `## YÊU CẦU / LOG TEST CẦN SỬA THEO ĐỀ BÀI:\n${extraInstr}`
      : "",
  ]
    .filter(Boolean)
    .join("\n\n");

  const rawCands = [
    aiConfig,
    ...(Array.isArray(aiConfig.fallbackProviders) ? aiConfig.fallbackProviders : []),
  ].filter(isValidCandidateKey);

  // In fix mode, prioritize strongest coding/reasoning models first (Cerebras 120B / Groq 120B / Gemini 3 Flash / Grok 4.7)
  // so failing assertions are actually solved on attempt #1 instead of repeating mistakes on tiny models!
  const isStrongFixCandidate = (c) => {
    const k = String(c?.apiKey || "").trim();
    const u = String(c?.baseUrl || "").toLowerCase();
    return k.startsWith("csk-") || u.includes("cerebras.ai") || k.startsWith("AIza") || k.startsWith("xai-") || u.includes("api.x.ai");
  };
  const candidates = filterReadyCandidates(
    isFixMode
      ? [
          ...rawCands.filter(isStrongFixCandidate),
          ...rawCands.filter((c) => !isStrongFixCandidate(c)),
        ]
      : [
          ...rawCands.filter(isFastLowLatencyCandidate),
          ...rawCands.filter((c) => !isFastLowLatencyCandidate(c)),
        ]
  );

  const cfFirst = shouldTryCloudflareFirst(aiConfig);
  if (cfFirst || candidates.length === 0) {
    try {
      const out = await callCloudflareDefaultAi(systemPrompt, userPrompt, {
        maxTokens: 6144,
      });
      const rawText = out.text;
      const files = [];
      const fileRegex = /===FILE:\s*([^\r\n=]+?)===\r?\n([\s\S]*?)\r?\n?===END_FILE===/gi;
      let fm;
      while ((fm = fileRegex.exec(rawText)) !== null) {
        const cleanPath = String(fm[1] || "").trim().replace(/\\/g, "/").replace(/^\/+/, "");
        if (!cleanPath || isReadOnlyTestPath(cleanPath)) continue;
        const cleanContent = String(fm[2] || "")
          .replace(/^```[a-zA-Z0-9_-]*\r?\n/, "")
          .replace(/\r?\n```\s*$/, "");
        files.push({ path: cleanPath, content: cleanContent });
      }
      if (files.length === 0) {
        const err = new Error(DEFAULT_AI_LIMIT_MSG);
        err.defaultAiUnavailable = true;
        err.httpStatus = 503;
        throw err;
      }
      const sumMatch = rawText.match(/===SUMMARY===\r?\n([\s\S]*?)\r?\n?===END_SUMMARY===/i);
      const summary = sumMatch?.[1]?.trim() || `Đã cập nhật ${files.length} tệp code.`;
      res.setHeader("Cache-Control", "no-store, private");
      res.status(200).json({
        ok: true,
        files,
        summary,
        commitMessage: `Update ${body.title || "homework"}`,
        removedPolicyLines,
        provider: "cloudflare",
        usedModel: out.usedModel,
        activeProviderLabel: out.providerLabel,
        telemetry: out.telemetry,
        durationMs: Date.now() - startedAt,
      });
      return;
    } catch (err) {
      if (candidates.length === 0) {
        sendDefaultAiLimitError(res, err);
        return;
      }
      // Automatically fall back to configured user/system AI keys!
    }
  }

  const runSolveCandidate = async (cand) => {
    const apiKey = String(cand.apiKey || "").split(/[\r\n,;]+/)[0]?.trim() || "";
    const provider = cand.provider || (apiKey.startsWith("AIza") ? "gemini" : "openai");
    let rawText = "";
    let usedModel = "";

    if (provider === "gemini" || apiKey.startsWith("AIza")) {
      const base = (cand.baseUrl || "https://generativelanguage.googleapis.com/v1beta").replace(/\/+$/, "");
      // High-accuracy + fast order: gemini-3-flash-preview (867ms) -> 3.1/3.5-flash-lite (624ms) -> 2.5-flash
      const models = (isFixMode ? pickGeminiStrongModels(cand.model) : pickGeminiFastModels(cand.model)).slice(0, 5);
      let gErr = "Gemini thất bại";
      for (const m of models) {
        try {
          const r = await fetch(
            `${base}/models/${encodeURIComponent(m)}:generateContent?key=${encodeURIComponent(apiKey)}`,
            {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                systemInstruction: { parts: [{ text: systemPrompt }] },
                contents: [{ role: "user", parts: [{ text: userPrompt }] }],
                generationConfig: {
                  ...buildFastGeminiGenCfg(m, 6144, false),
                  temperature: 0,
                },
              }),
              signal: AbortSignal.timeout(18000),
            }
          );
          const d = await r.json().catch(() => null);
          if (!r.ok) {
            gErr = d?.error?.message || `Gemini HTTP ${r.status}`;
            if (r.status === 404 || r.status === 429 || r.status === 503) {
              setCooldown(`gm:${m}`, r.status === 404 ? 15 * 60_000 : 60_000);
            }
            continue;
          }
          const parts = d?.candidates?.[0]?.content?.parts || [];
          rawText = parts.filter((p) => p && !p.thought && typeof p.text === "string").map((p) => p.text).join("");
          if (rawText.trim()) {
            usedModel = m;
            break;
          }
        } catch (mErr) {
          gErr = mErr instanceof Error ? mErr.message : String(mErr);
          setCooldown(`gm:${m}`, 60_000);
          continue;
        }
      }
      if (!rawText.trim()) throw new Error(gErr);
    } else {
      let baseUrl = String(cand.baseUrl || "").trim().replace(/\/+$/, "");
      const isOpenAiDefault = !baseUrl || /^https:\/\/api\.openai\.com\/v1$/i.test(baseUrl);
      const isGroqCand = apiKey.startsWith("gsk_") || baseUrl.includes("api.groq.com");
      const isCerebrasCand = apiKey.startsWith("csk-") || baseUrl.includes("api.cerebras.ai");
      const isGrokCand = apiKey.startsWith("xai-") || baseUrl.includes("api.x.ai");
      if (isOpenAiDefault && !isGroqCand && !isCerebrasCand && !isGrokCand && !apiKey.startsWith("sk-")) {
        throw new Error("API Key ở mục ChatGPT không đúng định dạng OpenAI (sk-...).");
      }
      let tryModels = ["gpt-5-mini"];
      if (isGroqCand) {
        if (isOpenAiDefault) baseUrl = "https://api.groq.com/openai/v1";
        // Always prefer accurate 120B/27B over tiny 20B when solving or fixing homework!
        tryModels = isFixMode
          ? ["openai/gpt-oss-120b", "qwen/qwen3.8-27b", "openai/gpt-oss-20b"]
          : ["qwen/qwen3.8-27b", "openai/gpt-oss-120b", "openai/gpt-oss-20b"];
      } else if (isCerebrasCand) {
        if (isOpenAiDefault) baseUrl = "https://api.cerebras.ai/v1";
        tryModels = ["gpt-oss-120b", "qwen-3.8-27b", "inkling-2-small"];
      } else if (isGrokCand) {
        if (isOpenAiDefault) baseUrl = "https://api.x.ai/v1";
        tryModels = (isFixMode ? pickGrokStrongModels(cand.model) : pickGrokFastModels(cand.model)).slice(0, 3);
      } else {
        if (!baseUrl) baseUrl = "https://api.openai.com/v1";
      }

      // Adaptive budget for Groq 8K TPM free tier; generous 6144 tokens for Cerebras/Grok/OpenAI so code never truncates!
      let promptCap = isGroqCand ? 11000 : 36000;
      let maxTok = isGroqCand ? 3600 : 6144;
      let oErr = "AI thất bại";

      for (const model of tryModels) {
        try {
          const clippedPrompt =
            userPrompt.length > promptCap
              ? `${userPrompt.slice(0, Math.floor(promptCap * 0.7))}\n...(rút gọn để vừa hạn mức 8K TPM)...\n${userPrompt.slice(-Math.floor(promptCap * 0.3))}`
              : userPrompt;
          const r = await fetch(`${baseUrl}/chat/completions`, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${apiKey}`,
            },
            body: JSON.stringify({
              model,
              temperature: 0,
              max_tokens: maxTok,
              messages: [
                { role: "system", content: systemPrompt },
                { role: "user", content: clippedPrompt },
              ],
            }),
            signal: AbortSignal.timeout(14000),
          });
          const d = await r.json().catch(() => null);
          if (!r.ok) {
            oErr = d?.error?.message || `HTTP ${r.status}`;
            if (r.status === 413 || /too large|tokens per minute|tpm/i.test(oErr)) {
              promptCap = Math.max(5500, Math.floor(promptCap * 0.65));
              maxTok = Math.max(2000, Math.floor(maxTok * 0.75));
              continue;
            }
            if (r.status === 401 || r.status === 402 || r.status === 403) break;
            continue;
          }
          rawText = d?.choices?.[0]?.message?.content || "";
          if (rawText.trim()) {
            usedModel = model;
            break;
          }
        } catch (mErr) {
          oErr = mErr instanceof Error ? mErr.message : String(mErr);
          continue;
        }
      }
      if (!rawText.trim()) throw new Error(oErr);
    }

    const files = [];
    const fileRe = /===FILE:\s*([^\r\n=]+?)===\r?\n([\s\S]*?)\r?\n?===END_FILE===/gi;
    let m;
    while ((m = fileRe.exec(rawText)) !== null) {
      const cleanPath = m[1].trim().replace(/\\/g, "/").replace(/^(?:\.\/)+/, "").replace(/^\/+/, "");
      if (!cleanPath || cleanPath.includes("..") || isReadOnlyTestPath(cleanPath)) continue;
      const cleanContent = m[2].replace(/^```[a-zA-Z0-9_-]*\r?\n/, "").replace(/\r?\n```$/, "");
      files.push({ path: cleanPath, content: cleanContent });
    }
    if (files.length === 0) {
      throw new Error("AI không trả về đúng khối ===FILE:...=== — tự động chuyển AI kế tiếp.");
    }
    // Truncation / syntax sanity guard: reject cut-off files (unclosed ===FILE: or unbalanced Python triple-quotes)
    const openFileMarkers = (rawText.match(/===FILE:/gi) || []).length;
    const closeFileMarkers = (rawText.match(/===END_FILE===/gi) || []).length;
    if (openFileMarkers > closeFileMarkers && candidates.length > 1) {
      throw new Error("AI trả về tệp bị cắt cụt (thiếu ===END_FILE===) — tự động chuyển AI kế tiếp.");
    }
    for (const f of files) {
      if (f.path.toLowerCase().endsWith(".py")) {
        const tqDouble = (f.content.match(/"""/g) || []).length;
        const tqSingle = (f.content.match(/'''/g) || []).length;
        if ((tqDouble % 2 !== 0 || tqSingle % 2 !== 0) && candidates.length > 1) {
          throw new Error(`Tệp ${f.path} bị cắt cụt chuỗi docstring — tự động chuyển AI kế tiếp.`);
        }
      }
    }
    // Quality gate: reject incomplete stubs (# TODO / NotImplementedError) in fix mode so a better AI wins!
    if (isFixMode) {
      const hasStub = files.some(
        (f) =>
          !/\.md$/i.test(f.path) &&
          (/\braise\s+NotImplementedError\b/i.test(f.content) ||
            /(?:#|\/\/)\s*TODO\s*:/i.test(f.content))
      );
      if (hasStub && candidates.length > 1) {
        throw new Error("AI trả về code còn TODO/NotImplementedError — tự động chuyển AI kế tiếp.");
      }
      // Reject if AI skipped required target code files (e.g. returned only 1 of 2 files)
      if (editableFileNames.length > 1) {
        const returnedBases = new Set(
          files.map((f) => f.path.replace(/\\/g, "/").split("/").pop()?.toLowerCase() || "")
        );
        const missingCount = editableFileNames.filter(
          (reqPath) => !returnedBases.has(reqPath.replace(/\\/g, "/").split("/").pop()?.toLowerCase() || "")
        ).length;
        if (missingCount > 0 && missingCount === editableFileNames.length) {
          throw new Error("AI không trả về file bài làm bắt buộc — tự động chuyển AI kế tiếp.");
        }
      }
    }
    const sumMatch = rawText.match(/===SUMMARY===\r?\n([\s\S]*?)\r?\n?===END_SUMMARY===/i);
    const summary = sumMatch?.[1]?.trim() || `Đã cập nhật ${files.length} tệp code.`;
    const pLabel = formatFallbackProviderLabel(cand);
    return {
      files,
      summary,
      provider,
      usedModel: cfFirst ? `Fallback: ${pLabel} · ${usedModel}` : usedModel,
      activeProviderLabel: cfFirst ? `Fallback: ${pLabel}` : pLabel,
    };
  };

  // Race top 2 ready providers in PARALLEL so the fastest available model wins immediately!
  const errors = [];
  const primaryBatch = candidates.slice(0, 2);
  const restBatch = candidates.slice(2);

  try {
    const winner = await Promise.any(
      primaryBatch.map((cand) =>
        runSolveCandidate(cand).catch((err) => {
          const msg = err instanceof Error ? err.message : String(err);
          markCandidateFailed(cand, msg);
          errors.push(msg);
          throw err;
        })
      )
    );
    res.setHeader("Cache-Control", "no-store, private");
    res.status(200).json({
      ok: true,
      ...winner,
      commitMessage: `Update ${body.title || "homework"}`,
      removedPolicyLines,
      durationMs: Date.now() - startedAt,
    });
    return;
  } catch {
    for (const cand of restBatch) {
      try {
        const winner = await runSolveCandidate(cand);
        res.setHeader("Cache-Control", "no-store, private");
        res.status(200).json({
          ok: true,
          ...winner,
          commitMessage: `Update ${body.title || "homework"}`,
          removedPolicyLines,
          durationMs: Date.now() - startedAt,
        });
        return;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        markCandidateFailed(cand, msg);
        errors.push(msg);
      }
    }
  }

  res.status(503).json({
    ok: false,
    defaultAiUnavailable: true,
    code: "DEFAULT_AI_LIMIT",
    error: cfFirst ? DEFAULT_AI_LIMIT_MSG : errors.join(" | ") || "AI không sửa được bài tập này.",
  });
}

function runNodeOnVercel(files, entryFile, stdinText) {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rk-vrun-"));
    try {
      const written = [];
      for (const f of files.slice(0, 30)) {
        const rel = String(f?.path || "").replace(/\\/g, "/").replace(/^\/+/, "");
        if (!rel || rel.includes("..") || path.isAbsolute(rel)) continue;
        const full = path.resolve(tmpDir, rel);
        if (!full.startsWith(tmpDir)) continue;
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, String(f?.content ?? ""), "utf-8");
        written.push(rel);
      }
      const target = written.includes(entryFile) ? entryFile : written[0];
      if (!target) {
        resolve({ ok: false, runner: "node", entryFile, exitCode: 1, stdout: "", stderr: "Không tìm thấy file.", durationMs: 0 });
        return;
      }
      let stdout = "";
      let stderr = "";
      let done = false;
      // Strict minimal env allowlist — NEVER pass process.env secrets (CF_API_TOKEN, BACKEND_URL, etc.) to user code!
      const safeNodeEnv = {
        PATH: process.env.PATH || "/usr/local/bin:/usr/bin:/bin",
        NODE_ENV: "sandbox",
        LANG: "en_US.UTF-8",
      };
      const targetAbs = path.resolve(tmpDir, target);
      const child = spawn(process.execPath, [path.basename(targetAbs)], {
        cwd: path.dirname(targetAbs),
        env: safeNodeEnv,
        stdio: ["pipe", "pipe", "pipe"],
      });
      const timer = setTimeout(() => {
        try { child.kill("SIGKILL"); } catch {}
      }, 6000);
      child.stdout.on("data", (c) => { if (stdout.length < 60000) stdout += c.toString("utf-8"); });
      child.stderr.on("data", (c) => { if (stderr.length < 60000) stderr += c.toString("utf-8"); });
      child.on("close", (code) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
        resolve({
          ok: code === 0,
          runner: "node (vercel)",
          entryFile: target,
          exitCode: typeof code === "number" ? code : 1,
          stdout,
          stderr,
          durationMs: Date.now() - startedAt,
        });
      });
      child.on("error", (err) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
        resolve({ ok: false, runner: "node", entryFile: target, exitCode: 1, stdout, stderr: err.message, durationMs: Date.now() - startedAt });
      });
      if (stdinText) child.stdin.write(stdinText);
      child.stdin.end();
    } catch (err) {
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
      resolve({ ok: false, runner: "node", entryFile, exitCode: 1, stdout: "", stderr: String(err), durationMs: Date.now() - startedAt });
    }
  });
}

async function handleDirectAuthVerify(req, bodyBuffer, res) {
  let body = {};
  if (bodyBuffer) {
    try { body = JSON.parse(bodyBuffer.toString("utf-8")); } catch {}
  }
  const rawToken = String(
    body.accessToken || req.headers["x-lms-access-token"] || ""
  ).replace(/^Bearer\s+/i, "").trim();
  if (!rawToken) {
    res.status(401).json({ ok: false, error: "Chưa nhập Access Token LMS." });
    return;
  }
  const lmsBase = String(
    body.baseUrl || req.headers["x-lms-base-url"] || "https://lms-student.rikkei.edu.vn"
  ).trim().replace(/\/+$/, "");

  // Decode JWT payload locally
  let jwtInfo = { validJwt: false };
  try {
    const parts = rawToken.split(".");
    if (parts.length === 3) {
      const header = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf-8"));
      const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf-8"));
      const nowSec = Math.floor(Date.now() / 1000);
      const exp = typeof payload.exp === "number" ? payload.exp : undefined;
      jwtInfo = {
        validJwt: true,
        header,
        payload,
        exp,
        iat: typeof payload.iat === "number" ? payload.iat : undefined,
        isExpired: exp ? exp <= nowSec : false,
        expiresInSeconds: exp ? exp - nowSec : undefined,
        sub: payload.userId || payload.sub,
      };
    }
  } catch {
    // ignore malformed JWT
  }

  try {
    const r = await fetch(`${lmsBase}/v1/student/profile/me`, {
      headers: { Authorization: `Bearer ${rawToken}`, Accept: "application/json" },
      signal: AbortSignal.timeout(12000),
    });
    const d = await r.json().catch(() => null);
    if (!r.ok) {
      res.status(r.status).json({
        ok: false,
        jwtInfo,
        error: d?.message || `LMS từ chối token (HTTP ${r.status}).`,
        traces: [],
      });
      return;
    }
    const profile = d?.data && typeof d.data === "object" ? d.data : d;
    res.setHeader("Cache-Control", "no-store, private");
    res.status(200).json({ ok: true, jwtInfo, profile, traces: [] });
  } catch (err) {
    res.status(502).json({
      ok: false,
      jwtInfo,
      error: `Không kết nối được Rikkei LMS: ${err instanceof Error ? err.message : String(err)}`,
      traces: [],
    });
  }
}

async function handleDirectHomeworkScan(courseId, req, bodyBuffer, res) {
  const startedAt = Date.now();
  const rawToken = String(req.headers["x-lms-access-token"] || "").replace(/^Bearer\s+/i, "").trim();
  if (!rawToken) {
    res.status(401).json({ ok: false, error: "Chưa cấu hình Access Token." });
    return;
  }
  const lmsBase = String(req.headers["x-lms-base-url"] || "https://lms-student.rikkei.edu.vn")
    .trim()
    .replace(/\/+$/, "");

  let body = {};
  if (bodyBuffer) {
    try { body = JSON.parse(bodyBuffer.toString("utf-8")); } catch {}
  }
  const passedSessions = Array.isArray(body.sessions) ? body.sessions : [];
  if (passedSessions.length === 0) return false; // fall back to backend when sessions weren't provided

  const lmsHeaders = {
    Authorization: `Bearer ${rawToken}`,
    Accept: "application/json",
  };

  // Fire ALL unlocked sessions in ONE single parallel wave directly from Vercel -> Rikkei LMS (3.5s per-session cap!)
  const settled = await Promise.all(
    passedSessions.map(async (s) => {
      const sid = String(s?.id || "").trim();
      if (!sid) return null;
      try {
        const r = await fetch(
          `${lmsBase}/v1/student/homework/session/${encodeURIComponent(sid)}`,
          { headers: lmsHeaders, signal: AbortSignal.timeout(6000) }
        );
        if (!r.ok) return null;
        const json = await r.json().catch(() => null);
        const data = json?.data && typeof json.data === "object" ? json.data : json;
        if (!data || typeof data !== "object") return null;
        const items = Array.isArray(data.items) ? data.items : [];
        const prog = data.progress && typeof data.progress === "object" ? data.progress : {};
        const sr = data.sessionResult && typeof data.sessionResult === "object" ? data.sessionResult : null;
        const totalCount = typeof prog.totalCount === "number" ? prog.totalCount : items.length;
        if (totalCount === 0 && !data.canOrder) return null;
        return {
          sessionId: sid,
          sessionName: String(s.name || ""),
          position: Number(s.position) || 0,
          totalCount,
          submittedCount: typeof prog.submittedCount === "number" ? prog.submittedCount : 0,
          progressPct: typeof prog.progressPct === "number" ? prog.progressPct : 0,
          canOrder: Boolean(data.canOrder),
          defaultDueAt: typeof data.defaultDueAt === "string" ? data.defaultDueAt : null,
          closed: Boolean(sr?.closedAt),
          sessionResultStatus: typeof sr?.status === "string" ? sr.status : null,
        };
      } catch {
        return null;
      }
    })
  );

  const results = settled.filter(Boolean).sort((a, b) => b.position - a.position);
  res.setHeader("Cache-Control", "no-store, private");
  res.status(200).json({
    ok: true,
    courseId,
    sessionsWithHomework: results,
    durationMs: Date.now() - startedAt,
    traces: [],
  });
  return true;
}

async function handleDirectGithubFetchStarter(req, bodyBuffer, res) {
  let body = {};
  if (bodyBuffer) {
    try { body = JSON.parse(bodyBuffer.toString("utf-8")); } catch {}
  }
  const starterUrl = String(body.url || "").trim();
  const m = starterUrl.match(
    /^https?:\/\/github\.com\/([^/]+)\/([^/]+)(?:\/(?:tree|blob)\/([^/]+)(?:\/(.*))?)?$/i
  );
  if (!m) {
    res.status(200).json({ ok: true, url: starterUrl, files: [] });
    return;
  }
  const safeDecodeSegment = (s) => {
    try {
      return decodeURIComponent(s);
    } catch {
      return s;
    }
  };
  const owner = safeDecodeSegment(m[1]);
  const repo = safeDecodeSegment(m[2].replace(/\.git$/i, ""));
  const ref = safeDecodeSegment(m[3] || "main");
  const subPath = (m[4] || "")
    .replace(/^\/+|\/+$/g, "")
    .split("/")
    .filter(Boolean)
    .map(safeDecodeSegment)
    .join("/");
  const rawToken = String(req.headers["x-github-token"] || "").trim();

  const headers = {
    Accept: "application/vnd.github+json",
    "User-Agent": "Rikkei-LMS-Studio",
    ...(rawToken ? { Authorization: `Bearer ${rawToken}` } : {}),
  };

  const encodePath = (p) =>
    p
      .replace(/\\/g, "/")
      .replace(/^\/+|\/+$/g, "")
      .split("/")
      .filter(Boolean)
      .map((seg) => encodeURIComponent(safeDecodeSegment(seg)))
      .join("/");

  const files = [];
  const crawl = async (currentPath, depth) => {
    if (depth > 2 || files.length >= 12) return;
    const apiPath = currentPath
      ? `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents/${encodePath(currentPath)}?ref=${encodeURIComponent(ref)}`
      : `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents?ref=${encodeURIComponent(ref)}`;
    const r = await fetch(`https://api.github.com${apiPath}`, {
      headers,
      signal: AbortSignal.timeout(10000),
    }).catch(() => null);
    if (!r || !r.ok) return;
    const data = await r.json().catch(() => null);
    if (!data) return;
    const entries = Array.isArray(data) ? data : [data];

    const fileEntries = [];
    const dirEntries = [];
    for (const e of entries) {
      if (!e || typeof e !== "object") continue;
      if (e.type === "dir") dirEntries.push(e);
      else if (e.type === "file" && Number(e.size || 0) <= 80000) fileEntries.push(e);
    }

    const take = fileEntries.slice(0, Math.max(0, 12 - files.length));
    const fetched = await Promise.all(
      take.map(async (e) => {
        const pathStr = String(e.path || "");
        const relName =
          subPath && pathStr.startsWith(`${subPath}/`)
            ? pathStr.slice(subPath.length + 1)
            : String(e.name || pathStr);
        if (!relName) return null;
        let content = "";
        if (typeof e.content === "string" && e.encoding === "base64") {
          content = Buffer.from(e.content.replace(/\n/g, ""), "base64").toString("utf8");
        } else if (typeof e.download_url === "string" && e.download_url) {
          const rawRes = await fetch(e.download_url, {
            headers,
            signal: AbortSignal.timeout(8000),
          }).catch(() => null);
          if (rawRes && rawRes.ok) content = await rawRes.text();
        }
        return { path: relName, content };
      })
    );
    for (const f of fetched) {
      if (f) files.push(f);
    }

    for (const d of dirEntries) {
      if (files.length >= 12) break;
      if (d.path) await crawl(String(d.path), depth + 1);
    }
  };

  await crawl(subPath, 0);
  res.setHeader("Cache-Control", "no-store, private");
  res.status(200).json({ ok: true, url: starterUrl, files });
}

async function handleDirectBenchmarkGemini(bodyBuffer, res) {
  let body = {};
  if (bodyBuffer) {
    try { body = JSON.parse(bodyBuffer.toString("utf-8")); } catch {}
  }
  const rawKey = String(body.apiKey || "").split(/[\r\n,;]+/)[0]?.trim() || "";
  if (!rawKey) {
    res.status(400).json({ ok: false, error: "Chưa nhập Gemini API Key." });
    return;
  }
  const base = String(body.baseUrl || "https://generativelanguage.googleapis.com/v1beta")
    .trim()
    .replace(/\/+$/, "");
  const models =
    Array.isArray(body.models) && body.models.length > 0
      ? body.models.map((m) => String(m || "").trim()).filter(Boolean).slice(0, 10)
      : GEMINI_BENCHMARK_MODELS;

  const results = await Promise.all(
    models.map(async (m) => {
      const t0 = Date.now();
      try {
        const lower = m.toLowerCase();
        const isMinimalLite =
          lower.includes("flash-lite") || lower === "gemini-3-flash-preview" || lower === "gemini-3-flash";
        const r = await fetch(
          `${base}/models/${encodeURIComponent(m)}:generateContent?key=${encodeURIComponent(rawKey)}`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              contents: [{ role: "user", parts: [{ text: "OK" }] }],
              generationConfig: buildFastGeminiGenCfg(m, isMinimalLite ? 8 : 256, false),
            }),
            signal: AbortSignal.timeout(15000),
          }
        );
        const durationMs = Date.now() - t0;
        const d = await r.json().catch(() => null);
        if (!r.ok) {
          const errMsg = d?.error?.message || `HTTP ${r.status}`;
          if (r.status === 404 || r.status === 429 || r.status === 503) {
            setCooldown(`gm:${m}`, r.status === 404 ? 15 * 60_000 : 60_000);
          }
          return { model: m, ok: false, status: r.status, durationMs, error: errMsg.slice(0, 120) };
        }
        const cand0 = d?.candidates?.[0];
        const parts = cand0?.content?.parts || [];
        const text = parts.filter((p) => p && typeof p.text === "string").map((p) => p.text).join("").trim();
        const hasValidCandidate = Boolean(text || cand0?.finishReason);
        return {
          model: m,
          ok: hasValidCandidate,
          status: r.status,
          durationMs,
          error: hasValidCandidate ? undefined : "Trả rỗng",
        };
      } catch (err) {
        return {
          model: m,
          ok: false,
          status: 0,
          durationMs: Date.now() - t0,
          error: (err instanceof Error ? err.message : String(err)).slice(0, 120),
        };
      }
    })
  );

  const okSorted = results.filter((x) => x.ok).sort((a, b) => a.durationMs - b.durationMs);
  const fastestModel = okSorted[0]?.model || null;
  res.setHeader("Cache-Control", "no-store, private");
  res.status(200).json({
    ok: okSorted.length > 0,
    fastestModel,
    fastestMs: okSorted[0]?.durationMs ?? null,
    results: [...okSorted, ...results.filter((x) => !x.ok)],
  });
}

async function handleDirectBenchmarkGrok(bodyBuffer, res) {
  let body = {};
  if (bodyBuffer) {
    try { body = JSON.parse(bodyBuffer.toString("utf-8")); } catch {}
  }
  const rawKey = String(body.apiKey || "").split(/[\r\n,;]+/)[0]?.trim() || "";
  if (!rawKey) {
    res.status(400).json({ ok: false, error: "Chưa nhập Grok API Key." });
    return;
  }
  const base = String(body.baseUrl || "https://api.x.ai/v1").trim().replace(/\/+$/, "");
  const models =
    Array.isArray(body.models) && body.models.length > 0
      ? body.models.map((m) => String(m || "").trim()).filter(Boolean).slice(0, 10)
      : GROK_BENCHMARK_MODELS;

  const results = await Promise.all(
    models.map(async (m) => {
      const t0 = Date.now();
      try {
        const r = await fetch(`${base}/chat/completions`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${rawKey}`,
          },
          body: JSON.stringify({
            model: m,
            temperature: 0.1,
            max_tokens: 8,
            messages: [{ role: "user", content: "Reply OK" }],
          }),
          signal: AbortSignal.timeout(8000),
        });
        const durationMs = Date.now() - t0;
        const d = await r.json().catch(() => null);
        if (!r.ok) {
          const errMsg = d?.error?.message || d?.error || `HTTP ${r.status}`;
          if (r.status === 404 || r.status === 429 || r.status === 503) {
            setCooldown(`gk:${m}`, r.status === 404 ? 15 * 60_000 : 60_000);
          }
          return { model: m, ok: false, status: r.status, durationMs, error: String(errMsg).slice(0, 120) };
        }
        const text = String(d?.choices?.[0]?.message?.content || "").trim();
        return { model: m, ok: Boolean(text), status: r.status, durationMs, error: text ? undefined : "Trả rỗng" };
      } catch (err) {
        return {
          model: m,
          ok: false,
          status: 0,
          durationMs: Date.now() - t0,
          error: (err instanceof Error ? err.message : String(err)).slice(0, 120),
        };
      }
    })
  );

  const okSorted = results.filter((x) => x.ok).sort((a, b) => a.durationMs - b.durationMs);
  const fastestModel = okSorted[0]?.model || null;
  res.setHeader("Cache-Control", "no-store, private");
  res.status(200).json({
    ok: okSorted.length > 0,
    fastestModel,
    fastestMs: okSorted[0]?.durationMs ?? null,
    results: [...okSorted, ...results.filter((x) => !x.ok)],
  });
}

async function handleDirectBenchmarkCerebras(bodyBuffer, res) {
  let body = {};
  if (bodyBuffer) {
    try { body = JSON.parse(bodyBuffer.toString("utf-8")); } catch {}
  }
  const rawKey = String(body.apiKey || "").split(/[\r\n,;]+/)[0]?.trim() || "";
  if (!rawKey) {
    res.status(400).json({ ok: false, error: "Chưa nhập Cerebras API Key." });
    return;
  }
  const base = String(body.baseUrl || "https://api.cerebras.ai/v1").trim().replace(/\/+$/, "");
  const models =
    Array.isArray(body.models) && body.models.length > 0
      ? body.models.map((m) => String(m || "").trim()).filter(Boolean).slice(0, 10)
      : ["gpt-oss-120b", "inkling-2-small", "qwen-3.8-27b"];

  const results = await Promise.all(
    models.map(async (m) => {
      const t0 = Date.now();
      try {
        const r = await fetch(`${base}/chat/completions`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${rawKey}`,
          },
          body: JSON.stringify({
            model: m,
            temperature: 0.1,
            max_tokens: 8,
            messages: [{ role: "user", content: "OK" }],
          }),
          signal: AbortSignal.timeout(10000),
        });
        const durationMs = Date.now() - t0;
        const d = await r.json().catch(() => null);
        if (!r.ok) {
          const errMsg = d?.error?.message || d?.message || `HTTP ${r.status}`;
          return { model: m, ok: false, status: r.status, durationMs, error: String(errMsg).slice(0, 120) };
        }
        const text = String(d?.choices?.[0]?.message?.content || "").trim();
        return { model: m, ok: Boolean(text), status: r.status, durationMs, error: text ? undefined : "Trả rỗng" };
      } catch (err) {
        return {
          model: m,
          ok: false,
          status: 0,
          durationMs: Date.now() - t0,
          error: (err instanceof Error ? err.message : String(err)).slice(0, 120),
        };
      }
    })
  );

  const okSorted = results.filter((x) => x.ok).sort((a, b) => a.durationMs - b.durationMs);
  res.setHeader("Cache-Control", "no-store, private");
  res.status(200).json({
    ok: okSorted.length > 0,
    fastestModel: okSorted[0]?.model || null,
    fastestMs: okSorted[0]?.durationMs ?? null,
    results: [...okSorted, ...results.filter((x) => !x.ok)],
  });
}

/**
 * Vercel Serverless Same-Origin Proxy -> Backend (Render / Railway / Fly.io)
 * Works 100% reliably on Vite + Vercel Functions via rewrite:
 *   /api/(.*) -> /api/proxy?__path=$1
 * Set BACKEND_URL in Vercel Project Settings -> Environment Variables.
 */
export default async function handler(req, res) {
  // Reconstruct exact upstream path + query params cleanly
  const parsed = new URL(req.url || "/api/proxy", "http://localhost");
  const rawSubPath = parsed.searchParams.get("__path") || "";
  parsed.searchParams.delete("__path");

  const normalizedSubPath = rawSubPath.replace(/^\/+/, "");

  let bodyBuffer = undefined;
  if (req.method !== "GET" && req.method !== "HEAD") {
    const chunks = [];
    for await (const chunk of req) {
      chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
    }
    if (chunks.length > 0) {
      bodyBuffer = Buffer.concat(chunks);
    }
  }

  // Direct PTTC1 Moodle LMS endpoints on Vercel Serverless (~0.4s, zero Render cold start!)
  if (normalizedSubPath.startsWith("pttc1/")) {
    const handledPttc1 = await handleDirectPttc1Route(normalizedSubPath, req, bodyBuffer, parsed, res);
    if (handledPttc1) return;
  }

  // Direct auth verify on Vercel Serverless (~250ms, never times out waiting for Render cold start!)
  if (req.method === "POST" && normalizedSubPath === "auth/verify") {
    await handleDirectAuthVerify(req, bodyBuffer, res);
    return;
  }

  // Direct parallel homework scan on Vercel Serverless (0 Render hop, ~0.4-1.2s for 30 sessions!)
  const hwScanMatch = normalizedSubPath.match(/^lms\/courses\/([^/]+)\/homeworks-scan$/);
  if (req.method === "POST" && hwScanMatch) {
    const handled = await handleDirectHomeworkScan(decodeURIComponent(hwScanMatch[1]), req, bodyBuffer, res);
    if (handled) return;
  }

  // Direct GitHub starter/submission code fetch on Vercel Serverless (~250ms parallel, 0 Render hop!)
  if (req.method === "POST" && normalizedSubPath === "github/fetch-starter") {
    await handleDirectGithubFetchStarter(req, bodyBuffer, res);
    return;
  }

  // Safe status check for backend default Cloudflare Workers AI (NEVER exposes CF_API_TOKEN!)
  if (req.method === "GET" && normalizedSubPath === "ai/default-status") {
    res.setHeader("Cache-Control", "no-store, private");
    res.status(200).json({
      ok: true,
      available: Boolean(getCloudflareApiToken()),
      provider: "Cloudflare Workers AI",
      model: CF_DEFAULT_MODEL,
    });
    return;
  }

  // Direct parallel speed benchmark for Gemini 4 & 3.x / xAI Grok models (~1-3s!)
  if (req.method === "POST" && normalizedSubPath === "ai/benchmark-gemini") {
    await handleDirectBenchmarkGemini(bodyBuffer, res);
    return;
  }
  if (req.method === "POST" && normalizedSubPath === "ai/benchmark-grok") {
    await handleDirectBenchmarkGrok(bodyBuffer, res);
    return;
  }
  if (req.method === "POST" && normalizedSubPath === "ai/benchmark-cerebras") {
    await handleDirectBenchmarkCerebras(bodyBuffer, res);
    return;
  }

  // Handle ALL AI endpoints DIRECTLY on Vercel Serverless (0 Render hop, ~1-5s, full Multi-AI Failover!)
  if (req.method === "POST" && normalizedSubPath === "ai/code-complete") {
    await handleDirectCodeComplete(bodyBuffer, res);
    return;
  }
  if (req.method === "POST" && normalizedSubPath === "ai/inline-edit") {
    await handleDirectInlineEdit(bodyBuffer, res);
    return;
  }
  if (req.method === "POST" && normalizedSubPath === "ai/analyze-review") {
    await handleDirectAnalyzeReview(bodyBuffer, res);
    return;
  }
  if (req.method === "POST" && normalizedSubPath === "ai/solve-homework") {
    await handleDirectSolveHomework(bodyBuffer, res);
    return;
  }

  const backendBase = (process.env.BACKEND_URL || "").trim().replace(/\/+$/, "");
  if (!backendBase) {
    res.status(500).json({
      ok: false,
      error:
        "Thiếu biến môi trường BACKEND_URL trên Vercel (ví dụ: https://rikkei-lms-backend.onrender.com).",
    });
    return;
  }

  const queryString = parsed.searchParams.toString();
  const targetUrl = `${backendBase}/api/${normalizedSubPath}${queryString ? `?${queryString}` : ""}`;

  // Strict ALLOWLIST: forward ONLY minimum app headers.
  // Drops ALL client IP headers (x-forwarded-for, x-real-ip, cf-connecting-ip, forwarded, x-vercel-*),
  // browser fingerprint headers (user-agent, sec-ch-ua*, accept-language), cookies, referer, and origin.
  const ALLOWED_REQUEST_HEADERS = new Set([
    "content-type",
    "accept",
    "authorization",
    "x-lms-access-token",
    "x-lms-refresh-token",
    "x-lms-base-url",
    "x-lms-delay-ms",
    "x-file-name",
    "x-file-type",
    "x-github-token",
    "x-pttc1-moodle-session",
    "x-pttc1-moodle-id",
    "x-pttc1-base-url",
    "x-pttc1-delay-ms",
  ]);
  const forwardHeaders = {};
  for (const [key, value] of Object.entries(req.headers || {})) {
    if (value === undefined) continue;
    const lower = key.toLowerCase();
    if (!ALLOWED_REQUEST_HEADERS.has(lower)) {
      continue;
    }
    forwardHeaders[lower] = Array.isArray(value) ? value.join(", ") : String(value);
  }

  try {
    const upstream = await fetch(targetUrl, {
      method: req.method,
      headers: forwardHeaders,
      body: bodyBuffer,
      redirect: "manual",
    });

    // Smart Fallback when Render hasn't redeployed /api/homework/run-code yet (404):
    // - .py -> transparently forward to existing Render /api/homework/run-python
    // - .js/.mjs/.cjs -> execute directly in Vercel Serverless Node.js
    // - .c/.cpp/.sql/.ts -> show clear Vietnamese deploy hint instead of raw HTML 404
    if (
      req.method === "POST" &&
      normalizedSubPath === "homework/run-code" &&
      upstream.status === 404 &&
      bodyBuffer
    ) {
      let parsedBody = {};
      try { parsedBody = JSON.parse(bodyBuffer.toString("utf-8")); } catch {}
      const entry = String(parsedBody.entryFile || "");
      const ext = path.extname(entry).toLowerCase();

      if (ext === ".py") {
        const pyRes = await fetch(`${backendBase}/api/homework/run-python`, {
          method: "POST",
          headers: { ...forwardHeaders, "content-type": "application/json" },
          body: bodyBuffer,
        });
        const pyJson = await pyRes.json().catch(() => null);
        if (pyJson && typeof pyJson === "object") {
          res.status(pyRes.status).json({ runner: "python3", ...pyJson });
          return;
        }
      } else if (ext === ".js" || ext === ".mjs" || ext === ".cjs") {
        const jsOut = await runNodeOnVercel(
          Array.isArray(parsedBody.files) ? parsedBody.files : [],
          entry,
          typeof parsedBody.stdin === "string" ? parsedBody.stdin : ""
        );
        res.status(200).json(jsOut);
        return;
      } else {
        res.status(200).json({
          ok: false,
          runner: ext.replace(".", "") || "runner",
          entryFile: entry,
          exitCode: 1,
          stdout: "",
          stderr:
            "Backend trên Render vẫn đang chạy bản cũ (chưa có /api/homework/run-code và gcc/g++/sqlite3). Hãy vào dashboard Render → bấm 'Manual Deploy' (Deploy latest commit) để kích hoạt chạy C / C++ / TypeScript / SQL!",
          durationMs: 0,
        });
        return;
      }
    }

    res.status(upstream.status);
    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, private");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("X-Content-Type-Options", "nosniff");
    upstream.headers.forEach((val, key) => {
      const lower = key.toLowerCase();
      if (
        lower === "transfer-encoding" ||
        lower === "content-encoding" ||
        lower === "content-length" ||
        lower === "connection" ||
        lower === "x-powered-by" ||
        lower === "server" ||
        lower === "via"
      ) {
        return;
      }
      res.setHeader(key, val);
    });

    if (!upstream.body) {
      res.end();
      return;
    }

    const nodeStream = Readable.fromWeb(upstream.body);
    await pipeline(nodeStream, res);
  } catch (err) {
    res.status(502).json({
      ok: false,
      error: `Không kết nối được máy chủ xử lý: ${err instanceof Error ? err.message : String(err)}`,
    });
  }
}
