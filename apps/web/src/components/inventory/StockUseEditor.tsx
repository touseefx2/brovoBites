"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import type { AppUser, InventoryItem, StockRecipe, StockRecipeLine } from "@bravobites/domain";
import { STOCK_RECIPE_MAX_LINES, formatOrderDateTime, inventoryItemName, stockKey } from "@bravobites/domain";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { useLocale } from "@/i18n/locale-context";
import { mapFirebaseError } from "@/lib/errors";
import { deleteStockRecipe, saveStockRecipe } from "@/lib/firestore";
import { unitLabelKey } from "@/lib/stock-labels";
import type { SoldUnit, StockUsePreviewLine } from "@/lib/stock-use-preview";
import { StockUseSummary, soldUnitName } from "./StockUseSummary";
import { FieldLabel, ICONS, Icon, NUM, Sheet } from "./ui";

type DraftLine = {
  /** stockKey of the row. */
  key: string;
  productId: string;
  variationId?: string;
  /** The row's name as saved (shown when this branch doesn't stock it). */
  name: string;
  qty: string;
};

function draftOf(recipe: StockRecipe | undefined): DraftLine[] {
  return (recipe?.lines ?? []).map((l) => ({
    key: stockKey(l.productId, l.variationId),
    productId: l.productId,
    variationId: l.variationId,
    name: l.name,
    qty: String(l.qty),
  }));
}

/** Same rows, same amounts (order doesn't matter) — Save stays off when nothing changed. */
function signature(lines: { key: string; qty: number }[]): string {
  return lines
    .map((l) => `${l.key}=${l.qty}`)
    .sort()
    .join("|");
}

const wholeQty = (s: string) => {
  const n = Number(s);
  return Number.isInteger(n) && n >= 1 ? n : 0;
};

/**
 * Owner: set what ONE sale of an item (or one size) takes from stock, for
 * every branch. Rows are picked from this branch's stock items; "Takes
 * nothing" saves an empty rule; Reset to Auto deletes the rule.
 */
