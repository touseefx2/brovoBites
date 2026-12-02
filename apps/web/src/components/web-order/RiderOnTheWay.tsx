"use client";

/**
 * "On the way": our rider on a scooter (with the Brovo Bites food box) riding
 * along a road — wheels turning, a little bounce, the road and speed lines
 * passing. Pure SVG + CSS (.wo-rider*); still with reduced motion. Mirrored
 * for Urdu (right to left).
 */
export function RiderOnTheWay({ label }: { label: string }) {
  return (
    <div className="wo-rider" role="img" aria-label={label} data-testid="wo-rider">
      <span className="wo-rider-sky" aria-hidden>
        <span className="wo-rider-cloud" />
        <span className="wo-rider-cloud wo-rider-cloud-2" />
      </span>
      <span className="wo-rider-road" aria-hidden />
      <span className="wo-rider-drift" aria-hidden>
        <span className="wo-rider-speed" />
        <span className="wo-rider-speed wo-rider-speed-2" />
        <span className="wo-rider-speed wo-rider-speed-3" />
        <svg className="wo-rider-bike" viewBox="0 0 132 92" width="132" height="92" focusable="false">
          {/* Food box */}
          <g className="wo-rider-body">
            <rect x="8" y="18" width="34" height="28" rx="5" className="wo-rider-box" />
            <rect x="8" y="18" width="34" height="7" rx="3" className="wo-rider-box-lid" />
            <text x="25" y="40" textAnchor="middle" className="wo-rider-box-text">
              BB
            </text>
            {/* Rider: leg, body, arm, head + helmet */}
            <path d="M52 50 L66 48 L74 60" className="wo-rider-leg" />
            <path d="M50 50 C48 38 52 28 62 24" className="wo-rider-torso" />
            <path d="M60 30 L80 34 L92 30" className="wo-rider-arm" />
            <circle cx="66" cy="15" r="8" className="wo-rider-face" />
            <path d="M57 15 a9 9 0 0 1 18 -2 l2 3 h-20 z" className="wo-rider-helmet" />
            <path d="M70 12 h7" className="wo-rider-visor" />
            {/* Scooter */}
            <path d="M18 64 C18 54 26 48 38 48 H66 C70 48 72 51 72 55 V66 H24 C20 66 18 65 18 64 Z" className="wo-rider-scooter" />
            <rect x="66" y="62" width="26" height="6" rx="3" className="wo-rider-deck" />
            <path d="M90 66 L100 32" className="wo-rider-fork" />
            <path d="M94 29 H108" className="wo-rider-bar" />
            <path d="M88 72 A15 15 0 0 1 116 70" className="wo-rider-fender" />
            <circle cx="102" cy="40" r="3.5" className="wo-rider-light" />
          </g>
          {/* Wheels */}
          <g className="wo-rider-wheel" style={{ transformOrigin: "34px 76px" }}>
            <circle cx="34" cy="76" r="12" className="wo-rider-tyre" />
            <path d="M34 66 V86 M24 76 H44" className="wo-rider-spoke" />
            <circle cx="34" cy="76" r="3" className="wo-rider-hub" />
          </g>
          <g className="wo-rider-wheel" style={{ transformOrigin: "102px 76px" }}>
            <circle cx="102" cy="76" r="12" className="wo-rider-tyre" />
            <path d="M102 66 V86 M92 76 H112" className="wo-rider-spoke" />
            <circle cx="102" cy="76" r="3" className="wo-rider-hub" />
          </g>
        </svg>
      </span>
    </div>
  );
}
