"use client";

import type { StockCountTotals } from "@bravobites/domain";
import { useLocale } from "@/i18n/locale-context";
import { ICONS, Icon, NUM } from "./ui";

/**
 * Small pieces of the closing count (count sheet, past counts, detail).
 * Tones: emerald = matches, red = short, sky = over, amber = waste — every
 * one has a POS dark twin in styles/08-pos-theme.css (4) or a `dark:` class.
 */

/** Signed figure with a real minus: −5 / +2 / 0. */
export function signed(n: number): string {
  return n < 0 ? `−${Math.abs(n)}` : n > 0 ? `+${n}` : "0";
}

/** Live difference: green "Matches", red "−5 short", blue "+2 over". */
export function DiffPill({ diff, size = "md" }: { diff: number; size?: "sm" | "md" }) {
  const { t } = useLocale();
  const box =
    size === "sm"
      ? "min-h-7 gap-1 rounded-lg px-2 text-xs"
      : "min-h-11 min-w-[6.75rem] justify-center gap-1.5 rounded-xl px-2.5 text-sm";
  if (diff === 0) {
    return (
      <span className={`inline-flex items-center font-bold bg-emerald-50 text-emerald-700 ring-1 ring-emerald-200 ${box}`}>
        <Icon d={ICONS.check} size={size === "sm" ? 13 : 15} />
        {t("icMatches")}
      </span>
    );
  }
  const short = diff < 0;
  return (
    <span
      className={`inline-flex items-center font-bold ring-1 ${box} ${
        short ? "bg-red-50 text-red-700 ring-red-200" : "bg-sky-50 text-sky-700 ring-sky-200"
      }`}
    >
      <span className="tabular-nums" style={NUM} dir="ltr">
        {signed(diff)}
      </span>
      <span>{short ? t("icShortWord") : t("icOverWord")}</span>
    </span>
  );
}

/** "Waiting to upload" — a count saved on this PC, not on the server yet. */
export function WaitingMark({ className = "" }: { className?: string }) {
  const { t } = useLocale();
  return (
    <span className={`inline-flex items-center gap-1 font-semibold text-amber-700 ${className}`}>
      <span className="h-2 w-2 shrink-0 rounded-full bg-amber-400" aria-hidden />
      {t("icWaiting")}
    </span>
  );
}

/** A count's result in chips: items · Short n · Over n · Waste n (or All matched). */
export function CountTotalChips({ totals }: { totals: StockCountTotals }) {
  const { t } = useLocale();
  const chip = "inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-bold";
  const num = (n: number) => (
    <span className="tabular-nums" style={NUM} dir="ltr">
      {n}
    </span>
  );
  return (
    <span className="flex flex-wrap items-center gap-1.5">
      <span className={`${chip} bg-stone-100 text-stone-700`}>
        {totals.counted === 1 ? t("icItem1") : t("icItemsN").replace("{n}", String(totals.counted))}
      </span>
      {totals.short > 0 ? (
        <span className={`${chip} bg-red-50 text-red-700`}>
          {t("icShortLabel")} {num(totals.short)}
        </span>
      ) : null}
      {totals.over > 0 ? (
        <span className={`${chip} bg-sky-50 text-sky-700`}>
          {t("icOverLabel")} {num(totals.over)}
        </span>
      ) : null}
      {totals.wasted > 0 ? (
        <span className={`${chip} bg-amber-50 text-amber-800`}>
          {t("icWasteLabel")} {num(totals.wasted)}
        </span>
      ) : null}
      {totals.short === 0 && totals.over === 0 ? (
        <span className={`${chip} bg-emerald-50 text-emerald-700`}>
          <Icon d={ICONS.check} size={11} />
          {t("icAllMatched")}
        </span>
      ) : null}
    </span>
  );
}
