/**
 * Restore (undo cancel) in the activity log and the owner report.
 * Run: (cd apps/web && npx tsx --test src/lib/restore-log.test.ts)
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ActivityLog, ActivityOrderSnapshot, Order } from "@bravobites/domain";
import { buildLogView, isPaymentLog, isRefundLog, isRestoreLog } from "./activity-change";
import { computeOwnerReport, eventFromLog } from "./owner-report";

const bill: ActivityOrderSnapshot = {
  orderNumber: 17,
  items: [{ name: "Zinger", qty: 2, unitPrice: 500, lineTotal: 1000 }],
  subtotal: 1000,
  discountAmount: 0,
  taxAmount: 0,
  deliveryCharges: 0,
  total: 1000,
  paymentMethod: "cash",
};

const log = (extra: Partial<ActivityLog>): ActivityLog => ({
  id: "l1",
  branchId: "main",
  entityType: "order",
  entityId: "o17",
  action: "update",
  summary: "Restored order #17 · Rs 1,000 · by Ali",
  detail: "Cancel undone · Items: Zinger ×2",
  change: { kind: "order", before: bill, after: bill, restored: true },
  createdBy: "staff1",
  createdByName: "Ali",
  createdAt: "2026-11-28T10:10:00.000Z",
  ...extra,
});

describe("restore log", () => {
  it("is a restore, not an edit / payment / refund", () => {
    const l = log({});
    assert.equal(isRestoreLog(l), true);
    assert.equal(isPaymentLog(l), false);
    assert.equal(isRefundLog(l), false);
    const v = buildLogView(l);
    assert.equal(v.kind, "orderRestore");
    assert.equal(v.amount, 1000);
    assert.equal(v.orderNumber, 17);
    assert.deepEqual(v.notes, []);
  });

  it("an old-style text log (no change) is still read as a restore", () => {
    const l = log({ change: undefined });
    assert.equal(isRestoreLog(l), true);
    const v = buildLogView(l);
    assert.equal(v.kind, "orderRestore");
    assert.equal(v.amount, 1000);
    assert.equal(v.afterItemsText, "Zinger ×2");
  });

  it("a normal edit is not a restore", () => {
    assert.equal(isRestoreLog(log({ summary: "Edited order #17 · Rs 900 → Rs 1,000 · by Ali", change: { kind: "order", before: bill, after: bill } })), false);
  });

  it("owner report: a restore event, and the cancel it undid is not flagged", () => {
    assert.equal(eventFromLog(log({}))?.kind, "restore");
    const order: Order = {
      id: "o17",
      branchId: "main",
      orderNumber: 17,
      items: [{ productId: "p", productName: "Zinger", qty: 2, unitPrice: 500, lineTotal: 1000 }],
      subtotal: 1000,
      total: 1000,
      paymentMethod: "cash",
      status: "completed",
      createdBy: "staff1",
      createdByName: "Ali",
      createdAt: "2026-11-28T10:00:00.000Z",
      restoredCount: 1,
    } as Order;
    const cancel: ActivityLog = {
      ...log({}),
      id: "l0",
      action: "cancel",
      summary: "Cancelled order #17 · Rs 1,000 · by Ali",
      detail: "Cancelled items: Zinger ×2",
      change: { kind: "order", before: bill },
      createdAt: "2026-11-28T10:05:00.000Z",
    };
    const run = (logs: ActivityLog[], drawers: Parameters<typeof computeOwnerReport>[0]["drawers"] = []) =>
      computeOwnerReport({
        orders: [order],
        expenses: [],
        logs,
        drawers,
        from: new Date("2026-11-28T00:00:00.000Z"),
        to: new Date("2026-11-28T23:00:00.000Z"),
        fromKey: "2026-11-28",
        toKey: "2026-11-28",
      });
    const flagged = run([cancel]);
    assert.ok(flagged.flags.some((f) => f.kind === "cancelCash" && f.orderId === "o17"));
    const restored = run([cancel, log({})]);
    assert.ok(!restored.flags.some((f) => (f.kind === "cancelCash" || f.kind === "cancel") && f.orderId === "o17"));
    assert.ok(restored.events.some((e) => e.kind === "restore"));
    // Restored = a sale again: in the sales total, not in cancelled.
    assert.equal(restored.day.cancelledOrders, 0);
    // A drawer closed between the cancel and the restore: the hand-back was
    // already in that closed drawer — the flag stays for the owner to check.
    const closed = run([cancel, log({})], [
      {
        id: "d1",
        branchId: "main",
        date: "2026-11-28",
        openingBalance: 0,
        closingCount: 0,
        expectedCash: 0,
        difference: 0,
        status: "closed",
        openedBy: "staff1",
        openedByName: "Ali",
        openedAt: "2026-11-28T09:00:00.000Z",
        closedAt: "2026-11-28T10:07:00.000Z",
      } as Parameters<typeof computeOwnerReport>[0]["drawers"][number],
    ]);
    assert.ok(closed.flags.some((f) => f.kind === "cancelCash" && f.orderId === "o17"));
    // Undone on another business day (another drawer), even with no close
    // recorded in between (the day-end auto close runs late): flag kept.
    const nextDay = run([cancel, log({ createdAt: "2026-11-29T10:10:00.000Z" })]);
    assert.ok(nextDay.flags.some((f) => f.kind === "cancelCash" && f.orderId === "o17"));
  });
});
