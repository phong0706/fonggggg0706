const PTIT_URL = "https://lms.pttc1.edu.vn";
const RIKKEI_STUDENT_URL = "https://lms-student.rikkei.edu.vn";
const RIKKEI_DOMAIN = "rikkei.edu.vn";
const DEFAULT_WEB_URL = "https://lms-student-sigma.vercel.app";
const GITHUB_NEW_TOKEN_URL =
  "https://github.com/settings/tokens/new?scopes=repo&description=TINH-HOA-RIKKEI";
const GEMINI_KEY_URL = "https://aistudio.google.com/app/apikey";
const STORAGE_KEY = "tinh_hoa_rikkei_ext_web_url";

const urlInput = document.getElementById("webUrl");
const keyPasteInput = document.getElementById("keyPasteInput");
const statusEl = document.getElementById("status");
const dotRikkei = document.getElementById("dotRikkei");
const pillRikkei = document.getElementById("pillRikkei");
const dotPtit = document.getElementById("dotPtit");
const pillPtit = document.getElementById("pillPtit");
const btnDualSync = document.getElementById("btnDualSync");

const savedUrl =
  localStorage.getItem(STORAGE_KEY) || localStorage.getItem("pttc1_ext_web_url") || "";
urlInput.value =
  savedUrl && !savedUrl.includes("127.0.0.1") && !savedUrl.includes("localhost")
    ? savedUrl
    : DEFAULT_WEB_URL;

let detected = {
  rkAccess: "",
  rkRefresh: "",
  ptitSession: "",
};

function setStatus(msg, isError = false) {
  statusEl.style.color = isError ? "#f87171" : "#6ee7b7";
  statusEl.textContent = msg;
}

function toBase64Url(obj) {
  const json = JSON.stringify(obj);
  const b64 = btoa(unescape(encodeURIComponent(json)));
  return b64.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function detectPtitSession() {
  try {
    const cookie = await chrome.cookies.get({ url: PTIT_URL, name: "MoodleSession" });
    return cookie && cookie.value ? cookie.value.trim() : "";
  } catch {
    return "";
  }
}

async function copyTextSafe(text) {
  if (!text) return false;
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fallback below for macOS/Android popup focus restrictions
  }
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.top = "-9999px";
    ta.style.left = "-9999px";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    const ok = typeof document.execCommand === "function" && document.execCommand("copy");
    document.body.removeChild(ta);
    return Boolean(ok);
  } catch {
    return false;
  }
}

