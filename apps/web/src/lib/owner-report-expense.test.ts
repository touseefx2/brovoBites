/**
 * Expense edits in the owner report: an edit that only switches "Paid from"
 * (drawer ↔ bank / own pocket) moves the drawer's expected cash by the whole
 * amount, so it is flagged like an amount edit.
 * Run: pnpm --filter web exec tsx --test src/lib/owner-report-expense.test.ts
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ActivityExpenseSnapshot, ActivityLog } from "@bravobites/domain";
import { computeOwnerReport, eventFromLog } from "./owner-report";

const FROM = new Date("2026-11-25T10:00:00.000Z");
const TO = new Date("2026-11-26T05:00:00.000Z");
const AT = "2026-11-25T12:00:00.000Z";

const snap = (over: Partial<ActivityExpenseSnapshot> = {}): ActivityExpenseSnapshot => ({
  category: "supplies",
  description: "Gas",
  amount: 5000,
  date: "2026-11-25",
  ...over,
});

function editLog(before: ActivityExpenseSnapshot | undefined, after: ActivityExpenseSnapshot | undefined): ActivityLog {
  return {
    id: "log1",
    branchId: "b1",
    entityType: "expense",
    entityId: "e1",
    action: "update",
    summary: `Edited expense → Rs ${(after?.amount ?? 0).toLocaleString("en-US")}`,
    change: { kind: "expense", before, after },
    createdBy: "staff1",
    createdByName: "Ali",
    createdAt: AT,
  };
}

function flags(log: ActivityLog) {
  return computeOwnerReport({
    orders: [],
    expenses: [],
    logs: [log],
    drawers: [],
    from: FROM,
    to: TO,
    fromKey: "2026-11-25",
    toKey: "2026-11-25",
  }).flags.filter((f) => f.kind === "expenseEdit");
}

describe("owner report — expense paid from", () => {
  it("bank → drawer, same amount: flagged", () => {
    const log = editLog(snap({ fromDrawer: false }), snap());
    assert.equal(eventFromLog(log)?.paidFromChanged, true);
    const f = flags(log);
    assert.equal(f.length, 1);
    assert.equal(f[0].level, "medium");
    assert.equal(f[0].before, 5000);
    assert.equal(f[0].after, 5000);
  });

  it("drawer → bank, same amount: flagged", () => {
    assert.equal(flags(editLog(snap(), snap({ fromDrawer: false }))).length, 1);
  });

  it("nothing about money changed (description only): no flag", () => {
    const log = editLog(snap({ fromDrawer: false }), snap({ fromDrawer: false, description: "Gas cylinder" }));
    assert.equal(eventFromLog(log)?.paidFromChanged, undefined);
    assert.equal(flags(log).length, 0);
    assert.equal(flags(editLog(snap(), snap({ description: "Gas cylinder" }))).length, 0);
  });

  it("amount changed: still flagged", () => {
    assert.equal(flags(editLog(snap(), snap({ amount: 6000 }))).length, 1);
  });
});
