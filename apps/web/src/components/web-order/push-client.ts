/**
 * Web Push for a web order ("Notify me"): permission, then a push
 * subscription with the server's VAPID key, then saved by the server for that
 * order (proved with its secret). Android / desktop browsers; iPhone only
 * inside the installed Home Screen app. No service worker (dev mode) → "local":
 * alerts still come while the site is open (OrderWatcher). Browser only.
 */
import { WEB_PUSH_KEY_API, WEB_PUSH_SUBSCRIBE_API } from "@/lib/web-orders/api-types";
import { addPushId, readPushIds } from "@/lib/web-orders/cart";
import { getSwRegistration } from "./order-alerts";

export type PushSupport = "ok" | "ios-home" | "none";
export type PushResult = "on" | "local" | "denied" | "dismissed" | "failed" | "unsupported";

function isIos(): boolean {
  const ua = navigator.userAgent;
  // iPadOS reports itself as a Mac; a touch screen gives it away.
  return /iPad|iPhone|iPod/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
}

function isStandalone(): boolean {
  const nav = navigator as Navigator & { standalone?: boolean };
  try {
    return nav.standalone === true || window.matchMedia("(display-mode: standalone)").matches;
  } catch {
    return nav.standalone === true;
  }
}

export function pushSupport(): PushSupport {
  if (typeof window === "undefined") return "none";
  if (isIos() && !isStandalone()) return "ios-home";
  const can = "serviceWorker" in navigator && "PushManager" in window && typeof Notification !== "undefined";
  return can ? "ok" : "none";
}

let keyPromise: Promise<string | null> | null = null;

function serverKey(): Promise<string | null> {
  keyPromise ??= fetch(WEB_PUSH_KEY_API, { cache: "no-store" })
    .then((r) => r.json())
    .then((d: { ok?: boolean; publicKey?: unknown } | null) =>
      d?.ok && typeof d.publicKey === "string" && d.publicKey ? d.publicKey : null,
    )
    .catch(() => null);
  return keyPromise.then((k) => {
    if (!k) keyPromise = null; // try again next time
    return k;
  });
}

function base64UrlToBytes(b64: string): Uint8Array<ArrayBuffer> {
  const padded = (b64 + "=".repeat((4 - (b64.length % 4)) % 4)).replace(/-/g, "+").replace(/_/g, "/");
  const bin = atob(padded);
  const out = new Uint8Array(new ArrayBuffer(bin.length));
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function sameKey(a: ArrayBuffer | null | undefined, b: Uint8Array): boolean {
  if (!a) return false;
  const x = new Uint8Array(a);
  if (x.length !== b.length) return false;
  for (let i = 0; i < x.length; i++) if (x[i] !== b[i]) return false;
  return true;
}

const inflight = new Map<string, Promise<PushResult>>();

/**
 * Subscribe (permission already granted) and register it for this order. One
 * try per order at a time: the status page, the background watcher and Place
 * order share it.
 */
export function subscribeOrderPush(id: string, secret: string): Promise<PushResult> {
  const running = inflight.get(id);
  if (running) return running;
  const p = subscribeNow(id, secret).finally(() => inflight.delete(id));
  inflight.set(id, p);
  return p;
}

async function subscribeNow(id: string, secret: string): Promise<PushResult> {
  if (pushSupport() !== "ok") return "unsupported";
  if (Notification.permission !== "granted") return Notification.permission === "denied" ? "denied" : "dismissed";
  const reg = await getSwRegistration(5000);
  if (!reg) return "local";
  const key = await serverKey();
  if (!key) return "failed";
  try {
    const keyBytes = base64UrlToBytes(key);
    let sub = await reg.pushManager.getSubscription();
    if (sub && !sameKey(sub.options.applicationServerKey, keyBytes)) {
      await sub.unsubscribe().catch(() => false);
      sub = null;
    }
    sub ??= await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes });
    const res = await fetch(WEB_PUSH_SUBSCRIBE_API, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id, secret, subscription: sub.toJSON() }),
      cache: "no-store",
    });
    const data = (await res.json().catch(() => null)) as { ok?: boolean } | null;
    if (res.ok && data?.ok) {
      addPushId(id);
      return "on";
    }
    return "failed";
  } catch {
    return "failed";
  }
}

