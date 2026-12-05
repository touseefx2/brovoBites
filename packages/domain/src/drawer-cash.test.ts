import { describe, expect, it } from "vitest";
import { drawerCash, drawerWindow, isDrawerExpense, refundsInWindow, type DrawerWindow } from "./drawer-cash";
import { money } from "./money";
import type { CashDrawerSession, Expense, Order } from "./types";

// Business day 2026-11-25: 10:00Z → next day 05:00Z (a plain window is enough here).
const DAY = "2026-11-25";
const FROM = Date.parse("2026-11-25T10:00:00.000Z");
const TO = Date.parse("2026-11-26T05:00:00.000Z");
const WIN: DrawerWindow = { fromMs: FROM, toMs: TO, reopened: false };
const TODAY = "2026-11-25T12:00:00.000Z";
const LATER = "2026-11-25T15:00:00.000Z";
const YESTERDAY = "2026-11-24T12:00:00.000Z";
const OWNER = "owner1";

let n = 0;
function order(over: Partial<Order>): Order {
  n += 1;
  return {
    id: `o${n}`,
    branchId: "b1",
    orderNumber: n,
    items: [],
    subtotal: over.total ?? 1000,
    total: 1000,
    paymentMethod: "cash",
    status: "completed",
    createdBy: "staff1",
    createdByName: "Ali",
    createdAt: TODAY,
    ...over,
  };
}

function expense(over: Partial<Expense>): Expense {
  return {
    id: `e${n++}`,
    branchId: "b1",
    category: "other",
    description: "",
    amount: 200,
    date: DAY,
    createdBy: "staff1",
    createdByName: "Ali",
    createdAt: TODAY,
    ...over,
  };
}

function run(orders: Order[], expenses: Expense[] = [], opening = 0) {
  return drawerCash({
    dateKey: DAY,
    window: WIN,
    dayStartMs: FROM,
    ownerUids: new Set([OWNER]),
    orders,
    expenses,
    openingBalance: opening,
  });
}

/** The drawer formula from before payment status existed — legacy orders must match it exactly. */
function legacyExpected(orders: Order[], expenses: Expense[], opening: number): number {
  const inWindow = (iso: string | undefined) => {
    const t = iso ? new Date(iso).getTime() : NaN;
    return t >= FROM && t <= TO;
  };
  const cash = orders.filter((o) => o.paymentMethod === "cash");
  const sold = cash.filter((o) => inWindow(o.createdAt)).reduce((s, o) => s + o.total, 0);
  const earlier = (o: Order) => new Date(o.createdAt).getTime() < FROM;
  const cancelled = cash
    .filter(
      (o) =>
        o.status === "cancelled" &&
        inWindow(o.updatedAt ?? o.createdAt) &&
        (!earlier(o) || (!!o.updatedBy && o.updatedBy === OWNER)),
    )
    .reduce((s, o) => s + Math.max(0, o.total - (o.refundAmount ?? 0)), 0);
  const refunds = cash.reduce((s, o) => s + refundsInWindow(o, inWindow), 0);
  const exp = expenses.filter((e) => e.date === DAY).reduce((s, e) => s + e.amount, 0);
  return money(opening + sold - cancelled - exp - refunds);
}

describe("drawerCash — legacy orders (no payment fields)", () => {
  const legacy = [
    order({ total: 1000 }),
    order({ total: 500, paymentMethod: "card" }),
    order({ total: 300, status: "cancelled", updatedAt: LATER, updatedBy: "staff1" }),
    order({ total: 800, refundAmount: 100, refunds: [{ amount: 100, at: LATER }] }),
    // Earlier day's sale cancelled today: by staff ignored, by owner counted.
    order({ total: 400, createdAt: YESTERDAY, status: "cancelled", updatedAt: LATER, updatedBy: "staff1" }),
    order({ total: 250, createdAt: YESTERDAY, status: "cancelled", updatedAt: LATER, updatedBy: OWNER }),
    // Earlier day's sale refunded today.
    order({ total: 600, createdAt: YESTERDAY, refundAmount: 50, refunds: [{ amount: 50, at: LATER }] }),
  ];
  const expenses = [expense({ amount: 200 }), expense({ amount: 999, date: "2026-11-24" })];

  it("matches the old formula exactly", () => {
    const r = run(legacy, expenses, 5000);
    expect(r.expected).toBe(legacyExpected(legacy, expenses, 5000));
    // 5000 + (1000 + 300 + 800 − 300 − 250) − 200 − (100 + 50)
    expect(r.expected).toBe(6200);
    expect(r.collected).toBe(0);
    expect(r.unpaid).toBe(0);
    expect(r.unpaidOrders).toBe(0);
  });
});

