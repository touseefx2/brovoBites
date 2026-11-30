/**
 * The customer cancels their own web order (POST /api/public/web-order/cancel):
 * only while it is still "new" (the counter hasn't confirmed it). After that it
 * is a real sale and only the counter can cancel it; the page says "please call".
 * Unit-tested in web-order-cancel.test.ts (with a fake Firestore).
 */
import { FieldValue, type DocumentData, type Firestore } from "firebase-admin/firestore";
import { secretMatches } from "./web-order-view";

export type CustomerCancelOutcome = "ok" | "not_found" | "too_late";

/** What a customer cancel does to this doc (undefined = no such order). */
export function customerCancelOutcome(data: DocumentData | undefined, secret: string): CustomerCancelOutcome {
  // A wrong secret looks exactly like a wrong id: nobody learns which ids exist.
  if (!data || !secretMatches(secret, data.secretHash)) return "not_found";
  return data.status === "new" ? "ok" : "too_late";
}

/** The fields the server writes (the counter's own cancel can never use "customer" — rules). */
export function customerCancelUpdate(stamp: unknown): Record<string, unknown> {
  return {
    status: "cancelled",
    cancelReason: "customer",
    handledBy: "customer",
    handledByName: "Customer",
    handledAt: stamp,
  };
}

export const CUSTOMER_CANCEL_HTTP: Record<CustomerCancelOutcome, 200 | 404 | 409> = {
  ok: 200,
  not_found: 404,
  too_late: 409,
};

/**
 * One transaction: read, check, cancel. A counter confirming at the same moment
 * runs its own transaction on the same doc, so exactly one of the two wins.
 */
export async function cancelWebOrderByCustomer(
  db: Firestore,
  id: string,
  secret: string,
  stamp: unknown = FieldValue.serverTimestamp(),
): Promise<CustomerCancelOutcome> {
  const ref = db.collection("webOrders").doc(id);
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const outcome = customerCancelOutcome(snap.exists ? snap.data() : undefined, secret);
    if (outcome === "ok") tx.update(ref, customerCancelUpdate(stamp));
    return outcome;
  });
}
