/**
 * Contract between the customer website and `/api/public/web-order`.
 * The browser never sends prices; the server re-prices from the menu.
 */
import type {
  WebOrderBillLine,
  WebOrderDeliveryPay,
  WebOrderLineInput,
  WebOrderPayBy,
  WebOrderPublicStatus,
  WebOrderType,
} from "@bravobites/domain";

export const WEB_ORDER_API = "/api/public/web-order";
export const WEB_ORDER_LOOKUP_API = "/api/public/web-order/lookup";
/** Header that carries the per-order secret (never in the URL). */
export const WEB_ORDER_SECRET_HEADER = "x-web-order-secret";

/** POST /api/public/web-order */
export interface PlaceWebOrderBody {
  /** Client-made id (WEB_ORDER_ID_RE) — the same on every retry of this order. */
  requestId: string;
  /** Random 32+ chars; the server keeps only its sha256. Needed to read the status. */
  secret: string;
  branchId: string;
  orderType: WebOrderType;
  name: string;
  phone: string;
  address?: string;
  note?: string;
  /** Only sent for EasyPaisa; absent = cash. */
  payBy?: WebOrderPayBy;
  lines: WebOrderLineInput[];
  /** Total the customer saw (without delivery). Different on the server → 409 price_changed. */
  expectedTotal: number;
  /** Honeypot — must be empty. */
  website?: string;
}

export type PlaceWebOrderErrorCode =
  | "off" // online ordering switched off
  | "closed" // outside order hours
  | "invalid" // bad body / field
  | "urdu" // Urdu letters in name / address / note
  | "unavailable" // an item is no longer on the menu
  | "price_changed" // menu prices changed since the page loaded
  | "too_big" // more than one order can hold (Firestore's 1 MiB per document)
  | "busy" // too many orders waiting at the branch
  | "rate" // too many orders from this phone / connection
  | "conflict" // requestId already used with another secret
  | "server";

export type PlaceWebOrderResponse =
  | { ok: true; id: string; total: number }
  | {
      ok: false;
      code: PlaceWebOrderErrorCode;
      /** For "invalid": which field (name | phone | address | type | lines …). */
      field?: string;
      /** For "unavailable": the product id. */
      productId?: string;
      /** For "unavailable": the deal is on sale, a picked item (drink…) of it is not. */
      choice?: boolean;
      /** For "unavailable": only one size of it is gone — `variationId` (none = the line sent without a size). */
      size?: boolean;
      variationId?: string;
      /** For "closed": the hours, HH:mm. */
      openFrom?: string;
      openTo?: string;
      /** For "price_changed": the server's total. */
      total?: number;
    };

/** One order as the customer's page sees it (no staff fields). */
export interface PublicWebOrderView {
  id: string;
  status: WebOrderPublicStatus;
  /** Once the sale exists: the sale's (delivery → delivery, anything else → pickup). */
  orderType: WebOrderType;
  /** A delivery's address: the customer's own, or the sale's once it exists (the counter may have fixed it). */
  deliveryAddress?: string;
  branchName: string;
  /** Branch phone for "please call" (may be empty). */
  branchPhone: string;
  /** Where to pick up: the branch address (public, as on the website footer). */
  branchAddress?: string;
  /** Google Maps link to the branch (pin when set, else name / address search). */
  branchMapsUrl?: string;
  /** The shop's WhatsApp number (settings), as on the rest of the site; may be empty. */
  whatsappNumber?: string;
  createdAt: string;
  /**
   * Once the sale (orders/web_<id>) exists: the sale's items; confirmed but the
   * sale not on the server yet: the snapshot taken at Confirm (confirmedLines);
   * before that, what was sent. Deal lines carry their contents (`parts`).
   */
  lines: WebOrderBillLine[];
  subtotal: number;
  taxAmount: number;
  /** Total without delivery, as placed. */
  total: number;
  freeDelivery?: boolean;
  /** Set once confirmed. */
  deliveryCharges?: number;
  /** Money off the counter gave on the sale (after Confirm); only when > 0. */
  discountAmount?: number;
  deliveryPay?: WebOrderDeliveryPay;
  /** The customer's choice; once the sale exists: the sale's method (the counter may have changed it). */
  payBy: WebOrderPayBy;
  /** The sale is marked paid at the counter. */
  paid?: boolean;
  /** Final bill (confirmed). */
  confirmedTotal?: number;
  /** Receipt number (confirmed + synced). */
  orderNumber?: number;
  /** ISO — confirmed time + ready-in minutes. */
  readyAt?: string;
  cancelReason?: string;
  /** The items / type (sale, else the Confirm snapshot) differ from what the customer sent — deal contents included. */
  updatedByRestaurant?: boolean;
}

