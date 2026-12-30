interface Mascot3DProps {
  size?: number;
}

/**
 * 3D Armored Mecha Tactical Core — Brushed Titanium + Steel Cyan + Tactical Orange
 */
export function Mascot3D({ size = 152 }: Mascot3DProps) {
  return (
    <div className="mascot-3d-wrap" style={{ width: size, height: size }} aria-hidden="true">
      <svg viewBox="0 0 220 220" width="100%" height="100%" className="mascot-3d-svg">
        <defs>
          <linearGradient id="mechArmor" x1="0%" y1="0%" x2="100%" y2="100%">
            <stop offset="0%" stopColor="#475569" />
            <stop offset="45%" stopColor="#1e293b" />
            <stop offset="100%" stopColor="#0b0f1a" />
          </linearGradient>

          <linearGradient id="mechPlate" x1="0%" y1="0%" x2="0%" y2="100%">
            <stop offset="0%" stopColor="#64748b" />
            <stop offset="50%" stopColor="#273244" />
            <stop offset="100%" stopColor="#0f172a" />
          </linearGradient>

          <linearGradient id="mechFlame" x1="0%" y1="0%" x2="100%" y2="100%">
            <stop offset="0%" stopColor="#fb923c" />
            <stop offset="55%" stopColor="#f97316" />
            <stop offset="100%" stopColor="#c2410c" />
          </linearGradient>

          <linearGradient id="mechCyan" x1="0%" y1="0%" x2="100%" y2="0%">
            <stop offset="0%" stopColor="#38bdf8" />
            <stop offset="50%" stopColor="#e0f2fe" />
            <stop offset="100%" stopColor="#0284c7" />
          </linearGradient>

          <filter id="mechGlow" x="-30%" y="-30%" width="160%" height="160%">
            <feGaussianBlur stdDeviation="3.5" result="blur" />
            <feMerge>
              <feMergeNode in="blur" />
              <feMergeNode in="SourceGraphic" />
            </feMerge>
          </filter>

          <filter id="mechShadow" x="-25%" y="-25%" width="150%" height="150%">
            <feDropShadow dx="0" dy="10" stdDeviation="8" floodColor="#000000" floodOpacity="0.72" />
          </filter>
        </defs>

        {/* Outer Rotating Tactical HUD Ring */}
        <g className="mech-ring-spin">
          <circle
            cx="110"
            cy="110"
            r="98"
            fill="none"
            stroke="rgba(56, 189, 248, 0.34)"
            strokeWidth="2"
            strokeDasharray="24 14 8 14"
          />
          <circle cx="110" cy="12" r="3" fill="#38bdf8" />
          <circle cx="110" cy="208" r="3" fill="#38bdf8" />
        </g>
        <g className="mech-ring-spin-rev">
          <circle
            cx="110"
            cy="110"
            r="84"
            fill="none"
            stroke="rgba(249, 115, 22, 0.42)"
            strokeWidth="2.5"
            strokeDasharray="42 26 6 26"
          />
          <circle cx="194" cy="110" r="3" fill="#f97316" />
          <circle cx="26" cy="110" r="3" fill="#f97316" />
        </g>

        {/* Floating Armored Hex Shield + Mecha Helmet */}
        <g className="mascot-body-bob" filter="url(#mechShadow)">
          {/* Back Hex Chassis */}
          <polygon
            points="110,22 184,64 184,154 110,196 36,154 36,64"
            fill="url(#mechArmor)"
            stroke="#475569"
            strokeWidth="2.5"
          />
          <polygon
            points="110,32 174,69 174,149 110,186 46,149 46,69"
            fill="#0b101d"
            stroke="rgba(56, 189, 248, 0.3)"
            strokeWidth="1.5"
          />

          {/* Top Crest Armor */}
          <polygon points="110,36 138,54 128,74 92,74 82,54" fill="url(#mechFlame)" />
          <polygon points="110,40 124,52 110,64 96,52" fill="#fed7aa" opacity="0.55" />

          {/* Main Angular Mecha Helmet */}
          <polygon
            points="66,76 92,66 128,66 154,76 160,126 136,162 84,162 60,126"
            fill="url(#mechPlate)"
            stroke="#94a3b8"
            strokeWidth="2"
          />

          {/* Side Ear Thrusters */}
          <polygon points="52,86 64,80 62,124 50,118" fill="url(#mechFlame)" />
          <polygon points="168,86 156,80 158,124 170,118" fill="url(#mechFlame)" />

          {/* Dark Recessed Visor Cavity */}
          <polygon
            points="70,94 110,104 150,94 146,120 110,126 74,120"
            fill="#060913"
            stroke="#334155"
            strokeWidth="1.5"
          />

          {/* Sharp Glowing Cyan Tactical Visor Slits with Live Pulse */}
          <g filter="url(#mechGlow)" className="mech-visor-pulse">
            <polygon points="75,101 104,108 102,116 78,113" fill="url(#mechCyan)" />
            <polygon points="145,101 116,108 118,116 142,113" fill="url(#mechCyan)" />
          </g>

          {/* Angular Chin Guard & Vent */}
          <polygon
            points="84,132 136,132 128,158 92,158"
            fill="#1e293b"
            stroke="#64748b"
            strokeWidth="1.5"
          />
          <line x1="96" y1="142" x2="124" y2="142" stroke="#f97316" strokeWidth="3" strokeLinecap="round" />
          <line x1="100" y1="150" x2="120" y2="150" stroke="#38bdf8" strokeWidth="2.5" strokeLinecap="round" />
        </g>
      </svg>
    </div>
  );
}
