"use client";

/**
 * Outside the order hours (ordering ON but closed) the menu takes NO Adds: the
 * Add buttons stay as they are, but a tap adds nothing. Instead the item's photo
 * flies to the basket and pops back out of it while the bucket shakes "no"
 * (FloatingBasket `rejectFrom`) — the count doesn't move. The FIRST such tap of
 * the session then, once that is over (`rejected`), slides the page up to the
 * closed strip above the menu ("We're closed now", the hours, Call / WhatsApp)
 * and makes it glow. Later taps don't move the page: a clear "We're closed"
 * alert card drops in under the header (hours + Call / WhatsApp). A sized item's
 * Add doesn't open the size sheet while closed. In the half hour before opening
 * the strip and the alert say "Opening in 12 min" instead of "We're closed now".
 * The guard reads the clock at tap time (`isOpenNow`), not only the last render.
 *
 * useClosedAddGate gives the guard the Add buttons call and the UI to render.
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { useLocale } from "@/i18n/locale-context";
import type { MessageKey } from "@/i18n/dictionaries";
import { rejectFrom } from "./FloatingBasket";
import { telHref } from "./links";

/**
 * Every Add / "+" on the menu (and the size sheet opening) calls this: open, it
 * runs `add`; closed, it never does — it bounces the item off the basket and
 * points at the closed strip / shows the alert. `el` is the tapped Add.
 */
export type AddGuard = (el: HTMLElement, add: () => void) => void;

/** The closed strip above the menu (ClosedBanner): the slide's target. */
export const CLOSED_STRIP_ID = "wo-closed-strip";

const ACK_KEY = "bravobites-wo-closed-ok";
/** How long the closed alert stays (paused while a finger / mouse / focus is on it). */
const ALERT_MS = 6000;
/**
 * The first tap slides once the basket says its item is back out (flight +
 * pop); this is the most it waits when no such word comes (hidden tab…).
 */
const SETTLE_FALLBACK_MS = 1400;
/** A short beat between the item vanishing and the page moving. */
const SETTLED_BEAT_MS = 80;
/** After a sheet closes, let the page settle under it before sliding. */
const AFTER_SHEET_MS = 300;
/** Two glow pulses (CSS: 2 × 1.1s) and a little extra. */
const ATTENTION_MS = 2600;

/** "Shown the strip once" — this tab only (sessionStorage), a module flag when storage is blocked. */
let ackMemory = false;

function readAck(): boolean {
  if (ackMemory) return true;
  try {
    return window.sessionStorage.getItem(ACK_KEY) === "1";
  } catch {
    return false;
  }
}

function writeAck() {
  ackMemory = true;
  try {
    window.sessionStorage.setItem(ACK_KEY, "1");
  } catch {
    /* blocked storage: the module flag covers this page */
  }
}

/**
 * `template` with `{from}` filled in as its own left-to-right run: in Urdu a bare
 * "6 PM" inside the right-to-left line shows as "PM 6".
 */
export function withTime(template: string, time: string): ReactNode {
  const parts = template.split("{from}");
  if (parts.length !== 2) return template.replace("{from}", time);
  return (
    <>
      {parts[0]}
      <bdi dir="ltr">{time}</bdi>
      {parts[1]}
    </>
  );
}

/** `template` with `{slot}` filled in as its own left-to-right run (a time inside Urdu text). */
export function withSlot(template: string, slot: string, value: string): ReactNode {
  const parts = template.split(`{${slot}}`);
  if (parts.length !== 2) return template.replace(`{${slot}}`, value);
  return (
    <>
      {parts[0]}
      <bdi dir="ltr">{value}</bdi>
      {parts[1]}
    </>
  );
}

type T = (key: MessageKey) => string;

/** "Opening in 12 min" / "Opening in less than a minute" (`mins` 0 = under a minute). */
export function openingInText(t: T, mins: number): string {
  return mins < 1 ? t("woOpeningInUnderMin") : t("woOpeningIn").replace("{n}", String(mins));
}

/** "Orders close at 3 AM · 15 min left" (`mins` 0 = under a minute), the time as one LTR run. */
export function closingSoonText(t: T, to: string, mins: number): ReactNode {
  const template = mins < 1 ? t("woClosingSoonUnderMin") : t("woClosingSoon").replace("{n}", String(mins));
  return withSlot(template, "to", to);
}

/** The closed head: "Opening in 12 min" in the last half hour before opening, else "We're closed now". */
export function closedHeadText(t: T, opensIn: number | null): string {
  return opensIn == null ? t("woClosedHead") : openingInText(t, opensIn);
}

/**
 * `template` with "{from} – {to}" filled in as one left-to-right run (bold
 * mustard, .wo-closed-hours): inside Urdu text the times keep their order.
 */
export function withHours(template: string, from: string, to: string): ReactNode {
  const parts = template.split("{from} – {to}");
  if (parts.length !== 2) return template.replace("{from}", from).replace("{to}", to);
  return (
    <>
      {parts[0]}
      <bdi dir="ltr" className="wo-closed-hours">
        {from} – {to}
      </bdi>
      {parts[1]}
    </>
  );
}

