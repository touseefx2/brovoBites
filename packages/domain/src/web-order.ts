/**
 * Web orders: a customer orders on the website (brovobites.com / dev), the
 * counter Confirms or Cancels it in the POS. A web order is NOT a sale — it
 * lives in `webOrders/{id}` until the counter confirms it; only then a real
 * `orders/web_<id>` sale is made through the normal POS checkout.
 *
 * Pure helpers shared by the website, the API route and the POS.
 */
import { addToCart, checkDealPicks, dealLineKey } from "./cart";
import { isMobileKey, phoneKey } from "./customers";
import { computeOrderTotals } from "./totals";
import type { CartLine, DealPick, Order, Product } from "./types";
import { CUSTOM_DEAL_ID } from "./types";

export type WebOrderStatus = "new" | "confirmed" | "cancelled";
/** "pickup" = ordered ahead, collected at the counter; confirmed as its own "pickup" sale (not takeaway). */
export type WebOrderType = "pickup" | "delivery";
/**
 * After Confirm: food is ready (pickup) / the rider left (delivery), then
 * "done" = picked up / delivered (the customer sees Completed at once).
 */
export type WebOrderFulfilment = "ready" | "out" | "done";
/** "customer" = the customer cancelled it themselves before Confirm (set only by the server). */
export type WebOrderCancelReason = "busy" | "unavailable" | "fake" | "other" | "customer";
/** Delivery charge beyond the free radius: added to the bill, or paid to the rider (Bykea). */
export type WebOrderDeliveryPay = "bill" | "rider";

/** Reasons the counter can pick (never "customer": only the server sets that). */
export const WEB_ORDER_STAFF_CANCEL_REASONS: readonly Exclude<WebOrderCancelReason, "customer">[] = [
  "busy",
  "unavailable",
  "fake",
  "other",
];
/** Same list as WEB_ORDER_STAFF_CANCEL_REASONS (older name, kept for the POS dialog). */
export const WEB_ORDER_CANCEL_REASONS = WEB_ORDER_STAFF_CANCEL_REASONS;

/** Ready-in quick picks shown at Confirm (minutes); "Other" allows any whole minute in range. */
export const WEB_ORDER_READY_MINUTES: readonly number[] = [10, 15, 20, 30, 45, 60];
/** Shortest ready-in the counter can give (minutes). firestore.rules checks the same 5..720. */
export const WEB_ORDER_READY_MIN = 5;
/** Longest ready-in the counter can give: 12 hours (minutes). */
export const WEB_ORDER_READY_MAX = 720;

/** A ready-in the counter may store: a whole number of minutes, 5 min – 12 hours. */
export function isValidReadyInMin(n: unknown): n is number {
  return typeof n === "number" && Number.isInteger(n) && n >= WEB_ORDER_READY_MIN && n <= WEB_ORDER_READY_MAX;
}

/** 135 → { hours: 2, minutes: 15 } (for "2 hr 15 min"). */
export function readyInParts(min: number): { hours: number; minutes: number } {
  const total = Math.max(0, Math.round(min));
  return { hours: Math.floor(total / 60), minutes: total % 60 };
}

export const WEB_ORDER_LIMITS = {
  /**
   * No business limit — the customer orders as much as they like. Only what
   * the system can hold: a sale keeps at most 300 lines (firestore.rules,
   * orders), so a web order can't have more or Confirm could never save it.
   */
  maxLines: 300,
  maxQty: 9999,
  nameMax: 60,
  addressMax: 200,
  noteMax: 200,
  lineNoteMax: 120,
  /** A "new" order not handled in this many minutes → the customer is told to call; POS shows Missed. */
  expireMinutes: 60,
  /** Customer page: "not confirmed yet, please call" after this many minutes. */
  callHintMinutes: 10,
  /** Fulfilled ("ready"/"out") orders show Completed to the customer after this long ("done" at once). */
  completedAfterMinutes: 180,
  /** Confirmed but never marked ready/out: Completed after this long. */
  confirmedStaleMinutes: 360,
  /** Location fixes worse than this (metres) are not used for the free radius. */
  maxLocationAccuracyM: 150,
} as const;

/**
 * Firestore keeps at most 1 MiB in one document. A web order's lines (and the
 * sale made from them at Confirm) are held well under that: lines bigger than
 * this, as JSON, are refused before anything is written. Far above any real
 * basket — only hundreds of lines, each with long notes and many deal picks,
 * come near it.
 */
export const WEB_ORDER_MAX_LINES_BYTES = 600_000;

/** The priced lines too big to store as one order (see WEB_ORDER_MAX_LINES_BYTES). */
export function webOrderLinesTooBig(lines: readonly CartLine[]): boolean {
  return new TextEncoder().encode(JSON.stringify(lines)).length > WEB_ORDER_MAX_LINES_BYTES;
}

