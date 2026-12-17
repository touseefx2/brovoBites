"use client";

/**
 * Counter alert for unhandled web orders:
 *  - sound (WebAudio, no audio file — see alert-sound.ts): the full "new
 *    order" ringtone once per order (and whenever the count goes up);
 *    no repeating reminder while orders wait (owner's choice) — the banner,
 *    the "(N)" title and the desktop notification stay until it is handled.
 *    An order counts as rung only once its sound really played: one that
 *    came in while audio was locked rings when sound unlocks, if still waiting;
 *  - a Mac / desktop notification per NEW order while the POS is in the
 *    background (permission asked from "Enable desktop alerts"); a click
 *    focuses the POS and opens Web orders; it closes once the order is handled;
 *  - "(N) " in the tab title;
 *  - the automatic app update held off (a reload would drop the sound unlock
 *    mid-alert);
 *  - a customer's cancel (opts.cancels): the "order cancelled" sound once per
 *    order + a notification while in the background.
 * Used by the POS and the admin dashboard: with both open in one browser, an
 * order rings in one of them only (claimRing — a short note in localStorage).
 * Browsers keep audio locked until a click / key press after every page load
 * (Mac restart, Chrome relaunch, the automatic reload after a deploy), so the
 * AudioContext is resumed on the first one; `soundLocked` = show "Sound is off".
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { type WebOrder } from "@bravobites/domain";
import { useLocale } from "@/i18n/locale-context";
import { holdAppUpdate } from "@/lib/app-update";
import {
  alertAudioContext,
  playCustomerCancelSound,
  playNewOrderRingtone,
  unlockAlertAudio,
} from "./alert-sound";
import {
  desktopAlertState,
  posInBackground,
  requestDesktopAlerts,
  showWebOrderNotification,
  takeFreshIds,
  type DesktopAlertState,
} from "./desktop-notify";
import { takeDueRings } from "./ring-due";

const TITLE_PREFIX = /^\(\d+\)\s/;

const RANG_KEY = "bravobites.wo-rang.v1";
const RANG_KEEP_MS = 5 * 60_000;
/** About the clip's length: a confirmation ring doesn't start over a ring still playing. */
const RING_BUSY_MS = 5_000;

/**
 * Claim the sound for these events (order ids, "c:<id>" for a cancel): true if
 * at least one wasn't already claimed by another tab of this browser in the
 * last minutes (POS + dashboard open together ring once). No storage: true.
 */
export function claimRing(keys: readonly string[]): boolean {
  if (!keys.length) return false;
  try {
    const now = Date.now();
    const raw = JSON.parse(localStorage.getItem(RANG_KEY) || "{}") as Record<string, number>;
    const kept: Record<string, number> = {};
    for (const [k, at] of Object.entries(raw)) if (now - at < RANG_KEEP_MS) kept[k] = at;
    const mine = keys.filter((k) => !(k in kept));
    for (const k of mine) kept[k] = now;
    localStorage.setItem(RANG_KEY, JSON.stringify(kept));
    return mine.length > 0;
  } catch {
    return true;
  }
}

/** This tab's audio is unlocked (a click since load): it can actually ring. */
function canPlayAlert(): boolean {
  return alertAudioContext()?.state === "running";
}

export type WebOrderAlert = {
  soundReady: boolean;
  /** Audio exists but the browser keeps it locked (no click since load) — known after mount. */
  soundLocked: boolean;
  /** "Enable sound": unlock audio and ring once (the waiting orders' ring, if any). */
  enableSound: () => void;
  /** "Test sound": same — for checking the volume any time. */
  testSound: () => void;
  desktop: DesktopAlertState;
  /** "Enable desktop alerts": ask the browser (from a click). */
  enableDesktop: () => void;
  /**
   * "Turn on web order alerts" (one click): unlock sound + ask for desktop
   * notifications, then ring once. Resolves to the permission the browser ended on.
   */
  turnOnAlerts: () => Promise<DesktopAlertState>;
};

