import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { webOrderRef } from "@bravobites/domain";
import { cancelSpeech, newOrderSpeech, pickVoice, spokenName, spokenRef } from "./alert-speech";

const ref = (id: string) => webOrderRef(id).split("").join(" ");

describe("alert speech", () => {
  it("reads the ref digit by digit and a clean name", () => {
    assert.match(spokenRef("abc"), /^\d \d \d \d$/);
    assert.equal(spokenName("  Ali   Khan 😀 0300-1234567 "), "Ali Khan");
    assert.equal(spokenName("محمد علی"), "محمد علی");
    assert.ok(spokenName("A".repeat(10) + " " + "B".repeat(30)).length <= 32);
  });
  it("says it in Urdu: new order, then order number and name", () => {
    assert.equal(newOrderSpeech([{ id: "a1", customerName: "Ali" }], "ur"), `نیا آرڈر آیا ہے۔ آرڈر نمبر ${ref("a1")}، Ali۔`);
    assert.equal(newOrderSpeech([{ id: "a1", customerName: "Ali" }], "hi"), `नया ऑर्डर आया है। ऑर्डर नंबर ${ref("a1")}, Ali।`);
    assert.equal(cancelSpeech([{ id: "a1", customerName: "Sara" }], "ur"), `آرڈر نمبر ${ref("a1")}، Sara، کسٹمر نے کینسل کر دیا ہے۔`);
    assert.equal(cancelSpeech([{ id: "a1", customerName: "" }], "hi"), `ऑर्डर नंबर ${ref("a1")}, कस्टमर ने कैंसल कर दिया है।`);
    assert.equal(newOrderSpeech([{ id: "a1", customerName: "Ali" }], "en"), `New web order. Order number ${ref("a1")}, Ali.`);
  });
  it("two in full, more as a count", () => {
    assert.match(newOrderSpeech([{ id: "a", customerName: "A" }, { id: "b", customerName: "B" }], "hi"), /^2 नए ऑर्डर आए हैं। ऑर्डर नंबर .*, A। ऑर्डर नंबर .*, B।$/);
    assert.equal(newOrderSpeech([1, 2, 3].map((n) => ({ id: `x${n}`, customerName: "Z" })), "ur"), "3 نئے آرڈر آئے ہیں۔");
    assert.equal(cancelSpeech([1, 2, 3].map((n) => ({ id: `x${n}`, customerName: "Z" })), "en"), "3 orders cancelled by the customer.");
    assert.equal(newOrderSpeech([]), "");
  });
  it("picks Urdu, else Hindi (same words), else English; a voice on this PC first", () => {
    const v = (name: string, lang: string, localService = true) => ({ name, lang, localService });
    assert.equal(pickVoice([v("Samantha", "en-US"), v("Lekha", "hi-IN"), v("Google हिन्दी", "hi-IN", false)])?.voice.name, "Lekha");
    assert.equal(pickVoice([v("Lekha", "hi-IN"), v("Uzma", "ur-PK", false)])?.lang, "ur");
    assert.equal(pickVoice([v("Rishi", "en-IN"), v("Samantha", "en-US")])?.voice.name, "Rishi");
    assert.equal(pickVoice([v("Zarvox", "en-US"), v("Thomas", "fr-FR")]), null);
  });
});
