import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createHash } from "node:crypto";
import { clientIp, connectionHash, ipRateKey, isCountedConnection, isLoopbackIp } from "./web-order-http";

const KEY = "test-secret-key-0123456789abcdef";
const OTHER_KEY = "another-secret-key-0123456789abc";

const headers = (h: Record<string, string>) => ({ get: (k: string) => h[k.toLowerCase()] ?? null });

describe("clientIp / ipRateKey", () => {
  it("takes the first forwarded address", () => {
    assert.equal(clientIp(headers({ "x-forwarded-for": "39.40.1.2, 10.0.0.1" })), "39.40.1.2");
    assert.equal(clientIp(headers({ "x-real-ip": "39.40.1.3" })), "39.40.1.3");
  });

  it("counts IPv6 by its /64", () => {
    assert.equal(ipRateKey("2400:adc1:1:2:aaaa:bbbb:cccc:dddd"), "2400:adc1:1:2::/64");
  });
});

describe("isLoopbackIp", () => {
  it("knows this machine", () => {
    for (const ip of ["", "127.0.0.1", "::1", "[::1]:3000", "::ffff:127.0.0.1", "localhost"]) {
      assert.equal(isLoopbackIp(ip), true, ip);
    }
  });

  it("treats real addresses as real", () => {
    for (const ip of ["39.40.1.2", "203.0.113.7", "2400:adc1::1"]) assert.equal(isLoopbackIp(ip), false, ip);
  });
});

describe("connectionHash", () => {
  it("is the same for one connection and differs between connections", () => {
    const a = connectionHash("39.40.1.2", KEY, true);
    assert.ok(a && /^[0-9a-f]{32}$/.test(a));
    assert.equal(connectionHash("39.40.1.2", KEY, true), a);
    assert.notEqual(connectionHash("39.40.1.3", KEY, true), a);
  });

  it("never stores the address itself", () => {
    assert.ok(!connectionHash("39.40.1.2", KEY, true)!.includes("39.40"));
  });

  it("puts one IPv6 /64 (one phone hopping addresses) under one hash", () => {
    assert.equal(
      connectionHash("2400:adc1:1:2:aaaa::1", KEY, true),
      connectionHash("2400:adc1:1:2:ffff::9", KEY, true),
    );
  });

  it("does not count unknown or local callers (e2e on this machine), except on Vercel", () => {
    assert.equal(connectionHash("", KEY, true), null);
    assert.equal(connectionHash("127.0.0.1", KEY, false), null);
    assert.equal(connectionHash("::1", KEY, false), null);
    assert.ok(connectionHash("127.0.0.1", KEY, true));
    assert.ok(connectionHash("39.40.1.2", KEY, false));
  });

  it("is keyed: another secret gives another hash, and the old unkeyed digest no longer matches", () => {
    const a = connectionHash("39.40.1.2", KEY, true)!;
    assert.notEqual(connectionHash("39.40.1.2", OTHER_KEY, true), a);
    const unkeyed = createHash("sha256").update("brovo-web-order-ip|39.40.1.2").digest("hex").slice(0, 32);
    assert.notEqual(a, unkeyed);
  });

  it("refuses to hash without a real key", () => {
    assert.throws(() => connectionHash("39.40.1.2", "", true));
    assert.throws(() => connectionHash("39.40.1.2", "short", true));
  });

  it("isCountedConnection matches when a hash is made", () => {
    assert.equal(isCountedConnection("", true), false);
    assert.equal(isCountedConnection("127.0.0.1", false), false);
    assert.equal(isCountedConnection("127.0.0.1", true), true);
    assert.equal(isCountedConnection("39.40.1.2", false), true);
  });
});
