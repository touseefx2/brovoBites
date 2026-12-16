import "server-only";

import {
  FieldValue,
  Timestamp,
  type DocumentData,
  type Firestore,
  type Query,
  type QueryDocumentSnapshot,
} from "firebase-admin/firestore";
import {
  DEFAULT_SETTINGS,
  WEB_ORDER_LIMITS,
  hasArabicScript,
  priceWebOrder,
  webOrderAbuseRefusal,
  webOrderLinesTooBig,
  validateWebOrderCustomer,
  type Product,
  type WebOrderAbuseCounts,
  type WebOrderAbuseLimits,
} from "@bravobites/domain";
import { asCategory, asProduct, parseShopSettings } from "@/lib/firestore-parse";
import type { PlaceWebOrderResponse } from "@/lib/web-orders/api-types";
import { webOrderProductIds, type PlaceWebOrderInput } from "./web-order-body";
import { webOrderHoursRefusal } from "./web-order-hours";
import { connectionHash, isCountedConnection } from "./web-order-http";
import { getWebOrderIpKey } from "./web-order-ip-key";
import { secretMatches, sha256Hex } from "./web-order-view";

/**
 * Placing a web order (POST /api/public/web-order), with the Admin SDK. The
 * browser's prices are never used: the order is re-priced from the menu as it
 * is right now, and written only once all checks pass.
 */

/** Orders still waiting (status "new", not yet Missed) at one branch before new ones are refused. */
const BRANCH_WAITING_CAP = 15;
/** Only for a project without the (branchId, status, createdAtServer) index yet: "new" docs scanned. */
const BRANCH_SCAN_LIMIT = 50;
// Per connection / per phone (owner asked, 4 Dec 2026; the numbers are set in
// Admin → Landing, ShopSettings.webOrder*Max): mobile data in Pakistan puts
// many phones behind one public IP, so these count orders still WAITING plus a
// loose hourly cap per connection — see ordersLimitCounts.
/** The customer's total may differ from ours by rounding only. */
const PRICE_TOLERANCE = 0.5;

export type PlaceResult = { status: number; body: PlaceWebOrderResponse };

const fail = (status: number, body: Omit<Extract<PlaceWebOrderResponse, { ok: false }>, "ok">): PlaceResult => ({
  status,
  body: { ok: false, ...body },
});

/** Same request sent again (a retry after a lost reply): same answer, nothing new written. */
function replay(data: DocumentData, secret: string, id: string): PlaceResult {
  return secretMatches(secret, data.secretHash)
    ? { status: 200, body: { ok: true, id, total: Number(data.total) || 0 } }
    : fail(409, { code: "conflict" });
}

/** Firestore refuses `undefined` fields (CartLine has optional ones). */
const plain = <T,>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

/** The query needs a composite index that isn't deployed (Admin SDK: gRPC 9). */
function isMissingIndex(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return code === 9 || String(code ?? "").includes("failed-precondition");
}

/**
 * Orders still waiting at a branch (status new, not yet Missed), counted up to
 * the cap: at most BRANCH_WAITING_CAP reads. A soft cap, so it runs outside
 * the placement transaction (two orders at the same instant may pass it by one).
 */
async function waitingAtBranch(db: Firestore, branchId: string, missedBefore: number): Promise<number> {
  const base = db.collection("webOrders").where("branchId", "==", branchId).where("status", "==", "new");
  try {
    const snap = await base
      .where("createdAtServer", ">=", Timestamp.fromMillis(missedBefore))
      .orderBy("createdAtServer", "desc")
      .limit(BRANCH_WAITING_CAP)
      .get();
    return snap.size;
  } catch (err) {
    if (!isMissingIndex(err)) throw err;
    // Index not deployed yet: the old scan (old Missed ones skipped).
    const snap = await base.limit(BRANCH_SCAN_LIMIT).get();
    return snap.docs.filter((d) => {
      const at = d.get("createdAtServer");
      return !(at instanceof Timestamp) || at.toMillis() >= missedBefore;
    }).length;
  }
}

/** Up to `max` docs of `primary`; without its index, `fallback` (equality only) filtered here. */
async function countUpTo(
  primary: Query,
  fallback: Query,
  keep: (d: QueryDocumentSnapshot) => boolean,
  max: number,
): Promise<number> {
  try {
    return (await primary.limit(max).get()).size;
  } catch (err) {
    if (!isMissingIndex(err)) throw err;
    const snap = await fallback.limit(BRANCH_SCAN_LIMIT).get();
    return Math.min(max, snap.docs.filter(keep).length);
  }
}

