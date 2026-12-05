/**
 * The text of a web-order push notification (pure; unit-tested in
 * web-push-payload.test.ts). English and short: it shows on a lock screen,
 * where the site's Urdu toggle doesn't reach. "Your order was updated" also
 * carries its Urdu line in the body (the customer may need to look again).
 */
import { SHOP_TIMEZONE, type WebOrderPublicStatus, type WebOrderType } from "@bravobites/domain";
import type { WebOrderPushPayload } from "@/lib/web-orders/api-types";

/** "9:40 PM" in Pakistan time ("" for a bad date). */
export function shopClockTime(iso: string): string {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return "";
  return new Intl.DateTimeFormat("en-US", {
    timeZone: SHOP_TIMEZONE,
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
  })
    .format(new Date(t))
    .replace(/\s+/g, " ");
}

/** The status line, or null when there is nothing to tell (still waiting / expired). */
export function webOrderPushTitle(
  status: WebOrderPublicStatus,
  orderType: WebOrderType,
  readyAt?: string | null,
): string | null {
  switch (status) {
    case "confirmed": {
      const at = readyAt ? shopClockTime(readyAt) : "";
      return at ? `Order confirmed · ready around ${at}` : "Order confirmed";
    }
    case "ready":
      return orderType === "pickup" ? "Your order is ready for pickup" : "Your order is ready";
    case "out":
      return "Your order is on the way";
    case "completed":
      return "Order completed — thank you!";
    case "cancelled":
      return "Order cancelled";
    default:
      return null;
  }
}

/** The counter changed a confirmed order's items / total (its status stayed). */
export const WEB_ORDER_UPDATED_TITLE = "Your order was updated";
export const WEB_ORDER_UPDATED_UR = "آپ کا آرڈر اپڈیٹ ہو گیا";

/** Statuses whose bill can still be changed at the counter. */
const UPDATABLE: ReadonlySet<WebOrderPublicStatus> = new Set(["confirmed", "ready", "out", "completed"]);

export function webOrderPushPayload(o: {
  id: string;
  status: WebOrderPublicStatus;
  orderType: WebOrderType;
  readyAt?: string | null;
  branchName?: string;
  orderNumber?: number;
  /** The bill changed, not the status: "Your order was updated". */
  updated?: boolean;
}): WebOrderPushPayload | null {
  const title = o.updated
    ? UPDATABLE.has(o.status)
      ? WEB_ORDER_UPDATED_TITLE
      : null
    : webOrderPushTitle(o.status, o.orderType, o.readyAt);
  if (!title) return null;
  const branch = (o.branchName ?? "").trim();
  // "Brovo Bites Main"; a branch already named "Brovo Bites …" as it is.
  const shop = /brovo/i.test(branch) ? branch : `Brovo Bites${branch ? ` ${branch}` : ""}`;
  const body = [shop, o.orderNumber ? `Order #${o.orderNumber}` : ""]
    .filter(Boolean)
    .join(" · ");
  return {
    title,
    body: o.updated ? `${body}\n${WEB_ORDER_UPDATED_UR}` : body,
    url: `/orders/${encodeURIComponent(o.id)}`,
    tag: `wo-${o.id}`,
  };
}

/** A push's news: "status" (a new status), "updated" (same status, another bill) or null (nothing new). */
export type WebPushNews = "status" | "updated" | null;

/**
 * What is new since the last push (webOrderPush lastStatus / lastSaleSig). A
 * new status wins (one push; its bill is remembered with it). Same status: only
 * a bill other than the one remembered is news — never without a remembered
 * one (an order pushed before fingerprints were kept just starts keeping one).
 */
export function webPushNews(
  now: { status: WebOrderPublicStatus; billSig: string | null },
  lastStatus: unknown,
  lastSig: string | null,
): WebPushNews {
  if (now.status !== lastStatus) return "status";
  if (now.billSig && lastSig && now.billSig !== lastSig) return "updated";
  return null;
}
