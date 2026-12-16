/**
 * Request bodies of the public web-order routes → typed values. Pure (no
 * Firebase, no Next), so it is unit-tested on its own (web-order-body.test.ts).
 * Strict on shape and size; the text itself is cleaned later by the domain
 * helpers (cleanWebText / validateWebOrderCustomer).
 */
import {
  WEB_ORDER_ID_RE,
  WEB_ORDER_LIMITS,
  WEB_ORDER_REF_RE,
  type DealPick,
  type WebOrderLineInput,
  type WebOrderPayBy,
  type WebOrderType,
} from "@bravobites/domain";

/** Largest body the small routes read (lookup, cancel, push subscribe). */
export const WEB_ORDER_MAX_BODY_BYTES = 16 * 1024;
/** Orders one lookup may ask about (the website keeps this device's last 20). */
export const WEB_ORDER_LOOKUP_MAX = 20;

/** Random per-order secret made by the browser; the server keeps only its sha256. */
export const WEB_ORDER_SECRET_RE = /^[A-Za-z0-9_-]{32,128}$/;

/*
 * Raw length caps. Generous (the domain trims to its own limits after removing
 * spaces / control marks) — they only stop a body full of padding.
 */
const RAW_CAP = {
  name: WEB_ORDER_LIMITS.nameMax * 2,
  phone: 40,
  address: WEB_ORDER_LIMITS.addressMax * 2,
  note: WEB_ORDER_LIMITS.noteMax * 2,
  lineNote: WEB_ORDER_LIMITS.lineNoteMax * 2,
} as const;

/** Deal picks one line may carry (a deal has a few choice parts; each pick is one option). */
export const WEB_ORDER_MAX_LINE_PICKS = 20;
/** A deal's part index — far above any real deal, only stops absurd numbers. */
const MAX_PICK_PART = 999;
/**
 * Different products (lines + their deal picks) one order may name — more than
 * any menu has. Each one is a Firestore read (made-up ids too), so without it
 * one body of 300 lines x 20 picks could make ~6,300 reads.
 */
export const WEB_ORDER_MAX_PRODUCT_IDS = WEB_ORDER_LIMITS.maxLines;

/** Every different product id an order names (lines and deal picks): one read each. */
export function webOrderProductIds(lines: readonly WebOrderLineInput[]): string[] {
  return [...new Set(lines.flatMap((l) => [l.productId, ...(l.picks ?? []).map((p) => p.productId)]))];
}

/*
 * Largest Place-order body a VALID order can be, worked out from the limits
 * above — so raising maxLines / maxQty can never make a real order "too big".
 * Every field at its longest; free text counted at 6 bytes a character (JSON
 * may write one as "\u0000").
 */
const LONGEST_REF = "x".repeat(64);
const longestLineBytes =
  JSON.stringify({
    productId: LONGEST_REF,
    variationId: LONGEST_REF,
    qty: WEB_ORDER_LIMITS.maxQty,
    note: "",
    picks: Array.from({ length: WEB_ORDER_MAX_LINE_PICKS }, () => ({
      part: MAX_PICK_PART,
      productId: LONGEST_REF,
      variationId: LONGEST_REF,
      qty: WEB_ORDER_LIMITS.maxQty,
    })),
  }).length +
  RAW_CAP.lineNote * 6 +
  1;
/** The order's own fields (ids, name, phone, address, note, location, total) — with room to spare. */
const ORDER_FIELDS_BYTES = 4 * 1024 + (RAW_CAP.name + RAW_CAP.phone + RAW_CAP.address + RAW_CAP.note) * 6;
/** Largest body POST /api/public/web-order reads: the biggest order the limits allow. */
export const WEB_ORDER_PLACE_MAX_BODY_BYTES = ORDER_FIELDS_BYTES + WEB_ORDER_LIMITS.maxLines * longestLineBytes;

