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
import type { CartLine, DealPick, Order, Product, ShopSettings } from "./types";
import { CUSTOM_DEAL_ID, DEFAULT_SETTINGS } from "./types";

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
 * Anti-abuse, per internet connection (IP) and per phone number — the owner
 * sets them in Admin → Landing (ShopSettings.webOrder*Max; defaults 4 / 12 / 2).
 * Mobile data in Pakistan puts many phones behind one public IP, so the IP
 * limits count orders still WAITING for the restaurant (not yet confirmed /
 * cancelled / Missed) plus a loose hourly cap. 0 = no limit.
 */
export type WebOrderAbuseLimits = Pick<
  ShopSettings,
  "webOrderIpWaitingMax" | "webOrderIpHourMax" | "webOrderPhoneWaitingMax"
>;

/** Highest value each limit takes: every order reads up to this many docs per check. */
export const WEB_ORDER_ABUSE_LIMIT_MAX: WebOrderAbuseLimits = {
  webOrderIpWaitingMax: 50,
  webOrderIpHourMax: 100,
  webOrderPhoneWaitingMax: 20,
};

/** A stored / typed limit as the server uses it: a whole number 0…max; junk → the default. */
export function cleanWebOrderLimit(value: unknown, key: keyof WebOrderAbuseLimits): number {
  const n = typeof value === "string" && value.trim() === "" ? NaN : Number(value);
  if (value == null || !Number.isFinite(n) || n < 0) return DEFAULT_SETTINGS[key];
  return Math.min(WEB_ORDER_ABUSE_LIMIT_MAX[key], Math.round(n));
}

/** What the per-connection / per-phone check counted (each count stops at its limit). */
export interface WebOrderAbuseCounts {
  /** Orders from this connection still waiting (null: not checked — IP unknown, or no limit). */
  ipWaiting: number | null;
  /** Orders from this connection in the last hour (null: not checked). */
  ipLastHour: number | null;
  /** Orders for this phone number still waiting (null: not checked — no limit). */
  phoneWaiting: number | null;
}

/**
 * Which limit a new order would break, or null when it may go in. "phone":
 * this number already has orders waiting; "ip": this connection has too many
 * waiting or placed too many in the last hour. A limit of 0 is off.
 */
export function webOrderAbuseRefusal(c: WebOrderAbuseCounts, limits: WebOrderAbuseLimits): "phone" | "ip" | null {
  const over = (count: number | null, max: number) => max > 0 && count != null && count >= max;
  if (over(c.phoneWaiting, limits.webOrderPhoneWaitingMax)) return "phone";
  if (over(c.ipWaiting, limits.webOrderIpWaitingMax)) return "ip";
  if (over(c.ipLastHour, limits.webOrderIpHourMax)) return "ip";
  return null;
}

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

/** How the customer said they will pay. Only their choice: nothing is charged by the site. */
export type WebOrderPayBy = "cash" | "easypaisa";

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
  /** The customer changed the address on the website after placing it (before Confirm). */
  addressChangedAt?: string;
  deliveryLocation?: WebOrderLocation;
  /** Straight-line km from the branch pin (only with a usable location). */
  distanceKm?: number;
  /** Inside the free radius (a hint — the counter decides the charge at Confirm). */
  freeDelivery?: boolean;
  note?: string;
  /** Set when the customer chose EasyPaisa; absent = cash (older orders too). */
  payBy?: WebOrderPayBy;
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
  /*
   * Snapshot of what was sold at Confirm (written in the claim, see
   * WebOrderBillLine): the customer's page shows it until the sale itself
   * (orders/web_<id>) reaches the server. All optional — older orders and a
   * claim whose snapshot was too big have none.
   */
  confirmedLines?: WebOrderBillLine[];
  confirmedSubtotal?: number;
  confirmedTaxAmount?: number;
  /** Money off given at Confirm (0 / absent = none). */
  confirmedDiscount?: number;
  confirmedOrderType?: WebOrderType;
  cancelReason?: WebOrderCancelReason;
  fulfilment?: WebOrderFulfilment;
  fulfilledAt?: string;
  fulfilledByName?: string;
}

/**
 * One bill line as the customer's page shows it — also the shape of the claim
 * snapshot `confirmedLines`. No ids, no staff fields: only what the customer
 * may read.
 */
export interface WebOrderBillLine {
  name: string;
  size?: string;
  qty: number;
  lineTotal: number;
  /** The line's own note (the order's "Web note: …" is never here). */
  note?: string;
  /** What is inside a deal, as made: "1x Fries", "No Cold Drink", "Nuggets (3 pcs)". */
  parts?: string[];
  /** The counter changed this deal's contents, or made it up (custom deal). */
  custom?: true;
}

