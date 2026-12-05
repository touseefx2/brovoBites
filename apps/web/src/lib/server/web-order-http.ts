/**
 * Request guards shared by the public web-order routes: JSON + size, same
 * origin, caller IP, and a per-instance rate bucket. No Firebase, no Next —
 * unit-tested in web-order-http.test.ts.
 */
import { createHmac } from "node:crypto";
import { WEB_ORDER_MAX_BODY_BYTES } from "./web-order-body";

type HeaderSource = Pick<Headers, "get">;

const firstValue = (v: string | null) => (v ?? "").split(",")[0]!.trim();

/**
 * The page that sent the request must be this site. Browsers always send
 * Origin on a POST fetch; a missing / "null" one is a script or a sandboxed
 * frame → refused. Host comes from the proxy first (Vercel sets x-forwarded-host).
 */
export function isSameOrigin(headers: HeaderSource): boolean {
  const origin = headers.get("origin");
  if (!origin || origin === "null") return false;
  const host = (firstValue(headers.get("x-forwarded-host")) || firstValue(headers.get("host"))).toLowerCase();
  if (!host) return false;
  try {
    return new URL(origin).host.toLowerCase() === host;
  } catch {
    return false;
  }
}

/** The caller's IP as the proxy saw it ("" when unknown). */
export function clientIp(headers: HeaderSource): string {
  return firstValue(headers.get("x-forwarded-for")) || firstValue(headers.get("x-real-ip"));
}

/** Expand an IPv6 address to its 8 groups (null when it isn't one). */
function ipv6Groups(ip: string): string[] | null {
  const halves = ip.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const missing = 8 - head.length - tail.length;
  if (halves.length === 1 ? missing !== 0 : missing < 1) return null;
  const groups = [...head, ...Array<string>(halves.length === 2 ? missing : 0).fill("0"), ...tail];
  return groups.every((g) => /^[0-9a-f]{1,4}$/.test(g)) ? groups.map((g) => g.replace(/^0+(?=.)/, "")) : null;
}

/**
 * What the rate limits count by. IPv4 as is; IPv6 by its /64 — one phone or
 * home gets a whole /64 and can hop addresses inside it at will.
 */
export function ipRateKey(rawIp: string): string {
  let ip = rawIp.trim().toLowerCase().replace(/^\[|\](:\d+)?$/g, "");
  const v4 = /^(?:::ffff:)?(\d{1,3}(?:\.\d{1,3}){3})(?::\d+)?$/.exec(ip);
  if (v4) return v4[1]!;
  ip = ip.replace(/%.*$/, "");
  const groups = ipv6Groups(ip);
  return groups ? `${groups.slice(0, 4).join(":")}::/64` : ip || "unknown";
}

/** This machine itself (127.x / ::1) or no address — what a local dev / e2e server sees. */
export function isLoopbackIp(rawIp: string): boolean {
  const ip = rawIp.trim().toLowerCase().replace(/^\[|\](:\d+)?$/g, "");
  if (!ip || ip === "localhost" || ip === "::1" || ip === "0:0:0:0:0:0:0:1") return true;
  return /^(?:::ffff:)?127\.\d{1,3}\.\d{1,3}\.\d{1,3}(?::\d+)?$/.test(ip);
}

/**
 * Whether a caller's connection is counted at all: not when there is no
 * address, nor for a local server (e2e places many orders from this machine;
 * on Vercel the address is always the caller's).
 */
export function isCountedConnection(rawIp: string, onVercel = Boolean(process.env.VERCEL)): boolean {
  return Boolean(rawIp.trim()) && (onVercel || !isLoopbackIp(rawIp));
}

/**
 * What the per-connection order limits count by, stored on each web order as
 * `ipHash`: an HMAC of ipRateKey (IPv4, or IPv6 /64) keyed with a server-only
 * secret (serverState/webOrderIpKey, see web-order-ip-key.ts), never the
 * address itself. Keyed, so a stored hash can't be turned back into the IP by
 * hashing every possible address. null = not counted (isCountedConnection).
 */
