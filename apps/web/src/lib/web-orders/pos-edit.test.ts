/**
 * A web order's saved "Edit order" read back (pos:webEdit:<id>).
 * Run: (cd apps/web && npx tsx --test src/lib/web-orders/pos-edit.test.ts)
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { CUSTOM_DEAL_ID } from "@bravobites/domain";
import { addressMoved, followSentAddress, parseWebEdit, type WebOrderEdit } from "./pos";

const base = {
  orderType: "pickup",
  customerName: "Ali",
  deliveryAddress: "",
  note: "",
  lines: [{ key: "zinger", productId: "zinger", productName: "Zinger", unitPrice: 500, qty: 1 }],
};

describe("parseWebEdit", () => {
  it("keeps deal parts (cleaned) and changed on a custom deal line", () => {
    const edit = parseWebEdit({
      ...base,
      lines: [
        {
          key: "custom-deal__x1",
          productId: CUSTOM_DEAL_ID,
          productName: "Custom Deal",
          unitPrice: 900,
          qty: 1,
          changed: true,
          parts: [
            { productId: "zinger", label: "Zinger", qty: 2, price: 800, junk: "<b>" },
            { label: "Fries", qty: 0 },
          ],
        },
      ],
    });
    assert.ok(edit);
    assert.deepEqual(edit.lines[0], {
      key: "custom-deal__x1",
      productId: CUSTOM_DEAL_ID,
      productName: "Custom Deal",
      unitPrice: 900,
      qty: 1,
      changed: true,
      parts: [
        { productId: "zinger", label: "Zinger", qty: 2, price: 800 },
        { label: "Fries", qty: 0 },
      ],
    });
  });

  it("a plain line stays plain (changed: false dropped, empty parts dropped)", () => {
    const edit = parseWebEdit({ ...base, lines: [{ ...base.lines[0], changed: false, parts: [] }] });
    assert.deepEqual(edit?.lines[0], base.lines[0]);
  });

  it("keeps a valid discount, caps a percent at 100, drops a bad one", () => {
    assert.deepEqual(
      [parseWebEdit({ ...base, discountType: "fixed", discountValue: 100 })].map((e) => [e?.discountType, e?.discountValue]),
      [["fixed", 100]],
    );
    assert.equal(parseWebEdit({ ...base, discountType: "percent", discountValue: 150 })?.discountValue, 100);
    const bad = parseWebEdit({ ...base, discountType: "free", discountValue: 5 });
    assert.ok(bad);
    assert.equal("discountType" in bad, false);
    assert.equal("discountValue" in parseWebEdit({ ...base, discountType: "fixed", discountValue: -3 })!, false);
  });

  it("keeps the typed delivery charge and rider pays", () => {
    const edit = parseWebEdit({ ...base, orderType: "delivery", deliveryText: "150", riderPays: true });
    assert.equal(edit?.deliveryText, "150");
    assert.equal(edit?.riderPays, true);
  });

  it("refuses a broken edit", () => {
    assert.equal(parseWebEdit(null), null);
    assert.equal(parseWebEdit({ ...base, orderType: "dine-in" }), null);
    assert.equal(parseWebEdit({ ...base, lines: [{ ...base.lines[0], qty: 0 }] }), null);
    assert.equal(parseWebEdit({ ...base, lines: [{ ...base.lines[0], parts: "x" }] }), null);
    assert.equal(parseWebEdit({ ...base, lines: [{ ...base.lines[0], changed: "yes" }] }), null);
  });
});

describe("the customer changes the address while the counter edits", () => {
  const edit = { ...base, orderType: "delivery", deliveryAddress: "House 1, Street 2", sentAddress: "House 1, Street 2" } as WebOrderEdit;

  it("an address the counter didn't touch follows the customer's", () => {
    const next = followSentAddress(edit, "House 9, Street 8");
    assert.equal(next.deliveryAddress, "House 9, Street 8");
    assert.equal(next.sentAddress, "House 9, Street 8");
  });

  it("the counter's own address stays, and later changes are still noticed", () => {
    const typed = { ...edit, deliveryAddress: "House 1, Street 2, G-11" };
    const next = followSentAddress(typed, "House 9, Street 8");
    assert.equal(next.deliveryAddress, "House 1, Street 2, G-11");
    assert.equal(next.sentAddress, "House 9, Street 8");
  });

  it("nothing changed, or an edit saved before this existed: as it is", () => {
    assert.equal(followSentAddress(edit, "House 1, Street 2"), edit);
    const { sentAddress: _s, ...old } = edit;
    void _s;
    assert.equal(followSentAddress(old, "House 9"), old);
  });

  it("a saved edit keeps the address it started from", () => {
    assert.equal(parseWebEdit(edit)?.sentAddress, "House 1, Street 2");
    assert.equal("sentAddress" in (parseWebEdit(base) ?? {}), false);
  });

  it("addressMoved: Confirm stops only when the doc's address isn't the one on screen", () => {
    assert.equal(addressMoved({ deliveryAddress: "House 1" }, "House 1"), false);
    assert.equal(addressMoved({ deliveryAddress: "House 2" }, "House 1"), true);
    // A pickup made a delivery at the counter: no address was sent.
    assert.equal(addressMoved({}, ""), false);
  });
});
