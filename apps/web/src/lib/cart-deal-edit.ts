/**
 * Deal edits on cart lines, shared by the POS cart and a web order's "Edit
 * order" (WebOrderConfirmDialog) so a deal behaves the same at the counter and
 * on web orders. Pure: no React, no storage, no network.
 *
 * - withLinePicks: another drink (pick) on a deal line.
 * - applyDealEditToLines: what DealEditorSheet saved (a changed deal, a new
 *   custom deal, or the deal put back as it is on the menu).
 * - appendCustomDealItem: its OrderItem twin for a new custom deal on a saved
 *   sale (OrderDetailSheet; changing a sale's existing deal lines stays there).
 */
import {
  addToCart,
  lineTotal,
  picksFromParts,
  swapPicksInParts,
  type CartLine,
  type DealPick,
  type OrderItem,
  type OrderItemPart,
  type Product,
} from "@bravobites/domain";

/** What DealEditorSheet hands back (same shape as its DealEditResult). */
export type DealEditSave = {
  productId: string;
  productName: string;
  unitPrice: number;
  parts: OrderItemPart[];
  /** false = the deal as it is on the menu / its snapshot (only the picks may differ). */
  changed: boolean;
};

/** Which line the editor was opened for (none = a new custom deal). */
export type DealEditTarget = { mode: "deal" | "custom"; lineKey?: string };

export type DealEditOptions = {
  /** Highest qty a merged line may reach (web orders: WEB_ORDER_LIMITS.maxQty). Default: no cap. */
  maxQty?: number;
  /**
   * Keep a plain line's own unit price when only its picks change (a web order
   * keeps the price the customer was given). Default: today's menu price.
   */
  keepPrice?: boolean;
  /** Key for a new changed line (tests); default `${productId}__x<random>`. */
  newKey?: (productId: string) => string;
};

function randomKey(productId: string): string {
  return `${productId}__x${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

function joinNotes(a: string | undefined, b: string | undefined): string | undefined {
  return a && b && a !== b ? `${a}; ${b}` : a || b;
}

/**
 * A deal line with other picks (drink), keyed like addToCart (same deal + same
 * picks = one line): merged into an identical plain line if there is one, else
 * rebuilt in place — qty and line note kept. A changed line given picks goes
 * back to the plain menu deal with those picks (the editor's "as on the menu").
 */
export function withLinePicks(
  lines: CartLine[],
  lineKey: string,
  product: Product,
  picks: readonly DealPick[],
  opts: DealEditOptions = {},
): CartLine[] {
  const target = lines.find((l) => l.key === lineKey);
  if (!target) return lines;
  const fresh = addToCart([], product, target.qty, target.variationId, picks)[0];
  if (!fresh) return lines;
  // Only the picks change: the rest of a plain line stays as it was added / sold.
  const built: CartLine =
    !target.changed && target.parts?.length ? { ...fresh, parts: swapPicksInParts(product, target.parts, picks) } : fresh;
  if (built.key === target.key && !target.changed) return lines;
  const cap = opts.maxQty ?? Number.POSITIVE_INFINITY;
  const twin = lines.find((l) => l !== target && l.key === built.key && !l.changed);
  if (twin) {
    const note = joinNotes(twin.note, target.note);
    return lines
      .filter((l) => l !== target)
      .map((l) => (l === twin ? { ...l, qty: Math.min(cap, l.qty + target.qty), ...(note ? { note } : {}) } : l));
  }
  const price = opts.keepPrice && !target.changed ? { unitPrice: target.unitPrice } : {};
  return lines.map((l) => (l === target ? { ...built, ...price, ...(target.note ? { note: target.note } : {}) } : l));
}

/**
 * The lines after DealEditorSheet saved `result` for `edit`:
 * - a new custom deal (no line): appended as a changed line;
 * - the deal as on the menu (`changed: false`): a plain line with those picks
 *   (merged with an identical plain line, else in place); a plain ×3 line with
 *   another drink splits one unit off;
 * - a changed deal: a plain ×3 line splits one unit off as the changed line;
 *   else the line is replaced in place (an already changed line keeps its key),
 *   qty and note kept.
 * Returns the same array when nothing changes (or the target is gone).
 */
export function applyDealEditToLines(
  lines: CartLine[],
  edit: DealEditTarget,
  result: DealEditSave,
  products: readonly Product[],
  opts: DealEditOptions = {},
): CartLine[] {
  const newKey = opts.newKey ?? randomKey;
  const cap = opts.maxQty ?? Number.POSITIVE_INFINITY;
  const changedLine = (base: Partial<CartLine>): CartLine => ({
    key: base.key ?? newKey(result.productId),
    productId: result.productId,
    productName: result.productName,
    unitPrice: result.unitPrice,
    qty: base.qty ?? 1,
    ...(base.note ? { note: base.note } : {}),
    parts: result.parts,
    changed: true,
  });
  const target = edit.lineKey ? lines.find((l) => l.key === edit.lineKey) : undefined;
  if (!target) return edit.mode === "custom" ? [...lines, changedLine({})] : lines;

  // Back to exactly the menu deal (the drink may have been switched in the editor).
  if (!result.changed) {
    const product = products.find((p) => p.id === result.productId);
    if (!product) return lines;
    try {
      const picks = picksFromParts(product, result.parts ?? target.parts);
      // Plain deal ×3, drink switched: like any change in the editor, it is for one of them.
      if (!target.changed && target.qty > 1) {
        const one = addToCart([], product, 1, target.variationId, picks)[0];
        if (!one || one.key === target.key) return lines;
        const reduced = lines.map((l) => (l === target ? { ...l, qty: l.qty - 1 } : l));
        const twin = reduced.find((l) => l.key === one.key && !l.changed);
        if (twin) return reduced.map((l) => (l === twin ? { ...l, qty: Math.min(cap, l.qty + 1) } : l));
        const split: CartLine = {
          ...one,
          ...(target.parts?.length ? { parts: swapPicksInParts(product, target.parts, picks) } : {}),
          ...(opts.keepPrice ? { unitPrice: target.unitPrice } : {}),
          ...(target.note ? { note: target.note } : {}),
        };
        reduced.splice(lines.indexOf(target) + 1, 0, split);
        return reduced;
      }
      return withLinePicks(lines, target.key, product, picks, opts);
    } catch {
      return lines;
    }
  }

  // Plain deal ×3 → the change is for one of them: split it off (with the line's note).
  if (!target.changed && target.qty > 1) {
    const idx = lines.indexOf(target);
    const next = lines.map((l) => (l === target ? { ...l, qty: l.qty - 1 } : l));
    next.splice(idx + 1, 0, changedLine({ note: target.note }));
    return next;
  }
  return lines.map((l) =>
    l === target ? changedLine({ key: target.changed ? target.key : undefined, qty: target.qty, note: target.note }) : l,
  );
}

/**
 * A new custom deal added to a saved sale's items (OrderDetailSheet "Custom
 * deal"): appended as one changed line, like applyDealEditToLines does for a
 * cart. A save with nothing in it, or a price that is not a number >= 0, is
 * ignored (same array back).
 */
export function appendCustomDealItem(items: OrderItem[], result: DealEditSave): OrderItem[] {
  const unitPrice = Number(result.unitPrice);
  if (!result.parts?.length || !Number.isFinite(unitPrice) || unitPrice < 0) return items;
  return [
    ...items,
    {
      productId: result.productId,
      productName: result.productName,
      unitPrice,
      qty: 1,
      lineTotal: lineTotal(unitPrice, 1),
      parts: result.parts,
      changed: true,
    },
  ];
}
