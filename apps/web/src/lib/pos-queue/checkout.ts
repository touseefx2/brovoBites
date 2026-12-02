import {
  computeOrderTotals,
  stockRecipeMap,
  toOrderItems,
  withStockUse,
  type Order,
} from "@bravobites/domain";
import { orderItemsTotal } from "@/lib/firestore";
import { cachedStockRecipes } from "@/lib/pos-catalog";
import { assertPcClockUsable, takeClockStamp } from "@/lib/shop-clock";
import { allocateAndEnqueueOrder } from "./db";
import type { EnqueueCheckoutInput, QueuedOrder } from "./types";
import { queuedToOrder } from "./types";

function newClientId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `pos_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Persist sale locally and return the Order used for print / UI.
 * Does not touch Firestore — caller must kickSync afterwards.
 * Intentionally does not await the network (instant checkout / print).
 */
export async function enqueueCheckout(
  input: EnqueueCheckoutInput,
): Promise<Order> {
  assertPcClockUsable();
  // Each line's stock recipe copied on now (this PC's copy, works offline), so
  // what the sale takes can't change before it syncs or is given back.
  // Read before the number is taken: that step must not await anything.
  const recipes = await cachedStockRecipes();
  const items = withStockUse(toOrderItems(input.lines), recipes && stockRecipeMap(recipes));
  const taxPercent = input.taxPercent ?? 0;
  const totals = computeOrderTotals({
    subtotal: orderItemsTotal(items),
    taxPercent,
    taxAmount: input.taxAmount,
    deliveryCharges: input.deliveryCharges,
    discountType: input.discountType,
    discountValue: input.discountValue,
    discountAmount: input.discountAmount,
  });

  const customerName = (input.customerName || "").trim();
  const altCustomerName = (input.altCustomerName || "").trim();
  const customerPhone = (input.customerPhone || "").trim();
  const deliveryAddress =
    input.orderType === "delivery"
      ? (input.deliveryAddress || "").trim()
      : "";
  const tableNumber =
    input.orderType === "dine-in" ? (input.tableNumber || "").trim() : "";
  const branchLabel = (input.branchName || "").trim();
  // Payment pending: customer name / phone optional (the shop's choice).
  const unpaid = input.paymentStatus === "pending";

  const clientId = input.clientId || newClientId();
  const { at, stamp } = takeClockStamp();
  const now = at.getTime();
  const createdAt = at.toISOString();

  // Number + enqueue are one atomic step — see allocateAndEnqueueOrder.
  const queued = await allocateAndEnqueueOrder((orderNumber): QueuedOrder => ({
    clientId,
    orderNumber,
    branchId: input.branchId,
    ...(branchLabel ? { branchName: branchLabel } : {}),
    orderType: input.orderType,
    ...(customerName ? { customerName } : {}),
    ...(altCustomerName && customerName ? { altCustomerName } : {}),
    ...(input.nameBy === "counter" && customerName ? { nameBy: "counter" as const } : {}),
    ...(input.addressBy === "counter" && deliveryAddress ? { addressBy: "counter" as const } : {}),
    ...(customerPhone ? { customerPhone } : {}),
    ...(deliveryAddress ? { deliveryAddress } : {}),
    ...(tableNumber ? { tableNumber } : {}),
    items,
    subtotal: totals.subtotal,
    ...(totals.taxAmount > 0 ? { taxAmount: totals.taxAmount } : {}),
    ...(taxPercent > 0 ? { taxPercent } : {}),
    ...(totals.deliveryCharges > 0
      ? { deliveryCharges: totals.deliveryCharges }
      : {}),
    ...(totals.discountAmount > 0
      ? {
          discountType: input.discountType,
          discountValue: input.discountValue,
          discountAmount: totals.discountAmount,
        }
      : {}),
    total: totals.total,
    paymentMethod: input.paymentMethod,
    // Only when pending, so a paid sale's row stays exactly as before.
    ...(unpaid ? { paymentStatus: "pending" as const } : {}),
    createdBy: input.user.uid,
    createdByName: input.user.displayName || input.user.email,
    createdByEmail: input.user.email || "",
    createdAt,
    clock: stamp,
    status: "pending",
    stockStatus: "pending",
    enqueuedAt: now,
    updatedAt: now,
  }), input.clientId);

  return queuedToOrder(queued);
}
