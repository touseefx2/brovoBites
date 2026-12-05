import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  FRESH_MENU_BUCKET,
  hasBearerToken,
  mayReadMenuFresh,
  type FreshMenuStaffCheck,
} from "./public-menu-fresh";
import { TokenBucket } from "./web-order-http";

const BEARER = "Bearer abc.def.ghi";

/** A staff check that passes `uid` through `allow`, like requireActiveUser. */
const staff =
  (uid: string, calls: string[] = []): FreshMenuStaffCheck =>
  async (allow) => {
    calls.push(uid);
    return allow(uid) ? { uid } : { error: "429" };
  };

describe("hasBearerToken", () => {
  it("needs the Bearer scheme and a token", () => {
    assert.equal(hasBearerToken(BEARER), true);
    assert.equal(hasBearerToken(null), false);
    assert.equal(hasBearerToken(""), false);
    assert.equal(hasBearerToken("Bearer "), false);
    assert.equal(hasBearerToken("Basic abc"), false);
  });
});

describe("mayReadMenuFresh", () => {
  it("is fresh for active staff that asked", async () => {
    assert.equal(await mayReadMenuFresh(true, BEARER, staff("owner1"), new TokenBucket(5, 0)), true);
  });

  it("never checks a token when fresh was not asked or no token was sent", async () => {
    const calls: string[] = [];
    assert.equal(await mayReadMenuFresh(false, BEARER, staff("owner1", calls)), false);
    assert.equal(await mayReadMenuFresh(true, null, staff("owner1", calls)), false);
    assert.equal(await mayReadMenuFresh(true, "Basic x", staff("owner1", calls)), false);
    assert.deepEqual(calls, []);
  });

  it("serves the cache for a non-staff, disabled or invalid token", async () => {
    const notStaff: FreshMenuStaffCheck = async () => ({ error: "403" });
    const invalid: FreshMenuStaffCheck = async () => {
      throw new Error("auth/argument-error");
    };
    assert.equal(await mayReadMenuFresh(true, BEARER, notStaff), false);
    assert.equal(await mayReadMenuFresh(true, BEARER, invalid), false);
  });

  it("brakes per uid once the bucket is empty, then refills", async () => {
    const bucket = new TokenBucket(2, 1 / 1000);
    const t0 = 1_000_000;
    assert.equal(await mayReadMenuFresh(true, BEARER, staff("owner1"), bucket, t0), true);
    assert.equal(await mayReadMenuFresh(true, BEARER, staff("owner1"), bucket, t0), true);
    assert.equal(await mayReadMenuFresh(true, BEARER, staff("owner1"), bucket, t0), false);
    // Another user has their own bucket.
    assert.equal(await mayReadMenuFresh(true, BEARER, staff("counter1"), bucket, t0), true);
    assert.equal(await mayReadMenuFresh(true, BEARER, staff("owner1"), bucket, t0 + 1000), true);
  });

  it("lets a quick run of Admin edits through (2 reads per save, 2 staff tabs), then brakes", async () => {
    const t0 = 2_000_000;
    // 15 saves in a minute: each costs a forced reload in both tabs, plus a successor
    // when a second invalidate lands mid-request.
    for (let i = 0; i < 60; i += 1) {
      assert.equal(await mayReadMenuFresh(true, BEARER, staff("bulk-editor"), FRESH_MENU_BUCKET, t0), true, `read ${i + 1}`);
    }
    // Refused → the route answers from its cache with x-menu-fresh: 0 (never an error).
    assert.equal(await mayReadMenuFresh(true, BEARER, staff("bulk-editor"), FRESH_MENU_BUCKET, t0), false);
    // One read back every 15 s: the editor's next load gets the last edit.
    assert.equal(await mayReadMenuFresh(true, BEARER, staff("bulk-editor"), FRESH_MENU_BUCKET, t0 + 15_000), true);
  });
});
