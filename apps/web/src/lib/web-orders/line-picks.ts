/**
 * A plain menu-deal line in the POS web order dialog ("Beef Smash Combo" with
 * a "Chilled Drink" choice): its choice groups with what is picked, how the
 * dialog shows each one, and the deal's other parts as a short muted line.
 * Pure (no React) so it is unit-tested (line-picks.test.ts).
 *
 * How a group shows (Edit order):
 * - "chips": one to pick from 2–4 options, none of them out of stock →
 *   one-tap chips on the line;
 * - "button": a "2x Chilled Drink" part, more than 4 options, an option out
 *   of stock (the sheet shows "Out of stock" / "N left"), or a single option
 *   still to pick → a small button that opens DealChoiceSheet;
 * - "value": nothing to choose (one option, already picked) → just the value.
 * Read-only shows every group as its value ("Chilled Drink: Fizzup 350ml").
 */
import {
  dealChoiceGroups,
  picksFromParts,
  type DealChoiceOption,
  type DealPick,
  type OrderItemPart,
  type Product,
} from "@bravobites/domain";

/** More options than this → a button to the full choice sheet instead of chips on the line. */
export const LINE_PICK_MAX_CHIPS = 4;

export type LinePickMode = "chips" | "button" | "value";

export interface LinePickGroup {
  /** Index in the deal's dealItems. */
  part: number;
  /** The choice's name ("Chilled Drink"). */
  label: string;
  /** How many to pick. */
  qty: number;
  /** Options that can be sold now, plus what is already picked (never hidden from the counter). */
  options: DealChoiceOption[];
  picks: DealPick[];
  /** Picked in full. */
  picked: boolean;
  /** "Fizzup 350ml" / "1× Cola Next 350ml · 1× Fizzup 350ml" ("" = nothing picked). */
  value: string;
  mode: LinePickMode;
}

type OptionRef = { productId: string; variationId?: string };
const sameOption = (a: OptionRef, b: OptionRef) =>
  a.productId === b.productId && (a.variationId ?? "") === (b.variationId ?? "");
const sameName = (s: string) => s.trim().toLowerCase().replace(/\s+/g, " ");

/**
 * The choice groups of a deal line (`parts` = the line's parts). A group with
 * no option left and nothing picked is left out: it sells as its name, and
 * stays in the parts line. `stock` = the branch's counts (undefined = not
 * known / not tracked): chips only show when no option is at 0 or less, so
 * the counter never loses the sheet's stock warning.
 */
export function linePickGroups(
  product: Pick<Product, "type" | "dealItems">,
  parts: readonly OrderItemPart[] | undefined,
  isAvailable: (o: DealChoiceOption) => boolean,
  stock?: (productId: string, variationId?: string) => number | undefined,
): LinePickGroup[] {
  const picks = picksFromParts(product, parts);
  const out: LinePickGroup[] = [];
  for (const g of dealChoiceGroups(product)) {
    const mine = picks.filter((k) => k.part === g.part);
    const options = g.options.filter((o) => isAvailable(o) || mine.some((k) => sameOption(k, o)));
    if (options.length === 0 && mine.length === 0) continue;
    const picked = mine.reduce((s, k) => s + k.qty, 0) >= g.qty;
    const value = mine
      .map((k) => {
        const name = g.options.find((o) => sameOption(o, k))?.label ?? "";
        return g.qty > 1 ? `${k.qty}× ${name}` : name;
      })
      .filter((s) => s.trim())
      .join(" · ");
    const anyOut = options.some((o) => {
      const n = stock?.(o.productId, o.variationId);
      return n != null && n <= 0;
    });
    const mode: LinePickMode =
      g.qty === 1 && options.length >= 2 && options.length <= LINE_PICK_MAX_CHIPS && !anyOut
        ? "chips"
        : options.length >= 2 || (!picked && options.length >= 1)
          ? "button"
          : "value";
    out.push({ part: g.part, label: g.label, qty: g.qty, options, picks: mine, picked, value, mode });
  }
  return out;
}

/** The line's picks with `group` set to `option` (the other groups' picks kept). */
export function withGroupPick(
  product: Pick<Product, "type" | "dealItems">,
  parts: readonly OrderItemPart[] | undefined,
  group: Pick<LinePickGroup, "part" | "qty">,
  option: OptionRef,
): DealPick[] {
  const rest = picksFromParts(product, parts).filter((k) => k.part !== group.part);
  return [
    ...rest,
    { part: group.part, productId: option.productId, ...(option.variationId ? { variationId: option.variationId } : {}), qty: group.qty },
  ];
}

/** Is this option the group's pick (qty 1 groups)? */
export function isGroupPick(group: Pick<LinePickGroup, "picks">, option: OptionRef): boolean {
  return group.picks.some((k) => sameOption(k, option));
}

/**
 * The parts that are not shown as a pick row: the picks of `groups` (and their
 * unpicked "Chilled Drink" placeholder) are left out. A chosen part that is
 * not one of its group's picks (its option left the deal since, or a 2x part
 * only half picked) stays, so the counter still sees what the customer sent.
 */
export function partsBesidePicks(
  parts: readonly OrderItemPart[] | undefined,
  groups: readonly Pick<LinePickGroup, "label" | "picks">[],
): OrderItemPart[] {
  const names = new Set(groups.map((g) => sameName(g.label)));
  return (parts ?? []).filter((p) => {
    if (p.choiceOf) {
      const name = sameName(p.choiceOf);
      const shown =
        Boolean(p.productId) &&
        groups.some(
          (g) =>
            sameName(g.label) === name &&
            g.picks.some((k) => sameOption(k, { productId: p.productId!, variationId: p.variationId })),
        );
      return !shown;
    }
    return Boolean(p.productId) || !names.has(sameName(p.label));
  });
}

/** One part, short: "Regular Fries" / "2× Fries" / "Nuggets (3 pcs)" / `none` ("No {name}") for a part taken out. */
export function partShort(p: OrderItemPart, none = "No {name}"): string {
  if (p.qty <= 0) return none.replace("{name}", p.label);
  if (p.pieces) return p.label;
  return p.qty > 1 ? `${p.qty}× ${p.label}` : p.label;
}
