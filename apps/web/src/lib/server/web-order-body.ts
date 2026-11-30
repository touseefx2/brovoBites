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
  isValidLatLng,
  type WebOrderLineInput,
  type WebOrderLocation,
  type WebOrderType,
} from "@bravobites/domain";

/** Largest body either route reads (a full 30-line order is ~4 KB). */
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

/** Phone GPS can report thousands of metres indoors; beyond this it is junk. */
const MAX_ACCURACY_M = 100_000;

export interface PlaceWebOrderInput {
  requestId: string;
  secret: string;
  branchId: string;
  orderType: WebOrderType;
  name: string;
  phone: string;
  address: string;
  location: WebOrderLocation | null;
  note: string;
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

function parseLocation(v: unknown): WebOrderLocation | null | undefined {
  if (absent(v)) return null;
  if (!isObj(v)) return undefined;
  const { lat, lng, accuracyM } = v;
  if (!isValidLatLng(lat, lng)) return undefined;
  if (typeof accuracyM !== "number" || !Number.isFinite(accuracyM)) return undefined;
  if (accuracyM < 0 || accuracyM > MAX_ACCURACY_M) return undefined;
  return { lat: lat as number, lng: lng as number, accuracyM };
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
  return {
    productId,
    ...(typeof variationId === "string" ? { variationId } : {}),
    qty,
    ...(lineNote ? { note: lineNote } : {}),
  };
}

/**
 * POST /api/public/web-order body. Unknown top-level keys are ignored (an
 * older / newer website build may send more). The honeypot ("website") filled
 * in → invalid with no field, so a bot learns nothing.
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
  const location = parseLocation(b.location);
  if (location === undefined) return { ok: false, field: "location" };

  if (!Array.isArray(b.lines) || b.lines.length === 0 || b.lines.length > WEB_ORDER_LIMITS.maxLines) {
    return { ok: false, field: "lines" };
  }
  const lines: WebOrderLineInput[] = [];
  for (const l of b.lines) {
    const line = parseLine(l);
    if (!line) return { ok: false, field: "lines" };
    lines.push(line);
  }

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
      // Pickup has no address / location — never stored.
      address: b.orderType === "delivery" ? address : "",
      location: b.orderType === "delivery" ? location : null,
      note,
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
