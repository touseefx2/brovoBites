/**
 * The POS "new web order" sound. Main: the bundled clip
 * /sounds/web-order.m4a — a station chime, then a railway-style announcement
 * "Tawajjo farmaiye! Batu G, Bismillah kijiye, naya order tashreef la chuka hai!"
 * (owner's pick, Dec 2026; ~7.3 s; Microsoft's Urdu (Pakistan) voice "Asad" via
 * edge-tts + ffmpeg, loudness-normalised).
 * It is a plain public file, so the staff build's service worker precaches it
 * and it plays offline. It is decoded once into the shared AudioContext.
 * Fallback (clip not loaded yet / failed): a synthesised bright 4-note
 * arpeggio (sine + a quiet 4th partial), played twice.
 * Played once per NEW order (no repeating reminder while orders wait).
 * Browsers keep audio locked until a click / key press: `unlockAlertAudio()`
 * must run from one (see useWebOrderAlert); it also starts loading the clip.
 */

export const RINGTONE_URL = "/sounds/web-order.m4a";
/**
 * A customer cancelled their web order: "dong-dong", then the same voice says
 * "Oho! Order number <2 2 3 1> customer ne cancel kar diya hai!". One file of
 * pieces (a sprite, 0.3 s of silence around each); CANCEL_PARTS = [start, length]
 * in seconds. The digits are said one by one, so any ref works.
 */
export const CANCEL_SOUND_URL = "/sounds/web-order-cancel.m4a";
const CANCEL_PARTS: Record<string, readonly [number, number]> = {
  bell: [0.3, 1.2],
  intro: [1.8, 1.8041],
  d0: [3.9041, 0.3336],
  d1: [4.5377, 0.1325],
  d2: [4.9702, 0.2387],
  d3: [5.509, 0.2988],
  d4: [6.1077, 0.2369],
  d5: [6.6446, 0.3569],
  d6: [7.3015, 0.2489],
  d7: [7.8504, 0.2339],
  d8: [8.3844, 0.2663],
  d9: [8.9506, 0.2264],
  outro: [9.477, 1.5764],
};

/** The pieces to say for a ref ("2231" → bell, intro, d2, d2, d3, d1, outro); no digits → no number. */
export function cancelPieces(ref: string): string[] {
  const digits = [...ref].filter((ch) => ch >= "0" && ch <= "9").map((d) => `d${d}`);
  return ["bell", "intro", ...digits, "outro"];
}
/** The clip is already loudness-normalised; this is just headroom. */
const CLIP_GAIN = 1;

let ctx: AudioContext | null = null;
let bus: AudioNode | null = null;
let clip: AudioBuffer | null = null;
let clipLoading: Promise<AudioBuffer | null> | null = null;
let cancelClip: AudioBuffer | null = null;
let cancelLoading: Promise<AudioBuffer | null> | null = null;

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
  if (ok) {
    void loadRingtoneClip(c);
    void loadCancelClip(c);
  }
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

/** Fetch + decode an audio file (callback form too: older Safari). */
function decodeUrl(c: AudioContext, url: string): Promise<AudioBuffer> {
  return fetch(url)
    .then((r) => (r.ok ? r.arrayBuffer() : Promise.reject(new Error(`HTTP ${r.status}`))))
    .then(
      (data) =>
        new Promise<AudioBuffer>((resolve, reject) => {
          const p = c.decodeAudioData(data, resolve, reject);
          if (p && typeof p.then === "function") p.then(resolve, reject);
        }),
    );
}

/** The "order cancelled" clip, once (retried on the next unlock if it failed). */
function loadCancelClip(c: AudioContext): Promise<AudioBuffer | null> {
  if (cancelClip) return Promise.resolve(cancelClip);
  if (cancelLoading) return cancelLoading;
  cancelLoading = decodeUrl(c, CANCEL_SOUND_URL)
    .then((b) => {
      cancelClip = b;
      return b;
    })
    .catch(() => null)
    .finally(() => {
      cancelLoading = null;
    });
  return cancelLoading;
}

/** Fallback for the cancel clip: three falling notes (G5 → E5 → C5) — "gone". */
function playSynthCancel(c: AudioContext): void {
  const out = output(c);
  const t0 = c.currentTime + 0.03;
  [783.99, 659.25, 523.25].forEach((hz, i) => note(c, out, hz, t0 + i * 0.16, RINGTONE_PEAK * 0.8, i === 2 ? 0.6 : 0.3));
}

/** Say the pieces one after another (a short breath between, none inside the number). */
function playCancelPieces(c: AudioContext, b: AudioBuffer, ref: string): void {
  let at = c.currentTime + 0.03;
  // A tiny margin each side: the file's encoder may shift it by a few ms (the gaps are silent).
  const EDGE = 0.015;
  for (const name of cancelPieces(ref)) {
    const part = CANCEL_PARTS[name];
    if (!part) continue;
    const [start, len] = part;
    const src = c.createBufferSource();
    src.buffer = b;
    src.connect(c.destination);
    src.start(at, Math.max(0, start - EDGE), len + 2 * EDGE);
    at += len + (name.startsWith("d") ? 0.06 : 0.12);
  }
}

/**
 * A customer cancelled a web order: "Oho! Order number <ref> customer ne cancel
 * kar diya hai!" (or the falling notes). No-op while audio is locked.
 */
export function playCustomerCancelSound(ref = ""): void {
  const c = running();
  if (!c) return;
  if (cancelClip) {
    playCancelPieces(c, cancelClip, ref);
    return;
  }
  let done = false;
  const fallback = window.setTimeout(() => {
    done = true;
    playSynthCancel(c);
  }, 1200);
  void loadCancelClip(c).then((b) => {
    if (done) return;
    window.clearTimeout(fallback);
    if (b) playCancelPieces(c, b, ref);
    else playSynthCancel(c);
  });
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
