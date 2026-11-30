import type { WebOrderPublicStatus } from "@bravobites/domain";
import {
  WEB_ORDER_LOOKUP_API,
  type LookupWebOrdersResponse,
  type PublicWebOrderView,
} from "@/lib/web-orders/api-types";

export type LookupResult =
  | { ok: true; orders: PublicWebOrderView[] }
  | { ok: false; code: "invalid" | "rate" | "server" | "network" };

/** This device's orders (id + secret from localStorage) → what the customer may see. */
export async function lookupWebOrders(orders: { id: string; secret: string }[]): Promise<LookupResult> {
  try {
    const res = await fetch(WEB_ORDER_LOOKUP_API, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ orders }),
      cache: "no-store",
    });
    const data = (await res.json().catch(() => null)) as LookupWebOrdersResponse | null;
    if (data?.ok && Array.isArray(data.orders)) return { ok: true, orders: data.orders };
    return { ok: false, code: data && !data.ok ? data.code : "server" };
  } catch {
    return { ok: false, code: "network" };
  }
}

/**
 * Nothing more will change: stop asking. "expired" is not final — the counter
 * can still confirm a Missed order (e.g. after the customer calls).
 */
export const FINAL_STATUSES: ReadonlySet<WebOrderPublicStatus> = new Set(["completed", "cancelled"]);
/** An expired order is still checked, slowly, for this long after it was placed. */
export const EXPIRED_POLL_FOR_MS = 6 * 3_600_000;
