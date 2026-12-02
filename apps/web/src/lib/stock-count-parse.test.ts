/**
 * Closing counts read back from Firestore.
 * Run: (cd apps/web && npx tsx --test src/lib/stock-count-parse.test.ts)
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { asStockCount } from "./firestore-parse";

describe("asStockCount", () => {
  const base = {
    branchId: "main",
    date: "2026-12-02",
    countClientId: "k3x9",
    createdBy: "staff1",
    createdByName: "Ali",
    createdAt: "2026-12-02T17:40:00.000Z",
  };

  it("reads lines, totals, note and the waiting mark", () => {
    const c = asStockCount(
      "main__2026-12-02__k3x9",
      {
        ...base,
        note: "Freezer checked",
        lines: [
          {
            inventoryItemId: "main__wings",
            productId: "wings",
            name: "Wings",
            unit: "pcs",
            expected: 40,
            wasted: 2,
            counted: 33,
            diff: -5,
          },
        ],
        totals: { counted: 1, short: 5, over: 0, wasted: 2, matching: 0 },
      },
      true,
    );
    assert.equal(c.id, "main__2026-12-02__k3x9");
    assert.equal(c.countClientId, "k3x9");
    assert.equal(c.note, "Freezer checked");
    assert.equal(c.pendingSync, true);
    assert.deepEqual(c.lines, [
      {
        inventoryItemId: "main__wings",
        productId: "wings",
        name: "Wings",
        unit: "pcs",
        expected: 40,
        wasted: 2,
        counted: 33,
        diff: -5,
      },
    ]);
    assert.deepEqual(c.totals, { counted: 1, short: 5, over: 0, wasted: 2, matching: 0 });
    assert.equal(c.createdAt, base.createdAt);
  });

  it("drops lines without a row, fixes bad numbers / units, and works totals out when missing", () => {
    const c = asStockCount("x", {
      ...base,
      lines: [
        { productId: "lost", counted: 3 },
        { inventoryItemId: "main__cola", variationId: "can", unit: "crate", expected: "24", counted: 20, diff: -4 },
        { inventoryItemId: "main__fries", expected: 10, counted: 12, diff: 2, wasted: "x" },
        "junk",
      ],
    });
    assert.deepEqual(
      c.lines.map((l) => [l.inventoryItemId, l.variationId, l.unit, l.expected, l.wasted, l.diff]),
      [
        ["main__cola", "can", "pcs", 24, 0, -4],
        ["main__fries", undefined, "pcs", 10, 0, 2],
      ],
    );
    assert.deepEqual(c.totals, { counted: 2, short: 4, over: 2, wasted: 0, matching: 0 });
    assert.equal(c.note, undefined);
    assert.equal(c.pendingSync, undefined);
  });
});
