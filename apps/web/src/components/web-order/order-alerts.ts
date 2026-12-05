/**
 * "Your order changed" on this device: the last status seen per order is kept
 * in localStorage; every lookup result (the background watcher's or the
 * status page's own) goes through `reportStatuses`, which compares, remembers,
 * and on a real change raises an alert — a toast (rendered by OrderWatcher),
 * a short chime, a vibration, and a system notification when the tab is
 * hidden and notifications are allowed. The first sight of an order is only
 * remembered, never announced. Browser only.
 */
import type { WebOrderPublicStatus } from "@bravobites/domain";
import type { MessageKey } from "@/i18n/dictionaries";
import type { PublicWebOrderView } from "@/lib/web-orders/api-types";
import { billSignature } from "@/lib/web-orders/bill-lines";
import {
  readSeenBills,
  readSeenStatuses,
  writeSeenBills,
  writeSeenStatuses,
  type MyWebOrder,
} from "@/lib/web-orders/cart";
import { readyClock } from "@/lib/web-orders/ready-time";

type T = (key: MessageKey) => string;

/** Orders older than this are not watched any more. */
export const ACTIVE_FOR_MS = 6 * 3_600_000;
/** Background check while the page is visible. */
export const WATCH_EVERY_MS = 30_000;
/** While hidden, only when a system notification can be shown. */
export const WATCH_HIDDEN_EVERY_MS = 60_000;

export interface OrderAlert {
  key: number;
  id: string;
  status: WebOrderPublicStatus;
  text: string;
  /** "updated": the same status, another bill (the restaurant changed the order). */
  kind?: "updated";
}

export type OrderEvent =
  | { type: "alert"; alert: OrderAlert }
  | { type: "views"; views: PublicWebOrderView[] }
  | { type: "seen" };

const listeners = new Set<(e: OrderEvent) => void>();
const checkedAt = new Map<string, number>();
let seq = 0;

export function onOrderEvents(listener: (e: OrderEvent) => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function emit(e: OrderEvent) {
  listeners.forEach((l) => {
    try {
      l(e);
    } catch {
      // one bad listener never stops the others
    }
  });
}

/** When this page last got a status for that order (0 = never). */
export function lastCheckedAt(id: string): number {
  return checkedAt.get(id) ?? 0;
}

/** Nothing more will change ("gone" = the server doesn't know this order). */
export function isFinalSeen(s: string | undefined): boolean {
  return s === "completed" || s === "cancelled" || s === "gone";
}

/** This device's orders worth watching: under 6 h old, last known status not final. */
export function activeOrders(
  myOrders: readonly MyWebOrder[],
  seen: Record<string, string>,
  now: number = Date.now(),
): MyWebOrder[] {
  return myOrders.filter((o) => {
    const t = Date.parse(o.createdAt);
    return Number.isFinite(t) && now - t < ACTIVE_FOR_MS && !isFinalSeen(seen[o.id]);
  });
}

/** "Order #12 confirmed · ready around 9:40 PM" — or null for a change not worth an alert. */
export function alertText(t: T, v: PublicWebOrderView): string | null {
  const ref = v.orderNumber ? t("woOrderNumber").replace("{n}", String(v.orderNumber)) : t("woSiteYourOrder");
  let text = "";
  switch (v.status) {
    case "confirmed": {
      const time = readyClock(v.readyAt);
      text = time ? t("woSiteAlertConfirmedAt").replace("{time}", time) : t("woSiteAlertConfirmed");
      break;
    }
    case "ready":
      text = v.orderType === "delivery" ? t("woSiteAlertReadyDelivery") : t("woSiteAlertReady");
      break;
    case "out":
      text = t("woSiteAlertOut");
      break;
    case "completed":
      text = t("woSiteAlertCompleted");
      break;
    case "cancelled":
      // The customer's own cancel is not news to them.
      if (v.cancelReason === "customer") return null;
      text = t("woSiteAlertCancelled");
      break;
    default:
      // waiting / expired: time-based, nothing the restaurant did
      return null;
  }
  return text.replace("{order}", ref);
}

/** Statuses with a confirmed bill the restaurant can still change (its sale). */
const BILL_STATUSES: ReadonlySet<WebOrderPublicStatus> = new Set(["confirmed", "ready", "out", "completed"]);

/**
 * The bill as this page shows it (lines, total, type) — null before Confirm or
 * once cancelled. Same fingerprint as the push server's (billSignature).
 */
export function billMark(v: PublicWebOrderView): string | null {
  if (!BILL_STATUSES.has(v.status)) return null;
  return billSignature(v.lines, v.confirmedTotal ?? v.total, v.orderType);
}

/**
 * "The restaurant updated your order": the status is the same as last time
 * but the bill is not (an edit after Confirm). A new status is its own alert;
 * a bill never seen before is only remembered.
 */
export function isBillNews(
  prevStatus: string | undefined,
  nextStatus: string,
  prevMark: string | undefined,
  mark: string | null,
): boolean {
  return prevStatus === nextStatus && Boolean(mark) && Boolean(prevMark) && mark !== prevMark;
}

/** "Order #12 was updated by the restaurant — see the new bill". */
export function updatedAlertText(t: T, v: PublicWebOrderView): string {
  const ref = v.orderNumber ? t("woOrderNumber").replace("{n}", String(v.orderNumber)) : t("woSiteYourOrder");
  return t("woSiteAlertUpdated").replace("{order}", ref);
}

/** Remember a status without announcing it (e.g. the customer's own cancel). */
export function markSeen(id: string, status: string) {
  const seen = readSeenStatuses();
  if (seen[id] === status) return;
  seen[id] = status;
  writeSeenStatuses(seen);
  emit({ type: "seen" });
}

/**
 * A lookup answer for the orders in `asked`: remember each status, and alert
 * on every change since the last one this device saw.
 */
export function reportStatuses(views: readonly PublicWebOrderView[], asked: readonly string[], t: T) {
  const now = Date.now();
  for (const id of asked) checkedAt.set(id, now);
  const seen = readSeenStatuses();
  const bills = readSeenBills();
  const byId = new Map(views.map((v) => [v.id, v]));
  const alerts: OrderAlert[] = [];
  let changed = false;
  let billsChanged = false;
  for (const id of asked) {
    const v = byId.get(id);
    const next = v ? v.status : "gone";
    const prev = seen[id];
    // The bill too: an edit after Confirm keeps the status but changes the bill.
    const mark = v ? billMark(v) : null;
    const prevMark = bills[id];
    if (mark && mark !== prevMark) {
      bills[id] = mark;
      billsChanged = true;
    }
    if (prev === next) {
      if (v && isBillNews(prev, next, prevMark, mark)) {
        alerts.push({ key: ++seq, id, status: v.status, text: updatedAlertText(t, v), kind: "updated" });
      }
      continue;
    }
    seen[id] = next;
    changed = true;
    if (prev === undefined || !v) continue; // first sight: remember only
    const text = alertText(t, v);
    if (text) alerts.push({ key: ++seq, id, status: v.status, text });
  }
  if (changed) writeSeenStatuses(seen);
  if (billsChanged) writeSeenBills(bills);
  if (views.length) emit({ type: "views", views: [...views] });
  if (alerts.length) {
    alerts.forEach((alert) => emit({ type: "alert", alert }));
    chime();
    vibrate();
    alerts.forEach((a) => void systemNotify(a));
  }
  if (changed) emit({ type: "seen" });
}

/* ── chime, vibrate, system notification ─────────────────────────────── */

let audioCtx: AudioContext | null = null;

function audioContext(create: boolean): AudioContext | null {
  if (audioCtx || !create || typeof window === "undefined") return audioCtx;
  const AC =
    window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!AC) return null;
  try {
    audioCtx = new AC();
  } catch {
    audioCtx = null;
  }
  return audioCtx;
}

