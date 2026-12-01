/**
 * My orders on this phone: kept whatever their status, newest first, capped.
 * Run: (cd apps/web && npx tsx --test src/lib/web-orders/my-orders.test.ts)
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { isCustomerMode } from "../customer-mode";
import { MAX_MY_ORDERS, MY_ORDERS_DAYS, pruneMyOrders, type MyWebOrder } from "./cart";

const NOW = Date.parse("2026-11-30T12:00:00Z");
const DAY = 86_400_000;
const order = (id: string, daysAgo: number | null): MyWebOrder => ({
  id,
  secret: `s-${id}`,
  createdAt: daysAgo === null ? "" : new Date(NOW - daysAgo * DAY).toISOString(),
  total: 400,
});

describe("pruneMyOrders", () => {
  it("sorts newest first and keeps undated (old) entries last", () => {
    const out = pruneMyOrders([order("b", 3), order("x", null), order("a", 1), order("c", 10)], NOW);
    assert.deepEqual(out.map((o) => o.id), ["a", "b", "c", "x"]);
  });

  it(`drops orders older than ${MY_ORDERS_DAYS} days only`, () => {
    const out = pruneMyOrders([order("new", 0), order("edge", MY_ORDERS_DAYS - 1), order("old", MY_ORDERS_DAYS + 1)], NOW);
    assert.deepEqual(out.map((o) => o.id), ["new", "edge"]);
  });

  it(`keeps at most ${MAX_MY_ORDERS} (the newest) and no duplicates`, () => {
    const many = Array.from({ length: MAX_MY_ORDERS + 5 }, (_, i) => order(`o${i}`, i));
    const out = pruneMyOrders([order("o0", 0), ...many], NOW);
    assert.equal(out.length, MAX_MY_ORDERS);
    assert.equal(out[0]!.id, "o0");
    assert.equal(new Set(out.map((o) => o.id)).size, MAX_MY_ORDERS);
    assert.equal(out.at(-1)!.id, `o${MAX_MY_ORDERS - 1}`);
  });
});

describe("isCustomerMode (no staff Login on the customer site)", () => {
  it("customer hosts are always the customer site; POS hosts / localhost are not", () => {
    if (process.env.NEXT_PUBLIC_CUSTOMER_MODE === "true") return; // the flag makes every host a customer host
    assert.equal(isCustomerMode("brovobites.com"), true);
    assert.equal(isCustomerMode("dev.brovobites.com"), true);
    assert.equal(isCustomerMode("www.brovobites.com:443"), true);
    assert.equal(isCustomerMode("pos.brovobites.com"), false);
    assert.equal(isCustomerMode("localhost:3001"), false);
  });
});
