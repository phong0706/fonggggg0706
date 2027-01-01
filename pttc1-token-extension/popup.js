const LMS_URL = "https://lms.pttc1.edu.vn";
const STORAGE_KEY = "pttc1_ext_web_url";

const urlInput = document.getElementById("webUrl");
const statusEl = document.getElementById("status");

urlInput.value = localStorage.getItem(STORAGE_KEY) || "http://127.0.0.1:3456";

async function getMoodleSession() {
  const cookie = await chrome.cookies.get({ url: LMS_URL, name: "MoodleSession" });
  if (!cookie || !cookie.value) {
    throw new Error("Chưa thấy MoodleSession. Hãy đăng nhập lms.pttc1.edu.vn trước.");
  }
  return cookie.value;
}

function setStatus(msg, isError = false) {
  statusEl.style.color = isError ? "#f87171" : "#34d399";
  statusEl.textContent = msg;
}

document.getElementById("btnCopy").addEventListener("click", async () => {
  try {
    const token = await getMoodleSession();
    await navigator.clipboard.writeText(token);
    setStatus("✓ Đã copy MoodleSession! Dán vào tab PTTC1 LMS.");
  } catch (err) {
    setStatus(err.message || String(err), true);
  }
});

document.getElementById("btnOpen").addEventListener("click", async () => {
  try {
    const token = await getMoodleSession();
    const base = (urlInput.value || "http://127.0.0.1:3456").trim().replace(/\/+$/, "");
    localStorage.setItem(STORAGE_KEY, base);
    chrome.tabs.create({ url: `${base}/pttc1#pttc1_token=${encodeURIComponent(token)}` });
    setStatus("✓ Đang mở web và tự kết nối...");
  } catch (err) {
    setStatus(err.message || String(err), true);
  }
});
