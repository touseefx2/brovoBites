/**
 * Stock recipes and the stockUse copied onto sales, read back from Firestore.
 * Run: (cd apps/web && npx tsx --test src/lib/stock-recipe-parse.test.ts)
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { asOrder, asOrderItem, asStockRecipe } from "./firestore-parse";

describe("asOrderItem — stockUse", () => {
  const base = { productId: "zinger", productName: "Classic Zinger", unitPrice: 500, qty: 2, lineTotal: 1000 };

  it("keeps a clean copy: string ids, whole qty ≥ 1", () => {
    const item = asOrderItem({
      ...base,
      stockUse: [
        { productId: "bun", qty: 1 },
        { productId: "drink", variationId: "can", qty: 2 },
        { productId: "bad", qty: 0 },
        { productId: "<b>", qty: 1.5 },
        { qty: 3 },
      ],
    });
    assert.deepEqual(item.stockUse, [
      { productId: "bun", qty: 1 },
      { productId: "drink", variationId: "can", qty: 2 },
    ]);
  });

  it("[] stays [] (takes nothing); no list = no snapshot (Auto)", () => {
    assert.deepEqual(asOrderItem({ ...base, stockUse: [] }).stockUse, []);
    assert.equal("stockUse" in asOrderItem(base), false);
    assert.equal("stockUse" in asOrderItem({ ...base, stockUse: "bun" }), false);
  });

  it("at most 50 lines", () => {
    const item = asOrderItem({ ...base, stockUse: Array.from({ length: 70 }, () => ({ productId: "a", qty: 1 })) });
    assert.equal(item.stockUse?.length, 50);
  });

  it("an order's items keep it", () => {
    const order = asOrder("o1", {
      orderNumber: 1,
      branchId: "main",
      items: [{ ...base, stockUse: [{ productId: "bun", qty: 1 }] }],
      total: 1000,
      createdAt: "2026-12-01T10:00:00.000Z",
    });
    assert.deepEqual(order.items[0]?.stockUse, [{ productId: "bun", qty: 1 }]);
  });
});

describe("asStockRecipe", () => {
  it("reads a recipe, dropping bad lines", () => {
    const r = asStockRecipe("nuggets__n12", {
      productId: "nuggets",
      variationId: "n12",
      productName: "Nuggets",
      variationLabel: "12 pcs",
      lines: [
        { productId: "nuggets", name: "Nuggets", qty: 12 },
        { productId: "drink", variationId: "can", name: "Soft Drink · Tin Can", qty: 1 },
        { productId: "", name: "x", qty: 1 },
        { productId: "y", name: "y", qty: -1 },
        "junk",
      ],
      updatedAt: "2026-12-01T10:00:00.000Z",
      updatedBy: "owner1",
      updatedByName: "Owner",
    });
    assert.deepEqual(r, {
      id: "nuggets__n12",
      productId: "nuggets",
      variationId: "n12",
      productName: "Nuggets",
      variationLabel: "12 pcs",
      lines: [
        { productId: "nuggets", name: "Nuggets", qty: 12 },
        { productId: "drink", variationId: "can", name: "Soft Drink · Tin Can", qty: 1 },
      ],
      updatedAt: "2026-12-01T10:00:00.000Z",
      updatedBy: "owner1",
      updatedByName: "Owner",
    });
  });

  it("an empty list is a recipe that takes nothing", () => {
    const r = asStockRecipe("zinger", { productId: "zinger", productName: "Classic Zinger", lines: [] });
    assert.deepEqual(r.lines, []);
    assert.equal("variationId" in r, false);
  });
});
