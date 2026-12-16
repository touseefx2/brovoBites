/**
 * The customer corrects the delivery address of their own web order
 * (POST /api/public/web-order/address): only a delivery, and only while it is
 * still "new". Once the counter has confirmed it, the slip is printed and the
 * rider has the old address, so the page says "please call".
 * Unit-tested in web-order-address.test.ts (with a fake Firestore).
 */
import { FieldValue, type DocumentData, type Firestore } from "firebase-admin/firestore";
import { secretMatches } from "./web-order-view";

export type CustomerAddressOutcome = "ok" | "not_found" | "too_late";

export function customerAddressOutcome(data: DocumentData | undefined, secret: string): CustomerAddressOutcome {
  // A wrong secret looks exactly like a wrong id: nobody learns which ids exist.
  if (!data || !secretMatches(secret, data.secretHash)) return "not_found";
  return data.status === "new" && data.orderType === "delivery" ? "ok" : "too_late";
}

export const CUSTOMER_ADDRESS_HTTP: Record<CustomerAddressOutcome, 200 | 404 | 409> = {
  ok: 200,
  not_found: 404,
  too_late: 409,
};

/**
 * One transaction on the same doc the counter's Confirm uses: either the new
 * address is in before Confirm (which then notices it, see claimWebOrder), or
 * the customer is told it is too late. `address` is already cleaned and checked.
 */
export async function changeWebOrderAddress(
  db: Firestore,
  id: string,
  secret: string,
  address: string,
  stamp: unknown = FieldValue.serverTimestamp(),
): Promise<CustomerAddressOutcome> {
  const ref = db.collection("webOrders").doc(id);
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const data = snap.exists ? snap.data() : undefined;
    const outcome = customerAddressOutcome(data, secret);
    // Saved without a change: nothing for the counter to notice.
    if (outcome === "ok" && data!.deliveryAddress !== address) {
      tx.update(ref, { deliveryAddress: address, addressChangedAt: stamp });
    }
    return outcome;
  });
}
