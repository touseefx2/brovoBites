"use client";

import { useEffect, useRef, type ReactNode, type Ref } from "react";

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
  const onCloseRef = useRef(onClose);
  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    const root = document.documentElement;
    const prevOverflow = root.style.overflow;
    root.style.overflow = "hidden";
    panelRef.current?.focus({ preventScroll: true });
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onCloseRef.current();
    };
    document.addEventListener("keydown", onKey);
    return () => {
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
        aria-labelledby={label ? undefined : "wo-sheet-title"}
        tabIndex={-1}
      >
        {/* Phones: the grab-handle look of a bottom sheet (visual only). */}
        <span className="wo-sheet-grab" aria-hidden />
        <div className="wo-sheet-head">
          {headStart}
          <h2 id="wo-sheet-title" className="wo-sheet-title">
            {title}
          </h2>
          <button type="button" className="wo-icon-btn" onClick={() => onCloseRef.current()} aria-label={closeLabel}>
            <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" aria-hidden>
              <path d="M6 6l12 12M18 6L6 18" />
            </svg>
          </button>
        </div>
        {subhead}
        <div ref={bodyRef} className="wo-sheet-body">
          {children}
        </div>
        {footer ? <div className="wo-sheet-foot">{footer}</div> : null}
      </div>
    </div>
  );
}
