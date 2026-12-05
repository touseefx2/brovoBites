import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { clientIp, connectionHash, ipRateKey, isLoopbackIp } from "./web-order-http";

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
    const a = connectionHash("39.40.1.2", true);
    assert.ok(a && /^[0-9a-f]{32}$/.test(a));
    assert.equal(connectionHash("39.40.1.2", true), a);
    assert.notEqual(connectionHash("39.40.1.3", true), a);
  });

  it("never stores the address itself", () => {
    assert.ok(!connectionHash("39.40.1.2", true)!.includes("39.40"));
  });

  it("puts one IPv6 /64 (one phone hopping addresses) under one hash", () => {
    assert.equal(
      connectionHash("2400:adc1:1:2:aaaa::1", true),
      connectionHash("2400:adc1:1:2:ffff::9", true),
    );
  });

  it("does not count unknown or local callers (e2e on this machine), except on Vercel", () => {
    assert.equal(connectionHash("", true), null);
    assert.equal(connectionHash("127.0.0.1", false), null);
    assert.equal(connectionHash("::1", false), null);
    assert.ok(connectionHash("127.0.0.1", true));
    assert.ok(connectionHash("39.40.1.2", false));
  });
});
