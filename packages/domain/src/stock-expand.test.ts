import { describe, expect, it } from "vitest";
import { dealLinePieces, dealParts, dealPartsWithPicks } from "./cart";
import { stockKey } from "./inventory";
import {
  cleanPartStockUse,
  cleanStockUse,
  expandItemsForStock,
  partUseOf,
  recipeFor,
  recipesAsOf,
  stockRecipeId,
  stockRecipeMap,
  stockUseOf,
  withEditStockUse,
  withStockUse,
} from "./stock-expand";
import {
  CUSTOM_DEAL_ID,
  type InventoryItem,
  type OrderItem,
  type Product,
  type StockRecipe,
  type StockRecipeLine,
  type StockUnit,
} from "./types";

/* ── Fixtures ─────────────────────────────────────────────────────────── */

const productBase = {
  branchId: "main",
  categoryId: "x",
  basePrice: 100,
  variations: [],
  dealItems: [],
  imageUrl: "",
  compareAtPrice: null,
  isActive: true,
  sortOrder: 1,
} satisfies Partial<Product>;

const wings: Product = { ...productBase, id: "wings", name: "Wings (6 pcs)", type: "simple" };
const zinger: Product = { ...productBase, id: "zinger", name: "Classic Zinger", type: "simple" };
const bun: Product = { ...productBase, id: "bun", name: "Burger Bun", type: "simple" };
const fillet: Product = { ...productBase, id: "fillet", name: "Zinger Fillet", type: "simple" };
const nuggets: Product = {
  ...productBase,
  id: "nuggets",
  name: "Nuggets",
  type: "sized",
  variations: [
    { id: "n6", label: "6 pcs", price: 450 },
    { id: "n12", label: "12 pcs", price: 900 },
  ],
};
const drink: Product = {
  ...productBase,
  id: "drink",
  name: "Soft Drink",
  type: "sized",
  variations: [
    { id: "can", label: "Tin Can", price: 150 },
    { id: "big", label: "1.5 Litre", price: 300 },
  ],
};
const wingsDeal: Product = {
  ...productBase,
  id: "wdeal",
  name: "Wings Deal",
  type: "bundle",
  basePrice: 900,
  dealItems: [
    { productId: "wings", label: "4 Crispy Wings", ...dealLinePieces(4, 6) },
    {
      label: "Chilled Drink",
      qty: 1,
      choices: [
        { productId: "drink", variationId: "can", label: "Tin Can" },
        { productId: "drink", variationId: "big", label: "1.5 Litre" },
      ],
    },
  ],
};
const products = [wings, zinger, bun, fillet, nuggets, drink, wingsDeal];

function row(
  productId: string,
  opts: { variationId?: string; variationLabel?: string; unit?: StockUnit; name?: string } = {},
): InventoryItem {
  return {
    id: ["main", productId, opts.variationId].filter(Boolean).join("__"),
    branchId: "main",
    productId,
    productName: opts.name ?? products.find((p) => p.id === productId)?.name ?? productId,
    ...(opts.variationId ? { variationId: opts.variationId, variationLabel: opts.variationLabel ?? "" } : {}),
    currentStock: 100,
    lowStockThreshold: 5,
    unit: opts.unit ?? "pcs",
    lastUpdated: "2026-12-01T00:00:00.000Z",
  };
}

function invMap(...rows: InventoryItem[]): Map<string, InventoryItem> {
  return new Map(rows.map((r) => [stockKey(r.productId, r.variationId), r]));
}

function line(productId: string, qty = 1, extra: Partial<OrderItem> = {}): OrderItem {
  const p = products.find((x) => x.id === productId);
  return { productId, productName: p?.name ?? productId, unitPrice: 100, qty, lineTotal: 100 * qty, ...extra };
}

function recipe(productId: string, lines: Omit<StockRecipeLine, "name">[], variationId?: string): StockRecipe {
  return {
    id: stockRecipeId(productId, variationId),
    productId,
    ...(variationId ? { variationId } : {}),
    productName: productId,
    lines: lines.map((l) => ({ ...l, name: l.productId })),
    updatedAt: "2026-12-01T00:00:00.000Z",
    updatedBy: "owner1",
    updatedByName: "Owner",
  };
}

