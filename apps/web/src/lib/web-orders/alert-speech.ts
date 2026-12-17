/**
 * What the POS says out loud after the alert bell, in Urdu:
 *   new:    "نیا آرڈر آیا ہے۔ آرڈر نمبر 4 8 2 1۔ Ali Khan"
 *   cancel: "آرڈر نمبر 4 8 2 1، Ali Khan، کسٹمر نے کینسل کر دیا ہے"
 * Spoken Urdu and Hindi are the same, and few PCs have an Urdu voice, so a Hindi
 * voice (Mac: Lekha, on the PC — works offline) says the same words written in
 * Devanagari. No Urdu / Hindi voice at all: the English line. Short on purpose
 * (a busy counter). Pure text + voice choice here (unit-tested,
 * alert-speech.test.ts); the speaking itself is in alert-sound.ts.
 */
import { webOrderRef } from "@bravobites/domain";

export interface SpokenOrder {
  id: string;
  customerName: string;
}

export type SpeechLang = "ur" | "hi" | "en";

/** "4821" → "4 8 2 1": read digit by digit, not "four thousand…". */
export function spokenRef(id: string): string {
  return webOrderRef(id).split("").join(" ");
}

/** A name as it can be read out: letters and spaces only, short (it is typed by the customer). */
export function spokenName(raw: string): string {
  const name = raw
    .normalize("NFKC")
    .replace(/[^\p{L}\p{M}' .-]/gu, " ")
    .split(/\s+/)
    // A word without a letter ("-", ".") is not read.
    .filter((w) => /\p{L}/u.test(w))
    .join(" ");
  return name.length > 32 ? name.slice(0, 32).replace(/\s+\S*$/, "") : name;
}

const WORDS = {
  ur: { newOne: "نیا آرڈر آیا ہے۔", newN: (n: number) => `${n} نئے آرڈر آئے ہیں۔`, num: "آرڈر نمبر", cancelled: "کسٹمر نے کینسل کر دیا ہے۔", cancelledN: (n: number) => `${n} آرڈر کسٹمر نے کینسل کر دیے ہیں۔`, sep: "، ", end: "۔" },
  hi: { newOne: "नया ऑर्डर आया है।", newN: (n: number) => `${n} नए ऑर्डर आए हैं।`, num: "ऑर्डर नंबर", cancelled: "कस्टमर ने कैंसल कर दिया है।", cancelledN: (n: number) => `${n} ऑर्डर कस्टमर ने कैंसल कर दिए हैं।`, sep: ", ", end: "।" },
  en: { newOne: "New web order.", newN: (n: number) => `${n} new web orders.`, num: "Order number", cancelled: "cancelled by the customer.", cancelledN: (n: number) => `${n} orders cancelled by the customer.`, sep: ", ", end: "." },
} as const;

/** "Order number 4 8 2 1, Ali Khan" */
function numberAndName(o: SpokenOrder, lang: SpeechLang): string {
  const w = WORDS[lang];
  const name = spokenName(o.customerName);
  return `${w.num} ${spokenRef(o.id)}${name ? `${w.sep}${name}` : ""}`;
}

/** New orders: one or two said in full, more as a count (never a long speech). */
export function newOrderSpeech(orders: readonly SpokenOrder[], lang: SpeechLang = "ur"): string {
  const w = WORDS[lang];
  if (orders.length === 0) return "";
  if (orders.length > 2) return w.newN(orders.length);
  const head = orders.length === 1 ? w.newOne : w.newN(2);
  return `${head} ${orders.map((o) => `${numberAndName(o, lang)}${w.end}`).join(" ")}`;
}

/** Customer cancels: "Order number 4 8 2 1, Ali Khan, customer ne cancel kar diya hai." */
export function cancelSpeech(orders: readonly SpokenOrder[], lang: SpeechLang = "ur"): string {
  const w = WORDS[lang];
  if (orders.length === 0) return "";
  if (orders.length > 2) return w.cancelledN(orders.length);
  return orders.map((o) => `${numberAndName(o, lang)}${w.sep}${w.cancelled}`).join(" ");
}

interface VoiceLike {
  name: string;
  lang: string;
  localService: boolean;
}

const langOf = (v: VoiceLike): SpeechLang | null =>
  /^ur([-_]|$)/i.test(v.lang) ? "ur" : /^hi([-_]|$)/i.test(v.lang) ? "hi" : /^en([-_]|$)/i.test(v.lang) ? "en" : null;

/** Clear, natural voices (macOS / Windows / Chrome), best first. */
const GOOD = ["Lekha", "Google हिन्दी", "Microsoft Swara", "Microsoft Kalpana", "Rishi", "Samantha", "Karen", "Daniel", "Microsoft Aria", "Microsoft Jenny", "Google UK English Female", "Google US English"];
const NOVELTY = /compact|novelty|whisper|bells|bubbles|zarvox|trinoids|bad news|good news|jester|organ|cellos|boing|albert|fred|junior|ralph|kathy|superstar/i;

/**
 * The voice to speak with, and the language of its line: Urdu, else Hindi (the
 * same spoken words), else English; one ON this PC first in each (works offline).
 */
export function pickVoice<V extends VoiceLike>(voices: readonly V[]): { voice: V; lang: SpeechLang } | null {
  const rank: Record<SpeechLang, number> = { ur: 3000, hi: 2000, en: 1000 };
  let best: { voice: V; lang: SpeechLang; s: number } | null = null;
  for (const v of voices) {
    const lang = langOf(v);
    if (!lang || NOVELTY.test(v.name)) continue;
    let s = rank[lang];
    if (v.localService) s += 100;
    if (lang === "en" && /^en[-_]IN$/i.test(v.lang)) s += 40;
    const g = GOOD.findIndex((n) => v.name.startsWith(n));
    if (g >= 0) s += 30 - g;
    if (!best || s > best.s) best = { voice: v, lang, s };
  }
  return best ? { voice: best.voice, lang: best.lang } : null;
}
