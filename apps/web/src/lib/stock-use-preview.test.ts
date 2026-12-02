/**
 * Inventory → Stock use preview: what one sale takes, per menu item / size.
 * Run: (cd apps/web && npx tsx --test src/lib/stock-use-preview.test.ts)
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  dealLinePieces,
  stockKey,
  stockRecipeId,
  stockRecipeMap,
  type InventoryItem,
  type Product,
  type StockRecipe,
  type StockRecipeLine,
  type StockUnit,
} from "@bravobites/domain";
import {
  missingRecipeLines,
  previewOrderItem,
  recipeOfUnit,
  soldUnits,
  stockRowsByKey,
  stockUsePreview,
  stockUseStatus,
  withoutRecipeOf,
  type SoldUnit,
} from "./stock-use-preview";

const base = {
  branchId: "main",
  categoryId: "x",
  basePrice: 100,
  variations: [],
  dealItems: [],
  imageUrl: "",
  compareAtPrice: null,
  isActive: true,
  sortOrder: 1,
} satisfies Partial<Product>;

const wings: Product = { ...base, id: "wings", name: "Wings (6 pcs)", type: "simple" };
const sauce: Product = { ...base, id: "sauce", name: "Dip Sauce", type: "simple", sortOrder: 0 };
const hidden: Product = { ...base, id: "old", name: "Old Item", type: "simple", isActive: false };
const drink: Product = {
  ...base,
  id: "drink",
  name: "Soft Drink",
  type: "sized",
  variations: [
    { id: "can", label: "Tin Can", price: 150 },
    { id: "big", label: "1.5 Litre", price: 300 },
  ],
};
const wingsDeal: Product = {
  ...base,
  id: "wdeal",
  name: "Wings Deal",
  type: "bundle",
  sortOrder: 2,
  dealItems: [
    { productId: "wings", label: "4 Crispy Wings", ...dealLinePieces(4, 6) },
    {
      label: "Chilled Drink",
      qty: 1,
      choices: [
        { productId: "drink", variationId: "can", label: "Tin Can" },
        { productId: "drink", variationId: "big", label: "1.5 Litre" },
      ],
    },
  ],
};
/** A deal that is only a choice: its own row must not show (the pick is what a sale takes). */
const drinkDeal: Product = {
  ...base,
  id: "ddeal",
  name: "Any Drink Deal",
  type: "bundle",
  sortOrder: 3,
  dealItems: [wingsDeal.dealItems[1]!],
};
const products = [wings, sauce, hidden, drink, wingsDeal, drinkDeal];

function row(productId: string, opts: { variationId?: string; variationLabel?: string; unit?: StockUnit } = {}): InventoryItem {
  return {
    id: ["main", productId, opts.variationId].filter(Boolean).join("__"),
    branchId: "main",
    productId,
    productName: products.find((p) => p.id === productId)?.name ?? productId,
    ...(opts.variationId ? { variationId: opts.variationId, variationLabel: opts.variationLabel ?? "" } : {}),
    currentStock: 50,
    lowStockThreshold: 5,
    unit: opts.unit ?? "pcs",
    lastUpdated: "2026-12-01T00:00:00.000Z",
  };
}

function recipe(productId: string, lines: Omit<StockRecipeLine, "name">[], variationId?: string): StockRecipe {
  return {
    id: stockRecipeId(productId, variationId),
    productId,
    ...(variationId ? { variationId } : {}),
    productName: productId,
    lines: lines.map((l) => ({ ...l, name: l.productId })),
    updatedAt: "2026-12-01T00:00:00.000Z",
    updatedBy: "owner1",
    updatedByName: "Owner",
  };
}

const unitOf = (key: string): SoldUnit => {
  const u = soldUnits(products).find((x) => x.key === key);
  assert.ok(u, `no sold unit ${key}`);
  return u;
};

/** Preview as { rowKey: qty }. */
function taken(unit: SoldUnit, inv: InventoryItem[], recipes: StockRecipe[] = []): Record<string, number> {
  const out: Record<string, number> = {};
  for (const l of stockUsePreview(unit, products, stockRowsByKey(inv), stockRecipeMap(recipes))) {
    out[stockKey(l.inv.productId, l.inv.variationId)] = l.qty;
  }
  return out;
}

