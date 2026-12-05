"use client";

/**
 * The basket fixed in the bottom-end corner while online ordering is on: our
 * red food bucket with a cheese drip; the item count on its front in a cream
 * disc (our BB logo there while it is empty), and — with items — a small dark
 * price tag under it ("Rs 1,500"). Tapping it opens the cart / checkout sheet.
 *
 * Phones (< 768px), with items: the same button turns into a full-width bar at
 * the bottom of the screen — the bucket with its count, "View basket", the
 * total and an arrow (mirrored in Urdu) — so it never sits over the end of an
 * Add button and says what it is. Empty, or over the size sheet (`raised`, next
 * to its Done button), it stays a small bucket in the corner: the first Add
 * still has something to fly into, and outside the order hours the item still
 * bounces off it. Tablets and desktop keep the bucket. All CSS
 * (.wo-basket-wrap.has-items:not(.is-raised)); the markup is the same.
 *
 * Every Add on the menu (Add buttons, "+" steppers, the size sheet — anything
 * with `data-wo-fly={productId}`) flies a small copy of the item's photo (or a
 * brand dot) in an arc into the basket; when it lands the basket wobbles and
 * the badge pops to the new number. Web Animations API, transform / opacity
 * only; nothing when the user prefers reduced motion (the badge just updates).
 *
 * Closed (outside the order hours) nothing goes in: the Add calls rejectFrom()
 * instead and the copy flies to the bucket's mouth, pops back OUT of it — up and
 * away towards where it came from, fading and shrinking — while the bucket
 * shakes "no". The count doesn't change. `onRejected` fires once that is over
 * (at once without motion), so the closed slide can wait for it.
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { formatPkr } from "@bravobites/domain";
import { useLocale } from "@/i18n/locale-context";
import { BrandLogo } from "@/components/Brand";
import { playBiteSound, playNopeSound, primeUiSounds } from "./ui-sounds";

/** Where an Add tap came from, captured at click time (the button may unmount right after). */
interface FlyOrigin {
  at: number;
  x: number;
  y: number;
  /** Start size of the flying copy (px). */
  size: number;
  /** The item's photo (already loaded on the card), or "" for a brand dot. */
  src: string;
  crossOrigin: string | null;
}

const FLY_MS = 640;
const LAND_SIZE = 22;
/** Closed: the pop back out of the bucket and away, after the flight. */
const REJECT_MS = 700;
/** How high it pops out above the mouth, and how far back sideways (px). */
const REJECT_UP = 120;
const REJECT_BACK = 70;
/** At its highest the popped-out copy is about this big again (px), so it is seen leaving. */
const REJECT_PEAK = 54;
/** Bucket geometry in the BucketBody viewBox (0–64): the mouth's centre line. */
const MOUTH_Y = 15 / 64;
/** An Add tap older than this doesn't fly (the count changed for another reason). */
const ORIGIN_TTL_MS = 1500;

/** Fired by flyFrom(): the next count change flies from this element. */
const FLY_FROM_EVENT = "wo:fly-from";
/** Fired by rejectFrom(): closed — fly from this element in and back out (nothing added). */
const REJECT_EVENT = "wo:reject-from";

/**
 * Fly the next Add from `el` (a menu card's Add button), not from what was
 * tapped last — for a control elsewhere that adds the item a card's Add asked
 * for. Call it right before the add.
 */
export function flyFrom(el: Element | null) {
  if (!el || !el.isConnected) return;
  document.dispatchEvent(new CustomEvent<Element>(FLY_FROM_EVENT, { detail: el }));
}

/**
 * Closed: show that an Add from `el` was NOT taken — its photo flies to the
 * basket and pops back out, the bucket shakes "no". The basket calls its
 * `onRejected` when that is over (or at once when it can't play).
 */
export function rejectFrom(el: Element | null) {
  if (!el || !el.isConnected) return;
  document.dispatchEvent(new CustomEvent<Element>(REJECT_EVENT, { detail: el }));
}

function prefersReducedMotion(): boolean {
  try {
    return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  } catch {
    return false;
  }
}

function centreInView(r: DOMRect): boolean {
  const cx = r.left + r.width / 2;
  const cy = r.top + r.height / 2;
  return r.width > 0 && cx >= 0 && cy >= 0 && cx <= window.innerWidth && cy <= window.innerHeight;
}

