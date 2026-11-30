/**
 * "Ready in" / "Ready around" text for web orders (POS Confirm dialog and the
 * customer's order page). Ready-in runs 5 min – 12 hours
 * (WEB_ORDER_READY_MIN / MAX in the domain), so a long one shows hours and,
 * when it falls on another shop day, the date.
 */
import { readyInParts, SHOP_TIMEZONE } from "@bravobites/domain";
import type { MessageKey } from "@/i18n/dictionaries";

type T = (key: MessageKey) => string;

/** 20 → "20 min", 60 → "1 hr", 135 → "2 hr 15 min" (Urdu through t). */
export function formatReadyIn(min: number, t: T): string {
  const { hours, minutes } = readyInParts(min);
  if (hours === 0) return t("woDurMin").replace("{m}", String(minutes));
  if (minutes === 0) return hours === 1 ? t("woDurH1") : t("woDurH").replace("{h}", String(hours));
  return (hours === 1 ? t("woDurH1M") : t("woDurHM").replace("{h}", String(hours))).replace("{m}", String(minutes));
}

const dayKey = new Intl.DateTimeFormat("en-CA", {
  timeZone: SHOP_TIMEZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});
const clock = new Intl.DateTimeFormat("en-US", {
  timeZone: SHOP_TIMEZONE,
  hour: "numeric",
  minute: "2-digit",
  hour12: true,
});
const dayMonth = new Intl.DateTimeFormat("en-GB", { timeZone: SHOP_TIMEZONE, day: "numeric", month: "short" });

/**
 * Shop time for "Ready around {time}": "9:30 PM", or "9:30 AM, 1 Dec" when it
 * is not on the same shop day as `now` (a long ready-in late at night).
 */
export function readyClock(iso: string | null | undefined, now: number = Date.now()): string {
  const t = iso ? Date.parse(iso) : NaN;
  if (!Number.isFinite(t)) return "";
  const at = new Date(t);
  const time = clock.format(at).replace(/\s+/g, " ").toUpperCase();
  return dayKey.format(at) === dayKey.format(new Date(now)) ? time : `${time}, ${dayMonth.format(at)}`;
}

/** Whole minutes still to wait (rounded up), or 0 when the time has passed / is unknown. */
export function minutesUntil(iso: string | null | undefined, now: number = Date.now()): number {
  const t = iso ? Date.parse(iso) : NaN;
  if (!Number.isFinite(t)) return 0;
  return Math.max(0, Math.ceil((t - now) / 60_000));
}