export function useWebOrderAlert(
  unhandledCount: number,
  opts: {
    /** The orders that ring (new, not Missed) — one notification each. */
    orders?: readonly WebOrder[];
    /** A notification was clicked: open Web orders. */
    onOpenOrders?: () => void;
    /** Orders the customer cancelled (seen live): the cancel sound + notification once each. */
    cancels?: readonly WebOrder[];
  } = {},
): WebOrderAlert {
  const { t } = useLocale();
  const [soundReady, setSoundReady] = useState(false);
  const [hasAudio, setHasAudio] = useState(false);

  const unlock = useCallback(async () => {
    const ok = await unlockAlertAudio();
    setSoundReady(ok);
    return ok;
  }, []);

  // The first click / key press anywhere unlocks audio (and again after the OS suspends it).
  useEffect(() => {
    const onGesture = () => void unlock();
    window.addEventListener("pointerdown", onGesture, true);
    window.addEventListener("keydown", onGesture, true);
    const c = alertAudioContext();
    const onState = () => setSoundReady(c?.state === "running");
    c?.addEventListener("statechange", onState);
    setHasAudio(Boolean(c));
    if (c) setSoundReady(c.state === "running");
    return () => {
      window.removeEventListener("pointerdown", onGesture, true);
      window.removeEventListener("keydown", onGesture, true);
      c?.removeEventListener("statechange", onState);
    };
  }, [unlock, soundReady]);

  const lastRingAt = useRef(0);
  /** The tune; with `say`, the voice names those orders too ("New web order. Ref … . Ali"). */
  const ring = useCallback((say: readonly WebOrder[] = []) => {
    if (!canPlayAlert()) return;
    lastRingAt.current = Date.now();
    playNewOrderRingtone(say);
  }, []);

  const orders = opts.orders ?? [];
  const idsKey = orders.map((o) => o.id).join(",");
  const ordersRef = useRef(orders);
  ordersRef.current = orders;
  /** Orders whose ring played here (or in another tab): one ring each. */
  const rung = useRef(new Set<string>());

  // Right after an unlock from a button: ring once — for the orders still owed a
  // ring, else as a confirmation (not if the unlock already rang them a moment ago).
  const ringAfterUnlock = useCallback(() => {
    const due = takeDueRings(
      ordersRef.current.map((o) => o.id),
      rung.current,
      canPlayAlert(),
    );
    if (due.length > 0 && claimRing(due)) {
      ring(ordersRef.current.filter((o) => due.includes(o.id)));
      return;
    }
    if (due.length === 0 && Date.now() - lastRingAt.current < RING_BUSY_MS) return;
    ring();
  }, [ring]);

  const playAfterUnlock = useCallback(() => {
    void unlock().then((ok) => {
      if (ok) ringAfterUnlock();
    });
  }, [unlock, ringAfterUnlock]);

  // Desktop notifications: permission state (it can change in the browser's site settings).
  const [desktop, setDesktop] = useState<DesktopAlertState>("unsupported");
  useEffect(() => {
    const sync = () => setDesktop(desktopAlertState());
    sync();
    window.addEventListener("focus", sync);
    document.addEventListener("visibilitychange", sync);
    let status: PermissionStatus | null = null;
    let alive = true;
    navigator.permissions
      ?.query({ name: "notifications" as PermissionName })
      .then((s) => {
        if (!alive) return;
        status = s;
        s.addEventListener("change", sync);
      })
      .catch(() => {});
    return () => {
      alive = false;
      window.removeEventListener("focus", sync);
      document.removeEventListener("visibilitychange", sync);
      status?.removeEventListener("change", sync);
    };
  }, []);
  const enableDesktop = useCallback(() => {
    void requestDesktopAlerts().then(setDesktop);
    // The click also unlocks sound (capture listener above).
  }, []);

  const turnOnAlerts = useCallback(async () => {
    // Both start inside the click: browsers want the gesture for each.
    const sound = unlock();
    const permission = requestDesktopAlerts();
    const [ok, state] = await Promise.all([sound, permission]);
    setDesktop(state);
    // Confirmation once the browser's question is answered.
    if (ok) ringAfterUnlock();
    return state;
  }, [unlock, ringAfterUnlock]);

  const active = unhandledCount > 0;
  const onOpenRef = useRef(opts.onOpenOrders);
  onOpenRef.current = opts.onOpenOrders;
  const textRef = useRef({ title: "", pickup: "", delivery: "" });
  textRef.current = { title: t("woNotifTitle"), pickup: t("woPickup"), delivery: t("woDelivery") };

  // Ring once per order (or when the count goes up); notify NEW ones while in the background.
  // Runs again when sound unlocks: orders that came in while it was locked ring then.
  const prevCount = useRef(0);
  const seen = useRef(new Set<string>());
  const shown = useRef(new Map<string, Notification>());
  useEffect(() => {
    const list = ordersRef.current;
    const ids = list.map((o) => o.id);
    const fresh = takeFreshIds(ids, seen.current);
    const countUp = unhandledCount > prevCount.current;
    prevCount.current = unhandledCount;
    // Owed rings: ring unless another tab (POS / dashboard) already did for them.
    // Taken (and claimed) only when this tab can play: a locked tab (reloaded, not
    // clicked yet) keeps them for its first click and leaves the claim to a tab
    // that can ring now.
    const due = takeDueRings(ids, rung.current, canPlayAlert());
    if (due.length > 0 ? claimRing(due) : countUp) ring(list.filter((o) => due.includes(o.id)));

    if (fresh.length > 0 && posInBackground()) {
      const freshSet = new Set(fresh);
      for (const o of list) {
        if (!freshSet.has(o.id)) continue;
        const n = showWebOrderNotification(o, textRef.current, () => onOpenRef.current?.());
        if (n) shown.current.set(o.id, n);
      }
    }
    // Handled / Missed / gone: its notification goes too.
    const waiting = new Set(list.map((o) => o.id));
    for (const [id, n] of shown.current) {
      if (waiting.has(id)) continue;
      n.close();
      shown.current.delete(id);
    }
  }, [unhandledCount, idsKey, ring, soundReady]);
  useEffect(() => {
    const open = shown.current;
    return () => {
      open.forEach((n) => n.close());
      open.clear();
    };
  }, []);

  // A customer cancelled: the cancel sound once (one tab), a notification in the background.
  const cancelList = opts.cancels ?? [];
  const cancelKey = cancelList.map((o) => o.id).join(",");
  const cancelsRef = useRef(cancelList);
  cancelsRef.current = cancelList;
  const cancelText = useRef({ title: "", pickup: "", delivery: "" });
  cancelText.current = { title: t("woCancelNotifTitle"), pickup: t("woPickup"), delivery: t("woDelivery") };
  const seenCancels = useRef(new Set<string>());
  const rungCancels = useRef(new Set<string>());
  useEffect(() => {
    const list = cancelsRef.current;
    const ids = list.map((o) => o.id);
    const fresh = takeFreshIds(ids, seenCancels.current);
    // Like orders: a cancel seen while sound was locked is said once it unlocks (until OK).
    // Several at once: one voice line (the newest), not a pile-up.
    const due = takeDueRings(ids, rungCancels.current, canPlayAlert());
    if (due.length > 0 && claimRing(due.map((id) => `c:${id}`))) playCustomerCancelSound(list.filter((o) => due.includes(o.id)));
    if (fresh.length > 0 && posInBackground()) {
      for (const o of list) {
        if (fresh.includes(o.id)) showWebOrderNotification({ ...o, id: `cancel-${o.id}` }, cancelText.current, () => onOpenRef.current?.());
      }
    }
  }, [cancelKey, soundReady]);

  // "(2) Brovo Bites POS" — seen from another tab / the dock.
  useEffect(() => {
    const base = document.title.replace(TITLE_PREFIX, "");
    document.title = unhandledCount > 0 ? `(${unhandledCount}) ${base}` : base;
  }, [unhandledCount]);
  useEffect(
    () => () => {
      document.title = document.title.replace(TITLE_PREFIX, "");
    },
    [],
  );

  useEffect(() => {
    if (!active) return;
    return holdAppUpdate();
  }, [active]);

  return {
    soundReady,
    soundLocked: hasAudio && !soundReady,
    enableSound: playAfterUnlock,
    testSound: playAfterUnlock,
    desktop,
    enableDesktop,
    turnOnAlerts,
  };
}