export function StockUseEditor({
  unit,
  branchId,
  user,
  items,
  invByKey,
  ownRecipe,
  inheritedRecipe,
  autoLines,
  onClose,
}: {
  unit: SoldUnit;
  branchId: string;
  user: AppUser;
  /** This branch's stock rows (the picker). */
  items: InventoryItem[];
  invByKey: Map<string, InventoryItem>;
  /** The rule set for exactly this item / size. */
  ownRecipe?: StockRecipe;
  /** A size without its own rule that follows the all-sizes rule. */
  inheritedRecipe?: StockRecipe;
  /** What Auto takes now (no rule for this item). */
  autoLines: StockUsePreviewLine[];
  onClose: () => void;
}) {
  const { t, locale } = useLocale();
  const startFrom = ownRecipe ?? inheritedRecipe;
  // What "Reset" deletes: this item's / size's own rule, else (a size that
  // follows it) the all-sizes rule — otherwise that one could never be removed.
  const removable = ownRecipe ?? inheritedRecipe;
  const removesAllSizes = !ownRecipe && Boolean(inheritedRecipe);
  const [lines, setLines] = useState<DraftLine[]>(() => draftOf(startFrom));
  const [nothing, setNothing] = useState(Boolean(startFrom && startFrom.lines.length === 0));
  const [picking, setPicking] = useState(false);
  const [pickQuery, setPickQuery] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmReset, setConfirmReset] = useState(false);
  const focusKey = useRef<string | null>(null);
  const listRef = useRef<HTMLUListElement>(null);

  const name = soldUnitName(unit);

  // Focus the amount of a line just added.
  useEffect(() => {
    if (!focusKey.current) return;
    const input = listRef.current?.querySelector<HTMLInputElement>(`input[data-key="${CSS.escape(focusKey.current)}"]`);
    focusKey.current = null;
    input?.focus();
    input?.select();
  }, [lines]);

  const rowOf = (l: Pick<DraftLine, "key" | "productId">) => invByKey.get(l.key) ?? invByKey.get(l.productId);

  const pickable = useMemo(() => {
    const q = pickQuery.trim().toLowerCase();
    return items
      .filter((i) => !i.productId.startsWith("manual_"))
      .filter((i) => !q || inventoryItemName(i).toLowerCase().includes(q))
      .sort((a, b) => inventoryItemName(a).localeCompare(inventoryItemName(b)));
  }, [items, pickQuery]);

  const added = new Set(lines.map((l) => l.key));
  const tooMany = lines.length > STOCK_RECIPE_MAX_LINES;
  const allWhole = lines.every((l) => wholeQty(l.qty) >= 1);
  const valid = nothing || (lines.length > 0 && allWhole && !tooMany);
  const draftSig = nothing ? "" : signature(lines.map((l) => ({ key: l.key, qty: wholeQty(l.qty) })));
  const ownSig = ownRecipe ? signature(ownRecipe.lines.map((l) => ({ key: stockKey(l.productId, l.variationId), qty: l.qty }))) : null;
  const unchanged = ownRecipe !== undefined && ownSig === draftSig && (ownRecipe.lines.length === 0) === nothing;

  function addRow(inv: InventoryItem) {
    const key = stockKey(inv.productId, inv.variationId);
    if (added.has(key)) return;
    focusKey.current = key;
    setLines((list) => [
      ...list,
      { key, productId: inv.productId, variationId: inv.variationId, name: inventoryItemName(inv), qty: "1" },
    ]);
    setPicking(false);
    setPickQuery("");
  }

  function setQty(key: string, qty: string) {
    setLines((list) => list.map((l) => (l.key === key ? { ...l, qty } : l)));
  }

  function startFromAuto() {
    setLines(
      autoLines.map((l) => ({
        key: stockKey(l.inv.productId, l.inv.variationId),
        productId: l.inv.productId,
        variationId: l.inv.variationId,
        name: inventoryItemName(l.inv),
        qty: String(l.qty),
      })),
    );
  }

  async function save() {
    if (!valid || busy || unchanged) return;
    setBusy(true);
    setError(null);
    try {
      const out: StockRecipeLine[] = nothing
        ? []
        : lines.map((l) => {
            const inv = rowOf(l);
            return {
              productId: l.productId,
              ...(l.variationId ? { variationId: l.variationId } : {}),
              name: inv ? inventoryItemName(inv) : l.name,
              qty: wholeQty(l.qty),
            };
          });
      await saveStockRecipe({
        branchId,
        productId: unit.product.id,
        variationId: unit.variation?.id,
        productName: unit.product.name,
        variationLabel: unit.variation?.label,
        lines: out,
        previous: ownRecipe,
        user,
      });
      onClose();
    } catch (e) {
      setError(mapFirebaseError(e, locale));
      setBusy(false);
    }
  }

  async function reset() {
    if (!removable || busy) return;
    setBusy(true);
    setError(null);
    try {
      await deleteStockRecipe({ branchId, recipe: removable, user });
      setConfirmReset(false);
      onClose();
    } catch (e) {
      setConfirmReset(false);
      setError(mapFirebaseError(e, locale));
      setBusy(false);
    }
  }

  return (
    <>
      <Sheet
        wide
        title={name}
        subtitle={
          <span className="flex flex-wrap items-center gap-2">
            {unit.isDeal ? (
              <span className="rounded-md bg-sky-50 px-1.5 py-0.5 text-[11px] font-bold text-sky-700">{t("suDealTag")}</span>
            ) : null}
            {t("suEditorHint")}
          </span>
        }
        onClose={() => {
          if (!busy && !confirmReset) onClose();
        }}
        footer={
          <>
            <button type="button" className="btn btn-ghost min-h-12 flex-1" onClick={onClose} disabled={busy}>
              {t("cancel")}
            </button>
            <button
              type="button"
              className="btn min-h-12 flex-[2]"
              onClick={() => void save()}
              disabled={!valid || busy || unchanged}
            >
              {busy ? t("saving") : t("save")}
            </button>
          </>
        }
      >
        <div className="space-y-5">
          {/* Auto, for reference */}
          <div className="rounded-2xl border border-dashed border-[var(--border)] bg-stone-50 p-3.5">
            <div className="mb-2 flex items-center justify-between gap-2">
              <p className="inline-flex items-center gap-1.5 text-[11px] font-bold uppercase tracking-[0.12em] text-stone-500">
                <Icon d={ICONS.auto} size={13} />
                {t("suAutoNow")}
              </p>
              {!nothing && lines.length === 0 && autoLines.length > 0 ? (
                <button
                  type="button"
                  className="-me-1 min-h-11 rounded-xl px-3 text-sm font-bold text-[var(--gold-deep)] transition hover:bg-white"
                  onClick={startFromAuto}
                >
                  {t("suUseAuto")}
                </button>
              ) : null}
            </div>
            <StockUseSummary lines={autoLines} picks={unit.picks} emptyTone="warn" />
          </div>

          {inheritedRecipe && !ownRecipe ? (
            <p className="toast-warn flex items-start gap-2 text-[13px]">
              <span className="mt-0.5 shrink-0">
                <Icon d={ICONS.info} size={15} />
              </span>
              {t("suInherited")}
            </p>
          ) : null}

          {/* The rule */}
          <section className="space-y-3">
            <FieldLabel>{t("suEachSale")}</FieldLabel>

            <label className="flex min-h-14 cursor-pointer items-center justify-between gap-3 rounded-2xl border border-[var(--border)] bg-white px-3.5 py-3">
              <span className="min-w-0">
                <span className="block text-sm font-bold text-[var(--ink)]">{t("suTakesNothing")}</span>
                <span className="block text-xs text-stone-600">{t("suNothingHint")}</span>
              </span>
              <button
                type="button"
                role="switch"
                aria-checked={nothing}
                aria-label={t("suTakesNothing")}
                onClick={() => setNothing((v) => !v)}
                className={`pos-switch relative inline-flex h-7 w-12 shrink-0 items-center rounded-full transition-colors ${nothing ? "is-on" : ""}`}
              >
                <span
                  className={`inline-block size-[1.375rem] rounded-full bg-white shadow transition-transform ${
                    nothing ? "translate-x-[1.375rem] rtl:-translate-x-[1.375rem]" : "translate-x-[0.1875rem] rtl:-translate-x-[0.1875rem]"
                  }`}
                />
              </button>
            </label>

            {!nothing ? (
              <>
                {lines.length === 0 ? (
                  <p className="rounded-2xl border border-dashed border-[var(--border)] bg-white px-4 py-5 text-center text-sm text-stone-600">
                    {t("suEmptyLines")}
                  </p>
                ) : (
                  <ul ref={listRef} className="space-y-2">
                    {lines.map((l) => {
                      const inv = rowOf(l);
                      const n = wholeQty(l.qty);
                      const label = inv ? inventoryItemName(inv) : l.name;
                      return (
                        <li
                          key={l.key}
                          className={`flex flex-wrap items-center gap-x-3 gap-y-2 rounded-2xl border bg-white p-3 ${
                            inv ? "border-[var(--border)]" : "border-amber-200"
                          }`}
                        >
                          <div className="min-w-[9rem] flex-1">
                            <p className="flex flex-wrap items-center gap-x-2 gap-y-1">
                              <span className="text-[15px] font-bold text-[var(--ink)]">{inv?.productName ?? l.name}</span>
                              {inv?.variationLabel ? (
                                <span className="rounded-md bg-[#f6e6d4] px-1.5 py-0.5 text-[11px] font-bold text-[var(--gold-deep)]">
                                  {inv.variationLabel}
                                </span>
                              ) : null}
                            </p>
                            <p className="mt-0.5 text-xs text-stone-500">
                              {inv ? (
                                <>
                                  {t(unitLabelKey[inv.unit])} · {t("suPerSale")}
                                </>
                              ) : (
                                <span className="inline-flex items-center gap-1 font-semibold text-amber-700">
                                  <Icon d={ICONS.alert} size={12} />
                                  {t("suNotStockedHere")}
                                </span>
                              )}
                            </p>
                          </div>
                          <div className="flex items-center gap-1.5">
                            <div className="flex items-stretch overflow-hidden rounded-xl border border-[var(--border)] bg-white">
                              <button
                                type="button"
                                className="flex h-11 w-11 items-center justify-center text-[var(--ink)] transition hover:bg-stone-50 disabled:opacity-40"
                                onClick={() => setQty(l.key, String(Math.max(1, n - 1)))}
                                disabled={n <= 1}
                                aria-label={`−1 — ${label}`}
                              >
                                <Icon d={ICONS.minus} size={16} />
                              </button>
                              <input
                                data-key={l.key}
                                className={`h-11 w-16 border-x border-[var(--border)] bg-transparent text-center text-lg font-extrabold tabular-nums text-[var(--ink)] outline-none focus:bg-[#fffaf2] dark:focus:bg-[rgba(240,176,40,0.1)] ${
                                  n < 1 ? "text-red-700" : ""
                                }`}
                                style={NUM}
                                type="number"
                                inputMode="numeric"
                                min="1"
                                step="1"
                                dir="ltr"
                                value={l.qty}
                                onChange={(e) => setQty(l.key, e.target.value)}
                                aria-label={t("suQtyFor").replace("{name}", label)}
                                aria-invalid={n < 1}
                              />
                              <button
                                type="button"
                                className="flex h-11 w-11 items-center justify-center text-[var(--ink)] transition hover:bg-stone-50"
                                onClick={() => setQty(l.key, String(n + 1))}
                                aria-label={`+1 — ${label}`}
                              >
                                <Icon d={ICONS.plus} size={16} />
                              </button>
                            </div>
                            <button
                              type="button"
                              className="flex h-11 w-11 items-center justify-center rounded-xl text-stone-400 transition hover:bg-red-50 hover:text-red-700"
                              onClick={() => setLines((list) => list.filter((x) => x.key !== l.key))}
                              aria-label={`${t("remove")} — ${label}`}
                              title={t("remove")}
                            >
                              <Icon d={ICONS.trash} size={17} />
                            </button>
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                )}

                {tooMany ? (
                  <p className="text-sm font-semibold text-red-700">
                    {t("suMaxLines").replace("{n}", String(STOCK_RECIPE_MAX_LINES))}
                  </p>
                ) : null}

                {picking ? (
                  <div className="overflow-hidden rounded-2xl border border-[var(--gold)]/50 bg-white shadow-[0_0_0_3px_rgba(197,138,14,0.12)]">
                    <div className="flex items-center gap-2 border-b border-[var(--border)] p-2">
                      <label className="relative flex-1">
                        <span className="sr-only">{t("suPickSearch")}</span>
                        <span className="pointer-events-none absolute inset-y-0 start-3 flex items-center text-stone-400">
                          <Icon d={ICONS.search} size={16} />
                        </span>
                        <input
                          className="input input-with-icon min-h-11 text-[15px]"
                          value={pickQuery}
                          onChange={(e) => setPickQuery(e.target.value)}
                          placeholder={t("suPickSearch")}
                          autoComplete="off"
                          autoFocus
                        />
                      </label>
                      <button
                        type="button"
                        className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl text-stone-500 transition hover:bg-stone-100"
                        onClick={() => {
                          setPicking(false);
                          setPickQuery("");
                        }}
                        aria-label={t("close")}
                      >
                        <Icon d={ICONS.close} size={18} />
                      </button>
                    </div>
                    {pickable.length === 0 ? (
                      <p className="px-4 py-6 text-center text-sm text-stone-600">
                        {items.length === 0 ? t("suPickEmpty") : t("invNoMatch")}
                      </p>
                    ) : (
                      <ul className="max-h-72 divide-y divide-stone-100 overflow-y-auto overscroll-contain" aria-label={t("suPickSearch")}>
                        {pickable.map((inv) => {
                          const on = added.has(stockKey(inv.productId, inv.variationId));
                          return (
                            <li key={inv.id}>
                              <button
                                type="button"
                                disabled={on}
                                onClick={() => addRow(inv)}
                                className="flex min-h-12 w-full items-center gap-3 px-3.5 py-2 text-start transition hover:bg-stone-50 disabled:cursor-default disabled:opacity-60 disabled:hover:bg-transparent"
                              >
                                <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-[#f6e6d4] text-[var(--gold-deep)]">
                                  <Icon d={on ? ICONS.check : ICONS.box} size={15} />
                                </span>
                                <span className="min-w-0 flex-1">
                                  <span className="flex flex-wrap items-center gap-x-2">
                                    <span className="truncate text-sm font-bold text-[var(--ink)]">{inv.productName}</span>
                                    {inv.variationLabel ? (
                                      <span className="rounded-md bg-[#f6e6d4] px-1.5 py-0.5 text-[11px] font-bold text-[var(--gold-deep)]">
                                        {inv.variationLabel}
                                      </span>
                                    ) : null}
                                  </span>
                                  <span className="block text-xs text-stone-500">{t(unitLabelKey[inv.unit])}</span>
                                </span>
                                {on ? (
                                  <span className="shrink-0 text-[11px] font-bold text-emerald-700">{t("suAdded")}</span>
                                ) : (
                                  <span className="shrink-0 text-stone-400">
                                    <Icon d={ICONS.plus} size={16} />
                                  </span>
                                )}
                              </button>
                            </li>
                          );
                        })}
                      </ul>
                    )}
                  </div>
                ) : (
                  <button
                    type="button"
                    className="flex min-h-12 w-full items-center justify-center gap-2 rounded-2xl border-2 border-dashed border-[var(--border)] text-sm font-bold text-[var(--gold-deep)] transition hover:border-[var(--gold)]/60 hover:bg-white disabled:opacity-50"
                    onClick={() => setPicking(true)}
                    disabled={lines.length >= STOCK_RECIPE_MAX_LINES}
                  >
                    <Icon d={ICONS.plus} size={16} />
                    {t("suAddItem")}
                  </button>
                )}
              </>
            ) : null}

            {unit.picks.length > 0 ? (
              <p className="flex items-start gap-2 rounded-xl bg-sky-50 px-3 py-2.5 text-xs text-sky-700">
                <span className="mt-0.5 shrink-0">
                  <Icon d={ICONS.info} size={14} />
                </span>
                {t("suPicksNote").replace("{names}", unit.picks.join(", "))}
              </p>
            ) : null}
          </section>

          {removable ? (
            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border)] pt-4">
              <p className="text-xs text-stone-500">
                {t("suSetBy")
                  .replace("{name}", removable.updatedByName || "—")
                  .replace("{when}", removable.updatedAt ? formatOrderDateTime(removable.updatedAt) : "—")}
              </p>
              <button
                type="button"
                className="inline-flex min-h-11 items-center gap-2 rounded-xl px-3 text-sm font-bold text-red-700 transition hover:bg-red-50 disabled:opacity-50"
                onClick={() => setConfirmReset(true)}
                disabled={busy}
              >
                <Icon d={ICONS.recount} size={16} />
                {removesAllSizes ? t("suRemoveAllSizes") : t("suResetAuto")}
              </button>
            </div>
          ) : null}

          {error ? <div className="toast-error">{error}</div> : null}
        </div>
      </Sheet>

      <ConfirmDialog
        open={confirmReset}
        title={removesAllSizes ? t("suRemoveAllSizesTitle") : t("suResetTitle")}
        message={
          removesAllSizes
            ? t("suRemoveAllSizesBody").replace("{name}", unit.product.name)
            : t("suResetBody").replace("{name}", name)
        }
        confirmLabel={removesAllSizes ? t("suRemoveAllSizes") : t("suResetAuto")}
        cancelLabel={t("cancel")}
        busy={busy}
        danger
        onCancel={() => !busy && setConfirmReset(false)}
        onConfirm={() => void reset()}
      />
    </>
  );
}
