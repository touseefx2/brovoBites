/**
 * `webOrders/{id}` doc → WebOrder. Works for both SDKs (client and Admin):
 * any value with `toDate()` is a Firestore Timestamp.
 */
import {
  cleanWebOrderBillLines,
  type CartLine,
  type WebOrder,
  type WebOrderCancelReason,
  type WebOrderDeliveryPay,
  type WebOrderFulfilment,
  type WebOrderLocation,
  type WebOrderType,
} from "@bravobites/domain";

type Data = Record<string, unknown>;

/** Counter reasons + "customer" (the customer cancelled it from the website). */
const CANCEL_REASONS: ReadonlySet<string> = new Set<WebOrderCancelReason>([
  "busy",
  "unavailable",
  "fake",
  "other",
  "customer",
]);

export function tsToIso(v: unknown): string | undefined {
  if (!v) return undefined;
  if (typeof v === "string") return v;
  const d = (v as { toDate?: () => Date }).toDate?.();
  return d instanceof Date && Number.isFinite(d.getTime()) ? d.toISOString() : undefined;
}

const str = (v: unknown) => (typeof v === "string" ? v : "");
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
const optNum = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
/** A money amount of the Confirm snapshot: a number >= 0, else absent. */
const optAmount = (v: unknown) => {
  const n = optNum(v);
  return n != null && n >= 0 ? n : undefined;
};

function parseLocation(v: unknown): WebOrderLocation | undefined {
  const o = v as Data | null;
  if (!o || typeof o !== "object") return undefined;
  const lat = optNum(o.lat);
  const lng = optNum(o.lng);
  if (lat == null || lng == null) return undefined;
  return { lat, lng, accuracyM: num(o.accuracyM) };
}

export function parseWebOrder(id: string, d: Data): WebOrder {
  const status = d.status === "confirmed" || d.status === "cancelled" ? d.status : "new";
  const handledAt = tsToIso(d.handledAt);
  const fulfilledAt = tsToIso(d.fulfilledAt);
  const addressChangedAt = tsToIso(d.addressChangedAt);
  const loc = parseLocation(d.deliveryLocation);
  const confirmedLines = cleanWebOrderBillLines(d.confirmedLines);
  return {
    id,
    branchId: str(d.branchId),
    branchName: str(d.branchName),
    status,
    orderType: d.orderType === "delivery" ? "delivery" : "pickup",
    customerName: str(d.customerName),
    customerPhone: str(d.customerPhone),
    ...(str(d.deliveryAddress) ? { deliveryAddress: str(d.deliveryAddress) } : {}),
    ...(addressChangedAt ? { addressChangedAt } : {}),
    ...(loc ? { deliveryLocation: loc } : {}),
    ...(optNum(d.distanceKm) != null ? { distanceKm: optNum(d.distanceKm) } : {}),
    ...(typeof d.freeDelivery === "boolean" ? { freeDelivery: d.freeDelivery } : {}),
    ...(str(d.note) ? { note: str(d.note) } : {}),
    ...(d.payBy === "easypaisa" ? { payBy: "easypaisa" as const } : {}),
    lines: Array.isArray(d.lines) ? (d.lines as CartLine[]) : [],
    subtotal: num(d.subtotal),
    taxPercent: num(d.taxPercent),
    taxAmount: num(d.taxAmount),
    total: num(d.total),
    createdAt: tsToIso(d.createdAtServer) ?? tsToIso(d.createdAt) ?? "",
    ...(str(d.handledBy) ? { handledBy: str(d.handledBy) } : {}),
    ...(str(d.handledByName) ? { handledByName: str(d.handledByName) } : {}),
    ...(str(d.handledDeviceId) ? { handledDeviceId: str(d.handledDeviceId) } : {}),
    ...(handledAt ? { handledAt } : {}),
    ...(str(d.orderId) ? { orderId: str(d.orderId) } : {}),
    ...(optNum(d.readyInMin) ? { readyInMin: optNum(d.readyInMin) } : {}),
    ...(optNum(d.confirmedDeliveryCharges) != null
      ? { confirmedDeliveryCharges: optNum(d.confirmedDeliveryCharges) }
      : {}),
    ...(d.deliveryPay === "bill" || d.deliveryPay === "rider"
      ? { deliveryPay: d.deliveryPay as WebOrderDeliveryPay }
      : {}),
    ...(optNum(d.confirmedTotal) != null ? { confirmedTotal: optNum(d.confirmedTotal) } : {}),
    ...(confirmedLines ? { confirmedLines } : {}),
    ...(optAmount(d.confirmedSubtotal) != null ? { confirmedSubtotal: optAmount(d.confirmedSubtotal) } : {}),
    ...(optAmount(d.confirmedTaxAmount) != null ? { confirmedTaxAmount: optAmount(d.confirmedTaxAmount) } : {}),
    ...(optAmount(d.confirmedDiscount) != null ? { confirmedDiscount: optAmount(d.confirmedDiscount) } : {}),
    ...(d.confirmedOrderType === "pickup" || d.confirmedOrderType === "delivery"
      ? { confirmedOrderType: d.confirmedOrderType as WebOrderType }
      : {}),
    ...(CANCEL_REASONS.has(str(d.cancelReason)) ? { cancelReason: str(d.cancelReason) as WebOrderCancelReason } : {}),
    ...(d.fulfilment === "ready" || d.fulfilment === "out" || d.fulfilment === "done"
      ? { fulfilment: d.fulfilment as WebOrderFulfilment }
      : {}),
    ...(fulfilledAt ? { fulfilledAt } : {}),
    ...(str(d.fulfilledByName) ? { fulfilledByName: str(d.fulfilledByName) } : {}),
  };
}
