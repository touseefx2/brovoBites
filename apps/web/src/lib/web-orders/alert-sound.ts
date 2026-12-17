/**
 * The POS web-order alerts: a short chime, then a voice says which order (Urdu).
 *  - NEW order: a bright vibraphone arpeggio C6 E6 G6 C7, played twice (the
 *    "order in" chime of delivery tablets, ~1.5 s), then
 *    "Naya order aaya hai. Order number 4 8 2 1, Ali Khan."
 *  - Customer CANCELLED: a soft wooden two-tone falling G5 → E♭5, twice
 *    (~1.1 s; clearly not a new order), then
 *    "Order number 4 8 2 1, Ali Khan, customer ne cancel kar diya hai."
 * The tunes are synthesised (no file to load: instant, works offline), with a
 * little room echo, loud through a compressor for a noisy counter. The voice is the browser's speech:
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
/** The voice starts when the chime has rung out (ms after it starts). */
const SPEAK_AFTER_NEW_MS = 1450;
const SPEAK_AFTER_CANCEL_MS = 1150;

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

/** Mix → (dry + a short, darkened echo) → compressor → speakers. Built once. */
function output(c: AudioContext): AudioNode {
  if (bus) return bus;
  const comp = c.createDynamicsCompressor();
  comp.threshold.value = -12;
  comp.knee.value = 12;
  comp.ratio.value = 4;
  comp.attack.value = 0.003;
  comp.release.value = 0.25;
  comp.connect(c.destination);
  const mix = c.createGain();
  mix.connect(comp);
  // Room: a 95 ms echo, lowpassed, feeding back softly.
  const delay = c.createDelay(1);
  delay.delayTime.value = 0.095;
  const tone = c.createBiquadFilter();
  tone.type = "lowpass";
  tone.frequency.value = 2800;
  const feedback = c.createGain();
  feedback.gain.value = 0.3;
  const wet = c.createGain();
  wet.gain.value = 0.22;
  mix.connect(delay);
  delay.connect(tone).connect(feedback).connect(delay);
  tone.connect(wet).connect(comp);
  bus = mix;
  return mix;
}

/** A timbre: partials as frequency multiples, each with its level and decay share. */
type Partial = { mult: number; level: number; decay: number };
/** Vibraphone: a pure tone + the 4th partial (metal bar), soft and bright. */
const VIBES: readonly Partial[] = [
  { mult: 1, level: 1, decay: 1 },
  { mult: 4, level: 0.18, decay: 0.35 },
  { mult: 10, level: 0.05, decay: 0.12 },
];
/** Marimba: warmer and short — the wooden bar's 4th partial dies at once. */
const MARIMBA: readonly Partial[] = [
  { mult: 1, level: 1, decay: 1 },
  { mult: 3.93, level: 0.12, decay: 0.18 },
  { mult: 0.5, level: 0.1, decay: 0.6 },
];

function note(c: AudioContext, out: AudioNode, hz: number, at: number, peak: number, decay: number, timbre: readonly Partial[]) {
  for (const p of timbre) {
    const osc = c.createOscillator();
    const gain = c.createGain();
    osc.type = "sine";
    osc.frequency.value = hz * p.mult;
    const end = at + decay * p.decay;
    gain.gain.setValueAtTime(0.0001, at);
    gain.gain.exponentialRampToValueAtTime(Math.max(0.0002, peak * p.level), at + 0.004);
    gain.gain.exponentialRampToValueAtTime(0.0001, end);
    osc.connect(gain).connect(out);
    osc.start(at);
    osc.stop(end + 0.05);
  }
}

function running(): AudioContext | null {
  const c = ctx;
  return c && c.state === "running" ? c : null;
}

/** NEW order: vibraphone C6 E6 G6 C7, quick and rising, played twice (~1.5 s). */
function newOrderTune(c: AudioContext) {
  const out = output(c);
  const t0 = c.currentTime + 0.03;
  const notes = [1046.5, 1318.51, 1567.98, 2093];
  for (const [round, start] of [0, 0.62].entries()) {
    notes.forEach((hz, i) => {
      const last = i === notes.length - 1;
      // The second round a touch softer; the top note rings longer.
      note(c, out, hz, t0 + start + i * 0.085, PEAK * (round ? 0.8 : 0.9) * (last ? 1 : 0.85), last ? 0.9 : 0.45, VIBES);
    });
  }
}

/** CANCEL: marimba G5 → E♭5 (a soft minor "uh-oh"), twice (~1.1 s). */
function cancelTune(c: AudioContext) {
  const out = output(c);
  const t0 = c.currentTime + 0.03;
  for (const start of [0, 0.46]) {
    note(c, out, 783.99, t0 + start, PEAK, 0.35, MARIMBA);
    note(c, out, 622.25, t0 + start + 0.16, PEAK, 0.55, MARIMBA);
  }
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
function speak(line: (lang: SpeechLang) => string, afterMs: number) {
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
  }, afterMs);
}

/** NEW order(s): the tune, then the voice names them. No-op while audio is locked. */
export function playNewOrderRingtone(orders: readonly SpokenOrder[] = []): void {
  const c = running();
  if (!c) return;
  newOrderTune(c);
  if (orders.length) speak((lang) => newOrderSpeech(orders, lang), SPEAK_AFTER_NEW_MS);
}

/** A customer cancelled: the cancel tune, then the voice says which. No-op while audio is locked. */
export function playCustomerCancelSound(orders: readonly SpokenOrder[] = []): void {
  const c = running();
  if (!c) return;
  cancelTune(c);
  if (orders.length) speak((lang) => cancelSpeech(orders, lang), SPEAK_AFTER_CANCEL_MS);
}