function photoOf(scope: Element | null): HTMLImageElement | null {
  const img = scope?.querySelector<HTMLImageElement>("img.menu-media-img") ?? null;
  if (!img || !img.complete || img.naturalWidth === 0 || img.classList.contains("is-fallback")) return null;
  return img;
}

function captureOrigin(el: Element): FlyOrigin {
  const pid = el.getAttribute("data-wo-fly") ?? "";
  // In a sheet the card is covered: fly from the tapped row, with the card's photo.
  const inSheet = Boolean(el.closest(".wo-sheet"));
  const card = inSheet ? null : el.closest(".landing-item");
  let img = photoOf(card);
  if (!img && pid) {
    try {
      img = photoOf(document.querySelector(`[data-wo-pid="${CSS.escape(pid)}"]`));
    } catch {
      img = null;
    }
  }
  const media = card?.querySelector(".landing-item-media") ?? null;
  const mediaRect = media?.getBoundingClientRect();
  const fromPhoto = Boolean(mediaRect && centreInView(mediaRect));
  const r = fromPhoto && mediaRect ? mediaRect : el.getBoundingClientRect();
  const size = fromPhoto ? Math.round(Math.min(76, Math.max(48, r.width * 0.42))) : 44;
  return {
    at: performance.now(),
    x: r.left + r.width / 2,
    y: r.top + r.height / 2,
    size,
    src: img ? img.currentSrc || img.src : "",
    crossOrigin: img?.getAttribute("crossorigin") ?? null,
  };
}

/**
 * Our food bucket, empty: a cream bucket with a red rim and a cheese drip (like
 * the logo's). The empty-basket picture in the cart sheet (the logo goes on its
 * front as an HTML layer there). Coloured in CSS (.wo-bucket-*).
 */
export function BucketArt({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 64 64" aria-hidden focusable="false">
      <path className="wo-bucket-body" d="M13.2 29h37.6l-3.5 26.6a3.6 3.6 0 0 1-3.6 3.1H20.3a3.6 3.6 0 0 1-3.6-3.1L13.2 29Z" />
      <path className="wo-bucket-shine" d="M46.8 31.5h-3.4l-2.2 25.4h2.4a1.6 1.6 0 0 0 1.6-1.4l1.6-24Z" />
      <g className="wo-bucket-drip">
        <path d="M13.4 29h37.2l-.3 2.6H13.7Z" />
        <rect x="18.4" y="29.5" width="3.4" height="6.4" rx="1.7" />
        <rect x="26.6" y="29.5" width="3" height="3.9" rx="1.5" />
        <rect x="38.8" y="29.5" width="3.4" height="7.6" rx="1.7" />
        <rect x="45" y="29.5" width="2.8" height="4.4" rx="1.4" />
      </g>
      <rect className="wo-bucket-rim" x="10.5" y="23" width="43" height="7.5" rx="3.75" />
      <rect className="wo-bucket-rim-shine" x="13" y="24.4" width="30" height="1.6" rx="0.8" />
    </svg>
  );
}

/**
 * Our food bucket: brand red, a cream rim around a dark opening, and a mustard
 * cheese drip under the rim (like the BB logo's). The count sits on its front
 * in a cream disc (.wo-basket-disc). Coloured in CSS (.wo-bk-*).
 */
function BucketBody() {
  return (
    <svg className="wo-basket-art" viewBox="0 0 64 64" aria-hidden focusable="false">
      <path
        className="wo-bk-body"
        d="M7 15 L13.4 56.2 A5 5 0 0 0 18.4 60.5 H45.6 A5 5 0 0 0 50.6 56.2 L57 15 A25 6.5 0 0 1 7 15 Z"
      />
      <path className="wo-bk-shade" d="M49.6 19.6 L57 15 L50.6 56.2 A5 5 0 0 1 45.6 60.5 H44 Z" />
      <path
        className="wo-bk-drip"
        d="M7.4 17.6 A25 6.5 0 0 0 56.6 17.6 L56.1 21 C55.2 23 53.4 23 52.8 21.4 C52.5 25.2 50.2 25.6 49.4 22.9 C46 24.4 41 25.1 36.3 25.3 C36 28.2 33.6 28.4 33.2 25.4 C26 25.5 18.6 24.6 14 23.2 C13.6 26.4 11.1 26.6 10.6 23.6 C9.1 22.8 8 21.8 7.9 21 Z"
      />
      <ellipse className="wo-bk-mouth" cx="32" cy="15" rx="25" ry="6.5" />
      <ellipse className="wo-bk-rim" cx="32" cy="15" rx="25" ry="6.5" />
    </svg>
  );
}

