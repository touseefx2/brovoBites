/**
 * The customer's web cart, details and "My orders" — browser only. The details
 * and My orders stay on the phone (localStorage). The basket is this visit's
 * (sessionStorage): a reload, an app update or another page keeps it, closing
 * the tab / browser empties it. A tiny external
 * store (useSyncExternalStore): the server snapshot is always empty, so the
 * server HTML and the hydrating render match; localStorage is read only on the
 * client, after hydration. Every storage access is wrapped (private mode,
 * blocked site data, quota).
 */
import { useSyncExternalStore } from "react";
import {
  checkDealPicks,
  CUSTOM_DEAL_ID,
  dealLineKey,
  priceWebOrder,
  WEB_ORDER_LIMITS,
  type CartLine,
  type DealPick,
  type Product,
  type WebOrderLineInput,
  type WebOrderPayBy,
  type WebOrderType,
} from "@bravobites/domain";
import { choiceOptionAvailable } from "./deal-choices";

/** { at, items } in sessionStorage: this visit's basket. */
const CART_KEY = "bravobites.web-basket.v2";
/** Where the basket used to be (localStorage: it came back days later). Removed on sight. */
const OLD_CART_KEY = "bravobites.web-cart.v1";
/**
 * Some phones bring a closed browser's tabs back with their sessionStorage: a
 * basket last open longer ago than this is from an earlier visit.
 */
export const BASKET_KEEP_MS = 30 * 60_000;
const ATTEMPT_KEY = "bravobites.web-attempt.v1";
const CUSTOMER_KEY = "bravobites.web-customer.v1";
const ORDERS_KEY = "bravobites.web-orders.v1";
/** Last status this device saw per order (id → public status) — "did it change?" for alerts. */
const SEEN_KEY = "bravobites.web-order-seen.v1";
/** id → the bill this device last saw (billSignature): "your order was updated" after Confirm. */
const SEEN_BILL_KEY = "bravobites.web-order-bill-seen.v1";
/** Checkout details being typed (this tab only): kept when the cart sheet closes. */
const DRAFT_KEY = "bravobites.web-draft.v1";
/** Orders this device already subscribed to Web Push (ids). */
const PUSH_KEY = "bravobites.web-order-push.v1";
/**
 * "My orders" keeps every order placed on this phone — waiting, confirmed,
 * done or cancelled (by the customer or the restaurant) — newest first, up to
 * 30 and for 90 days. Only Log out empties it.
 */
export const MAX_MY_ORDERS = 30;
export const MY_ORDERS_DAYS = 90;
const MY_ORDERS_KEEP_MS = MY_ORDERS_DAYS * 86_400_000;

export type WebCartItem = WebOrderLineInput;

export interface WebCustomerPrefill {
  name: string;
  phone: string;
  orderType: WebOrderType;
  address: string;
}

