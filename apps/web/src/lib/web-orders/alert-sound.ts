/**
 * The POS "new web order" sound. Main: the bundled clip
 * /sounds/web-order.m4a — bell, a voice "Baatuu oyyy! Order aaya hai! Tan tana tan tan!",
 * bell (~4.8 s; made with macOS `say -v Lekha` + ffmpeg, loudness-normalised).
 * It is a plain public file, so the staff build's service worker precaches it
 * and it plays offline. It is decoded once into the shared AudioContext.
 * Fallback (clip not loaded yet / failed): a synthesised bright 4-note
 * arpeggio (sine + a quiet 4th partial), played twice.
 * Played once per NEW order (no repeating reminder while orders wait).
 * Browsers keep audio locked until a click / key press: `unlockAlertAudio()`
 * must run from one (see useWebOrderAlert); it also starts loading the clip.
 */

export const RINGTONE_URL = "/sounds/web-order.m4a";
/** The clip is already loudness-normalised; this is just headroom. */
const CLIP_GAIN = 1;

let ctx: AudioContext | null = null;
let bus: AudioNode | null = null;
let clip: AudioBuffer | null = null;
let clipLoading: Promise<AudioBuffer | null> | null = null;

/** G5 → C6 → E6 → G6: a major arpeggio, rising — reads as "something arrived". */
const MOTIF_HZ = [783.99, 1046.5, 1318.51, 1567.98];
const NOTE_STEP_S = 0.11;
const NOTE_DECAY_S = 0.35;
/** Second motif starts here (motif ≈ 0.33 s of onsets + decay, then a short gap). */
const REPEAT_AT_S = 0.85;

const RINGTONE_PEAK = 0.6;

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
  const ok = c.state === "running";
  if (ok) void loadRingtoneClip(c);
  return ok;
}

/** Fetch + decode the clip once (retried on the next unlock if it failed). */
function loadRingtoneClip(c: AudioContext): Promise<AudioBuffer | null> {
  if (clip) return Promise.resolve(clip);
  if (clipLoading) return clipLoading;
  clipLoading = fetch(RINGTONE_URL)
    .then((r) => (r.ok ? r.arrayBuffer() : Promise.reject(new Error(`HTTP ${r.status}`))))
    .then(
      (data) =>
        new Promise<AudioBuffer>((resolve, reject) => {
          // Callback form too: older Safari has no promise-returning decodeAudioData.
          const p = c.decodeAudioData(data, resolve, reject);
          if (p && typeof p.then === "function") p.then(resolve, reject);
        }),
    )
    .then((b) => {
      clip = b;
      return b;
    })
    .catch(() => null)
    .finally(() => {
      clipLoading = null;
    });
  return clipLoading;
}

function output(c: AudioContext): AudioNode {
  if (bus) return bus;
  const comp = c.createDynamicsCompressor();
  comp.threshold.value = -12;
  comp.knee.value = 12;
  comp.ratio.value = 4;
  comp.attack.value = 0.003;
  comp.release.value = 0.25;
  comp.connect(c.destination);
  bus = comp;
  return comp;
}

function note(c: AudioContext, out: AudioNode, hz: number, at: number, peak: number, decay: number) {
  // Fundamental + a quiet 4th partial that dies faster (the "tok" of a marimba bar).
  const partials: { mult: number; level: number; decay: number }[] = [
    { mult: 1, level: 1, decay },
    { mult: 4, level: 0.14, decay: decay * 0.35 },
  ];
  for (const p of partials) {
    const osc = c.createOscillator();
    const gain = c.createGain();
    osc.type = "sine";
    osc.frequency.value = hz * p.mult;
    const top = Math.max(0.0002, peak * p.level);
    gain.gain.setValueAtTime(0.0001, at);
    gain.gain.exponentialRampToValueAtTime(top, at + 0.008);
    gain.gain.exponentialRampToValueAtTime(0.0001, at + p.decay);
    osc.connect(gain).connect(out);
    osc.start(at);
    osc.stop(at + p.decay + 0.05);
  }
}

function motif(c: AudioContext, out: AudioNode, start: number, peak: number, lastDecay = NOTE_DECAY_S) {
  MOTIF_HZ.forEach((hz, i) => {
    const last = i === MOTIF_HZ.length - 1;
    note(c, out, hz, start + i * NOTE_STEP_S, peak, last ? lastDecay : NOTE_DECAY_S);
  });
}

function running(): AudioContext | null {
  const c = ctx;
  return c && c.state === "running" ? c : null;
}

/** The synthesised fallback: the motif twice, loud (~1.6 s). */
function playSynthRingtone(c: AudioContext): void {
  const out = output(c);
  const t0 = c.currentTime + 0.03;
  motif(c, out, t0, RINGTONE_PEAK);
  // The second time the top note rings a little longer — a clear "end".
  motif(c, out, t0 + REPEAT_AT_S, RINGTONE_PEAK, 0.45);
}

/** NEW order: the "Baatuu oyyy! Order aaya hai!" clip (or the synth tone). No-op while audio is locked. */
export function playNewOrderRingtone(): void {
  const c = running();
  if (!c) return;
  if (!clip) {
    // First ring right after the unlock: wait briefly for the clip, else the synth.
    let done = false;
    const fallback = window.setTimeout(() => {
      done = true;
      playSynthRingtone(c);
    }, 1200);
    void loadRingtoneClip(c).then((b) => {
      if (done) return;
      window.clearTimeout(fallback);
      if (b) playClip(c, b);
      else playSynthRingtone(c);
    });
    return;
  }
  playClip(c, clip);
}

function playClip(c: AudioContext, b: AudioBuffer): void {
  const src = c.createBufferSource();
  const gain = c.createGain();
  src.buffer = b;
  gain.gain.value = CLIP_GAIN;
  src.connect(gain).connect(c.destination);
  src.start(c.currentTime + 0.03);
}
