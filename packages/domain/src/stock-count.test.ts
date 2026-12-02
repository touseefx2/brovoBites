import { describe, expect, it } from "vitest";
import {
  latestCountByItem,
  stockCountId,
  stockCountLine,
  stockCountMovementId,
  stockCountMoves,
  stockCountNotes,
  stockCountDateKey,
  stockCountReport,
  stockCountTotals,
} from "./stock-count";
import type { StockCount, StockCountLine } from "./types";

function line(inventoryItemId: string, expected: number, counted: number, wasted = 0): StockCountLine {
  return {
    inventoryItemId,
    productId: inventoryItemId,
    name: inventoryItemId,
    unit: "pcs",
    ...stockCountLine(expected, counted, wasted),
  };
}

function count(id: string, createdAt: string, lines: StockCountLine[]): StockCount {
  return {
    id,
    branchId: "main",
    date: createdAt.slice(0, 10),
    countClientId: id,
    lines,
    totals: stockCountTotals(lines),
    createdBy: "u1",
    createdByName: "Ali",
    createdAt,
  };
}

describe("stockCountLine", () => {
  it("diff is counted minus expected", () => {
    expect(stockCountLine(40, 35)).toEqual({ expected: 40, wasted: 0, counted: 35, diff: -5 });
    expect(stockCountLine(40, 42)).toEqual({ expected: 40, wasted: 0, counted: 42, diff: 2 });
    expect(stockCountLine(40, 40).diff).toBe(0);
  });

  it("waste lowers what was expected on the shelf", () => {
    // 40 expected, 3 thrown away → 37 should be there; 37 counted = matches.
    expect(stockCountLine(40, 37, 3)).toEqual({ expected: 40, wasted: 3, counted: 37, diff: 0 });
    expect(stockCountLine(40, 30, 3).diff).toBe(-7);
  });

  it("keeps an oversold (negative) expected", () => {
    expect(stockCountLine(-2, 0)).toEqual({ expected: -2, wasted: 0, counted: 0, diff: 2 });
  });

  it("counted and waste are whole units ≥ 0", () => {
    expect(stockCountLine(10, -4, -1)).toEqual({ expected: 10, wasted: 0, counted: 0, diff: -10 });
    expect(stockCountLine(10, 7.9, 1.5)).toEqual({ expected: 10, wasted: 1, counted: 7, diff: -2 });
    expect(stockCountLine(Number.NaN, Number.NaN).diff).toBe(0);
  });
});

describe("stockCountMoves", () => {
  it("a matching row with no waste writes nothing", () => {
    expect(stockCountMoves(stockCountLine(20, 20))).toEqual([]);
  });

  it("short row: one adjustment", () => {
    expect(stockCountMoves(stockCountLine(40, 35))).toEqual([
      { kind: "a", movementType: "adjustment", delta: -5, previousStock: 40, newStock: 35 },
    ]);
  });

  it("waste then difference; together they reach the count", () => {
    const l = stockCountLine(40, 30, 3);
    const moves = stockCountMoves(l);
    expect(moves).toEqual([
      { kind: "w", movementType: "waste", delta: -3, previousStock: 40, newStock: 37 },
      { kind: "a", movementType: "adjustment", delta: -7, previousStock: 37, newStock: 30 },
    ]);
    expect(moves.reduce((s, m) => s + m.delta, 0)).toBe(l.counted - l.expected);
  });

  it("waste that explains everything: waste only", () => {
    expect(stockCountMoves(stockCountLine(10, 8, 2)).map((m) => m.kind)).toEqual(["w"]);
  });
});

describe("stockCountTotals", () => {
  it("adds short (as positive), over, waste and matching rows", () => {
    const lines = [line("a", 40, 35), line("b", 10, 12), line("c", 5, 5), line("d", 20, 17, 1), line("e", 8, 8, 2)];
    expect(stockCountTotals(lines)).toEqual({ counted: 5, short: 7, over: 4, wasted: 3, matching: 1 });
  });

  it("empty count", () => {
    expect(stockCountTotals([])).toEqual({ counted: 0, short: 0, over: 0, wasted: 0, matching: 0 });
  });
});

describe("latestCountByItem", () => {
  it("takes each row from the newest count that counted it", () => {
    const early = count("c1", "2026-12-02T20:00:00.000Z", [line("wings", 40, 35), line("cola", 24, 24)]);
    const late = count("c2", "2026-12-02T22:00:00.000Z", [line("wings", 35, 33)]);
    const map = latestCountByItem([early, late]);
    expect(map.get("wings")?.count.id).toBe("c2");
    expect(map.get("wings")?.line.counted).toBe(33);
    // Not in the later count: still the earlier one.
    expect(map.get("cola")?.count.id).toBe("c1");
    expect(map.has("fries")).toBe(false);
  });

  it("same time: the higher id wins, whatever the input order", () => {
    const a = count("a", "2026-12-02T22:00:00.000Z", [line("wings", 10, 9)]);
    const b = count("b", "2026-12-02T22:00:00.000Z", [line("wings", 10, 8)]);
    expect(latestCountByItem([a, b]).get("wings")?.count.id).toBe("b");
    expect(latestCountByItem([b, a]).get("wings")?.count.id).toBe("b");
  });

  it("no counts: empty", () => {
    expect(latestCountByItem([]).size).toBe(0);
  });
});