/** Expanded lines as { "row id": qty } — what the movements would take. */
function taken(items: OrderItem[], inv: Map<string, InventoryItem>, recipes?: StockRecipe[]): Record<string, number> {
  const lines = expandItemsForStock(items, products, inv, recipes ? stockRecipeMap(recipes) : undefined);
  const out: Record<string, number> = {};
  for (const l of lines) out[stockKey(l.productId, l.variationId)] = l.qty;
  return out;
}

/* ── Auto: today's behaviour, no recipes ──────────────────────────────── */

describe("expandItemsForStock — Auto (no recipe)", () => {
  it("a pack item takes its pieces from a pcs row, one from a pack row", () => {
    expect(taken([line("wings")], invMap(row("wings")))).toEqual({ wings: 6 });
    expect(taken([line("wings", 2)], invMap(row("wings", { unit: "pack" })))).toEqual({ wings: 2 });
  });

  it("a sized line takes its own size's row, else the all-sizes row", () => {
    const sold = line("nuggets", 1, { variationId: "n12", variationLabel: "12 pcs" });
    expect(taken([sold], invMap(row("nuggets")))).toEqual({ nuggets: 12 });
    expect(
      taken([sold], invMap(row("nuggets"), row("nuggets", { variationId: "n12", variationLabel: "12 pcs", unit: "pack" }))),
    ).toEqual({ "nuggets::n12": 1 });
  });

  it("a deal part in pieces: pcs stock takes the pieces × deal qty, pack stock one pack", () => {
    const parts = dealParts(wingsDeal)!;
    const sold = line("wdeal", 2, { parts: parts.slice(0, 1), changed: false });
    expect(taken([sold], invMap(row("wings")))).toEqual({ wings: 8 });
    expect(taken([sold], invMap(row("wings", { unit: "pack" })))).toEqual({ wings: 2 });
  });

  it("a custom deal moves its loose pieces exactly", () => {
    const sold = line(CUSTOM_DEAL_ID, 1, {
      productName: "Custom deal",
      parts: [{ productId: "nuggets", variationId: "n6", label: "Nuggets (2 pcs)", qty: 1, pieces: 2, pack: 6 }],
      changed: true,
    });
    expect(taken([sold], invMap(row("nuggets")))).toEqual({ nuggets: 2 });
  });

  it("an old order without parts uses the menu deal's items; picks by name / size text", () => {
    // Unpicked "Chilled Drink" matches no name; the wings part still moves.
    expect(taken([line("wdeal")], invMap(row("wings"), row("drink", { variationId: "can", variationLabel: "Tin Can" })))).toEqual({
      wings: 4,
    });
    // A part whose text names a stocked size ("1.5 Litre Bottle").
    const sold = line(CUSTOM_DEAL_ID, 1, { parts: [{ label: "1.5 Litre Bottle", qty: 1 }], changed: true });
    expect(taken([sold], invMap(row("drink", { variationId: "big", variationLabel: "1.5 Litre", unit: "bottle" })))).toEqual({
      "drink::big": 1,
    });
  });

  it("matches a part by product name, the pack name and the bare name", () => {
    const sold = line(CUSTOM_DEAL_ID, 1, {
      parts: [{ label: "Nuggets (3 pcs)", qty: 1, pieces: 3, pack: 6 }],
      changed: true,
    });
    expect(taken([sold], invMap(row("nuggets")))).toEqual({ nuggets: 3 });
  });

  it("a deal with no matched part falls back to its own row", () => {
    const sold = line("wdeal", 3, { parts: [{ label: "Something", qty: 1 }], changed: false });
    expect(taken([sold], invMap(row("wdeal", { unit: "plate" })))).toEqual({ wdeal: 3 });
  });

  it("skips noStock / removed parts and lines without a row", () => {
    const sold = line("wdeal", 1, {
      parts: [
        { productId: "wings", label: "Wings (6 pcs)", qty: 1, noStock: true },
        { productId: "drink", variationId: "can", label: "Tin Can", qty: 0 },
      ],
      changed: true,
    });
    expect(taken([sold], invMap(row("wings"), row("drink", { variationId: "can", variationLabel: "Tin Can" })))).toEqual({});
    expect(taken([line("zinger")], invMap(row("wings")))).toEqual({});
  });

  it("merges lines that hit the same row (one movement per row)", () => {
    const deal = line("wdeal", 1, { parts: [{ productId: "wings", label: "Wings (6 pcs)", qty: 1 }], changed: true });
    const lines = expandItemsForStock([line("wings", 2), deal], products, invMap(row("wings")));
    expect(lines).toEqual([
      { productId: "wings", productName: "Wings (6 pcs)", qty: 18, unitPrice: 0, lineTotal: 0 },
    ]);
  });

  it("names the inventory row (product + size), not the sold item", () => {
    const sold = line("wdeal", 1, { parts: [{ productId: "drink", variationId: "can", label: "Tin Can", qty: 2 }], changed: true });
    const lines = expandItemsForStock([sold], products, invMap(row("drink", { variationId: "can", variationLabel: "Tin Can" })));
    expect(lines).toEqual([
      {
        productId: "drink",
        variationId: "can",
        variationLabel: "Tin Can",
        productName: "Soft Drink",
        qty: 2,
        unitPrice: 0,
        lineTotal: 0,
      },
    ]);
  });
});

