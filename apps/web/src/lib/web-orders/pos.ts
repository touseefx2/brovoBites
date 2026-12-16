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
  cleanParts,
  isValidReadyInMin,
  orderItemKey,
  webOrderBillTooBig,
  webOrderClientId,
  type AppUser,
  type CartLine,
  type DiscountType,
  type Order,
  type OrderItem,
  type WebOrder,
  type WebOrderBillLine,
  type WebOrderCancelReason,
  type WebOrderDeliveryPay,
  type WebOrderFulfilment,
  type WebOrderType,
} from "@bravobites/domain";
import { getClientDb } from "@/lib/firebase/client";
import { asOrder } from "@/lib/firestore-parse";
import { getQueuedOrder, listActiveQueuedMutations } from "@/lib/pos-queue/db";
import { applyPendingOrderOps, queuedToOrder } from "@/lib/pos-queue/types";
import { publicLinesFromItems } from "./bill-lines";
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
  /** The discount (Rs) the claim recorded; absent on a claim made before the snapshot existed. */
  confirmedDiscount?: number;
};

/** "customer_cancelled": the customer cancelled it on the website first. */
export type ClaimResult =
  | "claimed"
  | { mine: StoredClaim }
  | "cancelled"
  | "customer_cancelled"
  /** The customer changed the address after this screen last saw it: nothing was confirmed. */
  | "address_changed"
  | { taken: string };

/** The order was cancelled — by the customer on the website, or by staff. */
const cancelledResult = (d: { cancelReason?: unknown }) =>
  d.cancelReason === "customer" ? ("customer_cancelled" as const) : ("cancelled" as const);

/** The bill Confirm sells: exactly the sale's lines and totals (enqueueCheckout gets the same). */
export type WebClaimBill = {
  /** The sale lines (the "Web note" on line 1 is fine: it is taken off). */
  lines: readonly (CartLine | OrderItem)[];
  subtotal: number;
  taxAmount: number;
  /** The discount in Rs (not the percent). */
  discountAmount: number;
  orderType: WebOrderType;
};

/** A snapshot amount: a finite number >= 0 (the rules refuse anything else), or left out. */
const snapAmount = (n: number) => (Number.isFinite(n) ? Math.max(0, n) : undefined);

/**
 * The claim's snapshot of what will be sold (confirmedLines, confirmedSubtotal,
 * confirmedTaxAmount, confirmedDiscount, confirmedOrderType): the customer's
 * page shows it until the sale reaches the server, so the rows add up to
 * confirmedTotal even while the sale waits in this PC's queue. Lines too big
 * to keep next to the web order's own lines are left out (the page then falls
 * back to the sent lines). Never an undefined or null value (the rules refuse it).
 */
export function claimSnapshotFields(bill: WebClaimBill): Partial<
  Pick<WebOrder, "confirmedLines" | "confirmedSubtotal" | "confirmedTaxAmount" | "confirmedDiscount" | "confirmedOrderType">
> {
  const out: ReturnType<typeof claimSnapshotFields> = {};
  const lines = publicLinesFromItems(bill.lines);
  if (!webOrderBillTooBig(lines)) out.confirmedLines = lines;
  const sub = snapAmount(bill.subtotal);
  if (sub !== undefined) out.confirmedSubtotal = sub;
  const tax = snapAmount(bill.taxAmount);
  if (tax !== undefined) out.confirmedTaxAmount = tax;
  const disc = snapAmount(bill.discountAmount);
  if (disc !== undefined) out.confirmedDiscount = disc;
  if (bill.orderType === "pickup" || bill.orderType === "delivery") out.confirmedOrderType = bill.orderType;
  return out;
}

/**
 * The order discount a claimed web order is sold with (Finish, or a retry
 * after a lost reply): what the claim recorded (`claimedAmount`, Rs) — the
 * total the customer was told — never the dialog's current inputs. The edit's
 * own discount (% or Rs) is kept when it gives exactly that amount; another
 * amount is sold as Rs off; 0 = none (an edit's discount that was never
 * claimed is dropped). No recorded amount (a claim from before the snapshot):
 * the edit's discount as saved.
 */
export function claimedSaleDiscount(
  edit: { type: DiscountType; value: number } | null,
  editAmount: number,
  claimedAmount: number | undefined,
): { type: DiscountType; value: number } | null {
  if (claimedAmount === undefined || !Number.isFinite(claimedAmount)) return edit;
  if (claimedAmount <= 0) return null;
  if (edit && Math.abs(editAmount - claimedAmount) < 0.005) return edit;
  return { type: "fixed", value: claimedAmount };
}