async function detectRikkeiTokens() {
  let access = "";
  let refresh = "";

  // 1. Direct hostOnly cookie probes (strict Chrome profiles on Windows/macOS/Android)
  try {
    const directAccessNames = ["lms_access_token", "access_token", "accessToken", "token"];
    const directRefreshNames = ["lms_refresh_token", "refresh_token", "refreshToken"];
    const [accChecks, refChecks] = await Promise.all([
      Promise.all(
        directAccessNames.map((name) =>
          chrome.cookies.get({ url: RIKKEI_STUDENT_URL, name }).catch(() => null),
        ),
      ),
      Promise.all(
        directRefreshNames.map((name) =>
          chrome.cookies.get({ url: RIKKEI_STUDENT_URL, name }).catch(() => null),
        ),
      ),
    ]);
    for (const c of accChecks) {
      if (!c?.value) continue;
      const val = decodeURIComponent(c.value).replace(/^Bearer\s+/i, "").trim();
      if (val && (val.startsWith("eyJ") || val.length > 20)) {
        access = val;
        break;
      }
    }
    for (const c of refChecks) {
      if (!c?.value) continue;
      const val = decodeURIComponent(c.value).replace(/^Bearer\s+/i, "").trim();
      if (val && val.length > 15) {
        refresh = val;
        break;
      }
    }
  } catch {
    // ignore direct cookie errors
  }

  // 2. Domain-wide cookie scan fallback
  if (!access || !refresh) {
    try {
      const cookies = await chrome.cookies.getAll({ domain: RIKKEI_DOMAIN });
      for (const c of cookies) {
        const name = (c.name || "").toLowerCase();
        const val = decodeURIComponent(c.value || "").replace(/^Bearer\s+/i, "").trim();
        if (!val) continue;
        if (!access && (name.includes("access") || (val.startsWith("eyJ") && val.split(".").length === 3 && !name.includes("refresh")))) {
          access = val;
        }
        if (!refresh && name.includes("refresh")) {
          refresh = val;
        }
      }
    } catch {
      // ignore cookie errors
    }
  }

  if (!access) {
    try {
      const tabs = await chrome.tabs.query({
        url: [
          "https://lms-student.rikkei.edu.vn/*",
          "https://lms.rikkei.edu.vn/*",
          "https://*.rikkei.edu.vn/*",
        ],
      });
      for (const tab of tabs) {
        if (!tab.id) continue;
        const results = await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          func: () => {
            let acc = "";
            let ref = "";
            const isJwt = (v) => typeof v === "string" && v.startsWith("eyJ") && v.split(".").length === 3;
            const inspectObj = (obj) => {
              if (!obj || typeof obj !== "object") return;
              for (const [k, v] of Object.entries(obj)) {
                const lk = k.toLowerCase();
                if (typeof v === "string") {
                  const clean = v.replace(/^Bearer\s+/i, "").trim();
                  if (!acc && (lk.includes("accesstoken") || lk === "access_token" || (lk === "token" && isJwt(clean)))) {
                    acc = clean;
                  }
                  if (!ref && (lk.includes("refreshtoken") || lk === "refresh_token")) {
                    ref = clean;
                  }
                } else if (v && typeof v === "object") {
                  inspectObj(v);
                }
              }
            };
            for (const store of [window.localStorage, window.sessionStorage]) {
              for (let i = 0; i < store.length; i += 1) {
                const k = store.key(i);
                if (!k) continue;
                const raw = store.getItem(k) || "";
                const lk = k.toLowerCase();
                const clean = raw.replace(/^"|"$/g, "").replace(/^Bearer\s+/i, "").trim();
                if (!acc && (lk.includes("access") || (lk === "token" && isJwt(clean))) && isJwt(clean)) {
                  acc = clean;
                }
                if (!ref && lk.includes("refresh") && clean.length > 15) {
                  ref = clean;
                }
                if (raw.startsWith("{")) {
                  try {
                    inspectObj(JSON.parse(raw));
                  } catch {
                    // ignore
                  }
                }
              }
            }
            return { acc, ref };
          },
        });
        const r = results?.[0]?.result;
        if (r?.acc) {
          access = r.acc;
          if (r.ref) refresh = r.ref;
          break;
        }
      }
    } catch {
      // ignore scripting errors
    }
  }

  return { access, refresh };
}

async function scanAll() {
  setStatus("");
  pillRikkei.textContent = "Đang quét...";
  pillPtit.textContent = "Đang quét...";

  const [rk, ptit] = await Promise.all([detectRikkeiTokens(), detectPtitSession()]);
  detected = {
    rkAccess: rk.access,
    rkRefresh: rk.refresh,
    ptitSession: ptit,
  };

  if (detected.rkAccess) {
    dotRikkei.className = "dot ok";
    pillRikkei.className = "pill ok";
    pillRikkei.textContent = "Sẵn sàng ✓";
  } else {
    dotRikkei.className = "dot warn";
    pillRikkei.className = "pill warn";
    pillRikkei.textContent = "Mở tab Rikkei";
  }

  if (detected.ptitSession) {
    dotPtit.className = "dot ok";
    pillPtit.className = "pill ok";
    pillPtit.textContent = "Sẵn sàng ✓";
  } else {
    dotPtit.className = "dot warn";
    pillPtit.className = "pill warn";
    pillPtit.textContent = "Chưa đăng nhập";
  }

  const readyCount = (detected.rkAccess ? 1 : 0) + (detected.ptitSession ? 1 : 0);
  btnDualSync.disabled = readyCount === 0;
  if (readyCount === 2) {
    btnDualSync.textContent = "⚡ Đăng nhập cả 2 bên ngay";
  } else if (detected.rkAccess) {
    btnDualSync.textContent = "⚡ Đăng nhập Rikkei LMS ngay";
  } else if (detected.ptitSession) {
    btnDualSync.textContent = "⚡ Đăng nhập LMS PTIT ngay";
  } else {
    btnDualSync.textContent = "Chưa thấy phiên LMS nào";
  }
}

