/**
 * Customers: one record per phone number. Phones arrive in every shape
 * ("+92 300 1234567", "0300-1234567", "923001234567", WhatsApp's invisible
 * direction marks…) — they are reduced to one key ("03001234567") so the same
 * person is one customer.
 */

/** Saved addresses kept per customer (most recent first). */
export const CUSTOMER_MAX_ADDRESSES = 5;
/** Other names seen with the same phone (family members, spellings). */
export const CUSTOMER_MAX_OTHER_NAMES = 5;
export const CUSTOMER_NOTE_MAX = 300;

/** Where a name / address came from: the owner (Admin), the customer on the website, or the counter (POS). */
export type CustomerHistorySource = "owner" | "web" | "counter";
/** One name or address the customer had, the last time it was used. */
export interface CustomerHistoryEntry {
  value: string;
  /** ISO time it was last used ("" = not known: set before this was kept). */
  at: string;
  by: CustomerHistorySource;
}

export interface Customer {
  /** = phone key ("03001234567"). */
  id: string;
  phone: string;
  name: string;
  /** Other names used with this phone, newest first. */
  otherNames: string[];
  /** Delivery addresses, newest first. */
  addresses: string[];
  /** Counter note ("extra spicy", "gate 2"). */
  note: string;
  orderCount: number;
  /** How many of orderCount came from the website (absent: not counted yet for this customer). */
  webOrderCount?: number;
  totalSpent: number;
  firstOrderAt: string;
  lastOrderAt: string;
  lastOrderId?: string;
  lastBranchId?: string;
  /** Who last wrote the note. */
  noteUpdatedByName?: string;
  /**
   * The owner's hand-set name is the main name right now. Owner rule: it stays
   * main until a newer order comes — that order's name then leads and the
   * owner's name stays in otherNames (history).
   */
  nameLocked?: boolean;
  /** Names the owner set by hand, newest first (kept as history). */
  ownerNames?: string[];
  /** When the owner last set the name (ISO) — an order after it takes over. */
  nameSetAt?: string;
  /** Every name with when / who (newest first; the current one first). Rebuilt with the stats. */
  nameHistory?: CustomerHistoryEntry[];
  /** Every delivery address with when / who (newest first). */
  addressHistory?: CustomerHistoryEntry[];
  /** Other numbers merged into this customer by the owner. */
  altPhones?: string[];
  /** This number was merged into another customer (that key). */
  mergedInto?: string;
}

// Invisible marks a copy from WhatsApp / contacts leaves around a number.
const INVISIBLE = /[​-‏‪-‮⁠-⁩﻿]/g;

/** Urdu / Arabic-Indic digits (۰۳۰۰…, ٠٣٠٠…) as ASCII 0–9. */
export function asciiDigits(s: string): string {
  return s.replace(/[\u0660-\u0669\u06F0-\u06F9]/g, (ch) => String(ch.charCodeAt(0) & 0xf));
}

/**
 * A phone as its key: digits only, Pakistani numbers with their trunk 0
 * (03XXXXXXXXX for mobiles; +92 / 0092 / 92 / missing 0 fixed), foreign
 * numbers without the "00" / "+". "" when there is no usable number.
 * A key is its own key: phoneKey(phoneKey(x)) === phoneKey(x).
 */
export function phoneKey(raw: string | null | undefined): string {
  let d = asciiDigits(String(raw ?? "")).replace(INVISIBLE, "").replace(/\D/g, "");
  // Country code, in any order and even typed twice ("+92 0092 300…"): "00" is the same as
  // "+" (0092… = +92…, 00971… = +971…); 92 is Pakistan (no local number starts with 92);
  // "092 300 1234567" is +92 written with a 0 (local 092x numbers are only 10–11 digits).
  let stripped = false;
  for (;;) {
    if (d.startsWith("00")) d = d.slice(2);
    else if (d.startsWith("092") && (d.length === 12 || d.length === 13)) d = d.slice(1);
    else if (d.startsWith("92") && d.length >= 11) {
      d = d.slice(2);
      stripped = true;
    } else break;
  }
  // Put the trunk 0 back: after a country code any national number ("21 111 123 456" → 021…);
  // without one, a mobile / landline typed without its 0 ("3001234567", "511234567").
  if (!d.startsWith("0") && d.length >= 9 && d.length <= (stripped ? 11 : 10)) d = `0${d}`;
  // Two numbers typed in one box, or junk: no key (the rules accept 7–15 digits).
  return d.length >= 7 && d.length <= 15 ? d : "";
}

