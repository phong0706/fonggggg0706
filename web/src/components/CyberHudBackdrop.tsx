/**
 * Lightweight 60fps GPU-composited Cyber/Mecha animated backdrop:
 * - Counter-rotating corner radar HUD rings
 * - Rising tactical orange & steel-cyan embers
 * - Subtle perspective cyber horizon grid
 */
const EMBERS = [
  { left: "8%", delay: "0s", dur: "7.5s", size: 3, color: "orange" },
  { left: "16%", delay: "2.1s", dur: "9s", size: 2.5, color: "cyan" },
  { left: "27%", delay: "4.2s", dur: "8s", size: 3, color: "orange" },
  { left: "38%", delay: "1.3s", dur: "10.5s", size: 2, color: "cyan" },
  { left: "49%", delay: "3.6s", dur: "7.8s", size: 3.5, color: "orange" },
  { left: "61%", delay: "0.7s", dur: "9.4s", size: 2.5, color: "cyan" },
  { left: "73%", delay: "2.9s", dur: "8.2s", size: 3, color: "orange" },
  { left: "84%", delay: "5.1s", dur: "9.8s", size: 2.5, color: "cyan" },
  { left: "92%", delay: "1.8s", dur: "7.2s", size: 3, color: "orange" },
];

export function CyberHudBackdrop() {
  return (
    <div className="cyber-hud-backdrop" aria-hidden="true">
      {/* Top-right rotating tactical radar HUD */}
      <svg className="hud-radar hud-radar-tr" viewBox="0 0 320 320">
        <circle cx="160" cy="160" r="142" fill="none" stroke="rgba(56,189,248,0.12)" strokeWidth="1.5" strokeDasharray="18 12" className="hud-spin-cw" />
        <circle cx="160" cy="160" r="108" fill="none" stroke="rgba(249,115,22,0.14)" strokeWidth="2" strokeDasharray="36 22 6 22" className="hud-spin-ccw" />
        <circle cx="160" cy="160" r="72" fill="none" stroke="rgba(148,163,184,0.1)" strokeWidth="1" strokeDasharray="6 6" className="hud-spin-cw" />
        <line x1="160" y1="160" x2="160" y2="24" stroke="url(#radarSweepGrad)" strokeWidth="2" className="hud-spin-fast" />
        <defs>
          <linearGradient id="radarSweepGrad" x1="0%" y1="100%" x2="0%" y2="0%">
            <stop offset="0%" stopColor="rgba(56,189,248,0)" />
            <stop offset="100%" stopColor="rgba(56,189,248,0.45)" />
          </linearGradient>
        </defs>
      </svg>

      {/* Bottom-left counter-rotating HUD compass */}
      <svg className="hud-radar hud-radar-bl" viewBox="0 0 260 260">
        <circle cx="130" cy="130" r="112" fill="none" stroke="rgba(249,115,22,0.1)" strokeWidth="1.5" strokeDasharray="24 16" className="hud-spin-ccw" />
        <circle cx="130" cy="130" r="78" fill="none" stroke="rgba(56,189,248,0.11)" strokeWidth="1.5" strokeDasharray="10 14" className="hud-spin-cw" />
      </svg>

      {/* Floating tactical sparks / embers */}
      <div className="hud-embers">
        {EMBERS.map((e, i) => (
          <span
            key={i}
            className={`hud-ember hud-ember-${e.color}`}
            style={{
              left: e.left,
              width: e.size,
              height: e.size,
              animationDelay: e.delay,
              animationDuration: e.dur,
            }}
          />
        ))}
      </div>
    </div>
  );
}
