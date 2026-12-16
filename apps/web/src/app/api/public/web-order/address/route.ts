import { cleanWebText, webOrderAddressIssue, WEB_ORDER_LIMITS } from "@bravobites/domain";
import { getAdminDb } from "@/lib/firebase/admin";
import { CUSTOMER_ADDRESS_HTTP, changeWebOrderAddress } from "@/lib/server/web-order-address";
import { parseWebOrderAddressBody } from "@/lib/server/web-order-body";
import { clientIp, ipRateKey, noStoreJson, readWebOrderRequest, webOrderIpBucket } from "@/lib/server/web-order-http";
import type { ChangeWebOrderAddressResponse } from "@/lib/web-orders/api-types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * The customer changes the delivery address from the status page — only while
 * the restaurant hasn't confirmed yet (409 too_late after that: "please call").
 * Proven by the order's secret, like the status lookup and Cancel.
 */
export async function POST(req: Request) {
  const res = (body: ChangeWebOrderAddressResponse, status: number) => noStoreJson(body, status);
  try {
    const read = await readWebOrderRequest(req);
    if (!read.ok) return read.response;

    const parsed = parseWebOrderAddressBody(read.value);
    if (!parsed.ok) return res({ ok: false, code: "invalid" }, 400);
    // The checkout's own rules (length, English letters for the printer).
    const issue = webOrderAddressIssue(parsed.value.address);
    if (issue) return res({ ok: false, code: issue === "urdu" ? "urdu" : "invalid" }, 400);

    if (!webOrderIpBucket.take(ipRateKey(clientIp(req.headers)))) return res({ ok: false, code: "rate" }, 429);

    const address = cleanWebText(parsed.value.address, WEB_ORDER_LIMITS.addressMax);
    const outcome = await changeWebOrderAddress(getAdminDb(), parsed.value.id, parsed.value.secret, address);
    return res(outcome === "ok" ? { ok: true, address } : { ok: false, code: outcome }, CUSTOMER_ADDRESS_HTTP[outcome]);
  } catch (err) {
    console.error("[api/public/web-order/address] failed:", err instanceof Error ? err.message : "unknown error");
    return res({ ok: false, code: "server" }, 500);
  }
}
