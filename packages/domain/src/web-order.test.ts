import { describe, expect, it } from "vitest";
import { isWithinDailyWindow } from "./time";
import type { Product } from "./types";
import { DEFAULT_SETTINGS } from "./types";
import {
  cleanWebOrderBillLines,
  WEB_ORDER_BILL_LIMITS,
  webOrderBillTooBig,
  cleanWebOrderLimit,
  WEB_ORDER_ABUSE_LIMIT_MAX,
  type WebOrderAbuseLimits,
  webOrderRef,
  cleanWebText,
  deliveryDistance,
  hasArabicScript,
  haversineKm,
  isWebOrderMissed,
  isValidReadyInMin,
  isWebSale,
  priceWebOrder,
  WEB_ORDER_LIMITS,
  WEB_ORDER_MAX_LINES_BYTES,
  webOrderLinesTooBig,
  readyInParts,
  validateWebOrderCustomer,
  webOrderCustomerIssues,
  webOrderClientId,
  webOrderPublicStatus,
  webOrderReadyAt,
  WEB_ORDER_CANCEL_REASONS,
  WEB_ORDER_READY_MAX,
  WEB_ORDER_READY_MIN,
  WEB_ORDER_READY_MINUTES,
  WEB_ORDER_STAFF_CANCEL_REASONS,
  webOrderAbuseRefusal,
} from "./web-order";

const product = (p: Partial<Product> & Pick<Product, "id" | "name">): Product => ({
  categoryId: "c",
  type: "simple",
  basePrice: 0,
  variations: [],
  dealItems: [],
  imageUrl: "",
  compareAtPrice: 0,
  isActive: true,
  sortOrder: 0,
  ...p,
} as Product);

const burger = product({ id: "burger", name: "Burger", basePrice: 500 });
const fries = product({
  id: "fries",
  name: "Fries",
  type: "sized",
  variations: [
    { id: "r", label: "Regular", price: 250 },
    { id: "l", label: "Large", price: 400 },
  ],
});
const deal = product({
  id: "deal",
  name: "Late Night Feast",
  type: "bundle",
  basePrice: 1099,
  dealItems: [
    { label: "Loaded Fries", qty: 2, productId: "fries" },
    { label: "Cold Drink", qty: 1, noStock: true },
  ],
});
const off = product({ id: "off", name: "Old", basePrice: 100, isActive: false });
const menu = [burger, fries, deal, off];

describe("priceWebOrder", () => {
  it("prices simple, sized and deal lines from the menu (browser prices ignored)", () => {
    const r = priceWebOrder(
      [
        { productId: "burger", qty: 2 },
        { productId: "fries", variationId: "l", qty: 1 },
        { productId: "deal", qty: 1, note: "Dip: garlic" },
      ],
      menu,
      0,
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.subtotal).toBe(500 * 2 + 400 + 1099);
    expect(r.value.total).toBe(r.value.subtotal);
    const d = r.value.lines.find((l) => l.productId === "deal")!;
    expect(d.parts?.length).toBe(2);
    expect(d.note).toBe("Dip: garlic");
    expect(r.value.lines.find((l) => l.productId === "fries")!.variationLabel).toBe("Large");
  });

  it("adds tax like the POS", () => {
    const r = priceWebOrder([{ productId: "burger", qty: 1 }], menu, 10);
    expect(r.ok && r.value.taxAmount).toBe(50);
    expect(r.ok && r.value.total).toBe(550);
  });

  it("merges the same item twice and joins notes", () => {
    const r = priceWebOrder(
      [
        { productId: "deal", qty: 1, note: "a" },
        { productId: "deal", qty: 2, note: "b" },
      ],
      menu,
      0,
    );
    expect(r.ok && r.value.lines).toHaveLength(1);
    expect(r.ok && r.value.lines[0]!.qty).toBe(3);
    expect(r.ok && r.value.lines[0]!.note).toBe("a; b");
  });

  it("refuses inactive / unknown items, bad sizes and bad quantities", () => {
    expect(priceWebOrder([{ productId: "off", qty: 1 }], menu, 0)).toMatchObject({ ok: false, error: { code: "unavailable" } });
    expect(priceWebOrder([{ productId: "nope", qty: 1 }], menu, 0)).toMatchObject({ ok: false, error: { code: "unavailable" } });
    expect(priceWebOrder([{ productId: "fries", qty: 1 }], menu, 0)).toMatchObject({ ok: false, error: { code: "bad_size" } });
    expect(priceWebOrder([{ productId: "fries", variationId: "x", qty: 1 }], menu, 0)).toMatchObject({ ok: false, error: { code: "bad_size", variationId: "x" } });
    expect(priceWebOrder([{ productId: "burger", variationId: "r", qty: 1 }], menu, 0)).toMatchObject({ ok: false, error: { code: "bad_size" } });
    expect(priceWebOrder([{ productId: "burger", qty: 0 }], menu, 0)).toMatchObject({ ok: false, error: { code: "bad_qty" } });
    expect(priceWebOrder([{ productId: "burger", qty: 1.5 }], menu, 0)).toMatchObject({ ok: false, error: { code: "bad_qty" } });
    expect(priceWebOrder([{ productId: "burger", qty: WEB_ORDER_LIMITS.maxQty + 1 }], menu, 0)).toMatchObject({ ok: false, error: { code: "bad_qty" } });
    expect(
      priceWebOrder([{ productId: "burger", qty: WEB_ORDER_LIMITS.maxQty }, { productId: "burger", qty: 1 }], menu, 0),
    ).toMatchObject({ ok: false, error: { code: "bad_qty" } });
    expect(priceWebOrder([], menu, 0)).toMatchObject({ ok: false, error: { code: "empty" } });
  });
});

