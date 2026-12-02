"use client";

import { useEffect, useMemo, useState, type ReactNode } from "react";
import type { AppUser, BusinessDayHours, Category, InventoryItem, Product, ShopSettings, StockCount } from "@bravobites/domain";
import {
  DEFAULT_BUSINESS_DAY_HOURS,
  businessDayHoursFromSettings,
  shiftBusinessDateKey,
  startOfBusinessDay,
  stockCountDateKey,
} from "@bravobites/domain";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { useLocale } from "@/i18n/locale-context";
import { mapFirebaseError } from "@/lib/errors";
import { onSettingsSnapshot, onStockCountsSince } from "@/lib/firestore";
import { reportFormatters } from "@/lib/owner-report-text";
import { readCachedPosCatalog } from "@/lib/pos-catalog";
import { shopNow } from "@/lib/shop-clock";
import {
  clearCountDraft,
  draftFilled,
  newCountClientId,
  pruneCountDrafts,
  readCountDraft,
  type CountDraft,
} from "@/lib/stock-count-form";
import { ClosingCountSheet } from "./ClosingCountSheet";
import { CountTotalChips, WaitingMark } from "./count-ui";
import { StockCountDetail } from "./StockCountDetail";
import { ICONS, Icon, NUM } from "./ui";

export type ClosingCountTabProps = {
  branchId: string;
  user: AppUser;
  /** The branch's stock rows with this PC's unsynced sales applied (withPendingStock) — "expected". */
  items: InventoryItem[];
  /** The rows listener has answered. */
  loaded: boolean;
  products: Product[];
  categories: Category[];
  /** Shop hours (business day). POS passes its settings; without them the tab reads them itself. */
  settings?: ShopSettings | null;
  /** Extra control before the toolbar (the owner's branch picker in Admin). */
  toolbarStart?: ReactNode;
};

/** Past counts listed: this many business days back. */
const PAST_DAYS = 30;

/**
 * Shop hours for the business day a count files under: the caller's settings,
 * else the live settings doc (from this PC's cache offline), else the POS's
 * saved catalog; the default day only when nothing at all is known.
 */
function useShopHours(settings: ShopSettings | null | undefined): BusinessDayHours | null {
  const [read, setRead] = useState<BusinessDayHours | null>(null);
  const given = settings ? businessDayHoursFromSettings(settings) : null;
  useEffect(() => {
    if (settings) return;
    let alive = true;
    let live = false;
    void readCachedPosCatalog()
      .then((c) => {
        if (alive && !live && c?.settings) setRead(businessDayHoursFromSettings(c.settings));
      })
      .catch(() => {});
    const unsub = onSettingsSnapshot(
      (s) => {
        live = true;
        if (alive) setRead(businessDayHoursFromSettings(s));
      },
      () => {
        if (alive) setRead((prev) => prev ?? DEFAULT_BUSINESS_DAY_HOURS);
      },
    );
    return () => {
      alive = false;
      unsub();
    };
  }, [settings]);
  return given ?? read;
}

/**
 * Inventory → Closing count: at night staff count the real stock; the form
 * shows what the system expected, what was counted and the difference, and
 * saving sets the stock to the count (offline too — it uploads later). Below:
 * the last 30 days of counts, each opening read-only.
 */
