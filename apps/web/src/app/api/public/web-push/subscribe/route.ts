import { getAdminDb } from "@/lib/firebase/admin";
import { clientIp, ipRateKey, noStoreJson, readWebOrderRequest, webOrderIpBucket } from "@/lib/server/web-order-http";
import { saveWebPushSubscription } from "@/lib/server/web-push";
import { parseWebPushSubscribeBody } from "@/lib/server/web-push-body";
import type { WebPushSubscribeResponse } from "@/lib/web-orders/api-types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * "Notify me" on the order status page: keep this browser's push subscription
 * for the order (proven by the order's secret). Same guards as the other public
 * web-order routes (size, same origin, rate).
 */
export async function POST(req: Request) {
  const res = (body: WebPushSubscribeResponse, status: number) => noStoreJson(body, status);
  try {
    const read = await readWebOrderRequest(req);
    if (!read.ok) return read.response;

    const parsed = parseWebPushSubscribeBody(read.value);
    if (!parsed.ok) return res({ ok: false, code: "invalid" }, 400);

    if (!webOrderIpBucket.take(ipRateKey(clientIp(req.headers)))) return res({ ok: false, code: "rate" }, 429);

    const { id, secret, subscription } = parsed.value;
    const outcome = await saveWebPushSubscription(getAdminDb(), id, secret, subscription);
    return outcome === "ok" ? res({ ok: true }, 200) : res({ ok: false, code: "not_found" }, 404);
  } catch (err) {
    // Message only: the subscription endpoint never reaches the logs.
    console.error("[api/public/web-push/subscribe] failed:", err instanceof Error ? err.message : "unknown error");
    return res({ ok: false, code: "server" }, 500);
  }
}
