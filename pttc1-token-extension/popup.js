const PTIT_URL = "https://lms.pttc1.edu.vn";
const RIKKEI_DOMAIN = "rikkei.edu.vn";
const DEFAULT_WEB_URL = "https://lms-student-sigma.vercel.app";
const STORAGE_KEY = "tinh_hoa_rikkei_ext_web_url";

const urlInput = document.getElementById("webUrl");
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

async function detectRikkeiTokens() {
  let access = "";
  let refresh = "";

  // 1. Try cookies on rikkei.edu.vn first (works even if tab is closed)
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

  // 2. Scan open lms.rikkei.edu.vn tab localStorage/sessionStorage if still missing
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
                    // ignore non-JSON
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
      // ignore scripting permission errors on restricted pages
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

btnDualSync.addEventListener("click", async () => {
  if (!detected.rkAccess && !detected.ptitSession) {
    setStatus("Hãy đăng nhập lms.rikkei.edu.vn hoặc lms.pttc1.edu.vn trước.", true);
    return;
  }
  const base = (urlInput.value || DEFAULT_WEB_URL).trim().replace(/\/+$/, "");
  localStorage.setItem(STORAGE_KEY, base);

  const payload = {};
  if (detected.rkAccess) payload.rkAccess = detected.rkAccess;
  if (detected.rkRefresh) payload.rkRefresh = detected.rkRefresh;
  if (detected.ptitSession) payload.ptitSession = detected.ptitSession;

  const targetPath = !detected.rkAccess && detected.ptitSession ? "/pttc1" : "/";
  const targetUrl = `${base}${targetPath}#dual_sync=${toBase64Url(payload)}`;

  // Reuse an already-open tab of TINH HOA RIKKEI if present (match by origin cleanly!)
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
      if (existing.windowId) {
        await chrome.windows.update(existing.windowId, { focused: true }).catch(() => {});
      }
    } else {
      await chrome.tabs.create({ url: targetUrl });
    }
    const labels = [
      detected.rkAccess ? "Rikkei" : null,
      detected.ptitSession ? "PTIT" : null,
    ].filter(Boolean);
    setStatus(`✓ Đã đồng bộ ${labels.join(" + ")} sang web!`);
  } catch (err) {
    setStatus(err.message || String(err), true);
  }
});

document.getElementById("btnRescan").addEventListener("click", () => {
  void scanAll();
});

document.getElementById("btnCopyPtit").addEventListener("click", async () => {
  if (!detected.ptitSession) {
    setStatus("Chưa thấy MoodleSession của PTIT.", true);
    return;
  }
  await navigator.clipboard.writeText(detected.ptitSession);
  setStatus("✓ Đã copy MoodleSession PTIT!");
});

void scanAll();
