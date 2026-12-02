/**
 * Closing count form: typed numbers → live difference, totals, the rows to
 * save, and the localStorage draft.
 * Run: (cd apps/web && npx tsx --test src/lib/stock-count-form.test.ts)
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { InventoryItem } from "@bravobites/domain";
import {
  clearCountDraft,
  countDraftKey,
  countFormSummary,
  countInputs,
  countRowState,
  draftFilled,
  newCountClientId,
  parseWhole,
  pruneCountDrafts,
  readCountDraft,
  wasteOnlyEntries,
  writeCountDraft,
} from "./stock-count-form";

function item(id: string, currentStock: number, extra: Partial<InventoryItem> = {}): InventoryItem {
  return {
    id,
    branchId: "main",
    productId: id,
    productName: id[0]!.toUpperCase() + id.slice(1),
    currentStock,
    unit: "pcs",
    lowStockThreshold: 5,
    lastUpdated: "2026-12-02T10:00:00.000Z",
    ...extra,
  } as InventoryItem;
}

/** A Storage stand-in (Map based). */
function memoryStorage() {
  const m = new Map<string, string>();
  return {
    get length() {
      return m.size;
    },
    key: (i: number) => [...m.keys()][i] ?? null,
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => void m.set(k, v),
    removeItem: (k: string) => void m.delete(k),
    map: m,
  };
}

describe("parseWhole", () => {
  it("empty is not counted; numbers are whole and ≥ 0", () => {
    assert.equal(parseWhole(""), null);
    assert.equal(parseWhole("   "), null);
    assert.equal(parseWhole(undefined), null);
    assert.equal(parseWhole("abc"), null);
    assert.equal(parseWhole("0"), 0);
    assert.equal(parseWhole("12.7"), 12);
    assert.equal(parseWhole("-3"), 0);
  });
});

describe("countRowState / countFormSummary", () => {
  const items = [item("wings", 40), item("fries", 10), item("buns", 20), item("cola", 6)];
  const entries = {
    wings: { counted: "35", wasted: "" },
    fries: { counted: "12", wasted: "" },
    buns: { counted: "18", wasted: "2", wasteOpen: true },
    cola: { counted: "", wasted: "1", wasteOpen: true },
  };

  it("difference = counted − (expected − waste)", () => {
    assert.deepEqual(countRowState(items[0]!, entries.wings).line, { expected: 40, wasted: 0, counted: 35, diff: -5 });
    assert.equal(countRowState(items[2]!, entries.buns).line?.diff, 0);
    assert.equal(countRowState(items[3]!, entries.cola).line, null);
    assert.equal(countRowState(items[0]!, undefined).counted, null);
  });

  it("totals, lists biggest first, waste with no count flagged", () => {
    const s = countFormSummary(items, entries);
    assert.equal(s.total, 4);
    assert.equal(s.counted, 3);
    assert.equal(s.short, 5);
    assert.equal(s.over, 2);
    assert.equal(s.wasted, 2);
    assert.equal(s.matching, 1);
    assert.equal(s.wasteNoCount, 1);
    assert.deepEqual(s.shortList, [{ name: "Wings", unit: "pcs", n: 5 }]);
    assert.deepEqual(s.overList, [{ name: "Fries", unit: "pcs", n: 2 }]);
  });

  it("rows to save: counted only, against the row given (live)", () => {
    const live = [item("wings", 38), ...items.slice(1)];
    const rows = countInputs(live, entries);
    assert.deepEqual(
      rows.map((r) => [r.item.id, r.item.currentStock, r.counted, r.wasted]),
      [
        ["wings", 38, 35, 0],
        ["fries", 10, 12, 0],
        ["buns", 20, 18, 2],
      ],
    );
  });
});