describe("drawerCash — expenses paid from the drawer or not", () => {
  it("an expense paid by bank / own pocket is not taken from the drawer", () => {
    const r = run([order({ total: 1000 })], [expense({ amount: 200 }), expense({ amount: 30000, category: "rent", fromDrawer: false })], 5000);
    expect(r.cashExpenses).toBe(200);
    expect(r.otherExpenses).toBe(30000);
    expect(r.otherExpenseCount).toBe(1);
    expect(r.expected).toBe(5800);
  });

  it("missing field (older expenses) and fromDrawer: true both come out of the drawer", () => {
    const r = run([], [expense({ amount: 200 }), expense({ amount: 300, fromDrawer: true })], 1000);
    expect(r.cashExpenses).toBe(500);
    expect(r.otherExpenses).toBe(0);
    expect(r.otherExpenseCount).toBe(0);
    expect(r.expected).toBe(500);
  });

  it("only the drawer's own day counts, either way", () => {
    const r = run([], [expense({ amount: 400, fromDrawer: false, date: "2026-11-24" }), expense({ amount: 100, fromDrawer: false })]);
    expect(r.otherExpenses).toBe(100);
    expect(r.otherExpenseCount).toBe(1);
    expect(r.cashExpenses).toBe(0);
  });

  it("a reopened drawer counts only expenses entered after the earlier close", () => {
    const reopened: DrawerWindow = { fromMs: Date.parse(LATER), toMs: TO, reopened: true };
    const r = drawerCash({
      dateKey: DAY,
      window: reopened,
      dayStartMs: FROM,
      ownerUids: new Set([OWNER]),
      orders: [],
      expenses: [
        expense({ amount: 50, fromDrawer: false, createdAt: TODAY }),
        expense({ amount: 70, fromDrawer: false, createdAt: "2026-11-25T16:00:00.000Z" }),
        expense({ amount: 20, createdAt: "2026-11-25T16:00:00.000Z" }),
      ],
      openingBalance: 100,
    });
    expect(r.otherExpenses).toBe(70);
    expect(r.cashExpenses).toBe(20);
    expect(r.expected).toBe(80);
  });
});

describe("isDrawerExpense", () => {
  it("is false only when marked fromDrawer: false", () => {
    expect(isDrawerExpense({})).toBe(true);
    expect(isDrawerExpense({ fromDrawer: true })).toBe(true);
    expect(isDrawerExpense({ fromDrawer: false })).toBe(false);
  });
});

