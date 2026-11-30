import { getAdminDb } from "@/lib/firebase/admin";
import { parseLookupWebOrdersBody } from "@/lib/server/web-order-body";
import { clientIp, ipRateKey, noStoreJson, readWebOrderRequest, webOrderIpBucket } from "@/lib/server/web-order-http";
import { lookupWebOrders } from "@/lib/server/web-order-lookup";
import type { LookupWebOrdersResponse } from "@/lib/web-orders/api-types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Status of this device's web orders (it proves each one with its secret). */
export async function POST(req: Request) {
  const res = (body: LookupWebOrdersResponse, status: number) => noStoreJson(body, status);
  try {
    const read = await readWebOrderRequest(req);
    if (!read.ok) return read.response;

    const parsed = parseLookupWebOrdersBody(read.value);
    if (!parsed.ok) return res({ ok: false, code: "invalid" }, 400);

    // Every id asked is a read (made-up ones too): one token per 5 ids.
    const cost = Math.ceil(parsed.value.length / 5);
    if (!webOrderIpBucket.take(ipRateKey(clientIp(req.headers)), undefined, cost)) {
      return res({ ok: false, code: "rate" }, 429);
    }

    const orders = await lookupWebOrders(getAdminDb(), parsed.value);
    return res({ ok: true, orders }, 200);
  } catch (err) {
    console.error("[api/public/web-order/lookup] failed:", err instanceof Error ? err.message : "unknown error");
    return res({ ok: false, code: "server" }, 500);
  }
}
