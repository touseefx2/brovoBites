/**
 * Website orders in the owner report: confirmed web sales (orders/web_<id>)
 * are normal sales — in the totals and Pickup / Delivery — plus their own
 * "Website orders" line (screen, print, PDF, email all use this HTML).
 * Run: pnpm --filter web exec tsx --test src/lib/owner-report-web.test.ts
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Order } from "@bravobites/domain";
import { translator } from "@/i18n/dictionaries";
import { computeOwnerReport } from "./owner-report";
import { buildOwnerReportHtml } from "./print-owner-report";

const FROM = new Date("2026-11-25T10:00:00.000Z");
const TO = new Date("2026-11-26T05:00:00.000Z");
const AT = "2026-11-25T12:00:00.000Z";

let n = 0;
function order(over: Partial<Order>): Order {
  n += 1;
  return {
    id: `o${n}`,
    branchId: "b1",
    orderNumber: n,
    items: [],
    subtotal: over.total ?? 1000,
    total: 1000,
    paymentMethod: "cash",
    status: "completed",
    createdBy: "staff1",
    createdByName: "Ali",
    createdAt: AT,
    ...over,
  };
}

function report(orders: Order[]) {
  return computeOwnerReport({
    orders,
    expenses: [],
    logs: [],
    drawers: [],
    from: FROM,
    to: TO,
    fromKey: "2026-11-25",
    toKey: "2026-11-25",
  });
}

function html(r: ReturnType<typeof report>, format: "a4" | "slip") {
  return buildOwnerReportHtml({
    report: r,
    t: translator("en"),
    locale: "en",
    multiDay: false,
    format,
    shopName: "Shop",
    periodLabel: "Today",
  });
}

describe("owner report — website orders", () => {
  const orders = [
    order({ id: "web_abcdEFGH12345678", total: 1500, orderType: "delivery", paymentStatus: "pending" }),
    order({ id: "web_bcdeFGHI12345678", total: 500, orderType: "pickup" }),
    order({ id: "web_cdefGHIJ12345678", total: 9000, orderType: "pickup", status: "cancelled" }),
    order({ total: 2000, orderType: "dine-in" }),
  ];

  it("web sales are in the totals, Pickup / Delivery and their own line; a cancelled one only in cancels", () => {
    const r = report(orders);
    assert.equal(r.totals.orders, 3);
    assert.equal(r.totals.gross, 4000);
    assert.equal(r.totals.cancelledOrders, 1);
    assert.deepEqual(r.day.webSales, { orders: 2, amount: 2000 });
    const type = (t: string) => r.byType.find((x) => x.type === t);
    assert.deepEqual(type("pickup"), { type: "pickup", orders: 1, amount: 500 });
    assert.deepEqual(type("delivery"), { type: "delivery", orders: 1, amount: 1500 });
    // Cash on delivery not marked paid yet: payment pending, not cash.
    assert.deepEqual(r.unpaid, { orders: 1, amount: 1500 });
  });

  it("print / PDF: a Website orders line with count, amount and share", () => {
    for (const format of ["a4", "slip"] as const) {
      const out = html(report(orders), format);
      assert.match(out, /Website orders · <bdi class="var">2<\/bdi> orders · <bdi dir="ltr" class="num">Rs 2,000<\/bdi> · <bdi dir="ltr" class="num">50<\/bdi>%/);
      assert.match(out, /Already counted in Pickup \/ Delivery\./);
    }
  });

  it("no web sales: no line", () => {
    const out = html(report([order({ total: 700 })]), "a4");
    assert.doesNotMatch(out, /Website orders/);
  });
});
