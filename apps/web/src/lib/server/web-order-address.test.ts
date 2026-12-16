/**
 * The customer changes their delivery address (POST /api/public/web-order/address).
 * Run: (cd apps/web && npx tsx --test src/lib/server/web-order-address.test.ts)
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Firestore } from "firebase-admin/firestore";
import { changeWebOrderAddress, customerAddressOutcome } from "./web-order-address";
import { parseWebOrderAddressBody } from "./web-order-body";
import { sha256Hex } from "./web-order-view";

const SECRET = "s".repeat(40);
const ID = "abcdEFGH-1234-5678";
const placed = (over: Record<string, unknown> = {}) => ({
  status: "new",
  orderType: "delivery",
  deliveryAddress: "House 1, Street 2",
  secretHash: sha256Hex(SECRET),
  ...over,
});

function fakeDb(data: Record<string, unknown> | undefined) {
  const writes: Record<string, unknown>[] = [];
  const db = {
    collection: () => ({ doc: () => ({}) }),
    runTransaction: async <T>(fn: (tx: unknown) => Promise<T>) =>
      fn({
        get: async () => ({ exists: data !== undefined, data: () => data }),
        update: (_ref: unknown, d: Record<string, unknown>) => writes.push(d),
      }),
  };
  return { db: db as unknown as Firestore, writes };
}

describe("customerAddressOutcome", () => {
  it("only a waiting delivery, only with its secret", () => {
    assert.equal(customerAddressOutcome(placed(), SECRET), "ok");
    assert.equal(customerAddressOutcome(placed(), `${SECRET}x`), "not_found");
    assert.equal(customerAddressOutcome(undefined, SECRET), "not_found");
    assert.equal(customerAddressOutcome(placed({ status: "confirmed" }), SECRET), "too_late");
    assert.equal(customerAddressOutcome(placed({ status: "cancelled" }), SECRET), "too_late");
    assert.equal(customerAddressOutcome(placed({ orderType: "pickup" }), SECRET), "too_late");
  });
});

describe("changeWebOrderAddress", () => {
  it("writes only the address and when it changed", async () => {
    const { db, writes } = fakeDb(placed());
    assert.equal(await changeWebOrderAddress(db, ID, SECRET, "House 9, Street 8", "NOW"), "ok");
    assert.deepEqual(writes, [{ deliveryAddress: "House 9, Street 8", addressChangedAt: "NOW" }]);
  });

  it("the same address, a confirmed order or a wrong secret: nothing is written", async () => {
    for (const [data, secret, want] of [
      [placed(), SECRET, "ok"],
      [placed({ status: "confirmed" }), SECRET, "too_late"],
      [placed(), `${SECRET}x`, "not_found"],
    ] as const) {
      const { db, writes } = fakeDb(data);
      const address = want === "ok" ? "House 1, Street 2" : "House 9, Street 8";
      assert.equal(await changeWebOrderAddress(db, ID, secret, address, "NOW"), want);
      assert.deepEqual(writes, []);
    }
  });
});

describe("parseWebOrderAddressBody", () => {
  it("needs the order's key and a text that isn't absurdly long", () => {
    const key = { id: ID, secret: SECRET };
    assert.deepEqual(parseWebOrderAddressBody({ ...key, address: "House 9", extra: 1 }), {
      ok: true,
      value: { ...key, address: "House 9" },
    });
    for (const bad of [key, { ...key, address: 5 }, { ...key, address: "x".repeat(5000) }, { address: "House 9" }, null]) {
      assert.equal(parseWebOrderAddressBody(bad).ok, false);
    }
  });
});
