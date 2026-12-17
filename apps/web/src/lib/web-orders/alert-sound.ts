/**
 * The POS web-order alerts: a short bell, then a voice says which order (Urdu).
 *  - NEW order: a doorbell "ting-tong" (G6 → C6, ~0.9 s), then
 *    "Naya order aaya hai. Order number 4 8 2 1, Ali Khan."
 *  - Customer CANCELLED: a low "dun-dun-dun" (E5 C5 A4, ~0.8 s), then
 *    "Order number 4 8 2 1, Ali Khan, customer ne cancel kar diya hai."
 * The tunes are synthesised (no file to load: instant, works offline), loud
 * through a compressor for a noisy counter. The voice is the browser's speech:
 * an Urdu voice, else Hindi (same spoken words; Mac: Lekha, offline), else
 * English (see alert-speech.ts). Played once per order (no repeating reminder).
 * Browsers keep audio locked until a click / key press: `unlockAlertAudio()`
 * must run from one (see useWebOrderAlert).
 */
import { cancelSpeech, newOrderSpeech, pickVoice, type SpeechLang, type SpokenOrder } from "./alert-speech";

let ctx: AudioContext | null = null;
let bus: AudioNode | null = null;

/** Loud, but under the compressor's ceiling (never clips). */
const PEAK = 0.85;
/** The voice starts when the bell has rung out. */
const SPEAK_AFTER_MS = 900;

/** The shared AudioContext (created on first use; null on the server / no WebAudio). */
export function alertAudioContext(): AudioContext | null {
  if (ctx) return ctx;
  if (typeof window === "undefined") return null;
  const Ctor =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Ctor) return null;
  try {
    ctx = new Ctor();
  } catch {
    return null;
  }
  return ctx;
}

/** Resume the context (call from a click / key press). True = sound can play. */
export async function unlockAlertAudio(): Promise<boolean> {
  const c = alertAudioContext();
  if (!c) return false;
  if (c.state !== "running") {
    try {
      await c.resume();
    } catch {}
  }
  // Voices load in the background: ask once now so the first alert has one.
  try {
    window.speechSynthesis?.getVoices();
  } catch {}
  return c.state === "running";
}

function output(c: AudioContext): AudioNode {
  if (bus) return bus;
  const comp = c.createDynamicsCompressor();
  comp.threshold.value = -10;
  comp.knee.value = 10;
  comp.ratio.value = 4;
  comp.attack.value = 0.002;
  comp.release.value = 0.2;
  comp.connect(c.destination);
  bus = comp;
  return comp;
}

/** One bell-like note: the tone + an overtone that dies fast (a clear "ding"). */
function note(c: AudioContext, out: AudioNode, hz: number, at: number, peak: number, decay: number, overtone: number) {
  for (const p of [
    { mult: 1, level: 1, decay },
    { mult: overtone, level: 0.22, decay: decay * 0.3 },
  ]) {
    const osc = c.createOscillator();
    const gain = c.createGain();
    osc.type = "sine";
    osc.frequency.value = hz * p.mult;
    gain.gain.setValueAtTime(0.0001, at);
    gain.gain.exponentialRampToValueAtTime(Math.max(0.0002, peak * p.level), at + 0.006);
    gain.gain.exponentialRampToValueAtTime(0.0001, at + p.decay);
    osc.connect(gain).connect(out);
    osc.start(at);
    osc.stop(at + p.decay + 0.05);
  }
}

function running(): AudioContext | null {
  const c = ctx;
  return c && c.state === "running" ? c : null;
}

/** NEW order: a doorbell "ting-tong" — G6 then C6, bell overtone (~0.9 s). */
function newOrderTune(c: AudioContext) {
  const out = output(c);
  const t0 = c.currentTime + 0.03;
  note(c, out, 1567.98, t0, PEAK, 0.5, 2.76);
  note(c, out, 1046.5, t0 + 0.28, PEAK, 0.65, 2.76);
}

/** CANCEL: a low falling "dun-dun-dun" — E5 C5 A4 (~0.8 s), clearly not a new order. */
function cancelTune(c: AudioContext) {
  const out = output(c);
  const t0 = c.currentTime + 0.03;
  [659.25, 523.25, 440].forEach((hz, i) => note(c, out, hz, t0 + i * 0.16, PEAK, i === 2 ? 0.5 : 0.22, 3));
}

let voiceWait: Promise<void> | null = null;
/** The voices list (it is empty for a moment after the page loads). */
function voicesReady(): Promise<void> {
  const s = window.speechSynthesis;
  if (!s || s.getVoices().length > 0) return Promise.resolve();
  voiceWait ??= new Promise<void>((resolve) => {
    const done = () => {
      s.removeEventListener("voiceschanged", done);
      resolve();
    };
    s.addEventListener("voiceschanged", done);
    window.setTimeout(done, 1500);
  });
  return voiceWait;
}

/** Say it (after the bell), in the picked voice's language. Nothing when the browser has no speech. */
function speak(line: (lang: SpeechLang) => string) {
  if (typeof window === "undefined" || !("speechSynthesis" in window)) return;
  window.setTimeout(() => {
    void voicesReady().then(() => {
      try {
        const s = window.speechSynthesis;
        const picked = pickVoice(s.getVoices());
        const lang: SpeechLang = picked?.lang ?? "ur";
        const text = line(lang);
        if (!text) return;
        const u = new SpeechSynthesisUtterance(text);
        if (picked) u.voice = picked.voice;
        u.lang = picked?.voice.lang ?? "ur-PK";
        u.rate = 1.1;
        u.pitch = 1;
        u.volume = 1;
        // Chrome can stay paused after the tab was in the background.
        s.resume();
        s.speak(u);
      } catch {}
    });
  }, SPEAK_AFTER_MS);
}

/** NEW order(s): the tune, then the voice names them. No-op while audio is locked. */
export function playNewOrderRingtone(orders: readonly SpokenOrder[] = []): void {
  const c = running();
  if (!c) return;
  newOrderTune(c);
  if (orders.length) speak((lang) => newOrderSpeech(orders, lang));
}

/** A customer cancelled: the cancel tune, then the voice says which. No-op while audio is locked. */
export function playCustomerCancelSound(orders: readonly SpokenOrder[] = []): void {
  const c = running();
  if (!c) return;
  cancelTune(c);
  if (orders.length) speak((lang) => cancelSpeech(orders, lang));
}
