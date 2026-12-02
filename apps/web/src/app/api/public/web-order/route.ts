import { getAdminDb } from "@/lib/firebase/admin";
import { parsePlaceWebOrderBody, WEB_ORDER_PLACE_MAX_BODY_BYTES, webOrderProductIds } from "@/lib/server/web-order-body";
import { clientIp, ipRateKey, noStoreJson, readWebOrderRequest, webOrderIpBucket } from "@/lib/server/web-order-http";
import { placeWebOrder } from "@/lib/server/web-order-place";
import type { PlaceWebOrderResponse } from "@/lib/web-orders/api-types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * A customer places an order from the website. No sign-in: guarded by origin,
 * size, a strict body, rate limits and a re-price from the menu
 * (lib/server/web-order-place.ts). The counter confirms it in the POS.
 */
export async function POST(req: Request) {
  const res = (body: PlaceWebOrderResponse, status: number) => noStoreJson(body, status);
  try {
    // A whole order: the biggest the limits allow (the small routes keep 16 KB).
    const read = await readWebOrderRequest(req, WEB_ORDER_PLACE_MAX_BODY_BYTES);
    if (!read.ok) return read.response;

    const parsed = parsePlaceWebOrderBody(read.value);
    if (!parsed.ok) {
      return res({ ok: false, code: "invalid", ...(parsed.field ? { field: parsed.field } : {}) }, 400);
    }

    const ip = clientIp(req.headers);
    // Every product named is a read (made-up ones too): one token per 5, like lookup.
    const cost = Math.ceil(webOrderProductIds(parsed.value.lines).length / 5);
    if (!webOrderIpBucket.take(ipRateKey(ip), undefined, cost)) return res({ ok: false, code: "rate" }, 429);

    const result = await placeWebOrder(getAdminDb(), parsed.value, ip);
    return res(result.body, result.status);
  } catch (err) {
    // Message only: the body (name, phone, address) never reaches the logs.
    console.error("[api/public/web-order] failed:", err instanceof Error ? err.message : "unknown error");
    return res({ ok: false, code: "server" }, 500);
  }
}
