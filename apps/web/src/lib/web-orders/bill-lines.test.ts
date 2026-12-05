/**
 * The customer's bill lines (shared by the status page and the POS Confirm snapshot).
 * Run: (cd apps/web && npx tsx --test src/lib/web-orders/bill-lines.test.ts)
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { CUSTOM_DEAL_ID, toOrderItems, type CartLine } from "@bravobites/domain";
import { billLinesDiffer, billPartsOf, publicLinesFromItems, stripWebNote } from "./bill-lines";

const plain: CartLine = { key: "p1", productId: "p1", productName: "Zinger", unitPrice: 500, qty: 2 };
const sized: CartLine = {
  key: "p2__l",
  productId: "p2",
  productName: "Pizza",
  variationId: "l",
  variationLabel: "Large",
  unitPrice: 1200,
  qty: 1,
  note: "Extra cheese; Web note: Ring twice",
};
const deal: CartLine = {
  key: "d1",
  productId: "d1",
  productName: "Deal 1",
  unitPrice: 900,
  qty: 1,
  parts: [
    { productId: "p1", label: "Zinger", qty: 1 },
    { productId: "p3", label: "Fries", qty: 0 },
    { productId: "c1", label: "Fizzup 350ml", qty: 1, choiceOf: "Chilled Drink" },
    { productId: "p4", label: "Nuggets (3 pcs)", qty: 1, pieces: 3, pack: 6, price: 150 },
  ],
  changed: true,
};
const custom: CartLine = {
  key: `${CUSTOM_DEAL_ID}__xab`,
  productId: CUSTOM_DEAL_ID,
  productName: "Custom Deal",
  unitPrice: 600,
  qty: 1,
  parts: [{ productId: "p1", label: "Zinger", qty: 2, price: 600 }],
};

describe("publicLinesFromItems", () => {
  it("cart lines → bill lines: size, own note only, deal contents, custom flag", () => {
    assert.deepEqual(publicLinesFromItems([plain, sized, deal, custom]), [
      { name: "Zinger", qty: 2, lineTotal: 1000 },
      { name: "Pizza", size: "Large", qty: 1, lineTotal: 1200, note: "Extra cheese" },
      { name: "Deal 1", qty: 1, lineTotal: 900, parts: ["1x Zinger", "No Fries", "1x Fizzup 350ml", "Nuggets (3 pcs)"], custom: true },
      { name: "Custom Deal", qty: 1, lineTotal: 600, parts: ["2x Zinger"], custom: true },
    ]);
  });

  it("sale items (toOrderItems) give exactly the same lines as the cart lines", () => {
    const lines = [plain, sized, deal, custom, { ...deal, key: "d1b", changed: undefined }];
    assert.deepEqual(publicLinesFromItems(toOrderItems(lines)), publicLinesFromItems(lines));
    // A plain (unchanged) deal is not custom, on either side.
    assert.equal(publicLinesFromItems(toOrderItems([{ ...deal, changed: false }]))[0]!.custom, undefined);
  });

  it("a stored lineTotal wins (an edited sale), else unit × qty", () => {
    const [a] = publicLinesFromItems(toOrderItems([plain]).map((i) => ({ ...i, lineTotal: 777 })));
    assert.equal(a!.lineTotal, 777);
  });

  it("a note that is only the web note is left out", () => {
    const [a] = publicLinesFromItems([{ ...plain, note: "Web note: Ring twice" }]);
    assert.equal("note" in a!, false);
  });

  it("junk is coerced and capped (≤ 300 lines, short texts)", () => {
    const many = Array.from({ length: 350 }, (_, i) => ({ ...plain, key: `k${i}` }));
    assert.equal(publicLinesFromItems(many).length, 300);
    const odd = { ...plain, productName: undefined, qty: "x", unitPrice: "y", parts: [null, { label: "" }, { label: "Cola" }] };
    assert.deepEqual(publicLinesFromItems([odd as unknown as CartLine]), [{ name: "", qty: 0, lineTotal: 0, parts: ["No Cola"] }]);
  });
});

describe("billPartsOf / stripWebNote / billLinesDiffer", () => {
  it("parts text", () => {
    assert.deepEqual(billPartsOf(undefined), []);
    assert.deepEqual(billPartsOf([{ label: "Cola", qty: 1 }, { label: "Fries", qty: 0 }]), ["1x Cola", "No Fries"]);
  });

  it("web note", () => {
    assert.equal(stripWebNote("Less spicy; Web note: call me"), "Less spicy");
    assert.equal(stripWebNote(undefined), "");
  });

  it("order-free compare; a part or the custom flag counts", () => {
    const a = publicLinesFromItems([plain, deal]);
    assert.equal(billLinesDiffer(a, [...a].reverse()), false);
    assert.equal(billLinesDiffer(a, a.slice(1)), true);
    assert.equal(billLinesDiffer(a, [a[0]!, { ...a[1]!, parts: ["1x Zinger"] }]), true);
    assert.equal(billLinesDiffer(a, [a[0]!, { ...a[1]!, custom: undefined }]), true);
  });
});
