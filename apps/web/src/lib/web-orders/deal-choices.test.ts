/**
 * Deal choices on the website: the picking plan, the web basket's line
 * identity with picks, and pricing a basket whose picks went stale.
 * Run: (cd apps/web && npx tsx --test src/lib/web-orders/deal-choices.test.ts)
 */
import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import type { Product } from "@bravobites/domain";
import {
  addCartLine,
  cartLinesOf,
  cartProductQty,
  cartQty,
  cleanItems,
  clearCart,
  clearCartPicks,
  lineKey,
  normPicks,
  priceCart,
  removeCartSize,
  repickCartLine,
  setCartNote,
  setCartQty,
  type WebCartItem,
} from "./cart";
import {
  dealChoicePlan,
  dealItemText,
  firstMissing,
  lineMissing,
  menuById,
  setPickQty,
  slotsOf,
  startPicks,
  withSlots,
} from "./deal-choices";

/* A tiny localStorage, so the cart actions run in node (the cart is read once, then kept). */
const store = new Map<string, string>();
(globalThis as { localStorage?: unknown }).localStorage = {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => void store.set(k, v),
  removeItem: (k: string) => void store.delete(k),
};
/* …and a sessionStorage: the basket lives there (this visit only). */
const session = new Map<string, string>();
(globalThis as { sessionStorage?: unknown }).sessionStorage = {
  getItem: (k: string) => session.get(k) ?? null,
  setItem: (k: string, v: string) => void session.set(k, v),
  removeItem: (k: string) => void session.delete(k),
};
const stored = (): WebCartItem[] =>
  (JSON.parse(session.get("bravobites.web-basket.v2") ?? "{}") as { items?: WebCartItem[] }).items ?? [];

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
const menu = [zinger, cola, fizz, water, deal, family];
const pick = (productId: string, qty = 1, part = 1) => ({ part, productId, qty });

describe("dealChoicePlan", () => {
  it("asks when two or more options are on the menu", () => {
    const plan = dealChoicePlan(deal, menuById(menu));
    assert.equal(plan.ask.length, 1);
    assert.deepEqual(plan.auto, []);
  });

  it("picks the only option left without asking; none left → unpicked", () => {
    const one = dealChoicePlan(deal, menuById([zinger, water, deal]));
    assert.equal(one.ask.length, 0);
    assert.deepEqual(one.auto, [{ part: 1, productId: "water", qty: 1 }]);
    const none = dealChoicePlan(deal, menuById([zinger, deal]));
    assert.equal(none.ask.length, 0);
    assert.deepEqual(none.auto, []);
    assert.equal(none.groups[0].options.length, 0);
  });

  it("drops an option whose size is gone", () => {
    const sized: Product = { ...base, id: "soft", name: "Soft Drink", type: "sized", basePrice: 0, variations: [{ id: "500", label: "500ml", price: 100 }] };
    const d: Product = {
      ...deal,
      dealItems: [{ label: "Drink", qty: 1, choices: [{ productId: "soft", variationId: "500", label: "500ml" }, { productId: "soft", variationId: "1l", label: "1 Litre" }] }],
    };
    assert.deepEqual(dealChoicePlan(d, menuById([sized, d])).auto, [{ part: 0, productId: "soft", variationId: "500", qty: 1 }]);
  });

  it("start picks keep what still fits; missing until each group is full", () => {
    const plan = dealChoicePlan(family, menuById(menu));
    assert.deepEqual(startPicks(plan, [pick("cola"), pick("gone")]), [pick("cola")]);
    let picks = startPicks(plan, undefined);
    assert.equal(firstMissing(plan, picks)?.label, "Chilled Drink");
    picks = setPickQty(picks, 1, options[0], 1);
    assert.ok(firstMissing(plan, picks));
    picks = setPickQty(picks, 1, options[1], 1);
    assert.equal(firstMissing(plan, picks), null);
    assert.deepEqual(lineMissing(plan, picks), []);
    // One-item group: a tap replaces the pick.
    const single = dealChoicePlan(deal, menuById(menu));
    const p1 = withSlots([pick("cola")], single.ask[0]!, [options[2]!]);
    assert.deepEqual(p1, [pick("water")]);
  });
});

describe("menu text", () => {
  it("names a choice part by its name only (no options in brackets)", () => {
    assert.equal(dealItemText(deal.dealItems[1]), "Chilled Drink");
    assert.equal(dealItemText(family.dealItems[0]), "2× Zinger Burger");
  });
});