/**
 * Call from a tap / key press: browsers only let sound start after one (iPhone:
 * only touchend / click, not pointerdown). True once the sound is on, so the
 * caller keeps listening until then.
 */
export function unlockAudio(): Promise<boolean> {
  const ctx = audioContext(true);
  if (!ctx) return Promise.resolve(true); // no Web Audio: nothing to unlock
  if (ctx.state === "running") return Promise.resolve(true);
  return ctx.resume().then(
    () => ctx.state === "running",
    () => false,
  );
}

function hasBeenActive(): boolean {
  const ua = (navigator as Navigator & { userActivation?: { hasBeenActive: boolean } }).userActivation;
  return ua ? ua.hasBeenActive : false;
}

/** Two short soft notes. Silent when the browser hasn't allowed sound yet. */
export function chime() {
  try {
    const ctx = audioContext(hasBeenActive());
    if (!ctx) return;
    const play = () => {
      if (ctx.state !== "running") return;
      const start = ctx.currentTime + 0.02;
      [880, 1320].forEach((freq, i) => {
        const at = start + i * 0.17;
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = "sine";
        osc.frequency.value = freq;
        gain.gain.setValueAtTime(0.0001, at);
        gain.gain.exponentialRampToValueAtTime(0.18, at + 0.02);
        gain.gain.exponentialRampToValueAtTime(0.0001, at + 0.16);
        osc.connect(gain).connect(ctx.destination);
        osc.start(at);
        osc.stop(at + 0.18);
      });
    };
    if (ctx.state === "running") play();
    else void ctx.resume().then(play, () => {});
  } catch {
    // no sound — the toast still shows
  }
}

function vibrate() {
  try {
    navigator.vibrate?.([120, 60, 120]);
  } catch {
    // not supported / not allowed
  }
}

export function notificationsGranted(): boolean {
  return typeof Notification !== "undefined" && Notification.permission === "granted";
}

/** The site's service worker, or null (dev mode has none; old browsers neither). */
export async function getSwRegistration(timeoutMs = 3000): Promise<ServiceWorkerRegistration | null> {
  if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return null;
  const timeout = <V>(v: V) => new Promise<V>((resolve) => window.setTimeout(() => resolve(v), timeoutMs));
  try {
    const reg = await Promise.race([navigator.serviceWorker.getRegistration(), timeout(undefined)]);
    if (!reg) return null;
    if (reg.active) return reg;
    return await Promise.race([navigator.serviceWorker.ready, timeout(null)]);
  } catch {
    return null;
  }
}

/** Only when the tab is hidden (a visible page shows the toast). Same tag as the push, so they replace each other. */
async function systemNotify(a: OrderAlert) {
  if (typeof document === "undefined" || !document.hidden || !notificationsGranted()) return;
  const url = `/orders/${encodeURIComponent(a.id)}`;
  const options: NotificationOptions = {
    body: a.text,
    tag: `wo-${a.id}`,
    icon: "/icon-192.png",
    data: { url },
  };
  try {
    const reg = await getSwRegistration();
    if (reg) {
      await reg.showNotification("Brovo Bites", options);
      return;
    }
  } catch {
    // fall through to the page-level notification
  }
  try {
    const n = new Notification("Brovo Bites", options);
    n.onclick = () => {
      window.focus();
      window.location.assign(url);
      n.close();
    };
  } catch {
    // Android Chrome allows only the service-worker kind
  }
}