/** Real sale id made on Confirm — deterministic, so a retry never makes a second sale. */
export const WEB_ORDER_CLIENT_ID_PREFIX = "web_";
export function webOrderClientId(webOrderId: string): string {
  return `${WEB_ORDER_CLIENT_ID_PREFIX}${webOrderId}`;
}

/**
 * A sale that came from the website (a confirmed web order: orders/web_<id>).
 * The one test for "web sale" — reports, order cards and the cancel notice use it.
 */
export function isWebSale(o: Pick<Order, "id">): boolean {
  return o.id.startsWith(WEB_ORDER_CLIENT_ID_PREFIX);
}

/** Client-made web order id (also the Firestore doc id). */
export const WEB_ORDER_ID_RE = /^[A-Za-z0-9-]{16,40}$/;
/** Product / variation / branch ids accepted from the website. */
export const WEB_ORDER_REF_RE = /^[A-Za-z0-9_-]{1,64}$/;

export interface WebOrderLocation {
  lat: number;
  lng: number;
  /** Metres (from the browser). */
  accuracyM: number;
}

/** One cart line as the website sends it — prices are never trusted from the browser. */
export interface WebOrderLineInput {
  productId: string;
  variationId?: string;
  qty: number;
  /** "Your choices" for a deal (e.g. "Salad: Russian, Dip: garlic"). */
  note?: string;
  /** A deal's picked items ("Chilled Drink" → Fizzup 350ml), see DealPick. */
  picks?: DealPick[];
}

/** The web order doc (dates as ISO strings once parsed). */
export interface WebOrder {
  id: string;
  branchId: string;
  branchName: string;
  status: WebOrderStatus;
  orderType: WebOrderType;
  customerName: string;
  /** Phone key "03XXXXXXXXX" (NOT verified — no OTP). */
  customerPhone: string;
  deliveryAddress?: string;
  deliveryLocation?: WebOrderLocation;
  /** Straight-line km from the branch pin (only with a usable location). */
  distanceKm?: number;
  /** Inside the free radius (a hint — the counter decides the charge at Confirm). */
  freeDelivery?: boolean;
  note?: string;
  /** Lines priced by the server from the menu when the order was placed. */
  lines: CartLine[];
  subtotal: number;
  taxPercent: number;
  taxAmount: number;
  /** What the customer saw (delivery charge not included — decided at Confirm). */
  total: number;
  createdAt: string;

  /* Set by the counter */
  handledBy?: string;
  handledByName?: string;
  handledDeviceId?: string;
  handledAt?: string;
  /** "web_<id>" — the real sale (Confirm). */
  orderId?: string;
  readyInMin?: number;
  confirmedDeliveryCharges?: number;
  deliveryPay?: WebOrderDeliveryPay;
  confirmedTotal?: number;
  cancelReason?: WebOrderCancelReason;
  fulfilment?: WebOrderFulfilment;
  fulfilledAt?: string;
  fulfilledByName?: string;
}

/** What the customer's status page shows. */
export type WebOrderPublicStatus =
  | "waiting"
  | "confirmed"
  | "ready"
  | "out"
  | "completed"
  | "cancelled"
  | "expired";

const minutesBetween = (fromIso: string | undefined, now: Date): number => {
  const t = fromIso ? Date.parse(fromIso) : NaN;
  return Number.isFinite(t) ? (now.getTime() - t) / 60000 : 0;
};

export function webOrderPublicStatus(
  o: Pick<WebOrder, "status" | "createdAt" | "handledAt" | "fulfilment" | "fulfilledAt">,
  now: Date = new Date(),
): WebOrderPublicStatus {
  if (o.status === "cancelled") return "cancelled";
  if (o.status === "new") {
    return minutesBetween(o.createdAt, now) >= WEB_ORDER_LIMITS.expireMinutes ? "expired" : "waiting";
  }
  if (o.fulfilment === "done") return "completed";
  if (o.fulfilment) {
    return minutesBetween(o.fulfilledAt ?? o.handledAt, now) >= WEB_ORDER_LIMITS.completedAfterMinutes
      ? "completed"
      : o.fulfilment;
  }
  return minutesBetween(o.handledAt, now) >= WEB_ORDER_LIMITS.confirmedStaleMinutes ? "completed" : "confirmed";
}

/**
 * A web order's 4-digit reference ("2231"), the same everywhere (POS card,
 * the customer's page, the cancel line and voice) — the order has no order
 * number until the counter confirms it. Made from the id (FNV-1a), so no write
 * is needed; two orders of one day share it about 1 time in 9,000.
 */
export function webOrderRef(id: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < id.length; i++) {
    h ^= id.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return String(1000 + (h % 9000));
}

