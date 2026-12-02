/**
 * The customer's view of a web order + the secret check.
 * Run: (cd apps/web && npx tsx --test src/lib/server/web-order-view.test.ts)
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { WebOrder } from "@bravobites/domain";
import { branchPlace, secretMatches, sha256Hex, toPublicView, webOrderStatusWithSale } from "./web-order-view";

const NOW = new Date("2026-11-30T12:00:00.000Z");
const minsAgo = (m: number) => new Date(NOW.getTime() - m * 60_000).toISOString();

function order(over: Partial<WebOrder> = {}): WebOrder {
  return {
    id: "abcdEFGH-1234-5678",
    branchId: "main",
    branchName: "G-13",
    status: "new",
    orderType: "delivery",
    customerName: "Ali",
    customerPhone: "03001234567",
    deliveryAddress: "House 1",
    lines: [
      { key: "p1", productId: "p1", productName: "Zinger", unitPrice: 500, qty: 2 },
      { key: "p2__l", productId: "p2", productName: "Pizza", variationId: "l", variationLabel: "Large", unitPrice: 1200, qty: 1, note: "Extra cheese" },
    ],
    subtotal: 2200,
    taxPercent: 0,
    taxAmount: 0,
    total: 2200,
    freeDelivery: true,
    createdAt: minsAgo(5),
    ...over,
  };
}

const view = (o: WebOrder, sale?: Record<string, unknown>) => toPublicView(o, { now: NOW, branchPhone: "051111", sale });

describe("secretMatches", () => {
  it("matches only the right secret", () => {
    const secret = "s".repeat(40);
    assert.equal(secretMatches(secret, sha256Hex(secret)), true);
    assert.equal(secretMatches(`${secret}x`, sha256Hex(secret)), false);
    assert.equal(secretMatches(secret, undefined), false);
    assert.equal(secretMatches(secret, "abc"), false);
  });
});

describe("toPublicView", () => {
  it("shows a waiting order without staff or customer details", () => {
    const v = view(order({ handledByName: "Staff" }));
    assert.equal(v.status, "waiting");
    assert.equal(v.branchPhone, "051111");
    assert.deepEqual(v.lines, [
      { name: "Zinger", qty: 2, lineTotal: 1000 },
      { name: "Pizza", size: "Large", qty: 1, lineTotal: 1200, note: "Extra cheese" },
    ]);
    const json = JSON.stringify(v);
    for (const pii of ["Staff", "03001234567", "House 1", "Ali"]) assert.equal(json.includes(pii), false);
    assert.equal(v.readyAt, undefined);
    assert.equal(v.orderNumber, undefined);
    assert.equal(v.branchAddress, undefined);
    assert.equal(v.branchMapsUrl, undefined);
  });

  it("carries where to pick up (branch address + maps link)", () => {
    const v = toPublicView(order({ orderType: "pickup" }), {
      now: NOW,
      branchPhone: "051111",
      branchAddress: "Main Double Road, G-13",
      branchMapsUrl: "https://www.google.com/maps?q=x",
    });
    assert.equal(v.branchAddress, "Main Double Road, G-13");
    assert.equal(v.branchMapsUrl, "https://www.google.com/maps?q=x");
    // Empty strings are left out.
    const none = toPublicView(order(), { now: NOW, branchPhone: "", branchAddress: "", branchMapsUrl: "" });
    assert.equal("branchAddress" in none, false);
    assert.equal("branchMapsUrl" in none, false);
  });

  it("an old unhandled order is expired", () => {
    assert.equal(view(order({ createdAt: minsAgo(61) })).status, "expired");
  });

  it("a confirmed order carries the bill, ready time and receipt number", () => {
    const o = order({
      status: "confirmed",
      handledAt: minsAgo(2),
      readyInMin: 20,
      confirmedDeliveryCharges: 150,
      deliveryPay: "bill",
      confirmedTotal: 2350,
      orderId: "web_abcdEFGH-1234-5678",
    });
    const v = view(o, { status: "completed", orderNumber: 41, printedOrderNumber: 40 });
    assert.equal(v.status, "confirmed");
    assert.equal(v.orderNumber, 40);
    assert.equal(v.deliveryCharges, 150);
    assert.equal(v.deliveryPay, "bill");
    assert.equal(v.confirmedTotal, 2350);
    assert.equal(v.readyAt, new Date(NOW.getTime() + 18 * 60_000).toISOString());
    assert.equal(view(o, { status: "completed", orderNumber: 41 }).orderNumber, 41);
    assert.equal(view(o).orderNumber, undefined);
  });

  it("once the sale is on the server, its bill wins (edited after Confirm)", () => {
    const o = order({
      status: "confirmed",
      handledAt: minsAgo(2),
      readyInMin: 20,
      confirmedDeliveryCharges: 150,
      confirmedTotal: 1800,
    });
    const edited = view(o, { status: "completed", orderNumber: 41, total: 1450, deliveryCharges: 100 });
    assert.equal(edited.confirmedTotal, 1450);
    assert.equal(edited.deliveryCharges, 100);
    const noCharge = view(o, { status: "completed", orderNumber: 41, total: 1300 });
    assert.equal(noCharge.deliveryCharges, 0);
    assert.equal(noCharge.discountAmount, undefined);
    assert.equal(view(o).confirmedTotal, 1800);
    // A discount given on the sale: its own row (subtotal + delivery − discount = total).
    const discounted = view(o, { status: "completed", orderNumber: 41, total: 1250, deliveryCharges: 100, discountAmount: 200 });
    assert.equal(discounted.discountAmount, 200);
    assert.equal(discounted.confirmedTotal, 1250);
  });

  it("a sale matching the web order: its items, no 'updated' flag, the web note is not a line note", () => {
    const o = order({ status: "confirmed", handledAt: minsAgo(2), readyInMin: 20, note: "Ring twice" });
    const v = view(o, {
      status: "completed",
      orderNumber: 41,
      orderType: "delivery",
      subtotal: 2200,
      total: 2350,
      deliveryCharges: 150,
      items: [
        { productId: "p1", productName: "Zinger", unitPrice: 500, qty: 2, lineTotal: 1000, note: "Web note: Ring twice" },
        { productId: "p2", productName: "Pizza", variationId: "l", variationLabel: "Large", unitPrice: 1200, qty: 1, lineTotal: 1200, note: "Extra cheese" },
      ],
    });
    assert.equal(v.orderType, "delivery");
    assert.deepEqual(v.lines, [
      { name: "Zinger", qty: 2, lineTotal: 1000 },
      { name: "Pizza", size: "Large", qty: 1, lineTotal: 1200, note: "Extra cheese" },
    ]);
    assert.equal(v.updatedByRestaurant, undefined);
    assert.equal(v.confirmedTotal, 2350);
  });

  it("a sale edited at the counter: its items, type and bill, flagged updatedByRestaurant", () => {
    const o = order({ status: "confirmed", orderType: "pickup", deliveryAddress: undefined, freeDelivery: undefined, handledAt: minsAgo(2), readyInMin: 20 });
    const v = view(o, {
      status: "completed",
      orderNumber: 42,
      orderType: "delivery",
      subtotal: 2900,
      taxAmount: 0,
      total: 3050,
      deliveryCharges: 150,
      items: [
        { productId: "p1", productName: "Zinger", unitPrice: 500, qty: 3, lineTotal: 1500 },
        { productId: "p2", productName: "Pizza", variationId: "l", variationLabel: "Large", unitPrice: 1200, qty: 1, lineTotal: 1200, note: "Extra cheese; Web note: No onions" },
        { productId: "p3", productName: "Fries", unitPrice: 200, qty: 1, lineTotal: 200 },
      ],
    });
    assert.equal(v.orderType, "delivery");
    assert.equal(v.updatedByRestaurant, true);
    assert.deepEqual(v.lines, [
      { name: "Zinger", qty: 3, lineTotal: 1500 },
      { name: "Pizza", size: "Large", qty: 1, lineTotal: 1200, note: "Extra cheese" },
      { name: "Fries", qty: 1, lineTotal: 200 },
    ]);
    assert.equal(v.subtotal, 2900);
    assert.equal(v.deliveryCharges, 150);
    assert.equal(v.confirmedTotal, 3050);
  });

  it("only the type changed (delivery → pickup): flagged; a takeaway / pickup sale is a pickup", () => {
    const o = order({ status: "confirmed", handledAt: minsAgo(2), readyInMin: 20 });
    const items = o.lines.map((l) => ({ ...l, lineTotal: l.unitPrice * l.qty }));
    for (const saleType of ["pickup", "takeaway"]) {
      const v = view(o, { status: "completed", orderType: saleType, total: 2200, subtotal: 2200, items });
      assert.equal(v.orderType, "pickup");
      assert.equal(v.updatedByRestaurant, true);
    }
    // Same lines in another order and same type: not an update.
    const same = view(o, { status: "completed", orderType: "delivery", total: 2200, subtotal: 2200, items: [...items].reverse() });
    assert.equal(same.updatedByRestaurant, undefined);
  });

  it("a removed line is an update; a waiting order never shows a sale", () => {
    const o = order({ status: "confirmed", handledAt: minsAgo(2), readyInMin: 20 });
    const v = view(o, {
      status: "completed",
      orderType: "delivery",
      total: 1000,
      subtotal: 1000,
      items: [{ productId: "p1", productName: "Zinger", unitPrice: 500, qty: 2, lineTotal: 1000 }],
    });
    assert.equal(v.updatedByRestaurant, true);
    assert.equal(v.lines.length, 1);
    const waiting = view(order(), { orderType: "pickup", total: 1, items: [] });
    assert.equal(waiting.orderType, "delivery");
    assert.equal(waiting.lines.length, 2);
    assert.equal(waiting.updatedByRestaurant, undefined);
  });

  it("a confirmed order whose sale was cancelled shows cancelled", () => {
    const o = order({ status: "confirmed", handledAt: minsAgo(2), readyInMin: 20 });
    const v = view(o, { status: "cancelled", orderNumber: 41 });
    assert.equal(v.status, "cancelled");
    assert.equal(v.readyAt, undefined);
  });

  it("a cancelled order carries its reason", () => {
    const v = view(order({ status: "cancelled", cancelReason: "busy", handledAt: minsAgo(1) }));
    assert.equal(v.status, "cancelled");
    assert.equal(v.cancelReason, "busy");
  });

  it("done (picked up / delivered) is completed at once", () => {
    const o = order({ status: "confirmed", handledAt: minsAgo(30), readyInMin: 20, fulfilment: "done", fulfilledAt: minsAgo(1) });
    assert.equal(view(o).status, "completed");
    assert.equal(webOrderStatusWithSale(o, undefined, NOW), "completed");
    // The sale cancelled afterwards still wins.
    assert.equal(webOrderStatusWithSale(o, { status: "cancelled" }, NOW), "cancelled");
  });

  it("cancelled by the customer carries that reason", () => {
    const v = view(order({ status: "cancelled", cancelReason: "customer", handledAt: minsAgo(1) }));
    assert.equal(v.status, "cancelled");
    assert.equal(v.cancelReason, "customer");
  });

  it("fulfilment shows ready / out", () => {
    const o = order({ status: "confirmed", handledAt: minsAgo(30), readyInMin: 20, fulfilment: "out", fulfilledAt: minsAgo(1) });
    assert.equal(view(o).status, "out");
  });
});

describe("branchPlace", () => {
  it("uses the pin when the branch has one", () => {
    const p = branchPlace("G-13", { name: "Brovo Bites G-13", address: "Main Double Road", latitude: 33.6514049, longitude: 72.9771488 });
    assert.equal(p.address, "Main Double Road");
    assert.match(p.mapsUrl, /^https:\/\/www\.google\.com\/maps\?q=/);
    assert.match(p.mapsUrl, /ll=33\.6514049,72\.9771488/);
  });

  it("falls back to a name / address search without a pin", () => {
    const p = branchPlace("G-13", { address: "Main Double Road", latitude: null, longitude: "" });
    assert.equal(p.mapsUrl, `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent("G-13, Main Double Road")}`);
  });

  it("no branch doc → nothing", () => {
    assert.deepEqual(branchPlace("G-13", undefined), { address: "", mapsUrl: "" });
  });
});
