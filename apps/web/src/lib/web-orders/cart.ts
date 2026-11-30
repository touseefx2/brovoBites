/**
 * The customer's web cart, details and "My orders" — browser only, kept in
 * localStorage so a reload / app update never loses them. A tiny external
 * store (useSyncExternalStore): the server snapshot is always empty, so the
 * server HTML and the hydrating render match; localStorage is read only on the
 * client, after hydration. Every storage access is wrapped (private mode,
 * blocked site data, quota).
 */
import { useSyncExternalStore } from "react";
import {
  CUSTOM_DEAL_ID,
  priceWebOrder,
  WEB_ORDER_LIMITS,
  type CartLine,
  type Product,
  type WebOrderLineInput,
  type WebOrderLocation,
  type WebOrderType,
} from "@bravobites/domain";

const CART_KEY = "bravobites.web-cart.v1";
const ATTEMPT_KEY = "bravobites.web-attempt.v1";
const CUSTOMER_KEY = "bravobites.web-customer.v1";
const ORDERS_KEY = "bravobites.web-orders.v1";
/** Last status this device saw per order (id → public status) — "did it change?" for alerts. */
const SEEN_KEY = "bravobites.web-order-seen.v1";
/** Orders this device already subscribed to Web Push (ids). */
const PUSH_KEY = "bravobites.web-order-push.v1";
const MAX_MY_ORDERS = 20;

export type WebCartItem = WebOrderLineInput;

export interface WebCustomerPrefill {
  name: string;
  phone: string;
  orderType: WebOrderType;
  address: string;
  location?: WebOrderLocation;
}

export interface MyWebOrder {
  id: string;
  secret: string;
  createdAt: string;
  total: number;
}

/** One Place-order attempt: the same id + secret are reused only for a retry of the SAME order. */
export interface WebOrderAttempt {
  requestId: string;
  secret: string;
  /** What was sent (cart + details); anything different → a new attempt. */
  sig: string;
}

/* ── storage ─────────────────────────────────────────────────────────── */

function readJson<T>(key: string): T | null {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : null;
  } catch {
    return null;
  }
}

function writeJson(key: string, value: unknown) {
  try {
    if (value == null) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Storage blocked / full: the cart still works for this page view.
  }
}

const str = (v: unknown, max: number) => (typeof v === "string" ? v.slice(0, max) : "");

function cleanItems(raw: unknown): WebCartItem[] {
  if (!Array.isArray(raw)) return [];
  const out: WebCartItem[] = [];
  for (const r of raw) {
    if (!r || typeof r !== "object") continue;
    const o = r as Record<string, unknown>;
    const productId = str(o.productId, 64);
    const qty = Math.floor(Number(o.qty));
    if (!productId || !(qty >= 1)) continue;
    const item: WebCartItem = { productId, qty: Math.min(qty, WEB_ORDER_LIMITS.maxQty) };
    const variationId = str(o.variationId, 64);
    if (variationId) item.variationId = variationId;
    const note = str(o.note, WEB_ORDER_LIMITS.lineNoteMax);
    if (note) item.note = note;
    out.push(item);
  }
  return out.slice(0, WEB_ORDER_LIMITS.maxLines);
}

function cleanMyOrders(raw: unknown): MyWebOrder[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter(
      (o): o is MyWebOrder =>
        !!o &&
        typeof o === "object" &&
        typeof (o as MyWebOrder).id === "string" &&
        typeof (o as MyWebOrder).secret === "string",
    )
    .map((o) => ({
      id: o.id,
      secret: o.secret,
      createdAt: typeof o.createdAt === "string" ? o.createdAt : "",
      total: Number(o.total) || 0,
    }))
    .slice(0, MAX_MY_ORDERS);
}