describe("drawerCash — payment pending / paid later", () => {
  it("a cash sale still payment pending is not in the drawer", () => {
    const pending = order({ total: 700, paymentStatus: "pending", customerName: "Bilal" });
    const r = run([order({ total: 1000 }), pending]);
    expect(r.expected).toBe(1000);
    expect(r.cashSales).toBe(1000);
    expect(r.unpaid).toBe(700);
    expect(r.unpaidOrders).toBe(1);
  });

  it("sold pending and paid in cash the same day counts once (as collected)", () => {
    const o = order({ total: 700, createdAt: TODAY, paidAt: LATER, paidBy: "staff2" });
    const r = run([o]);
    expect(r.cashSales).toBe(0);
    expect(r.collected).toBe(700);
    expect(r.expected).toBe(700);
    expect(r.unpaid).toBe(0);
  });

  it("an earlier day's credit sale paid today in cash counts today, not on its sale day", () => {
    const o = order({ total: 900, createdAt: YESTERDAY, paidAt: LATER });
    expect(run([o]).expected).toBe(900);
    expect(run([o]).collectedOrders).toBe(1);
    // Yesterday's drawer: neither sold (credit) nor collected there.
    const y = drawerCash({
      dateKey: "2026-11-24",
      window: { fromMs: Date.parse("2026-11-24T10:00:00.000Z"), toMs: Date.parse("2026-11-25T05:00:00.000Z"), reopened: false },
      dayStartMs: Date.parse("2026-11-24T10:00:00.000Z"),
      ownerUids: new Set(),
      orders: [o],
      expenses: [],
      openingBalance: 0,
    });
    expect(y.expected).toBe(0);
  });

  it("paid later by card never reaches the cash drawer", () => {
    const o = order({ total: 900, createdAt: YESTERDAY, paidAt: LATER, paymentMethod: "card" });
    expect(run([o]).expected).toBe(0);
  });

  it("a cancelled pending order hands no cash back", () => {
    const o = order({ total: 500, paymentStatus: "pending", status: "cancelled", updatedAt: LATER, updatedBy: "staff1" });
    const r = run([order({ total: 1000 }), o]);
    expect(r.expected).toBe(1000);
    expect(r.unpaid).toBe(0);
  });

  it("an old credit sale paid today and cancelled today by staff nets to nothing", () => {
    const o = order({
      total: 500,
      createdAt: "2026-11-22T12:00:00.000Z",
      paidAt: TODAY,
      status: "cancelled",
      updatedAt: LATER,
      updatedBy: "staff1",
    });
    const r = run([o]);
    expect(r.collected).toBe(500);
    expect(r.expected).toBe(0);
  });

  it("a credit sale paid on an earlier day and cancelled today by staff is ignored (like an earlier sale)", () => {
    const o = order({
      total: 500,
      createdAt: "2026-11-22T12:00:00.000Z",
      paidAt: YESTERDAY,
      status: "cancelled",
      updatedAt: LATER,
      updatedBy: "staff1",
    });
    expect(run([o]).expected).toBe(0);
    // …but counted when an owner cancelled it.
    expect(run([{ ...o, updatedBy: OWNER }]).expected).toBe(-500);
  });

  it("an order paid at checkout then set back to pending by the owner leaves the drawer", () => {
    const o = order({ total: 600, paymentStatus: "pending" });
    expect(run([o]).expected).toBe(0);
  });

  it("refunds after a later payment leave at their own time", () => {
    const o = order({
      total: 1000,
      createdAt: YESTERDAY,
      paidAt: TODAY,
      refundAmount: 200,
      refunds: [{ amount: 200, at: LATER }],
    });
    expect(run([o]).expected).toBe(800);
  });
});

describe("drawerWindow", () => {
  const hours = { start: "15:00", end: "10:00" } as const;
  const session = (over: Partial<CashDrawerSession>): CashDrawerSession => ({
    id: "s1",
    branchId: "b1",
    date: DAY,
    openingBalance: 0,
    closingCount: null,
    expectedCash: null,
    difference: null,
    status: "open",
    openedBy: "u",
    openedByName: "U",
    openedAt: TODAY,
    ...over,
  });
  it("starts at the day start, or at an earlier close the same day", () => {
    const open = session({ openedAt: LATER });
    const w = drawerWindow(open, [open], hours);
    expect(w.reopened).toBe(false);
    const closed = session({ id: "s0", status: "closed", closedAt: "2026-11-25T14:00:00.000Z" });
    const w2 = drawerWindow(open, [open, closed], hours);
    expect(w2.reopened).toBe(true);
    expect(w2.fromMs).toBe(Date.parse("2026-11-25T14:00:00.000Z"));
    expect(w2.toMs).toBe(w.toMs);
  });
});

