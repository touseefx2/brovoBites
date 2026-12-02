"use client";

import { memo, useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import type { AppUser, Category, InventoryItem, Product } from "@bravobites/domain";
import { STOCK_COUNT_MAX_LINES, inventoryItemName, stockLevel } from "@bravobites/domain";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { useLocale } from "@/i18n/locale-context";
import type { MessageKey } from "@/i18n/dictionaries";
import { mapFirebaseError } from "@/lib/errors";
import { saveStockCount } from "@/lib/firestore";
import { reportFormatters } from "@/lib/owner-report-text";
import {
  countFormSummary,
  countInputs,
  countRowState,
  clearCountDraft,
  newCountClientId,
  wasteOnlyEntries,
  writeCountDraft,
  type CountDraft,
  type CountEntries,
  type CountEntry,
  type CountListLine,
} from "@/lib/stock-count-form";
import { unitLabelKey } from "@/lib/stock-labels";
import { DiffPill } from "./count-ui";
import { FieldLabel, ICONS, Icon, LEVEL_STYLE, NUM, Sheet } from "./ui";

type RowFilter = "all" | "todo" | "done" | "diff" | "low";

const FILTERS: { key: RowFilter; label: MessageKey }[] = [
  { key: "all", label: "icFilterAll" },
  { key: "todo", label: "icFilterTodo" },
  { key: "done", label: "icFilterDone" },
  { key: "diff", label: "icFilterDiff" },
  { key: "low", label: "icFilterLow" },
];

/** Shortages / overs named in the confirm (the rest as "+N more"). */
const CONFIRM_LIST = 6;

/**
 * The closing count form: every stock row of the branch with its Expected
 * (live — this PC's waiting sales included, and it moves if a sale syncs
 * while counting), what was counted, optional waste, and the difference.
 * Typed numbers are kept as a draft in this browser until saved.
 */
export function ClosingCountSheet({
  branchId,
  date,
  user,
  items,
  products,
  categories,
  draft,
  onClose,
}: {
  branchId: string;
  /** Business day the count files under (fixed when the form opened). */
  date: string;
  user: AppUser;
  /** The branch's stock rows, pending-adjusted and live. */
  items: InventoryItem[];
  products: Product[];
  categories: Category[];
  /** The unsaved count of this day, if any (its id is reused). */
  draft: Pick<CountDraft, "countClientId" | "entries" | "note">;
  onClose: () => void;
}) {
  const { t, locale } = useLocale();
  const f = useMemo(() => reportFormatters(locale, false), [locale]);
  const countClientId = draft.countClientId;
  const [entries, setEntries] = useState<CountEntries>(draft.entries);
  const [note, setNote] = useState(draft.note);
  const [queryText, setQueryText] = useState("");
  const [filter, setFilter] = useState<RowFilter>("all");
  const [cat, setCat] = useState<string>("all");
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState<{ offline: boolean; short: number; over: number } | null>(null);
  // Rows typed into since the filter was chosen stay in view (no row vanishing mid-typing).
  const [touched, setTouched] = useState<ReadonlySet<string>>(() => new Set());
  const done = useRef(false);

  // Every change is kept at once: an accidental close or a reload loses nothing.
  useEffect(() => {
    if (done.current) return;
    writeCountDraft(branchId, date, { countClientId, entries, note });
  }, [branchId, date, countClientId, entries, note]);

  const setEntry = useCallback((id: string, patch: Partial<CountEntry>) => {
    setEntries((cur) => {
      const prev = cur[id] ?? { counted: "", wasted: "" };
      return { ...cur, [id]: { ...prev, ...patch } };
    });
    setTouched((cur) => (cur.has(id) ? cur : new Set(cur).add(id)));
  }, []);
  const resetTouched = () => setTouched(new Set());

  // Category of each row: from its menu item (rows of removed items → Other).
  const catOf = useMemo(() => {
    const byProduct = new Map(products.map((p) => [p.id, p.categoryId]));
    const known = new Set(categories.map((c) => c.id));
    return (item: InventoryItem) => {
      const c = byProduct.get(item.productId);
      return c && known.has(c) ? c : "_other";
    };
  }, [products, categories]);

  const sorted = useMemo(() => {
    const order = new Map(categories.map((c, i) => [c.id, i]));
    return [...items].sort(
      (a, b) =>
        (order.get(catOf(a)) ?? 1e6) - (order.get(catOf(b)) ?? 1e6) ||
        inventoryItemName(a).localeCompare(inventoryItemName(b)),
    );
  }, [items, categories, catOf]);

  const catChips = useMemo(() => {
    const used = new Map<string, number>();
    for (const i of items) used.set(catOf(i), (used.get(catOf(i)) ?? 0) + 1);
    const out = categories.filter((c) => used.has(c.id)).map((c) => ({ id: c.id, name: c.name, n: used.get(c.id)! }));
    if (used.has("_other")) out.push({ id: "_other", name: t("other"), n: used.get("_other")! });
    return out;
  }, [items, categories, catOf, t]);

  const summary = useMemo(() => countFormSummary(items, entries), [items, entries]);

  const matchesFilter = useCallback(
    (item: InventoryItem, f: RowFilter) => {
      if (f === "all") return true;
      if (f === "low") return stockLevel(item) !== "ok";
      const st = countRowState(item, entries[item.id]);
      if (f === "todo") return st.line === null;
      if (f === "done") return st.line !== null;
      return st.line !== null && st.line.diff !== 0;
    },
    [entries],
  );

  const filterCounts = useMemo(() => {
    const c: Record<RowFilter, number> = { all: 0, todo: 0, done: 0, diff: 0, low: 0 };
    for (const i of items) for (const fl of FILTERS) if (matchesFilter(i, fl.key)) c[fl.key] += 1;
    return c;
  }, [items, matchesFilter]);

  const groups = useMemo(() => {
    const q = queryText.trim().toLowerCase();
    const out: { id: string; name: string; rows: InventoryItem[] }[] = [];
    for (const item of sorted) {
      if (cat !== "all" && catOf(item) !== cat) continue;
      if (q && !inventoryItemName(item).toLowerCase().includes(q)) continue;
      if (!touched.has(item.id) && !matchesFilter(item, filter)) continue;
      const id = catOf(item);
      let g = out[out.length - 1];
      if (!g || g.id !== id) {
        g = { id, name: id === "_other" ? t("other") : (categories.find((c) => c.id === id)?.name ?? t("other")), rows: [] };
        out.push(g);
      }
      g.rows.push(item);
    }
    return out;
  }, [sorted, cat, catOf, queryText, matchesFilter, filter, touched, categories, t]);

  const tooMany = summary.counted > STOCK_COUNT_MAX_LINES;
  const canSave = summary.counted > 0 && !tooMany && !busy;

  function confirmText(): string {
    const unit = (l: CountListLine) => `${l.name} ${l.n} ${t(unitLabelKey[l.unit])}`;
    const list = (rows: CountListLine[]) =>
      rows.slice(0, CONFIRM_LIST).map(unit).join(", ") +
      (rows.length > CONFIRM_LIST ? ` ${t("icMore").replace("{n}", String(rows.length - CONFIRM_LIST))}` : "");
    return [
      t("icConfirmCounted").replace("{n}", String(summary.counted)).replace("{total}", String(summary.total)),
      summary.shortList.length ? t("icConfirmShort").replace("{list}", list(summary.shortList)) : "",
      summary.overList.length ? t("icConfirmOver").replace("{list}", list(summary.overList)) : "",
      !summary.shortList.length && !summary.overList.length ? t("icConfirmMatch") : "",
      summary.wasteNoCount ? t("icConfirmWasteNoCount").replace("{n}", String(summary.wasteNoCount)) : "",
      t("icConfirmApply"),
    ]
      .filter(Boolean)
      .join("\n");
  }

  async function save() {
    if (!canSave) return;
    setBusy(true);
    setError(null);
    try {
      // The live rows: a sale that synced while counting is in Expected.
      await saveStockCount({ branchId, date, countClientId, lines: countInputs(items, entries), note, user });
      done.current = true;
      // Waste typed without a count was not saved: keep it as a new draft
      // (its own count id — this one is used) so it is not lost.
      const leftover = wasteOnlyEntries(items, entries);
      if (Object.keys(leftover).length > 0) {
        writeCountDraft(branchId, date, { countClientId: newCountClientId(), entries: leftover, note: "" });
      } else clearCountDraft(branchId, date);
      setConfirming(false);
      setSaved({
        offline: typeof navigator !== "undefined" && navigator.onLine === false,
        short: summary.short,
        over: summary.over,
      });
    } catch (e) {
      setConfirming(false);
      setError(mapFirebaseError(e, locale));
    } finally {
      setBusy(false);
    }
  }

  // Enter in a count box → the next row's box (counting down the shelf).
  const onCountKey = useCallback((e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key !== "Enter") return;
    e.preventDefault();
    const all = [...document.querySelectorAll<HTMLInputElement>("input[data-count-input]")];
    const next = all[all.indexOf(e.currentTarget) + 1];
    if (next) {
      next.focus();
      next.select();
    } else e.currentTarget.blur();
  }, []);

  const num = (n: number, tone = "text-[var(--ink)]") => (
    <b className={`tabular-nums ${tone}`} style={NUM} dir="ltr">
      {n}
    </b>
  );

  return (
    <>
      <Sheet
        title={t("icSheetTitle")}
        subtitle={
          <span>
            <span className="font-semibold text-[var(--ink)]">{f.day(date)}</span> · {t("icSheetSub")}
          </span>
        }
        // Escape / backdrop do nothing while a question is open over the form.
        onClose={() => {
          if (!confirming && !saved && !busy) onClose();
        }}
        wide
        footer={
          <div className="w-full">
            <p className="mb-2.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-stone-600" role="status" aria-live="polite">
              <span>
                {t("icCounted")} {num(summary.counted)}
                <span className="text-stone-400" style={NUM} dir="ltr">
                  {" "}/ {summary.total}
                </span>
              </span>
              <span aria-hidden className="text-stone-300">·</span>
              <span>
                {t("icShortLabel")} {num(summary.short, summary.short ? "text-red-700" : "text-[var(--ink)]")}
              </span>
              <span aria-hidden className="text-stone-300">·</span>
              <span>
                {t("icOverLabel")} {num(summary.over, summary.over ? "text-sky-700" : "text-[var(--ink)]")}
              </span>
              {summary.wasted > 0 ? (
                <>
                  <span aria-hidden className="text-stone-300">·</span>
                  <span>
                    {t("icWasteLabel")} {num(summary.wasted, "text-amber-700")}
                  </span>
                </>
              ) : null}
            </p>
            {summary.wasteNoCount > 0 ? (
              <p className="mb-2 text-xs font-semibold text-amber-800">
                {t("icWasteNoCountNote").replace("{n}", String(summary.wasteNoCount))}
              </p>
            ) : null}
            {tooMany ? (
              <p className="mb-2 text-xs font-semibold text-red-700">{t("icTooMany").replace("{n}", String(STOCK_COUNT_MAX_LINES))}</p>
            ) : null}
            {error ? <div className="toast-error mb-2">{error}</div> : null}
            <div className="flex gap-2">
              <button type="button" className="btn btn-ghost min-h-12 flex-1" onClick={onClose} disabled={busy}>
                {t("close")}
              </button>
              <button
                type="button"
                className="btn min-h-12 flex-[2] gap-2"
                onClick={() => setConfirming(true)}
                disabled={!canSave}
                title={summary.counted === 0 ? t("icNothingYet") : undefined}
              >
                <Icon d={ICONS.check} size={18} />
                {busy ? t("saving") : t("icSave")}
              </button>
            </div>
          </div>
        }
      >
        <div className="space-y-3">
          <label className="relative block">
            <span className="sr-only">{t("icSearch")}</span>
            <span className="pointer-events-none absolute inset-y-0 start-3 flex items-center text-stone-400">
              <Icon d={ICONS.search} size={16} />
            </span>
            <input
              className="input input-with-icon min-h-11 w-full text-[15px]"
              value={queryText}
              onChange={(e) => {
                setQueryText(e.target.value);
                resetTouched();
              }}
              placeholder={t("icSearch")}
              autoComplete="off"
              type="search"
            />
          </label>

          {/* What to show: count progress + level */}
          <div className="flex flex-wrap gap-1.5" role="group" aria-label={t("icFiltersLabel")}>
            {FILTERS.map((fl) => {
              const on = filter === fl.key;
              return (
                <button
                  key={fl.key}
                  type="button"
                  aria-pressed={on}
                  onClick={() => {
                    setFilter(on && fl.key !== "all" ? "all" : fl.key);
                    resetTouched();
                  }}
                  className={`inv-cat-chip inline-flex min-h-11 items-center gap-2 rounded-full px-3.5 text-[13px] font-bold transition ${
                    on
                      ? "bg-[#2a140e] text-[#fff4e8] dark:bg-[var(--gold)] dark:text-[#2a140e]"
                      : "bg-white text-stone-700 ring-1 ring-[var(--border)] hover:ring-[var(--gold)]/50 dark:bg-stone-800 dark:text-stone-200"
                  }`}
                >
                  {fl.key === "diff" ? <span className="h-2 w-2 rounded-full bg-red-500" aria-hidden /> : null}
                  {fl.key === "low" ? <span className="h-2 w-2 rounded-full bg-amber-500" aria-hidden /> : null}
                  {t(fl.label)}
                  <span
                    className={`min-w-6 rounded-full px-1.5 py-0.5 text-center text-[11px] tabular-nums ${
                      on ? "bg-white/15 dark:bg-[rgba(42,20,14,0.14)]" : "bg-stone-100 text-stone-600"
                    }`}
                    style={NUM}
                    dir="ltr"
                  >
                    {filterCounts[fl.key]}
                  </span>
                </button>
              );
            })}
          </div>

          {catChips.length > 1 ? (
            <div className="-mx-1 flex gap-1.5 overflow-x-auto px-1 pb-1" role="group" aria-label={t("category")}>
              {[{ id: "all", name: t("invAllCategories"), n: items.length }, ...catChips].map((c) => {
                const on = cat === c.id;
                return (
                  <button
                    key={c.id}
                    type="button"
                    aria-pressed={on}
                    onClick={() => {
                      setCat(on && c.id !== "all" ? "all" : c.id);
                      resetTouched();
                    }}
                    className={`inline-flex min-h-11 shrink-0 items-center gap-1.5 rounded-lg px-3 text-[13px] font-semibold transition ${
                      on
                        ? "bg-[#f6e6d4] text-[var(--gold-deep)] ring-1 ring-[var(--gold)]/50"
                        : "text-stone-600 ring-1 ring-[var(--border)] hover:text-[var(--ink)]"
                    }`}
                  >
                    {c.name}
                    <span className="tabular-nums text-[11px] opacity-70" style={NUM} dir="ltr">
                      {c.n}
                    </span>
                  </button>
                );
              })}
            </div>
          ) : null}

          <p className="flex items-start gap-1.5 text-xs text-stone-500">
            <span className="mt-px shrink-0">
              <Icon d={ICONS.info} size={14} />
            </span>
            {t("icLiveHint")}
          </p>

          {groups.length === 0 ? (
            <p className="rounded-2xl border border-dashed border-[var(--border)] bg-white px-4 py-8 text-center text-sm text-stone-600">
              {t("invNoMatch")}
            </p>
          ) : (
            <div className="space-y-4">
              {groups.map((g) => (
                <section key={g.id} aria-label={g.name}>
                  <h4 className="mb-2 flex items-center gap-2 text-[11px] font-bold uppercase tracking-[0.14em] text-stone-500">
                    {g.name}
                    <span className="tabular-nums font-semibold tracking-normal text-stone-400" style={NUM}>
                      {g.rows.length}
                    </span>
                  </h4>
                  <ul className="space-y-2">
                    {g.rows.map((item) => (
                      <CountRow
                        key={item.id}
                        item={item}
                        entry={entries[item.id]}
                        onEntry={setEntry}
                        onCountKey={onCountKey}
                      />
                    ))}
                  </ul>
                </section>
              ))}
            </div>
          )}

          <div className="pt-1">
            <FieldLabel htmlFor="ic-note">{t("icNote")}</FieldLabel>
            <input
              id="ic-note"
              className="input min-h-11 w-full"
              value={note}
              maxLength={300}
              onChange={(e) => setNote(e.target.value)}
              placeholder={t("icNotePlaceholder")}
            />
          </div>
        </div>
      </Sheet>

      <ConfirmDialog
        open={confirming}
        title={t("icConfirmTitle")}
        message={confirmText()}
        confirmLabel={busy ? t("saving") : t("icSave")}
        cancelLabel={t("cancel")}
        busy={busy}
        focusConfirm
        onCancel={() => !busy && setConfirming(false)}
        onConfirm={() => void save()}
      />

      <ConfirmDialog
        open={Boolean(saved)}
        success
        hideCancel
        focusConfirm
        title={t("icSavedTitle")}
        message={
          saved
            ? [
                t("icSavedBody"),
                `${t("icShortLabel")} ${saved.short} · ${t("icOverLabel")} ${saved.over}`,
                saved.offline ? t("icSavedOffline") : "",
              ]
                .filter(Boolean)
                .join("\n")
            : ""
        }
        confirmLabel={t("ok")}
        cancelLabel={t("close")}
        onConfirm={onClose}
        onCancel={onClose}
      />
    </>
  );
}

