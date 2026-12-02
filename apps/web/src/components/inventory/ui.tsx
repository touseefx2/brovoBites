"use client";

import { useEffect, type ReactNode } from "react";
import type { StockLevel } from "@bravobites/domain";
import { useLocale } from "@/i18n/locale-context";

/**
 * Small UI pieces shared by the Inventory tabs (Stock, Closing count, Stock
 * use). They render in Admin (light) and in the POS (light + dark) — new light
 * colour utilities need a dark twin in styles/08-pos-theme.css (4) or `dark:`.
 */

/** Latin digits in every language (the Urdu font draws its own). Pair with tabular-nums + dir="ltr". */
export const NUM = { fontFamily: "var(--font-en), system-ui, sans-serif" } as const;

export const LEVEL_STYLE: Record<StockLevel, { tile: string; pill: string; bar: string }> = {
  ok: { tile: "bg-emerald-50 text-emerald-700", pill: "bg-emerald-100 text-emerald-800", bar: "bg-emerald-500" },
  low: { tile: "bg-amber-50 text-amber-700", pill: "bg-amber-100 text-amber-800 dark:bg-[rgba(245,158,11,0.2)]", bar: "bg-amber-500" },
  out: { tile: "bg-red-50 text-red-700", pill: "bg-red-100 text-red-800", bar: "bg-red-500" },
};

export function Icon({ d, size = 18, className }: { d: ReactNode; size?: number; className?: string }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden
    >
      {d}
    </svg>
  );
}

export const ICONS = {
  box: <><path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z" /><path d="M3.27 6.96 12 12.01l8.73-5.05M12 22.08V12" /></>,
  plus: <path d="M12 5v14M5 12h14" />,
  minus: <path d="M5 12h14" />,
  recount: <><path d="M3 12a9 9 0 1 0 3-6.7L3 8" /><path d="M3 3v5h5" /></>,
  history: <><circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 2" /></>,
  edit: <path d="M17 3a2.83 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z" />,
  trash: <><path d="M3 6h18" /><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6" /><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2" /></>,
  more: <><circle cx="12" cy="5" r="1" /><circle cx="12" cy="12" r="1" /><circle cx="12" cy="19" r="1" /></>,
  search: <><circle cx="11" cy="11" r="7" /><path d="m20 20-3.5-3.5" /></>,
  close: <path d="M6 6l12 12M18 6L6 18" />,
  check: <path d="M20 6 9 17l-5-5" />,
  alert: <><path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z" /><path d="M12 9v4M12 17h.01" /></>,
  /** Clipboard with ticks — the closing count. */
  count: <><rect x="8" y="2" width="8" height="4" rx="1" /><path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2" /><path d="m9 14 2 2 4-4" /></>,
  /** Plate with a fork split — what one sale takes ("Stock use"). */
  use: <><path d="M3 11h18" /><path d="M5 11a7 7 0 0 0 14 0" /><path d="M12 4v3M8.5 5l1 2M15.5 5l-1 2" /></>,
  lock: <><rect x="4" y="11" width="16" height="10" rx="2" /><path d="M8 11V7a4 4 0 0 1 8 0v4" /></>,
  /** Points to the end side (flip with rtl:-scale-x-100). */
  chevronEnd: <path d="m9 6 6 6-6 6" />,
  info: <><circle cx="12" cy="12" r="9" /><path d="M12 11v5M12 8h.01" /></>,
  auto: <><path d="M12 3v3M12 18v3M3 12h3M18 12h3M5.6 5.6l2.1 2.1M16.3 16.3l2.1 2.1M5.6 18.4l2.1-2.1M16.3 7.7l2.1-2.1" /></>,
} satisfies Record<string, ReactNode>;

/**
 * Dialog shell — a bottom sheet on phones, a centred card from `sm`. e2e finds
 * it by its title (role=dialog, aria-label).
 */
export function Sheet({
  title,
  subtitle,
  onClose,
  children,
  footer,
  wide = false,
}: {
  title: string;
  subtitle?: ReactNode;
  onClose: () => void;
  children: ReactNode;
  footer?: ReactNode;
  wide?: boolean;
}) {
  const { t } = useLocale();
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);
  return (
    <div className="fixed inset-0 z-[60] flex flex-col justify-end sm:items-center sm:justify-center sm:p-4" role="dialog" aria-modal="true" aria-label={title}>
      <button type="button" className="absolute inset-0 bg-stone-950/55 backdrop-blur-[2px]" aria-label={t("close")} onClick={onClose} />
      <div
        className={`relative z-10 flex w-full flex-col overflow-hidden rounded-t-3xl bg-[#fff4e8] shadow-[0_25px_80px_rgba(0,0,0,0.4)] sm:rounded-3xl ${
          // Wide (the picker): one fixed size, so it doesn't jump as you filter or pick.
          wide ? "h-[min(94dvh,44rem)] sm:max-w-2xl" : "max-h-[min(94dvh,46rem)] sm:max-w-md"
        }`}
      >
        <div className="flex shrink-0 items-start justify-between gap-3 border-b border-[var(--border)] bg-white px-5 pb-3.5 pt-4">
          <div className="min-w-0">
            <h3 className="text-lg font-bold text-[var(--ink)]">{title}</h3>
            {subtitle ? <div className="mt-0.5 text-sm text-stone-600">{subtitle}</div> : null}
          </div>
          <button
            type="button"
            className="-me-2 flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-stone-500 transition hover:bg-stone-100"
            onClick={onClose}
            aria-label={t("close")}
          >
            <Icon d={ICONS.close} size={20} />
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 py-4">{children}</div>
        {footer ? (
          <div className="flex shrink-0 gap-2 border-t border-[var(--border)] bg-white px-5 py-3 pb-[max(0.75rem,env(safe-area-inset-bottom,0px))]">
            {footer}
          </div>
        ) : null}
      </div>
    </div>
  );
}

export function FieldLabel({ children, htmlFor }: { children: ReactNode; htmlFor?: string }) {
  return (
    <label htmlFor={htmlFor} className="mb-1.5 block text-xs font-bold uppercase tracking-[0.08em] text-stone-600">
      {children}
    </label>
  );
}
