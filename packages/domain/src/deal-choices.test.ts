import { describe, expect, it } from "vitest";
import {
  addToCart,
  checkDealPicks,
  cleanParts,
  dealChoiceGroups,
  dealLineKey,
  dealNeedsChoice,
  dealParts,
  dealPartsWithPicks,
  picksFromParts,
  swapPicksInParts,
  toOrderItems,
  unpickedChoices,
} from "./cart";
import { priceWebOrder } from "./web-order";
import type { Product } from "./types";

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

const cola: Product = { ...base, id: "cola", name: "Cola Next 350ml", type: "simple", basePrice: 80 };
const fizz: Product = { ...base, id: "fizz", name: "Fizzup 350ml", type: "simple", basePrice: 80 };
const water: Product = { ...base, id: "water", name: "Water Bottle (330 ml)", type: "simple", basePrice: 60 };

const options = [
  { productId: "cola", label: "Cola Next 350ml" },
  { productId: "fizz", label: "Fizzup 350ml" },
  { productId: "water", label: "Water Bottle (330 ml)" },
];

const deal: Product = {
  ...base,
  id: "zinger-deal",
  name: "Zinger Deal",
  type: "bundle",
  basePrice: 650,
  dealItems: [
    { productId: "zinger", label: "Zinger Burger", qty: 1 },
    { label: "Chilled Drink", qty: 1, choices: options },
    { label: "Fries", qty: 1, noStock: true },
  ],
};

const family: Product = {
  ...deal,
  id: "family-deal",
  name: "Family Deal",
  basePrice: 2000,
  dealItems: [
    { productId: "zinger", label: "Zinger Burger", qty: 2 },
    { label: "Chilled Drink", qty: 2, choices: options },
  ],
};

