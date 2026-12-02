import { orderItemKey, splitPack } from "./cart";
import { labelNamesSize, stockKey, stockUnitsOfPart, stockUnitsPerSale } from "./inventory";
import {
  CUSTOM_DEAL_ID,
  type InventoryItem,
  type OrderItem,
  type OrderItemPart,
  type PartStockUse,
  type Product,
  type StockRecipe,
  type StockUseLine,
} from "./types";

/**
 * What a sale takes from stock — pure, so the cloud stock step and this PC's
 * not-yet-synced display (firestore.ts stockLinesForOrder / stockLinesForLocal)
 * always give the same numbers for the same order.
 */

/** Stock recipes by stockKey of the SOLD item (productId, or productId::variationId). */
export type StockRecipeMap = Map<string, StockRecipe>;

/** Most lines one recipe / one order line's stockUse may hold (rules check the same). */
export const STOCK_RECIPE_MAX_LINES = 50;

/**
 * Fixed doc id of a sold item's recipe: one per item (or per size), shared by
 * every branch like the menu. Sanitized the way inventoryDocId is.
 */
export function stockRecipeId(productId: string, variationId?: string): string {
  const raw = [productId, variationId].filter(Boolean).join("__");
  return raw.replace(/[/\s]+/g, "_");
}

export function stockRecipeMap(recipes: Iterable<StockRecipe>): StockRecipeMap {
  const map: StockRecipeMap = new Map();
  for (const r of recipes) map.set(stockKey(r.productId, r.variationId), r);
  return map;
}

/**
 * The recipes a line sold at `saleAt` could have used: a recipe saved after
 * the sale is left out (like a stock row added after it). For lines without a
 * sale-time copy (old orders, a sale made before this PC had the recipes): the
 * sync, a cancel / refund / edit and this PC's pending display then all agree
 * on what the sale took. No date → every recipe.
 */
export function recipesAsOf(recipes: StockRecipeMap | undefined, saleAt: string | undefined): StockRecipeMap | undefined {
  if (!recipes || recipes.size === 0 || !saleAt) return recipes;
  const sold = Date.parse(saleAt);
  if (!Number.isFinite(sold)) return recipes;
  let dropped = false;
  const out: StockRecipeMap = new Map();
  for (const [key, r] of recipes) {
    const at = Date.parse(r.updatedAt);
    if (Number.isFinite(at) && at > sold) dropped = true;
    else out.set(key, r);
  }
  return dropped ? out : recipes;
}

/** A size's own recipe, else the item's all-sizes one. */
export function recipeFor(
  recipes: StockRecipeMap | undefined,
  productId: string,
  variationId?: string,
): StockRecipe | undefined {
  if (!recipes || recipes.size === 0) return undefined;
  return (variationId ? recipes.get(stockKey(productId, variationId)) : undefined) ?? recipes.get(stockKey(productId));
}

/**
 * A line the sold item's recipe may decide. Not a deal the counter changed
 * (its parts say what was really in it) and not a custom deal (no menu item).
 */
export function recipeAppliesTo(item: Pick<OrderItem, "productId" | "changed">): boolean {
  return item.changed !== true && item.productId !== CUSTOM_DEAL_ID;
}

function useLinesOf(recipe: StockRecipe): StockUseLine[] {
  return recipe.lines.map((l) => ({
    productId: l.productId,
    ...(l.variationId ? { variationId: l.variationId } : {}),
    qty: l.qty,
  }));
}

/**
 * Per-unit stock lines a recipe decides for this order line: its sale-time
 * snapshot (stockUse) first, else the sold item's recipe when one applies.
 * undefined = no recipe — Auto (parts, pieces, names, own row).
 */
export function stockUseOf(
  item: Pick<OrderItem, "productId" | "variationId" | "changed" | "stockUse">,
  recipes?: StockRecipeMap,
): StockUseLine[] | undefined {
  if (item.stockUse) return item.stockUse;
  if (!recipeAppliesTo(item)) return undefined;
  const recipe = recipeFor(recipes, item.productId, item.variationId);
  return recipe ? useLinesOf(recipe) : undefined;
}