export function FloatingBasket({
  count,
  total,
  onOpen,
  onIntent,
  raised = false,
  onRejected,
}: {
  count: number;
  /** Basket total (Rs), shown in the small price tag while it has items. */
  total: number;
  onOpen: () => void;
  /** Hover / touch start: start loading the checkout chunk. */
  onIntent?: () => void;
  /** Above the size sheet (so the flight lands on something visible). */
  raised?: boolean;
  /** Closed: a rejected Add's in-and-out is over (at once when it didn't play). */
  onRejected?: () => void;
}) {
  const { t } = useLocale();
  const buttonRef = useRef<HTMLButtonElement>(null);
  const circleRef = useRef<HTMLSpanElement>(null);
  const badgeRef = useRef<HTMLSpanElement>(null);
  const originRef = useRef<FlyOrigin | null>(null);
  const prevCountRef = useRef<number | null>(null);
  const countRef = useRef(count);
  /** Add flights (the held badge counts these). */
  const flightsRef = useRef(new Set<Animation>());
  /** Closed: rejected items in the air (kept apart: they never land). */
  const rejectsRef = useRef(new Set<Animation>());
  const nodesRef = useRef(new Set<Element>());
  const wobbleRef = useRef<Animation | null>(null);
  const popRef = useRef<Animation | null>(null);
  const popNextRef = useRef(false);
  const aliveRef = useRef(true);
  const onRejectedRef = useRef(onRejected);
  /** Rejects in progress (data-reject="on" on the basket while any is). */
  const rejectingRef = useRef(0);
  /** While items are in the air the badge shows the old number; it counts up as each lands. */
  const [held, setHeld] = useState<number | null>(null);
  const [live, setLive] = useState("");

  const shown = held == null ? count : Math.min(held, count);

  useEffect(() => {
    onRejectedRef.current = onRejected;
  }, [onRejected]);

  const land = useCallback(() => {
    if (!aliveRef.current) return;
    playBiteSound();
    const left = flightsRef.current.size;
    setHeld((h) => (left === 0 || h == null ? null : Math.min(countRef.current, h + 1)));
    popNextRef.current = true;
    const circle = circleRef.current;
    if (circle && typeof circle.animate === "function") {
      wobbleRef.current?.cancel();
      wobbleRef.current = circle.animate(
        [
          { transform: "scale(1) rotate(0deg)" },
          { transform: "scale(1.16, 0.9) rotate(-7deg)", offset: 0.25 },
          { transform: "scale(0.94, 1.08) rotate(5deg)", offset: 0.5 },
          { transform: "scale(1.04) rotate(-2deg)", offset: 0.75 },
          { transform: "scale(1) rotate(0deg)" },
        ],
        { duration: 460, easing: "ease-out" },
      );
    }
  }, []);

  const setRejecting = useCallback((delta: number) => {
    rejectingRef.current = Math.max(0, rejectingRef.current + delta);
    const btn = buttonRef.current;
    if (!btn) return;
    if (rejectingRef.current > 0) btn.setAttribute("data-reject", "on");
    else btn.removeAttribute("data-reject");
  }, []);

  const rejected = useCallback(() => {
    if (aliveRef.current) onRejectedRef.current?.();
  }, []);

  /** The bucket shakes "no" (a few quick tilts) as the item pops back out. */
  const shakeNo = useCallback(() => {
    const circle = circleRef.current;
    if (!circle || typeof circle.animate !== "function") return;
    wobbleRef.current?.cancel();
    wobbleRef.current = circle.animate(
      [
        { transform: "translateX(0) rotate(0deg)", transformOrigin: "50% 85%" },
        { transform: "translateX(-3px) rotate(-10deg)", transformOrigin: "50% 85%", offset: 0.18 },
        { transform: "translateX(3px) rotate(9deg)", transformOrigin: "50% 85%", offset: 0.38 },
        { transform: "translateX(-2px) rotate(-6deg)", transformOrigin: "50% 85%", offset: 0.58 },
        { transform: "translateX(1px) rotate(3deg)", transformOrigin: "50% 85%", offset: 0.78 },
        { transform: "translateX(0) rotate(0deg)", transformOrigin: "50% 85%" },
      ],
      { duration: 560, delay: 70, easing: "ease-in-out" },
    );
  }, []);

  /**
   * Closed: from where the flight left it on the mouth (centre `x`, `y`, scale
   * `s`), the copy dips in, then is thrown back out — up and towards where it
   * came from (`dir` −1 / 1), growing for a moment, then shrinking and fading
   * away. `done` runs once it's gone. False: it couldn't run.
   */
  const popOut = useCallback(
    (node: HTMLElement, size: number, x: number, y: number, s: number, dir: number, done: () => void) => {
      if (typeof node.animate !== "function") return false;
      const half = size / 2;
      const at = (dx: number, dy: number, scale: number, deg: number) =>
        `translate3d(${(x + dx - half).toFixed(1)}px, ${(y + dy - half).toFixed(1)}px, 0) scale(${scale.toFixed(3)}) rotate(${deg.toFixed(1)}deg)`;
      const back = dir * REJECT_BACK;
      const peak = Math.max(s * 1.5, Math.min(1, REJECT_PEAK / size));
      const frames: Keyframe[] = [
        { transform: at(0, 0, s, -16), opacity: 1, offset: 0, easing: "ease-out" },
        // Dips into the mouth…
        { transform: at(0, 7, s * 0.86, -8), opacity: 1, offset: 0.14, easing: "cubic-bezier(0.15, 0.75, 0.3, 1)" },
        // …and is thrown back out, up and towards the card.
        { transform: at(back * 0.6, -REJECT_UP * 0.8, peak, dir * 14), opacity: 1, offset: 0.55, easing: "ease-in-out" },
        { transform: at(back * 0.85, -REJECT_UP * 0.95, peak * 0.85, dir * 24), opacity: 0.85, offset: 0.78, easing: "ease-in" },
        // Gone: smaller, fading.
        { transform: at(back, -REJECT_UP, peak * 0.45, dir * 34), opacity: 0, offset: 1 },
      ];
      node.classList.add("is-reject");
      const anim = node.animate(frames, { duration: REJECT_MS, fill: "both" });
      // Bite + pop: the bite with the dip, the pop as it's thrown back out.
      playNopeSound();
      rejectsRef.current.add(anim);
      shakeNo();
      let over = false;
      const finish = () => {
        if (over) return;
        over = true;
        window.clearTimeout(safety);
        rejectsRef.current.delete(anim);
        nodesRef.current.delete(node);
        node.remove();
        done();
      };
      const safety = window.setTimeout(() => {
        anim.cancel();
        finish();
      }, REJECT_MS + 600);
      anim.onfinish = finish;
      anim.oncancel = finish;
      return true;
    },
    [shakeNo],
  );

  /**
   * Fly the copy from `o` into the basket. `rejecting` (closed): it stops on the
   * mouth and pops back out (popOut) instead of landing; the count isn't touched.
   */
  const fly = useCallback(
    (o: FlyOrigin, rejecting: boolean) => {
      const circle = circleRef.current;
      if (!circle) return false;
      const end = circle.getBoundingClientRect();
      if (end.width === 0) return false;
      // No photo: a small brand-coloured dot.
      const size = o.src ? o.size : 26;
      const ex = end.left + end.width / 2;
      const endScale = Math.min(1, LAND_SIZE / size);
      // Rejecting: onto the mouth (it bounces off there); adding: into the middle.
      const ey = rejecting ? end.top + end.height * MOUTH_Y : end.top + end.height / 2 - 4;
      const sx = o.x;
      const sy = o.y;
      // Quadratic Bézier: a throw that rises a little, then drops into the basket.
      const cx = sx + (ex - sx) * 0.35;
      const cy = Math.max(12, Math.min(sy, ey) - Math.max(70, Math.abs(ex - sx) * 0.3));

      let node: HTMLElement;
      if (o.src) {
        const img = document.createElement("img");
        if (o.crossOrigin != null) img.crossOrigin = o.crossOrigin;
        img.decoding = "async";
        img.alt = "";
        img.src = o.src;
        node = img;
      } else {
        node = document.createElement("span");
        node.className = "wo-flyer-dot";
      }
      node.classList.add("wo-flyer");
      node.setAttribute("aria-hidden", "true");
      node.setAttribute("data-testid", "wo-flyer");
      if (rejecting) node.setAttribute("data-reject", "on");
      node.style.width = `${size}px`;
      node.style.height = `${size}px`;
      if (typeof node.animate !== "function") return false;

      const half = size / 2;
      const steps = 14;
      const frames: Keyframe[] = [];
      for (let i = 0; i <= steps; i++) {
        const p = i / steps;
        const q = 1 - p;
        const x = q * q * sx + 2 * q * p * cx + p * p * ex;
        const y = q * q * sy + 2 * q * p * cy + p * p * ey;
        // A small "pick up" first, then shrink into the basket.
        const s = p < 0.15 ? 1 + 0.12 * (p / 0.15) : 1.12 + (endScale - 1.12) * ((p - 0.15) / 0.85);
        frames.push({
          transform: `translate3d(${(x - half).toFixed(1)}px, ${(y - half).toFixed(1)}px, 0) scale(${s.toFixed(3)}) rotate(${(-16 * p).toFixed(1)}deg)`,
          // Rejecting: it stays in sight to pop back out.
          opacity: rejecting || p < 0.82 ? 1 : 1 - ((p - 0.82) / 0.18) * 0.75,
          offset: p,
        });
      }

      document.body.appendChild(node);
      nodesRef.current.add(node);
      const anim = node.animate(frames, { duration: FLY_MS, easing: "cubic-bezier(0.45, 0, 0.7, 1)", fill: "both" });
      (rejecting ? rejectsRef : flightsRef).current.add(anim);
      if (rejecting) setRejecting(1);
      // Back towards the side it came from (LTR: the basket is bottom-right).
      const dir = sx > ex ? 1 : -1;
      let over = false;
      const finish = (landed: boolean) => {
        if (over) return;
        over = true;
        window.clearTimeout(safety);
        anim.onfinish = null;
        anim.oncancel = null;
        if (rejecting) {
          rejectsRef.current.delete(anim);
          const gone = () => {
            setRejecting(-1);
            rejected();
          };
          // The pop takes over the same node (no gap between the two).
          const canPop = landed && aliveRef.current && document.visibilityState !== "hidden";
          if (canPop && popOut(node, size, ex, ey, endScale, dir, gone)) {
            anim.cancel();
            return;
          }
          nodesRef.current.delete(node);
          node.remove();
          gone();
          return;
        }
        flightsRef.current.delete(anim);
        nodesRef.current.delete(node);
        node.remove();
        if (landed) land();
        else if (aliveRef.current && flightsRef.current.size === 0) setHeld(null);
      };
      // A throttled background tab may never finish it: never leave it on the page.
      const safety = window.setTimeout(() => {
        anim.cancel();
        finish(true);
      }, FLY_MS + 600);
      anim.onfinish = () => finish(true);
      anim.oncancel = () => finish(false);
      return true;
    },
    [land, popOut, rejected, setRejecting],
  );

  /** Closed: the item flies in and back out; nothing is added. */
  const reject = useCallback(
    (o: FlyOrigin) => {
      if (prefersReducedMotion() || !fly(o, true)) {
        playNopeSound();
        window.setTimeout(rejected, 0);
      }
    },
    [fly, rejected],
  );

  // Remember where each Add tap came from (capture phase: before React's handler
  // re-renders the card and swaps "Add" for the stepper).
  useEffect(() => {
    const onClick = (e: MouseEvent) => {
      const target = e.target instanceof Element ? e.target : null;
      const el = target?.closest("[data-wo-fly]");
      if (!el || (el as HTMLButtonElement).disabled) return;
      originRef.current = captureOrigin(el);
    };
    const onFlyFrom = (e: Event) => {
      const el = (e as CustomEvent<Element>).detail;
      if (el instanceof Element) originRef.current = captureOrigin(el);
    };
    const onReject = (e: Event) => {
      const el = (e as CustomEvent<Element>).detail;
      // Nothing is added: this tap must not make a later count change fly.
      originRef.current = null;
      if (el instanceof Element) reject(captureOrigin(el));
      else window.setTimeout(rejected, 0);
    };
    primeUiSounds();
    document.addEventListener("click", onClick, true);
    document.addEventListener(FLY_FROM_EVENT, onFlyFrom);
    document.addEventListener(REJECT_EVENT, onReject);
    aliveRef.current = true;
    const flights = flightsRef.current;
    const rejects = rejectsRef.current;
    const nodes = nodesRef.current;
    return () => {
      aliveRef.current = false;
      document.removeEventListener("click", onClick, true);
      document.removeEventListener(FLY_FROM_EVENT, onFlyFrom);
      document.removeEventListener(REJECT_EVENT, onReject);
      flights.forEach((a) => a.cancel());
      flights.clear();
      rejects.forEach((a) => a.cancel());
      rejects.clear();
      nodes.forEach((n) => n.remove());
      nodes.clear();
      rejectingRef.current = 0;
    };
  }, [reject, rejected]);

  // The count went up because of an Add tap → fly. (Hydration, another tab or the
  // steppers inside the checkout sheet change it without a tap here: no flight.)
  useLayoutEffect(() => {
    const prev = prevCountRef.current;
    prevCountRef.current = count;
    countRef.current = count;
    const o = originRef.current;
    originRef.current = null;
    if (prev == null || count === prev) return;
    const fromTap = Boolean(o && performance.now() - o.at < ORIGIN_TTL_MS);
    if (fromTap) {
      setLive(count === 1 ? t("woBasketLiveOne") : t("woBasketLive").replace("{n}", String(count)));
    }
    if (count < prev) {
      setHeld((h) => (h == null ? null : Math.min(h, count)));
      return;
    }
    if (!o || !fromTap) return;
    const before = held == null ? prev : Math.min(held, prev);
    if (!prefersReducedMotion() && fly(o, false)) setHeld((h) => (h == null ? before : h));
    // No flight to land (reduced motion): the bite at once.
    else playBiteSound();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- runs on count changes only
  }, [count]);

  // Badge pops when a flight lands on it.
  useEffect(() => {
    if (!popNextRef.current) return;
    popNextRef.current = false;
    const badge = badgeRef.current;
    if (!badge || typeof badge.animate !== "function") return;
    popRef.current?.cancel();
    popRef.current = badge.animate(
      [
        { transform: "scale(1)" },
        { transform: "scale(1.5)", offset: 0.35 },
        { transform: "scale(0.9)", offset: 0.7 },
        { transform: "scale(1)" },
      ],
      { duration: 380, easing: "ease-out" },
    );
  }, [shown]);

  const label = count === 1 ? t("woBasketLabelOne") : t("woBasketLabel").replace("{n}", String(count));

  return (
    <div className={`wo-basket-wrap${raised ? " is-raised" : ""}${count > 0 ? " has-items" : ""}`}>
      <button
        ref={buttonRef}
        type="button"
        className={`wo-basket${count > 0 ? " has-items" : ""}`}
        onClick={onOpen}
        onPointerEnter={onIntent}
        onTouchStart={onIntent}
        onFocus={onIntent}
        aria-haspopup="dialog"
        aria-label={label}
        data-testid="wo-basket"
        data-count={count}
      >
        <span ref={circleRef} className="wo-basket-circle">
          <BucketBody />
          <span className="wo-basket-disc">
            {shown > 0 ? (
              <span ref={badgeRef} className="wo-basket-count" dir="ltr" data-testid="wo-basket-count">
                {shown}
              </span>
            ) : (
              <BrandLogo size="sm" className="wo-basket-logo" />
            )}
          </span>
        </span>
        {count > 0 ? (
          <>
            {/* Phones' bar only (CSS): "View basket" … total → */}
            <span className="wo-basket-bar-label" aria-hidden>
              {t("woViewCart")}
            </span>
            <span className="wo-basket-total" dir="ltr" data-testid="wo-basket-total">
              {formatPkr(total)}
            </span>
            <svg
              className="wo-basket-bar-arrow"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2.6"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden
              focusable="false"
            >
              <path d="M5 12h14M13 6l6 6-6 6" />
            </svg>
          </>
        ) : null}
      </button>
      <span className="wo-sr" aria-live="polite" role="status" data-testid="wo-basket-live">
        {live}
      </span>
    </div>
  );
}
