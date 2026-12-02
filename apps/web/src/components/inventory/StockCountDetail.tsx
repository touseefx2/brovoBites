"use client";

import { useMemo } from "react";
import type { StockCount, StockCountLine } from "@bravobites/domain";
import { useLocale } from "@/i18n/locale-context";
import { reportFormatters } from "@/lib/owner-report-text";
import { unitLabelKey } from "@/lib/stock-labels";
import { DiffPill, WaitingMark } from "./count-ui";
import { NUM, Sheet } from "./ui";

/** Shortages first (biggest first), then overs, then the rows that matched. */
function byDifference(a: StockCountLine, b: StockCountLine): number {
  const rank = (l: StockCountLine) => (l.diff < 0 ? 0 : l.diff > 0 ? 1 : 2);
  return rank(a) - rank(b) || Math.abs(b.diff) - Math.abs(a.diff) || a.name.localeCompare(b.name);
}

/** One saved closing count, read-only: totals and per row Expected / Waste / Counted / Difference. */
export function StockCountDetail({ count, onClose }: { count: StockCount; onClose: () => void }) {
  const { t, locale } = useLocale();
  const f = useMemo(() => reportFormatters(locale, false), [locale]);
  const lines = useMemo(() => [...count.lines].sort(byDifference), [count.lines]);
  const tot = count.totals;

  const tiles: { label: string; n: number; tone: string }[] = [
    { label: t("icFilterDone"), n: tot.counted, tone: "text-[var(--ink)]" },
    { label: t("icShortLabel"), n: tot.short, tone: tot.short ? "text-red-700" : "text-[var(--ink)]" },
    { label: t("icOverLabel"), n: tot.over, tone: tot.over ? "text-sky-700" : "text-[var(--ink)]" },
    { label: t("icWasteLabel"), n: tot.wasted, tone: tot.wasted ? "text-amber-700" : "text-[var(--ink)]" },
  ];
  const fig = (n: number, tone = "text-stone-700") => (
    <span className={`tabular-nums ${tone}`} style={NUM} dir="ltr">
      {n}
    </span>
  );

  return (
    <Sheet
      title={t("icDetailTitle").replace("{date}", f.day(count.date))}
      subtitle={
        <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <span>
            {t("icDetailBy")
              .replace("{when}", f.when(count.createdAt))
              .replace("{name}", count.createdByName)}
          </span>
          {count.pendingSync ? <WaitingMark className="text-xs" /> : null}
        </span>
      }
      onClose={onClose}
      wide
      footer={
        <button type="button" className="btn btn-ghost min-h-12 flex-1" onClick={onClose}>
          {t("close")}
        </button>
      }
    >
      <div className="space-y-4">
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
          {tiles.map((tile) => (
            <div key={tile.label} className="rounded-2xl border border-[var(--border)] bg-white px-4 py-3">
              <span className={`block text-2xl font-extrabold leading-none tabular-nums ${tile.tone}`} style={NUM} dir="ltr">
                {tile.n}
              </span>
              <span className="mt-1.5 block text-xs font-semibold text-stone-600">{tile.label}</span>
            </div>
          ))}
        </div>

        {count.note ? (
          <p className="rounded-xl bg-[#f6e6d4] px-3.5 py-2.5 text-sm text-[var(--ink)] [overflow-wrap:anywhere]">
            <b className="me-1.5 text-xs uppercase tracking-[0.08em] text-[var(--gold-deep)]">{t("icNote")}</b>
            {count.note}
          </p>
        ) : null}

        {/* Phone: a card per row */}
        <ul className="space-y-2 sm:hidden">
          {lines.map((l) => (
            <li key={l.inventoryItemId} className="rounded-2xl border border-[var(--border)] bg-white px-4 py-3">
              <div className="flex items-start justify-between gap-3">
                <p className="min-w-0 text-[15px] font-semibold text-[var(--ink)]">
                  {l.name}
                  <span className="ms-1.5 text-xs font-medium text-stone-500">{t(unitLabelKey[l.unit])}</span>
                </p>
                <DiffPill diff={l.diff} size="sm" />
              </div>
              <dl className="mt-2 grid grid-cols-3 gap-2 text-[13px]">
                {[
                  { k: t("icExpected"), v: fig(l.expected) },
                  { k: t("icWasteLabel"), v: l.wasted ? fig(l.wasted, "text-amber-700") : <span className="text-stone-400">—</span> },
                  { k: t("icCounted"), v: fig(l.counted, "font-bold text-[var(--ink)]") },
                ].map((c) => (
                  <div key={c.k} className="flex items-baseline justify-between gap-1 rounded-md bg-[#fff4e8] px-2 py-1">
                    <dt className="text-[11px] text-stone-500">{c.k}</dt>
                    <dd className="font-semibold">{c.v}</dd>
                  </div>
                ))}
              </dl>
            </li>
          ))}
        </ul>

        {/* Wider: one table */}
        <div className="hidden overflow-hidden rounded-2xl border border-[var(--border)] bg-white sm:block">
          <table className="w-full text-[15px]">
            <thead>
              <tr className="border-b border-[#f0dcc6] text-[11px] font-bold uppercase tracking-[0.1em] text-stone-500">
                <th className="px-4 py-2.5 text-start">{t("itemName")}</th>
                <th className="px-2 py-2.5 text-end">{t("icExpected")}</th>
                <th className="px-2 py-2.5 text-end">{t("icWasteLabel")}</th>
                <th className="px-2 py-2.5 text-end">{t("icCounted")}</th>
                <th className="px-4 py-2.5 text-end">{t("icDifference")}</th>
              </tr>
            </thead>
            <tbody>
              {lines.map((l) => (
                <tr key={l.inventoryItemId} className="border-b border-[#f8ecdc] last:border-0 dark:border-[var(--border)]">
                  <td className="px-4 py-2.5 font-semibold text-[var(--ink)]">
                    {l.name}
                    <span className="ms-1.5 text-xs font-medium text-stone-500">{t(unitLabelKey[l.unit])}</span>
                  </td>
                  <td className="px-2 py-2.5 text-end">{fig(l.expected)}</td>
                  <td className="px-2 py-2.5 text-end">
                    {l.wasted ? fig(l.wasted, "text-amber-700") : <span className="text-stone-400">—</span>}
                  </td>
                  <td className="px-2 py-2.5 text-end">{fig(l.counted, "font-bold text-[var(--ink)]")}</td>
                  <td className="px-4 py-2.5 text-end">
                    <DiffPill diff={l.diff} size="sm" />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </Sheet>
  );
}