export interface MyWebOrder {
  id: string;
  secret: string;
  createdAt: string;
  total: number;
  /** As placed (the status page shows the restaurant's current one). Older entries have none. */
  orderType?: WebOrderType;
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

/** This visit's basket, or nothing: closed since, or left longer than BASKET_KEEP_MS. */
function readBasket(now: number = Date.now()): WebCartItem[] {
  writeJson(OLD_CART_KEY, null);
  try {
    const raw = JSON.parse(sessionStorage.getItem(CART_KEY) ?? "null") as { at?: unknown; items?: unknown } | null;
    if (!raw || typeof raw.at !== "number" || now - raw.at > BASKET_KEEP_MS) return [];
    return cleanItems(raw.items);
  } catch {
    return [];
  }
}

function writeBasket(items: readonly WebCartItem[]) {
  try {
    if (items.length) sessionStorage.setItem(CART_KEY, JSON.stringify({ at: Date.now(), items }));
    else sessionStorage.removeItem(CART_KEY);
  } catch {
    // Storage blocked / full: the cart still works for this page view.
  }
}

const str = (v: unknown, max: number) => (typeof v === "string" ? v.slice(0, max) : "");

/** Picks one basket line may carry (a deal has a few choice parts). */
export const MAX_LINE_PICKS = 20;

/**
 * Picks in one fixed order, the same option merged (qty summed), bad entries
 * dropped — so the same picks always make the same line, whatever order they
 * were tapped in. Checking them against the deal is priceCart's job.
 */
export function normPicks(raw: readonly DealPick[] | undefined): DealPick[] {
  const out: DealPick[] = [];
  for (const p of raw ?? []) {
    if (!p || !Number.isInteger(p.part) || p.part < 0 || !Number.isInteger(p.qty) || p.qty < 1) continue;
    if (typeof p.productId !== "string" || !p.productId) continue;
    const variationId = typeof p.variationId === "string" && p.variationId ? p.variationId : undefined;
    const prev = out.find((x) => x.part === p.part && x.productId === p.productId && x.variationId === variationId);
    if (prev) prev.qty += p.qty;
    else out.push({ part: p.part, productId: p.productId, ...(variationId ? { variationId } : {}), qty: p.qty });
  }
  const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  return out.sort(
    (a, b) => a.part - b.part || cmp(a.productId, b.productId) || cmp(a.variationId ?? "", b.variationId ?? ""),
  );
}

/** A stored line's picks, strictly shaped (anything odd → no picks: the line sells unpicked). */
function cleanPicks(raw: unknown): DealPick[] {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_LINE_PICKS) return [];
  const picks: DealPick[] = [];
  for (const r of raw) {
    if (!r || typeof r !== "object") return [];
    const o = r as Record<string, unknown>;
    const part = o.part;
    const qty = o.qty;
    const productId = str(o.productId, 65);
    const variationId = o.variationId == null ? "" : str(o.variationId, 65);
    if (typeof part !== "number" || !Number.isInteger(part) || part < 0 || part > 999) return [];
    if (typeof qty !== "number" || !Number.isInteger(qty) || qty < 1 || qty > WEB_ORDER_LIMITS.maxQty) return [];
    if (!productId || productId.length > 64 || variationId.length > 64) return [];
    if (o.variationId != null && !variationId) return [];
    picks.push({ part, productId, ...(variationId ? { variationId } : {}), qty });
  }
  return normPicks(picks);
}

/** A stored cart → clean lines (exported for tests). */
export function cleanItems(raw: unknown): WebCartItem[] {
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
    const picks = cleanPicks(o.picks);
    if (picks.length) item.picks = picks;
    // The same line twice (another tab, an old build): one line, qty added up.
    const same = out.find((x) => lineKey(x) === lineKey(item));
    if (same) {
      same.qty = Math.min(WEB_ORDER_LIMITS.maxQty, same.qty + item.qty);
      if (!same.note && item.note) same.note = item.note;
      continue;
    }
    out.push(item);
  }
  return out.slice(0, WEB_ORDER_LIMITS.maxLines);
}

/**
 * Newest first, at most MAX_MY_ORDERS, none older than MY_ORDERS_DAYS. The
 * status never matters: a completed or cancelled order stays in the list.
 */
export function pruneMyOrders(list: readonly MyWebOrder[], now: number = Date.now()): MyWebOrder[] {
  const seen = new Set<string>();
  const kept: { o: MyWebOrder; at: number; i: number }[] = [];
  list.forEach((o, i) => {
    if (seen.has(o.id)) return;
    seen.add(o.id);
    const at = Date.parse(o.createdAt);
    // No / bad date (very old entries): kept, after the dated ones.
    if (Number.isFinite(at) && now - at > MY_ORDERS_KEEP_MS) return;
    kept.push({ o, at: Number.isFinite(at) ? at : -Infinity, i });
  });
  kept.sort((a, b) => b.at - a.at || a.i - b.i);
  return kept.slice(0, MAX_MY_ORDERS).map((k) => k.o);
}

