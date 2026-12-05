import type {
  AppUser,
  DiscountType,
  Order,
  OrderItem,
  OrderType,
  PaymentMethod,
} from "@bravobites/domain";
import {
  amendOrderTotals,
  canMarkOrderPaid,
  canMarkOrderUnpaid,
  canRestoreOrder,
  canUndoRefund,
  isPaymentMethod,
  isWebSale,
  money,
  WEB_ORDER_CLIENT_ID_PREFIX,
  orderRefundableAmount,
  orderRefundedAmount,
  stockRecipeMap,
  withEditStockUse,
} from "@bravobites/domain";
import { orderItemsTotal, sanitizeOrderItems } from "@/lib/firestore";
import { cachedStockRecipes } from "@/lib/pos-catalog";
import { assertPcClockUsable, shopNow } from "@/lib/shop-clock";
import { notifyWebOrderCustomer } from "@/lib/web-orders/notify-client";
import { getQueuedMutation, getQueuedOrder, listActiveQueuedMutations, putQueuedMutation } from "./db";
import type { QueuedMutation } from "./types";

function newMutationId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `mut_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

async function enqueueMutation(
  m: Omit<
    QueuedMutation,
    "mutationId" | "occurredAt" | "enqueuedAt" | "updatedAt" | "status"
  > & {
    status?: QueuedMutation["status"];
    occurredAt?: string;
  },
): Promise<QueuedMutation> {
  const now = Date.now();
  const row: QueuedMutation = {
    ...m,
    mutationId: newMutationId(),
    occurredAt: m.occurredAt ?? shopNow().toISOString(),
    status: m.status ?? "pending",
    enqueuedAt: now,
    updatedAt: now,
  };
  await putQueuedMutation(row);
  return row;
}

/**
 * The order as this PC will leave it: the result of its latest change still in
 * the queue, else the order passed in. Screens can show an older copy (admin
 * lists don't merge the queue) — a new change must build on what is already
 * queued: a second refund of the same money, or a cancel that misses an edit's
 * items, must not slip through.
 */
async function latestQueuedOrder(order: Order): Promise<Order> {
  const pending = (await listActiveQueuedMutations())
    .filter((m) => m.orderId === order.id)
    .sort((a, b) => a.enqueuedAt - b.enqueuedAt);
  const last = pending[pending.length - 1];
  if (!last) return order;
  if (last.kind === "delete") throw new Error("This order is already deleted on this PC.");
  return last.orderAfter;
}

/** True while checkout create is still waiting for Firestore/stock. */
export async function isOrderCreatePending(orderId: string): Promise<boolean> {
  const q = await getQueuedOrder(orderId);
  if (!q) return false;
  return q.status !== "synced" || q.stockStatus !== "synced";
}

export type LocalEditInput = {
  order: Order;
  items: OrderItem[];
  user: AppUser;
  orderType: OrderType;
  paymentMethod: PaymentMethod;
  customerName: string;
  customerPhone: string;
  deliveryAddress: string;
  tableNumber: string;
  deliveryFee: number;
  discountType?: DiscountType | null;
  discountValue?: number | null;
};

function buildEditedOrder(input: LocalEditInput): Order {
  const items = sanitizeOrderItems(input.items);
  const orderType = input.orderType;
  const deliveryCharges =
    orderType === "delivery" ? money(input.deliveryFee) : 0;
  const discountProvided = input.discountType !== undefined;
  const nextDiscountType = discountProvided
    ? input.discountType
    : input.order.discountType;
  const nextDiscountValue = discountProvided
    ? money(input.discountValue ?? 0)
    : money(input.order.discountValue ?? 0);
  const hasDiscount = Boolean(nextDiscountType) && nextDiscountValue > 0;
  const totals = amendOrderTotals(
    {
      ...input.order,
      deliveryCharges,
      discountType: hasDiscount ? nextDiscountType : null,
      discountValue: hasDiscount ? nextDiscountValue : 0,
      discountAmount: hasDiscount ? input.order.discountAmount : 0,
    },
    orderItemsTotal(items),
  );
  const updatedAt = new Date().toISOString();
  return {
    ...input.order,
    items,
    orderType,
    paymentMethod: input.paymentMethod,
    customerName: input.customerName.trim() || undefined,
    customerPhone: input.customerPhone.trim() || undefined,
    deliveryAddress:
      orderType === "delivery"
        ? input.deliveryAddress.trim() || undefined
        : undefined,
    tableNumber:
      orderType === "dine-in"
        ? input.tableNumber.trim() || undefined
        : undefined,
    subtotal: totals.subtotal,
    taxAmount: totals.taxAmount > 0 ? totals.taxAmount : undefined,
    deliveryCharges: deliveryCharges > 0 ? deliveryCharges : undefined,
    ...(hasDiscount
      ? {
          discountType: nextDiscountType as DiscountType,
          discountValue: nextDiscountValue,
          discountAmount: totals.discountAmount,
        }
      : {
          discountType: undefined,
          discountValue: undefined,
          discountAmount: undefined,
        }),
    total: totals.total,
    updatedAt,
    updatedBy: input.user.uid,
    updatedByName: input.user.displayName || input.user.email,
  };
}

/**
 * Offline-safe edit / cancel / delete — design rules:
 * - The queued sale itself is never patched or dropped locally. It always
 *   reaches the cloud, then the change follows as its own mutation, so the
 *   cloud keeps the order, the cancel and the activity log (same as online —
 *   an offline sale can't vanish by cancelling it before sync).
 * - sync.ts runs a mutation only after its order is fully synced (order +
 *   stock), so a cancel/delete always restores stock that was really deducted.
 */

/** Queue an edit. Returns orderAfter for UI. Caller should kickSync(). */
export async function enqueueOrderEdit(input: LocalEditInput): Promise<Order> {
  const order = await latestQueuedOrder(input.order);
  if (order.status === "cancelled") throw new Error("This order is already cancelled.");
  if (orderRefundedAmount(order) > 0) {
    throw new Error("Refunded orders cannot be edited");
  }
  // Lines added by the edit take their recipe as of now; lines kept keep
  // what they were sold with (none stays none — never today's recipe).
  const recipes = await cachedStockRecipes();
  const items = withEditStockUse(order.items, input.items, recipes && stockRecipeMap(recipes));
  const orderAfter = buildEditedOrder({ ...input, items, order });
  const row = await enqueueMutation({
    kind: "edit",
    orderId: order.id,
    orderBefore: order,
    orderAfter,
    user: input.user,
  });
  // A web order's sale changed (after a call): its customer's page shows the new
  // bill, and the server pushes "Your order was updated" once if the bill changed.
  if (isWebSale(order)) {
    notifyWebCustomerWhenSynced(row.mutationId, order.id.slice(WEB_SALE_PREFIX.length));
  }
  return orderAfter;
}

export async function enqueueOrderCancel(params: {
  order: Order;
  user: AppUser;
}): Promise<Order> {
  const order = await latestQueuedOrder(params.order);
  if (order.status === "cancelled") throw new Error("This order is already cancelled.");
  const cancelAt = shopNow().toISOString();
  const orderAfter: Order = {
    ...order,
    status: "cancelled",
    cancelledAt: cancelAt,
    updatedAt: cancelAt,
    updatedBy: params.user.uid,
    updatedByName: params.user.displayName || params.user.email,
  };
  const row = await enqueueMutation({
    kind: "cancel",
    orderId: order.id,
    orderBefore: order,
    orderAfter,
    user: params.user,
    occurredAt: cancelAt,
  });
  if (isWebSale(order)) {
    notifyWebCustomerWhenSynced(row.mutationId, order.id.slice(WEB_SALE_PREFIX.length));
  }
  return orderAfter;
}

/** A confirmed web order's sale is orders/web_<webOrderId> (isWebSale). */
const WEB_SALE_PREFIX = WEB_ORDER_CLIENT_ID_PREFIX;

/**
 * A web order's sale was cancelled, restored or edited: tell the customer (push)
 * once the change is on the server — the notify route reads the sale there (an
 * edit that leaves the bill as it was pushes nothing). Watches this PC's
 * queue row while the tab is open (up to 30 min); a dropped cancel tells nobody.
 */
function notifyWebCustomerWhenSynced(mutationId: string, webOrderId: string): void {
  if (typeof window === "undefined") return;
  const started = Date.now();
  const check = async () => {
    const m = await getQueuedMutation(mutationId).catch(() => undefined);
    if (!m || m.outcome === "dropped") return;
    if (m.status === "synced") {
      notifyWebOrderCustomer(webOrderId);
      return;
    }
    if (Date.now() - started < 30 * 60_000) window.setTimeout(() => void check(), 4_000);
  };
  window.setTimeout(() => void check(), 1_500);
}

/**
 * Queue an undo of a cancel (order restored: a sale again, stock taken again).
 * Same people as the cancel (canRestoreOrder). Returns orderAfter for UI.
 * Caller should kickSync().
 */
export async function enqueueOrderRestore(params: {
  order: Order;
  user: AppUser;
  /** Shop business-day hours — the staff window, as for the cancel. */
  hours?: Parameters<typeof canRestoreOrder>[3];
}): Promise<Order> {
  const order = await latestQueuedOrder(params.order);
  if (order.status !== "cancelled") throw new Error("This order is not cancelled.");
  if (!canRestoreOrder(params.user, order, shopNow().getTime(), params.hours)) {
    throw new Error("You can't restore this order.");
  }
  // Undoing this PC's own cancel that is still queued? Tie them together.
  const pending = (await listActiveQueuedMutations())
    .filter((m) => m.orderId === order.id)
    .sort((a, b) => a.enqueuedAt - b.enqueuedAt);
  const last = pending[pending.length - 1];
  const restoresCancelId = last?.kind === "cancel" ? last.mutationId : undefined;
  const now = shopNow().toISOString();
  const orderAfter: Order = {
    ...order,
    status: "completed",
    restoredCount: (order.restoredCount ?? 0) + 1,
    restores: [
      ...(order.restores ?? []),
      { cancelAt: order.cancelledAt ?? order.updatedAt ?? order.createdAt, at: now },
    ],
    updatedAt: now,
    updatedBy: params.user.uid,
    updatedByName: params.user.displayName || params.user.email,
  };
  const row = await enqueueMutation({
    kind: "restore",
    orderId: order.id,
    orderBefore: order,
    orderAfter,
    user: params.user,
    ...(restoresCancelId ? { restoresCancelId } : {}),
    occurredAt: now,
  });
  // A web order's sale is back: its customer (told "cancelled") hears it is on again.
  if (isWebSale(order)) {
    notifyWebCustomerWhenSynced(row.mutationId, order.id.slice(WEB_SALE_PREFIX.length));
  }
  return orderAfter;
}

/**
 * Queue an undo of the order's refund(s) — OWNER ONLY. The refunded money is
 * back (refundAmount → 0); a full refund's stock is taken again. The order can
 * then be edited. Returns orderAfter for UI. Caller should kickSync().
 */
export async function enqueueOrderUnrefund(params: { order: Order; user: AppUser }): Promise<Order> {
  // The time decides which drawer gets the money back.
  assertPcClockUsable();
  const order = await latestQueuedOrder(params.order);
  if (!canUndoRefund(params.user, order)) throw new Error("Only the owner can undo a refund.");
  const now = shopNow().toISOString();
  const amount = money(order.refundAmount ?? 0);
  const full = orderRefundableAmount(order) <= 0;
  const orderAfter: Order = {
    ...order,
    refundAmount: 0,
    refundUndos: [...(order.refundUndos ?? []), { amount, at: now }],
    ...(full ? { restoredCount: (order.restoredCount ?? 0) + 1 } : {}),
    updatedAt: now,
    updatedBy: params.user.uid,
    updatedByName: params.user.displayName || params.user.email,
  };
  await enqueueMutation({
    kind: "unrefund",
    orderId: order.id,
    orderBefore: order,
    orderAfter,
    user: params.user,
    occurredAt: now,
  });
  return orderAfter;
}

export async function enqueueOrderDelete(params: {
  order: Order;
  user: AppUser;
}): Promise<void> {
  const order = await latestQueuedOrder(params.order);
  await enqueueMutation({
    kind: "delete",
    orderId: order.id,
    orderBefore: order,
    orderAfter: order,
    user: params.user,
  });
}

export async function enqueueOrderRefund(params: {
  order: Order;
  user: AppUser;
  refundAmount: number;
  refundReason: string;
}): Promise<Order> {
  if (await isOrderCreatePending(params.order.id)) {
    throw new Error(
      "Wait until this sale finishes syncing before refunding.",
    );
  }
  const order = await latestQueuedOrder(params.order);
  if (order.status === "cancelled") throw new Error("Cancelled orders cannot be refunded");
  // No money came in yet — nothing to give back. Lower the bill by editing
  // the items / discount, or cancel the order (i18n: unpaidRefundBlocked).
  if (order.paymentStatus === "pending") {
    throw new Error("Payment is pending — no refund. Edit the items or cancel the order.");
  }
  const amount = money(params.refundAmount);
  // Checked against what this PC already refunded — sync would drop the extra
  // silently, after the cash was handed over.
  if (amount > orderRefundableAmount(order)) {
    throw new Error("Refund amount is more than the remaining balance");
  }
  const lifetime = money((order.refundAmount ?? 0) + amount);
  const refundedAt = shopNow().toISOString();
  const orderAfter: Order = {
    ...order,
    refundAmount: lifetime,
    refundReason: params.refundReason.trim(),
    refundedAt,
    // Same entry sync writes (refundOrder) — the drawer counts it by its time.
    refunds: [...(order.refunds ?? []), { amount, at: refundedAt }],
    refundedBy: params.user.uid,
    refundedByName: params.user.displayName || params.user.email,
    refundCount: (order.refundCount ?? 0) + 1,
  };
  await enqueueMutation({
    kind: "refund",
    orderId: order.id,
    orderBefore: order,
    orderAfter,
    refundAmount: amount,
    refundReason: params.refundReason.trim(),
    user: params.user,
    // One time for the local entry and the uploaded one (refundOrder's occurredAt).
    occurredAt: refundedAt,
  });
  return orderAfter;
}

/**
 * Queue a payment change (its own action — never part of an edit):
 * - to "paid": a payment-pending order was paid, with `method`. Anyone active
 *   with access to the order's branch, any order age, any creator.
 * - to "pending": OWNER ONLY — a paid order back to payment pending.
 * The tap time (shop clock) is the order's paidAt here and on upload, so the
 * cash lands in the drawer of the moment it was taken, not of the sync.
 * Allowed while the sale itself is still queued: sync runs it once the order
 * doc is on the cloud. Returns orderAfter for UI. Caller should kickSync().
 */
export async function enqueueOrderPayment(params: {
  order: Order;
  user: AppUser;
  to: "paid" | "pending";
  /** Required for "paid": how the customer actually paid. */
  method?: PaymentMethod;
}): Promise<Order> {
  // The time decides which drawer / day gets the cash.
  assertPcClockUsable();
  const { user, to } = params;
  const order = await latestQueuedOrder(params.order);
  if (order.status === "cancelled") throw new Error("This order is already cancelled.");
  const unpaid = order.paymentStatus === "pending";
  let orderAfter: Order;
  const occurredAt = shopNow().toISOString();
  const byName = user.displayName || user.email;
  if (to === "paid") {
    if (!unpaid) throw new Error("This order is already paid.");
    if (!isPaymentMethod(params.method)) throw new Error("Choose how the order was paid");
    if (!canMarkOrderPaid(user, order)) {
      throw new Error("You can't take payments for this branch.");
    }
    const { paymentStatus: _drop, ...rest } = order;
    void _drop;
    orderAfter = {
      ...rest,
      paymentMethod: params.method,
      paidAt: occurredAt,
      paidBy: user.uid,
      paidByName: byName,
    };
  } else {
    if (unpaid) throw new Error("This order's payment is already pending.");
    if ((order.refundAmount ?? 0) > 0) {
      throw new Error("A refunded order can't be set back to payment pending.");
    }
    if (user.role !== "owner" || !canMarkOrderUnpaid(user, order)) {
      throw new Error("Only the owner can set a payment back to pending.");
    }
    const { paidAt: _a, paidBy: _b, paidByName: _c, ...rest } = order;
    void _a;
    void _b;
    void _c;
    orderAfter = { ...rest, paymentStatus: "pending" };
  }
  await enqueueMutation({
    kind: "payment",
    orderId: order.id,
    orderBefore: order,
    orderAfter,
    paymentTo: to,
    ...(to === "paid" ? { paidMethod: params.method } : {}),
    user,
    // One time for the local entry and the uploaded paidAt / activity log.
    occurredAt,
  });
  return orderAfter;
}
