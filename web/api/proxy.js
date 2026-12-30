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

  // Forward safe headers only (strip hop-by-hop and client IP headers)
  const forwardHeaders = {};
  for (const [key, value] of Object.entries(req.headers || {})) {
    if (value === undefined) continue;
    const lower = key.toLowerCase();
    if (
      lower === "host" ||
      lower === "connection" ||
      lower === "content-length" ||
      lower === "accept-encoding" ||
      lower === "x-forwarded-for" ||
      lower === "x-real-ip" ||
      lower === "x-client-ip" ||
      lower === "true-client-ip" ||
      lower === "cf-connecting-ip" ||
      lower === "forwarded" ||
      lower.startsWith("x-vercel-")
    ) {
      continue;
    }
    forwardHeaders[key] = Array.isArray(value) ? value.join(", ") : String(value);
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
    upstream.headers.forEach((val, key) => {
      const lower = key.toLowerCase();
      if (
        lower === "transfer-encoding" ||
        lower === "content-encoding" ||
        lower === "content-length" ||
        lower === "connection"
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
      error: `Không kết nối được Backend (${backendBase}): ${err instanceof Error ? err.message : String(err)}`,
    });
  }
}