async function syncAndReturnToWeb(extra = {}) {
  const base = (urlInput.value || DEFAULT_WEB_URL).trim().replace(/\/+$/, "");
  localStorage.setItem(STORAGE_KEY, base);

  const payload = {};
  if (detected.rkAccess) payload.rkAccess = detected.rkAccess;
  if (detected.rkRefresh) payload.rkRefresh = detected.rkRefresh;
  if (detected.ptitSession) payload.ptitSession = detected.ptitSession;
  if (extra.ghToken) payload.ghToken = extra.ghToken;
  if (extra.geminiKey) payload.geminiKey = extra.geminiKey;

  if (Object.keys(payload).length === 0) {
    setStatus("Chưa có token/key nào để đồng bộ.", true);
    return;
  }

  // Unique timestamp nonce guarantees hashchange fires even when re-syncing unchanged tokens
  payload._t = Date.now();

  const targetPath =
    !payload.rkAccess && !payload.ghToken && !payload.geminiKey && payload.ptitSession
      ? "/pttc1"
      : "/";
  const targetUrl = `${base}${targetPath}#dual_sync=${toBase64Url(payload)}`;

  try {
    let baseOrigin = "";
    try {
      baseOrigin = new URL(base).origin;
    } catch {
      baseOrigin = base;
    }
    const allTabs = await chrome.tabs.query({});
    const existing = allTabs.find((t) => {
      if (typeof t.url !== "string") return false;
      try {
        return new URL(t.url).origin === baseOrigin;
      } catch {
        return t.url.startsWith(base);
      }
    });
    if (existing && existing.id) {
      await chrome.tabs.update(existing.id, { url: targetUrl, active: true });
      if (existing.windowId && typeof chrome.windows?.update === "function") {
        await chrome.windows.update(existing.windowId, { focused: true }).catch(() => {});
      }
    } else {
      await chrome.tabs.create({ url: targetUrl });
    }
    const labels = [
      payload.rkAccess ? "Rikkei" : null,
      payload.ptitSession ? "PTIT" : null,
      payload.ghToken ? "GitHub" : null,
      payload.geminiKey ? "Gemini" : null,
    ].filter(Boolean);
    setStatus(`✓ Đã đồng bộ ${labels.join(" + ")} & quay về Web!`);
  } catch (err) {
    setStatus(err.message || String(err), true);
  }
}

btnDualSync.addEventListener("click", async () => {
  await syncAndReturnToWeb();
});

// Auto-detect GitHub Token (ghp_... / github_pat_...) or Gemini Key (AIzaSy...) the instant user pastes -> auto return to Web!
if (keyPasteInput) {
  keyPasteInput.addEventListener("input", () => {
    const val = keyPasteInput.value.trim();
    if (!val) return;
    if (/^(?:ghp_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,})$/.test(val)) {
      keyPasteInput.value = "";
      setStatus("✓ Đã nhận GitHub Token! Đang tự quay về Web...");
      void syncAndReturnToWeb({ ghToken: val });
    } else if (/^AIza[0-9A-Za-z\-_]{25,}$/.test(val)) {
      keyPasteInput.value = "";
      setStatus("✓ Đã nhận Gemini Key! Đang tự quay về Web...");
      void syncAndReturnToWeb({ geminiKey: val });
    }
  });
}

const btnOpenGitHub = document.getElementById("btnOpenGitHub");
if (btnOpenGitHub) {
  btnOpenGitHub.addEventListener("click", () => {
    chrome.tabs.create({ url: GITHUB_NEW_TOKEN_URL });
    setStatus("✓ Đã mở trang tạo GitHub Token (đã tick sẵn quyền repo) — bấm Generate rồi dán ghp_... vào ô trên!");
  });
}

const btnOpenGemini = document.getElementById("btnOpenGemini");
if (btnOpenGemini) {
  btnOpenGemini.addEventListener("click", () => {
    chrome.tabs.create({ url: GEMINI_KEY_URL });
    setStatus("✓ Đã mở Google AI Studio — copy AIzaSy... rồi dán vào ô trên để tự quay về Web!");
  });
}

document.getElementById("btnRescan").addEventListener("click", () => {
  void scanAll();
});

document.getElementById("btnCopyPtit").addEventListener("click", async () => {
  if (!detected.ptitSession) {
    setStatus("Chưa thấy MoodleSession của PTIT.", true);
    return;
  }
  const copied = await copyTextSafe(detected.ptitSession);
  if (copied) {
    setStatus("✓ Đã copy MoodleSession PTIT!");
  } else {
    setStatus("Không thể tự copy — hãy bấm 'Đăng nhập ngay' để đồng bộ tự động.", true);
  }
});

void scanAll();
