/**
 * The customer cancels their own web order (POST /api/public/web-order/cancel).
 * Run: (cd apps/web && npx tsx --test src/lib/server/web-order-cancel.test.ts)
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Firestore } from "firebase-admin/firestore";
import {
  CUSTOMER_CANCEL_HTTP,
  cancelWebOrderByCustomer,
  customerCancelOutcome,
  customerCancelUpdate,
} from "./web-order-cancel";
import { parseWebOrderKeyBody } from "./web-order-body";
import { sha256Hex } from "./web-order-view";

const SECRET = "s".repeat(40);
const ID = "abcdEFGH-1234-5678";
const placed = (over: Record<string, unknown> = {}) => ({ status: "new", secretHash: sha256Hex(SECRET), ...over });

/** Just enough of the Admin Firestore for one transaction on webOrders/{id}. */
function fakeDb(docs: Record<string, Record<string, unknown>>) {
  const writes: { path: string; data: Record<string, unknown> }[] = [];
  const db = {
    collection: (c: string) => ({ doc: (id: string) => ({ path: `${c}/${id}` }) }),
    runTransaction: async <T>(fn: (tx: unknown) => Promise<T>) =>
      fn({
        get: async (ref: { path: string }) => ({
          exists: ref.path in docs,
          data: () => docs[ref.path],
        }),
        update: (ref: { path: string }, data: Record<string, unknown>) => {
          writes.push({ path: ref.path, data });
        },
      }),
  };
  return { db: db as unknown as Firestore, writes };
}

describe("customerCancelOutcome", () => {
  it("a waiting order with the right secret can be cancelled", () => {
    assert.equal(customerCancelOutcome(placed(), SECRET), "ok");
  });

  it("a wrong secret or a missing order is not_found (no hint which ids exist)", () => {
    assert.equal(customerCancelOutcome(placed(), `${SECRET}x`), "not_found");
    assert.equal(customerCancelOutcome(undefined, SECRET), "not_found");
    assert.equal(customerCancelOutcome(placed({ status: "confirmed", secretHash: undefined }), SECRET), "not_found");
    // Even a confirmed one: the status is never told without the secret.
    assert.equal(customerCancelOutcome(placed({ status: "confirmed" }), `${SECRET}x`), "not_found");
  });

  it("confirmed or already cancelled → too_late", () => {
    assert.equal(customerCancelOutcome(placed({ status: "confirmed" }), SECRET), "too_late");
    assert.equal(customerCancelOutcome(placed({ status: "cancelled", cancelReason: "busy" }), SECRET), "too_late");
    assert.equal(customerCancelOutcome(placed({ status: "cancelled", cancelReason: "customer" }), SECRET), "too_late");
  });

  it("maps to the HTTP status of the contract", () => {
    assert.deepEqual(CUSTOMER_CANCEL_HTTP, { ok: 200, not_found: 404, too_late: 409 });
  });
});

describe("customerCancelUpdate", () => {
  it("writes cancelled by the customer, at the given (server) time", () => {
    const stamp = { server: true };
    assert.deepEqual(customerCancelUpdate(stamp), {
      status: "cancelled",
      cancelReason: "customer",
      handledBy: "customer",
      handledByName: "Customer",
      handledAt: stamp,
    });
  });
});

describe("cancelWebOrderByCustomer", () => {
  it("cancels a waiting order in one transaction", async () => {
    const { db, writes } = fakeDb({ [`webOrders/${ID}`]: placed() });
    assert.equal(await cancelWebOrderByCustomer(db, ID, SECRET, "NOW"), "ok");
    assert.equal(writes.length, 1);
    assert.equal(writes[0]!.path, `webOrders/${ID}`);
    assert.equal(writes[0]!.data.cancelReason, "customer");
    assert.equal(writes[0]!.data.handledAt, "NOW");
  });

  it("writes nothing when it is too late or the secret is wrong", async () => {
    const confirmed = fakeDb({ [`webOrders/${ID}`]: placed({ status: "confirmed" }) });
    assert.equal(await cancelWebOrderByCustomer(confirmed.db, ID, SECRET, "NOW"), "too_late");
    assert.equal(confirmed.writes.length, 0);
    const wrong = fakeDb({ [`webOrders/${ID}`]: placed() });
    assert.equal(await cancelWebOrderByCustomer(wrong.db, ID, "t".repeat(40), "NOW"), "not_found");
    assert.equal(wrong.writes.length, 0);
    const none = fakeDb({});
    assert.equal(await cancelWebOrderByCustomer(none.db, ID, SECRET, "NOW"), "not_found");
    assert.equal(none.writes.length, 0);
  });
});

describe("parseWebOrderKeyBody", () => {
  it("accepts {id, secret} and refuses anything else", () => {
    assert.deepEqual(parseWebOrderKeyBody({ id: ID, secret: SECRET, extra: 1 }), {
      ok: true,
      value: { id: ID, secret: SECRET },
    });
    assert.equal(parseWebOrderKeyBody(null).ok, false);
    assert.equal(parseWebOrderKeyBody([ID, SECRET]).ok, false);
    assert.deepEqual(parseWebOrderKeyBody({ id: "short", secret: SECRET }), { ok: false, field: "id" });
    assert.deepEqual(parseWebOrderKeyBody({ id: ID, secret: "x".repeat(31) }), { ok: false, field: "secret" });
    assert.deepEqual(parseWebOrderKeyBody({ id: ID }), { ok: false, field: "secret" });
  });
});
