/**
 * Web orders in the POS: the live lists, Confirm (claim), Cancel and
 * Ready / On the way / Picked up · Delivered. Every write matches the webOrders
 * rules exactly (only the allowed keys, handledBy / fulfilledBy = the signed-in
 * uid, times = serverTimestamp()). Cancel and fulfil tell the customer (push)
 * once the server has them. No activity logs: the owner report would count
 * them as order edits/cancels.
 */
import {
  collection,
  doc,
  getDoc,
  getDocFromCache,
  getDocFromServer,
  limit,
  onSnapshot,
  orderBy,
  query,
  runTransaction,
  serverTimestamp,
  Timestamp,
  updateDoc,
  where,
  type QueryDocumentSnapshot,
  type Unsubscribe,
} from "firebase/firestore";
import {
  cartLineKey,
  isValidReadyInMin,
  orderItemKey,
  webOrderClientId,
  type AppUser,
  type CartLine,
  type Order,
  type WebOrder,
  type WebOrderCancelReason,
  type WebOrderDeliveryPay,
  type WebOrderFulfilment,
  type WebOrderType,
} from "@bravobites/domain";
import { getClientDb } from "@/lib/firebase/client";
import { asOrder } from "@/lib/firestore-parse";
import { getQueuedOrder, listActiveQueuedMutations } from "@/lib/pos-queue/db";
import { applyPendingOrderOps, queuedToOrder } from "@/lib/pos-queue/types";
import { notifyWebOrderCustomer } from "./notify-client";
import { parseWebOrder } from "./parse";

const COL = "webOrders";

/** Firestore says the query needs a composite index that isn't deployed yet. */
function isMissingIndex(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    String((err as { code: unknown }).code).includes("failed-precondition")
  );
}

// "estimate": a just-claimed order (pending write) still has a handledAt to sort by.
const asWebOrder = (d: QueryDocumentSnapshot) =>
  parseWebOrder(d.id, d.data({ serverTimestamps: "estimate" }));

const byCreatedDesc = (a: WebOrder, b: WebOrder) => b.createdAt.localeCompare(a.createdAt);
const byHandledDesc = (a: WebOrder, b: WebOrder) =>
  (b.handledAt ?? "").localeCompare(a.handledAt ?? "");

/**
 * Unhandled ("new") web orders of a branch, newest first. Uses the
 * (branchId, status, createdAtServer DESC) index; until it is deployed, the
 * same two equality filters without the sort.
 */
export function onNewWebOrders(
  branchId: string,
  callback: (orders: WebOrder[], meta: { fromCache: boolean }) => void,
  onError?: (err: Error) => void,
): Unsubscribe {
  const db = getClientDb();
  let unsub: Unsubscribe = () => {};
  const listen = (sorted: boolean) =>
    onSnapshot(
      query(
        collection(db, COL),
        where("branchId", "==", branchId),
        where("status", "==", "new"),
        ...(sorted ? [orderBy("createdAtServer", "desc")] : []),
        limit(100),
      ),
      // Metadata changes too: a reload whose cached list already matches the server
      // gets no second event otherwise, so the feed would never learn it is live.
      { includeMetadataChanges: true },
      (snap) =>
        callback(snap.docs.map(asWebOrder).sort(byCreatedDesc), {
          fromCache: snap.metadata.fromCache,
        }),
      (err) => {
        if (sorted && isMissingIndex(err)) {
          unsub = listen(false);
          return;
        }
        onError?.(err);
      },
    );
  unsub = listen(true);
  return () => unsub();
}

/** One web order from the server (null: gone / not readable). */
export async function fetchWebOrderNow(id: string): Promise<WebOrder | null> {
  try {
    const snap = await getDocFromServer(doc(getClientDb(), COL, id));
    return snap.exists() ? parseWebOrder(snap.id, snap.data()) : null;
  } catch {
    return null;
  }
}

/**
 * Web orders of a branch confirmed / cancelled from `sinceIso` (and before
 * `untilIso` when given: Yesterday), newest first. Uses (branchId, handledAt
 * DESC); until that index exists, the first index (branchId, status,
 * createdAtServer) over orders placed from a day before — never the branch's
 * whole history.
 */