const createdAtMs = (d: QueryDocumentSnapshot): number => {
  const at = d.get("createdAtServer");
  return at instanceof Timestamp ? at.toMillis() : Number.POSITIVE_INFINITY; // a write still landing counts
};

/**
 * Orders from this connection (ipHash) / for this phone that are still waiting
 * (status new, not yet Missed), and from this connection in the last hour —
 * each counted only up to its limit (a few reads). Soft, like the branch cap:
 * runs outside the placement transaction.
 */
async function ordersLimitCounts(
  db: Firestore,
  ipHash: string | null,
  phone: string,
  limits: WebOrderAbuseLimits,
  missedBefore: number,
  nowMs: number,
): Promise<WebOrderAbuseCounts> {
  const col = db.collection("webOrders");
  // A limit of 0 is off: nothing read for it.
  const waiting = (field: "ipHash" | "customerPhone", value: string | null, max: number) => {
    if (!value || max <= 0) return null;
    const base = col.where(field, "==", value);
    return countUpTo(
      base.where("status", "==", "new").where("createdAtServer", ">=", Timestamp.fromMillis(missedBefore)),
      base,
      (d) => d.get("status") === "new" && createdAtMs(d) >= missedBefore,
      max,
    );
  };
  const hourAgo = nowMs - 60 * 60_000;
  const [phoneWaiting, ipWaiting, ipLastHour] = await Promise.all([
    waiting("customerPhone", phone, limits.webOrderPhoneWaitingMax),
    waiting("ipHash", ipHash, limits.webOrderIpWaitingMax),
    ipHash && limits.webOrderIpHourMax > 0
      ? countUpTo(
          col.where("ipHash", "==", ipHash).where("createdAtServer", ">=", Timestamp.fromMillis(hourAgo)),
          col.where("ipHash", "==", ipHash),
          (d) => createdAtMs(d) >= hourAgo,
          limits.webOrderIpHourMax,
        )
      : null,
  ]);
  return { phoneWaiting, ipWaiting, ipLastHour };
}

