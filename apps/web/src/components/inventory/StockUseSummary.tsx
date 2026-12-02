"use client";

import { inventoryItemName } from "@bravobites/domain";
import { useLocale } from "@/i18n/locale-context";
import type { SoldUnit, StockUsePreviewLine } from "@/lib/stock-use-preview";
import { ICONS, Icon, NUM } from "./ui";

/** Name of a sold unit: "Wings" or "Soft Drink · 1.5 Litre". */
export function soldUnitName(unit: SoldUnit): string {
  return unit.variation ? `${unit.product.name} · ${unit.variation.label}` : unit.product.name;
}

/** "Wings ×6" chips, "+ chosen Chilled Drink", or "Takes nothing from stock". */
export function StockUseSummary({
  lines,
  picks,
  emptyTone,
  missing = 0,
}: {
  lines: StockUsePreviewLine[];
  picks: string[];
  /** Nothing taken: red when it's Auto's doing (likely a gap), muted when a rule says so. */
  emptyTone: "warn" | "muted";
  missing?: number;
}) {
  const { t } = useLocale();
  return (
    <div className="flex flex-wrap items-center gap-1">
      {lines.map((l) => (
        <span
          key={l.inv.id}
          className="inline-flex max-w-full items-center gap-1 rounded-lg bg-stone-100 px-2 py-0.5 text-[12px] font-semibold text-stone-700"
        >
          <span className="truncate">{inventoryItemName(l.inv)}</span>
          <span className="shrink-0 font-extrabold tabular-nums text-[var(--ink)]" style={NUM} dir="ltr">
            ×{l.qty}
          </span>
        </span>
      ))}
      {picks.map((name, i) => (
        <span
          key={`pick-${i}`}
          className="inline-flex items-center rounded-lg border border-dashed border-stone-300 px-2 py-0.5 text-[12px] font-semibold text-stone-600"
        >
          {t("suChosen").replace("{name}", name)}
        </span>
      ))}
      {lines.length === 0 && picks.length === 0 ? (
        <span
          className={`inline-flex items-center gap-1 rounded-lg px-2 py-0.5 text-[12px] font-bold ${
            emptyTone === "warn" ? "bg-red-50 text-red-700" : "bg-stone-100 text-stone-600"
          }`}
        >
          {emptyTone === "warn" ? <Icon d={ICONS.alert} size={12} /> : null}
          {t("suTakesNothing")}
        </span>
      ) : null}
      {missing > 0 ? (
        <span className="text-[11px] font-semibold text-amber-700">
          · {t("suNotHereN").replace("{n}", String(missing))}
        </span>
      ) : null}
    </div>
  );
}
