import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { Analytics } from "@vercel/analytics/react";
import "./styles.css";
import "./spatial-theme.css";
import App from "./App";

// Lightweight delegated 8D specular spotlight tracker for `.spatial-card` (zero React re-renders)
if (
  typeof window !== "undefined" &&
  window.matchMedia("(pointer: fine)").matches &&
  !window.matchMedia("(prefers-reduced-motion: reduce)").matches
) {
  let rafId = 0;
  window.addEventListener(
    "pointermove",
    (e) => {
      const target = (e.target as HTMLElement | null)?.closest?.(".spatial-card") as HTMLElement | null;
      if (!target) return;
      const clientX = e.clientX;
      const clientY = e.clientY;
      if (rafId) cancelAnimationFrame(rafId);
      rafId = requestAnimationFrame(() => {
        const rect = target.getBoundingClientRect();
        target.style.setProperty("--mx", `${Math.round(clientX - rect.left)}px`);
        target.style.setProperty("--my", `${Math.round(clientY - rect.top)}px`);
      });
    },
    { passive: true }
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
    <Analytics />
  </StrictMode>
);
