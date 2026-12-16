import type { OrderType, PaymentMethod } from "@bravobites/domain";

/** Stroke icons for the checkout option cards (no emoji — docs/DESIGN.md §3). */
export function OptIcon({ kind }: { kind: OrderType | PaymentMethod }) {
  const common = {
    width: "1em",
    height: "1em",
    viewBox: "0 0 24 24",
    fill: "none",
    stroke: "currentColor",
    strokeWidth: 1.9,
    strokeLinecap: "round" as const,
    strokeLinejoin: "round" as const,
    "aria-hidden": true,
  };
  switch (kind) {
    case "dine-in":
      return (
        <svg {...common}>
          <path d="M4 3v7a3 3 0 0 0 3 3v8M10 3v7a3 3 0 0 1-3 3M7 3v6" />
          <path d="M20 15V3a5 5 0 0 0-4 5v6a1 1 0 0 0 1 1h3Zm0 0v6" />
        </svg>
      );
    case "takeaway":
      return (
        <svg {...common}>
          <path d="M5 8h14l-1.2 12.1a1 1 0 0 1-1 .9H7.2a1 1 0 0 1-1-.9L5 8Z" />
          <path d="M9 8V6a3 3 0 0 1 6 0v2" />
        </svg>
      );
    case "pickup":
      // Bag + clock: ordered ahead, collected later.
      return (
        <svg {...common}>
          <path d="M12.5 20H6.2a1 1 0 0 1-1-.9L4 8h12l-.3 3.2" />
          <path d="M7.5 8V6a2.5 2.5 0 0 1 5 0v2" />
          <circle cx="17.5" cy="17" r="4" />
          <path d="M17.5 15.2V17l1.3 1" />
        </svg>
      );
    case "delivery":
      return (
        <svg {...common}>
          <circle cx="6" cy="17" r="3" />
          <circle cx="18" cy="17" r="3" />
          <path d="M9 17h6l-2-7h-3M15 6h2l3.5 8.5M13 10h4" />
          <path d="M3 10h5v4" />
        </svg>
      );
    case "cash":
      return (
        <svg {...common}>
          <rect x="2.5" y="6" width="19" height="12" rx="2" />
          <circle cx="12" cy="12" r="2.6" />
          <path d="M6 9.5v.01M18 14.5v.01" />
        </svg>
      );
    case "card":
      return (
        <svg {...common}>
          <rect x="2.5" y="5" width="19" height="14" rx="2.2" />
          <path d="M2.5 10h19M6.5 15h4" />
        </svg>
      );
    default:
      return (
        <svg {...common}>
          <rect x="6.5" y="2.5" width="11" height="19" rx="2.2" />
          <path d="M11 18.5h2" />
          <path d="m9.5 10 2 2 3.5-3.5" />
        </svg>
      );
  }
}