/* ── Recipes ──────────────────────────────────────────────────────────── */

describe("expandItemsForStock — recipes", () => {
  const rows = invMap(
    row("wings"),
    row("bun"),
    row("fillet"),
    row("zinger", { unit: "plate" }),
    row("nuggets"),
    row("drink", { variationId: "can", variationLabel: "Tin Can", unit: "can" }),
    row("drink", { variationId: "big", variationLabel: "1.5 Litre", unit: "bottle" }),
  );

  it("a simple item takes its recipe × qty instead of its own row", () => {
    const r = recipe("zinger", [
      { productId: "bun", qty: 1 },
      { productId: "fillet", qty: 2 },
    ]);
    expect(taken([line("zinger", 3)], rows, [r])).toEqual({ bun: 3, fillet: 6 });
    // Without it: its own row, as before.
    expect(taken([line("zinger", 3)], rows)).toEqual({ zinger: 3 });
  });

  it("a sized item: the size's recipe, else the all-sizes one, else Auto", () => {
    const n12 = line("nuggets", 1, { variationId: "n12", variationLabel: "12 pcs" });
    const n6 = line("nuggets", 1, { variationId: "n6", variationLabel: "6 pcs" });
    const perSize = recipe("nuggets", [{ productId: "nuggets", qty: 10 }], "n12");
    expect(taken([n12], rows, [perSize])).toEqual({ nuggets: 10 });
    expect(taken([n6], rows, [perSize])).toEqual({ nuggets: 6 }); // Auto
    const allSizes = recipe("nuggets", [{ productId: "wings", qty: 1 }]);
    expect(taken([n6], rows, [perSize, allSizes])).toEqual({ wings: 1 });
    expect(taken([n12], rows, [perSize, allSizes])).toEqual({ nuggets: 10 });
  });

  it("a deal recipe replaces its parts; the drink picked is still taken", () => {
    const parts = dealPartsWithPicks(wingsDeal, [{ part: 1, productId: "drink", variationId: "big", qty: 1 }])!;
    const sold = line("wdeal", 2, { parts, changed: false });
    const r = recipe("wdeal", [
      { productId: "wings", qty: 4 },
      { productId: "nuggets", qty: 6 },
    ]);
    expect(taken([sold], rows, [r])).toEqual({ wings: 8, nuggets: 12, "drink::big": 2 });
    // Auto: the parts (4 wings each) + the pick.
    expect(taken([sold], rows)).toEqual({ wings: 8, "drink::big": 2 });
  });

  it("a deal changed at the counter ignores the deal's recipe", () => {
    const sold = line("wdeal", 1, {
      parts: [{ productId: "wings", label: "Wings (2 pcs)", qty: 1, pieces: 2, pack: 6 }],
      changed: true,
    });
    const r = recipe("wdeal", [{ productId: "nuggets", qty: 6 }]);
    expect(taken([sold], rows, [r])).toEqual({ wings: 2 });
  });

  it("a custom deal never uses a recipe of its own", () => {
    const sold = line(CUSTOM_DEAL_ID, 1, {
      parts: [{ productId: "nuggets", label: "Nuggets (2 pcs)", qty: 1, pieces: 2, pack: 6 }],
      changed: true,
    });
    const r = recipe(CUSTOM_DEAL_ID, [{ productId: "bun", qty: 9 }]);
    expect(taken([sold], rows, [r])).toEqual({ nuggets: 2 });
  });

  it("an empty recipe takes nothing (no own-row fallback either)", () => {
    expect(taken([line("zinger")], rows, [recipe("zinger", [])])).toEqual({});
    const sold = line("wdeal", 1, { parts: dealParts(wingsDeal)!.slice(0, 1), changed: false });
    expect(taken([sold], rows, [recipe("wdeal", [])])).toEqual({});
  });

  it("a whole deal part with its own recipe uses it × part qty; loose pieces keep the pieces logic", () => {
    const wingsRule = recipe("wings", [{ productId: "wings", qty: 5 }]);
    const whole = line(CUSTOM_DEAL_ID, 2, {
      parts: [{ productId: "wings", label: "Wings (6 pcs)", qty: 3 }],
      changed: true,
    });
    expect(taken([whole], rows, [wingsRule])).toEqual({ wings: 30 });
    const loose = line(CUSTOM_DEAL_ID, 1, {
      parts: [{ productId: "wings", label: "Wings (4 pcs)", qty: 1, pieces: 4, pack: 6 }],
      changed: true,
    });
    expect(taken([loose], rows, [wingsRule])).toEqual({ wings: 4 });
  });

  it("recipe rows not stocked here are skipped", () => {
    const r = recipe("zinger", [
      { productId: "bun", qty: 1 },
      { productId: "lettuce", qty: 1 },
    ]);
    expect(taken([line("zinger")], rows, [r])).toEqual({ bun: 1 });
  });

  it("merges two lines that hit the same row", () => {
    const zr = recipe("zinger", [{ productId: "bun", qty: 1 }]);
    const br = recipe("bun", [{ productId: "bun", qty: 2 }]);
    const lines = expandItemsForStock([line("zinger", 2), line("bun", 3)], products, rows, stockRecipeMap([zr, br]));
    expect(lines).toEqual([{ productId: "bun", productName: "Burger Bun", qty: 8, unitPrice: 0, lineTotal: 0 }]);
  });
});

