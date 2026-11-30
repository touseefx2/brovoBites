/**
 * Small link / time helpers shared by the landing page, the cart sheet and
 * the order pages (kept out of LandingPage so the lazy chunks don't pull it in).
 */
import { SHOP_TIMEZONE } from "@bravobites/domain";

/** wa.me link with a ready-made order message, or null when no number is set. */
export function buildWhatsAppUrl(
  raw: string | undefined,
  locale: string,
  customMessage?: string,
): string | null {
  const phone = (raw ?? "").trim();
  if (!phone) return null;
  const cleaned = phone.replace(/[^\d]/g, "");
  if (!cleaned) return null;
  const waNum = cleaned.startsWith("0") ? "92" + cleaned.slice(1) : cleaned;
  const message =
    customMessage ??
    (locale === "ur"
      ? "السلام علیکم! میں آرڈر کرنا چاہتا/چاہتی ہوں۔"
      : "Hi! I would like to place an order.");
  return `https://wa.me/${waNum}?text=${encodeURIComponent(message)}`;
}

export function telHref(phone: string) {
  return `tel:${phone.replace(/[^+\d]/g, "")}`;
}

/** "15:00" → "3 PM", "21:30" → "9:30 PM". */
export function formatTime12h(hhmm: string): string {
  const [hStr, mStr] = hhmm.split(":");
  let h = Number(hStr) || 0;
  const m = Number(mStr) || 0;
  const ampm = h >= 12 ? "PM" : "AM";
  h = h % 12 || 12;
  return m > 0 ? `${h}:${String(m).padStart(2, "0")} ${ampm}` : `${h} ${ampm}`;
}

/** "3 PM – 3 AM" from the settings window. */
export function orderHoursLabel(from: string, to: string): string {
  return `${formatTime12h(from)} – ${formatTime12h(to)}`;
}

/** An instant as shop time ("9:40 PM"), whatever the phone's own time zone. */
export function shopClock(iso: string | undefined): string {
  const t = iso ? Date.parse(iso) : NaN;
  if (!Number.isFinite(t)) return "";
  return new Date(t).toLocaleTimeString("en-US", {
    timeZone: SHOP_TIMEZONE,
    hour: "numeric",
    minute: "2-digit",
  });
}

/** "30 Nov, 9:40 PM" in shop time. */
export function shopDateTime(iso: string | undefined): string {
  const t = iso ? Date.parse(iso) : NaN;
  if (!Number.isFinite(t)) return "";
  return new Date(t).toLocaleString("en-GB", {
    timeZone: SHOP_TIMEZONE,
    day: "numeric",
    month: "short",
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
  });
}
