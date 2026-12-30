import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const config = {
  api: {
    bodyParser: false,
  },
};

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

async function callDirectAiForCompletion(cand, systemPrompt, userPrompt) {
  const apiKey = String(cand.apiKey || "").split(/[\r\n,;]+/)[0]?.trim() || "";
  if (!apiKey) throw new Error("Thiếu API Key.");

  const provider = cand.provider || (apiKey.startsWith("AIza") ? "gemini" : "openai");

  if (provider === "gemini" || apiKey.startsWith("AIza")) {
    const base = (cand.baseUrl || "https://generativelanguage.googleapis.com/v1beta").replace(/\/+$/, "");
    const reqModel = String(cand.model || "").trim();
    const isAuto = !reqModel || reqModel === "auto-fastest" || reqModel === "auto";
    const models = isAuto
      ? ["gemini-2.5-flash-lite", "gemini-2.5-flash", "gemini-3.5-flash-lite", "gemini-2.0-flash"]
      : [reqModel, "gemini-2.5-flash-lite", "gemini-2.5-flash"];

    let lastErr = "Gemini thất bại";
    for (const m of [...new Set(models)]) {
      const cleanM = m.replace(/^models\//i, "");
      const url = `${base}/models/${encodeURIComponent(cleanM)}:generateContent?key=${encodeURIComponent(apiKey)}`;
      const genCfg = {
        temperature: 0.12,
        maxOutputTokens: 160,
        ...(cleanM.includes("2.5") && !cleanM.includes("pro")
          ? { thinkingConfig: { thinkingBudget: 0 } }
          : {}),
      };
      const r = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: systemPrompt }] },
          contents: [{ role: "user", parts: [{ text: userPrompt }] }],
          generationConfig: genCfg,
        }),
        signal: AbortSignal.timeout(7000),
      });
      const d = await r.json().catch(() => null);
      if (!r.ok) {
        lastErr = d?.error?.message || `Gemini HTTP ${r.status}`;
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
    models = isAuto || /^gpt-4|^gemini-/i.test(reqModel)
      ? ["llama-3.1-8b-instant", "llama-3.3-70b-versatile"]
      : [reqModel, "llama-3.1-8b-instant"];
  } else if (apiKey.startsWith("xai-") || baseUrl.includes("api.x.ai")) {
    if (isOpenAiDefault) baseUrl = "https://api.x.ai/v1";
    models = isAuto || /^gpt-4|^gemini-/i.test(reqModel)
      ? ["grok-4.3-non-reasoning", "grok-3-mini", "grok-3"]
      : [reqModel, "grok-3-mini"];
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
        temperature: 0.12,
        max_tokens: 160,
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content: userPrompt },
        ],
      }),
      signal: AbortSignal.timeout(7000),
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

  const prefixTrim = String(body.prefix || "").slice(-1100);
  const suffixTrim = String(body.suffix || "").slice(0, 280);
  const hintTrim = String(body.homeworkHint || "").trim().slice(0, 300);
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
  ].filter((c) => c && c.provider && c.provider !== "ollama" && String(c.apiKey || "").trim());

  // Prioritize Groq first for ultra-fast inline completion (~0.2s)
  const isGroq = (c) =>
    String(c.apiKey || "").trim().startsWith("gsk_") ||
    String(c.baseUrl || "").includes("api.groq.com");
  const candidates = [...rawCands.filter(isGroq), ...rawCands.filter((c) => !isGroq(c))];

  if (candidates.length === 0) {
    res.status(400).json({ ok: false, error: "Chưa có AI API Key (Gemini / Groq / ChatGPT / Grok)." });
    return;
  }

  const errors = [];
  for (const cand of candidates) {
    try {
      const out = await callDirectAiForCompletion(cand, systemPrompt, userPrompt);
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
        durationMs: Date.now() - startedAt,
      });
      return;
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err));
    }
  }

  res.status(502).json({ ok: false, error: errors.join(" | ") || "Không gợi ý được code." });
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

  const candidates = [
    aiConfig,
    ...(Array.isArray(aiConfig.fallbackProviders) ? aiConfig.fallbackProviders : []),
  ].filter((c) => c && c.provider && c.provider !== "ollama" && String(c.apiKey || "").trim());

  const errors = [];
  for (const cand of candidates) {
    try {
      const out = await callDirectAiForCompletion(cand, systemPrompt, userPrompt);
      const replacement = out.text
        .replace(/^```[a-zA-Z0-9_-]*\r?\n/, "")
        .replace(/\r?\n```$/, "");
      res.setHeader("Cache-Control", "no-store, private");
      res.status(200).json({
        ok: true,
        replacement,
        note: "Đã cập nhật đoạn code.",
        usedModel: out.usedModel,
        durationMs: Date.now() - startedAt,
      });
      return;
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err));
    }
  }

  res.status(502).json({ ok: false, error: errors.join(" | ") || "Không sửa được đoạn code." });
}

function runNodeOnVercel(files, entryFile, stdinText) {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rk-vrun-"));
    try {
      const written = [];
      for (const f of files) {
        const rel = String(f?.path || "").replace(/\\/g, "/").replace(/^\/+/, "");
        if (!rel || rel.includes("..")) continue;
        const full = path.join(tmpDir, rel);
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
      const child = spawn(process.execPath, [target], { cwd: tmpDir, stdio: ["pipe", "pipe", "pipe"] });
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

  // Handle Copilot inline autocomplete & inline edit DIRECTLY on Vercel Serverless (0 Render hop, never 404s!)
  if (req.method === "POST" && normalizedSubPath === "ai/code-complete") {
    await handleDirectCodeComplete(bodyBuffer, res);
    return;
  }
  if (req.method === "POST" && normalizedSubPath === "ai/inline-edit") {
    await handleDirectInlineEdit(bodyBuffer, res);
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
    "x-github-token",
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
