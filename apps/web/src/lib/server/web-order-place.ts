import "server-only";

import { FieldValue, Timestamp, type DocumentData, type Firestore } from "firebase-admin/firestore";
import {
  DEFAULT_SETTINGS,
  WEB_ORDER_LIMITS,
  deliveryDistance,
  hasArabicScript,
  priceWebOrder,
  webOrderLinesTooBig,
  validateWebOrderCustomer,
  type Product,
} from "@bravobites/domain";
import { asCategory, asProduct, parseShopSettings } from "@/lib/firestore-parse";
import type { PlaceWebOrderResponse } from "@/lib/web-orders/api-types";
import type { PlaceWebOrderInput } from "./web-order-body";
import { webOrderHoursRefusal } from "./web-order-hours";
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
// No per-connection / per-phone order limits (owner's choice, 30 Nov 2026):
// mobile data in Pakistan puts many phones behind one public IP. The branch
// cap above and the counter's "NEW customer — call to confirm" are the guard.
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

const round4 = (x: number) => Math.round(x * 1e4) / 1e4;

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

export async function placeWebOrder(
  db: Firestore,
  input: PlaceWebOrderInput,
  _ip: string,
  now: Date = new Date(),
): Promise<PlaceResult> {
  const orderRef = db.collection("webOrders").doc(input.requestId);
  const nowMs = now.getTime();
  const early = validateWebOrderCustomer({
    name: input.name,
    phone: input.phone,
    orderType: input.orderType,
    address: input.address,
    note: input.note,
  });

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

  // i. Menu: a product is on sale only when it and its category are both active.
  // The picked items of deals too (a drink picked for a deal is checked like a line).
  const productIds = [
    ...new Set(input.lines.flatMap((l) => [l.productId, ...(l.picks ?? []).map((p) => p.productId)])),
  ];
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
    return e.code === "unavailable" || e.code === "bad_size"
      ? fail(409, { code: "unavailable", productId: e.productId })
      : fail(400, { code: "invalid", field: "lines" });
  }
  const { lines, subtotal, taxPercent, taxAmount, total } = priced.value;
  // Firestore holds at most 1 MiB in a document: an order this big could never be saved / confirmed.
  if (webOrderLinesTooBig(lines)) return fail(413, { code: "too_big" });

  // j. The customer must have seen this total.
  if (Math.abs(input.expectedTotal - total) > PRICE_TOLERANCE) return fail(409, { code: "price_changed", total });

  // k. Name / phone / address / note.
  const customer = early;
  if (!customer.ok) {
    return customer.field === "urdu"
      ? fail(400, { code: "urdu" })
      : fail(400, { code: "invalid", field: customer.field });
  }
  // Line notes (deal choices) print on the kitchen slip too; the POS80 has no Urdu.
  if (input.lines.some((l) => l.note && hasArabicScript(l.note))) return fail(400, { code: "urdu" });
  const c = customer.value;

  // l. Distance from the branch pin (a hint for the counter; it sets the charge at Confirm).
  const isDelivery = c.orderType === "delivery";
  const dist = isDelivery
    ? deliveryDistance(
        { latitude: Number(branch.latitude ?? NaN), longitude: Number(branch.longitude ?? NaN) },
        input.location,
        settings.freeDeliveryKm,
      )
    : null;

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
    ...(isDelivery && input.location
      ? {
          deliveryLocation: {
            lat: round4(input.location.lat),
            lng: round4(input.location.lng),
            accuracyM: Math.round(input.location.accuracyM),
          },
        }
      : {}),
    ...(dist && dist.distanceKm != null ? { distanceKm: dist.distanceKm } : {}),
    ...(dist ? { freeDelivery: dist.free } : {}),
    ...(c.note ? { note: c.note } : {}),
    lines,
    subtotal,
    taxPercent,
    taxAmount,
    total,
    secretHash: sha256Hex(input.secret),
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
