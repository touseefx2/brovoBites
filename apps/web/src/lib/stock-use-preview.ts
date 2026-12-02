import {
  dealChoiceGroups,
  dealParts,
  expandItemsForStock,
  isChoicePart,
  recipeFor,
  stockKey,
  stockUseOf,
  type InventoryItem,
  type OrderItem,
  type Product,
  type ProductVariation,
  type StockRecipe,
  type StockRecipeMap,
} from "@bravobites/domain";

/**
 * Inventory → Stock use: what ONE sale of each menu item takes from a
 * branch's stock right now — worked out by the same engine a real sale uses
 * (expandItemsForStock), so the list never says something the till won't do.
 */

/** One thing the till sells: a simple item, a deal, or one size of a sized item. */
export interface SoldUnit {
  /** stockKey of the sold item (productId, or productId::variationId). */
  key: string;
  product: Product;
  variation?: ProductVariation;
  isDeal: boolean;
  /**
   * The deal's choice parts ("Chilled Drink"): what is picked at the sale is
   * taken from stock on top of the rule, so the preview names them instead.
   */
  picks: string[];
}

export interface StockUsePreviewLine {
  inv: InventoryItem;
  /** Units of the row (its own unit) per one sale. */
  qty: number;
}

/** custom: a rule is set · auto: no rule, takes something · none: no rule and takes nothing. */
export type StockUseStatus = "custom" | "auto" | "none";

/** Every active menu item, one per size, in menu order. */
export function soldUnits(products: Product[]): SoldUnit[] {
  const out: SoldUnit[] = [];
  const sorted = [...products]
    .filter((p) => p.isActive)
    .sort((a, b) => a.sortOrder - b.sortOrder || a.name.localeCompare(b.name));
  for (const product of sorted) {
    const isDeal = product.type === "bundle";
    const picks = isDeal ? dealChoiceGroups(product).map((g) => g.label) : [];
    if (product.variations.length > 0) {
      for (const variation of product.variations) {
        out.push({ key: stockKey(product.id, variation.id), product, variation, isDeal, picks });
      }
    } else {
      out.push({ key: stockKey(product.id), product, isDeal, picks });
    }
  }
  return out;
}

/** The branch's stock rows by stockKey, as a sale sees them (old manual rows are never moved by sales). */
export function stockRowsByKey(items: InventoryItem[]): Map<string, InventoryItem> {
  const map = new Map<string, InventoryItem>();
  for (const i of items) {
    if (!i.productId.startsWith("manual_")) map.set(stockKey(i.productId, i.variationId), i);
  }
  return map;
}

/**
 * A one-unit order line for the item, built like the till builds it. A deal
 * gets its menu parts without the choice parts (nothing is picked yet).
 */
export function previewOrderItem(unit: SoldUnit): OrderItem {
  const { product, variation } = unit;
  const item: OrderItem = {
    productId: product.id,
    productName: product.name,
    qty: 1,
    unitPrice: 0,
    lineTotal: 0,
    ...(variation ? { variationId: variation.id, variationLabel: variation.label } : {}),
  };
  if (unit.isDeal && product.dealItems.length > 0) {
    // dealParts gives one part per dealItem, in order.
    const parts = (dealParts(product) ?? []).filter((_, i) => {
      const d = product.dealItems[i];
      return !(d && isChoicePart(d) && d.qty > 0);
    });
    // Only choice parts: an empty-but-present list, so the engine doesn't read the menu's (unpicked) list instead.
    item.parts = parts.length > 0 ? parts : [{ label: "", qty: 0 }];
    item.changed = false;
  }
  return item;
}

/** The recipe deciding this item (its size's, else the all-sizes one), if any. */
export function recipeOfUnit(recipes: StockRecipeMap | undefined, unit: SoldUnit): StockRecipe | undefined {
  return recipeFor(recipes, unit.product.id, unit.variation?.id);
}

/** Recipes without this item's own rules — what Auto would do for it (its deal parts' rules still count). */
export function withoutRecipeOf(recipes: StockRecipeMap | undefined, unit: SoldUnit): StockRecipeMap {
  const map: StockRecipeMap = new Map(recipes ?? []);
  map.delete(stockKey(unit.product.id, unit.variation?.id));
  map.delete(stockKey(unit.product.id));
  return map;
}

/**
 * What one sale takes from this branch's stock now, one line per row. Rows a
 * rule names that this branch doesn't stock are left out (the sale skips them
 * too). Deal picks are not in it — see SoldUnit.picks.
 */
export function stockUsePreview(
  unit: SoldUnit,
  products: Product[],
  invByKey: Map<string, InventoryItem>,
  recipes?: StockRecipeMap,
): StockUsePreviewLine[] {
  const item = previewOrderItem(unit);
  const lines = expandItemsForStock([item], products, invByKey, recipes);
  const ruled = stockUseOf(item, recipes) !== undefined;
  // With picks, a real sale's pick matches its row, so the deal never falls
  // back to its own row (the engine only does that when no part matched).
  const ownRow = new Set([stockKey(unit.product.id, unit.variation?.id), stockKey(unit.product.id)]);
  const out: StockUsePreviewLine[] = [];
  for (const l of lines) {
    const key = stockKey(l.productId, l.variationId);
    if (!ruled && unit.picks.length > 0 && ownRow.has(key)) continue;
    const inv = invByKey.get(key);
    if (inv && l.qty > 0) out.push({ inv, qty: l.qty });
  }
  return out;
}

export function stockUseStatus(recipe: StockRecipe | undefined, lines: StockUsePreviewLine[], unit: SoldUnit): StockUseStatus {
  if (recipe) return "custom";
  return lines.length === 0 && unit.picks.length === 0 ? "none" : "auto";
}

/** Lines of a rule that name a row this branch doesn't stock. */
export function missingRecipeLines(recipe: StockRecipe | undefined, invByKey: Map<string, InventoryItem>): number {
  if (!recipe) return 0;
  return recipe.lines.filter((l) => !invByKey.has(stockKey(l.productId, l.variationId)) && !invByKey.has(stockKey(l.productId)))
    .length;
}
