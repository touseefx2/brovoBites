/**
 * The Confirm claim's bill snapshot (confirmedLines …), built from the exact sale lines.
 * Run: (cd apps/web && npx tsx --test src/lib/web-orders/claim-snapshot.test.ts)
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { CUSTOM_DEAL_ID, type CartLine } from "@bravobites/domain";
import { claimSnapshotFields } from "./pos";

const lines: CartLine[] = [
  {
    key: "deal",
    productId: "deal",
    productName: "Zinger Deal",
    unitPrice: 650,
    qty: 2,
    note: "Extra spicy; Web note: ring the bell",
    parts: [
      { productId: "zinger", label: "Zinger Burger", qty: 1 },
      { productId: "fries", label: "Fries", qty: 0 },
    ],
    changed: true,
  },
  {
    key: "c1",
    productId: CUSTOM_DEAL_ID,
    productName: "Custom Deal",
    unitPrice: 900,
    qty: 1,
    parts: [{ productId: "zinger", label: "Zinger Burger", qty: 2, price: 450 }],
    changed: true,
  },
];

describe("claimSnapshotFields", () => {
  it("writes the sale's lines (web note off, parts as text, custom flag) and its totals", () => {
    const f = claimSnapshotFields({ lines, subtotal: 2200, taxAmount: 0, discountAmount: 100, orderType: "delivery" });
    assert.deepEqual(f.confirmedLines, [
      {
        name: "Zinger Deal",
        qty: 2,
        lineTotal: 1300,
        note: "Extra spicy",
        parts: ["1x Zinger Burger", "No Fries"],
        custom: true,
      },
      { name: "Custom Deal", qty: 1, lineTotal: 900, parts: ["2x Zinger Burger"], custom: true },
    ]);
    assert.equal(f.confirmedSubtotal, 2200);
    assert.equal(f.confirmedTaxAmount, 0);
    assert.equal(f.confirmedDiscount, 100);
    assert.equal(f.confirmedOrderType, "delivery");
  });

  it("never writes undefined / null / negative values (the rules refuse them)", () => {
    const f = claimSnapshotFields({
      lines: [],
      subtotal: Number.NaN,
      taxAmount: -5,
      discountAmount: Number.POSITIVE_INFINITY,
      orderType: "dine_in" as never,
    });
    assert.deepEqual(f, { confirmedLines: [], confirmedTaxAmount: 0 });
    for (const v of Object.values(f)) assert.ok(v !== undefined && v !== null);
  });

  it("leaves confirmedLines out when they are too big to keep next to the web order", () => {
    const big: CartLine[] = Array.from({ length: 300 }, (_, i) => ({
      key: `k${i}`,
      productId: CUSTOM_DEAL_ID,
      productName: "N".repeat(120),
      unitPrice: 100,
      qty: 1,
      note: "x".repeat(200),
      parts: Array.from({ length: 30 }, (_, j) => ({ productId: `p${j}`, label: "L".repeat(80), qty: 1 })),
      changed: true,
    }));
    const f = claimSnapshotFields({ lines: big, subtotal: 30000, taxAmount: 0, discountAmount: 0, orderType: "pickup" });
    assert.equal("confirmedLines" in f, false);
    assert.equal(f.confirmedSubtotal, 30000);
    assert.equal(f.confirmedOrderType, "pickup");
  });
});
