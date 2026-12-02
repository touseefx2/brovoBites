import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { usableDraft, type WebCheckoutDraft } from "./cart";

const draft = (over: Partial<WebCheckoutDraft> = {}): WebCheckoutDraft => ({
  orderType: "delivery",
  name: "Ali",
  phone: "03001234567",
  address: "House 1",
  note: "",
  contactOpen: true,
  basePhone: "03001234567",
  ...over,
});

describe("usableDraft", () => {
  const saved = { name: "Ali", phone: "03001234567" };
  it("no draft → none", () => {
    assert.equal(usableDraft(null, saved), null);
  });
  it("Change opened but name + number as saved → the Ordering-as card again", () => {
    assert.equal(usableDraft(draft(), saved)?.contactOpen, false);
  });
  it("a typed new number stays open", () => {
    const d = usableDraft(draft({ phone: "03119998887" }), saved);
    assert.equal(d?.contactOpen, true);
    assert.equal(d?.phone, "03119998887");
  });
  it("saved details changed since (another number / log out) → the draft is old", () => {
    assert.equal(usableDraft(draft(), { name: "Ali", phone: "12345" }), null);
    assert.equal(usableDraft(draft(), null), null);
  });
  it("first order (nothing saved): the typed draft is kept", () => {
    const d = usableDraft(draft({ basePhone: "", contactOpen: true }), null);
    assert.equal(d?.contactOpen, true);
    assert.equal(d?.address, "House 1");
  });
});
