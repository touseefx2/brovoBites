/**
 * Mac / desktop notification helpers for new web orders (dedupe + text).
 * Run: (cd apps/web && npx tsx --test src/lib/web-orders/desktop-notify.test.ts)
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  desktopAlertState,
  mergeAlertPermission,
  posInBackground,
  takeFreshIds,
  webOrderNotificationBody,
  webOrderNotificationTag,
} from "./desktop-notify";

describe("takeFreshIds", () => {
  it("announces each order once, in order", () => {
    const seen = new Set<string>();
    assert.deepEqual(takeFreshIds(["a", "b"], seen), ["a", "b"]);
    assert.deepEqual(takeFreshIds(["c", "a", "b"], seen), ["c"]);
    assert.deepEqual(takeFreshIds(["a", "b", "c"], seen), []);
  });
  it("an order that left the list (handled) and shows again is not re-announced", () => {
    const seen = new Set<string>();
    takeFreshIds(["a"], seen);
    takeFreshIds([], seen);
    assert.deepEqual(takeFreshIds(["a"], seen), []);
  });
  it("skips empty and duplicate ids in one list", () => {
    const seen = new Set<string>();
    assert.deepEqual(takeFreshIds(["", "x", "x"], seen), ["x"]);
  });
});

describe("notification text", () => {
  const labels = { pickup: "Pickup", delivery: "Delivery" };
  it("name · type · total", () => {
    assert.equal(
      webOrderNotificationBody({ customerName: "Ali", orderType: "delivery", total: 1250 }, labels),
      "Ali · Delivery · Rs 1,250",
    );
    assert.equal(
      webOrderNotificationBody({ customerName: "  Sara ", orderType: "pickup", total: 800 }, labels),
      "Sara · Pickup · Rs 800",
    );
  });
  it("no name → type and total only", () => {
    assert.equal(webOrderNotificationBody({ customerName: "", orderType: "pickup", total: 500 }, labels), "Pickup · Rs 500");
  });
  it("one tag per order (the OS replaces, never stacks, a repeat)", () => {
    assert.equal(webOrderNotificationTag("abc"), "web-order-abc");
    assert.notEqual(webOrderNotificationTag("abc"), webOrderNotificationTag("abd"));
  });
});

describe("outside a browser", () => {
  it("unsupported, never in background", () => {
    assert.equal(desktopAlertState(), "unsupported");
    assert.equal(posInBackground(), false);
  });
});

describe("mergeAlertPermission", () => {
  it("granted by either source wins", () => {
    assert.equal(mergeAlertPermission("granted", "prompt"), "granted");
    assert.equal(mergeAlertPermission("denied", "granted"), "granted");
  });
  it("trusts the Permissions API when it answers", () => {
    assert.equal(mergeAlertPermission("denied", "prompt"), "default");
    assert.equal(mergeAlertPermission("default", "denied"), "denied");
  });
  it("falls back to Notification.permission; unsupported stays unsupported", () => {
    assert.equal(mergeAlertPermission("default", null), "default");
    assert.equal(mergeAlertPermission("denied", null), "denied");
    assert.equal(mergeAlertPermission("unsupported", "prompt"), "unsupported");
  });
});
