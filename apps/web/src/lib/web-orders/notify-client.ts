/**
 * POS → server: "tell the customer" (push) after the counter changed a web order
 * (confirm / cancel / ready · out · done, or cancelled its web_ sale).
 * Fire-and-forget: the counter never waits for it and never sees an error.
 * Call it once the change is on the server (the server reads the live order;
 * it re-checks for a few seconds when nothing looks new yet).
 */
import { getClientAuth } from "@/lib/firebase/client";
import { WEB_ORDER_NOTIFY_API, type NotifyWebOrderBody } from "./api-types";

const RETRY_MS = 5_000;

async function post(webOrderId: string): Promise<void> {
  const user = getClientAuth().currentUser;
  if (!user) return;
  const token = await user.getIdToken();
  const body: NotifyWebOrderBody = { id: webOrderId };
  // A non-2xx answer is final (bad id, not staff): no retry. Only a failed
  // fetch (no network) throws and gets one retry.
  await fetch(WEB_ORDER_NOTIFY_API, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
    keepalive: true,
  });
}

export function notifyWebOrderCustomer(webOrderId: string): void {
  if (typeof window === "undefined" || !webOrderId) return;
  post(webOrderId).catch(() => {
    setTimeout(() => {
      post(webOrderId).catch(() => {});
    }, RETRY_MS);
  });
}
