/**
 * Deal choices on the customer website ("Chilled Drink": Cola / Fizzup /
 * Water): which options the site can sell now, which groups still need the
 * customer, and the short text the menu shows for a choice part. Pure (no
 * React, no storage) so it is unit-tested (deal-choices.test.ts).
 */
import {
  dealChoiceGroups,
  isChoicePart,
  type DealChoiceGroup,
  type DealChoiceOption,
  type DealLineItem,
  type DealPick,
  type Product,
} from "@bravobites/domain";

export type MenuById = ReadonlyMap<string, Product>;

/** The site's loaded (active) menu by id. */
export function menuById(products: readonly Product[]): Map<string, Product> {
  return new Map(products.filter((p) => p.isActive).map((p) => [p.id, p]));
}

/**
 * An option the site can sell now: its item is on the loaded menu (the public
 * menu holds active items only) and a sized item's size still exists.
 */
export function choiceOptionAvailable(byId: MenuById) {
  return (o: Pick<DealChoiceOption, "productId" | "variationId">): boolean => {
    const p = byId.get(o.productId);
    if (!p || !p.isActive) return false;
    if (o.variationId) return p.variations.some((v) => v.id === o.variationId);
    return p.type !== "sized";
  };
}

export interface DealChoicePlan {
  /** Every choice part, its options filtered to what is on the menu now. */
  groups: DealChoiceGroup[];
  /** Groups the customer picks in (two or more options). */
  ask: DealChoiceGroup[];
  /** Picks made without asking: a group left with exactly one option. */
  auto: DealPick[];
}

/**
 * What adding this deal needs: groups with one option left are picked for the
 * customer; groups with none stay unpicked (sold as their name, the counter
 * sorts it out); the rest are asked. `ask` empty → add without the sheet.
 */
export function dealChoicePlan(product: Product, byId: MenuById): DealChoicePlan {
  const groups = dealChoiceGroups(product, choiceOptionAvailable(byId));
  const auto: DealPick[] = [];
  for (const g of groups) {
    if (g.options.length !== 1) continue;
    const o = g.options[0];
    auto.push({ part: g.part, productId: o.productId, ...(o.variationId ? { variationId: o.variationId } : {}), qty: g.qty });
  }
  return { groups, ask: groups.filter((g) => g.options.length >= 2), auto };
}

const sameOption = (a: { productId: string; variationId?: string }, b: { productId: string; variationId?: string }) =>
  a.productId === b.productId && (a.variationId ?? "") === (b.variationId ?? "");

/** How many of this option the picks hold for the group. */
export function pickedQty(picks: readonly DealPick[], part: number, o: DealChoiceOption): number {
  return picks.reduce((n, p) => (p.part === part && sameOption(p, o) ? n + p.qty : n), 0);
}

/** How many the picks hold for the group, all options together. */
export function groupPicked(picks: readonly DealPick[], part: number): number {
  return picks.reduce((n, p) => (p.part === part ? n + p.qty : n), 0);
}

/** Set one option's count in a group (0 removes it). */
export function setPickQty(picks: readonly DealPick[], part: number, o: DealChoiceOption, qty: number): DealPick[] {
  const rest = picks.filter((p) => !(p.part === part && sameOption(p, o)));
  if (qty <= 0) return rest;
  return [...rest, { part, productId: o.productId, ...(o.variationId ? { variationId: o.variationId } : {}), qty }];
}

/** A one-item group: this option replaces whatever was picked. */
export function selectOnly(picks: readonly DealPick[], g: DealChoiceGroup, o: DealChoiceOption): DealPick[] {
  return [...picks.filter((p) => p.part !== g.part), { part: g.part, productId: o.productId, ...(o.variationId ? { variationId: o.variationId } : {}), qty: g.qty }];
}

/**
 * The starting picks for the sheet: the line's own picks that still fit (an
 * option gone from the menu is dropped, a group over its count is reset),
 * then the automatic ones for groups still empty.
 */
export function startPicks(plan: DealChoicePlan, current: readonly DealPick[] | undefined): DealPick[] {
  const out: DealPick[] = [];
  for (const g of plan.groups) {
    const mine = (current ?? []).filter(
      (p) => p.part === g.part && Number.isInteger(p.qty) && p.qty > 0 && g.options.some((o) => sameOption(o, p)),
    );
    const total = mine.reduce((n, p) => n + p.qty, 0);
    if (total > 0 && total <= g.qty) {
      for (const p of mine) {
        const prev = out.find((x) => x.part === p.part && sameOption(x, p));
        if (prev) prev.qty += p.qty;
        else out.push({ ...p });
      }
      continue;
    }
    const auto = plan.auto.find((a) => a.part === g.part);
    if (auto) out.push({ ...auto });
  }
  return out;
}

/** The first asked group not yet picked in full (null: ready to add). */
export function firstMissing(plan: DealChoicePlan, picks: readonly DealPick[]): DealChoiceGroup | null {
  return plan.ask.find((g) => groupPicked(picks, g.part) !== g.qty) ?? null;
}

/** Asked groups a basket line still has to pick (its picks short of the count). */
export function lineMissing(plan: DealChoicePlan, picks: readonly DealPick[] | undefined): DealChoiceGroup[] {
  return plan.ask.filter((g) => groupPicked(picks ?? [], g.part) < g.qty);
}

/* ── Menu text ───────────────────────────────────────────────────────── */

const SIZE_SUFFIX = /\s*\(?\s*\d+(?:\.\d+)?\s*(?:ml|l|ltr|litres?|liters?)\.?\s*\)?\s*$/i;

/**
 * Option names for the menu, short: "Cola Next 350ml" → "Cola Next" when that
 * still tells them apart (else the full names).
 */
export function shortOptionLabels(options: readonly { label: string }[]): string[] {
  const full = options.map((o) => o.label.trim()).filter(Boolean);
  const short = full.map((l) => l.replace(SIZE_SUFFIX, "").trim() || l);
  const unique = new Set(short.map((s) => s.toLowerCase())).size === short.length;
  return unique ? short : full;
}

/** "2× Fries" / "Chilled Drink (Cola Next / Fizzup / Water Bottle)" — one deal part on the menu. */
export function dealItemText(d: DealLineItem): string {
  // A line in pieces ("4 Crispy Wings") says its count in its name.
  const qty = d.qty > 1 && !d.pieces ? `${d.qty}× ` : "";
  if (!isChoicePart(d)) return `${qty}${d.label}`;
  const opts = shortOptionLabels(d.choices ?? []);
  return opts.length ? `${qty}${d.label} (${opts.join(" / ")})` : `${qty}${d.label}`;
}

/** The choice options of a part, as the short " / " list (empty for a plain part). */
export function dealItemOptionsText(d: DealLineItem): string {
  return isChoicePart(d) ? shortOptionLabels(d.choices ?? []).join(" / ") : "";
}