/** A "new" order nobody handled within the expiry window (POS: "Missed", no chime). */
export function isWebOrderMissed(o: Pick<WebOrder, "status" | "createdAt">, now: Date = new Date()): boolean {
  return o.status === "new" && minutesBetween(o.createdAt, now) >= WEB_ORDER_LIMITS.expireMinutes;
}

/** Ready time = when the counter confirmed + the minutes it chose. */
export function webOrderReadyAt(o: Pick<WebOrder, "handledAt" | "readyInMin">): string | null {
  if (!o.handledAt || !o.readyInMin) return null;
  const t = Date.parse(o.handledAt);
  return Number.isFinite(t) ? new Date(t + o.readyInMin * 60000).toISOString() : null;
}

/* ── Text the website accepts ─────────────────────────────────────────── */

// Arabic script (Urdu): the POS80 prints it as "????", so names / addresses / notes must be English letters.
const ARABIC_SCRIPT = /[؀-ۿݐ-ݿࢠ-ࣿﭐ-﷿ﹰ-﻿]/;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001F\u007F-\u009F​-‏‪-‮⁠-⁩﻿]/g;

export function hasArabicScript(s: string): boolean {
  return ARABIC_SCRIPT.test(s);
}

/** One line of plain text: control / direction marks and newlines out, spaces collapsed, capped. */
export function cleanWebText(raw: unknown, max: number): string {
  const s = String(raw ?? "")
    .replace(CONTROL, " ")
    .replace(/\s+/g, " ")
    .trim();
  return s.length > max ? s.slice(0, max).trim() : s;
}

