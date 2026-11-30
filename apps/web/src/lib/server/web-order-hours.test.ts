/**
 * Order hours on the server: Place order is accepted until closing + 3 minutes.
 * Run: (cd apps/web && npx tsx --test src/lib/server/web-order-hours.test.ts)
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { webOrderHoursRefusal } from "./web-order-hours";

const pk = (hms: string) => new Date(`2026-11-30T${hms}+05:00`);
const shop = (from: string, to: string, on = true) => ({
  onlineOrderingEnabled: on,
  onlineOrderFrom: from,
  onlineOrderTo: to,
});

describe("webOrderHoursRefusal", () => {
  it("switched off: off, at any time", () => {
    assert.deepEqual(webOrderHoursRefusal(shop("00:00", "00:00", false), pk("12:00:00"))?.body, {
      ok: false,
      code: "off",
    });
  });

  it("inside the hours: accepted from the exact opening minute", () => {
    assert.equal(webOrderHoursRefusal(shop("15:00", "03:00"), pk("15:00:00")), null);
    assert.equal(webOrderHoursRefusal(shop("15:00", "03:00"), pk("23:59:59")), null);
    assert.equal(webOrderHoursRefusal(shop("15:00", "03:00"), pk("02:59:59")), null);
  });

  it("before opening: closed with the hours", () => {
    const r = webOrderHoursRefusal(shop("15:00", "03:00"), pk("14:59:59"));
    assert.equal(r?.status, 403);
    assert.deepEqual(r?.body, { ok: false, code: "closed", openFrom: "15:00", openTo: "03:00" });
  });

  it("grace: Place order pressed at closing still goes through until close + 3 min", () => {
    assert.equal(webOrderHoursRefusal(shop("15:00", "03:00"), pk("03:00:00")), null);
    assert.equal(webOrderHoursRefusal(shop("15:00", "03:00"), pk("03:02:59")), null);
    assert.equal(webOrderHoursRefusal(shop("15:00", "03:00"), pk("03:03:00"))?.body.code, "closed");
    assert.equal(webOrderHoursRefusal(shop("12:00", "23:00"), pk("23:02:30")), null);
    assert.equal(webOrderHoursRefusal(shop("12:00", "23:00"), pk("23:03:00"))?.body.code, "closed");
  });

  it("all day (from === to) never closes", () => {
    assert.equal(webOrderHoursRefusal(shop("00:00", "00:00"), pk("04:00:00")), null);
  });
});