/** A Pakistani mobile key: 03XXXXXXXXX. */
export function isMobileKey(key: string): boolean {
  return /^03\d{9}$/.test(key);
}

/** "0300 1234567" for a mobile key; other numbers as they are. */
export function formatPhone(key: string): string {
  return isMobileKey(key) ? `${key.slice(0, 4)} ${key.slice(4)}` : key;
}

const norm = (s: string) => s.replace(INVISIBLE, "").trim().replace(/\s+/g, " ");
const lower = (s: string) => norm(s).toLowerCase();

/** Without repeats (case-insensitive), first kept. */
function dedupe(list: readonly string[]): string[] {
  const seen = new Set<string>();
  return list.filter((x) => {
    const k = lower(x);
    if (!k || seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

/** `value` first, then the rest without it (case-insensitive), at most `max`. */
export function pushRecent(list: readonly string[], value: string, max: number): string[] {
  const v = norm(value);
  if (!v) return list.slice(0, max);
  return [v, ...list.filter((x) => lower(x) !== lower(v))].slice(0, max);
}

export type CustomerMatch = { customer: Customer; rank: number };

/**
 * Customers for a search box: by phone (any part of the number, typed in any
 * shape) or by name (start of a word first, then anywhere; other names too).
 * Best first; recent customers win ties.
 */
export function searchCustomers(customers: readonly Customer[], query: string, limit = 8): Customer[] {
  const q = lower(asciiDigits(query));
  if (!q) return [];
  const digits = q.replace(/\D/g, "");
  // "300 123…" without the 0, or a partly typed "+92 300…" / "0092 300…" / "92300…":
  // compare against the key's form too.
  const qKey = digits.length >= 7 ? phoneKey(digits) : "";
  const intl = /^(\+|00)92/.test(q.replace(/[^\d+]/g, "")) || (digits.startsWith("92") && digits.length >= 5);
  const tail = (intl ? digits.replace(/^(00)?92/, "") : digits).replace(/^0+/, "");
  // A foreign number typed with "00" ("00971 50…") is kept without it ("971…").
  const plain = digits.startsWith("00") ? digits.slice(2) : "";
  const words = q.replace(/[^\p{L}\p{N}\s]/gu, " ").split(/\s+/).filter(Boolean);

  const matches: CustomerMatch[] = [];
  for (const c of customers) {
    let rank = 0;
    if (digits.length >= 3) {
      if (qKey && c.id === qKey) rank = 100;
      else if (c.id.startsWith(digits) || (tail && c.id.startsWith(`0${tail}`)) || (plain && c.id.startsWith(plain))) rank = 80;
      // Middle digits as typed ("4445"); a typed leading 0 means the start, handled above.
      else if (c.id.includes(digits)) rank = 60;
    }
    if (rank === 0 && words.length > 0) {
      const names = [c.name, ...c.otherNames].map(lower);
      const all = (fn: (n: string, w: string) => boolean) => names.some((n) => words.every((w) => fn(n, w)));
      if (names.some((n) => n === q)) rank = 70;
      else if (all((n, w) => n.split(" ").some((part) => part.startsWith(w)))) rank = 50;
      else if (all((n, w) => n.includes(w))) rank = 30;
    }
    if (rank > 0) matches.push({ customer: c, rank });
  }
  matches.sort(
    (a, b) =>
      b.rank - a.rank ||
      b.customer.lastOrderAt.localeCompare(a.customer.lastOrderAt) ||
      a.customer.name.localeCompare(b.customer.name),
  );
  return matches.slice(0, limit).map((m) => m.customer);
}

/** What one order adds to its customer (before it reaches the cloud, or for a rebuild). */
export interface CustomerVisit {
  key: string;
  name: string;
  address?: string;
  total: number;
  at: string;
  /** Sold from a website order. */
  web?: boolean;
}

/**
 * A customer after one more order. The name and delivery address on the newest
 * order become the main ones; the old name moves to otherNames and the old
 * addresses stay after it (history the owner can still see). Also over a name
 * the owner set by hand (nameLocked): a newer order's name leads, the owner's
 * name joins otherNames — the same rule the server's rebuild keeps
 * (lib/server/customers.ts statsDoc).
 * Pure — the caller decides once-only.
 */
export function applyVisit(prev: Customer | null, v: CustomerVisit): Customer {
  const name = norm(v.name);
  const base: Customer = prev ?? {
    id: v.key,
    phone: v.key,
    name: name,
    otherNames: [],
    addresses: [],
    note: "",
    orderCount: 0,
    webOrderCount: 0,
    totalSpent: 0,
    firstOrderAt: v.at,
    lastOrderAt: v.at,
  };
  const newer = !prev || v.at >= prev.lastOrderAt;
  let displayName = base.name;
  let otherNames = base.otherNames;
  if (name && lower(name) !== lower(base.name)) {
    if (newer || !base.name) {
      // The newest order's name leads; the old one is kept among the others.
      displayName = name;
      const others = base.name ? [base.name, ...otherNames] : otherNames;
      otherNames = dedupe(others.filter((n) => lower(n) !== lower(name))).slice(0, CUSTOMER_MAX_OTHER_NAMES);
    } else if (!otherNames.some((n) => lower(n) === lower(name))) {
      otherNames = [...otherNames, name].slice(0, CUSTOMER_MAX_OTHER_NAMES);
    }
  }
  const addr = v.address ? norm(v.address) : "";
  const addresses = addr
    ? newer
      ? pushRecent(base.addresses, addr, CUSTOMER_MAX_ADDRESSES)
      : base.addresses.some((a) => lower(a) === lower(addr))
        ? base.addresses
        : [...base.addresses, addr].slice(0, CUSTOMER_MAX_ADDRESSES)
    : base.addresses;
  return {
    ...base,
    name: displayName,
    // A newer order's name took over from the owner's: no longer "set by the owner".
    ...(base.nameLocked && displayName !== base.name ? { nameLocked: false } : {}),
    otherNames,
    addresses,
    orderCount: base.orderCount + 1,
    // Not counted yet on the saved customer: stays unknown rather than wrong.
    ...(base.webOrderCount === undefined ? {} : { webOrderCount: base.webOrderCount + (v.web ? 1 : 0) }),
    totalSpent: Math.round((base.totalSpent + (Number(v.total) || 0)) * 100) / 100,
    // A customer with only a note so far has no first order yet.
    firstOrderAt: !base.firstOrderAt || v.at < base.firstOrderAt ? v.at : base.firstOrderAt,
    lastOrderAt: newer ? v.at : base.lastOrderAt,
  };
}

/** otherNames for a main name: the rest of `pool` (order and owner names), no repeats, capped. */
export function otherNamesFor(main: string, pool: readonly string[]): string[] {
  return dedupe(pool.map(norm).filter((n) => n && lower(n) !== lower(main))).slice(0, CUSTOMER_MAX_OTHER_NAMES);
}

/** What a customer's stats are built from: their orders. */
export interface CustomerOrderLike {
  id: string;
  createdAt: string;
  status?: string;
  total: number;
  refundAmount?: number;
  customerName?: string;
  /** Web order: the customer's previously saved name when the order came with another one — kept as another name. */
  altCustomerName?: string;
  deliveryAddress?: string;
  /** Who wrote the name / address when not the sale's own source: a web sale's fixed at the counter. */
  nameBy?: CustomerHistorySource;
  addressBy?: CustomerHistorySource;
  branchId?: string;
}

/** A customer's numbers, from their orders (the source of truth; see statsFromOrders). */
export interface CustomerStats {
  name: string;
  otherNames: string[];
  addresses: string[];
  orderCount: number;
  webOrderCount: number;
  totalSpent: number;
  firstOrderAt: string;
  lastOrderAt: string;
  lastOrderId: string;
  lastBranchId: string;
  /** The newest order's time, cancelled ones too (it gave the name): an owner's name set later still leads. */
  newestAt: string;
  /** Each name / address with the last order that used it (newest first; web vs counter). */
  nameLog: CustomerHistoryEntry[];
  addressLog: CustomerHistoryEntry[];
}

/** Max entries kept in nameHistory / addressHistory. */
export const CUSTOMER_MAX_HISTORY = 10;

/** A sale made from a web order ("web_<id>") vs at the counter. */
const orderSource = (o: Pick<CustomerOrderLike, "id">): CustomerHistorySource =>
  o.id.startsWith("web_") ? "web" : "counter";

/** Each value once (case-insensitive), newest first, capped. */
export function historyMerge(entries: readonly CustomerHistoryEntry[], max = CUSTOMER_MAX_HISTORY): CustomerHistoryEntry[] {
  const seen = new Set<string>();
  const out: CustomerHistoryEntry[] = [];
  const sorted = entries
    .map((e) => ({ ...e, value: norm(e.value) }))
    .filter((e) => e.value)
    // Known times newest first; unknown ("") keep their order after them.
    .map((e, i) => ({ e, i }))
    .sort((a, b) => (a.e.at && b.e.at ? b.e.at.localeCompare(a.e.at) : a.e.at ? -1 : b.e.at ? 1 : a.i - b.i) || a.i - b.i)
    .map((x) => x.e);
  for (const e of sorted) {
    const k = lower(e.value);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(e);
    if (out.length >= max) break;
  }
  return out;
}

/**
 * A customer's stats rebuilt from all their orders — so cancels, refunds,
 * edits, a phone changed later or a sale uploaded twice can never leave the
 * numbers wrong. Cancelled orders don't count; refunds come off the spend.
 * Names and addresses newest first: the latest order's name and delivery
 * address are the main ones, older ones follow as history. Owner rule: a
 * sale cancelled later still gave its name and address (the order was
 * confirmed with the customer, e.g. a web order on a call) — cancelling it
 * changes the counts, not the name — and a customer whose orders were all
 * cancelled stays in the list (0 orders). null when there is no order.
 */
export function statsFromOrders(orders: readonly CustomerOrderLike[]): CustomerStats | null {
  const newestFirst = orders
    .slice()
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
  if (newestFirst.length === 0) return null;
  const counted = newestFirst.filter((o) => o.status !== "cancelled");
  // Dates and "last order" from the orders that count; all cancelled: from those.
  const dated = counted.length ? counted : newestFirst;
  const names = dedupe(newestFirst.flatMap((o) => [norm(o.customerName ?? ""), norm(o.altCustomerName ?? "")]));
  const addresses = dedupe(newestFirst.map((o) => norm(o.deliveryAddress ?? ""))).slice(0, CUSTOMER_MAX_ADDRESSES);
  const spent = counted.reduce((s, o) => s + Math.max(0, (Number(o.total) || 0) - (Number(o.refundAmount) || 0)), 0);
  const newest = dated[0]!;
  // Who wrote each name / address and when (the latest order that used it).
  const nameLog = historyMerge([
    ...newestFirst.map((o) => ({ value: o.customerName ?? "", at: o.createdAt, by: o.nameBy ?? orderSource(o) })),
    // The saved name a web order carried along: only if no order of theirs here has it.
    ...newestFirst.map((o) => ({ value: o.altCustomerName ?? "", at: "", by: orderSource(o) })),
  ]);
  const addressLog = historyMerge(
    newestFirst.map((o) => ({ value: o.deliveryAddress ?? "", at: o.createdAt, by: o.addressBy ?? orderSource(o) })),
    CUSTOMER_MAX_ADDRESSES,
  );
  return {
    name: names[0] ?? "",
    otherNames: names.slice(1, 1 + CUSTOMER_MAX_OTHER_NAMES),
    addresses,
    orderCount: counted.length,
    webOrderCount: counted.filter((o) => orderSource(o) === "web").length,
    totalSpent: Math.round(spent * 100) / 100,
    firstOrderAt: dated[dated.length - 1]!.createdAt,
    lastOrderAt: newest.createdAt,
    lastOrderId: newest.id,
    lastBranchId: newest.branchId ?? "",
    newestAt: newestFirst[0]!.createdAt,
    nameLog,
    addressLog,
  };
}

/** Dashboard numbers over the customer list. `sinceIso`: start of "new" (e.g. this month). */
export function customerKpis(customers: readonly Customer[], sinceIso: string) {
  const active = customers.filter((c) => c.orderCount > 0);
  const repeat = active.filter((c) => c.orderCount >= 2).length;
  return {
    total: active.length,
    repeat,
    repeatPct: active.length ? Math.round((repeat / active.length) * 100) : 0,
    newSince: active.filter((c) => c.firstOrderAt >= sinceIso).length,
  };
}
