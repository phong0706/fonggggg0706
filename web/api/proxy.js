import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

export const config = {
  api: {
    bodyParser: false,
  },
};

/**
 * Vercel Serverless Same-Origin Proxy -> Backend (Render / Railway / Fly.io)
 * Works 100% reliably on Vite + Vercel Functions via rewrite:
 *   /api/(.*) -> /api/proxy?__path=$1
 * Set BACKEND_URL in Vercel Project Settings -> Environment Variables.
 */
export default async function handler(req, res) {
  const backendBase = (process.env.BACKEND_URL || "").trim().replace(/\/+$/, "");
  if (!backendBase) {
    res.status(500).json({
      ok: false,
      error:
        "Thiếu biến môi trường BACKEND_URL trên Vercel (ví dụ: https://rikkei-lms-backend.onrender.com).",
    });
    return;
  }

  // Reconstruct exact upstream path + query params cleanly
  const parsed = new URL(req.url || "/api/proxy", "http://localhost");
  const rawSubPath = parsed.searchParams.get("__path") || "";
  parsed.searchParams.delete("__path");

  const normalizedSubPath = rawSubPath.replace(/^\/+/, "");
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

  try {
    const upstream = await fetch(targetUrl, {
      method: req.method,
      headers: forwardHeaders,
      body: bodyBuffer,
      redirect: "manual",
    });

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
