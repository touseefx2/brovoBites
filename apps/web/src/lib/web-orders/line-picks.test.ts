/**
 * Pick rows of a deal line in the POS web order dialog.
 * Run: (cd apps/web && npx tsx --test src/lib/web-orders/line-picks.test.ts)
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { dealPartsWithPicks, type DealChoiceOption, type Product } from "@bravobites/domain";
import { isGroupPick, linePickGroups, partsBesidePicks, partShort, withGroupPick } from "./line-picks";

const base = {
  branchId: "main",
  categoryId: "x",
  variations: [],
  dealItems: [],
  imageUrl: "",
  compareAtPrice: null,
  isActive: true,
  sortOrder: 1,
} satisfies Partial<Product>;

const drinks: DealChoiceOption[] = [
  { productId: "cola", label: "Cola Next 350ml" },
  { productId: "fizz", label: "Fizzup 350ml" },
];
const deal = (drinkQty = 1, options = drinks): Product => ({
  ...base,
  id: "combo",
  name: "Beef Smash Combo",
  type: "bundle",
  basePrice: 850,
  dealItems: [
    { productId: "burger", label: "Juicy Beef Burger", qty: 1 },
    { productId: "fries", label: "Regular Fries", qty: 1 },
    { label: "Chilled Drink", qty: drinkQty, choices: options },
  ],
});
const all = () => true;

describe("linePickGroups", () => {
  it("one drink from two → chips, the pick shown as the value", () => {
    const p = deal();
    const parts = dealPartsWithPicks(p, [{ part: 2, productId: "fizz", qty: 1 }]);
    const [g, ...rest] = linePickGroups(p, parts, all);
    assert.equal(rest.length, 0);
    assert.equal(g!.mode, "chips");
    assert.equal(g!.label, "Chilled Drink");
    assert.equal(g!.picked, true);
    assert.equal(g!.value, "Fizzup 350ml");
    assert.equal(isGroupPick(g!, { productId: "fizz" }), true);
    assert.equal(isGroupPick(g!, { productId: "cola" }), false);
  });

  it("not picked yet → chips with nothing on, picked false", () => {
    const p = deal();
    const [g] = linePickGroups(p, dealPartsWithPicks(p, []), all);
    assert.equal(g!.mode, "chips");
    assert.equal(g!.picked, false);
    assert.equal(g!.value, "");
  });

  it("a 2x part or more than 4 options → a button", () => {
    const two = deal(2);
    const [g2] = linePickGroups(two, dealPartsWithPicks(two, [{ part: 2, productId: "cola", qty: 1 }, { part: 2, productId: "fizz", qty: 1 }]), all);
    assert.equal(g2!.mode, "button");
    assert.equal(g2!.value, "1× Cola Next 350ml · 1× Fizzup 350ml");
    const many = deal(1, ["a", "b", "c", "d", "e"].map((id) => ({ productId: id, label: id })));
    assert.equal(linePickGroups(many, dealPartsWithPicks(many, []), all)[0]!.mode, "button");
  });

  it("one option still sold: picked → just the value; unpicked → a button; none left → left out", () => {
    const p = deal();
    const onlyCola = (o: DealChoiceOption) => o.productId === "cola";
    const [picked] = linePickGroups(p, dealPartsWithPicks(p, [{ part: 2, productId: "cola", qty: 1 }]), onlyCola);
    assert.equal(picked!.mode, "value");
    const [open] = linePickGroups(p, dealPartsWithPicks(p, []), onlyCola);
    assert.equal(open!.mode, "button");
    assert.deepEqual(linePickGroups(p, dealPartsWithPicks(p, []), () => false), []);
  });

  it("a picked option no longer sold stays on the line (the counter can see and change it)", () => {
    const p = deal(1, [...drinks, { productId: "water", label: "Water" }]);
    const parts = dealPartsWithPicks(p, [{ part: 2, productId: "water", qty: 1 }]);
    const [g] = linePickGroups(p, parts, (o) => o.productId !== "water");
    assert.deepEqual(g!.options.map((o) => o.productId), ["cola", "fizz", "water"]);
    assert.equal(g!.value, "Water");
  });

  it("an option out of stock → the button (the sheet shows the stock); not tracked / in stock → chips", () => {
    const p = deal();
    const parts = dealPartsWithPicks(p, []);
    assert.equal(linePickGroups(p, parts, all, (id) => (id === "cola" ? 0 : 5))[0]!.mode, "button");
    assert.equal(linePickGroups(p, parts, all, (id) => (id === "cola" ? -2 : undefined))[0]!.mode, "button");
    assert.equal(linePickGroups(p, parts, all, (id) => (id === "cola" ? 3 : undefined))[0]!.mode, "chips");
    assert.equal(linePickGroups(p, parts, all, () => undefined)[0]!.mode, "chips");
  });
});

describe("withGroupPick / partsBesidePicks / partShort", () => {
  it("swaps one group's pick", () => {
    const p = deal();
    const parts = dealPartsWithPicks(p, [{ part: 2, productId: "fizz", qty: 1 }]);
    assert.deepEqual(withGroupPick(p, parts, { part: 2, qty: 1 }, { productId: "cola" }), [
      { part: 2, productId: "cola", qty: 1 },
    ]);
  });

  it("leaves the pick (and the unpicked placeholder) out of the parts line", () => {
    const p = deal();
    const picked = dealPartsWithPicks(p, [{ part: 2, productId: "fizz", qty: 1 }]);
    const pickedGroups = linePickGroups(p, picked, all);
    assert.deepEqual(partsBesidePicks(picked, pickedGroups).map((x) => x.label), ["Juicy Beef Burger", "Regular Fries"]);
    const open = dealPartsWithPicks(p, []);
    assert.deepEqual(partsBesidePicks(open, linePickGroups(p, open, all)).map((x) => x.label), ["Juicy Beef Burger", "Regular Fries"]);
    assert.equal(partsBesidePicks(open, []).length, 3);
  });

  it("keeps a sent pick that is not the group's pick (option left the deal) in the parts line", () => {
    const withWater = deal(1, [...drinks, { productId: "water", label: "Water" }]);
    const parts = dealPartsWithPicks(withWater, [{ part: 2, productId: "water", qty: 1 }]);
    const p = deal(); // Water taken out of the deal since
    const groups = linePickGroups(p, parts, all);
    assert.equal(groups[0]!.picked, false);
    assert.deepEqual(partsBesidePicks(parts, groups).map((x) => x.label), ["Juicy Beef Burger", "Regular Fries", "Water"]);
  });

  it("keeps the half-picked drinks of a 2x part in the parts line", () => {
    const two = deal(2);
    const parts = dealPartsWithPicks(two, [{ part: 2, productId: "cola", qty: 1 }]);
    const groups = linePickGroups(two, parts, all);
    assert.equal(groups[0]!.picked, false);
    assert.ok(partsBesidePicks(parts, groups).some((x) => x.productId === "cola"));
  });

  it("short part text", () => {
    assert.equal(partShort({ label: "Fries", qty: 1 }), "Fries");
    assert.equal(partShort({ label: "Fries", qty: 2 }), "2× Fries");
    assert.equal(partShort({ label: "Nuggets (3 pcs)", qty: 1, pieces: 3 }), "Nuggets (3 pcs)");
    assert.equal(partShort({ label: "Fries", qty: 0 }), "No Fries");
    assert.equal(partShort({ label: "Fries", qty: 0 }, "{name} نہیں"), "Fries نہیں");
  });
});