/** Straight-line distance in km (haversine). */
export function haversineKm(
  a: { lat: number; lng: number },
  b: { lat: number; lng: number },
): number {
  const R = 6371;
  const toRad = (x: number) => (x * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const h =
    Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

export function isValidLatLng(lat: unknown, lng: unknown): boolean {
  return (
    typeof lat === "number" &&
    typeof lng === "number" &&
    Number.isFinite(lat) &&
    Number.isFinite(lng) &&
    Math.abs(lat) <= 90 &&
    Math.abs(lng) <= 180 &&
    !(lat === 0 && lng === 0)
  );
}

/**
 * Distance from the branch and whether delivery is free. Null distance when the
 * branch has no pin, there is no location, or the fix is too rough to trust.
 */
export function deliveryDistance(
  branch: { latitude?: number | null; longitude?: number | null },
  loc: WebOrderLocation | null | undefined,
  freeKm: number,
): { distanceKm: number | null; free: boolean } {
  if (!loc || !isValidLatLng(loc.lat, loc.lng)) return { distanceKm: null, free: false };
  if (!(loc.accuracyM >= 0) || loc.accuracyM > WEB_ORDER_LIMITS.maxLocationAccuracyM) {
    return { distanceKm: null, free: false };
  }
  if (!isValidLatLng(branch.latitude, branch.longitude)) return { distanceKm: null, free: false };
  const km = haversineKm({ lat: branch.latitude!, lng: branch.longitude! }, { lat: loc.lat, lng: loc.lng });
  const rounded = Math.round(km * 10) / 10;
  return { distanceKm: rounded, free: freeKm > 0 && km <= freeKm };
}

/* ── Pricing (server re-prices from the menu; the website shows the same) ── */

export type WebOrderPriceError =
  | { code: "empty" }
  | { code: "too_many_lines" }
  | { code: "bad_qty"; productId: string }
  | { code: "unavailable"; productId: string }
  /** `variationId`: the size that was sent (none = the line had no size). */
  | { code: "bad_size"; productId: string; variationId?: string }
  /** A deal pick that isn't one of the deal's options (or too many / too few of a part). */
  | { code: "bad_choice"; productId: string };

export interface WebOrderPriced {
  lines: CartLine[];
  subtotal: number;
  taxPercent: number;
  taxAmount: number;
  /** Without delivery — the counter decides that at Confirm. */
  total: number;
}

/**
 * Build cart lines from the menu (exactly like the POS: `addToCart`, deals carry
 * their parts) and price them. `products` = the ACTIVE menu items (inactive /
 * missing ids → "unavailable"). Same product + size twice is merged.
 */
export function priceWebOrder(
  input: readonly WebOrderLineInput[],
  products: ReadonlyMap<string, Product> | readonly Product[],
  taxPercent: number,
  /**
   * Items a deal's pick may be (default: `products`). The server passes every
   * active item it read, whatever its category: a drink inside a deal is on
   * sale while the item is, even if its own category is hidden online.
   */
  pickProducts?: ReadonlyMap<string, Product>,
): { ok: true; value: WebOrderPriced } | { ok: false; error: WebOrderPriceError } {
  const byId: ReadonlyMap<string, Product> = Array.isArray(products)
    ? new Map((products as readonly Product[]).map((p) => [p.id, p]))
    : (products as ReadonlyMap<string, Product>);
  const pickById = pickProducts ?? byId;
  /** The picked item is still sold, in that size (a sized item only by a size it has). */
  const pickOnSale = (x: DealPick) => {
    const item = pickById.get(x.productId);
    if (!item || !item.isActive) return false;
    if (x.variationId) return item.variations.some((v) => v.id === x.variationId);
    return item.type !== "sized";
  };
  if (input.length === 0) return { ok: false, error: { code: "empty" } };
  if (input.length > WEB_ORDER_LIMITS.maxLines) return { ok: false, error: { code: "too_many_lines" } };

  let lines: CartLine[] = [];
  const notes = new Map<string, string[]>();
  for (const l of input) {
    const qty = l.qty;
    if (!Number.isInteger(qty) || qty < 1 || qty > WEB_ORDER_LIMITS.maxQty) {
      return { ok: false, error: { code: "bad_qty", productId: l.productId } };
    }
    const p = byId.get(l.productId);
    if (!p || !p.isActive || p.id === CUSTOM_DEAL_ID) {
      return { ok: false, error: { code: "unavailable", productId: l.productId } };
    }
    if (p.type === "sized") {
      if (!l.variationId || !p.variations.some((v) => v.id === l.variationId)) {
        return { ok: false, error: { code: "bad_size", productId: l.productId, ...(l.variationId ? { variationId: l.variationId } : {}) } };
      }
    } else if (l.variationId) {
      return { ok: false, error: { code: "bad_size", productId: l.productId, variationId: l.variationId } };
    }
    const variationId = p.type === "sized" ? l.variationId : undefined;
    // Picks must be the deal's own options, each still on the menu. A part
    // left unpicked (an older page) is allowed: it sells as its name, and the
    // counter picks it at Confirm.
    let picks: DealPick[] = [];
    if (l.picks?.length) {
      const checked = checkDealPicks(p, l.picks, { allowMissing: true });
      if (!checked.ok) return { ok: false, error: { code: "bad_choice", productId: l.productId } };
      if (!checked.picks.every(pickOnSale)) {
        return { ok: false, error: { code: "bad_choice", productId: l.productId } };
      }
      picks = checked.picks;
    }
    lines = addToCart(lines, p, qty, variationId, picks);
    const key = dealLineKey(p.id, variationId, picks);
    const note = cleanWebText(l.note, WEB_ORDER_LIMITS.lineNoteMax);
    if (note) notes.set(key, [...(notes.get(key) ?? []), note]);
  }
  for (const l of lines) if (l.qty > WEB_ORDER_LIMITS.maxQty) return { ok: false, error: { code: "bad_qty", productId: l.productId } };
  lines = lines.map((l) => {
    const n = notes.get(l.key);
    return n?.length ? { ...l, note: cleanWebText(n.join("; "), WEB_ORDER_LIMITS.lineNoteMax) } : l;
  });

  const subtotal = lines.reduce((s, l) => s + l.unitPrice * l.qty, 0);
  const totals = computeOrderTotals({ subtotal, taxPercent, deliveryCharges: 0 });
  return {
    ok: true,
    value: {
      lines,
      subtotal: totals.subtotal,
      taxPercent: taxPercent > 0 ? taxPercent : 0,
      taxAmount: totals.taxAmount,
      total: totals.total,
    },
  };
}

/* ── Customer details the website sends ───────────────────────────────── */

export interface WebOrderCustomerInput {
  name: unknown;
  phone: unknown;
  orderType: unknown;
  address?: unknown;
  note?: unknown;
}

export type WebOrderCustomerError = "name" | "phone" | "address" | "urdu" | "type";

export function validateWebOrderCustomer(
  c: WebOrderCustomerInput,
):
  | { ok: true; value: { name: string; phone: string; orderType: WebOrderType; address: string; note: string } }
  | { ok: false; field: WebOrderCustomerError } {
  if (c.orderType !== "pickup" && c.orderType !== "delivery") return { ok: false, field: "type" };
  const name = cleanWebText(c.name, WEB_ORDER_LIMITS.nameMax);
  const address = c.orderType === "delivery" ? cleanWebText(c.address, WEB_ORDER_LIMITS.addressMax) : "";
  const note = cleanWebText(c.note, WEB_ORDER_LIMITS.noteMax);
  if ([name, address, note].some(hasArabicScript)) return { ok: false, field: "urdu" };
  if (name.length < 2 || !/[A-Za-z]/.test(name)) return { ok: false, field: "name" };
  const phone = phoneKey(String(c.phone ?? ""));
  if (!isMobileKey(phone)) return { ok: false, field: "phone" };
  if (c.orderType === "delivery" && address.length < 5) return { ok: false, field: "address" };
  return { ok: true, value: { name, phone, orderType: c.orderType, address, note } };
}
