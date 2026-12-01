import type { WebOrderPublicStatus } from "@bravobites/domain";
import {
  WEB_ORDER_LOOKUP_API,
  type LookupWebOrdersResponse,
  type PublicWebOrderView,
} from "@/lib/web-orders/api-types";

export type LookupResult =
  | { ok: true; orders: PublicWebOrderView[] }
  | { ok: false; code: "invalid" | "rate" | "server" | "network" };

/** The lookup API takes up to 20 ids per call (WEB_ORDER_LOOKUP_MAX). */
const LOOKUP_CHUNK = 20;

async function lookupChunk(orders: { id: string; secret: string }[]): Promise<LookupResult> {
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
 * This device's orders (id + secret from localStorage) → what the customer may
 * see. My orders keeps up to 30, so a long list goes in calls of 20.
 */
export async function lookupWebOrders(orders: { id: string; secret: string }[]): Promise<LookupResult> {
  if (orders.length <= LOOKUP_CHUNK) return lookupChunk(orders);
  const parts: { id: string; secret: string }[][] = [];
  for (let i = 0; i < orders.length; i += LOOKUP_CHUNK) parts.push(orders.slice(i, i + LOOKUP_CHUNK));
  const results = await Promise.all(parts.map(lookupChunk));
  const out: PublicWebOrderView[] = [];
  for (const r of results) {
    if (!r.ok) return r;
    out.push(...r.orders);
  }
  return { ok: true, orders: out };
}

/**
 * Nothing more will change: stop asking. "expired" is not final — the counter
 * can still confirm a Missed order (e.g. after the customer calls).
 */
export const FINAL_STATUSES: ReadonlySet<WebOrderPublicStatus> = new Set(["completed", "cancelled"]);
/** An expired order is still checked, slowly, for this long after it was placed. */
export const EXPIRED_POLL_FOR_MS = 6 * 3_600_000;