describe("ids", () => {
  it("count id is branch__date__client; movement ids are fixed per row", () => {
    const id = stockCountId("main", "2026-12-02", "k3x9");
    expect(id).toBe("main__2026-12-02__k3x9");
    expect(stockCountMovementId(id, "w", "main__p1")).toBe("main__2026-12-02__k3x9__w__main__p1");
    expect(stockCountMovementId(id, "a", "main__p1__can")).toBe("main__2026-12-02__k3x9__a__main__p1__can");
    expect(stockCountNotes(id)).toBe("count:main__2026-12-02__k3x9");
  });

  it("refuses an empty part or a slash", () => {
    expect(() => stockCountId("", "2026-12-02", "x")).toThrow();
    expect(() => stockCountId("main", "2026-12-02", "a/b")).toThrow();
  });
});

describe("stockCountDateKey", () => {
  const at = (iso: string) => new Date(iso);
  it("during open hours: the business day", () => {
    expect(stockCountDateKey(at("2026-12-02T21:40:00+05:00"), { start: "11:00", end: "23:00" })).toBe("2026-12-02");
  });
  it("after closing: still the day that just ended (businessDateKey says tomorrow)", () => {
    expect(stockCountDateKey(at("2026-12-02T23:30:00+05:00"), { start: "11:00", end: "23:00" })).toBe("2026-12-02");
  });
  it("next morning before opening: the night before", () => {
    expect(stockCountDateKey(at("2026-12-03T09:00:00+05:00"), { start: "11:00", end: "23:00" })).toBe("2026-12-02");
  });
  it("overnight hours: 2 am closes the evening before; 9 am (gap) too", () => {
    const hours = { start: "12:00", end: "04:00" };
    expect(stockCountDateKey(at("2026-12-03T02:00:00+05:00"), hours)).toBe("2026-12-02");
    expect(stockCountDateKey(at("2026-12-03T09:00:00+05:00"), hours)).toBe("2026-12-02");
    expect(stockCountDateKey(at("2026-12-03T13:00:00+05:00"), hours)).toBe("2026-12-03");
  });
  it("default midnight-to-midnight: the calendar day", () => {
    expect(stockCountDateKey(at("2026-12-02T23:59:00+05:00"))).toBe("2026-12-02");
    expect(stockCountDateKey(at("2026-12-03T00:30:00+05:00"))).toBe("2026-12-03");
  });
});

describe("stockCountReport", () => {
  const dated = (c: StockCount, date: string): StockCount => ({ ...c, date });
  it("no count in the range: undefined", () => {
    expect(stockCountReport([], "2026-12-02", "2026-12-02")).toBeUndefined();
    const c = dated(count("a", "2026-12-01T21:00:00.000Z", [line("wings", 40, 35)]), "2026-12-01");
    expect(stockCountReport([c], "2026-12-02", "2026-12-02")).toBeUndefined();
  });
  it("one count: per row counted + difference, totals, newest", () => {
    const c = dated(
      count("a", "2026-12-02T17:00:00.000Z", [line("wings", 40, 35), line("fries", 10, 12), line("buns", 20, 20, 2)]),
      "2026-12-02",
    );
    const r = stockCountReport([c], "2026-12-02", "2026-12-02")!;
    expect(r.counts).toBe(1);
    expect(r.items).toBe(3);
    expect(r.short).toBe(5);
    expect(r.over).toBe(4);
    expect(r.wasted).toBe(2);
    expect(r.latest).toEqual({ id: "a", branchId: "main", date: "2026-12-02", createdAt: c.createdAt, createdByName: "Ali" });
    expect(r.byItem.wings).toMatchObject({ counted: 35, expected: 40, diff: -5, countId: "a" });
    expect(r.byItem.buns).toMatchObject({ counted: 20, wasted: 2, diff: 2 });
    expect(r.pending).toBe(false);
  });
  it("two counts: counted from the newest, differences add up, by date key (a count after close files under its day)", () => {
    const first = dated(count("a", "2026-12-02T15:00:00.000Z", [line("wings", 40, 35)]), "2026-12-02");
    const second = {
      ...dated(count("b", "2026-12-02T19:00:00.000Z", [line("wings", 30, 28), line("fries", 5, 5)]), "2026-12-02"),
      pendingSync: true,
    };
    const r = stockCountReport([first, second], "2026-12-02", "2026-12-02")!;
    expect(r.counts).toBe(2);
    expect(r.byItem.wings).toMatchObject({ counted: 28, expected: 30, diff: -7, countId: "b" });
    expect(r.byItem.fries.diff).toBe(0);
    expect(r.short).toBe(7);
    expect(r.latest.id).toBe("b");
    expect(r.latest.pendingSync).toBe(true);
    expect(r.pending).toBe(true);
  });
  it("null fromKey: from the beginning", () => {
    const c = dated(count("a", "2026-11-02T15:00:00.000Z", [line("wings", 4, 3)]), "2026-11-02");
    expect(stockCountReport([c], null, "2026-12-02")?.short).toBe(1);
  });
});
