"use client";

import { useId } from "react";
import { useLocale } from "@/i18n/locale-context";

/**
 * Expense "paid from": the cash drawer (default — expected cash goes down) or
 * bank / own pocket (still an expense, the drawer is not touched).
 */
export function ExpensePaidFromChoice({
  fromDrawer,
  onChange,
  dark = false,
  disabled = false,
}: {
  fromDrawer: boolean;
  onChange: (fromDrawer: boolean) => void;
  /** On the POS sheet's dark form. */
  dark?: boolean;
  disabled?: boolean;
}) {
  const { t } = useLocale();
  const labelId = useId();
  const options = [
    { value: true, label: t("expensePaidDrawer"), testId: "expense-paid-drawer" },
    { value: false, label: t("expensePaidOther"), testId: "expense-paid-other" },
  ];
  const labelClass = dark
    ? "modal-dark-muted mb-1.5 block text-[11px] font-semibold uppercase tracking-[0.12em]"
    : "mb-1.5 block text-[11px] font-semibold uppercase tracking-[0.12em] text-stone-500";
  return (
    <div>
      <span className={labelClass} id={labelId}>
        {t("expensePaidFrom")}
      </span>
      <div
        role="radiogroup"
        aria-labelledby={labelId}
        data-testid="expense-paid-from"
        className={`grid grid-cols-2 gap-1 rounded-xl p-1 ${dark ? "bg-white/5 ring-1 ring-[rgba(240,176,40,0.18)]" : "bg-stone-100"}`}
      >
        {options.map((o) => {
          const on = o.value === fromDrawer;
          const tone = on
            ? dark
              ? "bg-[var(--bb-cream-100)] text-[var(--ink)] shadow-sm"
              : "bg-white text-[var(--ink)] shadow-sm"
            : dark
              ? "text-[#fff4e8]/70 hover:text-[#fff4e8]"
              : "text-stone-600 hover:text-stone-800";
          return (
            <button
              key={o.testId}
              type="button"
              role="radio"
              aria-checked={on}
              disabled={disabled}
              data-testid={o.testId}
              onClick={() => onChange(o.value)}
              className={`min-h-10 rounded-lg px-2 text-sm font-semibold transition disabled:opacity-60 pointer-coarse:min-h-11 ${tone}`}
            >
              {o.label}
            </button>
          );
        })}
      </div>
      <p className={`mt-1.5 text-[11px] leading-snug ${dark ? "modal-dark-muted" : "text-stone-500"}`}>
        {t(fromDrawer ? "expensePaidDrawerHint" : "expensePaidOtherHint")}
      </p>
    </div>
  );
}

/** Small tag on an expense row paid by bank / own pocket. */
export function NotFromDrawerTag() {
  const { t } = useLocale();
  return (
    <span
      className="inline-flex shrink-0 items-center rounded-md bg-sky-50 px-1.5 py-0.5 text-[10px] font-bold uppercase tracking-wide text-sky-700"
      data-testid="expense-not-from-drawer"
    >
      {t("expenseNotFromDrawer")}
    </span>
  );
}