describe("soldUnits", () => {
  it("every active item in menu order, one per size; deals carry their choice names", () => {
    const units = soldUnits(products);
    assert.deepEqual(
      units.map((u) => u.key),
      ["sauce", "drink::can", "drink::big", "wings", "wdeal", "ddeal"],
    );
    assert.deepEqual(unitOf("wdeal").picks, ["Chilled Drink"]);
    assert.equal(unitOf("wdeal").isDeal, true);
    assert.deepEqual(unitOf("wings").picks, []);
  });

  it("a deal's preview line has its parts without the choice part", () => {
    const item = previewOrderItem(unitOf("wdeal"));
    assert.equal(item.qty, 1);
    assert.equal(item.changed, false);
    assert.deepEqual(item.parts?.map((p) => p.productId), ["wings"]);
  });
});

describe("stockUsePreview — Auto", () => {
  it("a pack item takes its pieces from a pcs row", () => {
    assert.deepEqual(taken(unitOf("wings"), [row("wings")]), { wings: 6 });
  });

  it("a size takes its own row", () => {
    const inv = [row("drink", { variationId: "big", variationLabel: "1.5 Litre", unit: "bottle" })];
    assert.deepEqual(taken(unitOf("drink::big"), inv), { "drink::big": 1 });
    assert.deepEqual(taken(unitOf("drink::can"), inv), {});
  });

  it("a deal takes its fixed parts; the pick is left to the sale", () => {
    const inv = [row("wings"), row("drink", { variationId: "can", variationLabel: "Tin Can", unit: "bottle" })];
    assert.deepEqual(taken(unitOf("wdeal"), inv), { wings: 4 });
  });

  it("a deal of only a choice never shows its own row", () => {
    assert.deepEqual(taken(unitOf("ddeal"), [row("ddeal", { unit: "pack" })]), {});
    assert.equal(stockUseStatus(undefined, [], unitOf("ddeal")), "auto");
  });

  it("nothing matched and no picks → none", () => {
    const unit = unitOf("sauce");
    const lines = stockUsePreview(unit, products, stockRowsByKey([row("wings")]));
    assert.equal(stockUseStatus(undefined, lines, unit), "none");
  });

  it("old manual rows are never used", () => {
    const manual = { ...row("wings"), productId: "manual_wings" };
    assert.equal(stockRowsByKey([manual]).size, 0);
  });
});

describe("stockUsePreview — with a rule", () => {
  it("the rule replaces Auto", () => {
    const rules = [recipe("wings", [{ productId: "wings", qty: 8 }])];
    assert.deepEqual(taken(unitOf("wings"), [row("wings")], rules), { wings: 8 });
    assert.equal(stockUseStatus(rules[0], [], unitOf("wings")), "custom");
  });

  it("a deal rule takes its lines; the pick still comes on top at the sale", () => {
    const rules = [recipe("wdeal", [{ productId: "sauce", qty: 2 }])];
    assert.deepEqual(taken(unitOf("wdeal"), [row("wings"), row("sauce")], rules), { sauce: 2 });
  });

  it("an empty rule takes nothing and is still Custom", () => {
    const rules = [recipe("wings", [])];
    const unit = unitOf("wings");
    const lines = stockUsePreview(unit, products, stockRowsByKey([row("wings")]), stockRecipeMap(rules));
    assert.deepEqual(lines, []);
    assert.equal(stockUseStatus(rules[0], lines, unit), "custom");
  });

  it("an all-sizes rule covers each size; Auto drops both the size's and the all-sizes rule", () => {
    const map = stockRecipeMap([recipe("drink", [{ productId: "sauce", qty: 1 }])]);
    const unit = unitOf("drink::can");
    assert.equal(recipeOfUnit(map, unit)?.id, "drink");
    assert.equal(withoutRecipeOf(map, unit).size, 0);
  });

  it("counts rule lines this branch doesn't stock", () => {
    const rule = recipe("wings", [
      { productId: "wings", qty: 6 },
      { productId: "drink", variationId: "big", qty: 1 },
    ]);
    assert.equal(missingRecipeLines(rule, stockRowsByKey([row("wings")])), 1);
    assert.equal(missingRecipeLines(undefined, stockRowsByKey([])), 0);
  });
});