describe("validateWebOrderCustomer", () => {
  it("accepts a pickup with a normalised mobile", () => {
    const r = validateWebOrderCustomer({ name: "  Ali   Khan ", phone: "+92 300 1234567", orderType: "pickup" });
    expect(r).toEqual({
      ok: true,
      value: { name: "Ali Khan", phone: "03001234567", orderType: "pickup", address: "", note: "" },
    });
  });
  it("needs an address for delivery, a mobile number and English letters", () => {
    expect(validateWebOrderCustomer({ name: "Ali", phone: "03001234567", orderType: "delivery" })).toEqual({ ok: false, field: "address" });
    expect(validateWebOrderCustomer({ name: "Ali", phone: "0511234567", orderType: "pickup" })).toEqual({ ok: false, field: "phone" });
    expect(validateWebOrderCustomer({ name: "علی", phone: "03001234567", orderType: "pickup" })).toEqual({ ok: false, field: "urdu" });
    expect(validateWebOrderCustomer({ name: "A", phone: "03001234567", orderType: "pickup" })).toEqual({ ok: false, field: "name" });
    expect(validateWebOrderCustomer({ name: "Ali", phone: "03001234567", orderType: "dine-in" })).toEqual({ ok: false, field: "type" });
  });
  it("webOrderCustomerIssues: every bad field at once, empty vs not accepted, same verdict as the validator", () => {
    expect(webOrderCustomerIssues({ name: "", phone: "", orderType: "delivery", address: "" })).toEqual([
      { field: "name", reason: "empty" },
      { field: "phone", reason: "empty" },
      { field: "address", reason: "empty" },
    ]);
    expect(webOrderCustomerIssues({ name: "A", phone: "0511234567", orderType: "pickup", address: "" })).toEqual([
      { field: "name", reason: "invalid" },
      { field: "phone", reason: "invalid" },
    ]);
    expect(webOrderCustomerIssues({ name: "علی", phone: "03001234567", orderType: "delivery", address: "گلی 5", note: "نوٹ" })).toEqual([
      { field: "name", reason: "urdu" },
      { field: "address", reason: "urdu" },
      { field: "note", reason: "urdu" },
    ]);
    expect(webOrderCustomerIssues({ name: "Ali", phone: "03001234567", orderType: "dine-in" })).toEqual([
      { field: "type", reason: "invalid" },
    ]);
    const cases = [
      { name: "  Ali   Khan ", phone: "+92 300 1234567", orderType: "pickup" },
      { name: "Ali", phone: "03001234567", orderType: "delivery" },
      { name: "Ali", phone: "03001234567", orderType: "delivery", address: "H 12" },
      { name: "Ali", phone: "03001234567", orderType: "delivery", address: "House 12" },
      { name: "12", phone: "03001234567", orderType: "pickup" },
      { name: "Ali", phone: "03001234567", orderType: "pickup", address: "گلی" },
      { name: "Ali", phone: "03001234567", orderType: "pickup", note: "کم مرچ" },
    ];
    for (const c of cases) {
      expect(webOrderCustomerIssues(c).length === 0).toBe(validateWebOrderCustomer(c).ok);
    }
  });
  it("strips newlines and direction marks", () => {
    expect(cleanWebText("a\n\tb‮c", 10)).toBe("a b c");
    expect(hasArabicScript("House 5 گلی")).toBe(true);
  });
});