describe("web basket lines with picks", () => {
  beforeEach(() => clearCart());

  it("same deal, other drink → its own line; same picks in any order → one line", () => {
    addCartLine({ productId: deal.id, picks: [pick("cola")] });
    addCartLine({ productId: deal.id, picks: [pick("fizz")] });
    addCartLine({ productId: deal.id, picks: [pick("cola")] });
    assert.equal(cartLinesOf(stored(), deal.id).length, 2);
    assert.equal(cartQty(stored(), deal.id, undefined, [pick("cola")]), 2);
    assert.equal(cartQty(stored(), deal.id), 0);
    assert.equal(cartProductQty(stored(), deal.id), 3);
    addCartLine({ productId: family.id, picks: [pick("fizz"), pick("cola")] });
    addCartLine({ productId: family.id, picks: [pick("cola"), pick("fizz")] });
    assert.equal(cartQty(stored(), family.id, undefined, [pick("fizz"), pick("cola")]), 2);
    assert.equal(lineKey({ productId: "d", picks: [pick("a"), pick("a")] }), lineKey({ productId: "d", picks: [pick("a", 2)] }));
  });

  it("one size gone removes only that size's lines", () => {
    setCartQty("pizza", "s", 1);
    setCartQty("pizza", "l", 2);
    setCartQty(zinger.id, undefined, 1);
    removeCartSize("pizza", "s");
    assert.deepEqual(stored(), [
      { productId: "pizza", variationId: "l", qty: 2 },
      { productId: zinger.id, qty: 1 },
    ]);
  });

  it("qty, note and remove touch only that line", () => {
    setCartQty(deal.id, undefined, 2, [pick("cola")]);
    setCartQty(deal.id, undefined, 1, [pick("fizz")]);
    setCartNote(deal.id, undefined, "No ice", [pick("fizz")]);
    setCartQty(deal.id, undefined, 0, [pick("cola")]);
    assert.deepEqual(stored(), [{ productId: deal.id, qty: 1, picks: [pick("fizz")], note: "No ice" }]);
  });

  it("Change re-keys the line and merges with an identical one", () => {
    setCartQty(deal.id, undefined, 2, [pick("cola")]);
    setCartQty(deal.id, undefined, 3, [pick("fizz")]);
    repickCartLine({ productId: deal.id, picks: [pick("cola")] }, [pick("water")]);
    assert.deepEqual(
      stored().map((i) => [i.picks?.[0].productId, i.qty]),
      [
        ["water", 2],
        ["fizz", 3],
      ],
    );
    repickCartLine({ productId: deal.id, picks: [pick("water")] }, [pick("fizz")]);
    assert.deepEqual(stored(), [{ productId: deal.id, qty: 5, picks: [pick("fizz")] }]);
  });

  it("clearing a product's picks keeps the deal, unpicked", () => {
    setCartQty(deal.id, undefined, 1, [pick("cola")]);
    setCartQty(deal.id, undefined, 2, [pick("fizz")]);
    clearCartPicks(deal.id);
    assert.deepEqual(stored(), [{ productId: deal.id, qty: 3 }]);
  });
});

describe("stored cart", () => {
  it("keeps old carts (no picks) and well-shaped picks; odd picks → none", () => {
    const items = cleanItems([
      { productId: "p1", qty: 2 },
      { productId: deal.id, qty: 1, picks: [{ part: 1, productId: "fizz", qty: 1 }] },
      { productId: family.id, qty: 1, picks: [{ part: "1", productId: "fizz", qty: 1 }] },
      { productId: "zinger", qty: 1, picks: Array.from({ length: 21 }, () => pick("cola")) },
    ]);
    assert.deepEqual(items, [
      { productId: "p1", qty: 2 },
      { productId: deal.id, qty: 1, picks: [pick("fizz")] },
      { productId: family.id, qty: 1 },
      { productId: "zinger", qty: 1 },
    ]);
  });

  it("the same line twice becomes one", () => {
    const items = cleanItems([
      { productId: deal.id, qty: 1, picks: [pick("cola")] },
      { productId: deal.id, qty: 2, picks: [pick("cola")] },
    ]);
    assert.deepEqual(items, [{ productId: deal.id, qty: 3, picks: [pick("cola")] }]);
  });
});

