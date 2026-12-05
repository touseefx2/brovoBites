import "server-only";

import { FieldValue, type DocumentData, type Firestore } from "firebase-admin/firestore";
import { generateVAPIDKeys, sendNotification, type PushSubscription } from "web-push";
import { webOrderClientId, webOrderReadyAt, type WebOrderPublicStatus } from "@bravobites/domain";
import { parseWebOrder } from "@/lib/web-orders/parse";
import {
  isGonePushStatus,
  mergePushSubscription,
  readSavedSubscriptions,
  type SavedPushSubscription,
  type StoredPushSubscription,
} from "./web-push-body";
import { webOrderPushPayload, webPushNews } from "./web-push-payload";
import { billSignature } from "@/lib/web-orders/bill-lines";
import { saleNumber, saleWebOrderType, secretMatches, toPublicView, webOrderStatusWithSale } from "./web-order-view";

/**
 * Web Push for web orders: the customer's browser is told when the counter
 * confirms / cancels / marks ready, out or done — even with the site closed
 * (Android; on iPhone only once the site is on the Home Screen).
 *
 * - VAPID keys: made on first use and kept in serverState/webPushVapid (Admin
 *   SDK only — clients can't read it). DEV and LIVE are separate Firebase
 *   projects, so each world has its own keys. No env vars.
 * - Subscriptions: webOrderPush/{orderId} = { subs: [...], lastStatus,
 *   lastSaleSig } (Admin only). lastSaleSig = the bill's fingerprint at the
 *   last push (billSignature), so an edit after Confirm (same status, other
 *   items / total) is pushed once as "Your order was updated".
 */

const VAPID_REF = { collection: "serverState", doc: "webPushVapid" } as const;
const PUSH_COL = "webOrderPush";
/** VAPID "subject": who sends (the push services may contact it). */
const VAPID_SUBJECT = "https://brovobites.com";
/** A status nobody saw within this long is stale news: the push service drops it. */
const PUSH_TTL_SECONDS = 3 * 60 * 60;
const SEND_TIMEOUT_MS = 10_000;

interface VapidKeys {
  publicKey: string;
  privateKey: string;
}

let vapidCache: Promise<VapidKeys> | null = null;

const validKeys = (d: DocumentData | undefined): d is VapidKeys =>
  typeof d?.publicKey === "string" && d.publicKey.length > 40 && typeof d?.privateKey === "string" && d.privateKey.length > 20;

/** Create-if-absent in a transaction: two cold servers at once still end up with one key pair. */
async function loadOrCreateVapid(db: Firestore): Promise<VapidKeys> {
  const ref = db.collection(VAPID_REF.collection).doc(VAPID_REF.doc);
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const d = snap.exists ? snap.data() : undefined;
    if (validKeys(d)) return { publicKey: d.publicKey, privateKey: d.privateKey };
    const keys = generateVAPIDKeys();
    tx.set(ref, { v: 1, publicKey: keys.publicKey, privateKey: keys.privateKey, createdAt: FieldValue.serverTimestamp() });
    return keys;
  });
}

/** The key pair, read once per server instance. */
export function getVapidKeys(db: Firestore): Promise<VapidKeys> {
  if (!vapidCache) {
    vapidCache = loadOrCreateVapid(db).catch((err) => {
      vapidCache = null;
      throw err;
    });
  }
  return vapidCache;
}

/**
 * Save this browser for this order (the customer proves the order with its
 * secret). "not_found" for a wrong id or secret, like the other public routes.
 */
export async function saveWebPushSubscription(
  db: Firestore,
  id: string,
  secret: string,
  sub: StoredPushSubscription,
  now: number = Date.now(),
): Promise<"ok" | "not_found"> {
  const order = await db.collection("webOrders").doc(id).get();
  if (!order.exists || !secretMatches(secret, order.get("secretHash"))) return "not_found";
  const ref = db.collection(PUSH_COL).doc(id);
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const subs = mergePushSubscription(readSavedSubscriptions(snap.exists ? snap.get("subs") : []), sub, now);
    tx.set(
      ref,
      { branchId: String(order.get("branchId") ?? ""), subs, updatedAt: FieldValue.serverTimestamp() },
      { merge: true },
    );
  });
  return "ok";
}

interface OrderNow {
  branchId: string;
  status: WebOrderPublicStatus;
  /** The status push (null = nothing to tell for this status). */
  payload: ReturnType<typeof webOrderPushPayload>;
  /** "Your order was updated" (null when the status has no bill to change). */
  updatedPayload: ReturnType<typeof webOrderPushPayload>;
  /** The bill's fingerprint as the customer's page shows it (null before Confirm / once cancelled). */
  billSig: string | null;
}

/** Statuses with a confirmed bill the counter can still change (the sale's edits). */
const BILL_STATUSES: ReadonlySet<WebOrderPublicStatus> = new Set(["confirmed", "ready", "out", "completed"]);

