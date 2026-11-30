/**
 * Web-order push: the notification text, and the subscribe body.
 * Run: (cd apps/web && npx tsx --test src/lib/server/web-push-payload.test.ts)
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  WEB_PUSH_MAX_SUBS,
  isAllowedPushEndpoint,
  isGonePushStatus,
  mergePushSubscription,
  parseWebPushSubscribeBody,
  readSavedSubscriptions,
  type SavedPushSubscription,
} from "./web-push-body";
import { shopClockTime, webOrderPushPayload, webOrderPushTitle } from "./web-push-payload";

const ID = "abcdEFGH-1234-5678";
const SECRET = "s".repeat(40);
// 16:40 UTC = 9:40 PM in Pakistan (UTC+5).
const READY_AT = "2026-11-30T16:40:00.000Z";

describe("push text", () => {
  it("shop clock time is Pakistan time", () => {
    assert.equal(shopClockTime(READY_AT), "9:40 PM");
    assert.equal(shopClockTime("2026-11-30T19:05:00.000Z"), "12:05 AM");
    assert.equal(shopClockTime("nope"), "");
  });

  it("one short English line per status", () => {
    assert.equal(webOrderPushTitle("confirmed", "pickup", READY_AT), "Order confirmed · ready around 9:40 PM");
    assert.equal(webOrderPushTitle("confirmed", "delivery", null), "Order confirmed");
    assert.equal(webOrderPushTitle("ready", "pickup"), "Your order is ready for pickup");
    assert.equal(webOrderPushTitle("ready", "delivery"), "Your order is ready");
    assert.equal(webOrderPushTitle("out", "delivery"), "Your order is on the way");
    assert.equal(webOrderPushTitle("completed", "pickup"), "Order completed — thank you!");
    assert.equal(webOrderPushTitle("cancelled", "delivery"), "Order cancelled");
  });

  it("nothing to tell while waiting / expired", () => {
    assert.equal(webOrderPushTitle("waiting", "pickup"), null);
    assert.equal(webOrderPushTitle("expired", "pickup"), null);
    assert.equal(webOrderPushPayload({ id: ID, status: "waiting", orderType: "pickup" }), null);
  });

  it("payload: opens the order, one notification per order (tag)", () => {
    assert.deepEqual(
      webOrderPushPayload({ id: ID, status: "confirmed", orderType: "pickup", readyAt: READY_AT, branchName: "Main", orderNumber: 41 }),
      {
        title: "Order confirmed · ready around 9:40 PM",
        body: "Brovo Bites Main · Order #41",
        url: `/orders/${ID}`,
        tag: `wo-${ID}`,
      },
    );
    assert.equal(webOrderPushPayload({ id: ID, status: "out", orderType: "delivery" })!.body, "Brovo Bites");
    assert.equal(
      webOrderPushPayload({ id: ID, status: "out", orderType: "delivery", branchName: "Brovo Bites G-13" })!.body,
      "Brovo Bites G-13",
    );
  });
});

const ENDPOINT = "https://fcm.googleapis.com/fcm/send/abc:def";
const KEYS = { p256dh: `B${"a".repeat(86)}`, auth: "b".repeat(22) };
const subBody = (sub: Record<string, unknown> = {}) => ({
  id: ID,
  secret: SECRET,
  subscription: { endpoint: ENDPOINT, expirationTime: null, keys: KEYS, ...sub },
});

describe("parseWebPushSubscribeBody", () => {
  it("accepts PushSubscription.toJSON()", () => {
    const r = parseWebPushSubscribeBody(subBody());
    assert.ok(r.ok);
    assert.deepEqual(r.value, { id: ID, secret: SECRET, subscription: { endpoint: ENDPOINT, keys: KEYS } });
    const exp = parseWebPushSubscribeBody(subBody({ expirationTime: 1_800_000_000_000 }));
    assert.ok(exp.ok);
    assert.equal(exp.value.subscription.expirationTime, 1_800_000_000_000);
  });

  it("only real push services (the server POSTs there later)", () => {
    for (const ok of [
      "https://fcm.googleapis.com/fcm/send/x",
      "https://updates.push.services.mozilla.com/wpush/v2/x",
      "https://web.push.apple.com/QGx",
      "https://wns2-par02p.notify.windows.com/w/?token=x",
    ]) {
      assert.equal(isAllowedPushEndpoint(ok), true, ok);
    }
    for (const bad of [
      "http://fcm.googleapis.com/fcm/send/x",
      "https://evil.example.com/googleapis.com",
      "https://googleapis.com.evil.example/x",
      "https://fcm.googleapis.com:8443/x",
      "https://user:pw@fcm.googleapis.com/x",
      "https://169.254.169.254/latest",
      "https://localhost/x",
      `https://fcm.googleapis.com/${"x".repeat(1100)}`,
      "not a url",
      42,
    ]) {
      assert.equal(isAllowedPushEndpoint(bad), false, String(bad));
    }
  });

  it("refuses bad keys, ids and shapes", () => {
    const field = (b: unknown) => {
      const r = parseWebPushSubscribeBody(b);
      return r.ok ? "ok" : r.field;
    };
    assert.equal(field(subBody({ endpoint: "https://evil.example/x" })), "endpoint");
    assert.equal(field(subBody({ keys: { p256dh: "short", auth: KEYS.auth } })), "keys");
    assert.equal(field(subBody({ keys: { p256dh: KEYS.p256dh, auth: "a/b+c".repeat(5) } })), "keys");
    assert.equal(field(subBody({ keys: null })), "keys");
    assert.equal(field(subBody({ expirationTime: "soon" })), "expirationTime");
    assert.equal(field({ ...subBody(), subscription: "x" }), "subscription");
    assert.equal(field({ ...subBody(), id: "../x" }), "id");
    assert.equal(field({ ...subBody(), secret: "short" }), "secret");
  });
});

describe("saved subscriptions", () => {
  const sub = (n: number, at: number): SavedPushSubscription => ({
    endpoint: `https://fcm.googleapis.com/fcm/send/${n}`,
    keys: KEYS,
    at,
  });

  it("the same browser is replaced, never doubled", () => {
    const merged = mergePushSubscription([sub(1, 10), sub(2, 20)], { endpoint: sub(1, 0).endpoint, keys: KEYS }, 30);
    assert.deepEqual(
      merged.map((s) => [s.endpoint.slice(-1), s.at]),
      [
        ["2", 20],
        ["1", 30],
      ],
    );
  });

  it(`keeps the newest ${WEB_PUSH_MAX_SUBS}`, () => {
    let subs: SavedPushSubscription[] = [];
    for (let i = 1; i <= 7; i++) subs = mergePushSubscription(subs, sub(i, 0), i);
    assert.equal(subs.length, WEB_PUSH_MAX_SUBS);
    assert.deepEqual(
      subs.map((s) => s.at),
      [3, 4, 5, 6, 7],
    );
  });

  it("reads back only well-formed entries", () => {
    assert.deepEqual(readSavedSubscriptions(undefined), []);
    assert.equal(readSavedSubscriptions([sub(1, 1), { endpoint: "x" }, null, "y"]).length, 1);
  });

  it("404 / 410 = gone for good; anything else is kept", () => {
    assert.equal(isGonePushStatus(404), true);
    assert.equal(isGonePushStatus(410), true);
    assert.equal(isGonePushStatus(429), false);
    assert.equal(isGonePushStatus(500), false);
    assert.equal(isGonePushStatus(undefined), false);
  });
});