/** POST /api/public/web-order/lookup — up to 20 of this device's orders. */
export interface LookupWebOrdersBody {
  orders: { id: string; secret: string }[];
}
export type LookupWebOrdersResponse =
  | { ok: true; orders: PublicWebOrderView[] }
  | { ok: false; code: "invalid" | "rate" | "server" };

/* ── Round 3: the customer cancels, and Web Push ─────────────────────── */

/** POST — the customer cancels their own order while it is still waiting. */
export const WEB_ORDER_CANCEL_API = "/api/public/web-order/cancel";
/** GET — the VAPID public key for `pushManager.subscribe({ applicationServerKey })`. */
export const WEB_PUSH_KEY_API = "/api/public/web-push/key";
/** POST — save this browser's push subscription for one order. */
export const WEB_PUSH_SUBSCRIBE_API = "/api/public/web-push/subscribe";
/** POST (staff, Bearer ID token) — push the order's current status to the customer. */
export const WEB_ORDER_NOTIFY_API = "/api/web-order/notify";

/** POST /api/public/web-order/cancel */
export interface CancelWebOrderBody {
  id: string;
  secret: string;
}
/**
 * 200 ok · 409 too_late (already confirmed or cancelled) · 404 not_found (wrong
 * id or secret) · 400 invalid · 429 rate · 500 server.
 */
export type CancelWebOrderResponse =
  | { ok: true }
  | { ok: false; code: "too_late" | "not_found" | "invalid" | "rate" | "server" };

/** POST — the customer changes their delivery address while the order is still waiting. */
export const WEB_ORDER_ADDRESS_API = "/api/public/web-order/address";
export interface ChangeWebOrderAddressBody {
  id: string;
  secret: string;
  address: string;
}
/** Statuses as for cancel; "urdu" = Urdu letters (400). `address` = as saved (cleaned). */
export type ChangeWebOrderAddressResponse =
  | { ok: true; address: string }
  | { ok: false; code: "too_late" | "not_found" | "invalid" | "urdu" | "rate" | "server" };

/** GET /api/public/web-push/key */
export type WebPushKeyResponse = { ok: true; publicKey: string } | { ok: false };

/** POST /api/public/web-push/subscribe — `subscription` = `PushSubscription.toJSON()`. */
export interface WebPushSubscribeBody {
  id: string;
  secret: string;
  subscription: PushSubscriptionJSON;
}
/** 200 ok · 404 not_found (wrong id or secret) · 400 invalid · 429 rate · 500 server. */
export type WebPushSubscribeResponse =
  | { ok: true }
  | { ok: false; code: "not_found" | "invalid" | "rate" | "server" };

/** POST /api/web-order/notify (header `Authorization: Bearer <staff ID token>`). */
export interface NotifyWebOrderBody {
  id: string;
}
/** `sent` = notifications the push services accepted (0: no subscription, or nothing new to tell). */
export type NotifyWebOrderResponse =
  | { ok: true; sent: number }
  | { ok: false; code: "not_found" | "invalid" | "server" };

/** What the service worker receives in a push (worker/index.ts shows it). */
export interface WebOrderPushPayload {
  title: string;
  body: string;
  /** Same-origin path to open on tap: "/orders/<id>". */
  url: string;
  /** "wo-<id>": a newer status replaces the older notification. */
  tag: string;
}