export function ClockIcon({ size = 18 }: { size?: number }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden focusable="false">
      <circle cx="12" cy="12" r="9" />
      <path d="M12 7v5l3.2 2" />
    </svg>
  );
}

export function CallIcon({ size = 16 }: { size?: number }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden focusable="false">
      <path d="M6.6 3.5h2.6l1.4 4.3-2 1.4a11 11 0 0 0 6.2 6.2l1.4-2 4.3 1.4v2.6a2 2 0 0 1-2.2 2A16.5 16.5 0 0 1 4.6 5.7a2 2 0 0 1 2-2.2Z" />
    </svg>
  );
}

export function ChatIcon({ size = 16 }: { size?: number }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden focusable="false">
      <path d="M20.5 11.6a8.4 8.4 0 0 1-12.4 7.4L3.5 20.5l1.6-4.4a8.4 8.4 0 1 1 15.4-4.5Z" />
    </svg>
  );
}

/** Call / WhatsApp chips (whichever has a number). */
export function ContactChips({
  phone,
  waUrl,
  className = "wo-closed-actions",
}: {
  phone: string;
  waUrl: string | null;
  className?: string;
}) {
  const { t } = useLocale();
  if (!phone && !waUrl) return null;
  return (
    <div className={className}>
      {phone ? (
        <a href={telHref(phone)} className="wo-chip-link">
          <CallIcon />
          {t("woCall")}
        </a>
      ) : null}
      {waUrl ? (
        <a href={waUrl} target="_blank" rel="noopener noreferrer" className="wo-chip-link wo-chip-wa">
          <ChatIcon />
          {t("woWhatsApp")}
        </a>
      ) : null}
    </div>
  );
}

function CloseIcon({ size = 16 }: { size?: number }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" aria-hidden focusable="false">
      <path d="M6 6l12 12M18 6 6 18" />
    </svg>
  );
}

/**
 * Later taps while closed: an alert card under the fixed nav — clock, "We're
 * closed now", the order hours, "Call or WhatsApp us to order now" and the two
 * buttons. It goes by itself (not while being touched / hovered / focused) or
 * with its ×.
 */
function ClosedAlertCard({
  from,
  to,
  opensIn,
  phone,
  waUrl,
  onDone,
}: {
  from: string;
  to: string;
  /** Minutes to opening in the last half hour before it (0 = under a minute), else null. */
  opensIn: number | null;
  phone: string;
  waUrl: string | null;
  onDone: () => void;
}) {
  const { t } = useLocale();
  const onDoneRef = useRef(onDone);
  const timer = useRef(0);
  useEffect(() => {
    onDoneRef.current = onDone;
  }, [onDone]);
  const start = useCallback(() => {
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => onDoneRef.current(), ALERT_MS);
  }, []);
  const pause = useCallback(() => window.clearTimeout(timer.current), []);
  // Each alert is a new key (a new mount), so the timer restarts per tap.
  useEffect(() => {
    start();
    return () => window.clearTimeout(timer.current);
  }, [start]);
  return (
    <div
      className="wo-closed-toast"
      data-testid="wo-closed-toast"
      onPointerEnter={pause}
      onPointerLeave={start}
      onFocus={pause}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) start();
      }}
    >
      <span className="wo-closed-toast-icon" aria-hidden>
        <ClockIcon size={22} />
      </span>
      <div className="wo-closed-toast-body">
        <p className="wo-closed-toast-head">
          <span className={`wo-closed-dot${opensIn != null ? " is-soon" : ""}`} aria-hidden />
          {closedHeadText(t, opensIn)}
        </p>
        <p className="wo-closed-toast-text">{withHours(t("woClosedHoursLine"), from, to)}</p>
        <p className="wo-closed-toast-hint">{t("woClosedCallNow")}</p>
      </div>
      <button type="button" className="wo-closed-toast-x" onClick={onDone} aria-label={t("woClose")}>
        <CloseIcon />
      </button>
      <ContactChips phone={phone} waUrl={waUrl} className="wo-closed-actions wo-closed-toast-actions" />
    </div>
  );
}

/** Restart the strip's glow (data-attention="on" while it plays). */
function highlightStrip(timer: { current: number }) {
  const el = document.getElementById(CLOSED_STRIP_ID);
  if (!el) return;
  window.clearTimeout(timer.current);
  el.removeAttribute("data-attention");
  void el.offsetWidth; // restart the CSS animation
  el.setAttribute("data-attention", "on");
  timer.current = window.setTimeout(() => el.removeAttribute("data-attention"), ATTENTION_MS);
}

/**
 * `closed`: ordering is ON but outside the hours. `held`: a sheet is open (size
 * sheet / cart) — the slide waits until it closes. `reveal`: scrolls the page
 * so the strip is in view under the fixed nav (resolves when it's there; does
 * nothing when it already is). Returns the guard for every Add / "+" on the
 * menu, the alert + screen-reader line to render, `dismiss` (drop the alert and
 * any waiting slide — the cart has its own closed line) and `rejected` (for the
 * basket: a rejected item's in-and-out is over).
 */