/** Caps of a bill line (each text trimmed to these; extra lines / parts dropped). */
export const WEB_ORDER_BILL_LIMITS = {
  /** Same as a sale's items (firestore.rules: orders items <= 300, webOrders confirmedLines <= 300). */
  maxLines: 300,
  maxParts: 30,
  partMax: 80,
  nameMax: 120,
  sizeMax: 60,
  noteMax: 200,
  /** The claim leaves `confirmedLines` out above this (JSON bytes): the web order doc has lines too. */
  maxBytes: 200_000,
} as const;

const billNum = (v: unknown) => {
  const n = typeof v === "number" ? v : Number.NaN;
  return Number.isFinite(n) && n > 0 ? n : 0;
};

/**
 * Bill lines read back (or built): every field coerced and capped, empty
 * fields left out, so a tampered doc can't put markup, huge text or
 * non-numbers on the customer's page. Not a list → undefined.
 */
export function cleanWebOrderBillLines(raw: unknown): WebOrderBillLine[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const L = WEB_ORDER_BILL_LIMITS;
  return raw
    .slice(0, L.maxLines)
    .filter((x): x is Record<string, unknown> => Boolean(x) && typeof x === "object" && !Array.isArray(x))
    .map((x) => {
      const size = cleanWebText(x.size ?? "", L.sizeMax);
      const note = cleanWebText(x.note ?? "", L.noteMax);
      const parts = Array.isArray(x.parts)
        ? x.parts
            .filter((p): p is string => typeof p === "string")
            .map((p) => cleanWebText(p, L.partMax))
            .filter(Boolean)
            .slice(0, L.maxParts)
        : [];
      const line: WebOrderBillLine = {
        name: cleanWebText(x.name ?? "", L.nameMax),
        qty: Math.floor(billNum(x.qty)),
        lineTotal: Math.round(billNum(x.lineTotal)),
      };
      if (size) line.size = size;
      if (note) line.note = note;
      if (parts.length) line.parts = parts;
      if (x.custom === true) line.custom = true;
      return line;
    });
}

/** Too big to keep as the claim's snapshot (see WEB_ORDER_BILL_LIMITS.maxBytes). */
export function webOrderBillTooBig(lines: readonly WebOrderBillLine[]): boolean {
  return new TextEncoder().encode(JSON.stringify(lines)).length > WEB_ORDER_BILL_LIMITS.maxBytes;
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

/** What is wrong with a delivery address (null = fine): the checkout's and the status page's rule. */
export function webOrderAddressIssue(raw: unknown): WebOrderCustomerIssue["reason"] | null {
  const address = cleanWebText(raw, WEB_ORDER_LIMITS.addressMax);
  if (hasArabicScript(address)) return "urdu";
  return address.length < 5 ? (address ? "invalid" : "empty") : null;
}

/** One checkout field that would not pass `validateWebOrderCustomer`, and why. */
export interface WebOrderCustomerIssue {
  field: "type" | "name" | "phone" | "address" | "note";
  /** urdu: Arabic-script text (the counter printer can't print it); empty: nothing typed; invalid: typed, not accepted. */
  reason: "urdu" | "empty" | "invalid";
}

/**
 * Every customer field the checkout must fix, all at once (the form marks them
 * together). Same rules as `validateWebOrderCustomer` — empty exactly when it
 * answers ok — which the server keeps using; this only says more.
 */
export function webOrderCustomerIssues(c: WebOrderCustomerInput): WebOrderCustomerIssue[] {
  const issues: WebOrderCustomerIssue[] = [];
  if (c.orderType !== "pickup" && c.orderType !== "delivery") issues.push({ field: "type", reason: "invalid" });
  const name = cleanWebText(c.name, WEB_ORDER_LIMITS.nameMax);
  if (hasArabicScript(name)) issues.push({ field: "name", reason: "urdu" });
  else if (name.length < 2 || !/[A-Za-z]/.test(name)) issues.push({ field: "name", reason: name ? "invalid" : "empty" });
  const phone = phoneKey(String(c.phone ?? ""));
  if (!isMobileKey(phone)) issues.push({ field: "phone", reason: phone ? "invalid" : "empty" });
  if (c.orderType === "delivery") {
    const reason = webOrderAddressIssue(c.address);
    if (reason) issues.push({ field: "address", reason });
  }
  if (hasArabicScript(cleanWebText(c.note, WEB_ORDER_LIMITS.noteMax))) issues.push({ field: "note", reason: "urdu" });
  return issues;
}