/**
 * Order lines with their recipes copied on — the sold item's (stockUse) and
 * its deal's whole linked parts' (partStockUse) — so what a sale takes never
 * drifts when a recipe is edited before it syncs, or before a cancel / refund
 * gives it back. A line already copied (either field set) is never changed; a
 * line without a recipe stays as it is (Auto). No recipes known → no-op (the
 * sync step then uses the recipes as of the sale, see recipesAsOf).
 */
export function withStockUse(items: OrderItem[], recipes: StockRecipeMap | undefined): OrderItem[] {
  if (!recipes || recipes.size === 0) return items;
  return items.map((item) => {
    if (item.stockUse || item.partStockUse) return item;
    let next = item;
    if (recipeAppliesTo(item)) {
      const recipe = recipeFor(recipes, item.productId, item.variationId);
      if (recipe) next = { ...next, stockUse: useLinesOf(recipe) };
    }
    // Parts the line still takes through: all of them under Auto, else only the picks.
    const snaps = new Map<string, PartStockUse>();
    for (const d of item.parts ?? []) {
      if (next.stockUse && !isPickPart(d)) continue;
      const own = partRecipe(d, recipes);
      if (!own || snaps.has(own.id)) continue;
      snaps.set(own.id, {
        productId: own.productId,
        ...(own.variationId ? { variationId: own.variationId } : {}),
        lines: useLinesOf(own),
      });
    }
    return snaps.size > 0 ? { ...next, partStockUse: [...snaps.values()] } : next;
  });
}

/**
 * An order edit's lines with what each takes from stock: a line the order
 * already had (same item, size and parts) keeps what it was sold with — its
 * copies, or none (it then goes by the recipes as of the sale), whatever the
 * draft carries — so an edit never re-decides what earlier units took. Only
 * lines the edit added get today's recipes (withStockUse).
 */
export function withEditStockUse(
  previousItems: OrderItem[],
  nextItems: OrderItem[],
  recipes: StockRecipeMap | undefined,
): OrderItem[] {
  const sold = new Map<string, OrderItem>();
  for (const it of previousItems) {
    const key = orderItemKey(it);
    if (!sold.has(key)) sold.set(key, it);
  }
  return nextItems.map((item) => {
    const prev = sold.get(orderItemKey(item));
    if (!prev) return withStockUse([item], recipes)[0]!;
    const { stockUse: _use, partStockUse: _parts, ...rest } = item;
    return {
      ...rest,
      ...(prev.stockUse ? { stockUse: prev.stockUse } : {}),
      ...(prev.partStockUse ? { partStockUse: prev.partStockUse } : {}),
    };
  });
}

/**
 * Per-part stock lines a recipe decides for this whole linked deal part: the
 * line's sale-time copy (partStockUse — the size's, else the all-sizes one)
 * first, else the part product's recipe. undefined = Auto (the part's row).
 */
export function partUseOf(
  item: Pick<OrderItem, "partStockUse">,
  d: OrderItemPart,
  recipes: StockRecipeMap | undefined,
): StockUseLine[] | undefined {
  if (!d.productId || d.pieces || d.noStock || d.qty <= 0) return undefined;
  const snaps = item.partStockUse;
  if (snaps?.length) {
    const snap =
      (d.variationId ? snaps.find((s) => s.productId === d.productId && s.variationId === d.variationId) : undefined) ??
      snaps.find((s) => s.productId === d.productId && !s.variationId);
    if (snap) return snap.lines;
  }
  const own = partRecipe(d, recipes);
  return own ? useLinesOf(own) : undefined;
}

/**
 * stockUse read back from an order (clients write orders, the rules can't
 * check list entries): string ids, whole qty ≥ 1, at most 50 lines. Not a
 * list → undefined (no snapshot); [] stays [] (takes nothing).
 */
export function cleanStockUse(raw: unknown): StockUseLine[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: StockUseLine[] = [];
  for (const x of raw) {
    if (out.length >= STOCK_RECIPE_MAX_LINES) break;
    const l = (x && typeof x === "object" ? x : {}) as Record<string, unknown>;
    const productId = typeof l.productId === "string" ? l.productId.trim() : "";
    const qty = Number(l.qty);
    if (!productId || !Number.isInteger(qty) || qty < 1) continue;
    const line: StockUseLine = { productId, qty };
    if (typeof l.variationId === "string" && l.variationId.trim()) line.variationId = l.variationId.trim();
    out.push(line);
  }
  return out;
}