describe("drawerCash — restore (cancel undone)", () => {
  // The day split in two drawers: W1 10:00→14:00, W2 14:00→next day 05:00.
  const MID = Date.parse("2026-11-25T14:00:00.000Z");
  const W1: DrawerWindow = { fromMs: FROM, toMs: MID - 1, reopened: false };
  const W2: DrawerWindow = { fromMs: MID, toMs: TO, reopened: true };
  const at = (hhmm: string) => `2026-11-25T${hhmm}:00.000Z`;
  const pair = (cancel: string, restore: string) => ({ cancelAt: at(cancel), at: at(restore) });
  const inDrawer = (win: DrawerWindow, orders: Order[]) =>
    drawerCash({
      dateKey: DAY,
      window: win,
      dayStartMs: FROM,
      ownerUids: new Set([OWNER]),
      orders,
      expenses: [],
      openingBalance: 0,
    }).expected;

  it("sold, cancelled and restored in one drawer: counted once, like a normal sale", () => {
    const o = order({ createdAt: at("12:00"), restores: [pair("12:05", "12:10")], restoredCount: 1 });
    expect(inDrawer(W1, [o])).toBe(1000);
    expect(run([o]).expected).toBe(1000);
  });

  it("cancelled in the sale's drawer, restored after it closed: the new drawer takes the cash", () => {
    const o = order({ createdAt: at("12:00"), restores: [pair("12:05", "15:00")], restoredCount: 1 });
    expect(inDrawer(W1, [o])).toBe(0); // sale − cancel (as it closed)
    expect(inDrawer(W2, [o])).toBe(1000);
  });

  it("sold in an earlier drawer, cancelled and restored in this one: nets to nothing here", () => {
    const o = order({ createdAt: at("12:00"), restores: [pair("15:00", "15:10")], restoredCount: 1 });
    expect(inDrawer(W1, [o])).toBe(1000);
    expect(inDrawer(W2, [o])).toBe(0);
  });

  it("restored, then cancelled again in the same drawer: the second cancel hands back what the restore took", () => {
    const o = order({
      status: "cancelled",
      createdAt: at("12:00"),
      restores: [pair("12:05", "15:00")],
      cancelledAt: at("15:30"),
      updatedAt: at("15:30"),
      restoredCount: 1,
    });
    expect(inDrawer(W1, [o])).toBe(0);
    expect(inDrawer(W2, [o])).toBe(0);
    expect(run([o]).expected).toBe(0);
  });

  it("two cancel/restore cycles across a closed drawer: every take-in counts", () => {
    const o = order({ createdAt: at("12:00"), restores: [pair("12:05", "15:00"), pair("15:30", "15:40")], restoredCount: 2 });
    expect(inDrawer(W1, [o])).toBe(0);
    expect(inDrawer(W2, [o])).toBe(1000); // +1000 −1000 +1000
  });

  it("a still-pending credit sale: neither the cancel nor the restore moves cash", () => {
    const o = order({ paymentStatus: "pending", restores: [pair("12:05", "15:00")], restoredCount: 1 });
    expect(inDrawer(W1, [o])).toBe(0);
    expect(inDrawer(W2, [o])).toBe(0);
  });

  it("paid later, cancelled, restored in another drawer: collected at paidAt, hand-back and take-in each in their drawer", () => {
    const o = order({ createdAt: at("11:00"), paidAt: at("12:00"), restores: [pair("13:00", "15:00")], restoredCount: 1 });
    expect(inDrawer(W1, [o])).toBe(0); // collected 1000 − cancel 1000
    expect(inDrawer(W2, [o])).toBe(1000);
  });

  it("a refund before the cancel: only what was left goes back and comes in again", () => {
    const o = order({
      createdAt: at("12:00"),
      refundAmount: 300,
      refunds: [{ amount: 300, at: at("12:01") }],
      restores: [pair("12:05", "15:00")],
      restoredCount: 1,
    });
    expect(inDrawer(W1, [o])).toBe(0); // 1000 − 300 − 700
    expect(inDrawer(W2, [o])).toBe(700);
  });

  it("a refund after the restore leaves at its own time — never twice", () => {
    const o = order({
      createdAt: at("12:00"),
      refundAmount: 300,
      refunds: [{ amount: 300, at: at("15:30") }],
      restores: [pair("12:05", "15:00")],
      restoredCount: 1,
    });
    expect(inDrawer(W1, [o])).toBe(0);
    expect(inDrawer(W2, [o])).toBe(700); // +1000 in, −300 refund
  });

  it("a stale cancelledAt (from before the latest restore) is ignored: updatedAt is that cancel's time", () => {
    const o = order({
      status: "cancelled",
      createdAt: at("12:00"),
      restores: [pair("12:05", "13:00")],
      cancelledAt: at("12:05"),
      updatedAt: at("15:00"),
      restoredCount: 1,
    });
    expect(inDrawer(W1, [o])).toBe(1000); // sale − cancel + restore
    expect(inDrawer(W2, [o])).toBe(-1000); // the second cancel hands it back here
  });

  it("cancel time: cancelledAt wins over updatedAt", () => {
    const o = order({ status: "cancelled", createdAt: at("12:00"), cancelledAt: at("12:05"), updatedAt: at("15:00") });
    expect(inDrawer(W1, [o])).toBe(0);
    expect(inDrawer(W2, [o])).toBe(0);
  });
});

