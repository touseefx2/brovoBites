"use client";

import { useCallback, useEffect, useState } from "react";
import { orderWindowStatus, wholeMinutesLeft, type ShopSettings } from "@bravobites/domain";
import { formatTime12h, orderHoursLabel } from "./links";

/** "Opening in 12 min" / "15 min left" show in the last half hour before the change. */
export const ORDER_SOON_MIN = 30;
const SOON_MS = ORDER_SOON_MIN * 60_000;
/** A tick lands just after the minute turns (a timer may fire a hair early). */
const TICK_PAST_MS = 250;

/**
 * The parts of the order window the page shows, as primitives (React skips the
 * re-render when nothing visible changed). Minutes: 0 = "less than a minute".
 */
type WindowView = {
  /** Inside the hours: Adds are taken. */
  inHours: boolean;
  /** Inside the hours, or the grace minutes after closing: Place order still goes. */
  placeable: boolean;
  /** Closed, opening within ORDER_SOON_MIN: minutes to go (else null). */
  opensIn: number | null;
  /** Open, closing within ORDER_SOON_MIN: minutes left (else null). */
  closesIn: number | null;
};

/** Starts "open" on the server and in the hydrating render (no mismatch). */
const OPEN_VIEW: WindowView = { inHours: true, placeable: true, opensIn: null, closesIn: null };

function viewAt(now: Date, from: string, to: string): WindowView {
  const s = orderWindowStatus(now, from, to);
  return {
    inHours: s.open,
    placeable: s.placeable,
    opensIn: s.msToOpen != null && s.msToOpen <= SOON_MS ? wholeMinutesLeft(s.msToOpen) : null,
    closesIn: s.msToClose != null && s.msToClose <= SOON_MS ? wholeMinutesLeft(s.msToClose) : null,
  };
}

const sameView = (a: WindowView, b: WindowView) =>
  a.inHours === b.inHours && a.placeable === b.placeable && a.opensIn === b.opensIn && a.closesIn === b.closesIn;

/**
 * Online ordering on/off + where we are in the order hours (Pakistan time).
 * The hours open and close on whole minutes, so a timer at every minute turn
 * flips the page at the exact minute (15:00:00) and moves the countdowns; a
 * 60 s interval and the tab coming back re-check too (timers sleep in
 * background tabs). `check()` reads the clock NOW (and updates the state):
 * the Add guard and Place order call it at tap time, so a stale render can't
 * let an Add in at 14:59:59 or refuse one at 15:00:00. The server re-checks
 * everything anyway (with WEB_ORDER_CLOSE_GRACE_MIN after closing).
 */
export function useOrderWindow(settings: ShopSettings) {
  const enabled = settings.onlineOrderingEnabled === true;
  const from = settings.onlineOrderFrom;
  const to = settings.onlineOrderTo;
  const [view, setView] = useState<WindowView>(OPEN_VIEW);

  /** The window at this instant; the state follows it. */
  const check = useCallback((): { open: boolean; placeable: boolean } => {
    if (!enabled) return { open: false, placeable: false };
    const v = viewAt(new Date(), from, to);
    setView((prev) => (sameView(prev, v) ? prev : v));
    return { open: v.inHours, placeable: v.placeable };
  }, [enabled, from, to]);

  useEffect(() => {
    if (!enabled) return;
    let tickId = 0;
    const scheduleTick = () => {
      window.clearTimeout(tickId);
      const wait = 60_000 - (Date.now() % 60_000) + TICK_PAST_MS;
      tickId = window.setTimeout(() => {
        check();
        scheduleTick();
      }, wait);
    };
    check();
    scheduleTick();
    // Safety net: a sleeping / throttled timer, or the phone's clock jumping.
    const intervalId = window.setInterval(check, 60_000);
    const onVisible = () => {
      if (document.visibilityState !== "visible") return;
      check();
      scheduleTick();
    };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("focus", onVisible);
    return () => {
      window.clearTimeout(tickId);
      window.clearInterval(intervalId);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("focus", onVisible);
    };
  }, [enabled, check]);

  return {
    enabled,
    /** Ordering ON and inside the hours: Adds go in. */
    open: enabled && view.inHours,
    /** Ordering ON and inside the hours or the grace after them: Place order may send. */
    placeable: enabled && view.placeable,
    /** Closed, opening within ORDER_SOON_MIN: minutes to go (0 = under a minute), else null. */
    opensIn: enabled ? view.opensIn : null,
    /** Open, closing within ORDER_SOON_MIN: minutes left (0 = under a minute), else null. */
    closesIn: enabled ? view.closesIn : null,
    /** Re-read the clock now (tap time): { open, placeable }. */
    check,
    /** "3 PM – 3 AM" */
    hours: orderHoursLabel(from, to),
    /** "3 PM" (opens) */
    from: formatTime12h(from),
    /** "3 AM" (closes) */
    to: formatTime12h(to),
  };
}

export type OrderWindow = ReturnType<typeof useOrderWindow>;