describe("deal choices", () => {
  it("finds the choice parts; a one-option list is not a choice", () => {
    expect(dealNeedsChoice(deal)).toBe(true);
    expect(dealChoiceGroups(deal)).toEqual([{ part: 1, label: "Chilled Drink", qty: 1, options }]);
    const single = { ...deal, dealItems: [{ label: "Drink", qty: 1, choices: [options[0]] }] };
    expect(dealNeedsChoice(single)).toBe(false);
    expect(dealNeedsChoice(cola)).toBe(false);
  });

  it("drops options no longer sold", () => {
    const groups = dealChoiceGroups(deal, (o) => o.productId !== "fizz");
    expect(groups[0].options.map((o) => o.productId)).toEqual(["cola", "water"]);
  });

  it("an unpicked choice part sells as its name, never linked for stock", () => {
    const linked = { ...deal, dealItems: deal.dealItems.map((d, i) => (i === 1 ? { ...d, productId: "cola" } : d)) };
    expect(dealParts(linked)).toEqual([
      { productId: "zinger", label: "Zinger Burger", qty: 1 },
      { label: "Chilled Drink", qty: 1 },
      { label: "Fries", qty: 1, noStock: true },
    ]);
  });

  it("puts the pick in place of the choice part, linked for stock", () => {
    expect(dealPartsWithPicks(deal, [{ part: 1, productId: "fizz", qty: 1 }])).toEqual([
      { productId: "zinger", label: "Zinger Burger", qty: 1 },
      { productId: "fizz", label: "Fizzup 350ml", qty: 1, choiceOf: "Chilled Drink" },
      { label: "Fries", qty: 1, noStock: true },
    ]);
  });

  it("splits a qty-2 choice part between two drinks", () => {
    const parts = dealPartsWithPicks(family, [
      { part: 1, productId: "cola", qty: 1 },
      { part: 1, productId: "fizz", qty: 1 },
    ]);
    expect(parts?.slice(1)).toEqual([
      { productId: "cola", label: "Cola Next 350ml", qty: 1, choiceOf: "Chilled Drink" },
      { productId: "fizz", label: "Fizzup 350ml", qty: 1, choiceOf: "Chilled Drink" },
    ]);
  });

  it("checks picks: options only, whole parts, sorted and merged", () => {
    expect(checkDealPicks(deal, [{ part: 1, productId: "pepsi", qty: 1 }])).toEqual({ ok: false, error: "bad_pick" });
    expect(checkDealPicks(deal, [{ part: 0, productId: "zinger", qty: 1 }])).toEqual({ ok: false, error: "bad_pick" });
    expect(checkDealPicks(deal, [{ part: 1, productId: "cola", qty: 2 }])).toEqual({ ok: false, error: "bad_pick" });
    expect(checkDealPicks(deal, [{ part: 1, productId: "cola", qty: 0 }])).toEqual({ ok: false, error: "bad_pick" });
    expect(checkDealPicks(deal, [])).toEqual({ ok: false, error: "missing_pick" });
    expect(checkDealPicks(deal, [], { allowMissing: true })).toEqual({ ok: true, picks: [] });
    expect(checkDealPicks(family, [{ part: 1, productId: "cola", qty: 1 }], { allowMissing: true })).toEqual({
      ok: false,
      error: "missing_pick",
    });
    expect(
      checkDealPicks(family, [
        { part: 1, productId: "fizz", qty: 1 },
        { part: 1, productId: "cola", qty: 1 },
      ]),
    ).toEqual({
      ok: true,
      picks: [
        { part: 1, productId: "cola", qty: 1 },
        { part: 1, productId: "fizz", qty: 1 },
      ],
    });
    expect(
      checkDealPicks(family, [
        { part: 1, productId: "fizz", qty: 1 },
        { part: 1, productId: "fizz", qty: 1 },
      ]),
    ).toEqual({ ok: true, picks: [{ part: 1, productId: "fizz", qty: 2 }] });
  });

  it("same deal with other picks is its own cart line; same picks merge", () => {
    let c = addToCart([], deal, 1, undefined, [{ part: 1, productId: "cola", qty: 1 }]);
    c = addToCart(c, deal, 1, undefined, [{ part: 1, productId: "fizz", qty: 1 }]);
    c = addToCart(c, deal, 2, undefined, [{ part: 1, productId: "cola", qty: 1 }]);
    expect(c).toHaveLength(2);
    expect(c[0].qty).toBe(3);
    expect(c[0].key).toBe(dealLineKey("zinger-deal", undefined, [{ part: 1, productId: "cola", qty: 1 }]));
    expect(c[1].parts?.[1]).toMatchObject({ productId: "fizz", choiceOf: "Chilled Drink" });
    // No picks: the plain key, as before.
    expect(addToCart([], deal, 1)[0].key).toBe("zinger-deal");
    expect(() => addToCart([], deal, 1, undefined, [{ part: 1, productId: "pepsi", qty: 1 }])).toThrow();
  });

  it("picks survive the order write and read back", () => {
    const [item] = toOrderItems(addToCart([], family, 1, undefined, [{ part: 1, productId: "water", qty: 2 }]));
    expect(item.changed).toBe(false);
    const back = cleanParts(JSON.parse(JSON.stringify(item.parts)));
    expect(back[1]).toEqual({ productId: "water", label: "Water Bottle (330 ml)", qty: 2, choiceOf: "Chilled Drink" });
    expect(picksFromParts(family, back)).toEqual([{ part: 1, productId: "water", qty: 2 }]);
    expect(unpickedChoices(family, back)).toEqual([]);
    expect(unpickedChoices(family, dealParts(family)).map((g) => g.label)).toEqual(["Chilled Drink"]);
  });

  it("web orders: picks priced like the POS, bad picks refused, missing allowed", () => {
    const menu = [deal, cola, fizz, water];
    const ok = priceWebOrder(
      [
        { productId: "zinger-deal", qty: 1, picks: [{ part: 1, productId: "fizz", qty: 1 }] },
        { productId: "zinger-deal", qty: 1, picks: [{ part: 1, productId: "cola", qty: 1 }] },
        { productId: "zinger-deal", qty: 1, picks: [{ part: 1, productId: "fizz", qty: 1 }], note: "no ice" },
      ],
      menu,
      0,
    );
    expect(ok.ok).toBe(true);
    if (!ok.ok) return;
    expect(ok.value.lines).toHaveLength(2);
    expect(ok.value.lines[0]).toMatchObject({ qty: 2, note: "no ice" });
    expect(ok.value.lines[0].parts?.[1]).toMatchObject({ productId: "fizz" });
    expect(ok.value.subtotal).toBe(1950);

    expect(priceWebOrder([{ productId: "zinger-deal", qty: 1, picks: [{ part: 1, productId: "zinger", qty: 1 }] }], menu, 0)).toEqual({
      ok: false,
      error: { code: "bad_choice", productId: "zinger-deal" },
    });
    // A pick that is hidden on the menu now.
    expect(
      priceWebOrder([{ productId: "zinger-deal", qty: 1, picks: [{ part: 1, productId: "fizz", qty: 1 }] }], [deal, cola, { ...fizz, isActive: false }], 0),
    ).toEqual({ ok: false, error: { code: "bad_choice", productId: "zinger-deal" } });
    // An older page sends no picks: sold as "Chilled Drink", the counter picks it.
    const old = priceWebOrder([{ productId: "zinger-deal", qty: 1 }], menu, 0);
    expect(old.ok && old.value.lines[0].parts?.[1]).toEqual({ label: "Chilled Drink", qty: 1 });
  });
});

