"use client";

import { useRef, type KeyboardEvent } from "react";
import type { MessageKey } from "@/i18n/dictionaries";
import { useLocale } from "@/i18n/locale-context";
import { ICONS, Icon } from "./ui";

export type InventoryTab = "stock" | "count" | "use";

const TABS: { key: InventoryTab; label: MessageKey; icon: keyof typeof ICONS }[] = [
  { key: "stock", label: "suTabStock", icon: "box" },
  { key: "count", label: "icTab", icon: "count" },
  { key: "use", label: "suTab", icon: "use" },
];

/**
 * Inventory sections: Stock (the stock list) | Closing count | Stock use.
 * A segmented tab bar — the white active segment on a stone track also turns
 * dark in the POS (08-pos-theme.css `.bg-stone-100 > .bg-white`).
 */
export function InventoryTabs({
  idBase,
  value,
  onChange,
}: {
  /** Ids for tab ↔ panel (aria-controls / aria-labelledby). */
  idBase: string;
  value: InventoryTab;
  onChange: (tab: InventoryTab) => void;
}) {
  const { t } = useLocale();
  const refs = useRef<(HTMLButtonElement | null)[]>([]);

  // Arrow keys move along the bar (reading order: flipped in Urdu), Home / End jump.
  function onKeyDown(e: KeyboardEvent<HTMLDivElement>) {
    const at = TABS.findIndex((tab) => tab.key === value);
    const rtl = document.documentElement.dir === "rtl";
    let next = -1;
    if (e.key === "ArrowRight") next = at + (rtl ? -1 : 1);
    else if (e.key === "ArrowLeft") next = at + (rtl ? 1 : -1);
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = TABS.length - 1;
    else return;
    e.preventDefault();
    next = (next + TABS.length) % TABS.length;
    onChange(TABS[next].key);
    refs.current[next]?.focus();
  }

  return (
    <div
      role="tablist"
      aria-label={t("suTabsLabel")}
      className="grid grid-cols-3 gap-1 rounded-2xl bg-stone-100 p-1 ring-1 ring-stone-200"
      onKeyDown={onKeyDown}
    >
      {TABS.map((tab, i) => {
        const on = tab.key === value;
        return (
          <button
            key={tab.key}
            ref={(el) => {
              refs.current[i] = el;
            }}
            type="button"
            role="tab"
            id={`${idBase}-tab-${tab.key}`}
            aria-selected={on}
            aria-controls={`${idBase}-panel-${tab.key}`}
            tabIndex={on ? 0 : -1}
            onClick={() => onChange(tab.key)}
            className={`flex min-h-11 min-w-0 items-center justify-center gap-2 rounded-xl px-2 text-[13px] font-bold leading-tight transition sm:text-sm ${
              on
                ? "bg-white text-[var(--ink)] shadow-[0_1px_3px_rgba(42,20,14,0.12)]"
                : "text-stone-600 hover:text-[var(--ink)]"
            }`}
          >
            <span className={`hidden shrink-0 sm:inline-flex ${on ? "text-[var(--gold-deep)]" : "text-stone-400"}`}>
              <Icon d={ICONS[tab.icon]} size={17} />
            </span>
            <span className="py-1 text-center">{t(tab.label)}</span>
          </button>
        );
      })}
    </div>
  );
}
