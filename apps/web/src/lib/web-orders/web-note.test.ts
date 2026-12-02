/**
 * The web order's note on the sale's lines.
 * Run: (cd apps/web && npx tsx --test src/lib/web-orders/web-note.test.ts)
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { carryWebNote, webNoteOf, withWebNote } from "./web-note";

const l = (id: string, note?: string) => ({ id, ...(note ? { note } : {}) });

describe("webNoteOf", () => {
  it("finds the web note alone or after the line's own note", () => {
    assert.equal(webNoteOf("Web note: Gate 2, call on arrival"), "Web note: Gate 2, call on arrival");
    assert.equal(webNoteOf("Extra cheese; Web note: No onions"), "Web note: No onions");
  });
  it("a plain line note has none", () => {
    assert.equal(webNoteOf("Extra cheese"), "");
    assert.equal(webNoteOf(undefined), "");
  });
});

describe("withWebNote", () => {
  it("adds after the line's own note", () => {
    assert.deepEqual(withWebNote(l("a", "Spicy"), "Web note: X"), l("a", "Spicy; Web note: X"));
    assert.deepEqual(withWebNote(l("a"), "Web note: X"), l("a", "Web note: X"));
  });
});

describe("carryWebNote", () => {
  it("the first line removed: its web note moves to the new first line", () => {
    const prev = [l("zinger", "Web note: Gate 2"), l("fries")];
    assert.deepEqual(carryWebNote(prev, [l("fries")]), [l("fries", "Web note: Gate 2")]);
  });
  it("only the web note moves, not the removed line's own note", () => {
    const prev = [l("zinger", "Spicy; Web note: Gate 2"), l("fries", "No salt")];
    assert.deepEqual(carryWebNote(prev, [l("fries", "No salt")]), [l("fries", "No salt; Web note: Gate 2")]);
  });
  it("the web note still on a line: nothing changes", () => {
    const prev = [l("zinger", "Web note: Gate 2"), l("fries")];
    const next = [l("zinger", "Web note: Gate 2")];
    assert.equal(carryWebNote(prev, next), next);
  });
  it("no web note (a counter sale): nothing changes", () => {
    const prev = [l("a", "Spicy"), l("b")];
    const next = [l("b")];
    assert.equal(carryWebNote(prev, next), next);
  });
  it("every line removed: nothing to carry it", () => {
    assert.deepEqual(carryWebNote([l("a", "Web note: X")], []), []);
  });
});