describe("delivery distance", () => {
  const branch = { latitude: 33.6514049, longitude: 72.9771488 };
  it("is free inside the radius", () => {
    const near = { lat: 33.66, lng: 72.98, accuracyM: 20 };
    const r = deliveryDistance(branch, near, 2);
    expect(r.free).toBe(true);
    expect(r.distanceKm).toBeGreaterThan(0.5);
    expect(r.distanceKm).toBeLessThan(2);
  });
  it("is not free outside, with a rough fix, or without a branch pin", () => {
    expect(deliveryDistance(branch, { lat: 33.7, lng: 73.05, accuracyM: 20 }, 2).free).toBe(false);
    expect(deliveryDistance(branch, { lat: 33.66, lng: 72.98, accuracyM: 900 }, 2)).toEqual({ distanceKm: null, free: false });
    expect(deliveryDistance({ latitude: null, longitude: null }, { lat: 33.66, lng: 72.98, accuracyM: 5 }, 2).distanceKm).toBeNull();
  });
  it("haversine ≈ 1.11 km per 0.01° latitude", () => {
    expect(haversineKm({ lat: 33, lng: 73 }, { lat: 33.01, lng: 73 })).toBeCloseTo(1.112, 2);
  });
});

describe("status", () => {
  const now = new Date("2026-11-30T12:00:00Z");
  const ago = (m: number) => new Date(now.getTime() - m * 60000).toISOString();
  it("waiting → expired after an hour", () => {
    expect(webOrderPublicStatus({ status: "new", createdAt: ago(5) }, now)).toBe("waiting");
    expect(webOrderPublicStatus({ status: "new", createdAt: ago(61) }, now)).toBe("expired");
    expect(isWebOrderMissed({ status: "new", createdAt: ago(61) }, now)).toBe(true);
  });
  it("confirmed → ready / out → completed", () => {
    expect(webOrderPublicStatus({ status: "confirmed", createdAt: ago(30), handledAt: ago(20) }, now)).toBe("confirmed");
    expect(webOrderPublicStatus({ status: "confirmed", createdAt: ago(30), handledAt: ago(20), fulfilment: "ready", fulfilledAt: ago(1) }, now)).toBe("ready");
    expect(webOrderPublicStatus({ status: "confirmed", createdAt: ago(300), handledAt: ago(290), fulfilment: "out", fulfilledAt: ago(200) }, now)).toBe("completed");
    expect(webOrderPublicStatus({ status: "confirmed", createdAt: ago(500), handledAt: ago(400) }, now)).toBe("completed");
    expect(webOrderPublicStatus({ status: "cancelled", createdAt: ago(5) }, now)).toBe("cancelled");
  });
  it("done (picked up / delivered) is completed at once", () => {
    expect(webOrderPublicStatus({ status: "confirmed", createdAt: ago(30), handledAt: ago(20), fulfilment: "done", fulfilledAt: ago(0) }, now)).toBe("completed");
    expect(webOrderPublicStatus({ status: "confirmed", createdAt: ago(30), handledAt: ago(20), fulfilment: "done" }, now)).toBe("completed");
    // A cancelled order stays cancelled whatever its fulfilment says.
    expect(webOrderPublicStatus({ status: "cancelled", createdAt: ago(30), fulfilment: "done" }, now)).toBe("cancelled");
  });
  it("the counter's cancel reasons never include the customer's own", () => {
    expect([...WEB_ORDER_STAFF_CANCEL_REASONS]).toEqual(["busy", "unavailable", "fake", "other"]);
    expect(WEB_ORDER_CANCEL_REASONS).toBe(WEB_ORDER_STAFF_CANCEL_REASONS);
    expect((WEB_ORDER_STAFF_CANCEL_REASONS as readonly string[]).includes("customer")).toBe(false);
  });
  it("ready time and sale id", () => {
    expect(webOrderReadyAt({ handledAt: "2026-11-30T12:00:00.000Z", readyInMin: 20 })).toBe("2026-11-30T12:20:00.000Z");
    expect(webOrderReadyAt({ handledAt: "2026-11-30T12:00:00.000Z" })).toBeNull();
    expect(webOrderReadyAt({ handledAt: "2026-11-30T12:00:00.000Z", readyInMin: 120 })).toBe("2026-11-30T14:00:00.000Z");
    expect(webOrderClientId("abc")).toBe("web_abc");
    expect(isWebSale({ id: webOrderClientId("abcdEFGH-1234-5678") })).toBe(true);
    expect(isWebSale({ id: "0b6f6c1e-2f5a-4c1e-9a7e-1f2d3c4b5a69" })).toBe(false);
    expect(isWebSale({ id: "pos_1732950000000_ab12cd34" })).toBe(false);
  });
});