export interface PlaceWebOrderInput {
  requestId: string;
  secret: string;
  branchId: string;
  orderType: WebOrderType;
  name: string;
  phone: string;
  address: string;
  note: string;
  payBy: WebOrderPayBy;
  lines: WebOrderLineInput[];
  expectedTotal: number;
}

export type BodyResult<T> = { ok: true; value: T } | { ok: false; field?: string };

type Obj = Record<string, unknown>;

const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const absent = (v: unknown) => v === undefined || v === null;

/** Optional string: missing / null → "". A non-string or an over-long one → null (invalid). */
function optStr(v: unknown, cap: number): string | null {
  if (absent(v)) return "";
  return typeof v === "string" && v.length <= cap ? v : null;
}

/**
 * A line's deal picks (`[{part, productId, variationId?, qty}]`). Missing /
 * null / empty → none (older pages). Anything malformed → null (invalid). The
 * menu check (one of the deal's options, still sold) is priceWebOrder's.
 */
function parsePicks(v: unknown): DealPick[] | null {
  if (absent(v)) return [];
  if (!Array.isArray(v) || v.length > WEB_ORDER_MAX_LINE_PICKS) return null;
  const out: DealPick[] = [];
  for (const raw of v) {
    if (!isObj(raw)) return null;
    const { part, productId, variationId, qty } = raw;
    if (typeof part !== "number" || !Number.isInteger(part) || part < 0 || part > MAX_PICK_PART) return null;
    if (typeof productId !== "string" || !WEB_ORDER_REF_RE.test(productId)) return null;
    if (!absent(variationId) && (typeof variationId !== "string" || !WEB_ORDER_REF_RE.test(variationId))) return null;
    if (typeof qty !== "number" || !Number.isInteger(qty) || qty < 1 || qty > WEB_ORDER_LIMITS.maxQty) return null;
    out.push({ part, productId, ...(typeof variationId === "string" ? { variationId } : {}), qty });
  }
  return out;
}

function parseLine(v: unknown): WebOrderLineInput | null {
  if (!isObj(v)) return null;
  const { productId, variationId, qty, note } = v;
  if (typeof productId !== "string" || !WEB_ORDER_REF_RE.test(productId)) return null;
  if (!absent(variationId) && (typeof variationId !== "string" || !WEB_ORDER_REF_RE.test(variationId))) {
    return null;
  }
  if (typeof qty !== "number" || !Number.isInteger(qty) || qty < 1 || qty > WEB_ORDER_LIMITS.maxQty) {
    return null;
  }
  const lineNote = optStr(note, RAW_CAP.lineNote);
  if (lineNote === null) return null;
  const picks = parsePicks(v.picks);
  if (picks === null) return null;
  return {
    productId,
    ...(typeof variationId === "string" ? { variationId } : {}),
    qty,
    ...(lineNote ? { note: lineNote } : {}),
    ...(picks.length ? { picks } : {}),
  };
}

/**
 * POST /api/public/web-order body. Unknown top-level keys are ignored (an
 * older / newer website build may send more). The honeypot ("website") filled
 * in → invalid with no field, so a bot learns nothing.
 *
 * `location` is ignored too: the website no longer sends one (no GPS button),
 * and a hand-made one must not mark an order "Free delivery" / set the
 * counter's charge to 0. The counter sets the charge at Confirm.
 */