describe("wasteOnlyEntries", () => {
  it("keeps waste typed on rows with no count (not saved), nothing else", () => {
    const rows = [item("wings", 10), item("fries", 5), item("buns", 4)];
    const left = wasteOnlyEntries(rows, {
      wings: { counted: "", wasted: "3", wasteOpen: true },
      fries: { counted: "4", wasted: "1", wasteOpen: true },
      buns: { counted: "", wasted: "", wasteOpen: true },
    });
    assert.deepEqual(left, { wings: { counted: "", wasted: "3", wasteOpen: true } });
    assert.equal(countFormSummary(rows, { wings: { counted: "", wasted: "3" } }).wasteNoCount, 1);
  });
});

describe("count draft (localStorage)", () => {
  it("keeps, reads back and clears a draft per branch + day", () => {
    const s = memoryStorage();
    writeCountDraft("main", "2026-12-02", { countClientId: "abc", entries: { wings: { counted: "3", wasted: "" } }, note: "x" }, s);
    const d = readCountDraft("main", "2026-12-02", s);
    assert.equal(d?.countClientId, "abc");
    assert.deepEqual(d?.entries, { wings: { counted: "3", wasted: "" } });
    assert.equal(d?.note, "x");
    assert.equal(readCountDraft("main", "2026-12-03", s), null);
    assert.equal(readCountDraft("other", "2026-12-02", s), null);
    clearCountDraft("main", "2026-12-02", s);
    assert.equal(readCountDraft("main", "2026-12-02", s), null);
  });

  it("an empty draft is removed, not kept", () => {
    const s = memoryStorage();
    writeCountDraft("main", "d", { countClientId: "abc", entries: { wings: { counted: "3", wasted: "" } }, note: "" }, s);
    writeCountDraft("main", "d", { countClientId: "abc", entries: { wings: { counted: "", wasted: "" } }, note: " " }, s);
    assert.equal(s.map.size, 0);
  });

  it("junk or another version reads as no draft; broken storage never throws", () => {
    const s = memoryStorage();
    s.setItem(countDraftKey("main", "d"), "{not json");
    assert.equal(readCountDraft("main", "d", s), null);
    s.setItem(countDraftKey("main", "d"), JSON.stringify({ v: 2, countClientId: "x", entries: {} }));
    assert.equal(readCountDraft("main", "d", s), null);
    const broken = {
      length: 0,
      key: () => null,
      getItem: () => {
        throw new Error("blocked");
      },
      setItem: () => {
        throw new Error("blocked");
      },
      removeItem: () => {
        throw new Error("blocked");
      },
    };
    assert.equal(readCountDraft("main", "d", broken), null);
    assert.doesNotThrow(() => writeCountDraft("main", "d", { countClientId: "x", entries: { a: { counted: "1", wasted: "" } }, note: "" }, broken));
    assert.doesNotThrow(() => clearCountDraft("main", "d", broken));
    assert.doesNotThrow(() => pruneCountDrafts("main", "d", broken));
  });

  it("prune drops the branch's other days only", () => {
    const s = memoryStorage();
    const e = { wings: { counted: "1", wasted: "" } };
    writeCountDraft("main", "2026-12-01", { countClientId: "a", entries: e, note: "" }, s);
    writeCountDraft("main", "2026-12-02", { countClientId: "b", entries: e, note: "" }, s);
    writeCountDraft("north", "2026-12-01", { countClientId: "c", entries: e, note: "" }, s);
    s.setItem("unrelated", "1");
    pruneCountDrafts("main", "2026-12-02", s);
    assert.deepEqual([...s.map.keys()].sort(), [countDraftKey("main", "2026-12-02"), countDraftKey("north", "2026-12-01"), "unrelated"].sort());
  });

  it("draftFilled counts rows with a count or a waste", () => {
    assert.equal(draftFilled({ a: { counted: "1", wasted: "" }, b: { counted: "", wasted: "2" }, c: { counted: "", wasted: "", wasteOpen: true } }), 2);
  });

  it("client ids are safe inside a doc id", () => {
    const id = newCountClientId();
    assert.ok(id.length >= 8);
    assert.doesNotMatch(id, /\/|__/);
  });
});