describe("ready-in range", () => {
  it("5 min – 12 hours, whole minutes only", () => {
    expect([WEB_ORDER_READY_MIN, WEB_ORDER_READY_MAX]).toEqual([5, 720]);
    expect(isValidReadyInMin(5)).toBe(true);
    expect(isValidReadyInMin(120)).toBe(true);
    expect(isValidReadyInMin(720)).toBe(true);
    expect(isValidReadyInMin(4)).toBe(false);
    expect(isValidReadyInMin(721)).toBe(false);
    expect(isValidReadyInMin(20.5)).toBe(false);
    expect(isValidReadyInMin("20")).toBe(false);
    expect(isValidReadyInMin(Number.NaN)).toBe(false);
  });
  it("every quick pick is a valid ready-in", () => {
    expect(WEB_ORDER_READY_MINUTES.every((m) => isValidReadyInMin(m))).toBe(true);
  });
  it("splits minutes into hours + minutes", () => {
    expect(readyInParts(135)).toEqual({ hours: 2, minutes: 15 });
    expect(readyInParts(60)).toEqual({ hours: 1, minutes: 0 });
    expect(readyInParts(45)).toEqual({ hours: 0, minutes: 45 });
    expect(readyInParts(720)).toEqual({ hours: 12, minutes: 0 });
  });
});

describe("isWithinDailyWindow (Pakistan = UTC+5)", () => {
  // 15:00–03:00 PKT = 10:00–22:00 UTC
  const at = (utc: string) => new Date(`2026-11-30T${utc}:00Z`);
  it("handles a window past midnight", () => {
    expect(isWithinDailyWindow(at("10:00"), "15:00", "03:00")).toBe(true); // 3 PM
    expect(isWithinDailyWindow(at("21:59"), "15:00", "03:00")).toBe(true); // 2:59 AM
    expect(isWithinDailyWindow(at("22:00"), "15:00", "03:00")).toBe(false); // 3 AM
    expect(isWithinDailyWindow(at("09:59"), "15:00", "03:00")).toBe(false); // 2:59 PM
  });
  it("same-day window and all-day", () => {
    expect(isWithinDailyWindow(at("07:00"), "11:00", "23:00")).toBe(true); // noon
    expect(isWithinDailyWindow(at("19:00"), "11:00", "23:00")).toBe(false); // midnight
    expect(isWithinDailyWindow(at("19:00"), "00:00", "00:00")).toBe(true);
  });
});