/* ── stockUse snapshot ────────────────────────────────────────────────── */

describe("stockUse — the recipe copied onto the sale", () => {
  const rows = invMap(row("bun"), row("fillet"), row("zinger", { unit: "plate" }), row("wings"), row("drink", { variationId: "can", variationLabel: "Tin Can", unit: "can" }));
  const old = recipe("zinger", [{ productId: "bun", qty: 1 }]);
  const newer = recipe("zinger", [{ productId: "fillet", qty: 3 }]);

  it("withStockUse copies the recipe on, per unit", () => {
    const [item] = withStockUse([line("zinger", 2)], stockRecipeMap([old]));
    expect(item!.stockUse).toEqual([{ productId: "bun", qty: 1 }]);
    expect(item!.qty).toBe(2);
  });

  it("the snapshot wins over a newer recipe", () => {
    const [item] = withStockUse([line("zinger", 2)], stockRecipeMap([old]));
    expect(taken([item!], rows, [newer])).toEqual({ bun: 2 });
    expect(taken([line("zinger", 2)], rows, [newer])).toEqual({ fillet: 6 });
  });

  it("never changes a line that already has one", () => {
    const sold = line("zinger", 1, { stockUse: [{ productId: "bun", qty: 1 }] });
    const [item] = withStockUse([sold], stockRecipeMap([newer]));
    expect(item).toBe(sold);
  });

  it("an empty recipe gives stockUse [] — takes nothing", () => {
    const [item] = withStockUse([line("zinger")], stockRecipeMap([recipe("zinger", [])]));
    expect(item!.stockUse).toEqual([]);
    expect(taken([item!], rows)).toEqual({});
  });

  it("leaves Auto lines, changed and custom deals alone; no recipes → same list", () => {
    const items = [
      line("wings"),
      line("wdeal", 1, { parts: [{ productId: "wings", label: "Wings (6 pcs)", qty: 1 }], changed: true }),
      line(CUSTOM_DEAL_ID, 1, { parts: [{ label: "x", qty: 1 }], changed: true }),
    ];
    const recipes = stockRecipeMap([recipe("wdeal", [{ productId: "bun", qty: 1 }]), recipe(CUSTOM_DEAL_ID, [])]);
    const out = withStockUse(items, recipes);
    expect(out.map((i) => i.stockUse)).toEqual([undefined, undefined, undefined]);
    expect(withStockUse(items, new Map())).toBe(items);
    expect(withStockUse(items, undefined)).toBe(items);
  });

  it("a deal's snapshot leaves the pick to the parts", () => {
    const parts = dealPartsWithPicks(wingsDeal, [{ part: 1, productId: "drink", variationId: "can", qty: 1 }])!;
    const [item] = withStockUse([line("wdeal", 1, { parts, changed: false })], stockRecipeMap([recipe("wdeal", [{ productId: "wings", qty: 6 }])]));
    expect(item!.stockUse).toEqual([{ productId: "wings", qty: 6 }]);
    expect(taken([item!], rows)).toEqual({ wings: 6, "drink::can": 1 });
  });

  it("copies the recipes of a deal's whole linked parts; a later part recipe never changes the sale", () => {
    const wings6 = recipe("wings", [{ productId: "wings", qty: 6 }]);
    const wings8 = recipe("wings", [{ productId: "wings", qty: 8 }]);
    const sold = line(CUSTOM_DEAL_ID, 2, { parts: [{ productId: "wings", label: "Wings (6 pcs)", qty: 1 }], changed: true });
    const [item] = withStockUse([sold], stockRecipeMap([wings6]));
    expect(item!.stockUse).toBeUndefined();
    expect(item!.partStockUse).toEqual([{ productId: "wings", lines: [{ productId: "wings", qty: 6 }] }]);
    expect(taken([item!], rows, [wings8])).toEqual({ wings: 12 });
    expect(taken([sold], rows, [wings8])).toEqual({ wings: 16 });
  });

  it("a deal with its own recipe copies only its picks' part recipes", () => {
    const parts = dealPartsWithPicks(wingsDeal, [{ part: 1, productId: "drink", variationId: "can", qty: 1 }])!;
    const canRule = recipe("drink", [{ productId: "drink", variationId: "can", qty: 2 }], "can");
    const wingsRule = recipe("wings", [{ productId: "bun", qty: 1 }]);
    const [item] = withStockUse(
      [line("wdeal", 1, { parts, changed: false })],
      stockRecipeMap([recipe("wdeal", [{ productId: "wings", qty: 6 }]), canRule, wingsRule]),
    );
    expect(item!.partStockUse).toEqual([{ productId: "drink", variationId: "can", lines: [{ productId: "drink", variationId: "can", qty: 2 }] }]);
    // The drink's recipe changed later: the sale still takes what it took.
    expect(taken([item!], rows, [recipe("drink", [{ productId: "bun", qty: 9 }], "can")])).toEqual({ wings: 6, "drink::can": 2 });
  });

  it("partUseOf: the line's copy (size, else all sizes), else the part's recipe", () => {
    const d = { productId: "drink", variationId: "can", label: "Tin Can", qty: 1 };
    const live = stockRecipeMap([recipe("drink", [{ productId: "bun", qty: 3 }])]);
    expect(partUseOf({}, d, live)).toEqual([{ productId: "bun", qty: 3 }]);
    expect(partUseOf({ partStockUse: [{ productId: "drink", lines: [] }] }, d, live)).toEqual([]);
    expect(partUseOf({ partStockUse: [{ productId: "other", lines: [] }] }, d, live)).toEqual([{ productId: "bun", qty: 3 }]);
    expect(partUseOf({}, { ...d, pieces: 2 }, live)).toBeUndefined();
  });

  it("recipesAsOf leaves out recipes saved after the sale", () => {
    const before = { ...old, updatedAt: "2026-12-01T10:00:00.000Z" };
    const after = { ...recipe("wings", [{ productId: "bun", qty: 1 }]), updatedAt: "2026-12-01T14:00:00.000Z" };
    const map = stockRecipeMap([before, after]);
    expect([...recipesAsOf(map, "2026-12-01T11:00:00.000Z")!.keys()]).toEqual(["zinger"]);
    expect(recipesAsOf(map, "2026-12-01T15:00:00.000Z")).toBe(map);
    expect(recipesAsOf(map, undefined)).toBe(map);
    // An Auto sale at 11:00 gives back what Auto took, not the 14:00 recipe.
    expect(taken([line("wings")], rows, [...recipesAsOf(map, "2026-12-01T11:00:00.000Z")!.values()])).toEqual({ wings: 6 });
    expect(taken([line("wings")], rows, [before, after])).toEqual({ bun: 1 });
  });

  it("cleanPartStockUse keeps valid part copies only", () => {
    expect(cleanPartStockUse(undefined)).toBeUndefined();
    expect(cleanPartStockUse([{ productId: "x" }, null])).toBeUndefined();
    expect(cleanPartStockUse([{ productId: "drink", variationId: "can", lines: [{ productId: "drink", qty: 2 }, { productId: "", qty: 1 }] }])).toEqual([
      { productId: "drink", variationId: "can", lines: [{ productId: "drink", qty: 2 }] },
    ]);
  });

  it("an edit keeps what kept lines were sold with; only added lines get today's recipes", () => {
    const autoSold = line("zinger", 1);
    const copied = line("bun", 1, { stockUse: [{ productId: "bun", qty: 1 }] });
    const recipes = stockRecipeMap([newer, recipe("bun", [{ productId: "fillet", qty: 2 }]), recipe("wings", [{ productId: "bun", qty: 4 }])]);
    // The draft lost the copy and raised qty; a new line was added.
    const next = [line("zinger", 2), line("bun", 1), line("wings", 1)];
    const out = withEditStockUse([autoSold, copied], next, recipes);
    expect(out[0]!.stockUse).toBeUndefined();
    expect(out[0]!.qty).toBe(2);
    expect(out[1]!.stockUse).toEqual([{ productId: "bun", qty: 1 }]);
    expect(out[2]!.stockUse).toEqual([{ productId: "bun", qty: 4 }]);
  });

  it("stockUseOf: snapshot, else an applicable recipe, else undefined (Auto)", () => {
    const recipes = stockRecipeMap([old]);
    expect(stockUseOf(line("zinger", 1, { stockUse: [] }), recipes)).toEqual([]);
    expect(stockUseOf(line("zinger"), recipes)).toEqual([{ productId: "bun", qty: 1 }]);
    expect(stockUseOf(line("wings"), recipes)).toBeUndefined();
  });

  it("cleanStockUse keeps string ids and whole qty ≥ 1, at most 50", () => {
    expect(cleanStockUse(undefined)).toBeUndefined();
    expect(cleanStockUse("x")).toBeUndefined();
    expect(cleanStockUse([])).toEqual([]);
    expect(
      cleanStockUse([
        { productId: "bun", qty: 2, variationId: "v" },
        { productId: "bun", qty: 0 },
        { productId: "bun", qty: 1.5 },
        { productId: 7, qty: 1 },
        { productId: "fillet", qty: "3" },
        null,
      ]),
    ).toEqual([
      { productId: "bun", variationId: "v", qty: 2 },
      { productId: "fillet", qty: 3 },
    ]);
    expect(cleanStockUse(Array.from({ length: 60 }, () => ({ productId: "a", qty: 1 })))).toHaveLength(50);
  });
});

describe("recipe keys", () => {
  it("doc ids are per item / size, sanitized like inventory ids", () => {
    expect(stockRecipeId("zinger")).toBe("zinger");
    expect(stockRecipeId("nuggets", "n12")).toBe("nuggets__n12");
    expect(stockRecipeId("a/b c", "x y")).toBe("a_b_c__x_y");
  });

  it("recipeFor: the size's recipe, else the item's", () => {
    const all = recipe("nuggets", []);
    const n12 = recipe("nuggets", [], "n12");
    const map = stockRecipeMap([all, n12]);
    expect(recipeFor(map, "nuggets", "n12")).toBe(n12);
    expect(recipeFor(map, "nuggets", "n6")).toBe(all);
    expect(recipeFor(map, "nuggets")).toBe(all);
    expect(recipeFor(map, "wings")).toBeUndefined();
    expect(recipeFor(undefined, "wings")).toBeUndefined();
  });
});
