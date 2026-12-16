/**
 * Pure pieces of the web-order routes: the secret check and the customer's
 * view of an order (unit-tested in web-order-view.test.ts).
 */
import { createHash, timingSafeEqual } from "node:crypto";
import type { DocumentData } from "firebase-admin/firestore";
import {
  branchMapsUrl,
  cleanParts,
  partsSignature,
  webOrderPublicStatus,
  webOrderReadyAt,
  type OrderItem,
  type WebOrder,
  type WebOrderBillLine,
  type WebOrderPublicStatus,
  type WebOrderType,
} from "@bravobites/domain";
import type { PublicWebOrderView } from "@/lib/web-orders/api-types";
import { billLinesDiffer, publicLinesFromItems, stripWebNote } from "@/lib/web-orders/bill-lines";

export const sha256Hex = (s: string) => createHash("sha256").update(s).digest("hex");

/** Constant-time compare of the stored hash with the hash of the given secret. */
export function secretMatches(secret: string, storedHash: unknown): boolean {
  if (typeof storedHash !== "string" || storedHash.length !== 64) return false;
  const a = Buffer.from(sha256Hex(secret), "hex");
  const b = Buffer.from(storedHash, "hex");
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * What the customer sees: the web order's own status, except that a sale
 * cancelled at the counter after Confirm is cancelled for the customer too.
 */
export function webOrderStatusWithSale(
  o: WebOrder,
  sale: DocumentData | undefined,
  now: Date,
): WebOrderPublicStatus {
  if (o.status === "confirmed" && sale?.status === "cancelled") return "cancelled";
  return webOrderPublicStatus(o, now);
}

/** Receipt number of the confirmed sale (the printed one when it was renumbered). */
export function saleNumber(sale: DocumentData | undefined): number | undefined {
  if (!sale) return undefined;
  const n = typeof sale.printedOrderNumber === "number" ? sale.printedOrderNumber : sale.orderNumber;
  return typeof n === "number" && Number.isFinite(n) && n > 0 ? n : undefined;
}

/** A branch doc's public place (address + maps link), as on the website footer. */
export function branchPlace(
  branchName: string,
  doc: DocumentData | undefined,
): { address: string; mapsUrl: string } {
  if (!doc) return { address: "", mapsUrl: "" };
  const coord = (v: unknown) => (v != null && v !== "" && Number.isFinite(Number(v)) ? Number(v) : null);
  const address = String(doc.address ?? "").trim();
  const mapsUrl =
    branchMapsUrl({
      name: String(doc.name ?? "").trim() || branchName,
      address,
      latitude: coord(doc.latitude),
      longitude: coord(doc.longitude),
    }) ?? "";
  return { address, mapsUrl };
}

/**
 * The sale's type as the customer sees it: delivery stays delivery, everything
 * else (pickup, takeaway) is a pickup. No sale (or no type on it) = the web order's.
 */
export function saleWebOrderType(o: Pick<WebOrder, "orderType">, sale: DocumentData | undefined): WebOrderType {
  const t = sale?.orderType;
  if (typeof t !== "string" || !t) return o.orderType;
  return t === "delivery" ? "delivery" : "pickup";
}

export { stripWebNote } from "@/lib/web-orders/bill-lines";

/** The sale's items as the customer's bill lines (null = the sale has no item list). */
function saleViewLines(sale: DocumentData): WebOrderBillLine[] | null {
  if (!Array.isArray(sale.items)) return null;
  return publicLinesFromItems(saleItems(sale));
}

const saleItems = (sale: DocumentData): OrderItem[] =>
  (sale.items as unknown[]).filter((it): it is OrderItem => Boolean(it) && typeof it === "object");

/**
 * One line's identity for "did the restaurant change it" (order-free compare).
 * The deal's contents count: a drink swapped at the same price is a change.
 */
const lineSig = (l: Partial<OrderItem>) =>
  [
    String(l.productId ?? ""),
    String(l.variationId ?? ""),
    Number(l.qty) || 0,
    Number(l.unitPrice) || 0,
    stripWebNote(l.note),
    l.changed === true ? "changed" : "",
    partsSignature(Array.isArray(l.parts) ? cleanParts(l.parts) : undefined),
  ].join("|");

/** The sale's items / type differ from what the customer sent (edited at the counter). */
export function saleDiffersFromWebOrder(o: WebOrder, sale: DocumentData): boolean {
  if (saleWebOrderType(o, sale) !== o.orderType) return true;
  if (!Array.isArray(sale.items)) return false;
  const a = o.lines.map(lineSig).sort();
  const b = saleItems(sale).map(lineSig).sort();
  return a.length !== b.length || a.some((x, i) => x !== b[i]);
}

/** What was recorded at Confirm (the claim snapshot) differs from what the customer sent. */
export function confirmedDiffersFromWebOrder(o: WebOrder, confirmedLines: readonly WebOrderBillLine[]): boolean {
  if (o.confirmedOrderType && o.confirmedOrderType !== o.orderType) return true;
  return billLinesDiffer(publicLinesFromItems(o.lines), confirmedLines);
}

export function toPublicView(
  o: WebOrder,
  opts: {
    now: Date;
    branchPhone: string;
    /** From branchPlace(): where to pick up. */
    branchAddress?: string;
    branchMapsUrl?: string;
    whatsappNumber?: string;
    sale?: DocumentData;
  },
): PublicWebOrderView {
  const status = webOrderStatusWithSale(o, opts.sale, opts.now);
  const saleCancelled = o.status === "confirmed" && status === "cancelled";
  const confirmed = o.status === "confirmed";
  const readyAt = confirmed && !saleCancelled ? webOrderReadyAt(o) : null;
  const orderNumber = confirmed ? saleNumber(opts.sale) : undefined;
  // The bill, newest truth first:
  // 1. the sale on the server (the counter may have edited it since Confirm);
  // 2. else the snapshot written at Confirm (the sale is still queued on the
  //    counter PC — offline, or waiting for Finish), so rows and total agree;
  // 3. else what the customer sent.
  const sale = confirmed && opts.sale && typeof opts.sale.total === "number" ? opts.sale : undefined;
  const soldLines = sale ? saleViewLines(sale) : null;
  const snapLines = !sale && confirmed ? o.confirmedLines : undefined;
  const deliveryCharges = sale
    ? Math.max(0, Number(sale.deliveryCharges) || 0)
    : confirmed
      ? o.confirmedDeliveryCharges
      : undefined;
  const confirmedTotal = sale ? Number(sale.total) : confirmed ? o.confirmedTotal : undefined;
  // Money off (on the sale, or given at Confirm): its own bill row, so the rows add up to the Total.
  const discountAmount = sale
    ? Math.max(0, Number(sale.discountAmount) || 0)
    : snapLines
      ? Math.max(0, o.confirmedDiscount ?? 0)
      : 0;
  // The items and type: the counter may have changed the order (after a call) before or after Confirm.
  const orderType = sale ? saleWebOrderType(o, sale) : snapLines ? (o.confirmedOrderType ?? o.orderType) : o.orderType;
  // Confirmed but the sale not here yet: the counter may have changed the address, so none is shown.
  const deliveryAddress =
    orderType !== "delivery"
      ? ""
      : sale
        ? String(sale.deliveryAddress ?? "").trim()
        : confirmed
          ? ""
          : (o.deliveryAddress ?? "");
  const updated = sale ? saleDiffersFromWebOrder(o, sale) : snapLines ? confirmedDiffersFromWebOrder(o, snapLines) : false;
  const num = (v: unknown, fallback: number) => (Number.isFinite(Number(v)) && v != null ? Number(v) : fallback);
  const lines = soldLines ?? snapLines ?? publicLinesFromItems(o.lines);
  const subtotal = soldLines
    ? num(sale!.subtotal, o.subtotal)
    : snapLines
      ? (o.confirmedSubtotal ?? snapLines.reduce((sum, l) => sum + l.lineTotal, 0))
      : o.subtotal;
  const taxAmount = soldLines ? num(sale!.taxAmount, 0) : snapLines ? (o.confirmedTaxAmount ?? o.taxAmount) : o.taxAmount;
  // The counter may have changed the method on the call ("digital" = Online); paid = no pending mark.
  const payBy = sale ? (sale.paymentMethod === "digital" ? "easypaisa" : "cash") : (o.payBy ?? "cash");
  const paid = !!sale && !saleCancelled && sale.paymentStatus !== "pending";
  return {
    id: o.id,
    status,
    orderType,
    ...(deliveryAddress ? { deliveryAddress } : {}),
    payBy,
    ...(paid ? { paid: true } : {}),
    branchName: o.branchName,
    branchPhone: opts.branchPhone,
    ...(opts.branchAddress ? { branchAddress: opts.branchAddress } : {}),
    ...(opts.branchMapsUrl ? { branchMapsUrl: opts.branchMapsUrl } : {}),
    ...(opts.whatsappNumber ? { whatsappNumber: opts.whatsappNumber } : {}),
    createdAt: o.createdAt,
    lines,
    subtotal,
    taxAmount,
    total: o.total,
    ...(o.freeDelivery != null ? { freeDelivery: o.freeDelivery } : {}),
    ...(deliveryCharges != null ? { deliveryCharges } : {}),
    ...(discountAmount > 0 ? { discountAmount } : {}),
    ...(confirmed && o.deliveryPay ? { deliveryPay: o.deliveryPay } : {}),
    ...(confirmedTotal != null ? { confirmedTotal } : {}),
    ...(orderNumber ? { orderNumber } : {}),
    ...(readyAt ? { readyAt } : {}),
    ...(o.status === "cancelled" && o.cancelReason ? { cancelReason: o.cancelReason } : {}),
    ...(updated ? { updatedByRestaurant: true } : {}),
  };
}
