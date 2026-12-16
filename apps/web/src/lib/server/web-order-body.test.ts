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
  WEB_ORDER_MAX_LINE_PICKS,
  WEB_ORDER_MAX_PRODUCT_IDS,
  WEB_ORDER_PLACE_MAX_BODY_BYTES,
  parseLookupWebOrdersBody,
  parsePlaceWebOrderBody,
  webOrderProductIds,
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
    assert.deepEqual(r.value.lines[1], { productId: "p2", variationId: "large", qty: 1, note: "Dip: garlic" });
    assert.equal("extra" in r.value, false);
  });

  it("drops the address for pickup", () => {
    const r = parsePlaceWebOrderBody(body({ orderType: "pickup" }));
    assert.ok(r.ok);
    assert.equal(r.value.address, "");
  });

  it("payBy: EasyPaisa only when sent as such; missing or unknown → cash, never refused", () => {
    const payBy = (v: unknown) => {
      const r = parsePlaceWebOrderBody(body({ payBy: v }));
      assert.ok(r.ok);
      return r.value.payBy;
    };
    assert.equal(payBy("easypaisa"), "easypaisa");
    for (const v of ["cash", undefined, null, "jazzcash", 5, {}]) assert.equal(payBy(v), "cash");
  });

  it("treats missing / null optional fields as empty", () => {
    const r = parsePlaceWebOrderBody(body({ address: null, note: undefined }));
    assert.ok(r.ok);
    assert.equal(r.value.note, "");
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
    assert.equal(lines([{ productId: "p1", qty: WEB_ORDER_LIMITS.maxQty + 1 }]), "lines");
    assert.equal(lines([{ productId: "p1", qty: 1.5 }]), "lines");
    assert.equal(lines([{ productId: "p1", qty: "2" }]), "lines");
    assert.equal(lines([{ productId: "p/1", qty: 1 }]), "lines");
    assert.equal(lines([{ productId: "p1", variationId: 7, qty: 1 }]), "lines");
    assert.equal(lines([{ productId: "p1", qty: 1, note: "x".repeat(1000) }]), "lines");
    const many = Array.from({ length: WEB_ORDER_LIMITS.maxLines + 1 }, () => ({ productId: "p1", qty: 1 }));
    assert.equal(lines(many), "lines");
    assert.equal(lines(many.slice(1)), "ok");
  });

  it("reads deal picks and refuses malformed ones", () => {
    const one = (picks: unknown) => parsePlaceWebOrderBody(body({ lines: [{ productId: "deal", qty: 1, picks }] }));
    const ok = one([{ part: 1, productId: "fizz", qty: 1 }, { part: 2, productId: "soft", variationId: "1l", qty: 2 }]);
    assert.ok(ok.ok);
    if (ok.ok) {
      assert.deepEqual(ok.value.lines[0].picks, [
        { part: 1, productId: "fizz", qty: 1 },
        { part: 2, productId: "soft", variationId: "1l", qty: 2 },
      ]);
    }
    // None / null / empty: an older page — no picks.
    for (const none of [undefined, null, []]) {
      const r = one(none);
      assert.ok(r.ok);
      if (r.ok) assert.equal("picks" in r.value.lines[0], false);
    }
    const bad = (picks: unknown) => fieldOf(one(picks));
    assert.equal(bad("fizz"), "lines");
    assert.equal(bad([null]), "lines");
    assert.equal(bad([{ part: -1, productId: "fizz", qty: 1 }]), "lines");
    assert.equal(bad([{ part: 1.5, productId: "fizz", qty: 1 }]), "lines");
    assert.equal(bad([{ part: "1", productId: "fizz", qty: 1 }]), "lines");
    assert.equal(bad([{ part: 1, productId: "fi/zz", qty: 1 }]), "lines");
    assert.equal(bad([{ part: 1, productId: "x".repeat(65), qty: 1 }]), "lines");
    assert.equal(bad([{ part: 1, productId: "fizz", variationId: 3, qty: 1 }]), "lines");
    assert.equal(bad([{ part: 1, productId: "fizz", qty: 0 }]), "lines");
    assert.equal(bad([{ part: 1, productId: "fizz", qty: WEB_ORDER_LIMITS.maxQty + 1 }]), "lines");
    assert.equal(bad(Array.from({ length: WEB_ORDER_MAX_LINE_PICKS + 1 }, () => ({ part: 1, productId: "fizz", qty: 1 }))), "lines");
  });

  it("caps raw strings and checks numbers", () => {
    assert.equal(fieldOf(parsePlaceWebOrderBody(body({ name: "a".repeat(500) }))), "name");
    assert.equal(fieldOf(parsePlaceWebOrderBody(body({ phone: 3001234567 }))), "phone");
    assert.equal(fieldOf(parsePlaceWebOrderBody(body({ address: "x".repeat(2000) }))), "address");
    assert.equal(fieldOf(parsePlaceWebOrderBody(body({ note: ["x"] }))), "note");
    assert.equal(fieldOf(parsePlaceWebOrderBody(body({ expectedTotal: "1500" }))), "expectedTotal");
    assert.equal(fieldOf(parsePlaceWebOrderBody(body({ expectedTotal: Number.NaN }))), "expectedTotal");
  });

  it("ignores a location from the browser (no free delivery / distance set by hand)", () => {
    for (const location of [{ lat: 33.6514, lng: 72.9771, accuracyM: 5 }, { lat: 91, lng: 72 }, "x", null]) {
      const r = parsePlaceWebOrderBody(body({ location }));
      assert.ok(r.ok);
      assert.equal("location" in r.value, false);
    }
  });

  it("caps the different products an order names (each is a read)", () => {
    const lines = (n: number, picks = 0) =>
      Array.from({ length: n }, (_, i) => ({
        productId: `p${i}`,
        qty: 1,
        ...(picks ? { picks: Array.from({ length: picks }, (_, j) => ({ part: j, productId: `q${i}-${j}`, qty: 1 })) } : {}),
      }));
    assert.deepEqual(
      webOrderProductIds([{ productId: "a", qty: 1, picks: [{ part: 0, productId: "b", qty: 1 }] }, { productId: "a", qty: 2 }]),
      ["a", "b"],
    );
    assert.equal(fieldOf(parsePlaceWebOrderBody(body({ lines: lines(WEB_ORDER_MAX_PRODUCT_IDS) }))), "ok");
    // 300 lines x 20 made-up picks (~6,300 ids): refused before any read.
    assert.equal(fieldOf(parsePlaceWebOrderBody(body({ lines: lines(WEB_ORDER_LIMITS.maxLines, WEB_ORDER_MAX_LINE_PICKS) }))), "lines");
    // Few lines, each within the pick limit, but too many different products in all.
    const fewLines = Math.ceil((WEB_ORDER_MAX_PRODUCT_IDS + 1) / (WEB_ORDER_MAX_LINE_PICKS + 1));
    assert.ok(fewLines < WEB_ORDER_LIMITS.maxLines);
    assert.equal(fieldOf(parsePlaceWebOrderBody(body({ lines: lines(fewLines, WEB_ORDER_MAX_LINE_PICKS) }))), "lines");
    assert.equal(fieldOf(parsePlaceWebOrderBody(body({ lines: lines(fewLines - 1, WEB_ORDER_MAX_LINE_PICKS) }))), "ok");
    // The same products many times stay one read each.
    const same = Array.from({ length: WEB_ORDER_LIMITS.maxLines }, () => ({ productId: "p1", qty: 1, picks: [{ part: 0, productId: "fizz", qty: 1 }] }));
    assert.equal(fieldOf(parsePlaceWebOrderBody(body({ lines: same }))), "ok");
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

  it("the biggest order the limits allow fits the Place-order size limit (and parses)", async () => {
    const ref = "x".repeat(64);
    // Note text that JSON writes at 6 bytes a character.
    const note = "\u0001".repeat(WEB_ORDER_LIMITS.lineNoteMax * 2);
    const line = {
      productId: ref,
      variationId: ref,
      qty: WEB_ORDER_LIMITS.maxQty,
      note,
      picks: Array.from({ length: WEB_ORDER_MAX_LINE_PICKS }, () => ({ part: 999, productId: ref, variationId: ref, qty: WEB_ORDER_LIMITS.maxQty })),
    };
    const text = JSON.stringify(
      body({
        name: "\u0001".repeat(WEB_ORDER_LIMITS.nameMax * 2),
        address: "\u0001".repeat(WEB_ORDER_LIMITS.addressMax * 2),
        note: "\u0001".repeat(WEB_ORDER_LIMITS.noteMax * 2),
        lines: Array.from({ length: WEB_ORDER_LIMITS.maxLines }, () => line),
      }),
    );
    assert.ok(new TextEncoder().encode(text).length <= WEB_ORDER_PLACE_MAX_BODY_BYTES);
    const read = await readJsonBody(req(text), WEB_ORDER_PLACE_MAX_BODY_BYTES);
    assert.ok(read.ok);
    assert.equal(parsePlaceWebOrderBody(read.ok ? read.value : null).ok, true);
    // An ordinary full basket is past the small routes' 16 KB — the old single limit refused it.
    const plain = JSON.stringify(body({ lines: Array.from({ length: WEB_ORDER_LIMITS.maxLines }, (_, i) => ({ productId: `p${i}abcdefghijklmnopq`, qty: 2, note: "Dip: garlic, extra" })) }));
    assert.ok(plain.length > WEB_ORDER_MAX_BODY_BYTES);
    assert.ok((await readJsonBody(req(plain), WEB_ORDER_PLACE_MAX_BODY_BYTES)).ok);
    // Still a limit: one byte more is refused.
    assert.deepEqual(await readJsonBody(req(" ".repeat(WEB_ORDER_PLACE_MAX_BODY_BYTES + 1)), WEB_ORDER_PLACE_MAX_BODY_BYTES), { ok: false, status: 413 });
  });

  it("refuses other content types, broken JSON and big bodies", async () => {
    assert.deepEqual(await readJsonBody(req("{}", "text/plain")), { ok: false, status: 415 });
    assert.deepEqual(await readJsonBody(req("{oops")), { ok: false, status: 400 });
    const big = JSON.stringify({ pad: "x".repeat(WEB_ORDER_MAX_BODY_BYTES) });
    assert.deepEqual(await readJsonBody(req(big)), { ok: false, status: 413 });
  });
});
