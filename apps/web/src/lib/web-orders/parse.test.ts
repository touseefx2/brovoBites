/**
 * webOrders doc → WebOrder: the Confirm snapshot fields.
 * Run: (cd apps/web && npx tsx --test src/lib/web-orders/parse.test.ts)
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseWebOrder } from "./parse";

const base = {
  branchId: "main",
  branchName: "G-13",
  status: "confirmed",
  orderType: "pickup",
  customerName: "Ali",
  customerPhone: "03001234567",
  lines: [],
  subtotal: 500,
  taxPercent: 0,
  taxAmount: 0,
  total: 500,
  createdAt: "2026-12-05T10:00:00.000Z",
};

describe("parseWebOrder — Confirm snapshot", () => {
  it("reads the snapshot", () => {
    const o = parseWebOrder("wo-1", {
      ...base,
      confirmedLines: [{ name: "Deal 1", qty: 1, lineTotal: 1000, parts: ["1x Zinger", "No Fries"], custom: true, extra: "x" }],
      confirmedSubtotal: 1000,
      confirmedTaxAmount: 0,
      confirmedDiscount: 100,
      confirmedOrderType: "delivery",
    });
    assert.deepEqual(o.confirmedLines, [{ name: "Deal 1", qty: 1, lineTotal: 1000, parts: ["1x Zinger", "No Fries"], custom: true }]);
    assert.equal(o.confirmedSubtotal, 1000);
    assert.equal(o.confirmedTaxAmount, 0);
    assert.equal(o.confirmedDiscount, 100);
    assert.equal(o.confirmedOrderType, "delivery");
  });

  it("no snapshot (older orders) → no fields; bad values are left out", () => {
    const none = parseWebOrder("wo-2", base);
    for (const k of ["confirmedLines", "confirmedSubtotal", "confirmedTaxAmount", "confirmedDiscount", "confirmedOrderType"]) {
      assert.equal(k in none, false, k);
    }
    const bad = parseWebOrder("wo-3", {
      ...base,
      confirmedLines: "x",
      confirmedSubtotal: -1,
      confirmedTaxAmount: "5",
      confirmedDiscount: Number.NaN,
      confirmedOrderType: "dine-in",
    });
    for (const k of ["confirmedLines", "confirmedSubtotal", "confirmedTaxAmount", "confirmedDiscount", "confirmedOrderType"]) {
      assert.equal(k in bad, false, k);
    }
  });
});
