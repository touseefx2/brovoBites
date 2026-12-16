"use client";

/**
 * "Ready in" at web-order Confirm: one-tap chips for the usual times
 * (WEB_ORDER_READY_MINUTES) and "Other" — a number with − / + and a
 * Min | Hours switch, 5 min – 12 hours (the Firestore rules allow the same).
 * Under it: "Ready around 8:05 PM", the time the customer will be told.
 */
import { useEffect, useId, useState, type KeyboardEvent } from "react";
import {
  isValidReadyInMin,
  WEB_ORDER_READY_MAX,
  WEB_ORDER_READY_MIN,
  WEB_ORDER_READY_MINUTES,
} from "@bravobites/domain";
import { useLocale } from "@/i18n/locale-context";
import { formatReadyIn, readyClock } from "@/lib/web-orders/ready-time";

type Unit = "min" | "h";

/** Steps for − / + (and ↑ / ↓): 5 minutes, or half an hour. */
const STEP: Record<Unit, number> = { min: 5, h: 0.5 };
const LOW: Record<Unit, number> = { min: WEB_ORDER_READY_MIN, h: 0.5 };
const HIGH: Record<Unit, number> = { min: WEB_ORDER_READY_MAX, h: WEB_ORDER_READY_MAX / 60 };
/** "Other" with nothing chosen yet starts here. */
const START: { text: string; unit: Unit } = { text: "2", unit: "h" };

function toMinutes(text: string, unit: Unit): number | null {
  const n = Number.parseFloat(text);
  if (!Number.isFinite(n)) return null;
  const m = Math.round(unit === "h" ? n * 60 : n);
  return isValidReadyInMin(m) ? m : null;
}

/** 120 → "2" Hours, 90 → "90" Min (whole hours show as hours). */
function fromMinutes(min: number): { text: string; unit: Unit } {
  return min >= 60 && min % 60 === 0 ? { text: String(min / 60), unit: "h" } : { text: String(min), unit: "min" };
}

/** "10 min" → a big "10" over a small "min": four chips fit across the narrow column. */
function ReadyChipLabel({ text }: { text: string }) {
  const m = /^(\d+)\s+(\S+)$/.exec(text.trim());
  if (!m) return <span className="text-xs leading-tight">{text}</span>;
  return (
    <span className="wo-ready-chip-label" aria-hidden>
      <span className="wo-ready-chip-num">{m[1]}</span>
      <span className="wo-ready-chip-unit">{m[2]}</span>
    </span>
  );
}

