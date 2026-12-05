/**
 * What the public-menu loader keeps from an answer (settleMenuAnswer).
 * Run: pnpm --filter web exec tsx --test src/lib/menu-data.test.ts
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DEFAULT_SETTINGS } from "@bravobites/domain";
import { isMenuFresh, settleMenuAnswer, type PublicMenuSnapshot } from "./menu-data";

const NOW = 5_000_000;

const answer = (serverAt: number | undefined, freshRefused?: boolean) => ({
  branchId: "main",
  settings: DEFAULT_SETTINGS,
  categories: [],
  products: [],
  serverAt,
  ...(freshRefused ? { freshRefused } : {}),
});

const shown = (serverAt: number): PublicMenuSnapshot => ({ ...answer(serverAt), fetchedAt: NOW - 60_000 });

describe("settleMenuAnswer", () => {
  it("a fresh answer is kept and stored as fresh", () => {
    const { snap, store } = settleMenuAnswer(answer(NOW - 10), null, NOW);
    assert.equal(store, true);
    assert.equal(snap.fetchedAt, NOW);
    assert.equal(snap.serverAt, NOW - 10);
    assert.equal("freshRefused" in snap, false);
    assert.equal(isMenuFresh(snap, NOW), true);
  });

  it("an older server read never replaces the menu already shown", () => {
    const current = shown(NOW - 1_000);
    const { snap, store } = settleMenuAnswer(answer(NOW - 90_000), current, NOW);
    assert.equal(store, true);
    assert.equal(snap.serverAt, current.serverAt);
    assert.equal(snap.fetchedAt, NOW);
  });

  it("a refused fresh read (rate brake, cached copy) is shown but stale and not stored", () => {
    // Right after an edit the cache was cleared: nothing to compare with.
    const { snap, store } = settleMenuAnswer(answer(NOW - 90_000, true), null, NOW);
    assert.equal(store, false);
    assert.equal(snap.serverAt, NOW - 90_000);
    assert.equal("freshRefused" in snap, false);
    // The next load asks again instead of trusting it for MENU_FRESH_MS.
    assert.equal(isMenuFresh(snap, NOW), false);
  });

  it("a refused fresh read older than the shown menu keeps the shown one, also as stale", () => {
    const current = shown(NOW - 1_000);
    const { snap, store } = settleMenuAnswer(answer(NOW - 90_000, true), current, NOW);
    assert.equal(store, false);
    assert.equal(snap.serverAt, current.serverAt);
    assert.equal(isMenuFresh(snap, NOW), false);
  });
});
