import { getAdminDb } from "@/lib/firebase/admin";
import { parseWebOrderKeyBody } from "@/lib/server/web-order-body";
import { CUSTOMER_CANCEL_HTTP, cancelWebOrderByCustomer } from "@/lib/server/web-order-cancel";
import { clientIp, ipRateKey, noStoreJson, readWebOrderRequest, webOrderIpBucket } from "@/lib/server/web-order-http";
import type { CancelWebOrderResponse } from "@/lib/web-orders/api-types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * The customer cancels their order from its status page — only while the
 * restaurant hasn't confirmed it yet (409 too_late after that: "please call").
 * Proven by the order's secret, like the status lookup.
 */
export async function POST(req: Request) {
  const res = (body: CancelWebOrderResponse, status: number) => noStoreJson(body, status);
  try {
    const read = await readWebOrderRequest(req);
    if (!read.ok) return read.response;

    const parsed = parseWebOrderKeyBody(read.value);
    if (!parsed.ok) return res({ ok: false, code: "invalid" }, 400);

    if (!webOrderIpBucket.take(ipRateKey(clientIp(req.headers)))) return res({ ok: false, code: "rate" }, 429);

    const outcome = await cancelWebOrderByCustomer(getAdminDb(), parsed.value.id, parsed.value.secret);
    return res(outcome === "ok" ? { ok: true } : { ok: false, code: outcome }, CUSTOMER_CANCEL_HTTP[outcome]);
  } catch (err) {
    console.error("[api/public/web-order/cancel] failed:", err instanceof Error ? err.message : "unknown error");
    return res({ ok: false, code: "server" }, 500);
  }
}
