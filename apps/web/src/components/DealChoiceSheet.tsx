"use client";

/**
 * DealChoiceSheet — "which drink?" for a deal with choice parts ("Chilled
 * Drink": Cola Next / Fizzup / Water). Shared by the POS cart, the order
 * sheet and the web-order confirm dialog.
 *
 *   <DealChoiceSheet
 *     product={deal}                // the menu deal (type "bundle")
 *     menu={products}               // live menu: options whose item is gone /
 *                                   // hidden (or whose size is gone) are left out
 *     stock={lookup}                // optional (productId, variationId?) => count;
 *                                   // shows "12 left" / "Out of stock" — a warning
 *                                   // only, never blocks (the count may be off)
 *     imageOf={(id, name) => url}   // optional photo per option (same helper as
 *                                   // DealEditorSheet: resolveProductImage)
 *     initialPicks={picks}          // optional: change the picks of an existing
 *                                   // line (picksFromParts(product, line.parts))
 *     confirmLabel={t("dealChooseSave")} // default t("dealChooseAdd")
 *     onConfirm={(picks) => …}      // checked picks, ready for addToCart
 *     onClose={() => …}
 *   />
 *
 * One section per choice group. qty 1 → big buttons, one tap selects; qty N →
 * − / + per option, header says "Pick N". Confirm stays off until every group
 * with an option left is picked in full. A group with one option left is
 * picked for the cashier; a group with none stays unpicked (sold as its name,
 * no stock).
 *
 * Helpers:
 * - choiceAvailable(menu)(option): the option can still be sold.
 * - autoPicks(product, menu): the picks when nothing has to be asked (no
 *   groups, or every group has at most one option left), else null → open the
 *   sheet.
 * - missingChoices(product, parts, menu): groups a (not changed) deal line
 *   still has to pick that can be picked — block the sale while any.
 */

import { useEffect, useMemo, useState } from "react";
import type { DealChoiceGroup, DealChoiceOption, DealPick, OrderItemPart, Product } from "@bravobites/domain";
import { checkDealPicks, dealChoiceGroups, unpickedChoices } from "@bravobites/domain";
import { useLocale } from "@/i18n/locale-context";

type OptionRef = { productId: string; variationId?: string };

const optKey = (part: number, o: OptionRef) => `${part}|${o.productId}|${o.variationId ?? ""}`;

/**
 * The option can still be sold: its item is on the menu, active, and (if a
 * size) the size still exists — an option saved without a size is gone once
 * its item became sized. Same rule as the website and the server.
 */
export function choiceAvailable(menu: readonly Product[]): (o: DealChoiceOption) => boolean {
  const byId = new Map(menu.map((p) => [p.id, p]));
  return (o) => {
    const p = byId.get(o.productId);
    if (!p || p.isActive === false || p.type === "bundle") return false;
    return o.variationId ? p.variations.some((v) => v.id === o.variationId) : p.type !== "sized";
  };
}

/**
 * Picks when the deal needs no question: no choice groups, or every group has
 * at most one option still sold (that one is picked; an empty group stays
 * unpicked). null = open DealChoiceSheet.
 */
export function autoPicks(product: Product, menu: readonly Product[]): DealPick[] | null {
  const groups = dealChoiceGroups(product, choiceAvailable(menu));
  if (groups.some((g) => g.options.length > 1)) return null;
  const picks: DealPick[] = [];
  for (const g of groups) {
    const o = g.options[0];
    if (o) picks.push({ part: g.part, productId: o.productId, ...(o.variationId ? { variationId: o.variationId } : {}), qty: g.qty });
  }
  return picks;
}

/** Choice groups a deal line still has to pick and can (an option is still sold). */
export function missingChoices(
  product: Product,
  parts: readonly OrderItemPart[] | undefined,
  menu: readonly Product[],
): DealChoiceGroup[] {
  const ok = choiceAvailable(menu);
  return unpickedChoices(product, parts).filter((g) => g.options.some(ok));
}