function cleanMyOrders(raw: unknown): MyWebOrder[] {
  if (!Array.isArray(raw)) return [];
  return pruneMyOrders(
    raw
      .filter(
        (o): o is MyWebOrder =>
          !!o &&
          typeof o === "object" &&
          typeof (o as MyWebOrder).id === "string" &&
          typeof (o as MyWebOrder).secret === "string",
      )
      .map((o) => {
        const out: MyWebOrder = {
          id: o.id,
          secret: o.secret,
          createdAt: typeof o.createdAt === "string" ? o.createdAt : "",
          total: Number(o.total) || 0,
        };
        if (o.orderType === "pickup" || o.orderType === "delivery") out.orderType = o.orderType;
        return out;
      }),
  );
}

function cleanCustomer(raw: unknown): WebCustomerPrefill | null {
  if (!raw || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  // An old saved `location` (the GPS button is gone) is dropped.
  return {
    name: str(o.name, WEB_ORDER_LIMITS.nameMax),
    phone: str(o.phone, 20),
    orderType: o.orderType === "delivery" ? "delivery" : "pickup",
    address: str(o.address, WEB_ORDER_LIMITS.addressMax),
  };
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
    items: readBasket(),
    myOrders: cleanMyOrders(readJson(ORDERS_KEY)),
    customer: cleanCustomer(readJson(CUSTOMER_KEY)),
  };
  return state;
}

function set(patch: Partial<State>) {
  state = { ...load(), ...patch };
  if (patch.items) writeBasket(patch.items);
  if (patch.myOrders) writeJson(ORDERS_KEY, patch.myOrders.length ? patch.myOrders : null);
  if ("customer" in patch) writeJson(CUSTOMER_KEY, patch.customer);
  listeners.forEach((l) => l());
}

function onStorage(e: StorageEvent) {
  // Another tab changed the orders / details: re-read on next snapshot (the basket is this tab's own).
  if (e.key === null || e.key === ORDERS_KEY || e.key === CUSTOMER_KEY) {
    state = state && { ...state, myOrders: cleanMyOrders(readJson(ORDERS_KEY)), customer: cleanCustomer(readJson(CUSTOMER_KEY)) };
    listeners.forEach((l) => l());
  }
}

/** Leaving (a reload, another app, a locked phone): the basket was open until now. */
function onLeave() {
  if (state?.items.length) writeBasket(state.items);
}

function subscribe(cb: () => void) {
  listeners.add(cb);
  if (listeners.size === 1) {
    window.addEventListener("storage", onStorage);
    window.addEventListener("pagehide", onLeave);
    document.addEventListener("visibilitychange", onLeave);
  }
  return () => {
    listeners.delete(cb);
    if (listeners.size === 0) {
      window.removeEventListener("storage", onStorage);
      window.removeEventListener("pagehide", onLeave);
      document.removeEventListener("visibilitychange", onLeave);
    }
  };
}

const getSnapshot = () => load();
const getServerSnapshot = () => EMPTY;

export function useWebCart(): State {
  return useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
}

/* ── cart actions ────────────────────────────────────────────────────── */

/** Which basket line: product + size + (deal) picks. */
export interface WebLineRef {
  productId: string;
  variationId?: string;
  picks?: readonly DealPick[];
}

/** A line's identity: the same deal with other picks (Cola vs Fizzup) is another line. */
export function lineKey(r: WebLineRef): string {
  return dealLineKey(r.productId, r.variationId || undefined, normPicks(r.picks));
}

const sameLine = (a: WebCartItem, r: WebLineRef) => lineKey(a) === lineKey(r);

/** One exact line's quantity (a deal without `picks` = its line with no picks). */
export function cartQty(
  items: readonly WebCartItem[],
  productId: string,
  variationId?: string,
  picks?: readonly DealPick[],
): number {
  const key = lineKey({ productId, variationId, picks });
  return items.find((i) => lineKey(i) === key)?.qty ?? 0;
}

