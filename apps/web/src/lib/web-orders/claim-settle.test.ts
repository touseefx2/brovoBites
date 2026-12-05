/**
 * A remembered claim settled by the Finish poller, the discount a claimed web
 * order is sold with, and the claim snapshot shown as receipt items.
 * Run: (cd apps/web && npx tsx --test src/lib/web-orders/claim-settle.test.ts)
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { partText } from "@bravobites/domain";
import { billLinesAsItems, claimedSaleDiscount, claimOutcome, forgetWebClaim, readWebEdit, rememberWebEdit } from "./pos";

/* A tiny localStorage, so the saved edits run in node. */
const store = new Map<string, string>();
(globalThis as { localStorage?: unknown }).localStorage = {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => void store.set(k, String(v)),
  removeItem: (k: string) => void store.delete(k),
  key: (i: number) => [...store.keys()][i] ?? null,
  get length() {
    return store.size;
  },
};

describe("claimOutcome (webOrdersNeedingFinish)", () => {
  const me = "pc-1";
  it("still new: the claim never committed — its saved edits must stay", () => {
    assert.equal(claimOutcome({ status: "new" }, me), "never_committed");
  });
  it("confirmed by this PC: mine (check the sale)", () => {
    assert.equal(claimOutcome({ status: "confirmed", handledDeviceId: me }, me), "mine");
  });
  it("cancelled, another PC's, or gone: settled (claim and edits go)", () => {
    assert.equal(claimOutcome({ status: "cancelled", handledDeviceId: me }, me), "settled");
    assert.equal(claimOutcome({ status: "confirmed", handledDeviceId: "pc-2" }, me), "settled");
    assert.equal(claimOutcome(null, me), "settled");
  });
  it("forgetWebClaim (settled) drops the saved edits too", () => {
    const edit = { orderType: "pickup" as const, customerName: "Ali", deliveryAddress: "", note: "", lines: [] };
    rememberWebEdit("o1", { ...edit, lines: [{ key: "z", productId: "z", productName: "Zinger", unitPrice: 500, qty: 1 }] });
    assert.ok(readWebEdit("o1"));
    forgetWebClaim("o1");
    assert.equal(readWebEdit("o1"), null);
  });
});

describe("claimedSaleDiscount", () => {
  const pct = { type: "percent" as const, value: 10 };
  it("no recorded amount (an older claim): the edit's discount as saved", () => {
    assert.deepEqual(claimedSaleDiscount(pct, 98, undefined), pct);
    assert.equal(claimedSaleDiscount(null, 0, undefined), null);
  });
  it("the claim recorded none: an edit's discount that was never claimed is dropped", () => {
    assert.equal(claimedSaleDiscount(pct, 98, 0), null);
  });
  it("the edit gives the claimed amount: kept as is (% stays %)", () => {
    assert.deepEqual(claimedSaleDiscount(pct, 98, 98), pct);
  });
  it("the edit is lost or differs: the claimed amount, as Rs off", () => {
    assert.deepEqual(claimedSaleDiscount(null, 0, 100), { type: "fixed", value: 100 });
    assert.deepEqual(claimedSaleDiscount(pct, 98, 100), { type: "fixed", value: 100 });
  });
});

describe("billLinesAsItems", () => {
  it("prints each part exactly as the customer's bill shows it", () => {
    const items = billLinesAsItems([
      { name: "Solo Zinger Deal", qty: 2, lineTotal: 1460, parts: ["1x Zinger", "No Regular Bottle"], custom: true },
      { name: "Fries", size: "Half", qty: 1, lineTotal: 180, note: "extra salt" },
    ]);
    assert.equal(items.length, 2);
    assert.deepEqual(items[0]!.parts!.map(partText), ["1x Zinger", "No Regular Bottle"]);
    assert.equal(items[0]!.changed, true);
    assert.equal(items[0]!.unitPrice, 730);
    assert.equal(items[0]!.lineTotal, 1460);
    assert.deepEqual(
      { label: items[1]!.variationLabel, note: items[1]!.note, parts: items[1]!.parts, changed: items[1]!.changed },
      { label: "Half", note: "extra salt", parts: undefined, changed: undefined },
    );
  });
});