describe("deal choices — saved lines", () => {
  const twin: Product = {
    ...deal,
    id: "twin",
    dealItems: [
      { productId: "zinger", label: "Zinger Burger", qty: 2 },
      { label: "Chilled Drink", qty: 1, choices: options },
      { label: "Chilled Drink", qty: 1, choices: options },
    ],
  };

  it("two choice parts with the same name fill in order", () => {
    const picks = [
      { part: 1, productId: "cola", qty: 1 },
      { part: 2, productId: "fizz", qty: 1 },
    ];
    const parts = dealPartsWithPicks(twin, picks);
    expect(picksFromParts(twin, parts)).toEqual(picks);
    expect(unpickedChoices(twin, parts)).toEqual([]);
    const both = dealPartsWithPicks(twin, [
      { part: 1, productId: "cola", qty: 1 },
      { part: 2, productId: "cola", qty: 1 },
    ]);
    expect(unpickedChoices(twin, both)).toEqual([]);
  });

  it("a part whose option left the deal is asked again; the others stay", () => {
    const two: Product = {
      ...deal,
      id: "two",
      dealItems: [
        { label: "Drinks", qty: 2, choices: options },
        { label: "Side", qty: 1, choices: [{ productId: "f1", label: "F1" }, { productId: "f2", label: "F2" }] },
      ],
    };
    const parts = dealPartsWithPicks(two, [
      { part: 0, productId: "cola", qty: 1 },
      { part: 0, productId: "water", qty: 1 },
      { part: 1, productId: "f1", qty: 1 },
    ]);
    const now = { ...two, dealItems: [{ ...two.dealItems[0], choices: options.slice(0, 2) }, two.dealItems[1]] };
    expect(picksFromParts(now, parts)).toEqual([{ part: 1, productId: "f1", qty: 1 }]);
    expect(unpickedChoices(now, parts).map((g) => g.label)).toEqual(["Drinks"]);
  });

  it("swapping a pick keeps the rest of the line as sold", () => {
    // Sold as Burger + Fries + an unpicked drink; the menu deal changed since.
    const sold = [
      { productId: "zinger", label: "Zinger Burger", qty: 1 },
      { label: "Fries", qty: 1, noStock: true },
      { label: "Chilled Drink", qty: 1 },
    ];
    const menuNow: Product = { ...deal, dealItems: [{ productId: "nuggets", label: "Nuggets", qty: 1 }, deal.dealItems[1]] };
    expect(swapPicksInParts(menuNow, sold, [{ part: 1, productId: "fizz", qty: 1 }])).toEqual([
      { productId: "zinger", label: "Zinger Burger", qty: 1 },
      { label: "Fries", qty: 1, noStock: true },
      { productId: "fizz", label: "Fizzup 350ml", qty: 1, choiceOf: "Chilled Drink" },
    ]);
    // Changing Fizzup → Water in place.
    const picked = swapPicksInParts(menuNow, sold, [{ part: 1, productId: "fizz", qty: 1 }]);
    expect(swapPicksInParts(menuNow, picked, [{ part: 1, productId: "water", qty: 1 }])[2]).toMatchObject({ productId: "water" });
  });

  it("a choice renamed since: the new pick replaces the old one (not two drinks)", () => {
    const sold = dealPartsWithPicks(deal, [{ part: 1, productId: "cola", qty: 1 }])!;
    const renamed: Product = {
      ...deal,
      dealItems: deal.dealItems.map((d) => (d.choices ? { ...d, label: "Cold Drink" } : d)),
    };
    expect(unpickedChoices(renamed, sold).map((g) => g.label)).toEqual(["Cold Drink"]);
    expect(swapPicksInParts(renamed, sold, [{ part: 1, productId: "fizz", qty: 1 }])).toEqual([
      { productId: "zinger", label: "Zinger Burger", qty: 1 },
      { productId: "fizz", label: "Fizzup 350ml", qty: 1, choiceOf: "Cold Drink" },
      { label: "Fries", qty: 1, noStock: true },
    ]);
  });
});
