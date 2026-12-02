/**
 * Customer rebuild on the server: who leads the name, owner names kept on a merge.
 * Run: (cd apps/web && npx tsx --test src/lib/server/customers.test.ts)
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { statsFromOrders, type CustomerOrderLike } from "@bravobites/domain";
import { mergedOwnerNames, statsDoc } from "./customers";

const KEY = "03001234567";
const o = (id: string, createdAt: string, customerName: string, extra: Partial<CustomerOrderLike> = {}): CustomerOrderLike => ({
  id,
  createdAt,
  total: 100,
  status: "completed",
  customerName,
  ...extra,
});
const stats = (...orders: CustomerOrderLike[]) => statsFromOrders(orders)!;
/** The doc after a rebuild (merge write), like Firestore keeps it. */
const after = (data: Record<string, unknown>, s: ReturnType<typeof stats>) => ({ ...data, ...statsDoc(KEY, data, s) });

const renamed = {
  phone: KEY,
  name: "Ali Khan VIP",
  nameLocked: true,
  ownerNames: ["Ali Khan VIP"],
  ownerNameLog: [{ value: "Ali Khan VIP", at: "2026-12-01T10:00:00.000Z" }],
  nameSetAt: "2026-12-01T10:00:00.000Z",
  lastOrderAt: "2026-12-01T09:00:00.000Z",
};
const old = o("a", "2026-12-01T09:00:00.000Z", "Ali");
const later = o("b", "2026-12-01T11:00:00.000Z", "Sara");

describe("statsDoc: the owner's hand-set name vs orders (whichever is newer)", () => {
  it("leads over older orders; a newer order takes over", () => {
    assert.equal(statsDoc(KEY, renamed, stats(old)).name, "Ali Khan VIP");
    const d = statsDoc(KEY, renamed, stats(old, later));
    assert.equal(d.name, "Sara");
    assert.equal(d.nameLocked, false);
    assert.ok(d.otherNames.includes("Ali Khan VIP"));
  });

  it("comes back when the newer order leaves this number (phone fixed / order deleted)", () => {
    const withLater = after(renamed, stats(old, later));
    assert.equal(withLater.name, "Sara");
    const d = statsDoc(KEY, withLater, stats(old));
    assert.equal(d.name, "Ali Khan VIP");
    assert.equal(d.nameLocked, true);
  });

  it("'Use order name' (ownerCleared): the order's name leads, the owner's stays as history", () => {
    const d = statsDoc(KEY, { ...renamed, nameLocked: false, ownerCleared: true }, stats(old));
    assert.equal(d.name, "Ali");
    assert.equal(d.nameLocked, false);
    assert.ok(d.otherNames.includes("Ali Khan VIP"));
  });

  it("older docs (nameLocked, no nameSetAt): a cancelled newest order doesn't drop the owner's name", () => {
    const legacy = { phone: KEY, name: "Haji Sahab", nameLocked: true, lastOrderAt: "2026-11-20T10:00:00.000Z" };
    const s = stats(o("a", "2026-11-20T10:00:00.000Z", "Haji"), o("b", "2026-11-25T10:00:00.000Z", "Haji Ji", { status: "cancelled" }));
    const d = after(legacy, s);
    assert.equal(d.name, "Haji Sahab");
    assert.equal(d.nameLocked, true);
    // Stays so on the next rebuild (nameSetAt now saved).
    assert.equal(statsDoc(KEY, d, s).name, "Haji Sahab");
  });

  it("older docs: a counted order newer than the doc knew of still leads", () => {
    const legacy = { phone: KEY, name: "Haji Sahab", nameLocked: true, lastOrderAt: "2026-11-20T10:00:00.000Z" };
    const s = stats(o("a", "2026-11-20T10:00:00.000Z", "Haji"), o("c", "2026-11-26T10:00:00.000Z", "Haji Ji"));
    assert.equal(statsDoc(KEY, legacy, s).name, "Haji Ji");
  });
});

describe("mergedOwnerNames", () => {
  it("the merged-away number's hand-set names join; the kept customer's stay first", () => {
    const into = renamed;
    const from = {
      ownerNames: ["Ali (office)"],
      ownerNameLog: [{ value: "Ali (office)", at: "2026-12-01T12:00:00.000Z" }],
      nameSetAt: "2026-12-01T12:00:00.000Z",
      nameLocked: true,
    };
    const m = mergedOwnerNames(into, from);
    assert.deepEqual(m, {
      ownerNames: ["Ali Khan VIP", "Ali (office)"],
      ownerNameLog: [
        { value: "Ali (office)", at: "2026-12-01T12:00:00.000Z" },
        { value: "Ali Khan VIP", at: "2026-12-01T10:00:00.000Z" },
      ],
    });
    // In the rebuilt history as the owner's; the kept customer's own name still leads.
    const d = statsDoc(KEY, { ...into, ...m }, stats(old));
    assert.equal(d.name, "Ali Khan VIP");
    assert.ok(d.nameHistory.some((e) => e.value === "Ali (office)" && e.by === "owner"));
  });

  it("older from-doc (nameLocked name only) is kept too; nothing when from has none", () => {
    assert.deepEqual(mergedOwnerNames({}, { name: "Bilal Sb", nameLocked: true }), {
      ownerNames: ["Bilal Sb"],
      ownerNameLog: [{ value: "Bilal Sb", at: "" }],
    });
    assert.deepEqual(mergedOwnerNames(renamed, { name: "x" }), {});
  });

  it("into without hand-set names: from's join the history but don't lead", () => {
    const m = mergedOwnerNames({ phone: KEY }, { ownerNames: ["Ali (office)"], ownerNameLog: [{ value: "Ali (office)", at: "2026-12-01T12:00:00.000Z" }] });
    const d = statsDoc(KEY, { phone: KEY, ...m }, stats(old));
    assert.equal(d.name, "Ali");
    assert.ok(d.otherNames.includes("Ali (office)"));
  });
});