function cleanCustomer(raw: unknown): WebCustomerPrefill | null {
  if (!raw || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  const c: WebCustomerPrefill = {
    name: str(o.name, WEB_ORDER_LIMITS.nameMax),
    phone: str(o.phone, 20),
    orderType: o.orderType === "delivery" ? "delivery" : "pickup",
    address: str(o.address, WEB_ORDER_LIMITS.addressMax),
  };
  const loc = o.location as WebOrderLocation | undefined;
  if (loc && typeof loc.lat === "number" && typeof loc.lng === "number" && typeof loc.accuracyM === "number") {
    c.location = { lat: loc.lat, lng: loc.lng, accuracyM: loc.accuracyM };
  }
  return c;
}

/* ── store ───────────────────────────────────────────────────────────── */

interface State {
  items: WebCartItem[];
  myOrders: MyWebOrder[];
  customer: WebCustomerPrefill | null;
}

const EMPTY: State = { items: [], myOrders: [], customer: null };
let state: State | null = null;
const listeners = new Set<() => void>();

function load(): State {
  if (state) return state;
  state = {
    items: cleanItems(readJson(CART_KEY)),
    myOrders: cleanMyOrders(readJson(ORDERS_KEY)),
    customer: cleanCustomer(readJson(CUSTOMER_KEY)),
  };
  return state;
}

function set(patch: Partial<State>) {
  state = { ...load(), ...patch };
  if (patch.items) writeJson(CART_KEY, patch.items);
  if (patch.myOrders) writeJson(ORDERS_KEY, patch.myOrders.length ? patch.myOrders : null);
  if ("customer" in patch) writeJson(CUSTOMER_KEY, patch.customer);
  listeners.forEach((l) => l());
}

function onStorage(e: StorageEvent) {
  // Another tab changed the cart / orders: re-read on next snapshot.
  if (e.key === null || e.key === CART_KEY || e.key === ORDERS_KEY || e.key === CUSTOMER_KEY) {
    state = null;
    listeners.forEach((l) => l());
  }
}

function subscribe(cb: () => void) {
  listeners.add(cb);
  if (listeners.size === 1) window.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(cb);
    if (listeners.size === 0) window.removeEventListener("storage", onStorage);
  };
}

const getSnapshot = () => load();
const getServerSnapshot = () => EMPTY;

export function useWebCart(): State {
  return useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
}

/* ── cart actions ────────────────────────────────────────────────────── */

const sameLine = (a: WebCartItem, productId: string, variationId?: string) =>
  a.productId === productId && (a.variationId ?? "") === (variationId ?? "");

export function cartQty(items: readonly WebCartItem[], productId: string, variationId?: string): number {
  return items.find((i) => sameLine(i, productId, variationId))?.qty ?? 0;
}

/** All sizes of one product. */
export function cartProductQty(items: readonly WebCartItem[], productId: string): number {
  return items.reduce((n, i) => (i.productId === productId ? n + i.qty : n), 0);
}

/** Set a line's quantity (0 removes it). Capped like the server (max qty, max lines). */
export function setCartQty(productId: string, variationId: string | undefined, qty: number) {
  const items = load().items;
  const q = Math.max(0, Math.min(WEB_ORDER_LIMITS.maxQty, Math.floor(qty)));
  const exists = items.some((i) => sameLine(i, productId, variationId));
  if (q === 0) {
    set({ items: items.filter((i) => !sameLine(i, productId, variationId)) });
  } else if (exists) {
    set({ items: items.map((i) => (sameLine(i, productId, variationId) ? { ...i, qty: q } : i)) });
  } else if (items.length < WEB_ORDER_LIMITS.maxLines) {
    set({ items: [...items, { productId, ...(variationId ? { variationId } : {}), qty: q }] });
  }
}

export function setCartNote(productId: string, variationId: string | undefined, note: string) {
  const n = note.slice(0, WEB_ORDER_LIMITS.lineNoteMax);
  set({
    items: load().items.map((i) => {
      if (!sameLine(i, productId, variationId)) return i;
      const next = { ...i };
      if (n.trim()) next.note = n;
      else delete next.note;
      return next;
    }),
  });
}

export function removeCartProduct(productId: string) {
  set({ items: load().items.filter((i) => i.productId !== productId) });
}

export function clearCart() {
  set({ items: [] });
}

/* ── pricing from the CURRENT menu ───────────────────────────────────── */

export interface PricedCart {
  /** Cart items still on the menu (what is sent). */
  items: WebCartItem[];
  lines: CartLine[];
  count: number;
  subtotal: number;
  taxPercent: number;
  taxAmount: number;
  /** Without delivery. */
  total: number;
}

/**
 * Lines rebuilt from the menu on every render (same `priceWebOrder` as the
 * server), so the cart always shows today's prices; items no longer on the
 * menu (or a size that was removed) are simply left out.
 */
