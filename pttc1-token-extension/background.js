const DEFAULT_WEB_URL = "https://lms-student-sigma.vercel.app";

function toBase64Url(obj) {
  const json = JSON.stringify(obj);
  const bytes = new TextEncoder().encode(json);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || msg.type !== "AUTO_SYNC_CREDENTIAL") return false;

  (async () => {
    try {
      const payload = { _t: Date.now() };
      if (msg.ghToken) payload.ghToken = msg.ghToken;
      if (msg.geminiKey) payload.geminiKey = msg.geminiKey;
      if (!payload.ghToken && !payload.geminiKey) {
        sendResponse({ ok: false });
        return;
      }

      const targetUrl = `${DEFAULT_WEB_URL}/#dual_sync=${toBase64Url(payload)}`;
      const baseOrigin = new URL(DEFAULT_WEB_URL).origin;
      const allTabs = await chrome.tabs.query({});
      const existing = allTabs.find((t) => {
        if (typeof t.url !== "string") return false;
        try {
          return new URL(t.url).origin === baseOrigin;
        } catch {
          return t.url.startsWith(DEFAULT_WEB_URL);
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
      sendResponse({ ok: true });
    } catch (err) {
      sendResponse({ ok: false, error: err?.message || String(err) });
    }
  })();

  return true;
});
