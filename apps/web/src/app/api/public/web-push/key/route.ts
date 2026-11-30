import { getAdminDb } from "@/lib/firebase/admin";
import { clientIp, ipRateKey, noStoreJson, webOrderIpBucket } from "@/lib/server/web-order-http";
import { getVapidKeys } from "@/lib/server/web-push";
import type { WebPushKeyResponse } from "@/lib/web-orders/api-types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * The VAPID public key the customer's browser subscribes with ("Notify me").
 * Public by nature; made on first use (lib/server/web-push.ts). Answered from
 * memory after the first call on each server instance.
 */
export async function GET(req: Request) {
  const res = (body: WebPushKeyResponse, status: number) => noStoreJson(body, status);
  try {
    if (!webOrderIpBucket.take(ipRateKey(clientIp(req.headers)))) return res({ ok: false }, 429);
    const { publicKey } = await getVapidKeys(getAdminDb());
    return res({ ok: true, publicKey }, 200);
  } catch (err) {
    console.error("[api/public/web-push/key] failed:", err instanceof Error ? err.message : "unknown error");
    return res({ ok: false }, 500);
  }
}