export async function placeWebOrder(
  db: Firestore,
  input: PlaceWebOrderInput,
  ip: string,
  now: Date = new Date(),
): Promise<PlaceResult> {
  const orderRef = db.collection("webOrders").doc(input.requestId);
  const nowMs = now.getTime();
  // e. Name / phone / address / note — before any read, so a bad request costs nothing.
  const customer = validateWebOrderCustomer({
    name: input.name,
    phone: input.phone,
    orderType: input.orderType,
    address: input.address,
    note: input.note,
  });
  if (!customer.ok) {
    return customer.field === "urdu"
      ? fail(400, { code: "urdu" })
      : fail(400, { code: "invalid", field: customer.field });
  }
  // Line notes (deal choices) print on the kitchen slip too; the POS80 has no Urdu.
  if (input.lines.some((l) => l.note && hasArabicScript(l.note))) return fail(400, { code: "urdu" });
  const c = customer.value;

  // f. A retry of an order already placed: same answer, nothing new written.
  const existing = await orderRef.get();
  if (existing.exists) return replay(existing.data()!, input.secret, input.requestId);

  // g. Settings read fresh — the owner's On/Off switch must act at once.
  const settingsSnap = await db.collection("settings").limit(1).get();
  const settings = settingsSnap.docs[0] ? parseShopSettings(settingsSnap.docs[0].data()) : DEFAULT_SETTINGS;
  // Off, or outside the hours + WEB_ORDER_CLOSE_GRACE_MIN (a Place order
  // pressed right at closing still goes through).
  const refused = webOrderHoursRefusal(settings, now);
  if (refused) return refused;

  // h. Branch.
  const branchSnap = await db.collection("branches").doc(input.branchId).get();
  const branch = branchSnap.data();
  if (!branchSnap.exists || !branch || branch.isActive === false) return fail(400, { code: "invalid", field: "branchId" });

  // Busy: before the menu reads. Missed orders (older than expireMinutes) nobody
  // cleared don't count, so they can't block the branch forever.
  const missedBefore = nowMs - WEB_ORDER_LIMITS.expireMinutes * 60_000;
  if ((await waitingAtBranch(db, input.branchId, missedBefore)) >= BRANCH_WAITING_CAP) return fail(429, { code: "busy" });

  // Too many from this connection / phone (a prankster filling the counter).
  const ipHash = isCountedConnection(ip) ? connectionHash(ip, await getWebOrderIpKey(db)) : null;
  if (webOrderAbuseRefusal(await ordersLimitCounts(db, ipHash, c.phone, settings, missedBefore, nowMs), settings)) {
    return fail(429, { code: "rate" });
  }

  // i. Menu: a product is on sale only when it and its category are both active.
  // The picked items of deals too (a drink picked for a deal is checked like a line).
  // At most WEB_ORDER_MAX_PRODUCT_IDS (parser), and the route charged the rate bucket by their count.
  const productIds = webOrderProductIds(input.lines);
  const productSnaps = await db.getAll(...productIds.map((id) => db.collection("products").doc(id)));
  const products = productSnaps.filter((s) => s.exists).map((s) => asProduct(s.id, s.data()!));
  const categoryIds = [...new Set(products.map((p) => p.categoryId).filter(Boolean))];
  const categorySnaps = categoryIds.length
    ? await db.getAll(...categoryIds.map((id) => db.collection("categories").doc(id)))
    : [];
  const activeCategories = new Set(
    categorySnaps.filter((s) => s.exists && asCategory(s.id, s.data()!).isActive).map((s) => s.id),
  );
  const available = new Map<string, Product>(
    products.filter((p) => p.isActive && activeCategories.has(p.categoryId)).map((p) => [p.id, p]),
  );
  const pickable = new Map<string, Product>(products.filter((p) => p.isActive).map((p) => [p.id, p]));
  const priced = priceWebOrder(input.lines, available, settings.taxPercent, pickable);
  if (!priced.ok) {
    const e = priced.error;
    // bad_choice: a picked drink was hidden / changed since the page loaded — the deal
    // itself is still on sale, so the page only asks for the pick again (`choice`).
    if (e.code === "bad_choice") return fail(409, { code: "unavailable", productId: e.productId, choice: true });
    // bad_size: only that size went (`size` + its `variationId`) — the page drops that line only.
    if (e.code === "bad_size") {
      return fail(409, { code: "unavailable", productId: e.productId, size: true, ...(e.variationId ? { variationId: e.variationId } : {}) });
    }
    return e.code === "unavailable"
      ? fail(409, { code: "unavailable", productId: e.productId })
      : fail(400, { code: "invalid", field: "lines" });
  }
  const { lines, subtotal, taxPercent, taxAmount, total } = priced.value;
  // Firestore holds at most 1 MiB in a document: an order this big could never be saved / confirmed.
  if (webOrderLinesTooBig(lines)) return fail(413, { code: "too_big" });

  // j. The customer must have seen this total.
  if (Math.abs(input.expectedTotal - total) > PRICE_TOLERANCE) return fail(409, { code: "price_changed", total });

  // No location / distance / "free delivery" from the browser: the counter sets the charge at Confirm.
  const isDelivery = c.orderType === "delivery";

  const doc: DocumentData = plain({
    v: 1,
    source: "web",
    branchId: input.branchId,
    branchName: String(branch.name ?? ""),
    status: "new",
    orderType: c.orderType,
    customerName: c.name,
    customerPhone: c.phone,
    ...(isDelivery ? { deliveryAddress: c.address } : {}),
    ...(c.note ? { note: c.note } : {}),
    ...(input.payBy === "easypaisa" ? { payBy: "easypaisa" } : {}),
    lines,
    subtotal,
    taxPercent,
    taxAmount,
    total,
    secretHash: sha256Hex(input.secret),
    // The connection, hashed (never the address): the per-connection limits count by it.
    ...(ipHash ? { ipHash } : {}),
  });
  doc.createdAtServer = FieldValue.serverTimestamp();

  // m. Write in a transaction, so two quick taps (or two instances) can't both
  // create the order: the second one gets the replay answer.
  return db.runTransaction(async (tx) => {
    const again = await tx.get(orderRef);
    if (again.exists) return replay(again.data()!, input.secret, input.requestId);
    tx.create(orderRef, doc);
    return { status: 200, body: { ok: true, id: input.requestId, total } } satisfies PlaceResult;
  });
}
