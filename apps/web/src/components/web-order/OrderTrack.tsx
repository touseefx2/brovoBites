"use client";

/**
 * The order's way from Placed to Completed as one row of four steps (same on
 * phones): a green tick on the finished ones, the current one lit. Above it,
 * in words, where the order is now.
 */
import type { ReactNode } from "react";

export type TrackStep = { key: string; label: string; icon: "placed" | "confirmed" | "bag" | "rider" | "done" };

const ICON: Record<TrackStep["icon"], ReactNode> = {
  placed: <path d="M6 3h12v18l-3-2-3 2-3-2-3 2zM9 8h6M9 12h6" />,
  confirmed: <path d="M6 13.5V20h12v-6.5M6 17h12M6 13.5a4 4 0 1 1 1.6-7.6 4.6 4.6 0 0 1 8.8 0A4 4 0 1 1 18 13.5" />,
  bag: <path d="M5 8h14l-1.1 11.2a2 2 0 0 1-2 1.8H8.1a2 2 0 0 1-2-1.8L5 8ZM9 10V7a3 3 0 0 1 6 0v3" />,
  rider: (
    <>
      <circle cx="6" cy="17" r="2.5" />
      <circle cx="18" cy="17" r="2.5" />
      <path d="M8.5 17h6.5l2-6h-4M13 5h2.5l1.5 6M3.5 13h6l1 4" />
    </>
  ),
  done: <path d="M3.5 11 12 4l8.5 7M6 9.5V20h12V9.5M10 20v-5h4v5" />,
};

export function OrderTrack({
  steps,
  current,
  finished,
  title,
  detail,
}: {
  steps: TrackStep[];
  /** Index of the step the order is on. */
  current: number;
  /** The last step is done too (picked up / delivered). */
  finished: boolean;
  /** Where the order is now, in words (none while the ready time says it). */
  title?: string;
  detail?: string;
}) {
  return (
    <div className="wo-timeline">
      {title ? (
        <p className={`wo-track-now${finished ? " is-done" : ""}`}>
          {title}
          {detail ? <span className="wo-track-detail">{detail}</span> : null}
        </p>
      ) : null}
      <ol className="wo-track">
        {steps.map((s, i) => {
          const done = i < current || (finished && i === current);
          return (
            <li
              key={s.key}
              className="wo-track-step"
              data-state={done ? "done" : i === current ? "now" : "todo"}
              aria-current={i === current ? "step" : undefined}
            >
              <span className="wo-track-dot" aria-hidden>
                <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth={done ? 3 : 2} strokeLinecap="round" strokeLinejoin="round">
                  {done ? <path d="M5 12.5l4.5 4.5L19 7.5" /> : ICON[s.icon]}
                </svg>
              </span>
              <span className="wo-track-label">{s.label}</span>
            </li>
          );
        })}
      </ol>
    </div>
  );
}