describe("drawerCash — refund undone by the owner", () => {
  const MID = Date.parse("2026-11-25T14:00:00.000Z");
  const W1: DrawerWindow = { fromMs: FROM, toMs: MID - 1, reopened: false };
  const W2: DrawerWindow = { fromMs: MID, toMs: TO, reopened: true };
  const at = (hhmm: string) => `2026-11-25T${hhmm}:00.000Z`;
  const inDrawer = (win: DrawerWindow, orders: Order[]) =>
    drawerCash({ dateKey: DAY, window: win, dayStartMs: FROM, ownerUids: new Set([OWNER]), orders, expenses: [], openingBalance: 0 }).expected;

  it("refund in one drawer, undone in the next: the money left then and came back later", () => {
    const o = order({
      createdAt: at("12:00"),
      refundAmount: 0, // undone
      refunds: [{ amount: 300, at: at("12:30") }],
      refundUndos: [{ amount: 300, at: at("15:00") }],
    });
    expect(inDrawer(W1, [o])).toBe(700);
    expect(inDrawer(W2, [o])).toBe(300);
    expect(run([o]).expected).toBe(1000);
    // Shown as two lines, both in Expected: refunds out, refunds undone back.
    const whole = run([o]);
    expect(whole.cashRefunds).toBe(300);
    expect(whole.refundsUndone).toBe(300);
  });

  it("refund and undo in the same drawer net to nothing", () => {
    const o = order({ refundAmount: 0, refunds: [{ amount: 1000, at: at("12:30") }], refundUndos: [{ amount: 1000, at: at("12:40") }] });
    expect(inDrawer(W1, [o])).toBe(1000);
  });

  it("undone, then refunded again: both refunds and the undo each at their own time", () => {
    const o = order({
      createdAt: at("12:00"),
      refundAmount: 200,
      refunds: [{ amount: 300, at: at("12:30") }, { amount: 200, at: at("15:30") }],
      refundUndos: [{ amount: 300, at: at("15:00") }],
    });
    expect(inDrawer(W1, [o])).toBe(700);
    expect(inDrawer(W2, [o])).toBe(100); // +300 back, −200 out
  });

  it("an undone refund then a cancel: the cancel hands back the whole bill", () => {
    const o = order({
      status: "cancelled",
      createdAt: at("12:00"),
      refundAmount: 0,
      refunds: [{ amount: 300, at: at("12:30") }],
      refundUndos: [{ amount: 300, at: at("12:40") }],
      cancelledAt: at("12:50"),
      updatedAt: at("12:50"),
    });
    expect(inDrawer(W1, [o])).toBe(0);
  });
});