/** All lines of one product: every size, every set of deal picks. */
export function cartProductQty(items: readonly WebCartItem[], productId: string): number {
  return items.reduce((n, i) => (i.productId === productId ? n + i.qty : n), 0);
}

/** The basket lines of one product (sizes / deal picks), in basket order. */
export function cartLinesOf(items: readonly WebCartItem[], productId: string): WebCartItem[] {
  return items.filter((i) => i.productId === productId);
}

/**
 * Set a line's quantity (0 removes it). Capped like the server (max qty, max
 * lines). A new line keeps the picks it was added with.
 */
export function setCartQty(productId: string, variationId: string | undefined, qty: number, picks?: readonly DealPick[]) {
  const items = load().items;
  const ref: WebLineRef = { productId, variationId, picks };
  const q = Math.max(0, Math.min(WEB_ORDER_LIMITS.maxQty, Math.floor(qty)));
  const exists = items.some((i) => sameLine(i, ref));
  if (q === 0) {
    set({ items: items.filter((i) => !sameLine(i, ref)) });
  } else if (exists) {
    set({ items: items.map((i) => (sameLine(i, ref) ? { ...i, qty: q } : i)) });
  } else if (items.length < WEB_ORDER_LIMITS.maxLines) {
    const p = normPicks(picks);
    set({ items: [...items, { productId, ...(variationId ? { variationId } : {}), qty: q, ...(p.length ? { picks: p } : {}) }] });
  }
}

/** One more of a line (a new line when there is none yet), e.g. a deal just picked in the sheet. */
export function addCartLine(ref: WebLineRef, n = 1) {
  const items = load().items;
  const cur = items.find((i) => sameLine(i, ref))?.qty ?? 0;
  setCartQty(ref.productId, ref.variationId, Math.min(WEB_ORDER_LIMITS.maxQty, cur + n), ref.picks);
}

/**
 * Re-pick a deal line ("Change"): the line takes the new picks in its place.
 * When another line already has them, the two become one (qty added, capped).
 */
export function repickCartLine(ref: WebLineRef, picks: readonly DealPick[]) {
  const items = load().items;
  const at = items.findIndex((i) => sameLine(i, ref));
  if (at < 0) return;
  const line = items[at];
  const p = normPicks(picks);
  const moved: WebCartItem = { ...line };
  if (p.length) moved.picks = p;
  else delete moved.picks;
  const key = lineKey(moved);
  if (key === lineKey(line)) return;
  const other = items.findIndex((i, n) => n !== at && lineKey(i) === key);
  if (other < 0) {
    set({ items: items.map((i, n) => (n === at ? moved : i)) });
    return;
  }
  const into = items[other];
  const merged: WebCartItem = { ...into, qty: Math.min(WEB_ORDER_LIMITS.maxQty, into.qty + line.qty) };
  if (!merged.note && line.note) merged.note = line.note;
  set({ items: items.flatMap((i, n) => (n === at ? [] : n === other ? [merged] : [i])) });
}

/** Drop the picks of a product's lines (a picked item went off the menu): the customer picks again. */
export function clearCartPicks(productId: string) {
  const items = load().items;
  let next: WebCartItem[] = [];
  for (const i of items) {
    const bare: WebCartItem = { ...i };
    if (i.productId === productId) delete bare.picks;
    const same = next.find((x) => lineKey(x) === lineKey(bare));
    if (same) {
      next = next.map((x) => (x === same ? { ...x, qty: Math.min(WEB_ORDER_LIMITS.maxQty, x.qty + bare.qty) } : x));
    } else next.push(bare);
  }
  set({ items: next });
}

export function setCartNote(productId: string, variationId: string | undefined, note: string, picks?: readonly DealPick[]) {
  const n = note.slice(0, WEB_ORDER_LIMITS.lineNoteMax);
  const ref: WebLineRef = { productId, variationId, picks };
  set({
    items: load().items.map((i) => {
      if (!sameLine(i, ref)) return i;
      const next = { ...i };
      if (n.trim()) next.note = n;
      else delete next.note;
      return next;
    }),
  });
}