export function priceCart(
  items: readonly WebCartItem[],
  products: readonly Product[],
  taxPercent: number,
): PricedCart {
  const byId = new Map(products.filter((p) => p.isActive && p.id !== CUSTOM_DEAL_ID).map((p) => [p.id, p]));
  const valid = items.filter((i) => {
    const p = byId.get(i.productId);
    if (!p) return false;
    if (p.type === "sized") return !!i.variationId && p.variations.some((v) => v.id === i.variationId);
    return !i.variationId;
  });
  const empty: PricedCart = {
    items: [],
    lines: [],
    count: 0,
    subtotal: 0,
    taxPercent: 0,
    taxAmount: 0,
    total: 0,
  };
  if (!valid.length) return empty;
  const res = priceWebOrder(valid, byId, taxPercent);
  if (!res.ok) return empty;
  return {
    items: valid,
    ...res.value,
    count: valid.reduce((n, i) => n + i.qty, 0),
  };
}

/* ── Place-order attempt (idempotent retries) ───────────────────────── */

function randomId(): string {
  try {
    return crypto.randomUUID();
  } catch {
    // Very old browsers / insecure context: still unique enough for one device.
    return `${Date.now().toString(16)}-${Math.random().toString(16).slice(2)}-${Math.random()
      .toString(16)
      .slice(2)}`.slice(0, 36);
  }
}

/**
 * The id + secret for this Place order. Reused only when the last try with the
 * very same order failed on the network / a 5xx (the server may have saved it:
 * the same id means no duplicate). Changed cart or details → a new attempt.
 */
export function attemptFor(sig: string): WebOrderAttempt {
  const prev = readJson<WebOrderAttempt>(ATTEMPT_KEY);
  if (prev && prev.sig === sig && typeof prev.requestId === "string" && typeof prev.secret === "string") {
    return prev;
  }
  const next: WebOrderAttempt = {
    requestId: randomId(),
    secret: (randomId() + randomId()).replace(/-/g, ""),
    sig,
  };
  writeJson(ATTEMPT_KEY, next);
  return next;
}

/** After a definite answer (success or any 4xx): the next Place order is a new attempt. */
export function clearAttempt() {
  writeJson(ATTEMPT_KEY, null);
}

/* ── after a successful order ───────────────────────────────────────── */

export function rememberOrder(order: MyWebOrder) {
  const rest = load().myOrders.filter((o) => o.id !== order.id);
  set({ myOrders: [order, ...rest].slice(0, MAX_MY_ORDERS) });
}

export function saveCustomer(c: WebCustomerPrefill) {
  set({ customer: c });
}

/** "Not you?": drop the saved name / number / address (the next order starts blank). */
export function forgetCustomer() {
  set({ customer: null });
}

/**
 * "Forget me on this phone": the saved details AND this phone's My orders list
 * (and any half-done Place-order attempt). Orders already placed stay on the
 * server; this phone just can't open them any more. The cart is kept.
 */
export function forgetThisPhone() {
  clearAttempt();
  writeJson(SEEN_KEY, null);
  writeJson(PUSH_KEY, null);
  set({ customer: null, myOrders: [] });
}

export function readMyOrders(): MyWebOrder[] {
  return load().myOrders;
}

/* ── order status alerts (last seen status, push subscriptions) ─────── */

/** id → last public status this device saw ("gone" = the server doesn't know it). */
export function readSeenStatuses(): Record<string, string> {
  const raw = readJson<unknown>(SEEN_KEY);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === "string" && k.length <= 64) out[k] = v.slice(0, 16);
  }
  return out;
}

/** Saved for this device's orders only (older ids are dropped). */
export function writeSeenStatuses(seen: Record<string, string>) {
  const keep = new Set(load().myOrders.map((o) => o.id));
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(seen)) if (keep.has(k)) out[k] = v;
  writeJson(SEEN_KEY, Object.keys(out).length ? out : null);
}

export function readPushIds(): string[] {
  const raw = readJson<unknown>(PUSH_KEY);
  return Array.isArray(raw) ? raw.filter((x): x is string => typeof x === "string").slice(0, MAX_MY_ORDERS) : [];
}

export function addPushId(id: string) {
  const keep = new Set(load().myOrders.map((o) => o.id));
  const ids = [id, ...readPushIds().filter((x) => x !== id && keep.has(x))].slice(0, MAX_MY_ORDERS);
  writeJson(PUSH_KEY, ids);
}