describe("webOrderLinesTooBig", () => {
  const line = (i: number, extra: Partial<import("./types").CartLine> = {}) => ({
    key: `p${i}`,
    productId: `prod_${String(i).padStart(16, "0")}`,
    productName: "Zinger Deal",
    unitPrice: 650,
    qty: 2,
    ...extra,
  });

  it("a full basket of ordinary lines fits", () => {
    const lines = Array.from({ length: WEB_ORDER_LIMITS.maxLines }, (_, i) => line(i, { note: "Dip: garlic" }));
    expect(webOrderLinesTooBig(lines)).toBe(false);
  });

  it("hundreds of lines with long notes and many picks are too big for one document", () => {
    const parts = Array.from({ length: 20 }, (_, n) => ({
      productId: `drink_${String(n).padStart(14, "0")}`,
      variationId: "1_5l",
      label: "Soft Drink (1.5 Litre)",
      qty: 1,
      choiceOf: "Chilled Drink",
    }));
    const lines = Array.from({ length: WEB_ORDER_LIMITS.maxLines }, (_, i) =>
      line(i, { note: "x".repeat(WEB_ORDER_LIMITS.lineNoteMax), parts }),
    );
    expect(JSON.stringify(lines).length).toBeLessThan(1024 * 1024 * 2);
    expect(webOrderLinesTooBig(lines)).toBe(true);
    expect(WEB_ORDER_MAX_LINES_BYTES).toBeLessThan(1024 * 1024);
  });
});

describe("webOrderRef", () => {
  it("is 4 digits, the same for the same id, spread over ids", () => {
    expect(webOrderRef("abc123")).toMatch(/^[1-9]\d{3}$/);
    expect(webOrderRef("abc123")).toBe(webOrderRef("abc123"));
    const refs = new Set(Array.from({ length: 200 }, (_, i) => webOrderRef(`order-${i}-x`)));
    expect(refs.size).toBeGreaterThan(190);
  });
});

describe("webOrderAbuseRefusal", () => {
  const L: WebOrderAbuseLimits = {
    webOrderIpWaitingMax: DEFAULT_SETTINGS.webOrderIpWaitingMax,
    webOrderIpHourMax: DEFAULT_SETTINGS.webOrderIpHourMax,
    webOrderPhoneWaitingMax: DEFAULT_SETTINGS.webOrderPhoneWaitingMax,
  };
  const ok = { ipWaiting: 0, ipLastHour: 0, phoneWaiting: 0 };

  it("lets an order in under every limit", () => {
    expect(webOrderAbuseRefusal(ok, L)).toBeNull();
    expect(
      webOrderAbuseRefusal(
        { ipWaiting: L.webOrderIpWaitingMax - 1, ipLastHour: L.webOrderIpHourMax - 1, phoneWaiting: L.webOrderPhoneWaitingMax - 1 },
        L,
      ),
    ).toBeNull();
  });

  it("refuses a phone that already has orders waiting", () => {
    expect(webOrderAbuseRefusal({ ...ok, phoneWaiting: L.webOrderPhoneWaitingMax }, L)).toBe("phone");
  });

  it("refuses a connection with too many waiting or too many this hour", () => {
    expect(webOrderAbuseRefusal({ ...ok, ipWaiting: L.webOrderIpWaitingMax }, L)).toBe("ip");
    expect(webOrderAbuseRefusal({ ...ok, ipLastHour: L.webOrderIpHourMax }, L)).toBe("ip");
  });

  it("skips the IP checks when the connection is unknown", () => {
    expect(webOrderAbuseRefusal({ ipWaiting: null, ipLastHour: null, phoneWaiting: 0 }, L)).toBeNull();
  });

  it("a limit of 0 is off", () => {
    const off = { webOrderIpWaitingMax: 0, webOrderIpHourMax: 0, webOrderPhoneWaitingMax: 0 };
    expect(webOrderAbuseRefusal({ ipWaiting: 99, ipLastHour: 99, phoneWaiting: 99 }, off)).toBeNull();
  });

  it("follows the owner's numbers", () => {
    const strict = { webOrderIpWaitingMax: 1, webOrderIpHourMax: 2, webOrderPhoneWaitingMax: 1 };
    expect(webOrderAbuseRefusal({ ...ok, phoneWaiting: 1 }, strict)).toBe("phone");
    expect(webOrderAbuseRefusal({ ...ok, ipWaiting: 1 }, strict)).toBe("ip");
  });

  it("defaults leave room for several customers behind one mobile-data IP", () => {
    expect(L.webOrderIpWaitingMax).toBeGreaterThan(L.webOrderPhoneWaitingMax);
    expect(L.webOrderIpHourMax).toBeGreaterThan(L.webOrderIpWaitingMax);
  });
});

