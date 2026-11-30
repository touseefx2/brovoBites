/**
 * Is a web order taken right now? The owner's On/Off switch, then the order
 * hours (Pakistan time) plus WEB_ORDER_CLOSE_GRACE_MIN after closing: a Place
 * order pressed right at closing (or on a slow connection) still goes through.
 * The website stops new Adds at closing sharp; only placing gets the grace.
 * Kept apart from web-order-place.ts (server-only) so it can be unit-tested.
 */
import { WEB_ORDER_CLOSE_GRACE_MIN, isWithinOrderPlacementWindow, type ShopSettings } from "@bravobites/domain";
import type { PlaceWebOrderResponse } from "@/lib/web-orders/api-types";

type HoursSettings = Pick<ShopSettings, "onlineOrderingEnabled" | "onlineOrderFrom" | "onlineOrderTo">;
type Refusal = { status: 403; body: Extract<PlaceWebOrderResponse, { ok: false }> };

/** null = ordering is on and `now` is inside the hours (or the grace after them). */
export function webOrderHoursRefusal(
  settings: HoursSettings,
  now: Date,
  graceMin: number = WEB_ORDER_CLOSE_GRACE_MIN,
): Refusal | null {
  if (!settings.onlineOrderingEnabled) return { status: 403, body: { ok: false, code: "off" } };
  if (!isWithinOrderPlacementWindow(now, settings.onlineOrderFrom, settings.onlineOrderTo, graceMin)) {
    return {
      status: 403,
      body: { ok: false, code: "closed", openFrom: settings.onlineOrderFrom, openTo: settings.onlineOrderTo },
    };
  }
  return null;
}