export function parsePlaceWebOrderBody(raw: unknown): BodyResult<PlaceWebOrderInput> {
  if (!isObj(raw)) return { ok: false };
  const b = raw;
  if (typeof b.requestId !== "string" || !WEB_ORDER_ID_RE.test(b.requestId)) {
    return { ok: false, field: "requestId" };
  }
  if (typeof b.secret !== "string" || !WEB_ORDER_SECRET_RE.test(b.secret)) {
    return { ok: false, field: "secret" };
  }
  if (typeof b.branchId !== "string" || !WEB_ORDER_REF_RE.test(b.branchId)) {
    return { ok: false, field: "branchId" };
  }
  if (b.orderType !== "pickup" && b.orderType !== "delivery") return { ok: false, field: "type" };

  const name = optStr(b.name, RAW_CAP.name);
  if (name === null) return { ok: false, field: "name" };
  const phone = optStr(b.phone, RAW_CAP.phone);
  if (phone === null) return { ok: false, field: "phone" };
  const address = optStr(b.address, RAW_CAP.address);
  if (address === null) return { ok: false, field: "address" };
  const note = optStr(b.note, RAW_CAP.note);
  if (note === null) return { ok: false, field: "note" };
  if (!Array.isArray(b.lines) || b.lines.length === 0 || b.lines.length > WEB_ORDER_LIMITS.maxLines) {
    return { ok: false, field: "lines" };
  }
  const lines: WebOrderLineInput[] = [];
  for (const l of b.lines) {
    const line = parseLine(l);
    if (!line) return { ok: false, field: "lines" };
    lines.push(line);
  }
  if (webOrderProductIds(lines).length > WEB_ORDER_MAX_PRODUCT_IDS) return { ok: false, field: "lines" };

  if (typeof b.expectedTotal !== "number" || !Number.isFinite(b.expectedTotal)) {
    return { ok: false, field: "expectedTotal" };
  }
  // Honeypot: a hidden field people never see. Checked after the shape so a
  // bot can't tell it apart from any other rejection.
  if (!absent(b.website) && b.website !== "") return { ok: false };

  return {
    ok: true,
    value: {
      requestId: b.requestId,
      secret: b.secret,
      branchId: b.branchId,
      orderType: b.orderType,
      name,
      phone,
      // Pickup has no address — never stored.
      address: b.orderType === "delivery" ? address : "",
      note,
      // Missing (an older page) or anything else → cash: never a reason to refuse an order.
      payBy: b.payBy === "easypaisa" ? "easypaisa" : "cash",
      lines,
      expectedTotal: b.expectedTotal,
    },
  };
}

/** POST /api/public/web-order/lookup body. Duplicate ids are asked about once. */
export function parseLookupWebOrdersBody(raw: unknown): BodyResult<{ id: string; secret: string }[]> {
  if (!isObj(raw) || !Array.isArray(raw.orders)) return { ok: false, field: "orders" };
  if (raw.orders.length > WEB_ORDER_LOOKUP_MAX) return { ok: false, field: "orders" };
  const out = new Map<string, string>();
  for (const o of raw.orders) {
    if (!isObj(o)) return { ok: false, field: "orders" };
    if (typeof o.id !== "string" || !WEB_ORDER_ID_RE.test(o.id)) return { ok: false, field: "orders" };
    if (typeof o.secret !== "string" || !WEB_ORDER_SECRET_RE.test(o.secret)) {
      return { ok: false, field: "orders" };
    }
    if (!out.has(o.id)) out.set(o.id, o.secret);
  }
  return { ok: true, value: [...out].map(([id, secret]) => ({ id, secret })) };
}

/** `{id, secret}` — POST /api/public/web-order/cancel (and the push subscribe body). */
export function parseWebOrderKeyBody(raw: unknown): BodyResult<{ id: string; secret: string }> {
  if (!isObj(raw)) return { ok: false };
  if (typeof raw.id !== "string" || !WEB_ORDER_ID_RE.test(raw.id)) return { ok: false, field: "id" };
  if (typeof raw.secret !== "string" || !WEB_ORDER_SECRET_RE.test(raw.secret)) return { ok: false, field: "secret" };
  return { ok: true, value: { id: raw.id, secret: raw.secret } };
}

/** `{id, secret, address}` — POST /api/public/web-order/address. The text's own rules: webOrderAddressIssue. */
export function parseWebOrderAddressBody(raw: unknown): BodyResult<{ id: string; secret: string; address: string }> {
  const key = parseWebOrderKeyBody(raw);
  if (!key.ok) return key;
  const { address } = raw as Obj;
  if (typeof address !== "string" || address.length > RAW_CAP.address) return { ok: false, field: "address" };
  return { ok: true, value: { ...key.value, address } };
}