export function onHandledWebOrders(
  branchId: string,
  sinceIso: string,
  callback: (orders: WebOrder[]) => void,
  onError?: (err: Error) => void,
  untilIso?: string,
): Unsubscribe {
  const db = getClientDb();
  const since = new Date(sinceIso);
  const until = untilIso ? new Date(untilIso) : null;
  let unsub: Unsubscribe = () => {};
  const listen = (primary: boolean) =>
    onSnapshot(
      primary
        ? query(
            collection(db, COL),
            where("branchId", "==", branchId),
            where("handledAt", ">=", Timestamp.fromDate(since)),
            ...(until ? [where("handledAt", "<", Timestamp.fromDate(until))] : []),
            orderBy("handledAt", "desc"),
            limit(200),
          )
        : query(
            collection(db, COL),
            where("branchId", "==", branchId),
            where("status", "in", ["confirmed", "cancelled"]),
            where("createdAtServer", ">=", Timestamp.fromMillis(since.getTime() - 86_400_000)),
            ...(until ? [where("createdAtServer", "<", Timestamp.fromDate(until))] : []),
            orderBy("createdAtServer", "desc"),
            limit(200),
          ),
      (snap) =>
        callback(
          snap.docs
            .map(asWebOrder)
            .filter(
              (o) =>
                o.status !== "new" &&
                (o.handledAt ?? "") >= sinceIso &&
                (!untilIso || (o.handledAt ?? "") < untilIso),
            )
            .sort(byHandledDesc),
        ),
      (err) => {
        if (primary && isMissingIndex(err)) {
          unsub = listen(false);
          return;
        }
        onError?.(err);
      },
    );
  unsub = listen(true);
  return () => unsub();
}

const DEVICE_KEY = "pos:deviceId";
let sessionDeviceId = "";