/** "Notify me": ask for permission (call from the tap itself), then subscribe. */
export async function enableOrderPush(id: string, secret: string): Promise<PushResult> {
  if (pushSupport() !== "ok") return "unsupported";
  let perm: NotificationPermission = Notification.permission;
  if (perm === "default") {
    try {
      perm = await Notification.requestPermission();
    } catch {
      perm = Notification.permission;
    }
  }
  if (perm === "denied") return "denied";
  if (perm !== "granted") return "dismissed";
  return subscribeOrderPush(id, secret);
}

/* ── asked on the Place order tap ─────────────────────────────────────
 * Browsers quiet (or block) a permission prompt shown on page load, so the
 * site asks on the customer's own tap: Place order. Once per browser: after a
 * "Not now" the status page keeps its "Notify me" button; after "Block",
 * never again (the browser wouldn't show it anyway). */

const ASKED_KEY = "bravobites.web-order-push-asked.v1";
let placeAsk: Promise<NotificationPermission> | null = null;
const afterPlace = new Map<string, Promise<PushResult>>();

function askedBefore(): boolean {
  try {
    return localStorage.getItem(ASKED_KEY) === "1";
  } catch {
    return true; // no storage: don't risk asking on every order
  }
}

/** Place order would ask for notifications (for the one-line note under it). */
export function willAskOnPlace(): boolean {
  return pushSupport() === "ok" && Notification.permission === "default" && !askedBefore();
}

/**
 * Call synchronously inside the Place order tap (before any await): the
 * browser only shows the prompt for a user gesture. The answer is picked up by
 * `pushAfterPlace` once the order exists.
 */
export function askPushOnPlace(): void {
  // Not asked (again): a prompt still open from a tap whose order failed carries over.
  if (!willAskOnPlace()) return;
  try {
    localStorage.setItem(ASKED_KEY, "1");
  } catch {
    // asked anyway; at worst it asks again next order
  }
  try {
    placeAsk = Promise.resolve(Notification.requestPermission()).catch(() => Notification.permission);
  } catch {
    placeAsk = null;
  }
}

/** The order was created: once the customer answers the prompt, alerts for it. */
export function pushAfterPlace(id: string, secret: string): void {
  const ask = placeAsk;
  placeAsk = null;
  if (!ask) return;
  const p = ask.then((perm) =>
    perm === "granted" ? subscribeOrderPush(id, secret) : perm === "denied" ? ("denied" as const) : ("dismissed" as const),
  );
  afterPlace.set(id, p);
  void p.finally(() => afterPlace.delete(id));
}

/** This order's Place order prompt (or its subscription) is still going. */
export function pendingPlacePush(id: string): Promise<PushResult> | null {
  return afterPlace.get(id) ?? null;
}

export function isPushOn(id: string): boolean {
  return readPushIds().includes(id);
}

const autoTried = new Set<string>();

/** Permission already granted: subscribe this device's new active orders too (once per page view each). */
export async function autoSubscribe(orders: readonly { id: string; secret: string }[]) {
  if (pushSupport() !== "ok" || Notification.permission !== "granted") return;
  const on = new Set(readPushIds());
  for (const o of orders) {
    if (on.has(o.id) || autoTried.has(o.id)) continue;
    autoTried.add(o.id);
    const r = await subscribeOrderPush(o.id, o.secret);
    if (r === "local" || r === "unsupported") return; // no worker here: nothing more to try
  }
}

/**
 * Log out: this browser stops getting order pushes. Unsubscribing makes the
 * server's next push for any of this phone's orders fail (gone), so the
 * restaurant's updates no longer reach a phone that forgot its customer.
 */
export async function stopPushOnThisPhone(): Promise<void> {
  if (pushSupport() !== "ok") return;
  try {
    const reg = await getSwRegistration(3000);
    const sub = await reg?.pushManager.getSubscription();
    await sub?.unsubscribe();
  } catch {
    // Nothing to stop / blocked: the order list is already gone from this phone.
  }
}