export function DealChoiceSheet({
  product,
  menu,
  stock,
  imageOf,
  initialPicks,
  confirmLabel,
  onConfirm,
  onClose,
}: {
  product: Product;
  menu: readonly Product[];
  stock?: (productId: string, variationId?: string) => number | undefined;
  imageOf?: (productId: string, name: string) => string;
  initialPicks?: readonly DealPick[];
  confirmLabel?: string;
  onConfirm: (picks: DealPick[]) => void;
  onClose: () => void;
}) {
  const { t } = useLocale();

  // Options still sold — plus any option already picked on this line (so it
  // can be seen and taken off even if the item was hidden since).
  const groups = useMemo(() => {
    const ok = choiceAvailable(menu);
    const picked = new Set((initialPicks ?? []).map((p) => optKey(p.part, p)));
    return dealChoiceGroups(product).map((g) => ({
      ...g,
      options: g.options.filter((o) => ok(o) || picked.has(optKey(g.part, o))),
    }));
  }, [product, menu, initialPicks]);

  const [counts, setCounts] = useState<Map<string, number>>(() => {
    const m = new Map<string, number>();
    const checked = initialPicks?.length ? checkDealPicks(product, initialPicks, { allowMissing: true }) : null;
    if (checked?.ok) for (const p of checked.picks) m.set(optKey(p.part, p), p.qty);
    // A group with one option left: picked already.
    for (const g of groups) {
      const total = g.options.reduce((s, o) => s + (m.get(optKey(g.part, o)) ?? 0), 0);
      if (total === 0 && g.options.length === 1) m.set(optKey(g.part, g.options[0]!), g.qty);
    }
    return m;
  });

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const totalOf = (g: (typeof groups)[number]) =>
    g.options.reduce((s, o) => s + (counts.get(optKey(g.part, o)) ?? 0), 0);
  const complete = groups.every((g) => g.options.length === 0 || totalOf(g) === g.qty);

  function setCount(part: number, o: OptionRef, n: number) {
    setCounts((m) => {
      const next = new Map(m);
      if (n > 0) next.set(optKey(part, o), n);
      else next.delete(optKey(part, o));
      return next;
    });
  }

  /**
   * One more of this option. The group already full ("2 of 2"): one comes off
   * another option first (the one with the most), so a pick is changed with one
   * tap — never blocked. Stock is only shown, it never stops a pick.
   */
  function addOne(g: (typeof groups)[number], o: OptionRef) {
    setCounts((m) => {
      const next = new Map(m);
      const key = optKey(g.part, o);
      const total = g.options.reduce((s, x) => s + (next.get(optKey(g.part, x)) ?? 0), 0);
      if (total >= g.qty) {
        let from: string | null = null;
        let most = 0;
        for (const x of g.options) {
          const k = optKey(g.part, x);
          const n = next.get(k) ?? 0;
          if (k !== key && n >= most && n > 0) {
            from = k;
            most = n;
          }
        }
        if (!from) return m; // all of the group is this option already
        if (most > 1) next.set(from, most - 1);
        else next.delete(from);
      }
      next.set(key, (next.get(key) ?? 0) + 1);
      return next;
    });
  }

  /** qty 1: this option and none other. */
  function selectOnly(g: (typeof groups)[number], o: OptionRef) {
    setCounts((m) => {
      const next = new Map(m);
      for (const x of g.options) next.delete(optKey(g.part, x));
      next.set(optKey(g.part, o), g.qty);
      return next;
    });
  }

  function confirm() {
    if (!complete) return;
    const picks: DealPick[] = [];
    for (const g of groups) {
      for (const o of g.options) {
        const n = counts.get(optKey(g.part, o)) ?? 0;
        if (n > 0) picks.push({ part: g.part, productId: o.productId, ...(o.variationId ? { variationId: o.variationId } : {}), qty: n });
      }
    }
    const checked = checkDealPicks(product, picks, { allowMissing: true });
    if (checked.ok) onConfirm(checked.picks);
  }

  function badge(o: DealChoiceOption) {
    const n = stock?.(o.productId, o.variationId);
    if (n == null) return null;
    return n <= 0 ? (
      <span className="pos-choice-stock is-out">{t("dealChooseOut")}</span>
    ) : (
      <span className="pos-choice-stock" dir="auto">
        {t("dealChooseLeft").replace("{n}", String(n))}
      </span>
    );
  }

  return (
    <div
      className="fixed inset-0 z-[56] flex items-end justify-center sm:items-center sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="deal-choice-title"
    >
      <button type="button" className="pos-scrim absolute inset-0" aria-label={t("close")} onClick={onClose} />
      <div className="pos-size-sheet relative z-10 flex max-h-[94dvh] w-full max-w-[40rem] flex-col overflow-hidden rounded-t-2xl shadow-2xl sm:rounded-2xl">
        <div className="pos-size-head flex shrink-0 items-center gap-3 px-3.5 py-3 sm:px-4">
          {imageOf ? (
            <div className="pos-size-thumb shrink-0 overflow-hidden">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src={imageOf(product.id, product.name)} alt="" className="size-full object-cover" />
            </div>
          ) : null}
          <div className="min-w-0 flex-1">
            <p className="pos-size-eyebrow">{t("dealChooseTitle")}</p>
            <h3 id="deal-choice-title" className="truncate text-lg font-bold leading-snug text-[var(--ink)]">
              {product.name}
            </h3>
          </div>
          <button type="button" className="pos-deal-close" aria-label={t("close")} onClick={onClose}>
            <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" aria-hidden><path d="M18 6 6 18M6 6l12 12" /></svg>
          </button>
        </div>

        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-3.5 sm:p-4">
          {groups.map((g) => {
            const total = totalOf(g);
            const full = total >= g.qty;
            if (g.options.length === 0) return null;
            return (
              <section key={g.part} className="pos-choice-group" aria-label={g.label}>
                <div className="pos-choice-group-head">
                  <h4 className="pos-choice-group-title">{g.label}</h4>
                  <span className={`pos-choice-count ${full ? "is-done" : ""}`} dir="auto">
                    {g.qty > 1 ? (
                      <>
                        {t("dealChoosePickN").replace("{n}", String(g.qty))}
                        <span dir="ltr"> · {total}/{g.qty}</span>
                      </>
                    ) : full ? (
                      "✓"
                    ) : (
                      t("dealChoosePickN").replace("{n}", "1")
                    )}
                  </span>
                </div>
                {g.qty > 1 && total > 0 ? (
                  // "2 picks": say in words what is picked, so nobody has to read the steppers.
                  <p className="pos-choice-picked" data-testid="deal-choice-picked">
                    <span className="pos-choice-picked-label">{t("dealChooseSelected")}</span>{" "}
                    {g.options
                      .map((o) => ({ o, n: counts.get(optKey(g.part, o)) ?? 0 }))
                      .filter((x) => x.n > 0)
                      .map(({ o, n }, i) => (
                        <span key={optKey(g.part, o)}>
                          {i > 0 ? " · " : ""}
                          <bdi className="pos-choice-picked-item">
                            {n}× {o.label}
                          </bdi>
                        </span>
                      ))}
                  </p>
                ) : null}
                <div className={`pos-choice-grid${full ? " is-full" : ""}`}>
                  {g.options.map((o) => {
                    const n = counts.get(optKey(g.part, o)) ?? 0;
                    const media = imageOf ? (
                      <span className="pos-choice-media">
                        {/* eslint-disable-next-line @next/next/no-img-element */}
                        <img src={imageOf(o.productId, o.label)} alt="" loading="lazy" />
                      </span>
                    ) : null;
                    if (g.qty === 1) {
                      return (
                        <button
                          key={optKey(g.part, o)}
                          type="button"
                          className={`pos-choice-opt ${n > 0 ? "is-active" : ""}`}
                          aria-pressed={n > 0}
                          onClick={() => selectOnly(g, o)}
                        >
                          {media}
                          <span className="pos-choice-label">{o.label}</span>
                          {badge(o)}
                          {n > 0 ? (
                            <span className="pos-choice-check" aria-hidden>
                              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3.2" strokeLinecap="round" strokeLinejoin="round"><path d="m5 12 5 5 9-10" /></svg>
                            </span>
                          ) : null}
                        </button>
                      );
                    }
                    return (
                      <div key={optKey(g.part, o)} className={`pos-choice-opt is-multi ${n > 0 ? "is-active" : ""}`}>
                        <button
                          type="button"
                          className="pos-choice-opt-tap"
                          disabled={n >= g.qty}
                          onClick={() => addOne(g, o)}
                        >
                          {media}
                          <span className="pos-choice-label">{o.label}</span>
                          {badge(o)}
                        </button>
                        {n > 0 ? (
                          <span className="pos-choice-check is-count" dir="ltr" aria-hidden>
                            {n}×
                          </span>
                        ) : null}
                        <div className="pos-qty is-big" dir="ltr">
                          <button
                            type="button"
                            className="pos-qty-btn"
                            aria-label={`− ${o.label}`}
                            disabled={n <= 0}
                            onClick={() => setCount(g.part, o, n - 1)}
                          >
                            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" aria-hidden><path d="M5 12h14" /></svg>
                          </button>
                          <span className="pos-qty-value">{n}</span>
                          <button
                            type="button"
                            className="pos-qty-btn is-plus"
                            aria-label={`+ ${o.label}`}
                            disabled={n >= g.qty}
                            onClick={() => addOne(g, o)}
                          >
                            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" aria-hidden><path d="M12 5v14M5 12h14" /></svg>
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </section>
            );
          })}
        </div>

        <div className="pos-deal-foot shrink-0 px-3.5 pt-3 pb-[max(0.75rem,env(safe-area-inset-bottom,0px))] sm:px-4">
          <div className="grid grid-cols-[2fr_3fr] gap-2">
            <button type="button" className="btn btn-ghost min-h-14" onClick={onClose}>
              {t("cancel")}
            </button>
            <button type="button" className="btn pos-cta min-h-14 text-lg" disabled={!complete} onClick={confirm}>
              ✓ {confirmLabel ?? t("dealChooseAdd")}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
