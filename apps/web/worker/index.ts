/**
 * Custom service-worker code: next-pwa (customWorkerSrc "worker") builds this
 * file into public/worker-<hash>.js and importScripts() it from sw.js, in both
 * the staff and the customer build.
 *
 * Web-order push (lib/server/web-push.ts sends it): show the notification; a
 * tap opens the order's status page, or focuses a tab already on it.
 *
 * Standalone on purpose: no app imports. The project's TS lib is "dom", so the
 * few service-worker types used here are declared below.
 */
export {};

interface PushMessageDataLike {
  json(): unknown;
  text(): string;
}
interface ExtendableEventLike extends Event {
  waitUntil(p: Promise<unknown>): void;
}
interface PushEventLike extends ExtendableEventLike {
  readonly data: PushMessageDataLike | null;
}
interface NotificationEventLike extends ExtendableEventLike {
  readonly notification: Notification;
}
interface WindowClientLike {
  readonly url: string;
  focus(): Promise<unknown>;
  navigate?(url: string): Promise<unknown>;
}
interface ServiceWorkerScopeLike {
  readonly registration: ServiceWorkerRegistration;
  readonly location: Location;
  readonly clients: {
    matchAll(o: { type: "window"; includeUncontrolled: boolean }): Promise<readonly WindowClientLike[]>;
    openWindow(url: string): Promise<unknown>;
  };
  addEventListener(type: "push", fn: (e: PushEventLike) => void): void;
  addEventListener(type: "notificationclick", fn: (e: NotificationEventLike) => void): void;
}

declare const self: ServiceWorkerScopeLike;

const ICON = "/icon-192.png";
// Android draws the badge as a white silhouette: the round logo (transparent
// corners) gives a circle; the square app icon would be a plain white square.
const BADGE = "/logo.png";
const FALLBACK_URL = "/orders";

const text = (v: unknown, max: number) => (typeof v === "string" ? v.slice(0, max) : "");

/** Only a path on this site ("/orders/…"): a push can never send the tap elsewhere. */
function safePath(v: unknown): string {
  const s = text(v, 300);
  return s.startsWith("/") && !s.startsWith("//") && !s.includes("\\") ? s : FALLBACK_URL;
}

self.addEventListener("push", (event) => {
  let data: Record<string, unknown> = {};
  try {
    const parsed = event.data?.json();
    if (parsed && typeof parsed === "object") data = parsed as Record<string, unknown>;
  } catch {
    data = { title: event.data?.text() ?? "" };
  }
  const title = text(data.title, 120) || "Brovo Bites";
  const tag = text(data.tag, 80) || undefined;
  const options: NotificationOptions & { renotify?: boolean; vibrate?: number[] } = {
    body: text(data.body, 240),
    icon: ICON,
    badge: BADGE,
    data: { url: safePath(data.url) },
    ...(tag ? { tag, renotify: true } : {}),
    vibrate: [200, 100, 200],
  };
  event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const path = safePath((event.notification.data as { url?: unknown } | null)?.url);
  const target = new URL(path, self.location.origin).href;
  event.waitUntil(
    (async () => {
      const wins = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      const same = wins.find((w) => w.url === target || w.url.split(/[?#]/)[0] === target);
      if (same) {
        await same.focus();
        return;
      }
      await self.clients.openWindow(target);
    })(),
  );
});
