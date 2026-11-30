/**
 * Mac / desktop notification for a NEW web order at the counter (browser
 * Notification API, shown from the POS page itself — no push server).
 * One notification per order: tag = the order id, and `takeFreshIds` makes
 * sure an order is announced at most once per page load. Shown only while
 * the POS is in the background (hidden tab / window not focused); the sound
 * and the banner cover the rest.
 */
import { formatPkr, type WebOrder } from "@bravobites/domain";

export type DesktopAlertState = "unsupported" | "default" | "granted" | "denied";

/** Ids in `ids` not in `seen` (in order), and remembers them all in `seen`. */
export function takeFreshIds(ids: readonly string[], seen: Set<string>): string[] {
  const fresh: string[] = [];
  for (const id of ids) {
    if (!id || seen.has(id)) continue;
    seen.add(id);
    fresh.push(id);
  }
  return fresh;
}

export const webOrderNotificationTag = (id: string) => `web-order-${id}`;

/** "Ali · Delivery · Rs 1,250" */
export function webOrderNotificationBody(
  o: Pick<WebOrder, "customerName" | "orderType" | "total">,
  labels: { pickup: string; delivery: string },
): string {
  const name = (o.customerName || "").trim().slice(0, 60);
  const type = o.orderType === "delivery" ? labels.delivery : labels.pickup;
  return [name, type, formatPkr(o.total)].filter(Boolean).join(" · ");
}

export function desktopAlertState(): DesktopAlertState {
  if (typeof window === "undefined" || !("Notification" in window)) return "unsupported";
  const p = Notification.permission;
  return p === "granted" || p === "denied" ? p : "default";
}

/**
 * Permission for the "Turn on web order alerts" card: Notification.permission
 * plus the Permissions API answer (null = not available). Granted by either
 * wins; otherwise the Permissions API is trusted when it answers (headless
 * Chromium reports Notification.permission "denied" while it is really "prompt").
 */
export function mergeAlertPermission(
  notification: DesktopAlertState,
  query: PermissionState | null,
): DesktopAlertState {
  if (notification === "unsupported") return "unsupported";
  if (notification === "granted" || query === "granted") return "granted";
  if (query === "prompt") return "default";
  if (query === "denied") return "denied";
  return notification;
}

/** Ask once (from a click). Resolves to the resulting state. */
export async function requestDesktopAlerts(): Promise<DesktopAlertState> {
  if (desktopAlertState() === "unsupported") return "unsupported";
  try {
    await Notification.requestPermission();
  } catch {
    // Old Safari: callback form only.
    await new Promise<void>((resolve) => {
      try {
        void Notification.requestPermission(() => resolve());
      } catch {
        resolve();
      }
    });
  }
  return desktopAlertState();
}

/** The POS is not what staff are looking at right now. */
export function posInBackground(): boolean {
  if (typeof document === "undefined") return false;
  return document.visibilityState === "hidden" || !document.hasFocus();
}

/**
 * Show it. Returns the Notification (to close it once handled) or null.
 * `new Notification` works on desktop browsers; where it throws (some mobile
 * browsers) the service worker shows it instead and a tap focuses /pos.
 */
export function showWebOrderNotification(
  o: Pick<WebOrder, "id" | "customerName" | "orderType" | "total">,
  text: { title: string; pickup: string; delivery: string },
  onClick: () => void,
): Notification | null {
  if (desktopAlertState() !== "granted") return null;
  const tag = webOrderNotificationTag(o.id);
  const options: NotificationOptions = {
    body: webOrderNotificationBody(o, text),
    tag,
    icon: "/icon-192.png",
    requireInteraction: true,
  };
  try {
    const n = new Notification(text.title, options);
    n.onclick = () => {
      try {
        window.focus();
      } catch {}
      n.close();
      onClick();
    };
    return n;
  } catch {
    if ("serviceWorker" in navigator) {
      void navigator.serviceWorker.ready
        .then((reg) => reg.showNotification(text.title, { ...options, data: { url: "/pos" } }))
        .catch(() => {});
    }
    return null;
  }
}
