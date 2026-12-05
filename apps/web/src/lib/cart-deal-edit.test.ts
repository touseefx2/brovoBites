/**
 * Deal edits on cart lines (POS cart + web order "Edit order").
 * Run: (cd apps/web && npx tsx --test src/lib/cart-deal-edit.test.ts)
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  addToCart,
  CUSTOM_DEAL_ID,
  type CartLine,
  type OrderItem,
  type OrderItemPart,
  type Product,
} from "@bravobites/domain";
import { appendCustomDealItem, applyDealEditToLines, withLinePicks } from "./cart-deal-edit";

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

const zinger: Product = { ...base, id: "zinger", name: "Zinger Burger", type: "simple", basePrice: 500 };
const fries: Product = { ...base, id: "fries", name: "Fries", type: "simple", basePrice: 200 };
const cola: Product = { ...base, id: "cola", name: "Cola", type: "simple", basePrice: 80 };
const fizz: Product = { ...base, id: "fizz", name: "Fizzup", type: "simple", basePrice: 80 };
const deal: Product = {
  ...base,
  id: "deal",
  name: "Zinger Deal",
  type: "bundle",
  basePrice: 650,
  dealItems: [
    { productId: "zinger", label: "Zinger Burger", qty: 1 },
    { productId: "fries", label: "Fries", qty: 1 },
    {
      label: "Chilled Drink",
      qty: 1,
      choices: [
        { productId: "cola", label: "Cola" },
        { productId: "fizz", label: "Fizzup" },
      ],
    },
  ],
};
const menu = [zinger, fries, cola, fizz, deal];
const pick = (productId: string) => [{ part: 2, productId, qty: 1 }];
const keyOf = () => "NEW";

/** A plain deal line with `drink` picked, qty n. */
function dealLine(drink: string, qty = 1, extra: Partial<CartLine> = {}): CartLine {
  return { ...addToCart([], deal, qty, undefined, pick(drink))[0]!, ...extra };
}

const noFriesParts: OrderItemPart[] = [
  { productId: "zinger", label: "Zinger Burger", qty: 1 },
  { productId: "fries", label: "Fries", qty: 0 },
  { productId: "cola", label: "Cola", qty: 1, choiceOf: "Chilled Drink" },
  { productId: "zinger", label: "Zinger Burger", qty: 1, price: 500 },
];

