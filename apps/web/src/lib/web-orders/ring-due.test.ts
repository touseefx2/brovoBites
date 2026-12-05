/**
 * One ring per web order, only once the sound can play.
 * Run: (cd apps/web && npx tsx --test src/lib/web-orders/ring-due.test.ts)
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { takeDueRings } from "./ring-due";

describe("takeDueRings", () => {
  it("rings each order once, in order", () => {
    const rung = new Set<string>();
    assert.deepEqual(takeDueRings(["a", "b"], rung, true), ["a", "b"]);
    assert.deepEqual(takeDueRings(["c", "a", "b"], rung, true), ["c"]);
    assert.deepEqual(takeDueRings(["a", "b", "c"], rung, true), []);
  });

  it("an order that came in while sound was locked rings once it unlocks", () => {
    const rung = new Set<string>();
    assert.deepEqual(takeDueRings(["a"], rung, false), []);
    assert.equal(rung.size, 0, "not marked while locked");
    assert.deepEqual(takeDueRings(["b", "a"], rung, false), []);
    assert.deepEqual(takeDueRings(["b", "a"], rung, true), ["b", "a"]);
    assert.deepEqual(takeDueRings(["b", "a"], rung, true), [], "no repeat");
  });

  it("an order handled while sound was locked never rings", () => {
    const rung = new Set<string>();
    takeDueRings(["a", "b"], rung, false);
    // "a" was confirmed / went Missed before anyone clicked: only "b" rings.
    assert.deepEqual(takeDueRings(["b"], rung, true), ["b"]);
    assert.deepEqual(takeDueRings(["b"], rung, true), []);
  });

  it("an order that left the list and shows again is not re-rung", () => {
    const rung = new Set<string>();
    takeDueRings(["a"], rung, true);
    takeDueRings([], rung, true);
    assert.deepEqual(takeDueRings(["a"], rung, true), []);
  });

  it("sound locked again later (OS suspend): new orders wait, old ones stay rung", () => {
    const rung = new Set<string>();
    takeDueRings(["a"], rung, true);
    assert.deepEqual(takeDueRings(["b", "a"], rung, false), []);
    assert.deepEqual(takeDueRings(["b", "a"], rung, true), ["b"]);
  });

  it("skips empty and duplicate ids in one list", () => {
    const rung = new Set<string>();
    assert.deepEqual(takeDueRings(["a", "", "a", "b"], rung, true), ["a", "b"]);
  });
});
