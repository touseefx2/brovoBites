/**
 * Deal choices on the customer website ("Chilled Drink": Cola / Fizzup /
 * Water): which options the site can sell now, which groups still need the
 * customer, and the short text the menu shows for a choice part. Pure (no
 * React, no storage) so it is unit-tested (deal-choices.test.ts).
 */
import {
  dealChoiceGroups,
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

/* ── One pick per piece ("2× Chilled Drinks" asks twice) ─────────────── */

/** A choice with more pieces than this keeps − n + per option (12 separate questions help nobody). */
export const MAX_SLOTS = 4;

export const isSlotGroup = (g: Pick<DealChoiceGroup, "qty">): boolean => g.qty <= MAX_SLOTS;

export type PickSlots = (DealChoiceOption | null)[];

/** The group's picks laid out one per piece, in option order; the rest still to pick. */
export function slotsOf(picks: readonly DealPick[], g: DealChoiceGroup): PickSlots {
  const out: PickSlots = [];
  for (const o of g.options) for (let n = pickedQty(picks, g.part, o); n > 0 && out.length < g.qty; n--) out.push(o);
  while (out.length < g.qty) out.push(null);
  return out;
}

/** Back to picks: the same option twice = one pick of 2. */
export function withSlots(picks: readonly DealPick[], g: DealChoiceGroup, slots: PickSlots): DealPick[] {
  let out = picks.filter((p) => p.part !== g.part);
  for (const o of g.options) {
    const n = slots.filter((s) => s && sameOption(s, o)).length;
    if (n > 0) out = setPickQty(out, g.part, o, n);
  }
  return out;
}

export const isSlotOption = (s: DealChoiceOption | null, o: DealChoiceOption): boolean => s !== null && sameOption(s, o);

/** The first asked group not yet picked in full (null: ready to add). */
export function firstMissing(plan: DealChoicePlan, picks: readonly DealPick[]): DealChoiceGroup | null {
  return plan.ask.find((g) => groupPicked(picks, g.part) !== g.qty) ?? null;
}

/** Asked groups a basket line still has to pick (its picks short of the count). */
export function lineMissing(plan: DealChoicePlan, picks: readonly DealPick[] | undefined): DealChoiceGroup[] {
  return plan.ask.filter((g) => groupPicked(picks ?? [], g.part) < g.qty);
}

/* ── Menu text ───────────────────────────────────────────────────────── */

/**
 * "2× Fries" / "Chilled Drink" — one deal part on the menu. A choice part says
 * only its own name, never the options in brackets (owner, 5 Dec 2026): the
 * customer sees the options when they pick.
 */
export function dealItemText(d: DealLineItem): string {
  // A line in pieces ("4 Crispy Wings") says its count in its name.
  const qty = d.qty > 1 && !d.pieces ? `${d.qty}× ` : "";
  return `${qty}${d.label}`;
}
