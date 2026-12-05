/**
 * "Your order was updated" on the customer's page: the bill fingerprint and when it is news.
 * Run: (cd apps/web && npx tsx --test src/components/web-order/order-alerts.test.ts)
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { WebOrderBillLine } from "@bravobites/domain";
import type { PublicWebOrderView } from "@/lib/web-orders/api-types";
import { billSignature } from "@/lib/web-orders/bill-lines";
import { billMark, isBillNews, updatedAlertText } from "./order-alerts";

const burger: WebOrderBillLine = { name: "Zinger", qty: 1, lineTotal: 500 };
const deal: WebOrderBillLine = { name: "Deal 1", qty: 1, lineTotal: 650, parts: ["1x Zinger", "Cola"] };

const view = (over: Partial<PublicWebOrderView> = {}): PublicWebOrderView =>
  ({
    id: "w1",
    status: "confirmed",
    orderType: "pickup",
    branchName: "Main",
    branchPhone: "",
    createdAt: "2026-12-05T10:00:00.000Z",
    lines: [burger, deal],
    subtotal: 1150,
    taxAmount: 0,
    total: 1150,
    confirmedTotal: 1150,
    ...over,
  }) as PublicWebOrderView;

describe("billSignature", () => {
  it("same bill in another order = same fingerprint; short", () => {
    const a = billSignature([burger, deal], 1150, "pickup");
    assert.equal(a, billSignature([deal, burger], 1150, "pickup"));
    assert.ok(a.length <= 16);
  });

  it("a drink swap, a qty, the total or the type each change it", () => {
    const a = billSignature([burger, deal], 1150, "pickup");
    assert.notEqual(a, billSignature([burger, { ...deal, parts: ["1x Zinger", "Fizzup"] }], 1150, "pickup"));
    assert.notEqual(a, billSignature([{ ...burger, qty: 2, lineTotal: 1000 }, deal], 1650, "pickup"));
    assert.notEqual(a, billSignature([burger, deal], 1050, "pickup"));
    assert.notEqual(a, billSignature([burger, deal], 1150, "delivery"));
    assert.notEqual(a, billSignature([burger, { ...deal, custom: true }], 1150, "pickup"));
  });
});

describe("billMark / isBillNews", () => {
  it("no mark before Confirm or once cancelled", () => {
    assert.equal(billMark(view({ status: "waiting" })), null);
    assert.equal(billMark(view({ status: "cancelled" })), null);
    assert.equal(billMark(view({ status: "expired" })), null);
    assert.ok(billMark(view({ status: "ready" })));
  });

  it("uses the confirmed total (the sale's) when there is one", () => {
    assert.notEqual(billMark(view()), billMark(view({ confirmedTotal: 1250 })));
    assert.equal(billMark(view({ total: 999 })), billMark(view()));
  });

  it("news only for the same status with another bill already seen", () => {
    const a = billMark(view())!;
    const b = billMark(view({ lines: [burger], confirmedTotal: 500 }))!;
    assert.equal(isBillNews("confirmed", "confirmed", a, b), true);
    assert.equal(isBillNews("confirmed", "confirmed", a, a), false);
    // First sight: remembered only.
    assert.equal(isBillNews("confirmed", "confirmed", undefined, b), false);
    // A new status is its own alert.
    assert.equal(isBillNews("waiting", "confirmed", undefined, b), false);
    assert.equal(isBillNews("confirmed", "ready", a, b), false);
    // Cancelled: no bill.
    assert.equal(isBillNews("cancelled", "cancelled", a, null), false);
  });

  it("alert text names the order", () => {
    const t = (k: string) =>
      ({ woOrderNumber: "Order #{n}", woSiteYourOrder: "Your order", woSiteAlertUpdated: "{order} was updated" })[k] ?? k;
    assert.equal(updatedAlertText(t as never, view({ orderNumber: 12 })), "Order #12 was updated");
    assert.equal(updatedAlertText(t as never, view()), "Your order was updated");
  });
});