export function useClosedAddGate({
  closed,
  isOpenNow,
  from,
  to,
  opensIn,
  phone,
  waUrl,
  held,
  reveal,
}: {
  closed: boolean;
  /**
   * The clock at tap time (it may have turned since the last render): true =
   * take the Add. Without it the guard goes by `closed`.
   */
  isOpenNow?: () => boolean;
  from: string;
  to: string;
  /** Minutes to opening in the last half hour before it (0 = under a minute), else null. */
  opensIn: number | null;
  phone: string;
  waUrl: string | null;
  held: boolean;
  reveal: () => Promise<void>;
}): { guard: AddGuard; ui: ReactNode; dismiss: () => void; rejected: () => void } {
  const { t } = useLocale();
  /** A new number each alert, so another tap restarts its timer (0: none). */
  const [alertKey, setAlertKey] = useState(0);
  /** A new number each slide asked for; `slideWanted` says one is still waiting. */
  const [slideTick, setSlideTick] = useState(0);
  const slideWanted = useRef(false);
  const [live, setLive] = useState("");
  const closedRef = useRef(closed);
  const isOpenNowRef = useRef(isOpenNow);
  const revealRef = useRef(reveal);
  const glowTimer = useRef(0);
  const liveText = `${closedHeadText(t, opensIn)}. ${t("woClosedHoursLine").replace("{from}", from).replace("{to}", to)}. ${t("woClosedCallNow")}`;
  const liveTextRef = useRef(liveText);

  useEffect(() => {
    revealRef.current = reveal;
    liveTextRef.current = liveText;
    isOpenNowRef.current = isOpenNow;
  }, [reveal, liveText, isOpenNow]);

  useEffect(() => {
    closedRef.current = closed;
    if (!closed) {
      setAlertKey(0);
      slideWanted.current = false;
    }
  }, [closed]);

  useEffect(() => () => window.clearTimeout(glowTimer.current), []);

  /** Wait before sliding: after a tap the item bounces off the basket first. */
  const slideDelay = useRef(0);
  /** The waiting slide waits for `rejected` (up to its delay). */
  const waitSettle = useRef(false);
  /** A sheet covered the page while a slide waited. */
  const wasHeld = useRef(false);
  const askSlide = useCallback(() => {
    slideWanted.current = true;
    wasHeld.current = false;
    waitSettle.current = true;
    slideDelay.current = SETTLE_FALLBACK_MS;
    setSlideTick((k) => k + 1);
  }, []);

  /** From the basket: a rejected item's in-and-out is over. */
  const rejected = useCallback(() => {
    if (!slideWanted.current || !waitSettle.current) return;
    waitSettle.current = false;
    slideDelay.current = SETTLED_BEAT_MS;
    setSlideTick((k) => k + 1);
  }, []);

  // Run the waiting slide once no sheet covers the page (after the bounce).
  useEffect(() => {
    if (!slideWanted.current) return;
    if (held) {
      wasHeld.current = true;
      return;
    }
    const delay = wasHeld.current ? Math.max(slideDelay.current, AFTER_SHEET_MS) : slideDelay.current;
    wasHeld.current = false;
    const id = window.setTimeout(() => {
      if (!slideWanted.current || !closedRef.current) return;
      slideWanted.current = false;
      waitSettle.current = false;
      void revealRef.current().then(() => highlightStrip(glowTimer));
    }, delay);
    return () => window.clearTimeout(id);
  }, [slideTick, held]);

  const guard = useCallback<AddGuard>(
    (el, add) => {
      // The clock now, not the last render: 14:59:59 is closed, 15:00:00 is open.
      const openNow = isOpenNowRef.current ? isOpenNowRef.current() : !closedRef.current;
      if (openNow) {
        add();
        return;
      }
      closedRef.current = true;
      // Closed: nothing is added. Say why (re-announced even when the text is the same).
      setLive((prev) => (prev === liveTextRef.current ? `${liveTextRef.current}\u00a0` : liveTextRef.current));
      if (!readAck()) {
        writeAck();
        // Slide to the strip once the item is back out (set up before the
        // bounce starts: without motion the basket answers at once).
        askSlide();
        // In the size sheet the strip is covered: the alert says it now, the slide follows on close.
        if (el.closest(".wo-sheet")) setAlertKey((k) => k + 1);
      } else {
        setAlertKey((k) => k + 1);
      }
      rejectFrom(el);
    },
    [askSlide],
  );

  const hideAlert = useCallback(() => setAlertKey(0), []);
  const dismiss = useCallback(() => {
    setAlertKey(0);
    slideWanted.current = false;
    waitSettle.current = false;
  }, []);

  const ui = (
    <>
      <div className="wo-closed-toast-wrap">
        {alertKey > 0 ? (
          <ClosedAlertCard
            key={alertKey}
            from={from}
            to={to}
            opensIn={opensIn}
            phone={phone}
            waUrl={waUrl}
            onDone={hideAlert}
          />
        ) : null}
      </div>
      {/* The live line stays mounted (one that appears with its text often isn't read out). */}
      <p className="sr-only" aria-live="polite" aria-atomic="true">
        {live}
      </p>
    </>
  );

  return { guard, ui, dismiss, rejected };
}
