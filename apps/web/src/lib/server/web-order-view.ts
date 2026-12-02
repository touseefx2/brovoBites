/**
 * Pure pieces of the web-order routes: the secret check and the customer's
 * view of an order (unit-tested in web-order-view.test.ts).
 */
import { createHash, timingSafeEqual } from "node:crypto";
import type { DocumentData } from "firebase-admin/firestore";
import {
  branchMapsUrl,
  webOrderPublicStatus,
  webOrderReadyAt,
  type WebOrder,
  type WebOrderPublicStatus,
  type WebOrderType,
} from "@bravobites/domain";
import type { PublicWebOrderView } from "@/lib/web-orders/api-types";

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

/** The customer's order note rides on the sale's first line ("…; Web note: …") for the kitchen — not a line note. */
const WEB_NOTE_RE = /(?:^|;\s*)Web note: [\s\S]*$/;
export function stripWebNote(note: unknown): string {
  return String(note ?? "").replace(WEB_NOTE_RE, "").trim();
}

type ViewLine = PublicWebOrderView["lines"][number];

/** The sale's items as the customer's bill lines (null = the sale has no item list). */
function saleViewLines(sale: DocumentData): ViewLine[] | null {
  if (!Array.isArray(sale.items)) return null;
  return (sale.items as unknown[])
    .filter((it): it is Record<string, unknown> => Boolean(it) && typeof it === "object")
    .map((it) => {
      const qty = Number(it.qty) || 0;
      const lineTotal = Number.isFinite(Number(it.lineTotal))
        ? Number(it.lineTotal)
        : (Number(it.unitPrice) || 0) * qty;
      const note = stripWebNote(it.note);
      return {
        name: String(it.productName ?? ""),
        ...(it.variationLabel ? { size: String(it.variationLabel) } : {}),
        qty,
        lineTotal,
        ...(note ? { note } : {}),
      };
    });
}

/** One line's identity for "did the restaurant change it" (order-free compare). */
const lineSig = (l: Record<string, unknown>) =>
  [
    String(l.productId ?? ""),
    String(l.variationId ?? ""),
    Number(l.qty) || 0,
    Number(l.unitPrice) || 0,
    stripWebNote(l.note),
    l.changed === true ? "changed" : "",
  ].join("|");

/** The sale's items / type differ from what the customer sent (edited at the counter). */
export function saleDiffersFromWebOrder(o: WebOrder, sale: DocumentData): boolean {
  if (saleWebOrderType(o, sale) !== o.orderType) return true;
  if (!Array.isArray(sale.items)) return false;
  const a = o.lines.map((l) => lineSig(l as unknown as Record<string, unknown>)).sort();
  const b = (sale.items as unknown[])
    .filter((it): it is Record<string, unknown> => Boolean(it) && typeof it === "object")
    .map(lineSig)
    .sort();
  return a.length !== b.length || a.some((x, i) => x !== b[i]);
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
  // Once the sale is on the server it is the bill (the counter may have edited it
  // since Confirm); until then, what was recorded at Confirm.
  const sale = confirmed && opts.sale && typeof opts.sale.total === "number" ? opts.sale : undefined;
  const deliveryCharges = sale
    ? Math.max(0, Number(sale.deliveryCharges) || 0)
    : confirmed
      ? o.confirmedDeliveryCharges
      : undefined;
  const confirmedTotal = sale ? Number(sale.total) : confirmed ? o.confirmedTotal : undefined;
  // A discount given on the sale (edited after Confirm): its own bill row, so the rows add up to the Total.
  const discountAmount = sale ? Math.max(0, Number(sale.discountAmount) || 0) : 0;
  // The sale's items and type: the counter may have changed the order (after a call) before or after Confirm.
  const soldLines = sale ? saleViewLines(sale) : null;
  const orderType = sale ? saleWebOrderType(o, sale) : o.orderType;
  const updated = sale ? saleDiffersFromWebOrder(o, sale) : false;
  const num = (v: unknown, fallback: number) => (Number.isFinite(Number(v)) && v != null ? Number(v) : fallback);
  return {
    id: o.id,
    status,
    orderType,
    branchName: o.branchName,
    branchPhone: opts.branchPhone,
    ...(opts.branchAddress ? { branchAddress: opts.branchAddress } : {}),
    ...(opts.branchMapsUrl ? { branchMapsUrl: opts.branchMapsUrl } : {}),
    ...(opts.whatsappNumber ? { whatsappNumber: opts.whatsappNumber } : {}),
    createdAt: o.createdAt,
    lines:
      soldLines ??
      o.lines.map((l) => ({
        name: String(l.productName ?? ""),
        ...(l.variationLabel ? { size: String(l.variationLabel) } : {}),
        qty: Number(l.qty) || 0,
        lineTotal: (Number(l.unitPrice) || 0) * (Number(l.qty) || 0),
        ...(l.note ? { note: String(l.note) } : {}),
      })),
    subtotal: soldLines ? num(sale!.subtotal, o.subtotal) : o.subtotal,
    taxAmount: soldLines ? num(sale!.taxAmount, 0) : o.taxAmount,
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