/** partStockUse read back from an order (see cleanStockUse), at most 50 parts. */
export function cleanPartStockUse(raw: unknown): PartStockUse[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: PartStockUse[] = [];
  for (const x of raw) {
    if (out.length >= STOCK_RECIPE_MAX_LINES) break;
    const p = (x && typeof x === "object" ? x : {}) as Record<string, unknown>;
    const productId = typeof p.productId === "string" ? p.productId.trim() : "";
    const lines = cleanStockUse(p.lines);
    if (!productId || !lines) continue;
    const snap: PartStockUse = { productId, lines };
    if (typeof p.variationId === "string" && p.variationId.trim()) snap.variationId = p.variationId.trim();
    out.push(snap);
  }
  return out.length > 0 ? out : undefined;
}

export function normStockName(s: string): string {
  return s.trim().toLowerCase().replace(/\s+/g, " ");
}

/**
 * Names a deal part can be stocked under. Loose pieces print "Nuggets (3 pcs)":
 * also try the full pack's name ("Nuggets (6 pcs)") and the bare name.
 */
export function stockNameKeys(d: { label: string; pieces?: number; pack?: number }): string[] {
  const keys = [normStockName(d.label)];
  if ("pieces" in d && d.pieces) {
    const { base } = splitPack(d.label);
    if (d.pack) keys.push(normStockName(`${base} (${d.pack} pcs)`));
    keys.push(normStockName(base));
  }
  return [...new Set(keys)];
}

/**
 * A deal line's contents for stock: what was sold (parts), else — an old
 * order saved without parts — the menu deal's items.
 */
export function stockDealParts(
  item: Pick<OrderItem, "parts">,
  product: Pick<Product, "type" | "dealItems"> | undefined,
): OrderItemPart[] | undefined {
  if (item.parts?.length) return item.parts;
  return product?.type === "bundle" && product.dealItems.length > 0 ? product.dealItems : undefined;
}

/** A deal part the customer / cashier picked ("Fizzup" for "Chilled Drink"): never in a recipe. */
export function isPickPart(d: OrderItemPart): boolean {
  return Boolean(d.choiceOf);
}

/**
 * A whole linked deal part with a recipe of its own ("Wings (6 pcs)" in a
 * deal, Wings has a rule): that recipe × part qty instead of the part's row.
 * Loose pieces keep the pieces logic.
 */
export function partRecipe(
  d: OrderItemPart,
  recipes: StockRecipeMap | undefined,
): StockRecipe | undefined {
  if (!d.productId || d.pieces || d.noStock || d.qty <= 0) return undefined;
  return recipeFor(recipes, d.productId, d.variationId);
}

/**
 * Expand order lines for inventory. Per line, in this order:
 * 1. its stockUse snapshot, or 2. the sold item's recipe (not for a changed or
 *    custom deal): those lines × qty, plus the deal's picks through the parts;
 * 3. else the automatic matching — deal parts (productId first, then label →
 *    product name, then a size named in the text; a part with its own recipe
 *    uses it — the line's partStockUse copy first), falling back to the deal's own row when no part matched; a plain
 *    or sized line takes its size's row, else the item's all-sizes row.
 * Returns only lines that hit a row, one per row (qtys summed), carrying that
 * row's productId / variationId — movement ids are per row.
 */
