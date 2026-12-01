import { describe, expect, it } from "vitest";
import { dealLinePieces, dealParts, packOfProduct } from "./cart";
import { stockUnitsOfPart } from "./inventory";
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

describe("deal lines in pieces (wings, nuggets)", () => {
  it("knows a pack item's pieces", () => {
    expect(packOfProduct({ name: "Wings (6 pcs)", type: "simple", variations: [] })).toBe(6);
    expect(packOfProduct({ name: "Injected Wings (6 pcs)", type: "simple", variations: [] })).toBe(6);
    expect(
      packOfProduct({
        name: "Nuggets",
        type: "sized",
        variations: [
          { id: "6", label: "6 pcs", price: 450 },
          { id: "12", label: "12 pcs", price: 900 },
        ],
      }),
    ).toBe(6);
    expect(packOfProduct({ name: "Fries", type: "sized", variations: [{ id: "l", label: "Large", price: 1 }] })).toBe(0);
    expect(packOfProduct({ name: "Classic Zinger", type: "simple", variations: [] })).toBe(0);
  });

  it("stores pieces only when they aren't whole packs", () => {
    expect(dealLinePieces(4, 6)).toEqual({ qty: 1, pieces: 4, pack: 6 });
    expect(dealLinePieces(9, 6)).toEqual({ qty: 2, pieces: 9, pack: 6 });
    expect(dealLinePieces(12, 6)).toEqual({ qty: 2 });
    expect(dealLinePieces(3, 0)).toEqual({ qty: 3 });
  });

  it("a 4-wing deal sells 4 pieces: pcs stock −4, pack stock −1", () => {
    const deal: Product = {
      ...base,
      id: "d",
      name: "Wings Deal",
      type: "bundle",
      basePrice: 900,
      dealItems: [{ productId: "wings", label: "4 Crispy Wings", ...dealLinePieces(4, 6) }],
    };
    const [part] = dealParts(deal)!;
    expect(part).toEqual({ productId: "wings", label: "4 Crispy Wings", qty: 1, pieces: 4, pack: 6 });
    expect(stockUnitsOfPart({ unit: "pcs" }, part!, { name: "Wings (6 pcs)" })).toBe(4);
    expect(stockUnitsOfPart({ unit: "pack" }, part!, { name: "Wings (6 pcs)" })).toBe(1);
  });
});
