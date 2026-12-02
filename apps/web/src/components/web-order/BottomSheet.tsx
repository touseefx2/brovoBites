"use client";

import { useEffect, useId, useRef, useSyncExternalStore, type ReactNode, type Ref } from "react";

/*
 * Toast slots: every open sheet has an empty spot under its header. While a
 * sheet is open the site toasts (order status, "Logged out") render there —
 * in the sheet, under its Back / Close buttons — instead of fixed at the top
 * of the screen, where they would cover the sheet's header (phones) and sit
 * outside the modal dialog. The newest open sheet wins.
 */
const toastSlots: HTMLElement[] = [];
const slotListeners = new Set<() => void>();

function setToastSlot(el: HTMLElement, open: boolean) {
  const at = toastSlots.indexOf(el);
  if (at >= 0) toastSlots.splice(at, 1);
  if (open) toastSlots.push(el);
  slotListeners.forEach((l) => l());
}

function subscribeToastSlot(listener: () => void) {
  slotListeners.add(listener);
  return () => {
    slotListeners.delete(listener);
  };
}

/** The open sheet's toast spot (portal the toasts there), or null when no sheet is open. */
export function useSheetToastSlot(): HTMLElement | null {
  return useSyncExternalStore(
    subscribeToastSlot,
    () => toastSlots[toastSlots.length - 1] ?? null,
    () => null,
  );
}

/** Open sheets, oldest first: Escape closes only the top one (a deal's choices over the basket). */
const openSheets: object[] = [];

/** What Tab can reach inside a sheet (shown, not disabled, not taken out with tabindex -1). */
const TABBABLE = [
  "a[href]",
  "button:not([disabled])",
  'input:not([disabled]):not([type="hidden"])',
  "select:not([disabled])",
  "textarea:not([disabled])",
  "[tabindex]",
]
  .map((s) => `${s}:not([tabindex="-1"])`)
  .join(",");

function tabbables(panel: HTMLElement): HTMLElement[] {
  return Array.from(panel.querySelectorAll<HTMLElement>(TABBABLE)).filter((el) => el.getClientRects().length > 0);
}

/**
 * A bottom sheet on phones, a centred panel on wide screens. Escape / the
 * backdrop / the close button close it; the page behind doesn't scroll while
 * it is open; focus moves in on open and back to the opener on close.
 */
export function BottomSheet({
  title,
  closeLabel,
  onClose,
  children,
  footer,
  className = "",
  label,
  headStart,
  subhead,
  bodyRef,
}: {
  title: ReactNode;
  closeLabel: string;
  onClose: () => void;
  children: ReactNode;
  /** Pinned under the scrolling body (totals + main button). */
  footer?: ReactNode;
  className?: string;
  /** Accessible name of the dialog when it should differ from the visible title. */
  label?: string;
  /** Before the title (e.g. a back arrow). */
  headStart?: ReactNode;
  /** A slim line under the header that doesn't scroll (e.g. "Closed now"). */
  subhead?: ReactNode;
  /** The scrolling body (to scroll it back to the top). */
  bodyRef?: Ref<HTMLDivElement>;
}) {
  const panelRef = useRef<HTMLDivElement>(null);
  const toastSlotRef = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const onCloseRef = useRef(onClose);
  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  useEffect(() => {
    const slot = toastSlotRef.current;
    if (!slot) return;
    setToastSlot(slot, true);
    return () => setToastSlot(slot, false);
  }, []);

  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    const root = document.documentElement;
    const prevOverflow = root.style.overflow;
    root.style.overflow = "hidden";
    panelRef.current?.focus({ preventScroll: true });
    const me = {};
    openSheets.push(me);
    const onKey = (e: KeyboardEvent) => {
      if (openSheets[openSheets.length - 1] !== me) return;
      if (e.key === "Escape") onCloseRef.current();
      else if (e.key === "Tab" && panelRef.current) {
        // aria-modal: Tab / Shift+Tab go round inside the top sheet, never to the page behind.
        const panel = panelRef.current;
        const list = tabbables(panel);
        const at = document.activeElement;
        if (!list.length) {
          e.preventDefault();
          panel.focus({ preventScroll: true });
          return;
        }
        const first = list[0];
        const last = list[list.length - 1];
        const inside = at instanceof Node && panel.contains(at);
        if (e.shiftKey ? !inside || at === first || at === panel : !inside || at === last) {
          e.preventDefault();
          (e.shiftKey ? last : first).focus();
        }
      }
    };
    document.addEventListener("keydown", onKey);
    return () => {
      const at = openSheets.indexOf(me);
      if (at >= 0) openSheets.splice(at, 1);
      document.removeEventListener("keydown", onKey);
      root.style.overflow = prevOverflow;
      opener?.focus?.({ preventScroll: true });
    };
  }, []);

  return (
    <div className="wo-sheet-layer">
      <div className="wo-sheet-backdrop" onClick={() => onCloseRef.current()} aria-hidden />
      <div
        ref={panelRef}
        className={`wo-sheet ${className}`.trim()}
        role="dialog"
        aria-modal="true"
        aria-label={label}
        aria-labelledby={label ? undefined : titleId}
        tabIndex={-1}
      >
        {/* Phones: the grab-handle look of a bottom sheet (visual only). */}
        <span className="wo-sheet-grab" aria-hidden />
        <div className="wo-sheet-head">
          {headStart}
          <h2 id={titleId} className="wo-sheet-title">
            {title}
          </h2>
          <button type="button" className="wo-icon-btn" onClick={() => onCloseRef.current()} aria-label={closeLabel}>
            <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" aria-hidden>
              <path d="M6 6l12 12M18 6L6 18" />
            </svg>
          </button>
        </div>
        <div ref={toastSlotRef} className="wo-sheet-toast-slot" />
        {subhead}
        <div ref={bodyRef} className="wo-sheet-body">
          {children}
        </div>
        {footer ? <div className="wo-sheet-foot">{footer}</div> : null}
      </div>
    </div>
  );
}