describe("applyDealEditToLines", () => {
  it("a new custom deal is appended as a changed CUSTOM_DEAL_ID line", () => {
    const lines = [dealLine("cola")];
    const parts: OrderItemPart[] = [
      { productId: "zinger", label: "Zinger Burger", qty: 2, price: 1000 },
      { productId: "fries", label: "Fries", qty: 1, price: 200 },
    ];
    const next = applyDealEditToLines(
      lines,
      { mode: "custom" },
      { productId: CUSTOM_DEAL_ID, productName: "Family box", unitPrice: 1200, parts, changed: true },
      menu,
      { newKey: keyOf },
    );
    assert.equal(next.length, 2);
    assert.deepEqual(next[1], {
      key: "NEW",
      productId: CUSTOM_DEAL_ID,
      productName: "Family box",
      unitPrice: 1200,
      qty: 1,
      parts,
      changed: true,
    });
    assert.equal(next[0], lines[0]);
  });

  it("a plain ×3 deal changed: one unit is split off as the changed line (note kept on both)", () => {
    const plain = dealLine("cola", 3, { note: "extra spicy" });
    const next = applyDealEditToLines(
      [plain],
      { mode: "deal", lineKey: plain.key },
      { productId: "deal", productName: "Zinger Deal", unitPrice: 1150, parts: noFriesParts, changed: true },
      menu,
      { newKey: keyOf },
    );
    assert.equal(next.length, 2);
    assert.equal(next[0]!.key, plain.key);
    assert.equal(next[0]!.qty, 2);
    assert.equal(next[0]!.changed, undefined);
    assert.equal(next[1]!.key, "NEW");
    assert.equal(next[1]!.qty, 1);
    assert.equal(next[1]!.changed, true);
    assert.equal(next[1]!.unitPrice, 1150);
    assert.equal(next[1]!.note, "extra spicy");
    assert.deepEqual(next[1]!.parts, noFriesParts);
  });

  it("a plain ×1 deal changed is replaced in place with a new key, qty and note kept", () => {
    const plain = dealLine("cola", 1, { note: "no mayo" });
    const next = applyDealEditToLines(
      [plain],
      { mode: "deal", lineKey: plain.key },
      { productId: "deal", productName: "Zinger Deal", unitPrice: 1150, parts: noFriesParts, changed: true },
      menu,
      { newKey: keyOf },
    );
    assert.equal(next.length, 1);
    assert.equal(next[0]!.key, "NEW");
    assert.equal(next[0]!.changed, true);
    assert.equal(next[0]!.note, "no mayo");
  });

  it("a changed line edited again keeps its key, qty and note", () => {
    const changed: CartLine = {
      key: "deal__xabc",
      productId: "deal",
      productName: "Zinger Deal",
      unitPrice: 1150,
      qty: 2,
      note: "well done",
      parts: noFriesParts,
      changed: true,
    };
    const parts = noFriesParts.slice(0, 3);
    const next = applyDealEditToLines(
      [changed],
      { mode: "deal", lineKey: changed.key },
      { productId: "deal", productName: "Zinger Deal", unitPrice: 650, parts, changed: true },
      menu,
      { newKey: keyOf },
    );
    assert.equal(next.length, 1);
    assert.equal(next[0]!.key, "deal__xabc");
    assert.equal(next[0]!.qty, 2);
    assert.equal(next[0]!.note, "well done");
    assert.equal(next[0]!.unitPrice, 650);
    assert.deepEqual(next[0]!.parts, parts);
  });

  it("a custom deal edited again keeps its key", () => {
    const custom: CartLine = {
      key: "custom-deal__x1",
      productId: CUSTOM_DEAL_ID,
      productName: "Custom Deal",
      unitPrice: 700,
      qty: 1,
      parts: [{ productId: "zinger", label: "Zinger Burger", qty: 1, price: 500 }],
      changed: true,
    };
    const next = applyDealEditToLines(
      [custom],
      { mode: "custom", lineKey: custom.key },
      { productId: CUSTOM_DEAL_ID, productName: "Custom Deal", unitPrice: 900, parts: custom.parts!, changed: true },
      menu,
      { newKey: keyOf },
    );
    assert.equal(next.length, 1);
    assert.equal(next[0]!.key, custom.key);
    assert.equal(next[0]!.unitPrice, 900);
  });

  it("unchanged + drink swap merges with a twin plain line (notes joined, qty capped)", () => {
    const withCola = dealLine("cola", 1, { note: "a" });
    const withFizz = dealLine("fizz", 2, { note: "b" });
    const fizzParts = withFizz.parts!;
    const next = applyDealEditToLines(
      [withCola, withFizz],
      { mode: "deal", lineKey: withCola.key },
      { productId: "deal", productName: "Zinger Deal", unitPrice: 650, parts: fizzParts, changed: false },
      menu,
      { newKey: keyOf, maxQty: 2 },
    );
    assert.equal(next.length, 1);
    assert.equal(next[0]!.key, withFizz.key);
    assert.equal(next[0]!.qty, 2);
    assert.equal(next[0]!.note, "b; a");
  });

  it("unchanged + drink swap on a plain ×3 line splits one off (keepPrice keeps the web price)", () => {
    const plain = { ...dealLine("cola", 3, { note: "n" }), unitPrice: 600 };
    const fizzParts = dealLine("fizz").parts!;
    const next = applyDealEditToLines(
      [plain],
      { mode: "deal", lineKey: plain.key },
      { productId: "deal", productName: "Zinger Deal", unitPrice: 650, parts: fizzParts, changed: false },
      menu,
      { keepPrice: true },
    );
    assert.equal(next.length, 2);
    assert.equal(next[0]!.qty, 2);
    assert.equal(next[1]!.key, dealLine("fizz").key);
    assert.equal(next[1]!.qty, 1);
    assert.equal(next[1]!.unitPrice, 600);
    assert.equal(next[1]!.note, "n");
    assert.ok(next[1]!.parts!.some((p) => p.productId === "fizz" && p.choiceOf === "Chilled Drink"));
  });

  it("a changed line put back as on the menu becomes a plain line again (note kept)", () => {
    const changed: CartLine = {
      key: "deal__xabc",
      productId: "deal",
      productName: "Zinger Deal",
      unitPrice: 1150,
      qty: 1,
      note: "keep me",
      parts: noFriesParts,
      changed: true,
    };
    const colaParts = dealLine("cola").parts!;
    const next = applyDealEditToLines(
      [changed],
      { mode: "deal", lineKey: changed.key },
      { productId: "deal", productName: "Zinger Deal", unitPrice: 650, parts: colaParts, changed: false },
      menu,
    );
    assert.equal(next.length, 1);
    assert.equal(next[0]!.key, dealLine("cola").key);
    assert.equal(next[0]!.changed, undefined);
    assert.equal(next[0]!.unitPrice, 650);
    assert.equal(next[0]!.note, "keep me");
  });

  it("unchanged result with the same picks changes nothing", () => {
    const plain = dealLine("cola");
    const lines = [plain];
    const next = applyDealEditToLines(
      lines,
      { mode: "deal", lineKey: plain.key },
      { productId: "deal", productName: "Zinger Deal", unitPrice: 650, parts: plain.parts!, changed: false },
      menu,
    );
    assert.equal(next, lines);
  });

  it("a line that is gone leaves the lines as they are", () => {
    const lines = [dealLine("cola")];
    const next = applyDealEditToLines(
      lines,
      { mode: "deal", lineKey: "missing" },
      { productId: "deal", productName: "Zinger Deal", unitPrice: 1, parts: noFriesParts, changed: true },
      menu,
    );
    assert.equal(next, lines);
  });
});