export function ClosingCountTab({ branchId, user, items, loaded, products, categories, settings, toolbarStart }: ClosingCountTabProps) {
  const { t, locale } = useLocale();
  const hours = useShopHours(settings);

  // The business day moves on by itself (checked every minute).
  const [now, setNow] = useState(() => shopNow());
  useEffect(() => {
    const id = window.setInterval(() => setNow(shopNow()), 60_000);
    return () => window.clearInterval(id);
  }, []);
  const dateKey = hours ? stockCountDateKey(now, hours) : null;

  const [counts, setCounts] = useState<StockCount[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const sinceIso = useMemo(
    () => (dateKey && hours ? startOfBusinessDay(shiftBusinessDateKey(dateKey, -(PAST_DAYS - 1)), hours).toISOString() : null),
    [dateKey, hours],
  );
  useEffect(() => {
    if (!sinceIso) return;
    setError(null);
    return onStockCountsSince(
      branchId,
      sinceIso,
      (c) => {
        setCounts(c);
        setError(null);
      },
      (err) => {
        setError(mapFirebaseError(err, locale));
        setCounts((prev) => prev ?? []);
      },
    );
  }, [branchId, sinceIso, locale]);

  // The unsaved count of this day (this browser).
  const [draft, setDraft] = useState<CountDraft | null>(null);
  const [draftTick, setDraftTick] = useState(0);
  useEffect(() => {
    if (!dateKey) return;
    pruneCountDrafts(branchId, dateKey);
    setDraft(readCountDraft(branchId, dateKey));
  }, [branchId, dateKey, draftTick]);
  const filled = draft ? draftFilled(draft.entries) : 0;

  /** Open form: its day and id are fixed while it is open. */
  const [form, setForm] = useState<{ date: string; draft: Pick<CountDraft, "countClientId" | "entries" | "note"> } | null>(null);
  const [discarding, setDiscarding] = useState(false);
  const [detail, setDetail] = useState<StockCount | null>(null);

  function startCount() {
    if (!dateKey) return;
    const d = readCountDraft(branchId, dateKey);
    setForm({ date: dateKey, draft: d ?? { countClientId: newCountClientId(), entries: {}, note: "" } });
  }

  const f = useMemo(() => reportFormatters(locale, false), [locale]);
  const fDay = useMemo(() => reportFormatters(locale, true), [locale]);
  const latest = counts?.[0];
  // The latest count's open copy (a sync confirming it updates the detail at once).
  const detailLive = detail ? (counts?.find((c) => c.id === detail.id) ?? detail) : null;
  const whenOf = (c: StockCount) => (c.date === dateKey ? f.when(c.createdAt) : fDay.dayTime(new Date(c.createdAt)));

  const canStart = loaded && items.length > 0 && Boolean(dateKey);

  return (
    <div className="space-y-4">
      {toolbarStart ? <div className="flex flex-wrap items-center gap-2">{toolbarStart}</div> : null}

      {/* Today's count */}
      <div className="overflow-hidden rounded-2xl border border-[var(--border)] bg-white shadow-[0_1px_2px_rgba(42,20,14,0.04)]">
        <div className="flex items-start gap-3 p-4">
          <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-[#f6e6d4] text-[var(--gold-deep)]">
            <Icon d={ICONS.count} size={22} />
          </span>
          <div className="min-w-0 flex-1">
            <p className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
              <span className="text-[15px] font-bold text-[var(--ink)]">{t("icTab")}</span>
              {dateKey ? (
                <span className="text-xs font-semibold text-stone-500">
                  {t("icDayLabel")} · <span className="text-[var(--gold-deep)]">{f.day(dateKey)}</span>
                </span>
              ) : null}
            </p>
            <p className="mt-0.5 text-sm text-stone-600">{t("icIntro")}</p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-3 border-t border-[#f0dcc6] bg-[#fffaf3] px-4 py-3">
          <div className="min-w-0 flex-1 text-sm" aria-live="polite">
            {counts === null ? (
              <span className="inline-block h-4 w-40 animate-pulse rounded bg-stone-100" aria-hidden />
            ) : latest ? (
              <div className="space-y-1">
                <p className="text-stone-600">
                  <span className="font-semibold text-[var(--ink)]">{t("icLastCount")}:</span>{" "}
                  {t("icLastCountBy").replace("{when}", whenOf(latest)).replace("{name}", latest.createdByName)}
                  {latest.pendingSync ? <WaitingMark className="ms-2 text-xs" /> : null}
                </p>
                <CountTotalChips totals={latest.totals} />
              </div>
            ) : (
              <p className="text-stone-600">{t("icNoCountYet")}</p>
            )}
            {filled > 0 ? (
              <p className="mt-1.5 flex flex-wrap items-center gap-x-2 text-xs font-semibold text-amber-800">
                <span className="h-2 w-2 rounded-full bg-amber-400" aria-hidden />
                {t("icDraftSaved").replace("{n}", String(filled))}
                <button
                  type="button"
                  className="min-h-11 min-w-11 rounded-md px-3 font-bold text-stone-600 underline-offset-2 hover:text-red-600 hover:underline"
                  onClick={() => setDiscarding(true)}
                >
                  {t("icDiscard")}
                </button>
              </p>
            ) : null}
          </div>
          <button
            type="button"
            className="btn min-h-12 w-full gap-2 px-5 sm:w-auto"
            onClick={startCount}
            disabled={!canStart}
            aria-haspopup="dialog"
          >
            <Icon d={filled > 0 ? ICONS.edit : ICONS.count} size={18} />
            {filled > 0 ? t("icContinue") : t("icStart")}
          </button>
        </div>
      </div>

      {loaded && items.length === 0 ? (
        <p className="toast-warn flex items-start gap-2">
          <span className="mt-0.5 shrink-0">
            <Icon d={ICONS.alert} size={16} />
          </span>
          {t("icNoItems")}
        </p>
      ) : null}

      {error ? <div className="toast-error">{error}</div> : null}

      {/* Past counts */}
      <section aria-labelledby="ic-past-title">
        <h4 id="ic-past-title" className="mb-2 flex items-baseline gap-2 text-[11px] font-bold uppercase tracking-[0.14em] text-stone-500">
          {t("icPastTitle")}
          <span className="font-semibold normal-case tracking-normal text-stone-400">· {t("icPastHint")}</span>
        </h4>
        {counts === null ? (
          <div className="space-y-2" aria-busy="true">
            {[0, 1].map((n) => (
              <div key={n} className="h-[4.5rem] animate-pulse rounded-2xl bg-stone-100" />
            ))}
          </div>
        ) : counts.length === 0 ? (
          <p className="rounded-2xl border border-dashed border-[var(--border)] bg-white px-4 py-8 text-center text-sm text-stone-600">
            {t("icPastEmpty")}
          </p>
        ) : (
          <ul className="space-y-2">
            {counts.map((c) => {
              const tone = c.totals.short > 0 ? "bg-red-500" : c.totals.over > 0 ? "bg-sky-500" : "bg-emerald-500";
              return (
                <li key={c.id}>
                  <button
                    type="button"
                    className="relative flex min-h-[4.25rem] w-full items-center gap-3 overflow-hidden rounded-2xl border border-[var(--border)] bg-white py-3 pe-3 ps-4 text-start shadow-[0_1px_2px_rgba(42,20,14,0.04)] transition hover:border-[var(--gold)]/50 hover:shadow-[0_2px_8px_rgba(42,20,14,0.08)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--gold)]"
                    onClick={() => setDetail(c)}
                    aria-haspopup="dialog"
                    aria-label={t("icOpenCount").replace("{when}", `${f.day(c.date)} ${f.when(c.createdAt)}`)}
                  >
                    <span className={`absolute inset-y-0 start-0 w-1 ${tone}`} aria-hidden />
                    <div className="min-w-0 flex-1">
                      <p className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                        <span className="text-[15px] font-bold text-[var(--ink)]">{f.day(c.date)}</span>
                        <span className="text-xs text-stone-500">
                          <span dir="ltr" style={NUM}>
                            {f.when(c.createdAt)}
                          </span>{" "}
                          · {c.createdByName}
                        </span>
                        {c.pendingSync ? <WaitingMark className="text-xs" /> : null}
                      </p>
                      <div className="mt-1.5">
                        <CountTotalChips totals={c.totals} />
                      </div>
                    </div>
                    <span className="-me-1 shrink-0 text-stone-400" aria-hidden>
                      <Icon d={ICONS.chevronEnd} size={18} className="rtl:-scale-x-100" />
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </section>

      {form ? (
        <ClosingCountSheet
          key={form.draft.countClientId}
          branchId={branchId}
          date={form.date}
          user={user}
          items={items}
          products={products}
          categories={categories}
          draft={form.draft}
          onClose={() => {
            setForm(null);
            setDraftTick((n) => n + 1);
          }}
        />
      ) : null}

      {detailLive ? <StockCountDetail count={detailLive} onClose={() => setDetail(null)} /> : null}

      <ConfirmDialog
        open={discarding}
        danger
        title={t("icDiscardTitle")}
        message={t("icDiscardBody")}
        confirmLabel={t("icDiscard")}
        cancelLabel={t("cancel")}
        onCancel={() => setDiscarding(false)}
        onConfirm={() => {
          if (dateKey) clearCountDraft(branchId, dateKey);
          setDiscarding(false);
          setDraftTick((n) => n + 1);
        }}
      />
    </div>
  );
}
