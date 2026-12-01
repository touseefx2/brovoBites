/**
 * The customer's "account" on the website. There is no login: this phone
 * remembers the customer's details and their orders (lib/web-orders/cart.ts).
 * "Log out" makes the phone forget them — one action everywhere (header
 * account menu, My orders). Browser only.
 */
import { formatPhone, phoneKey } from "@bravobites/domain";
import { forgetThisPhone } from "@/lib/web-orders/cart";
import { stopPushOnThisPhone } from "./push-client";

const listeners = new Set<() => void>();

/** Called after every Log out (the header's "Logged out" toast). */
export function onLoggedOut(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * Forget the saved details, this phone's order list (+ seen statuses, push
 * list, a half-done Place order) and stop this browser's order pushes. Orders
 * already placed stay with the restaurant. The cart is kept.
 */
export function logOutThisPhone() {
  forgetThisPhone();
  void stopPushOnThisPhone();
  listeners.forEach((l) => {
    try {
      l();
    } catch {
      // one bad listener never stops the others
    }
  });
}

/** A saved number shown like the POS: "0300 5263474"; one that isn't a phone stays as typed. */
export function displayPhone(raw: string | undefined | null): string {
  const key = phoneKey(raw);
  return key ? formatPhone(key) : (raw ?? "").trim();
}

/** "Ali Raza" → "Ali" (header button); long names are cut. */
export function firstName(name: string | undefined | null): string {
  const first = (name ?? "").trim().split(/\s+/)[0] ?? "";
  return first.length > 14 ? `${first.slice(0, 13)}…` : first;
}