describe("cleanWebOrderLimit", () => {
  it("keeps whole numbers 0…max", () => {
    expect(cleanWebOrderLimit(0, "webOrderPhoneWaitingMax")).toBe(0);
    expect(cleanWebOrderLimit(3, "webOrderPhoneWaitingMax")).toBe(3);
    expect(cleanWebOrderLimit("7", "webOrderIpWaitingMax")).toBe(7);
    expect(cleanWebOrderLimit(2.6, "webOrderIpWaitingMax")).toBe(3);
  });

  it("caps at the max (bounded reads per order)", () => {
    expect(cleanWebOrderLimit(10_000, "webOrderIpHourMax")).toBe(WEB_ORDER_ABUSE_LIMIT_MAX.webOrderIpHourMax);
  });

  it("missing or junk → the default (old settings docs keep today's limits)", () => {
    for (const v of [undefined, null, "", "abc", -1, NaN]) {
      expect(cleanWebOrderLimit(v, "webOrderIpWaitingMax")).toBe(DEFAULT_SETTINGS.webOrderIpWaitingMax);
    }
  });
});

describe("cleanWebOrderBillLines (claim snapshot / customer bill lines)", () => {
  it("keeps a good line as is, leaves empty fields out", () => {
    const lines = [
      { name: "Deal 1", qty: 2, lineTotal: 1800, parts: ["1x Zinger", "No Fries", "1x Fizzup 350ml"], custom: true },
      { name: "Pizza", size: "Large", qty: 1, lineTotal: 1200, note: "Extra cheese" },
      { name: "Fries", size: "", qty: 1, lineTotal: 200, note: "", parts: [] },
    ];
    expect(cleanWebOrderBillLines(lines)).toEqual([
      lines[0],
      lines[1],
      { name: "Fries", qty: 1, lineTotal: 200 },
    ]);
  });

  it("not a list → undefined; junk entries dropped; numbers coerced", () => {
    expect(cleanWebOrderBillLines(undefined)).toBeUndefined();
    expect(cleanWebOrderBillLines({ 0: { name: "x" } })).toBeUndefined();
    expect(
      cleanWebOrderBillLines([null, "x", 5, ["a"], { name: "Zinger", qty: "2", lineTotal: -5, custom: "yes", parts: [1, " Cola ", ""] }]),
    ).toEqual([{ name: "Zinger", qty: 0, lineTotal: 0, parts: ["Cola"] }]);
    expect(cleanWebOrderBillLines([{ name: "A", qty: 2.7, lineTotal: 99.6 }])).toEqual([{ name: "A", qty: 2, lineTotal: 100 }]);
  });

  it("caps lines, parts and text; strips control / direction marks", () => {
    const many = Array.from({ length: 400 }, (_, i) => ({ name: `L${i}`, qty: 1, lineTotal: 1 }));
    expect(cleanWebOrderBillLines(many)).toHaveLength(WEB_ORDER_BILL_LIMITS.maxLines);
    const [line] = cleanWebOrderBillLines([
      {
        name: "N".repeat(500),
        size: "S".repeat(500),
        note: "a\u202Eb\nc",
        qty: 1,
        lineTotal: 1,
        parts: Array.from({ length: 50 }, () => "P".repeat(200)),
      },
    ])!;
    expect(line!.name).toHaveLength(WEB_ORDER_BILL_LIMITS.nameMax);
    expect(line!.size).toHaveLength(WEB_ORDER_BILL_LIMITS.sizeMax);
    expect(line!.note).toBe("a b c");
    expect(line!.parts).toHaveLength(WEB_ORDER_BILL_LIMITS.maxParts);
    expect(line!.parts![0]).toHaveLength(WEB_ORDER_BILL_LIMITS.partMax);
  });
});

describe("webOrderBillTooBig", () => {
  it("only far past any real order", () => {
    const line = { name: "Deal", qty: 1, lineTotal: 1000, parts: ["1x Zinger", "1x Fries", "1x Cola"] };
    expect(webOrderBillTooBig(Array.from({ length: 300 }, () => line))).toBe(false);
    const huge = { ...line, parts: Array.from({ length: 30 }, () => "P".repeat(80)) };
    expect(webOrderBillTooBig(Array.from({ length: 300 }, () => huge))).toBe(true);
  });
});
