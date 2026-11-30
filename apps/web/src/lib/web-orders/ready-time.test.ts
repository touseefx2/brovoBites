/**
 * Ready-in / ready-around text.
 * Run: (cd apps/web && npx tsx --test src/lib/web-orders/ready-time.test.ts)
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { webOrderCustomerDict } from "../../i18n/weborder-customer";
import { formatReadyIn, minutesUntil, readyClock } from "./ready-time";

const en = (k: string) => (webOrderCustomerDict.en as Record<string, string>)[k] ?? k;
const ur = (k: string) => (webOrderCustomerDict.ur as Record<string, string>)[k] ?? k;

describe("formatReadyIn", () => {
  it("minutes, whole hours and hours + minutes", () => {
    assert.equal(formatReadyIn(20, en), "20 min");
    assert.equal(formatReadyIn(60, en), "1 hr");
    assert.equal(formatReadyIn(75, en), "1 hr 15 min");
    assert.equal(formatReadyIn(120, en), "2 hr");
    assert.equal(formatReadyIn(135, en), "2 hr 15 min");
    assert.equal(formatReadyIn(720, en), "12 hr");
  });
  it("Urdu", () => {
    assert.equal(formatReadyIn(20, ur), "20 منٹ");
    assert.equal(formatReadyIn(60, ur), "1 گھنٹہ");
    assert.equal(formatReadyIn(135, ur), "2 گھنٹے 15 منٹ");
  });
});

describe("readyClock (Pakistan = UTC+5)", () => {
  const now = Date.parse("2026-11-30T14:00:00.000Z"); // 7:00 PM PKT
  it("same shop day: just the time", () => {
    assert.equal(readyClock("2026-11-30T16:30:00.000Z", now), "9:30 PM");
  });
  it("another shop day: the date too", () => {
    assert.equal(readyClock("2026-11-30T21:15:00.000Z", now), "2:15 AM, 1 Dec");
  });
  it("bad date: empty", () => {
    assert.equal(readyClock(undefined, now), "");
    assert.equal(readyClock("nope", now), "");
  });
});

describe("minutesUntil", () => {
  const now = Date.parse("2026-11-30T14:00:00.000Z");
  it("rounds up, never negative", () => {
    assert.equal(minutesUntil("2026-11-30T16:15:00.000Z", now), 135);
    assert.equal(minutesUntil("2026-11-30T14:00:30.000Z", now), 1);
    assert.equal(minutesUntil("2026-11-30T13:00:00.000Z", now), 0);
  });
});