export function expandItemsForStock(
  items: OrderItem[],
  products: Product[],
  invByKey: Map<string, InventoryItem>,
  recipes?: StockRecipeMap,
): OrderItem[] {
  const byId = new Map(products.map((p) => [p.id, p]));
  const byName = new Map(products.map((p) => [normStockName(p.name), p]));
  const invByName = new Map<string, InventoryItem>();
  for (const inv of invByKey.values()) {
    if (!inv.variationId) invByName.set(normStockName(inv.productName), inv);
  }
  const invFor = (productId: string, variationId?: string) =>
    (variationId ? invByKey.get(stockKey(productId, variationId)) : undefined) ?? invByKey.get(productId);
  // Deal text often names only a size ("1.5 Litre Bottle"): the stocked size
  // whose label it contains — the longest such label, and only if just one.
  const sizeRows = [...invByKey.values()].filter((i) => i.variationId && i.variationLabel);
  const invBySizeText = (label: string) => {
    const hits = sizeRows.filter((i) => labelNamesSize(label, i.variationLabel!));
    const longest = Math.max(0, ...hits.map((i) => i.variationLabel!.length));
    const top = hits.filter((i) => i.variationLabel!.length === longest);
    return top.length === 1 ? top[0] : undefined;
  };

  const out: { inv: InventoryItem; name: string; qty: number }[] = [];

  /** Recipe / snapshot lines: whole units of each row, × times (rows not stocked here are skipped). */
  const takeUse = (lines: StockUseLine[], times: number) => {
    for (const l of lines) {
      const inv = invFor(l.productId, l.variationId);
      const qty = l.qty * times;
      if (inv && qty > 0) out.push({ inv, name: inv.productName, qty });
    }
  };

  /** One deal part of `item` × `times` deals. True when it was matched (a recipe counts). */
  const takePart = (item: OrderItem, d: OrderItemPart, times: number): boolean => {
    if (d.noStock || d.qty <= 0) return false;
    const own = partUseOf(item, d, recipes);
    if (own) {
      takeUse(own, d.qty * times);
      return true;
    }
    let invHit: InventoryItem | undefined;
    if (d.productId) {
      invHit = invFor(d.productId, d.variationId);
    }
    if (!invHit) {
      for (const key of stockNameKeys(d)) {
        const named = byName.get(key);
        invHit = named ? invFor(named.id) : invByName.get(key);
        if (invHit) break;
      }
    }
    if (!invHit) invHit = invBySizeText(d.label);
    if (!invHit) return false;
    const linked = d.productId ? byId.get(d.productId) : undefined;
    // A row counted in pieces ("Nuggets" in pcs) takes the pieces: loose ones exactly.
    const stocked = linked ?? byId.get(invHit.productId);
    const sizeLabel = d.variationId
      ? stocked?.variations.find((v) => v.id === d.variationId)?.label
      : invHit.variationLabel;
    const units = stockUnitsOfPart(invHit, d, { name: stocked?.name ?? invHit.productName, sizeLabel });
    out.push({ inv: invHit, name: linked?.name || invHit.productName, qty: units * times });
    return true;
  };

  for (const item of items) {
    const product = byId.get(item.productId);
    // A deal changed at the counter (or a custom deal) moves what was sold, not the menu's list.
    const dealParts = stockDealParts(item, product);
    const use = stockUseOf(item, recipes);
    if (use) {
      // The recipe replaces the deal's own parts and row; the picks still count.
      takeUse(use, item.qty);
      for (const d of dealParts ?? []) if (isPickPart(d)) takePart(item, d, item.qty);
      continue;
    }
    if (dealParts) {
      let matched = 0;
      for (const d of dealParts) if (takePart(item, d, item.qty)) matched++;
      const own = matched === 0 ? invFor(item.productId, item.variationId) : undefined;
      if (own) {
        const per = stockUnitsPerSale(own, { name: product?.name ?? item.productName, sizeLabel: item.variationLabel });
        out.push({ inv: own, name: item.productName, qty: item.qty * per });
      }
    } else {
      const inv = invFor(item.productId, item.variationId);
      if (inv) {
        const per = stockUnitsPerSale(inv, { name: product?.name ?? item.productName, sizeLabel: item.variationLabel });
        out.push({ inv, name: item.productName, qty: item.qty * per });
      }
    }
  }

  // One line per stock row (deal can list same item twice, or multi-line orders).
  const merged = new Map<string, OrderItem>();
  for (const { inv, name, qty } of out) {
    const prev = merged.get(inv.id);
    if (prev) prev.qty += qty;
    else
      merged.set(inv.id, {
        productId: inv.productId,
        ...(inv.variationId ? { variationId: inv.variationId, variationLabel: inv.variationLabel } : {}),
        productName: name,
        qty,
        unitPrice: 0,
        lineTotal: 0,
      });
  }
  return Array.from(merged.values());
}