export function connectionHash(rawIp: string, key: string, onVercel = Boolean(process.env.VERCEL)): string | null {
  if (!isCountedConnection(rawIp, onVercel)) return null;
  if (key.length < 16) throw new Error("connectionHash: missing secret key");
  return createHmac("sha256", key).update(ipRateKey(rawIp)).digest("hex").slice(0, 32);
}

/**
 * Token bucket per key, in this server instance's memory: a quick brake on
 * bursts before any Firestore read. Not shared between instances — the
 * branch cap (orders waiting) is the real limit on orders.
 */
export class TokenBucket {
  private readonly buckets = new Map<string, { tokens: number; at: number }>();

  constructor(
    private readonly capacity: number,
    private readonly refillPerMs: number,
    private readonly maxKeys = 5000,
  ) {}

  /** Takes `cost` tokens (a request that costs more reads pays more). */
  take(key: string, now: number = Date.now(), cost = 1): boolean {
    if (this.buckets.size >= this.maxKeys) this.prune(now);
    const b = this.buckets.get(key);
    const tokens = b ? Math.min(this.capacity, b.tokens + (now - b.at) * this.refillPerMs) : this.capacity;
    const need = Math.min(this.capacity, Math.max(1, cost));
    if (tokens < need) {
      this.buckets.set(key, { tokens, at: now });
      return false;
    }
    this.buckets.set(key, { tokens: tokens - need, at: now });
    return true;
  }

  /** Drop full buckets (they behave like new ones); if still too many, the oldest. */
  prune(now: number = Date.now()): void {
    for (const [k, b] of this.buckets) {
      if (b.tokens + (now - b.at) * this.refillPerMs >= this.capacity) this.buckets.delete(k);
    }
    if (this.buckets.size < this.maxKeys) return;
    const drop = [...this.buckets].sort((a, b) => a[1].at - b[1].at).slice(0, this.buckets.size - this.maxKeys + 1);
    for (const [k] of drop) this.buckets.delete(k);
  }

  get size(): number {
    return this.buckets.size;
  }
}

/**
 * Anti-bot brake only: ~300 requests a minute per IP, shared by placing and
 * looking up orders. Real customers never get near it, even many phones behind
 * one mobile-carrier IP polling their status pages; a script flooding the API
 * (burning Firestore reads) does.
 */
export const webOrderIpBucket = new TokenBucket(300, 300 / 60_000);

/**
 * JSON body, at most `maxBytes` (default WEB_ORDER_MAX_BODY_BYTES). The text is
 * read and measured before parsing, so a huge body is never parsed.
 */
export async function readJsonBody(
  req: Request,
  maxBytes: number = WEB_ORDER_MAX_BODY_BYTES,
): Promise<{ ok: true; value: unknown } | { ok: false; status: 400 | 413 | 415 }> {
  const type = (req.headers.get("content-type") ?? "").toLowerCase();
  if (!/^application\/json\s*(;|$)/.test(type)) return { ok: false, status: 415 };
  const declared = Number(req.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) return { ok: false, status: 413 };
  let text: string;
  try {
    text = await req.text();
  } catch {
    return { ok: false, status: 400 };
  }
  if (new TextEncoder().encode(text).length > maxBytes) return { ok: false, status: 413 };
  try {
    return { ok: true, value: JSON.parse(text) as unknown };
  } catch {
    return { ok: false, status: 400 };
  }
}

/** Every web-order answer: JSON, never cached (by the CDN, the browser or the service worker). */
export function noStoreJson(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

/**
 * The cheap checks both routes run before anything else: JSON body within the
 * size limit, then same origin. Returns the parsed JSON, or the refusal.
 */
export async function readWebOrderRequest(
  req: Request,
  maxBytes?: number,
): Promise<{ ok: true; value: unknown } | { ok: false; response: Response }> {
  const body = await readJsonBody(req, maxBytes);
  if (!body.ok) return { ok: false, response: noStoreJson({ ok: false, code: "invalid" }, body.status) };
  if (!isSameOrigin(req.headers)) return { ok: false, response: noStoreJson({ ok: false, code: "invalid" }, 403) };
  return body;
}