/**
 * The claim's bill lines (`confirmedLines`) as receipt items, for the POS
 * dialog of a confirmed order whose sale this PC doesn't have: the preview
 * shows what was sold, not what was sent. Each part is already its printed
 * text ("1x Fries", "No Cold Drink"): kept verbatim (a `pieces` part prints
 * its label as is). Display only — never sold or stocked.
 */
export function billLinesAsItems(lines: readonly WebOrderBillLine[]): OrderItem[] {
  return lines.map((l) => ({
    productId: "",
    productName: l.name,
    ...(l.size ? { variationLabel: l.size } : {}),
    unitPrice: l.qty > 0 ? l.lineTotal / l.qty : l.lineTotal,
    qty: l.qty,
    lineTotal: l.lineTotal,
    ...(l.note ? { note: l.note } : {}),
    ...(l.parts?.length ? { parts: l.parts.map((text) => ({ label: text, qty: 1, pieces: 1 })) } : {}),
    ...(l.custom ? { changed: true } : {}),
  }));
}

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
  /** The bill the sale will get (written as the claim's confirmed* snapshot). */
  bill?: WebClaimBill;
  /** A delivery: the customer's address as the counter saw it (they can still change it on the website). */
  seenAddress?: string;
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
          ...(typeof d.confirmedDiscount === "number" && Number.isFinite(d.confirmedDiscount)
            ? { confirmedDiscount: Math.max(0, d.confirmedDiscount) }
            : {}),
        },
      };
    }
    if (p.seenAddress !== undefined && addressMoved(d, p.seenAddress)) {
      return "address_changed" as const;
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
      ...(p.bill ? claimSnapshotFields(p.bill) : {}),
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

/** Drops only the claim entry: the order's saved edits stay (see webOrdersNeedingFinish). */
function forgetClaimOnly(id: string): void {
  const c = readClaims();
  if (!(id in c)) return;
  delete c[id];
  writeClaims(c);
}

/** A claim that is settled (sale queued / on the server, cancelled, another PC's): its edits are done with too. */
export function forgetWebClaim(id: string): void {
  forgetWebEdit(id);
  forgetClaimOnly(id);
}

/**
 * What a claim this PC remembers has become, from the web order on the server:
 * - "mine": confirmed by this PC (check whether its sale still needs Finish);
 * - "never_committed": still "new" — the Confirm's claim never reached the
 *   server (a flaky connection). The claim entry goes, but the counter's saved
 *   edits stay: the order is still open and will be confirmed from them;
 * - "settled": gone, cancelled, or confirmed by another PC — claim and edits go.
 */
export function claimOutcome(
  d: { status?: unknown; handledDeviceId?: unknown } | null | undefined,
  me: string,
): "mine" | "never_committed" | "settled" {
  if (!d) return "settled";
  if (d.status === "new") return "never_committed";
  if (d.status === "confirmed" && d.handledDeviceId === me) return "mine";
  return "settled";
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
      const outcome = claimOutcome(d, me);
      if (outcome === "never_committed") {
        // Still new: keep the counter's edits (a reopened dialog / reload goes on with them).
        forgetClaimOnly(id);
        continue;
      }
      if (outcome === "settled" || !d) {
        // Cancelled, or another PC has it: its edits are done with.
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
 * customer). The edits live only on this PC — nothing new is written to
 * webOrders before the claim. They are saved here while the counter edits (so a
 * closed dialog or a reload keeps them) and with the claim: a Finish after a
 * reload makes the sale from them. Cleared once the sale is queued, on Reset,
 * and when the order is cancelled.
 */
const EDIT_KEY_PREFIX = "pos:webEdit:";

/** What the counter changed: the sale is made from this instead of the web order. */
export type WebOrderEdit = {
  orderType: WebOrderType;
  customerName: string;
  deliveryAddress: string;
  /** The customer's address this edit started from (see followSentAddress). */
  sentAddress?: string;
  note: string;
  /** Cart lines, deal contents included (`parts`, `changed`; custom deals too). */
  lines: CartLine[];
  /** Order discount (same limits as a POS checkout); absent / 0 = none. */
  discountType?: DiscountType;
  discountValue?: number;
  /** The delivery charge as typed and "rider collects it" — UI state, restored when reopened. */
  deliveryText?: string;
  riderPays?: boolean;
};

/** The web order doc's address is no longer the one the counter's screen showed. */
export function addressMoved(d: Record<string, unknown>, seenAddress: string): boolean {
  return (typeof d.deliveryAddress === "string" ? d.deliveryAddress : "") !== seenAddress;
}

/**
 * The customer changed the address on the website while the counter had edits
 * open (or saved): the edit takes the new one, unless the counter had typed its
 * own — that stays, and the dialog shows the customer's next to it.
 */
export function followSentAddress(e: WebOrderEdit, sentAddress: string): WebOrderEdit {
  if (e.sentAddress === undefined || e.sentAddress === sentAddress) return e;
  const untouched = e.deliveryAddress.trim() === e.sentAddress.trim();
  return { ...e, sentAddress, ...(untouched ? { deliveryAddress: sentAddress } : {}) };
}

function isEditLine(l: unknown): l is CartLine {
  if (!l || typeof l !== "object") return false;
  const x = l as Record<string, unknown>;
  return (
    typeof x.key === "string" &&
    typeof x.productId === "string" &&
    typeof x.productName === "string" &&
    Number.isFinite(x.unitPrice) &&
    (x.unitPrice as number) >= 0 &&
    Number.isInteger(x.qty) &&
    (x.qty as number) > 0 &&
    (x.parts === undefined || Array.isArray(x.parts)) &&
    (x.changed === undefined || typeof x.changed === "boolean") &&
    (x.note === undefined || typeof x.note === "string")
  );
}

/**
 * A saved edit read back (localStorage is this PC's, but stay strict): the
 * shape checked, deal parts cleaned like a sale's (cleanParts), the discount
 * kept only when valid (percent ≤ 100). null = not an edit.
 */
export function parseWebEdit(v: unknown): WebOrderEdit | null {
  if (!v || typeof v !== "object") return null;
  const e = v as Record<string, unknown>;
  if (
    !(e.orderType === "pickup" || e.orderType === "delivery") ||
    typeof e.customerName !== "string" ||
    typeof e.deliveryAddress !== "string" ||
    typeof e.note !== "string" ||
    !Array.isArray(e.lines) ||
    !e.lines.every(isEditLine)
  ) {
    return null;
  }
  const lines: CartLine[] = (e.lines as CartLine[]).map((l) => {
    const { parts, changed, ...rest } = l;
    const clean = Array.isArray(parts) && parts.length ? cleanParts(parts) : [];
    return { ...rest, ...(clean.length ? { parts: clean } : {}), ...(changed === true ? { changed: true } : {}) };
  });
  const dType: DiscountType | undefined =
    e.discountType === "percent" || e.discountType === "fixed" ? e.discountType : undefined;
  const dValue = Number(e.discountValue);
  const discount =
    dType && Number.isFinite(dValue) && dValue > 0
      ? { discountType: dType, discountValue: dType === "percent" ? Math.min(100, dValue) : dValue }
      : {};
  return {
    orderType: e.orderType,
    customerName: e.customerName,
    deliveryAddress: e.deliveryAddress,
    ...(typeof e.sentAddress === "string" ? { sentAddress: e.sentAddress } : {}),
    note: e.note,
    lines,
    ...discount,
    ...(typeof e.deliveryText === "string" ? { deliveryText: e.deliveryText.replace(/[^\d.]/g, "").slice(0, 12) } : {}),
    ...(e.riderPays === true ? { riderPays: true } : {}),
  };
}

/** The edits saved for this web order (null = none, or too old: same life as a claim). */
export function readWebEdit(id: string): WebOrderEdit | null {
  try {
    const raw = localStorage.getItem(EDIT_KEY_PREFIX + id);
    if (!raw) return null;
    const v = JSON.parse(raw) as { at?: unknown; edit?: unknown };
    const edit = typeof v?.at === "number" && Date.now() - v.at < CLAIM_KEEP_MS ? parseWebEdit(v.edit) : null;
    if (!edit) {
      localStorage.removeItem(EDIT_KEY_PREFIX + id);
      return null;
    }
    return edit;
  } catch {
    return null;
  }
}

let editsPruned = false;

/** Saved edits of orders never opened again (confirmed elsewhere, cancelled): dropped once they are old. */
function pruneWebEdits(): void {
  if (editsPruned) return;
  editsPruned = true;
  const now = Date.now();
  for (let i = localStorage.length - 1; i >= 0; i--) {
    const k = localStorage.key(i);
    if (!k?.startsWith(EDIT_KEY_PREFIX)) continue;
    try {
      const at = (JSON.parse(localStorage.getItem(k) ?? "null") as { at?: unknown } | null)?.at;
      if (typeof at !== "number" || now - at >= CLAIM_KEEP_MS) localStorage.removeItem(k);
    } catch {
      localStorage.removeItem(k);
    }
  }
}

/** Saved while the counter edits (debounced) and with the claim. */
export function rememberWebEdit(id: string, edit: WebOrderEdit): void {
  try {
    pruneWebEdits();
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
 * else (not confirmed, no sale known) as it is. `payBy` stays what the customer
 * chose on the website; how it was really paid is the sale's paymentMethod.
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
