// Lightweight watcher on GitHub Token & Google AI Studio pages:
// The moment user copies a GitHub Token (ghp_...) or Gemini Key (AIza...),
// automatically send it straight into TINH HOA RIKKEI Web and show a small toast!
(() => {
  const sent = new Set();

  function showMiniToast(text) {
    const id = "thr-auto-sync-toast";
    const old = document.getElementById(id);
    if (old) old.remove();
    const el = document.createElement("div");
    el.id = id;
    el.textContent = text;
    Object.assign(el.style, {
      position: "fixed",
      right: "18px",
      bottom: "18px",
      zIndex: "2147483647",
      padding: "10px 14px",
      borderRadius: "10px",
      background: "#0d111a",
      color: "#6ee7b7",
      border: "1px solid rgba(52, 211, 153, 0.45)",
      boxShadow: "0 12px 32px rgba(0,0,0,0.45)",
      fontFamily: "Inter, system-ui, sans-serif",
      fontSize: "12.5px",
      fontWeight: "600",
      letterSpacing: "-0.01em",
      transition: "opacity 200ms ease",
    });
    document.body.appendChild(el);
    setTimeout(() => {
      el.style.opacity = "0";
      setTimeout(() => el.remove(), 220);
    }, 2800);
  }

  function inspectCandidate(raw) {
    const val = (raw || "").trim();
    if (!val || sent.has(val)) return;

    if (/^(?:ghp_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,})$/.test(val)) {
      sent.add(val);
      chrome.runtime.sendMessage({ type: "AUTO_SYNC_CREDENTIAL", ghToken: val }, () => {
        showMiniToast("⚡ TINH HOA RIKKEI: Đã tự động gắn GitHub Token vào Web!");
      });
      return;
    }

    if (/^AIza[0-9A-Za-z\-_]{25,}$/.test(val)) {
      sent.add(val);
      chrome.runtime.sendMessage({ type: "AUTO_SYNC_CREDENTIAL", geminiKey: val }, () => {
        showMiniToast("⚡ TINH HOA RIKKEI: Đã tự động gắn Gemini API Key vào Web!");
      });
    }
  }

  document.addEventListener("copy", () => {
    const sel = window.getSelection()?.toString() || "";
    if (sel) inspectCandidate(sel);
    setTimeout(async () => {
      try {
        const clip = await navigator.clipboard.readText();
        inspectCandidate(clip);
      } catch {
        // ignore if clipboard read not allowed
      }
    }, 80);
  });

  // Also catch GitHub / AI Studio one-click "Copy" button clicks
  document.addEventListener("click", (e) => {
    const target = e.target;
    if (!(target instanceof Element)) return;
    const btn = target.closest("button, clipboard-copy, [aria-label*='Copy'], [aria-label*='copy']");
    if (!btn) return;
    const attrVal = btn.getAttribute("value") || btn.getAttribute("data-clipboard-text") || "";
    if (attrVal) inspectCandidate(attrVal);
    setTimeout(async () => {
      try {
        const clip = await navigator.clipboard.readText();
        inspectCandidate(clip);
      } catch {
        // ignore
      }
    }, 140);
  });
})();
