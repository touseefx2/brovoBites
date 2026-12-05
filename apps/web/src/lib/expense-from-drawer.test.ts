/**
 * Expense "paid from the drawer or not" (fromDrawer) through parsing, the POS
 * offline queue and the activity log.
 * Run: (cd apps/web && npx tsx --test src/lib/expense-from-drawer.test.ts)
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ActivityLog, Expense } from "@bravobites/domain";
import { buildLogView } from "./activity-change";
import { asExpense, asExpenseLogSnapshot } from "./firestore-parse";
import { applyPendingExpenseOps, queuedToExpense, type QueuedExpense } from "./pos-queue/types";

const base = {
  branchId: "main",
  category: "rent",
  description: "Shop rent",
  amount: 30000,
  date: "2026-12-01",
  createdBy: "owner1",
  createdByName: "Owner",
  createdAt: "2026-12-01T10:00:00.000Z",
};

function op(over: Partial<QueuedExpense>): QueuedExpense {
  return {
    ...base,
    category: "rent",
    clientId: "op1",
    expenseId: "e1",
    kind: "update",
    status: "pending",
    enqueuedAt: 1,
    updatedAt: 1,
    ...over,
  };
}

describe("asExpense — fromDrawer", () => {
  it("keeps a stored bool; missing stays missing (= from the drawer)", () => {
    assert.equal(asExpense("e1", { ...base, fromDrawer: false }).fromDrawer, false);
    assert.equal(asExpense("e1", { ...base, fromDrawer: true }).fromDrawer, true);
    assert.equal("fromDrawer" in asExpense("e1", base), false);
    // Anything that is not a bool is ignored (counts as from the drawer).
    assert.equal("fromDrawer" in asExpense("e1", { ...base, fromDrawer: "no" }), false);
  });
});

describe("POS queue — fromDrawer", () => {
  it("an op without the field (queued before it) keeps the cloud's value", () => {
    const cloud: Expense = { id: "e1", ...base, category: "rent", fromDrawer: false };
    const { list } = applyPendingExpenseOps([cloud], [op({ amount: 25000 })]);
    assert.equal(list[0]!.fromDrawer, false);
    assert.equal(list[0]!.amount, 25000);
  });

  it("an edit back to the drawer overrides the cloud's false", () => {
    const cloud: Expense = { id: "e1", ...base, category: "rent", fromDrawer: false };
    const { list } = applyPendingExpenseOps([cloud], [op({ fromDrawer: true })]);
    assert.equal(list[0]!.fromDrawer, true);
  });

  it("a new expense paid by bank shows as not from the drawer", () => {
    const e = queuedToExpense(op({ kind: "create", clientId: "e9", expenseId: "e9", fromDrawer: false }));
    assert.equal(e.fromDrawer, false);
  });
});

describe("activity log — paid from", () => {
  function log(before: Record<string, unknown>, after: Record<string, unknown>): ActivityLog {
    return {
      id: "l1",
      branchId: "main",
      entityType: "expense",
      entityId: "e1",
      action: "update",
      summary: "Edited expense → Rs 30,000",
      createdBy: "owner1",
      createdByName: "Owner",
      createdAt: "2026-12-01T11:00:00.000Z",
      change: {
        kind: "expense",
        before: asExpenseLogSnapshot(before),
        after: asExpenseLogSnapshot(after),
      },
    };
  }

  it("snapshot carries only a false", () => {
    assert.equal(asExpenseLogSnapshot({ ...base, fromDrawer: false })?.fromDrawer, false);
    assert.equal("fromDrawer" in asExpenseLogSnapshot({ ...base, fromDrawer: true })!, false);
  });

  it("switching drawer → bank is a change line", () => {
    const view = buildLogView(log(base, { ...base, fromDrawer: false }));
    assert.deepEqual(
      view.lines.filter((l) => l.kind === "field" && l.field === "paidFrom"),
      [{ kind: "field", field: "paidFrom", from: "drawer", to: "other" }],
    );
  });

  it("no line when it did not change (older logs have no field at all)", () => {
    const view = buildLogView(log(base, { ...base, amount: 100 }));
    assert.equal(view.lines.some((l) => l.kind === "field" && l.field === "paidFrom"), false);
  });
});