describe("priceCart with picks", () => {
  it("prices picked lines apart and shows the pick in the parts", () => {
    const priced = priceCart(
      [
        { productId: deal.id, qty: 1, picks: [pick("cola")] },
        { productId: deal.id, qty: 2, picks: [pick("fizz")] },
      ],
      menu,
      0,
    );
    assert.equal(priced.lines.length, 2);
    assert.equal(priced.total, 1950);
    assert.equal(priced.lines[1].parts?.find((p) => p.choiceOf)?.label, "Fizzup 350ml");
    assert.equal(priced.refOf.get(priced.lines[1].key)?.qty, 2);
  });

  it("a pick gone from the menu is dropped (line unpicked), not the whole basket", () => {
    const items: WebCartItem[] = [
      { productId: deal.id, qty: 1, picks: [pick("fizz")] },
      { productId: zinger.id, qty: 1 },
    ];
    const priced = priceCart(items, menu.filter((p) => p.id !== "fizz"), 0);
    assert.equal(priced.lines.length, 2);
    assert.equal(priced.items[0].picks, undefined);
    // Still finds the stored line (to change / remove it).
    assert.equal(priced.refOf.get(priced.lines[0].key), items[0]);
  });

  it("a picked size that is gone drops the pick, not the whole basket", () => {
    const soft: Product = { ...base, id: "soft", name: "Cola", type: "sized", basePrice: 0, variations: [{ id: "1l", label: "1 Litre", price: 150 }] };
    const d: Product = {
      ...deal,
      dealItems: [{ label: "Drink", qty: 1, choices: [{ productId: "soft", variationId: "500", label: "Cola 500ml" }, { productId: "soft", variationId: "1l", label: "Cola 1 Litre" }] }],
    };
    const items: WebCartItem[] = [
      { productId: zinger.id, qty: 2 },
      { productId: d.id, qty: 1, picks: [{ part: 0, productId: "soft", variationId: "500", qty: 1 }] },
    ];
    const priced = priceCart(items, [zinger, soft, d], 0);
    assert.equal(priced.lines.length, 2);
    assert.equal(priced.count, 3);
    assert.equal(priced.items[1].picks, undefined);
    assert.equal(priced.total, 1650);
  });

  it("a line the menu still can't price is left out, the rest stays", () => {
    const items: WebCartItem[] = [
      { productId: zinger.id, qty: 1 },
      { productId: cola.id, qty: 1.5 },
    ];
    const priced = priceCart(items, menu, 0);
    assert.equal(priced.lines.length, 1);
    assert.equal(priced.items[0].productId, zinger.id);
    assert.equal(priced.refOf.size, 1);
    assert.equal(priced.total, 500);
  });

  it("normPicks orders and merges", () => {
    assert.deepEqual(normPicks([pick("fizz"), pick("cola"), pick("cola"), { part: 0, productId: "x", qty: 0 }]), [pick("cola", 2), pick("fizz")]);
  });
});

describe("one pick per piece", () => {
  const two: Product = { ...deal, id: "two", dealItems: [{ label: "Chilled Drinks", qty: 2, choices: options }] };
  const [g] = dealChoicePlan(two, menuById([cola, fizz, water])).ask;
  it("two drinks are two questions; the same one twice is one pick of 2", () => {
    assert.deepEqual(slotsOf([], g!), [null, null]);
    const mixed = withSlots([], g!, [options[1]!, options[0]!]);
    assert.deepEqual(mixed.map((p) => [p.productId, p.qty]), [["cola", 1], ["fizz", 1]]);
    const same = withSlots(mixed, g!, [options[1]!, options[1]!]);
    assert.deepEqual(same.map((p) => [p.productId, p.qty]), [["fizz", 2]]);
    assert.deepEqual(slotsOf(same, g!).map((o) => o?.productId), ["fizz", "fizz"]);
  });
  it("one of two picked: the deal is still to finish", () => {
    const half = withSlots([], g!, [options[2]!, null]);
    assert.equal(firstMissing(dealChoicePlan(two, menuById([cola, fizz, water])), half)?.label, "Chilled Drinks");
    assert.deepEqual(slotsOf(half, g!).map((o) => o?.productId ?? null), ["water", null]);
  });
});

describe("the basket is this visit's", () => {
  it("is never kept in localStorage, and carries when it was last open", () => {
    clearCart();
    addCartLine({ productId: deal.id, picks: [pick("cola")] });
    assert.equal([...store.keys()].some((k) => k.includes("cart") || k.includes("basket")), false);
    const saved = JSON.parse(session.get("bravobites.web-basket.v2")!) as { at: number };
    assert.ok(Math.abs(Date.now() - saved.at) < 5_000);
    clearCart();
    assert.equal(session.has("bravobites.web-basket.v2"), false);
  });
});
