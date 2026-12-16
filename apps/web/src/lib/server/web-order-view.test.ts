/**
 * The customer's view of a web order + the secret check.
 * Run: (cd apps/web && npx tsx --test src/lib/server/web-order-view.test.ts)
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { CUSTOM_DEAL_ID, type CartLine, type WebOrder } from "@bravobites/domain";
import { publicLinesFromItems } from "@/lib/web-orders/bill-lines";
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
  it("payment: the customer's choice, then the sale's method; paid only once the sale isn't pending", () => {
    const pay = (o: WebOrder, sale?: Record<string, unknown>) => {
      const v = view(o, sale);
      return [v.payBy, v.paid ?? false];
    };
    const easy = order({ payBy: "easypaisa" });
    assert.deepEqual(pay(order()), ["cash", false]);
    assert.deepEqual(pay(easy), ["easypaisa", false]);
    const done = { ...easy, status: "confirmed" as const, handledAt: minsAgo(2), readyInMin: 20 };
    assert.deepEqual(pay(done), ["easypaisa", false]); // the sale is still on its way
    const sale = { status: "completed", total: 2200, paymentMethod: "digital" };
    assert.deepEqual(pay(done, { ...sale, paymentStatus: "pending" }), ["easypaisa", false]);
    assert.deepEqual(pay(done, sale), ["easypaisa", true]);
    assert.deepEqual(pay(done, { ...sale, paymentMethod: "cash", paymentStatus: "pending" }), ["cash", false]);
    assert.deepEqual(pay(done, { ...sale, status: "cancelled" }), ["easypaisa", false]);
  });

  it("shows a waiting order without staff or customer details", () => {
    const v = view(order({ handledByName: "Staff" }));
    assert.equal(v.status, "waiting");
    assert.equal(v.branchPhone, "051111");
    assert.deepEqual(v.lines, [
      { name: "Zinger", qty: 2, lineTotal: 1000 },
      { name: "Pizza", size: "Large", qty: 1, lineTotal: 1200, note: "Extra cheese" },
    ]);
    const json = JSON.stringify(v);
    // The address goes back to the device that placed it (it can correct it there); nothing else about them does.
    assert.equal(v.deliveryAddress, "House 1");
    for (const pii of ["Staff", "03001234567", "Ali"]) assert.equal(json.includes(pii), false);
    assert.equal(v.readyAt, undefined);
    assert.equal(v.orderNumber, undefined);
    assert.equal(v.branchAddress, undefined);
    assert.equal(v.branchMapsUrl, undefined);
  });

  it("the delivery address: theirs, then the sale's; none for a pickup or while the sale is on its way", () => {
    const done = { status: "confirmed" as const, handledAt: minsAgo(2), readyInMin: 20 };
    const sale = { status: "completed", total: 2200, orderType: "delivery", deliveryAddress: "House 1, fixed" };
    assert.equal(view(order({ ...done }), sale).deliveryAddress, "House 1, fixed");
    assert.equal(view(order({ ...done })).deliveryAddress, undefined);
    assert.equal(view(order({ ...done }), { ...sale, orderType: "pickup" }).deliveryAddress, undefined);
    assert.equal(view(order({ orderType: "pickup" })).deliveryAddress, undefined);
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

describe("toPublicView — deal contents and the Confirm snapshot", () => {
  /** A menu deal as the website sends it (addToCart: parts snapshot, the drink picked). */
  const deal = (drink = "Fizzup 350ml", over: Partial<CartLine> = {}): CartLine => ({
    key: "d1",
    productId: "d1",
    productName: "Deal 1",
    unitPrice: 900,
    qty: 1,
    parts: [
      { productId: "p1", label: "Zinger", qty: 1 },
      { productId: "p3", label: "Fries", qty: 1 },
      { productId: drink === "Fizzup 350ml" ? "c1" : "c2", label: drink, qty: 1, choiceOf: "Chilled Drink" },
    ],
    ...over,
  });
  const confirmedAt = { status: "confirmed" as const, handledAt: minsAgo(2), readyInMin: 20 };
  const saleItem = (l: CartLine, over: Record<string, unknown> = {}) => ({
    productId: l.productId,
    productName: l.productName,
    unitPrice: l.unitPrice,
    qty: l.qty,
    lineTotal: l.unitPrice * l.qty,
    ...(l.parts ? { parts: l.parts, changed: false } : {}),
    ...over,
  });

  it("before Confirm a deal shows what is inside, the pick included", () => {
    const v = view(order({ lines: [deal()], subtotal: 900, total: 900 }));
    assert.deepEqual(v.lines, [{ name: "Deal 1", qty: 1, lineTotal: 900, parts: ["1x Zinger", "1x Fries", "1x Fizzup 350ml"] }]);
  });

  it("a sale with a changed deal and a custom deal: contents, 'No …', custom flag; the web note stays off", () => {
    const o = order({ ...confirmedAt, lines: [deal()], subtotal: 900, total: 900 });
    const v = view(o, {
      status: "completed",
      orderType: "delivery",
      subtotal: 1500,
      total: 1500,
      items: [
        {
          productId: "d1",
          productName: "Deal 1",
          unitPrice: 1000,
          qty: 1,
          lineTotal: 1000,
          note: "Web note: Ring twice",
          changed: true,
          parts: [
            { productId: "p1", label: "Zinger", qty: 1 },
            { productId: "p3", label: "Fries", qty: 0 },
            { productId: "p4", label: "Nuggets (3 pcs)", qty: 1, pieces: 3, pack: 6, price: 100 },
            { productId: "c1", label: "Fizzup 350ml", qty: 1, choiceOf: "Chilled Drink" },
          ],
        },
        {
          productId: CUSTOM_DEAL_ID,
          productName: "Custom Deal",
          unitPrice: 500,
          qty: 1,
          lineTotal: 500,
          changed: true,
          parts: [
            { productId: "p1", label: "Zinger", qty: 1, price: 400 },
            { productId: "c1", label: "Fizzup 350ml", qty: 1, price: 100 },
          ],
        },
      ],
    });
    assert.deepEqual(v.lines, [
      { name: "Deal 1", qty: 1, lineTotal: 1000, parts: ["1x Zinger", "No Fries", "Nuggets (3 pcs)", "1x Fizzup 350ml"], custom: true },
      { name: "Custom Deal", qty: 1, lineTotal: 500, parts: ["1x Zinger", "1x Fizzup 350ml"], custom: true },
    ]);
    assert.equal(v.updatedByRestaurant, true);
    assert.equal(JSON.stringify(v).includes("Web note"), false);
  });

  it("a drink swapped at the same price is an update; the same deal as sent is not", () => {
    const o = order({ ...confirmedAt, lines: [deal()], subtotal: 900, total: 900 });
    const sale = (l: CartLine) => ({ status: "completed", orderType: "delivery", subtotal: 900, total: 900, items: [saleItem(l)] });
    const swapped = view(o, sale(deal("Cola 345ml")));
    assert.equal(swapped.updatedByRestaurant, true);
    assert.deepEqual(swapped.lines[0]!.parts, ["1x Zinger", "1x Fries", "1x Cola 345ml"]);
    // The sale's parts went through cleanParts (no undefined, noStock kept): still the same deal.
    const same = view(o, {
      ...sale(deal()),
      items: [saleItem(deal(), { parts: deal().parts!.map((p) => ({ ...p, noStock: p.choiceOf ? undefined : false })) })],
    });
    assert.equal(same.updatedByRestaurant, undefined);
    assert.equal(same.lines[0]!.custom, undefined);
  });

  it("confirmed, sale not on the server yet: the Confirm snapshot is the bill and adds up", () => {
    const sent = [deal()];
    const o = order({
      ...confirmedAt,
      orderType: "delivery",
      lines: sent,
      subtotal: 900,
      total: 900,
      confirmedDeliveryCharges: 150,
      confirmedTotal: 1250,
      confirmedLines: [
        { name: "Deal 1", qty: 1, lineTotal: 1000, parts: ["1x Zinger", "No Fries", "1x Cola 345ml"], custom: true },
        { name: "Fries", size: "Large", qty: 1, lineTotal: 300 },
      ],
      confirmedSubtotal: 1300,
      confirmedTaxAmount: 0,
      confirmedDiscount: 200,
      confirmedOrderType: "delivery",
    });
    const v = view(o);
    assert.deepEqual(v.lines, o.confirmedLines);
    assert.equal(v.subtotal, 1300);
    assert.equal(v.taxAmount, 0);
    assert.equal(v.discountAmount, 200);
    assert.equal(v.deliveryCharges, 150);
    assert.equal(v.confirmedTotal, 1250);
    assert.equal(v.subtotal + v.taxAmount + v.deliveryCharges! - v.discountAmount!, v.confirmedTotal);
    assert.equal(v.orderType, "delivery");
    assert.equal(v.updatedByRestaurant, true);
    // A sale that has no total yet (half-written) doesn't count: still the snapshot.
    assert.deepEqual(view(o, { status: "completed" }).lines, o.confirmedLines);
  });

  it("a snapshot equal to what was sent is not an update; only the type changed is", () => {
    const sent = [deal(), { key: "p3", productId: "p3", productName: "Fries", unitPrice: 200, qty: 2, note: "Crispy" }];
    const base = order({ ...confirmedAt, orderType: "pickup", lines: sent, subtotal: 1300, total: 1300, confirmedTotal: 1300 });
    // The POS builds the snapshot from its sale lines: the web note on line 1 is not shown.
    const saleLines = [{ ...sent[0]!, note: "Web note: Ring twice" }, sent[1]!];
    const same = view({ ...base, confirmedLines: publicLinesFromItems(saleLines), confirmedSubtotal: 1300, confirmedOrderType: "pickup" });
    assert.equal(same.updatedByRestaurant, undefined);
    assert.equal(same.lines[0]!.note, undefined);
    assert.equal(same.lines[1]!.note, "Crispy");
    const typed = view({ ...base, confirmedLines: publicLinesFromItems(sent), confirmedOrderType: "delivery" });
    assert.equal(typed.orderType, "delivery");
    assert.equal(typed.updatedByRestaurant, true);
    // No snapshot subtotal: the lines' sum.
    assert.equal(view({ ...base, confirmedLines: publicLinesFromItems(sent) }).subtotal, 1300);
  });

  it("the sale on the server wins over the snapshot (later edits show)", () => {
    const o = order({
      ...confirmedAt,
      lines: [deal()],
      subtotal: 900,
      total: 900,
      confirmedTotal: 1000,
      confirmedLines: [{ name: "Deal 1", qty: 1, lineTotal: 1000, parts: ["1x Zinger"], custom: true }],
      confirmedSubtotal: 1000,
      confirmedDiscount: 50,
      confirmedOrderType: "pickup",
    });
    const v = view(o, {
      status: "completed",
      orderType: "delivery",
      subtotal: 1800,
      total: 1800,
      items: [saleItem(deal(), { qty: 2, lineTotal: 1800 })],
    });
    assert.equal(v.lines[0]!.qty, 2);
    assert.equal(v.subtotal, 1800);
    assert.equal(v.confirmedTotal, 1800);
    assert.equal(v.discountAmount, undefined);
    assert.equal(v.orderType, "delivery");
  });

  it("a waiting order ignores any snapshot; a confirmed one without a snapshot shows what was sent", () => {
    const snap = { confirmedLines: [{ name: "X", qty: 1, lineTotal: 1 }], confirmedSubtotal: 1, confirmedDiscount: 5 };
    const waiting = view(order(snap));
    assert.equal(waiting.lines.length, 2);
    assert.equal(waiting.discountAmount, undefined);
    const old = view(order({ ...confirmedAt, confirmedTotal: 2200 }));
    assert.deepEqual(old.lines.map((l) => l.name), ["Zinger", "Pizza"]);
    assert.equal(old.updatedByRestaurant, undefined);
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
