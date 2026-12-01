import { describe, expect, it } from "vitest";
import type { InventoryItem, StockMovement } from "./types";
import {
  labelNamesSize,
  inventoryDocId,
  movementDelta,
  stockKey,
  stockUnitsOfPart,
  stockUnitsPerSale,
  suggestedStockUnits,
  summarizeStockDay,
} from "./inventory";

describe("labelNamesSize", () => {
  it("finds a size named in deal text", () => {
    expect(labelNamesSize("Half Litre Bottle", "Half Litre")).toBe(true);
    expect(labelNamesSize("1.5 Litre Bottle", "1.5 Litre")).toBe(true);
    expect(labelNamesSize("Pizza L", "L")).toBe(true);
  });

  it("does not match letters inside other words", () => {
    expect(labelNamesSize("Chilled Drink", "L")).toBe(false);
    expect(labelNamesSize("Nuggets", "S")).toBe(false);
    expect(labelNamesSize("Chicky Fries", "M")).toBe(false);
  });

  it("treats regex characters in a size as plain text", () => {
    expect(labelNamesSize("Bottle (1L)", "(1L)")).toBe(true);
    expect(labelNamesSize("Bottle 1xL", "1.L")).toBe(false);
  });
});

const item: InventoryItem = {
  id: "inv1",
  branchId: "b1",
  productId: "p1",
  productName: "Soft Drink",
  variationId: "1_5l",
  variationLabel: "1.5 Litre",
  currentStock: 7,
  lowStockThreshold: 3,
  unit: "bottle",
  lastUpdated: "",
};

function mov(type: StockMovement["movementType"], qty: number, at: string, extra: Partial<StockMovement> = {}): StockMovement {
  return {
    id: `${type}-${at}`,
    branchId: "b1",
    inventoryItemId: "inv1",
    productId: "p1",
    productName: "Soft Drink",
    movementType: type,
    quantity: qty,
    previousStock: 0,
    newStock: 0,
    notes: "",
    createdBy: "u",
    createdByName: "U",
    createdAt: at,
    ...extra,
  };
}

describe("inventory keys", () => {
  it("keeps sizes apart", () => {
    expect(stockKey("p1")).toBe("p1");
    expect(stockKey("p1", "can")).toBe("p1::can");
    expect(inventoryDocId("b1", "p1", "1_5l")).toBe("b1__p1__1_5l");
    expect(inventoryDocId("b1", "p1")).toBe("b1__p1");
  });
});

describe("movementDelta", () => {
  it("uses the stored delta, else the type", () => {
    expect(movementDelta(mov("sale", 2, "x"))).toBe(-2);
    expect(movementDelta(mov("purchase", 5, "x"))).toBe(5);
    expect(movementDelta(mov("adjustment", 3, "x", { previousStock: 10, newStock: 7 }))).toBe(-3);
    expect(movementDelta(mov("adjustment", 3, "x", { delta: 4 }))).toBe(4);
  });
});

describe("summarizeStockDay", () => {
  it("works back from the live count", () => {
    const rows = summarizeStockDay({
      items: [item],
      fromIso: "2026-10-26T07:00:00.000Z",
      toIso: "2026-10-26T22:30:00.000Z",
      movements: [
        mov("sale", 9, "2026-10-25T10:00:00.000Z"), // before: ignored
        mov("purchase", 12, "2026-10-26T08:00:00.000Z"),
        mov("sale", 6, "2026-10-26T12:00:00.000Z"),
        mov("restock", 1, "2026-10-26T13:00:00.000Z"),
        mov("waste", 1, "2026-10-26T14:00:00.000Z"),
        mov("sale", 2, "2026-10-27T09:00:00.000Z"), // after the day
      ],
    });
    expect(rows).toHaveLength(1);
    const r = rows[0]!;
    expect(r.name).toBe("Soft Drink · 1.5 Litre");
    expect(r.closing).toBe(9);
    expect(r.opening).toBe(3);
    expect(r).toMatchObject({ received: 12, sold: 6, returned: 1, wasted: 1, adjusted: 0 });
  });
});

describe("suggestedStockUnits", () => {
  it("puts drink units first for drinks", () => {
    expect(suggestedStockUnits({ name: "Soft Drink", variationLabel: "Tin Can" })[0]).toBe("can");
    expect(suggestedStockUnits({ name: "Soft Drink", variationLabel: "1.5 Litre" })[0]).toBe("bottle");
    expect(suggestedStockUnits({ name: "Classic Zinger", categoryName: "Burgers" })[0]).toBe("pcs");
    // The size says bottle, whatever the category is called.
    expect(suggestedStockUnits({ name: "Fizzup 350ml", categoryName: "Beverages" })[0]).toBe("bottle");
  });
});

describe("stock counted in pieces", () => {
  const pcs = { unit: "pcs" as const };
  const packs = { unit: "pack" as const };

  it("a pack item in a pcs row takes its pieces", () => {
    expect(stockUnitsPerSale(pcs, { name: "Nuggets (6 pcs)" })).toBe(6);
    expect(stockUnitsPerSale(pcs, { name: "Nuggets", sizeLabel: "12 pcs" })).toBe(12);
    expect(stockUnitsPerSale(pcs, { name: "Wings 6 Pc" })).toBe(6);
  });

  it("anything else takes one", () => {
    expect(stockUnitsPerSale(packs, { name: "Nuggets (6 pcs)" })).toBe(1);
    expect(stockUnitsPerSale(pcs, { name: "Classic Zinger" })).toBe(1);
    expect(stockUnitsPerSale(pcs, { name: "Fries", sizeLabel: "Large" })).toBe(1);
    expect(stockUnitsPerSale({ unit: "bottle" }, { name: "Water Bottle (330 ml)" })).toBe(1);
  });

  it("deal parts: loose pieces exactly, whole packs as pieces", () => {
    const sold = { name: "Nuggets (6 pcs)" };
    expect(stockUnitsOfPart(pcs, { qty: 1, pieces: 2, pack: 6, label: "Nuggets (2 pcs)" }, sold)).toBe(2);
    expect(stockUnitsOfPart(pcs, { qty: 2, label: "Nuggets (6 pcs)" }, sold)).toBe(12);
    expect(stockUnitsOfPart(pcs, { qty: 1, label: "Nuggets" }, { name: "Nuggets", sizeLabel: "6 pcs" })).toBe(6);
    // A row counted in packs keeps counting packs (2 loose pieces = 1 pack, as before).
    expect(stockUnitsOfPart(packs, { qty: 1, pieces: 2, pack: 6, label: "Nuggets (2 pcs)" }, sold)).toBe(1);
  });
});
