"use client";

/**
 * Small sounds on the customer site (WebAudio), real recordings the owner
 * picked (Dec 2026), each ~6 KB, loaded after the first tap:
 *  - playBiteSound(): an item lands in the basket — public/sounds/bite.m4a
 *    ("carrotnom.wav" by j1987, Freesound #106392, CC0; trimmed to the bite);
 *  - playNopeSound(): closed — the item dips in and pops back out —
 *    public/sounds/closed-pop.m4a (the same bite, softer and short, then a
 *    mouth pop: "mouthPop_02.wav", Freesound #47498, CC0).
 * Until a recording has loaded (or if it can't), a made-up sound plays instead.
 *
 * Quiet on purpose (a menu, not a game). Browsers keep audio locked until a tap:
 * the first tap / key press anywhere unlocks it (primeUiSounds). A phone on
 * silent (iPhone switch) stays silent. Never throws: no sound is fine.
 */

let ctx: AudioContext | null = null;
let primed = false;

/** The recordings (owner's picks, Dec 2026). */
export const UI_SOUND_URLS = { bite: "/sounds/bite.m4a", closed: "/sounds/closed-pop.m4a" } as const;
type UiSound = keyof typeof UI_SOUND_URLS;
const clips: Partial<Record<UiSound, AudioBuffer>> = {};
const loading = new Set<UiSound>();

/** Fetch + decode a recording once (after the first tap: the context exists then). */
function loadClip(c: AudioContext, name: UiSound) {
  if (clips[name] || loading.has(name)) return;
  loading.add(name);
  void fetch(UI_SOUND_URLS[name])
    .then((r) => (r.ok ? r.arrayBuffer() : Promise.reject(new Error(String(r.status)))))
    .then(
      (data) =>
        // Old Safari: the callback form only.
        new Promise<AudioBuffer>((ok, fail) => {
          const p = c.decodeAudioData(data, ok, fail);
          if (p && typeof p.then === "function") p.then(ok, fail);
        }),
    )
    .then((b) => {
      clips[name] = b;
    })
    .catch(() => {
      loading.delete(name); // try again on a later tap
    });
}

/** Play a loaded recording now; false when it isn't loaded (yet). */
function playClip(c: AudioContext, out: AudioNode, at: number, name: UiSound): boolean {
  const b = clips[name];
  if (!b) {
    loadClip(c, name);
    return false;
  }
  const src = c.createBufferSource();
  src.buffer = b;
  src.connect(out);
  src.start(at);
  return true;
}

function context(): AudioContext | null {
  if (typeof window === "undefined") return null;
  if (ctx) return ctx;
  const AC =
    window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!AC) return null;
  try {
    ctx = new AC();
  } catch {
    ctx = null;
  }
  return ctx;
}

/** Unlock audio on the first tap / key press (iPhone wants touchend / click). Once per page. */
export function primeUiSounds() {
  if (primed || typeof window === "undefined") return;
  primed = true;
  const EVENTS = ["pointerdown", "touchend", "click", "keydown"] as const;
  let listening = false;
  const listen = (on: boolean) => {
    if (on === listening) return;
    listening = on;
    for (const ev of EVENTS) {
      if (on) window.addEventListener(ev, unlock, { capture: true, passive: true });
      else window.removeEventListener(ev, unlock, true);
    }
  };
  // Unlocked: the taps are left alone. Locked again (iPhone call, tab in the background
  // a long time): listen again so the next tap wakes the sound.
  const sync = (c: AudioContext) => listen(c.state !== "running");
  let watched = false;
  function unlock() {
    const c = context();
    if (!c) return;
    if (!watched) {
      watched = true;
      c.addEventListener("statechange", () => sync(c));
    }
    loadClip(c, "bite");
    loadClip(c, "closed");
    if (c.state === "running") listen(false);
    else void c.resume().then(() => sync(c), () => {});
  }
  listen(true);
}

/** White noise, made once per context. */
let noise: AudioBuffer | null = null;
function noiseBuffer(c: AudioContext): AudioBuffer {
  if (noise && noise.sampleRate === c.sampleRate) return noise;
  const len = Math.floor(c.sampleRate * 0.25);
  const b = c.createBuffer(1, len, c.sampleRate);
  const d = b.getChannelData(0);
  for (let i = 0; i < len; i++) d[i] = Math.random() * 2 - 1;
  noise = b;
  return b;
}

/** A short filtered noise burst (one "crunch"). */
function crunch(c: AudioContext, out: AudioNode, at: number, freq: number, gain: number, len: number) {
  const src = c.createBufferSource();
  src.buffer = noiseBuffer(c);
  const bp = c.createBiquadFilter();
  bp.type = "bandpass";
  bp.frequency.setValueAtTime(freq, at);
  bp.Q.value = 1.1;
  const g = c.createGain();
  g.gain.setValueAtTime(0.0001, at);
  g.gain.exponentialRampToValueAtTime(gain, at + 0.004);
  g.gain.exponentialRampToValueAtTime(0.0001, at + len);
  src.connect(bp).connect(g).connect(out);
  src.start(at, Math.random() * 0.15, len + 0.02);
}

/** A short tone with a pitch glide. */
function tone(
  c: AudioContext,
  out: AudioNode,
  at: number,
  type: OscillatorType,
  from: number,
  to: number,
  gain: number,
  len: number,
) {
  const o = c.createOscillator();
  o.type = type;
  o.frequency.setValueAtTime(from, at);
  o.frequency.exponentialRampToValueAtTime(to, at + len);
  const g = c.createGain();
  g.gain.setValueAtTime(0.0001, at);
  g.gain.exponentialRampToValueAtTime(gain, at + 0.012);
  g.gain.exponentialRampToValueAtTime(0.0001, at + len);
  o.connect(g).connect(out);
  o.start(at);
  o.stop(at + len + 0.02);
}

function ready(): { c: AudioContext; out: GainNode; t: number } | null {
  const c = context();
  if (!c || c.state !== "running") return null;
  const out = c.createGain();
  out.gain.value = 0.9;
  out.connect(c.destination);
  return { c, out, t: c.currentTime + 0.005 };
}

/** The item landed in the basket: the bite recording (or, until it loads, a made-up crunch). */
export function playBiteSound() {
  try {
    const r = ready();
    if (!r) return;
    const { c, out, t } = r;
    if (playClip(c, out, t, "bite")) return;
    tone(c, out, t, "sine", 190, 70, 0.32, 0.09);
    crunch(c, out, t, 2300, 0.28, 0.05);
    crunch(c, out, t + 0.055, 1700, 0.22, 0.06);
    crunch(c, out, t + 0.105, 2800, 0.1, 0.045);
  } catch {
    /* no sound */
  }
}

/** Closed: the item dips in and pops back out — the bite + pop recording (or two soft falling notes). */
export function playNopeSound() {
  try {
    const r = ready();
    if (!r) return;
    const { c, out, t } = r;
    if (playClip(c, out, t, "closed")) return;
    tone(c, out, t, "triangle", 560, 520, 0.16, 0.11);
    tone(c, out, t + 0.12, "triangle", 420, 330, 0.16, 0.2);
  } catch {
    /* no sound */
  }
}
