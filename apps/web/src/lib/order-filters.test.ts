/** Run: (cd apps/web && npx tsx --test src/lib/order-filters.test.ts) */
import assert from "node:assert/strict";
import { test } from "node:test";
import { webOrderClientId } from "@bravobites/domain";
import { matchesOrderSource } from "./order-filters";

test("Order from: website orders and counter orders apart", () => {
  const web = { id: webOrderClientId("abcdEFGH-1234-5678") };
  const counter = { id: "a1b2c3d4-0000-4000-8000-000000000000" };
  const left = (f: "all" | "web" | "counter") => [web, counter].filter((o) => matchesOrderSource(o, f));
  assert.deepEqual(left("web"), [web]);
  assert.deepEqual(left("counter"), [counter]);
  assert.equal(left("all").length, 2);
});