export function ReadyInPicker({
  value,
  onChange,
  disabled,
}: {
  value: number | null;
  onChange: (min: number | null) => void;
  disabled?: boolean;
}) {
  const { t } = useLocale();
  const panelId = useId();
  const inputId = useId();
  const isChip = value != null && WEB_ORDER_READY_MINUTES.includes(value);
  const [custom, setCustom] = useState(value != null && !isChip);
  const [text, setText] = useState(() => (value != null && !isChip ? fromMinutes(value) : START).text);
  const [unit, setUnit] = useState<Unit>(() => (value != null && !isChip ? fromMinutes(value) : START).unit);
  const [now, setNow] = useState(() => Date.now());

  // The preview follows the clock while the dialog is open.
  useEffect(() => {
    if (value == null) return;
    setNow(Date.now());
    const tm = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(tm);
  }, [value]);

  // Set from outside (a claim already on the server): show it in the right place.
  useEffect(() => {
    if (value == null || (custom && toMinutes(text, unit) === value)) return;
    if (WEB_ORDER_READY_MINUTES.includes(value)) {
      if (custom) setCustom(false);
      return;
    }
    const f = fromMinutes(value);
    setCustom(true);
    setText(f.text);
    setUnit(f.unit);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only when the value itself changes
  }, [value]);

  function update(nextText: string, nextUnit: Unit) {
    setText(nextText);
    setUnit(nextUnit);
    onChange(toMinutes(nextText, nextUnit));
  }

  function openOther() {
    if (custom) return;
    const f = value != null ? fromMinutes(value) : START;
    setCustom(true);
    update(f.text, f.unit);
  }

  function step(dir: 1 | -1) {
    const s = STEP[unit];
    const n = Number.parseFloat(text);
    const base = Number.isFinite(n) ? n : LOW[unit];
    // Snap to the step grid first (17 → 20 / 15), then clamp to 5 min – 12 h.
    const snapped = dir > 0 ? Math.floor(base / s + 1e-9) * s + s : Math.ceil(base / s - 1e-9) * s - s;
    const next = Math.min(HIGH[unit], Math.max(LOW[unit], snapped));
    update(String(Math.round(next * 100) / 100), unit);
  }

  function onKey(e: KeyboardEvent<HTMLInputElement>) {
    if (e.key === "ArrowUp" || e.key === "ArrowDown") {
      e.preventDefault();
      step(e.key === "ArrowUp" ? 1 : -1);
    }
  }

  const customMin = toMinutes(text, unit);
  // Once claimed (disabled) the real time is confirm time + ready-in, not "now": no preview then.
  const readyAt = value != null && !disabled ? new Date(now + value * 60_000).toISOString() : null;
  const n = Number.parseFloat(text);
  const canLess = !disabled && (!Number.isFinite(n) || n > LOW[unit]);
  const canMore = !disabled && (!Number.isFinite(n) || n < HIGH[unit]);

  return (
    <section data-testid="wo-ready" className={`wo-box${value == null ? " is-todo" : ""}`}>
      <p className="pos-rail-title mb-2">{t("woReadyIn")}</p>
      <div className="grid grid-cols-4 gap-1.5">
        {WEB_ORDER_READY_MINUTES.map((m) => {
          const on = !custom && value === m;
          return (
            <button
              key={m}
              type="button"
              aria-pressed={on}
              disabled={disabled}
              data-testid={`wo-ready-${m}`}
              aria-label={formatReadyIn(m, t)}
              className={`pos-opt wo-ready-chip min-h-11 px-0.5 font-bold disabled:opacity-60 ${on ? "is-active" : ""}`}
              onClick={() => {
                setCustom(false);
                onChange(m);
              }}
            >
              <ReadyChipLabel text={formatReadyIn(m, t)} />
            </button>
          );
        })}
        <button
          type="button"
          aria-pressed={custom}
          aria-expanded={custom}
          aria-controls={panelId}
          disabled={disabled}
          data-testid="wo-ready-other"
          className={`pos-opt wo-ready-chip col-span-2 min-h-11 px-1 text-sm font-bold disabled:opacity-60 ${custom ? "is-active" : ""}`}
          onClick={openOther}
        >
          {t("woReadyOther")}
        </button>
      </div>

      {custom ? (
        <div id={panelId} role="group" aria-label={t("woReadyCustom")} className="wo-ready-custom mt-2">
          <div className="wo-ready-stepper">
            <button
              type="button"
              className="wo-ready-step"
              aria-label={t("woReadyLess")}
              disabled={!canLess}
              data-testid="wo-ready-less"
              onClick={() => step(-1)}
            >
              −
            </button>
            <input
              id={inputId}
              type="text"
              inputMode="decimal"
              dir="ltr"
              autoComplete="off"
              maxLength={5}
              aria-label={t("woReadyAmount")}
              aria-invalid={customMin == null}
              value={text}
              disabled={disabled}
              data-testid="wo-ready-num"
              onChange={(e) => update(e.target.value.replace(/[^\d.]/g, ""), unit)}
              onKeyDown={onKey}
              onFocus={(e) => e.currentTarget.select()}
              className="wo-input wo-ready-num"
            />
            <button
              type="button"
              className="wo-ready-step"
              aria-label={t("woReadyMore")}
              disabled={!canMore}
              data-testid="wo-ready-more"
              onClick={() => step(1)}
            >
              +
            </button>
          </div>
          <div className="pos-paystat mt-1.5" role="radiogroup" aria-label={t("woReadyAmount")}>
            {(["min", "h"] as const).map((u) => (
              <button
                key={u}
                type="button"
                role="radio"
                aria-checked={unit === u}
                disabled={disabled}
                data-testid={`wo-ready-unit-${u}`}
                className={`pos-paystat-btn${unit === u ? " is-on" : ""}`}
                onClick={() => update(text, u)}
              >
                {u === "min" ? t("woUnitMin") : t("woUnitHours")}
              </button>
            ))}
          </div>
          {customMin == null ? (
            <p className="wo-warn mt-1.5 text-center" role="alert" data-testid="wo-ready-range">
              {t("woReadyRange")}
            </p>
          ) : null}
        </div>
      ) : null}

      {readyAt ? (
        <p className="wo-ready-preview mt-2" aria-live="polite" data-testid="wo-ready-preview">
          {custom && value != null ? <span className="wo-ready-preview-dur">{formatReadyIn(value, t)} · </span> : null}
          {t("woReadyAround").replace("{time}", readyClock(readyAt, now))}
        </p>
      ) : null}
    </section>
  );
}
