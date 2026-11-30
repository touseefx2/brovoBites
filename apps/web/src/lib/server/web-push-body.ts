/**
 * POST /api/public/web-push/subscribe body → typed value (pure; tested in
 * web-push-body.test.ts). The endpoint must belong to a known browser push
 * service: the server later POSTs to it, so an arbitrary URL is never accepted.
 */
import { parseWebOrderKeyBody, type BodyResult } from "./web-order-body";

/** What is stored per browser in webOrderPush/{id}.subs (web-push's PushSubscription). */
export interface StoredPushSubscription {
  endpoint: string;
  keys: { p256dh: string; auth: string };
  expirationTime?: number;
}

/**
 * Push services of the browsers people use: Chrome / Android / Samsung / Opera /
 * Edge-on-Android (FCM), Firefox (Mozilla), Safari + iPhone home-screen apps
 * (Apple), Edge on Windows (WNS).
 */
const PUSH_HOST_SUFFIXES = [".googleapis.com", ".mozilla.com", ".push.apple.com", ".notify.windows.com"];
const ENDPOINT_MAX = 1024;
const B64URL = /^[A-Za-z0-9_-]+={0,2}$/;

export function isAllowedPushEndpoint(raw: unknown): raw is string {
  if (typeof raw !== "string" || raw.length > ENDPOINT_MAX) return false;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return false;
  }
  if (u.protocol !== "https:" || u.port || u.username || u.password) return false;
  const host = u.hostname.toLowerCase();
  return PUSH_HOST_SUFFIXES.some((s) => host.endsWith(s) && host.length > s.length);
}

const key = (v: unknown, min: number, max: number): v is string =>
  typeof v === "string" && v.length >= min && v.length <= max && B64URL.test(v);

export function parseWebPushSubscribeBody(
  raw: unknown,
): BodyResult<{ id: string; secret: string; subscription: StoredPushSubscription }> {
  const ids = parseWebOrderKeyBody(raw);
  if (!ids.ok) return ids;
  const sub = (raw as Record<string, unknown>).subscription as Record<string, unknown> | null | undefined;
  if (!sub || typeof sub !== "object" || Array.isArray(sub)) return { ok: false, field: "subscription" };
  if (!isAllowedPushEndpoint(sub.endpoint)) return { ok: false, field: "endpoint" };
  const keys = sub.keys as Record<string, unknown> | null | undefined;
  // p256dh = 65-byte P-256 point (87 chars base64url), auth = 16 bytes (22 chars).
  if (!keys || typeof keys !== "object" || !key(keys.p256dh, 80, 100) || !key(keys.auth, 16, 32)) {
    return { ok: false, field: "keys" };
  }
  const exp = sub.expirationTime;
  if (exp != null && (typeof exp !== "number" || !Number.isFinite(exp) || exp < 0)) {
    return { ok: false, field: "expirationTime" };
  }
  return {
    ok: true,
    value: {
      ...ids.value,
      subscription: {
        endpoint: sub.endpoint,
        keys: { p256dh: keys.p256dh, auth: keys.auth },
        ...(typeof exp === "number" ? { expirationTime: exp } : {}),
      },
    },
  };
}

/** Browsers kept per order (a customer may tap "Notify me" on a phone and a laptop). */
export const WEB_PUSH_MAX_SUBS = 5;

/** One saved browser: the subscription + when it was saved (ms). */
export type SavedPushSubscription = StoredPushSubscription & { at: number };

/** Read back from Firestore: only well-formed entries survive. */
export function readSavedSubscriptions(raw: unknown): SavedPushSubscription[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter(
    (s): s is SavedPushSubscription =>
      !!s &&
      typeof s === "object" &&
      typeof (s as SavedPushSubscription).endpoint === "string" &&
      typeof (s as SavedPushSubscription).keys?.p256dh === "string" &&
      typeof (s as SavedPushSubscription).keys?.auth === "string",
  );
}

/**
 * Add (or refresh) one browser: the same endpoint is replaced, never doubled;
 * past WEB_PUSH_MAX_SUBS the oldest go.
 */
export function mergePushSubscription(
  existing: readonly SavedPushSubscription[],
  sub: StoredPushSubscription,
  now: number,
): SavedPushSubscription[] {
  const rest = existing.filter((s) => s.endpoint !== sub.endpoint);
  return [...rest, { ...sub, at: now }].sort((a, b) => (Number(a.at) || 0) - (Number(b.at) || 0)).slice(-WEB_PUSH_MAX_SUBS);
}

/** The push service says this subscription is gone for good (unsubscribed / expired). */
export const isGonePushStatus = (statusCode: unknown) => statusCode === 404 || statusCode === 410;
