import { NextRequest } from "next/server";
import { WEB_ORDER_ID_RE } from "@bravobites/domain";
import { getAdminDb } from "@/lib/firebase/admin";
import { requireActiveUser } from "@/lib/require-owner";
import { noStoreJson } from "@/lib/server/web-order-http";
import { sendWebOrderPush } from "@/lib/server/web-push";
import type { NotifyWebOrderResponse } from "@/lib/web-orders/api-types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
/** Re-checks a change that hasn't landed yet (~7 s) + the push services. */
export const maxDuration = 30;

/**
 * The POS changed a web order (confirm / cancel / ready · out · done, or
 * cancelled its sale): push its status to the customer's browsers. Any active
 * owner, or a counter user of the order's branch (Bearer ID token). Staff hosts only call it; the
 * middleware does not block it (it blocks /api/admin on customer hosts only).
 */
export async function POST(req: NextRequest) {
  const res = (body: NotifyWebOrderResponse, status: number) => noStoreJson(body, status);
  try {
    const gate = await requireActiveUser(req).catch(() => null);
    if (!gate) return noStoreJson({ error: "Unauthorized" }, 401);
    if ("error" in gate && gate.error) return gate.error;

    const body = (await req.json().catch(() => null)) as { id?: unknown } | null;
    const id = body?.id;
    if (typeof id !== "string" || !WEB_ORDER_ID_RE.test(id)) return res({ ok: false, code: "invalid" }, 400);

    // Same reach as the webOrders rules: owners every branch, a counter only its own.
    const branches = gate.role === "owner" ? null : new Set(gate.branchIds);
    const result = await sendWebOrderPush(getAdminDb(), id, {
      ...(branches ? { allowBranch: (b: string) => branches.has(b) } : {}),
    });
    if (!result) return res({ ok: false, code: "not_found" }, 404);
    return res({ ok: true, sent: result.sent }, 200);
  } catch (err) {
    console.error("[api/web-order/notify] failed:", err instanceof Error ? err.message : "unknown error");
    return res({ ok: false, code: "server" }, 500);
  }
}