/* ── One row to count ── */

const CountRow = memo(function CountRow({
  item,
  entry,
  onEntry,
  onCountKey,
}: {
  item: InventoryItem;
  entry: CountEntry | undefined;
  onEntry: (id: string, patch: Partial<CountEntry>) => void;
  onCountKey: (e: KeyboardEvent<HTMLInputElement>) => void;
}) {
  const { t } = useLocale();
  const name = inventoryItemName(item);
  const st = countRowState(item, entry);
  const unit = t(unitLabelKey[item.unit]);
  const wasteShown = Boolean(entry?.wasteOpen || (entry?.wasted ?? "") !== "");
  const n = st.counted ?? 0;
  const bar =
    st.line === null
      ? "bg-stone-200 dark:bg-stone-700"
      : st.line.diff === 0
        ? "bg-emerald-500"
        : st.line.diff < 0
          ? "bg-red-500"
          : "bg-sky-500";
  const level = stockLevel(item);
  const stepBtn =
    "flex h-11 w-11 shrink-0 items-center justify-center rounded-xl border border-[var(--border)] bg-white text-[var(--ink)] transition hover:bg-stone-50 disabled:opacity-40";

  return (
    <li className="relative overflow-hidden rounded-2xl border border-[var(--border)] bg-white py-3 pe-3 ps-4 shadow-[0_1px_2px_rgba(42,20,14,0.04)]">
      <span className={`absolute inset-y-0 start-0 w-1 transition-colors ${bar}`} aria-hidden />
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2.5">
        <div className="min-w-0 flex-1">
          <p className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <span className="truncate text-[15px] font-bold text-[var(--ink)]">{item.productName}</span>
            {item.variationLabel ? (
              <span className="rounded-md bg-[#f6e6d4] px-1.5 py-0.5 text-[11px] font-bold text-[var(--gold-deep)]">
                {item.variationLabel}
              </span>
            ) : null}
            {level !== "ok" ? (
              <span className={`rounded-full px-1.5 py-0.5 text-[10px] font-bold ${LEVEL_STYLE[level].pill}`}>
                {level === "out" ? t("outOfStock") : t("lowStock")}
              </span>
            ) : null}
          </p>
          {item.pendingSync ? (
            <p className="mt-1 inline-flex items-center gap-1 text-[11px] font-semibold text-amber-700">
              <span className="h-1.5 w-1.5 rounded-full bg-amber-400" aria-hidden />
              {t("invPending")}
            </p>
          ) : null}
        </div>

        {/* Expected — live */}
        <div className="shrink-0 text-end">
          <p className="text-[10px] font-bold uppercase tracking-[0.1em] text-stone-500">{t("icExpected")}</p>
          <p className="mt-0.5 leading-none">
            <span
              className={`text-xl font-extrabold tabular-nums ${item.currentStock < 0 ? "text-red-700" : "text-[var(--ink)]"}`}
              style={NUM}
              dir="ltr"
            >
              {item.currentStock}
            </span>{" "}
            <span className="text-[11px] font-semibold text-stone-500">{unit}</span>
          </p>
        </div>

        {/* Counted: − [n] + · difference */}
        <div className="flex w-full items-center gap-2 sm:w-auto">
          <div className="flex flex-1 items-center gap-1.5 sm:flex-none">
            <button
              type="button"
              className={stepBtn}
              onClick={() => onEntry(item.id, { counted: String(Math.max(0, n - 1)) })}
              disabled={st.counted === null || n <= 0}
              aria-label={`−1 · ${name}`}
            >
              <Icon d={ICONS.minus} size={16} />
            </button>
            <input
              data-count-input
              className="input h-11 min-h-11 w-full min-w-0 flex-1 px-1 text-center text-lg font-extrabold tabular-nums sm:!w-20 sm:flex-none"
              style={NUM}
              type="number"
              inputMode="numeric"
              min="0"
              step="1"
              dir="ltr"
              placeholder="–"
              value={entry?.counted ?? ""}
              onChange={(e) => onEntry(item.id, { counted: e.target.value })}
              onKeyDown={onCountKey}
              onFocus={(e) => e.currentTarget.select()}
              aria-label={t("icCountedFor").replace("{name}", name)}
            />
            <button
              type="button"
              className={stepBtn}
              onClick={() => onEntry(item.id, { counted: String(n + 1) })}
              aria-label={`+1 · ${name}`}
            >
              <Icon d={ICONS.plus} size={16} />
            </button>
          </div>
          {st.line ? (
            <DiffPill diff={st.line.diff} />
          ) : item.currentStock - st.wasted < 0 ? (
            // Oversold (Expected below 0): "Matches" would record an overage — say what it sets.
            <button
              type="button"
              className="inline-flex min-h-11 min-w-[6.75rem] items-center justify-center gap-1.5 rounded-xl border border-dashed border-stone-300 px-2.5 text-sm font-bold text-stone-600 transition hover:bg-stone-50"
              onClick={() => onEntry(item.id, { counted: "0" })}
              aria-label={`${t("icNoneLeft")} — ${name}`}
              title={`${t("icNoneLeft")} — ${name}`}
            >
              {t("icNoneLeft")}
            </button>
          ) : (
            <button
              type="button"
              className="inline-flex min-h-11 min-w-[6.75rem] items-center justify-center gap-1.5 rounded-xl border border-dashed border-emerald-300 px-2.5 text-sm font-bold text-emerald-700 transition hover:bg-emerald-50 dark:border-emerald-500/40"
              onClick={() => onEntry(item.id, { counted: String(Math.max(0, item.currentStock - st.wasted)) })}
              aria-label={t("icMatchesFor").replace("{name}", name)}
              title={t("icMatchesFor").replace("{name}", name)}
            >
              <Icon d={ICONS.check} size={15} />
              {t("icMatches")}
            </button>
          )}
        </div>
      </div>

      {/* Optional waste */}
      {wasteShown ? (
        <div className="mt-2.5 flex flex-wrap items-center gap-2 rounded-xl bg-amber-50 px-2.5 py-2">
          <label className="text-xs font-bold text-amber-800" htmlFor={`ic-w-${item.id}`}>
            {t("icWasteLabel")}
          </label>
          <input
            id={`ic-w-${item.id}`}
            className="input h-11 min-h-11 !w-20 px-1 text-center text-base font-bold tabular-nums"
            style={NUM}
            type="number"
            inputMode="numeric"
            min="0"
            step="1"
            dir="ltr"
            placeholder="0"
            value={entry?.wasted ?? ""}
            onChange={(e) => onEntry(item.id, { wasted: e.target.value, wasteOpen: true })}
            aria-label={t("icWasteFor").replace("{name}", name)}
          />
          <span className="text-[11px] font-semibold text-stone-500">{unit}</span>
          <span className="min-w-0 flex-1 text-xs text-amber-800">
            {st.line === null && st.wasted > 0 ? <b>{t("icWasteNoCount")}</b> : t("icWasteHint")}
          </span>
          <button
            type="button"
            className="flex h-11 w-11 shrink-0 items-center justify-center rounded-lg text-stone-500 transition hover:bg-white"
            onClick={() => onEntry(item.id, { wasted: "", wasteOpen: false })}
            aria-label={`${t("icRemoveWaste")} — ${name}`}
            title={t("icRemoveWaste")}
          >
            <Icon d={ICONS.close} size={16} />
          </button>
        </div>
      ) : (
        <button
          type="button"
          className="-mb-2.5 mt-0.5 inline-flex min-h-11 items-center gap-1 rounded-lg px-1 text-xs font-bold text-[var(--gold-deep)] transition hover:underline"
          onClick={() => onEntry(item.id, { wasteOpen: true })}
          aria-label={`${t("icAddWaste")} — ${name}`}
        >
          <Icon d={ICONS.plus} size={13} />
          {t("icAddWaste")}
        </button>
      )}
    </li>
  );
});
