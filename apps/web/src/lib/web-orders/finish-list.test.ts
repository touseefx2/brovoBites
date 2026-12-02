/**
 * "Needs Finish" list across checks.
 * Run: (cd apps/web && npx tsx --test src/lib/web-orders/finish-list.test.ts)
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { keepUnknownFinish } from "./finish-list";

const o = (id: string) => ({ id });

describe("keepUnknownFinish", () => {
  it("a check that couldn't run keeps the order known before (net blip)", () => {
    assert.deepEqual(keepUnknownFinish([o("a")], [], ["a"]), [o("a")]);
  });
  it("a settled order (checked, not in the list) goes", () => {
    assert.deepEqual(keepUnknownFinish([o("a")], [], []), []);
  });
  it("an unknown id never known before isn't invented", () => {
    assert.deepEqual(keepUnknownFinish([], [], ["a"]), []);
  });
  it("no duplicates; fresh data wins", () => {
    const fresh = { id: "a", v: 2 };
    assert.deepEqual(keepUnknownFinish([{ id: "a", v: 1 }, { id: "b", v: 1 }], [fresh], ["a", "b"]), [
      fresh,
      { id: "b", v: 1 },
    ]);
  });
});