describe("withLinePicks", () => {
  it("rebuilds a plain line with the new pick in place, keeping qty and note", () => {
    const plain = dealLine("cola", 2, { note: "x" });
    const next = withLinePicks([plain], plain.key, deal, pick("fizz"));
    assert.equal(next.length, 1);
    assert.equal(next[0]!.key, dealLine("fizz").key);
    assert.equal(next[0]!.qty, 2);
    assert.equal(next[0]!.note, "x");
  });

  it("keepPrice keeps the line's own unit price (web order)", () => {
    const plain = { ...dealLine("cola"), unitPrice: 600 };
    assert.equal(withLinePicks([plain], plain.key, deal, pick("fizz"))[0]!.unitPrice, 650);
    assert.equal(withLinePicks([plain], plain.key, deal, pick("fizz"), { keepPrice: true })[0]!.unitPrice, 600);
  });

  it("same picks: the same array back", () => {
    const lines = [dealLine("cola")];
    assert.equal(withLinePicks(lines, lines[0]!.key, deal, pick("cola")), lines);
  });
});

describe("appendCustomDealItem (a saved sale's items)", () => {
  const sold: OrderItem[] = [{ productId: "zinger", productName: "Zinger Burger", unitPrice: 500, qty: 2, lineTotal: 1000 }];
  const customParts: OrderItemPart[] = [
    { productId: "zinger", label: "Zinger Burger", qty: 1, price: 500 },
    { productId: "fries", label: "Fries", qty: 2, price: 200 },
  ];

  it("appends one changed CUSTOM_DEAL_ID line at qty 1 with its line total; the sold lines stay", () => {
    const next = appendCustomDealItem(sold, {
      productId: CUSTOM_DEAL_ID,
      productName: "Custom Deal",
      unitPrice: 750,
      parts: customParts,
      changed: true,
    });
    assert.equal(next.length, 2);
    assert.deepEqual(next[0], sold[0]);
    assert.deepEqual(next[1], {
      productId: CUSTOM_DEAL_ID,
      productName: "Custom Deal",
      unitPrice: 750,
      qty: 1,
      lineTotal: 750,
      parts: customParts,
      changed: true,
    });
    assert.notEqual(next, sold);
  });

  it("is always a changed line (never merged into a plain one), even if the editor said changed:false", () => {
    const once = appendCustomDealItem(sold, {
      productId: CUSTOM_DEAL_ID,
      productName: "Custom Deal",
      unitPrice: 0,
      parts: customParts,
      changed: false,
    });
    const twice = appendCustomDealItem(once, {
      productId: CUSTOM_DEAL_ID,
      productName: "Custom Deal",
      unitPrice: 0,
      parts: customParts,
      changed: true,
    });
    assert.equal(twice.length, 3);
    assert.equal(twice[1]!.changed, true);
    assert.equal(twice[2]!.lineTotal, 0);
  });

  it("an empty deal or a bad price changes nothing", () => {
    const empty = { productId: CUSTOM_DEAL_ID, productName: "Custom Deal", unitPrice: 300, parts: [], changed: true };
    assert.equal(appendCustomDealItem(sold, empty), sold);
    assert.equal(appendCustomDealItem(sold, { ...empty, parts: customParts, unitPrice: -1 }), sold);
    assert.equal(appendCustomDealItem(sold, { ...empty, parts: customParts, unitPrice: Number.NaN }), sold);
  });
});