function randomId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `pc_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * This browser's id, saved on the web order at Confirm: only the PC that
 * claimed an order may "Finish" it (another PC would print a second kitchen slip).
 */
export function getPosDeviceId(): string {
  try {
    const saved = localStorage.getItem(DEVICE_KEY);
    if (saved) return saved;
    const id = randomId();
    localStorage.setItem(DEVICE_KEY, id);
    return id;
  } catch {
    // No storage (private window): stable for this tab only.
    if (!sessionDeviceId) sessionDeviceId = randomId();
    return sessionDeviceId;
  }
}

const userName = (user: AppUser) => (user.displayName || user.email || "").trim() || "Staff";

/** What the server holds for a claim — the sale must match it, never the dialog's inputs. */
export type StoredClaim = {
  readyInMin: number;
  confirmedDeliveryCharges: number;
  deliveryPay?: WebOrderDeliveryPay;
};

/** "customer_cancelled": the customer cancelled it on the website first. */
export type ClaimResult =
  | "claimed"
  | { mine: StoredClaim }
  | "cancelled"
  | "customer_cancelled"
  | { taken: string };

/** The order was cancelled — by the customer on the website, or by staff. */
const cancelledResult = (d: { cancelReason?: unknown }) =>
  d.cancelReason === "customer" ? ("customer_cancelled" as const) : ("cancelled" as const);

/**
 * Confirm = claim the order in one transaction (new → confirmed), so two
 * counters can never both make the sale. Already confirmed by this PC = "mine",
 * with what was stored then (a retry after a lost reply, or Finish). Needs the network.
 */
export async function claimWebOrder(p: {
  id: string;
  user: AppUser;
  deviceId: string;
  readyInMin: number;
  confirmedDeliveryCharges: number;
  deliveryPay?: WebOrderDeliveryPay;
  confirmedTotal: number;
}): Promise<ClaimResult> {
  // 5 min – 12 h, whole minutes (the rules refuse anything else).
  if (!isValidReadyInMin(Math.round(p.readyInMin))) throw new Error("Ready time must be 5 min – 12 hours");
  const db = getClientDb();
  const ref = doc(db, COL, p.id);
  return runTransaction(db, async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists()) throw new Error("Web order not found");
    const d = snap.data();
    if (d.status === "cancelled") return cancelledResult(d);
    if (d.status === "confirmed") {
      if (d.handledDeviceId !== p.deviceId) return { taken: String(d.handledByName || "") };
      const pay = d.deliveryPay === "rider" || d.deliveryPay === "bill" ? (d.deliveryPay as WebOrderDeliveryPay) : undefined;
      return {
        mine: {
          readyInMin: Number(d.readyInMin) || p.readyInMin,
          confirmedDeliveryCharges: Math.max(0, Number(d.confirmedDeliveryCharges) || 0),
          ...(pay ? { deliveryPay: pay } : {}),
        },
      };
    }
    tx.update(ref, {
      status: "confirmed",
      orderId: webOrderClientId(p.id),
      handledBy: p.user.uid,
      handledByName: userName(p.user),
      handledDeviceId: p.deviceId,
      handledAt: serverTimestamp(),
      readyInMin: Math.round(p.readyInMin),
      confirmedDeliveryCharges: Math.max(0, p.confirmedDeliveryCharges),
      ...(p.deliveryPay ? { deliveryPay: p.deliveryPay } : {}),
      confirmedTotal: Math.max(0, p.confirmedTotal),
    });
    return "claimed" as const;
  });
}

/** The reasons a counter can pick ("customer" is set only by the server). */
export type StaffCancelReason = Exclude<WebOrderCancelReason, "customer">;

export type CancelResult = "ok" | "cancelled" | "customer_cancelled" | { taken: string };

/**
 * Cancel (new → cancelled) with a staff reason. Only from "new" — a confirmed
 * order is a real sale (cancel that sale instead). Allowed at any hour.
 * Tells the customer (push) once it is on the server.
 */
export async function cancelWebOrder(
  id: string,
  reason: StaffCancelReason,
  user: AppUser,
  deviceId: string,
): Promise<CancelResult> {
  const db = getClientDb();
  const ref = doc(db, COL, id);
  const res = await runTransaction(db, async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists()) throw new Error("Web order not found");
    const d = snap.data();
    if (d.status === "cancelled") return cancelledResult(d);
    if (d.status !== "new") return { taken: String(d.handledByName || "") };
    tx.update(ref, {
      status: "cancelled",
      handledBy: user.uid,
      handledByName: userName(user),
      handledDeviceId: deviceId,
      handledAt: serverTimestamp(),
      cancelReason: reason,
    });
    return "ok" as const;
  });
  if (res === "ok") notifyWebOrderCustomer(id);
  return res;
}

/**
 * Ready (pickup) / On the way (delivery) / Done (picked up · delivered) — the
 * customer's page shows it ("done" = Completed at once). Offline, Firestore's
 * own queue sends it later; the customer is told once the server has it.
 */
export async function markWebOrderFulfilled(
  id: string,
  fulfilment: WebOrderFulfilment,
  user: AppUser,
): Promise<void> {
  await updateDoc(doc(getClientDb(), COL, id), {
    fulfilment,
    fulfilledAt: serverTimestamp(),
    fulfilledBy: user.uid,
    fulfilledByName: userName(user),
  });
  notifyWebOrderCustomer(id);
}

/** The sale orders/web_<id> is on the server. null = can't tell (offline / error). */
export async function webSaleOnServer(webOrderId: string): Promise<boolean | null> {
  try {
    const snap = await getDocFromServer(doc(getClientDb(), "orders", webOrderClientId(webOrderId)));
    return snap.exists();
  } catch {
    return null;
  }
}

/**
 * The sale of a confirmed web order (orders/web_<id>) as this PC sees it: the
 * cloud copy (server, else the local cache offline) or this PC's queued sale,
 * with this PC's queued edits / cancels on top. null = not on this PC nor the
 * cloud (yet), or deleted.
 */
export async function loadWebSale(webOrderId: string): Promise<Order | null> {
  const clientId = webOrderClientId(webOrderId);
  const [queued, muts] = await Promise.all([
    getQueuedOrder(clientId).catch(() => undefined),
    listActiveQueuedMutations().catch(() => []),
  ]);
  let cloud: Order | null = null;
  try {
    const snap = await getDoc(doc(getClientDb(), "orders", clientId));
    if (snap.exists()) cloud = asOrder(snap.id, snap.data());
  } catch {
    /* offline and not cached: the queue may still have it */
  }
  const { list } = applyPendingOrderOps(
    cloud ? [cloud] : [],
    queued ? [queued] : [],
    muts.filter((m) => m.orderId === clientId),
  );
  return list.find((o) => o.id === clientId) ?? null;
}

/**
 * Web orders (ids) whose sale is cancelled, as far as this PC knows without a
 * server read: this PC's queue (a cancel waiting to upload) and the local
 * Firestore cache. Best effort — the customer's page reads the server.
 */
export async function webSalesCancelledLocally(webOrderIds: string[]): Promise<Set<string>> {
  const out = new Set<string>();
  if (webOrderIds.length === 0) return out;
  const muts = await listActiveQueuedMutations().catch(() => []);
  const db = getClientDb();
  await Promise.all(
    webOrderIds.map(async (id) => {
      const clientId = webOrderClientId(id);
      const mine = muts.filter((m) => m.orderId === clientId).sort((a, b) => a.enqueuedAt - b.enqueuedAt);
      if (mine.length > 0) {
        const after = applyPendingOrderOps([mine[0]!.orderBefore], [], mine).list.find((o) => o.id === clientId);
        if (!after || after.status === "cancelled") out.add(id);
        return;
      }
      try {
        const snap = await getDocFromCache(doc(db, "orders", clientId));
        if (snap.exists() && snap.data().status === "cancelled") out.add(id);
      } catch {
        /* not cached */
      }
    }),
  );
  return out;
}

/*
 * Claims this PC started and whose sale isn't queued yet. Saved BEFORE the claim
 * is sent, so a reload, crash or lost reply between "claimed" and "sale queued"
 * can still be found and finished — from any day, not only the Today list.
 */
const CLAIMS_KEY = "pos:webClaims";
/** Older than this, a claim nobody finished is dropped (the counter will have called). */
const CLAIM_KEEP_MS = 48 * 3_600_000;

function readClaims(): Record<string, number> {
  try {
    const raw = JSON.parse(localStorage.getItem(CLAIMS_KEY) || "{}") as unknown;
    if (!raw || typeof raw !== "object") return {};
    const out: Record<string, number> = {};
    for (const [id, at] of Object.entries(raw as Record<string, unknown>)) {
      if (typeof at === "number" && Date.now() - at < CLAIM_KEEP_MS) out[id] = at;
    }
    return out;
  } catch {
    return {};
  }
}

function writeClaims(c: Record<string, number>): void {
  try {
    localStorage.setItem(CLAIMS_KEY, JSON.stringify(c));
  } catch {
    /* no storage: the Today list's Finish still works */
  }
}

export function rememberWebClaim(id: string): void {
  const c = readClaims();
  c[id] = Date.now();
  writeClaims(c);
}

export function forgetWebClaim(id: string): void {
  forgetWebEdit(id); // settled (queued / never committed / another PC's): its edits are done with
  const c = readClaims();
  if (!(id in c)) return;
  delete c[id];
  writeClaims(c);
}

/**
 * Web orders this PC claimed whose sale is neither in this PC's queue nor on
 * the server: they need Finish (`orders`). Settled claims are forgotten.
 * `unknown` = claims that couldn't be checked this time (offline / error): the
 * caller keeps what it knew about them instead of dropping them.
 * `skipYoungerMs` leaves a claim alone while its Confirm may still be running.
 */
export async function webOrdersNeedingFinish(
  branchId: string,
  isQueued: (clientId: string) => Promise<boolean>,
  skipYoungerMs = 30_000,
): Promise<{ orders: WebOrder[]; unknown: string[] }> {
  const claims = readClaims();
  writeClaims(claims); // drops expired entries
  const me = getPosDeviceId();
  const out: WebOrder[] = [];
  const unknown: string[] = [];
  for (const [id, at] of Object.entries(claims)) {
    if (Date.now() - at < skipYoungerMs) continue;
    try {
      const snap = await getDocFromServer(doc(getClientDb(), COL, id));
      const d = snap.exists() ? snap.data() : null;
      if (!d || d.status !== "confirmed" || d.handledDeviceId !== me) {
        // The claim never committed (still new / cancelled), or another PC has it.
        forgetWebClaim(id);
        continue;
      }
      if (d.branchId !== branchId) continue;
      if (await isQueued(webOrderClientId(id))) {
        forgetWebClaim(id); // the queue uploads it
        continue;
      }
      const onServer = await webSaleOnServer(id);
      if (onServer === true) {
        forgetWebClaim(id);
        continue;
      }
      if (onServer === null) {
        unknown.push(id); // can't tell (offline)
        continue;
      }
      out.push(parseWebOrder(snap.id, snap.data({ serverTimestamps: "estimate" })!));
    } catch {
      unknown.push(id); // offline / no access: try again next time
    }
  }
  return { orders: out, unknown };
}

/*
 * Round 4: the counter may edit a web order before Confirm (after calling the
 * customer). The edits live only in the dialog — nothing new is written to
 * webOrders — so they are saved here when the claim is sent: a Finish after a
 * reload makes the sale from them. Cleared once the sale is queued.
 */
const EDIT_KEY_PREFIX = "pos:webEdit:";

/** What the counter changed: the sale is made from this instead of the web order. */
export type WebOrderEdit = {
  orderType: WebOrderType;
  customerName: string;
  deliveryAddress: string;
  note: string;
  lines: CartLine[];
};

function isEdit(v: unknown): v is WebOrderEdit {
  if (!v || typeof v !== "object") return false;
  const e = v as Record<string, unknown>;
  return (
    (e.orderType === "pickup" || e.orderType === "delivery") &&
    typeof e.customerName === "string" &&
    typeof e.deliveryAddress === "string" &&
    typeof e.note === "string" &&
    Array.isArray(e.lines) &&
    e.lines.every(
      (l) =>
        l &&
        typeof l === "object" &&
        typeof (l as CartLine).key === "string" &&
        typeof (l as CartLine).productId === "string" &&
        typeof (l as CartLine).productName === "string" &&
        Number.isFinite((l as CartLine).unitPrice) &&
        Number.isInteger((l as CartLine).qty) &&
        (l as CartLine).qty > 0,
    )
  );
}

/** The edits saved for this web order (null = none, or too old: same life as a claim). */
export function readWebEdit(id: string): WebOrderEdit | null {
  try {
    const raw = localStorage.getItem(EDIT_KEY_PREFIX + id);
    if (!raw) return null;
    const v = JSON.parse(raw) as { at?: unknown; edit?: unknown };
    if (typeof v?.at !== "number" || Date.now() - v.at >= CLAIM_KEEP_MS || !isEdit(v.edit)) {
      localStorage.removeItem(EDIT_KEY_PREFIX + id);
      return null;
    }
    return v.edit;
  } catch {
    return null;
  }
}

export function rememberWebEdit(id: string, edit: WebOrderEdit): void {
  try {
    localStorage.setItem(EDIT_KEY_PREFIX + id, JSON.stringify({ at: Date.now(), edit }));
  } catch {
    /* no storage: a Finish after a reload would use the web order as sent */
  }
}

export function forgetWebEdit(id: string): void {
  try {
    localStorage.removeItem(EDIT_KEY_PREFIX + id);
  } catch {
    /* no storage */
  }
}

/**
 * Sales of confirmed web orders as this PC knows them without a server read:
 * this PC's queue, else the local Firestore cache. Best effort (the Today
 * list shows the sale's type / items when the counter changed them).
 */
export async function webSalesLocally(webOrderIds: string[]): Promise<Map<string, Order>> {
  const out = new Map<string, Order>();
  if (webOrderIds.length === 0) return out;
  const db = getClientDb();
  await Promise.all(
    webOrderIds.map(async (id) => {
      const clientId = webOrderClientId(id);
      const queued = await getQueuedOrder(clientId).catch(() => undefined);
      if (queued) {
        out.set(id, queuedToOrder(queued));
        return;
      }
      try {
        const snap = await getDocFromCache(doc(db, "orders", clientId));
        if (snap.exists()) out.set(id, asOrder(snap.id, snap.data()));
      } catch {
        /* not cached */
      }
    }),
  );
  return out;
}

/**
 * A confirmed web order shown as it was sold: the sale's type, name, address
 * and items (the order note is already on the sale's first line). Anything
 * else (not confirmed, no sale known) as it is.
 */
export function webOrderAsSold(o: WebOrder, sale: Order | undefined): WebOrder {
  if (!sale || o.status !== "confirmed" || !Array.isArray(sale.items) || sale.items.length === 0) return o;
  const orderType: WebOrderType = sale.orderType === "delivery" ? "delivery" : "pickup";
  // Display keys, one per line: the same deal with another drink (or a changed one) is its own line.
  const seen = new Set<string>();
  const lines: CartLine[] = sale.items.map((it, i) => {
    let key = it.parts?.length ? orderItemKey(it) : cartLineKey(it.productId, it.variationId);
    if (seen.has(key)) key = `${key}#${i}`;
    seen.add(key);
    return {
      key,
      productId: it.productId,
      productName: it.productName,
      ...(it.variationId ? { variationId: it.variationId } : {}),
      ...(it.variationLabel ? { variationLabel: it.variationLabel } : {}),
      unitPrice: it.unitPrice,
      qty: it.qty,
      ...(it.note ? { note: it.note } : {}),
      ...(it.parts?.length ? { parts: it.parts } : {}),
      ...(it.changed ? { changed: true } : {}),
    };
  });
  return {
    ...o,
    orderType,
    customerName: sale.customerName?.trim() || o.customerName,
    deliveryAddress: orderType === "delivery" ? sale.deliveryAddress?.trim() || o.deliveryAddress : undefined,
    lines,
    note: undefined,
  };
}
