"use client";

/**
 * "Confirmed": our chef cooking the order. A kind uncle in a red chef's hat
 * and a white chef's jacket with the Brovo Bites logo on the chest, tossing
 * the pan on the stove: flames flicker, the food hops, smoke rises, he blinks
 * and waves his spatula. Pure SVG + CSS (.wo-chef*); still with reduced motion.
 *
 * The logo is the real one (BrandLogo → ImageKit, or the owner's uploaded
 * logo), laid over the SVG at the chest. The SVG is drawn at 1:1 pixels, so
 * .wo-chef-logo's left / top / size in CSS are SVG pixels (centre 67, 80;
 * 15 px wide) and it stays on the chest at every screen width.
 */
import { BrandLogo } from "@/components/Brand";

const W = 200;
const H = 124;

export function ChefCooking({ label }: { label: string }) {
  return (
    <div className="wo-chef" role="img" aria-label={label} data-testid="wo-chef">
      <span className="wo-chef-glow" aria-hidden />
      <span className="wo-chef-stage" aria-hidden style={{ width: W, height: H, marginLeft: -W / 2 }}>
        <svg className="wo-chef-art" viewBox={`0 0 ${W} ${H}`} width={W} height={H} focusable="false">
          {/* Smoke from the pan (behind everything). */}
          <g className="wo-chef-smokes">
            <circle cx="150" cy="78" r="6" className="wo-chef-smoke" />
            <circle cx="160" cy="74" r="7" className="wo-chef-smoke wo-chef-smoke-2" />
            <circle cx="170" cy="78" r="6" className="wo-chef-smoke wo-chef-smoke-3" />
            <circle cx="158" cy="78" r="5" className="wo-chef-smoke wo-chef-smoke-4" />
          </g>

          {/* Jacket: white, double-breasted. */}
          <path d="M54 68 Q58 61 70 60 L78 67 L86 60 Q98 61 102 68 L108 116 H48 Z" className="wo-chef-jacket" />
          <path d="M89 68 V112" className="wo-chef-seam" />
          {[74, 84, 94].map((y) => (
            <g key={y}>
              <circle cx="84" cy={y} r="1.7" className="wo-chef-button" />
              <circle cx="95" cy={y} r="1.7" className="wo-chef-button" />
            </g>
          ))}
          {/* Neck, neckerchief and collar. */}
          <rect x="73" y="55" width="10" height="8" rx="3" className="wo-chef-skin" />
          <path d="M70 60 L86 60 L78 69 Z" className="wo-chef-scarf" />
          <path d="M69 59 L78 67 L87 59" className="wo-chef-collar" />

          {/* Head: gently nods. */}
          <g className="wo-chef-head">
            <circle cx="65.5" cy="46" r="3.2" className="wo-chef-ear" />
            <circle cx="90.5" cy="46" r="3.2" className="wo-chef-ear" />
            <ellipse cx="78" cy="46" rx="12.5" ry="13" className="wo-chef-skin" />
            {/* Grey at the temples (an uncle). */}
            <path d="M65.6 36 Q65 41 66.6 45 L68.6 44 Q68 40 68.6 36 Z" className="wo-chef-hair" />
            <path d="M90.4 36 Q91 41 89.4 45 L87.4 44 Q88 40 87.4 36 Z" className="wo-chef-hair" />
            <path d="M70 41 Q72.5 39.4 75 40.4 M81 40.4 Q83.5 39.4 86 41" className="wo-chef-brow" />
            <g className="wo-chef-eyes">
              <ellipse cx="72.6" cy="44.6" rx="1.5" ry="1.7" className="wo-chef-eye" />
              <ellipse cx="83.4" cy="44.6" rx="1.5" ry="1.7" className="wo-chef-eye" />
            </g>
            <circle cx="69.5" cy="50.5" r="2.6" className="wo-chef-cheek" />
            <circle cx="86.5" cy="50.5" r="2.6" className="wo-chef-cheek" />
            <path d="M78 44.5 Q76.4 48.6 78.6 49.4" className="wo-chef-nose" />
            {/* A proper moustache. */}
            <path
              d="M69.5 52.6 Q73 49.4 78 51.2 Q83 49.4 86.5 52.6 Q84.6 54.2 82 53.6 Q79.6 53 78 53.8 Q76.4 53 74 53.6 Q71.4 54.2 69.5 52.6 Z"
              className="wo-chef-moustache"
            />
            <path d="M74.6 56 Q78 58.6 81.4 56" className="wo-chef-smile" />
            {/* Red chef's hat: three puffs, pleats, a darker band. */}
            <g className="wo-chef-hat">
              <circle cx="66" cy="21" r="10.5" />
              <circle cx="90" cy="21" r="10.5" />
              <circle cx="78" cy="15" r="13" />
              <rect x="64" y="19" width="28" height="13" />
            </g>
            <path d="M71 21 V30 M78 18 V30 M85 21 V30" className="wo-chef-hat-pleat" />
            <circle cx="72" cy="11" r="3.6" className="wo-chef-hat-shine" />
            <rect x="63" y="28" width="30" height="9" rx="2.5" className="wo-chef-hat-band" />
          </g>

          {/* Left arm (viewer's left): waving a spatula. */}
          <path d="M57 71 L44 91 L37 79" className="wo-chef-sleeve-edge" />
          <path d="M57 71 L44 91 L37 79" className="wo-chef-sleeve" />
          <g className="wo-chef-spatula" style={{ transformOrigin: "37px 78px" }}>
            <path d="M37 78 L35 54" className="wo-chef-spatula-handle" />
            <rect x="28.5" y="40" width="12" height="15" rx="2.5" className="wo-chef-spatula-head" />
            <path d="M32 44 V51 M35 44 V51 M38 44 V51" className="wo-chef-spatula-slot" />
          </g>
          <circle cx="37" cy="78" r="4.6" className="wo-chef-skin" />

          {/* Stove: burner and flames (under the pan). */}
          <rect x="144" y="102" width="34" height="6" rx="2" className="wo-chef-burner" />
          {[150, 157.5, 165, 172.5].map((x, i) => (
            <path
              key={x}
              d={`M${x} 102 Q${x - 3.4} 97.5 ${x} 92.5 Q${x + 3.4} 97.5 ${x} 102 Z`}
              className={`wo-chef-flame wo-chef-flame-${i % 2 ? "b" : "a"}`}
            />
          ))}

          {/* Right arm (viewer's right) and the pan, tossed from the hand. */}
          <path d="M99 71 L111 91 L121 90" className="wo-chef-sleeve-edge" />
          <path d="M99 71 L111 91 L121 90" className="wo-chef-sleeve" />
          <g className="wo-chef-pan" style={{ transformOrigin: "123px 90px" }}>
            <g className="wo-chef-food">
              <rect x="146" y="82" width="8" height="6" rx="2.6" className="wo-chef-bite" />
              <rect x="155.5" y="80.5" width="8" height="6" rx="2.6" className="wo-chef-bite wo-chef-bite-2" />
              <rect x="165" y="82" width="8" height="6" rx="2.6" className="wo-chef-bite wo-chef-bite-3" />
            </g>
            <path d="M123 90 L138 89" className="wo-chef-pan-handle" />
            <path d="M138 88 H182 Q181 98 172 99 H148 Q139 98 138 88 Z" className="wo-chef-pan-body" />
            <path d="M136 88 H184" className="wo-chef-pan-rim" />
          </g>
          <circle cx="123" cy="90" r="4.6" className="wo-chef-skin" />
        </svg>
        <BrandLogo size="sm" className="wo-chef-logo" />
      </span>
      <span className="wo-chef-counter" aria-hidden />
    </div>
  );
}