/** The order as the customer would see it now (null = no such order). */
async function readOrderNow(db: Firestore, id: string, now: Date): Promise<OrderNow | null> {
  const snap = await db.collection("webOrders").doc(id).get();
  if (!snap.exists) return null;
  const o = parseWebOrder(snap.id, snap.data()!);
  const sale =
    o.status === "confirmed" ? (await db.collection("orders").doc(webOrderClientId(o.id)).get()).data() : undefined;
  const status = webOrderStatusWithSale(o, sale, now);
  const info = {
    id: o.id,
    status,
    orderType: saleWebOrderType(o, sale),
    readyAt: status === "confirmed" ? webOrderReadyAt(o) : null,
    branchName: o.branchName,
    orderNumber: o.status === "confirmed" ? saleNumber(sale) : undefined,
  };
  // The same bill the customer's page shows (the sale, else the Confirm snapshot).
  const view = BILL_STATUSES.has(status) ? toPublicView(o, { now, branchPhone: "", sale }) : null;
  return {
    branchId: o.branchId,
    status,
    payload: webOrderPushPayload(info),
    updatedPayload: view ? webOrderPushPayload({ ...info, updated: true }) : null,
    billSig: view ? billSignature(view.lines, view.confirmedTotal ?? view.total, view.orderType) : null,
  };
}

const storedSig = (v: unknown): string | null => (typeof v === "string" && v ? v : null);

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Push the order's current status to every saved browser (POST
 * /api/web-order/notify, called by the POS after it changed the order).
 * Each status is pushed once: a repeat call with nothing new sends nothing.
 * Same status but another bill (the sale was edited after Confirm): one
 * "Your order was updated" push per change of the bill.
 * When the status still looks unchanged, it is read again a couple of times —
 * a change the POS just made (a sale cancel going through its queue) may land a
 * moment after the call. Dead subscriptions (404 / 410) are removed.
 * Returns null when there is no such order (or `allowBranch` refuses its branch).
 */
export async function sendWebOrderPush(
  db: Firestore,
  id: string,
  opts: {
    recheckDelaysMs?: readonly number[];
    /** The caller may act on this branch (a counter user: its own branches only). */
    allowBranch?: (branchId: string) => boolean;
  } = {},
): Promise<{ sent: number } | null> {
  const pushRef = db.collection(PUSH_COL).doc(id);
  const [pushSnap, first] = await Promise.all([pushRef.get(), readOrderNow(db, id, new Date())]);
  // Another branch's order looks like no order at all.
  if (!first || (opts.allowBranch && !opts.allowBranch(first.branchId))) return null;
  if (!pushSnap.exists || readSavedSubscriptions(pushSnap.get("subs")).length === 0) return { sent: 0 };

  let current = first;
  const lastStatus = pushSnap.get("lastStatus");
  const lastSig = storedSig(pushSnap.get("lastSaleSig"));
  for (const delay of opts.recheckDelaysMs ?? [3000, 4000]) {
    if (webPushNews(current, lastStatus, lastSig)) break;
    await wait(delay);
    current = (await readOrderNow(db, id, new Date())) ?? current;
  }
  const { status, billSig } = current;
  if (!current.payload && !current.updatedPayload) return { sent: 0 };

  // Claim this news (two notify calls at once push it only once).
  const claim = await db.runTransaction(async (tx) => {
    const snap = await tx.get(pushRef);
    if (!snap.exists) return null;
    const prev = (snap.get("lastStatus") as unknown) ?? null;
    const prevSig = storedSig(snap.get("lastSaleSig"));
    const news = webPushNews(current, prev, prevSig);
    const payload = news === "status" ? current.payload : news === "updated" ? current.updatedPayload : null;
    if (!payload) {
      // No fingerprint kept yet for this status: start now (nothing to tell).
      if (!news && billSig && !prevSig) tx.update(pushRef, { lastSaleSig: billSig });
      return null;
    }
    tx.update(pushRef, {
      lastStatus: status,
      ...(billSig ? { lastSaleSig: billSig } : {}),
      lastSentAt: FieldValue.serverTimestamp(),
    });
    return { subs: readSavedSubscriptions(snap.get("subs")), prev, prevSig, payload };
  });
  const subs: SavedPushSubscription[] = claim?.subs ?? [];
  if (!claim || subs.length === 0) return { sent: 0 };

  const vapid = await getVapidKeys(db);
  const body = JSON.stringify(claim.payload);
  const results = await Promise.allSettled(
    subs.map((s) =>
      sendNotification({ endpoint: s.endpoint, keys: s.keys } satisfies PushSubscription, body, {
        vapidDetails: { subject: VAPID_SUBJECT, ...vapid },
        TTL: PUSH_TTL_SECONDS,
        urgency: "high",
        timeout: SEND_TIMEOUT_MS,
      }),
    ),
  );

  const gone = new Set<string>();
  let sent = 0;
  results.forEach((r, i) => {
    if (r.status === "fulfilled") sent++;
    else if (isGonePushStatus((r.reason as { statusCode?: unknown })?.statusCode)) gone.add(subs[i]!.endpoint);
    else console.warn("[web-push] send failed:", (r.reason as { statusCode?: unknown })?.statusCode ?? "network");
  });

  // Nothing got through and not because the browsers are gone (push service
  // down / timeout): un-claim, so the POS's retry can push this news again.
  if (sent === 0 && gone.size < subs.length) {
    await pushRef
      .update({ lastStatus: claim.prev ?? FieldValue.delete(), lastSaleSig: claim.prevSig ?? FieldValue.delete() })
      .catch((err) => console.warn("[web-push] un-claim failed:", err instanceof Error ? err.message : err));
  }

  if (gone.size) {
    await db
      .runTransaction(async (tx) => {
        const snap = await tx.get(pushRef);
        if (!snap.exists) return;
        const left = readSavedSubscriptions(snap.get("subs")).filter((s) => !gone.has(s.endpoint));
        tx.update(pushRef, { subs: left });
      })
      .catch((err) => console.warn("[web-push] prune failed:", err instanceof Error ? err.message : err));
  }
  return { sent };
}
