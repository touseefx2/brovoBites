/**
 * Web-order request bodies and guards (pure parts of the public routes).
 * Run: (cd apps/web && npx tsx --test src/lib/server/web-order-body.test.ts)
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { WEB_ORDER_LIMITS } from "@bravobites/domain";
import {
  WEB_ORDER_LOOKUP_MAX,
  WEB_ORDER_MAX_BODY_BYTES,
  parseLookupWebOrdersBody,
  parsePlaceWebOrderBody,
} from "./web-order-body";
import { TokenBucket, clientIp, ipRateKey, isSameOrigin, readJsonBody } from "./web-order-http";

const SECRET = "a".repeat(32);
const ID = "abcdEFGH-1234-5678";

function body(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    requestId: ID,
    secret: SECRET,
    branchId: "main",
    orderType: "delivery",
    name: "Ali Khan",
    phone: "0300 1234567",
    address: "House 1, Street 2, G-13/1",
    location: { lat: 33.6514, lng: 72.9771, accuracyM: 20 },
    note: "Ring the bell",
    lines: [{ productId: "p1", qty: 2 }, { productId: "p2", variationId: "large", qty: 1, note: "Dip: garlic" }],
    expectedTotal: 1500,
    ...over,
  };
}

const fieldOf = (r: ReturnType<typeof parsePlaceWebOrderBody>) => (r.ok ? "ok" : r.field);

describe("parsePlaceWebOrderBody", () => {
  it("accepts a full delivery order and ignores unknown keys", () => {
    const r = parsePlaceWebOrderBody(body({ extra: { deep: true }, website: "" }));
    assert.ok(r.ok);
    assert.equal(r.value.requestId, ID);
    assert.deepEqual(r.value.location, { lat: 33.6514, lng: 72.9771, accuracyM: 20 });
    assert.deepEqual(r.value.lines[1], { productId: "p2", variationId: "large", qty: 1, note: "Dip: garlic" });
    assert.equal("extra" in r.value, false);
  });

  it("drops address and location for pickup", () => {
    const r = parsePlaceWebOrderBody(body({ orderType: "pickup" }));
    assert.ok(r.ok);
    assert.equal(r.value.address, "");
    assert.equal(r.value.location, null);
  });

  it("treats missing / null optional fields as empty", () => {
    const r = parsePlaceWebOrderBody(body({ address: null, note: undefined, location: null }));
    assert.ok(r.ok);
    assert.equal(r.value.note, "");
    assert.equal(r.value.location, null);
  });

  it("refuses bad ids and secrets", () => {
    assert.equal(fieldOf(parsePlaceWebOrderBody(body({ requestId: "short" }))), "requestId");
    assert.equal(fieldOf(parsePlaceWebOrderBody(body({ requestId: "a/b".repeat(8) }))), "requestId");
    assert.equal(fieldOf(parsePlaceWebOrderBody(body({ secret: "x".repeat(31) }))), "secret");
    assert.equal(fieldOf(parsePlaceWebOrderBody(body({ secret: "x".repeat(129) }))), "secret");
    assert.equal(fieldOf(parsePlaceWebOrderBody(body({ secret: `${"x".repeat(31)}!` }))), "secret");
    assert.equal(fieldOf(parsePlaceWebOrderBody(body({ branchId: "../main" }))), "branchId");
    assert.equal(fieldOf(parsePlaceWebOrderBody(body({ orderType: "dinein" }))), "type");
  });

  it("refuses bad lines", () => {
    const lines = (l: unknown) => fieldOf(parsePlaceWebOrderBody(body({ lines: l })));
    assert.equal(lines([]), "lines");
    assert.equal(lines("p1"), "lines");
    assert.equal(lines([{ productId: "p1", qty: 0 }]), "lines");
    assert.equal(lines([{ productId: "p1", qty: 21 }]), "lines");
    assert.equal(lines([{ productId: "p1", qty: 1.5 }]), "lines");
    assert.equal(lines([{ productId: "p1", qty: "2" }]), "lines");
    assert.equal(lines([{ productId: "p/1", qty: 1 }]), "lines");
    assert.equal(lines([{ productId: "p1", variationId: 7, qty: 1 }]), "lines");
    assert.equal(lines([{ productId: "p1", qty: 1, note: "x".repeat(1000) }]), "lines");
    const many = Array.from({ length: WEB_ORDER_LIMITS.maxLines + 1 }, () => ({ productId: "p1", qty: 1 }));
    assert.equal(lines(many), "lines");
    assert.equal(lines(many.slice(1)), "ok");
  });

  it("caps raw strings and checks numbers", () => {
    assert.equal(fieldOf(parsePlaceWebOrderBody(body({ name: "a".repeat(500) }))), "name");
    assert.equal(fieldOf(parsePlaceWebOrderBody(body({ phone: 3001234567 }))), "phone");
    assert.equal(fieldOf(parsePlaceWebOrderBody(body({ address: "x".repeat(2000) }))), "address");
    assert.equal(fieldOf(parsePlaceWebOrderBody(body({ note: ["x"] }))), "note");
    assert.equal(fieldOf(parsePlaceWebOrderBody(body({ expectedTotal: "1500" }))), "expectedTotal");
    assert.equal(fieldOf(parsePlaceWebOrderBody(body({ expectedTotal: Number.NaN }))), "expectedTotal");
  });

  it("checks the location", () => {
    const loc = (l: unknown) => fieldOf(parsePlaceWebOrderBody(body({ location: l })));
    assert.equal(loc({ lat: 91, lng: 72, accuracyM: 10 }), "location");
    assert.equal(loc({ lat: 0, lng: 0, accuracyM: 10 }), "location");
    assert.equal(loc({ lat: "33", lng: 72, accuracyM: 10 }), "location");
    assert.equal(loc({ lat: 33, lng: 72 }), "location");
    assert.equal(loc({ lat: 33, lng: 72, accuracyM: -1 }), "location");
    assert.equal(loc({ lat: 33, lng: 72, accuracyM: 5000 }), "ok");
  });

  it("refuses a filled honeypot without naming it", () => {
    const r = parsePlaceWebOrderBody(body({ website: "http://spam" }));
    assert.equal(r.ok, false);
    assert.equal(r.ok ? "" : r.field, undefined);
  });

  it("refuses non-objects", () => {
    for (const raw of [null, "x", 1, [body()]]) assert.equal(parsePlaceWebOrderBody(raw).ok, false);
  });
});

describe("parseLookupWebOrdersBody", () => {
  it("accepts valid pairs and drops duplicates", () => {
    const r = parseLookupWebOrdersBody({ orders: [{ id: ID, secret: SECRET }, { id: ID, secret: SECRET }] });
    assert.ok(r.ok);
    assert.deepEqual(r.value, [{ id: ID, secret: SECRET }]);
  });

  it("accepts an empty list", () => {
    const r = parseLookupWebOrdersBody({ orders: [] });
    assert.ok(r.ok);
    assert.equal(r.value.length, 0);
  });

  it("refuses too many, bad ids or bad secrets", () => {
    const many = Array.from({ length: WEB_ORDER_LOOKUP_MAX + 1 }, (_, i) => ({
      id: `${ID}-${String(i).padStart(2, "0")}`,
      secret: SECRET,
    }));
    assert.equal(parseLookupWebOrdersBody({ orders: many }).ok, false);
    assert.equal(parseLookupWebOrdersBody({ orders: many.slice(1) }).ok, true);
    assert.equal(parseLookupWebOrdersBody({ orders: [{ id: "x", secret: SECRET }] }).ok, false);
    assert.equal(parseLookupWebOrdersBody({ orders: [{ id: ID, secret: "short" }] }).ok, false);
    assert.equal(parseLookupWebOrdersBody({ orders: "x" }).ok, false);
    assert.equal(parseLookupWebOrdersBody(null).ok, false);
  });
});

const headers = (h: Record<string, string>) => new Headers(h);

describe("isSameOrigin", () => {
  it("matches Origin's host with the forwarded host, then Host", () => {
    assert.equal(isSameOrigin(headers({ origin: "https://brovobites.com", host: "brovobites.com" })), true);
    assert.equal(
      isSameOrigin(headers({ origin: "https://brovobites.com", "x-forwarded-host": "brovobites.com", host: "internal" })),
      true,
    );
    assert.equal(isSameOrigin(headers({ origin: "http://localhost:3001", host: "localhost:3001" })), true);
    assert.equal(isSameOrigin(headers({ origin: "http://localhost:3000", host: "localhost:3001" })), false);
    assert.equal(isSameOrigin(headers({ origin: "https://evil.example", host: "brovobites.com" })), false);
  });

  it("refuses a missing or null Origin", () => {
    assert.equal(isSameOrigin(headers({ host: "brovobites.com" })), false);
    assert.equal(isSameOrigin(headers({ origin: "null", host: "brovobites.com" })), false);
    assert.equal(isSameOrigin(headers({ origin: "not a url", host: "brovobites.com" })), false);
  });
});

describe("clientIp / ipRateKey", () => {
  it("takes the first forwarded address", () => {
    assert.equal(clientIp(headers({ "x-forwarded-for": "1.2.3.4, 10.0.0.1" })), "1.2.3.4");
    assert.equal(clientIp(headers({ "x-real-ip": "5.6.7.8" })), "5.6.7.8");
    assert.equal(clientIp(headers({})), "");
  });

  it("keys IPv4 as is and IPv6 by its /64", () => {
    assert.equal(ipRateKey("1.2.3.4"), "1.2.3.4");
    assert.equal(ipRateKey("::ffff:1.2.3.4"), "1.2.3.4");
    assert.equal(ipRateKey("1.2.3.4:5678"), "1.2.3.4");
    assert.equal(ipRateKey("2001:db8:aa:bb:1:2:3:4"), "2001:db8:aa:bb::/64");
    assert.equal(ipRateKey("2001:DB8:AA:BB::9"), "2001:db8:aa:bb::/64");
    assert.equal(ipRateKey("2001:0db8:00aa:00bb:ffff::1"), "2001:db8:aa:bb::/64");
    assert.equal(ipRateKey("[2001:db8:aa:bb::1]:443"), "2001:db8:aa:bb::/64");
    assert.equal(ipRateKey("2001:db8::1"), "2001:db8:0:0::/64");
    assert.equal(ipRateKey(""), "unknown");
  });
});

describe("TokenBucket", () => {
  it("allows a burst up to capacity, then refills over time", () => {
    const b = new TokenBucket(3, 3 / 60_000);
    assert.deepEqual([b.take("k", 0), b.take("k", 0), b.take("k", 0), b.take("k", 0)], [true, true, true, false]);
    assert.equal(b.take("other", 0), true);
    assert.equal(b.take("k", 19_000), false);
    assert.equal(b.take("k", 20_000), true);
  });

  it("a costlier request takes more tokens", () => {
    const b = new TokenBucket(5, 5 / 60_000);
    assert.equal(b.take("k", 0, 4), true);
    assert.equal(b.take("k", 0, 2), false);
    assert.equal(b.take("k", 0, 1), true);
  });

  it("prunes keys and never grows past its limit", () => {
    const b = new TokenBucket(2, 2 / 60_000, 10);
    for (let i = 0; i < 50; i++) b.take(`ip${i}`, i);
    assert.ok(b.size <= 10);
    b.prune(10 * 60_000);
    assert.equal(b.size, 0);
  });
});

describe("readJsonBody", () => {
  const req = (text: string, type = "application/json") =>
    new Request("https://x/api", { method: "POST", headers: { "content-type": type }, body: text });

  it("parses JSON within the limit", async () => {
    assert.deepEqual(await readJsonBody(req('{"a":1}', "application/json; charset=utf-8")), { ok: true, value: { a: 1 } });
  });

  it("refuses other content types, broken JSON and big bodies", async () => {
    assert.deepEqual(await readJsonBody(req("{}", "text/plain")), { ok: false, status: 415 });
    assert.deepEqual(await readJsonBody(req("{oops")), { ok: false, status: 400 });
    const big = JSON.stringify({ pad: "x".repeat(WEB_ORDER_MAX_BODY_BYTES) });
    assert.deepEqual(await readJsonBody(req(big)), { ok: false, status: 413 });
  });
});