/** Every line of a product (all sizes / picks) — e.g. it went off the menu. */
export function removeCartProduct(productId: string) {
  set({ items: load().items.filter((i) => i.productId !== productId) });
}

/** The lines of one size of a product (that size was removed); its other sizes stay. */
export function removeCartSize(productId: string, variationId: string | undefined) {
  set({ items: load().items.filter((i) => i.productId !== productId || i.variationId !== variationId) });
}

export function clearCart() {
  set({ items: [] });
}

/* ── pricing from the CURRENT menu ───────────────────────────────────── */

export interface PricedCart {
  /** Cart items still on the menu (what is sent), deal picks checked against the menu. */
  items: WebCartItem[];
  lines: CartLine[];
  /** Priced line key → the stored basket line it shows (to change its qty / note / picks). */
  refOf: ReadonlyMap<string, WebCartItem>;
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
 * menu (or a size that was removed) are simply left out. Deal picks that no
 * longer fit the deal (an option removed, an item off the menu) are dropped
 * from what is sent: the line shows its choice as still to pick.
 */
export function priceCart(
  items: readonly WebCartItem[],
  products: readonly Product[],
  taxPercent: number,
): PricedCart {
  const byId = new Map(products.filter((p) => p.isActive && p.id !== CUSTOM_DEAL_ID).map((p) => [p.id, p]));
  let valid: WebCartItem[] = [];
  const refOf = new Map<string, WebCartItem>();
  for (const i of items) {
    const p = byId.get(i.productId);
    if (!p) continue;
    if (p.type === "sized" ? !i.variationId || !p.variations.some((v) => v.id === i.variationId) : i.variationId) {
      continue;
    }
    let sent: WebCartItem = i;
    if (i.picks?.length) {
      const checked = checkDealPicks(p, i.picks, { allowMissing: true });
      // Same test as the server (`priceWebOrder`): each picked item on the menu, in a size it still has.
      if (checked.ok && checked.picks.every(choiceOptionAvailable(byId))) {
        sent = { ...i, picks: checked.picks };
      } else {
        sent = { ...i };
        delete sent.picks;
      }
    }
    const key = dealLineKey(sent.productId, sent.variationId, sent.picks);
    const same = refOf.has(key) ? valid.findIndex((v) => dealLineKey(v.productId, v.variationId, v.picks) === key) : -1;
    if (same >= 0) {
      // Two stored lines became one (stale picks dropped): one line, capped like the server.
      const into = valid[same];
      valid[same] = { ...into, qty: Math.min(WEB_ORDER_LIMITS.maxQty, into.qty + sent.qty), ...(into.note || !sent.note ? {} : { note: sent.note }) };
      continue;
    }
    valid.push(sent);
    refOf.set(key, i);
  }
  const empty: PricedCart = {
    items: [],
    lines: [],
    refOf: new Map(),
    count: 0,
    subtotal: 0,
    taxPercent: 0,
    taxAmount: 0,
    total: 0,
  };
  if (!valid.length) return empty;
  let res = priceWebOrder(valid, byId, taxPercent);
  // Anything else the menu can't price (a bad qty from an old page…): leave
  // that item out and price the rest, never hide the whole basket.
  while (!res.ok && "productId" in res.error) {
    const bad = res.error.productId;
    valid = valid.filter((v) => v.productId !== bad);
    for (const [k, v] of refOf) if (v.productId === bad) refOf.delete(k);
    if (!valid.length) return empty;
    res = priceWebOrder(valid, byId, taxPercent);
  }
  if (!res.ok) return empty;
  return {
    items: valid,
    ...res.value,
    refOf,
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

/* ── checkout details being typed ────────────────────────────────────── */

/**
 * What the customer typed in the checkout (not yet ordered). The sheet is
 * unmounted when it closes (X, backdrop, "See the menu"), so the fields are
 * kept here — sessionStorage: this tab only, gone after an order or Log out.
 */
export interface WebCheckoutDraft {
  orderType: WebOrderType;
  name: string;
  phone: string;
  address: string;
  note: string;
  payBy?: WebOrderPayBy;
  /** The name + number fields were open (not the "Ordering as" card). */
  contactOpen: boolean;
  /** The saved number this draft started from ("" = none): a different one now → the draft is old. */
  basePhone: string;
}

/**
 * The draft to start the checkout from, or null. Not one made over other saved details
 * (a new order or Log out since): those win. Name + number as saved (Change opened but
 * nothing changed): the "Ordering as" card again, not the open fields.
 */
export function usableDraft(
  d: WebCheckoutDraft | null,
  saved: { name?: string; phone?: string } | null | undefined,
): WebCheckoutDraft | null {
  if (!d) return null;
  if (d.basePhone !== (saved?.phone ?? "")) return null;
  const sameContact =
    Boolean(saved?.name && saved?.phone) &&
    d.name.trim() === (saved?.name ?? "").trim() &&
    d.phone.trim() === (saved?.phone ?? "").trim();
  return sameContact ? { ...d, contactOpen: false } : d;
}

export function readCheckoutDraft(): WebCheckoutDraft | null {
  try {
    const raw = sessionStorage.getItem(DRAFT_KEY);
    const d = raw ? (JSON.parse(raw) as Record<string, unknown> | null) : null;
    if (!d || typeof d !== "object" || Array.isArray(d)) return null;
    return {
      orderType: d.orderType === "delivery" ? "delivery" : "pickup",
      name: str(d.name, WEB_ORDER_LIMITS.nameMax),
      phone: str(d.phone, 32),
      address: str(d.address, WEB_ORDER_LIMITS.addressMax),
      note: str(d.note, WEB_ORDER_LIMITS.noteMax),
      payBy: d.payBy === "easypaisa" ? "easypaisa" : "cash",
      contactOpen: d.contactOpen === true,
      basePhone: str(d.basePhone, 32),
    };
  } catch {
    return null;
  }
}

export function writeCheckoutDraft(d: WebCheckoutDraft | null) {
  try {
    if (d == null) sessionStorage.removeItem(DRAFT_KEY);
    else sessionStorage.setItem(DRAFT_KEY, JSON.stringify(d));
  } catch {
    // Storage blocked: the fields just aren't kept after closing the sheet.
  }
}

/* ── after a successful order ───────────────────────────────────────── */

export function rememberOrder(order: MyWebOrder) {
  const rest = load().myOrders.filter((o) => o.id !== order.id);
  set({ myOrders: pruneMyOrders([order, ...rest]) });
}

/** After each order: these details (a changed number too) become this phone's saved ones. */
export function saveCustomer(c: WebCustomerPrefill) {
  set({ customer: c });
}

/**
 * "Log out" (there is no account: the phone only remembers): the saved details
 * AND this phone's My orders list (and any half-done Place-order attempt, the
 * last-seen statuses and the push list). Orders already placed stay with the
 * restaurant; this phone just can't open them any more. The cart is kept.
 * Use `logOutThisPhone` (components/web-order/account.ts), which also stops
 * this browser's push subscription.
 */
export function forgetThisPhone() {
  clearAttempt();
  writeCheckoutDraft(null);
  writeJson(SEEN_KEY, null);
  writeJson(SEEN_BILL_KEY, null);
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

/** id → the bill's fingerprint this device last saw (only for orders with a confirmed bill). */
export function readSeenBills(): Record<string, string> {
  const raw = readJson<unknown>(SEEN_BILL_KEY);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === "string" && k.length <= 64) out[k] = v.slice(0, 32);
  }
  return out;
}

/** Saved for this device's orders only (older ids are dropped). */
export function writeSeenBills(seen: Record<string, string>) {
  const keep = new Set(load().myOrders.map((o) => o.id));
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(seen)) if (keep.has(k)) out[k] = v;
  writeJson(SEEN_BILL_KEY, Object.keys(out).length ? out : null);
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
