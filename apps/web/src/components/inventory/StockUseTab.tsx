"use client";

import { useEffect, useMemo, useState, type ReactNode } from "react";
import type { AppUser, Category, InventoryItem, Product, StockRecipe } from "@bravobites/domain";
import { canManageMenu, stockRecipeMap } from "@bravobites/domain";
import type { MessageKey } from "@/i18n/dictionaries";
import { useLocale } from "@/i18n/locale-context";
import { mapFirebaseError } from "@/lib/errors";
import { onStockRecipesSnapshot } from "@/lib/firestore";
import {
  missingRecipeLines,
  recipeOfUnit,
  soldUnits,
  stockRowsByKey,
  stockUsePreview,
  stockUseStatus,
  withoutRecipeOf,
  type SoldUnit,
  type StockUsePreviewLine,
  type StockUseStatus,
} from "@/lib/stock-use-preview";
import { StockUseEditor } from "./StockUseEditor";
import { StockUseSummary, soldUnitName } from "./StockUseSummary";
import { ICONS, Icon, NUM } from "./ui";

type UseFilter = "all" | StockUseStatus;

interface UseRowData {
  unit: SoldUnit;
  /** The rule deciding this item (its size's, else the all-sizes one). */
  recipe?: StockRecipe;
  /** Rule set for all sizes, used by this size (no rule of its own). */
  inherited: boolean;
  lines: StockUsePreviewLine[];
  status: StockUseStatus;
  /** Rule lines naming rows this branch doesn't stock. */
  missing: number;
}

const FILTERS: { key: UseFilter; label: MessageKey; title?: MessageKey }[] = [
  { key: "all", label: "suFilterAll" },
  { key: "none", label: "suFilterNone", title: "suFilterNoneHint" },
  { key: "custom", label: "suFilterCustom" },
  { key: "auto", label: "suFilterAuto" },
];

const STATUS_BAR: Record<StockUseStatus, string> = {
  custom: "bg-[var(--gold)]",
  auto: "bg-stone-300 dark:bg-stone-600",
  none: "bg-red-500",
};

/**
 * Inventory → Stock use: per menu item (one row per size, deals included)
 * what ONE sale takes from this branch's stock now — the sale engine's own
 * answer — and whether a rule ("Custom") or the automatic matching ("Auto")
 * decides it. The owner taps a row to set the rule; staff only read.
 */
export function StockUseTab({
  branchId,
  user,
  items,
  itemsLoaded,
  products,
  productsLoaded,
  categories,
  toolbarStart,
}: {
  branchId: string;
  user: AppUser;
  /** The branch's stock rows. */
  items: InventoryItem[];
  itemsLoaded: boolean;
  /** Active menu items. */
  products: Product[];
  productsLoaded: boolean;
  categories: Category[];
  /** Extra control before the search (the owner's branch picker in Admin). */
  toolbarStart?: ReactNode;
}) {
  const { t, locale } = useLocale();
  // Recipes are shared by every branch like the menu: only the owner edits (rules check the same).
  const canEdit = user.isActive && canManageMenu(user.role);

  const [recipes, setRecipes] = useState<StockRecipe[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<UseFilter>("all");
  const [queryText, setQueryText] = useState("");
  const [openKey, setOpenKey] = useState<string | null>(null);

  useEffect(
    () =>
      onStockRecipesSnapshot(
        (r) => {
          setRecipes(r);
          setError(null);
        },
        (err) => {
          setError(mapFirebaseError(err, locale));
          setRecipes((prev) => prev ?? []);
        },
      ),
    [locale],
  );

  const recipeMap = useMemo(() => stockRecipeMap(recipes ?? []), [recipes]);
  const invByKey = useMemo(() => stockRowsByKey(items), [items]);
  const units = useMemo(() => soldUnits(products), [products]);

  const rows = useMemo<UseRowData[]>(
    () =>
      units.map((unit) => {
        const recipe = recipeOfUnit(recipeMap, unit);
        const lines = stockUsePreview(unit, products, invByKey, recipeMap);
        return {
          unit,
          recipe,
          inherited: Boolean(recipe && unit.variation && recipe.variationId !== unit.variation.id),
          lines,
          status: stockUseStatus(recipe, lines, unit),
          missing: missingRecipeLines(recipe, invByKey),
        };
      }),
    [units, products, invByKey, recipeMap],
  );

  const counts = useMemo(() => {
    const c: Record<UseFilter, number> = { all: rows.length, custom: 0, auto: 0, none: 0 };
    for (const r of rows) c[r.status] += 1;
    return c;
  }, [rows]);

  const catName = useMemo(() => new Map(categories.map((c) => [c.id, c.name])), [categories]);

  const groups = useMemo(() => {
    const q = queryText.trim().toLowerCase();
    const byCat = new Map<string, UseRowData[]>();
    for (const r of rows) {
      if (filter !== "all" && r.status !== filter) continue;
      if (q) {
        const hay = [r.unit.product.name, r.unit.variation?.label ?? "", catName.get(r.unit.product.categoryId) ?? ""]
          .join(" ")
          .toLowerCase();
        if (!hay.includes(q)) continue;
      }
      const list = byCat.get(r.unit.product.categoryId) ?? [];
      list.push(r);
      byCat.set(r.unit.product.categoryId, list);
    }
    const out: { id: string; name: string; rows: UseRowData[] }[] = [];
    for (const c of categories) {
      const list = byCat.get(c.id);
      if (list?.length) out.push({ id: c.id, name: c.name, rows: list });
      byCat.delete(c.id);
    }
    const rest = [...byCat.values()].flat();
    if (rest.length) out.push({ id: "_other", name: t("other"), rows: rest });
    return out;
  }, [rows, filter, queryText, categories, catName, t]);

  const loading = !productsLoaded || !itemsLoaded || recipes === null;
  const openRow = openKey ? rows.find((r) => r.unit.key === openKey) : undefined;

  return (
    <div className="space-y-4">
      {/* What this tab is */}
      <div className="flex items-start gap-3 rounded-2xl border border-[var(--border)] bg-white p-4 shadow-[0_1px_2px_rgba(42,20,14,0.04)]">
        <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-[#f6e6d4] text-[var(--gold-deep)]">
          <Icon d={ICONS.use} size={22} />
        </span>
        <div className="min-w-0 flex-1">
          <p className="text-[15px] font-bold text-[var(--ink)]">{t("suIntroTitle")}</p>
          <p className="mt-0.5 text-sm text-stone-600">{t("suIntro")}</p>
          <p className="mt-1 text-xs text-stone-500">{t("suIntroScope")}</p>
          {!canEdit ? (
            <p className="mt-2.5 inline-flex items-center gap-1.5 rounded-lg bg-stone-100 px-2.5 py-1.5 text-xs font-semibold text-stone-700">
              <Icon d={ICONS.lock} size={14} />
              {t("suOwnerOnly")}
            </p>
          ) : null}
        </div>
      </div>

      {/* Filters — each chip shows how many */}
      <div className="flex flex-wrap gap-1.5" role="group" aria-label={t("suTab")}>
        {FILTERS.map((f) => {
          const on = filter === f.key;
          return (
            <button
              key={f.key}
              type="button"
              aria-pressed={on}
              title={f.title ? t(f.title) : undefined}
              onClick={() => setFilter(on && f.key !== "all" ? "all" : f.key)}
              className={`inv-cat-chip inline-flex min-h-11 items-center gap-2 rounded-full px-3.5 text-[13px] font-bold transition ${
                on
                  ? "bg-[#2a140e] text-[#fff4e8] dark:bg-[var(--gold)] dark:text-[#2a140e]"
                  : "bg-white text-stone-700 ring-1 ring-[var(--border)] hover:ring-[var(--gold)]/50 dark:bg-stone-800 dark:text-stone-200"
              }`}
            >
              {f.key === "none" ? <span className="h-2 w-2 rounded-full bg-red-500" aria-hidden /> : null}
              {f.key === "custom" ? <span className="h-2 w-2 rounded-full bg-[var(--gold)]" aria-hidden /> : null}
              {t(f.label)}
              <span
                className={`min-w-6 rounded-full px-1.5 py-0.5 text-center text-[11px] tabular-nums ${
                  on ? "bg-white/15 dark:bg-[rgba(42,20,14,0.14)]" : "bg-stone-100 text-stone-600"
                }`}
                style={NUM}
                dir="ltr"
              >
                {loading ? "–" : counts[f.key]}
              </span>
            </button>
          );
        })}
      </div>

      {/* Toolbar */}
      <div className="flex flex-wrap items-center gap-2">
        {toolbarStart}
        <label className="relative min-w-[12rem] flex-1">
          <span className="sr-only">{t("suSearch")}</span>
          <span className="pointer-events-none absolute inset-y-0 start-3 flex items-center text-stone-400">
            <Icon d={ICONS.search} size={16} />
          </span>
          <input
            className="input input-with-icon min-h-11 text-[15px]"
            value={queryText}
            onChange={(e) => setQueryText(e.target.value)}
            placeholder={t("suSearch")}
            autoComplete="off"
          />
        </label>
      </div>

      {error ? <div className="toast-error">{error}</div> : null}

      {loading ? (
        <div className="space-y-2" aria-busy="true">
          {[0, 1, 2, 3].map((n) => (
            <div key={n} className="h-[4.25rem] animate-pulse rounded-2xl bg-stone-100" />
          ))}
        </div>
      ) : units.length === 0 ? (
        <div className="rounded-2xl border border-dashed border-[var(--border)] bg-white px-6 py-10 text-center">
          <span className="mx-auto flex h-12 w-12 items-center justify-center rounded-2xl bg-[#f6e6d4] text-[var(--gold-deep)]">
            <Icon d={ICONS.use} size={22} />
          </span>
          <p className="mt-3 text-base font-bold text-[var(--ink)]">{t("suNoMenu")}</p>
        </div>
      ) : (
        <>
          {invByKey.size === 0 ? (
            <p className="toast-warn flex items-start gap-2">
              <span className="mt-0.5 shrink-0">
                <Icon d={ICONS.alert} size={16} />
              </span>
              {t("suNoStockRows")}
            </p>
          ) : null}
          {groups.length === 0 ? (
            <p className="rounded-2xl border border-dashed border-[var(--border)] bg-white px-4 py-8 text-center text-sm text-stone-600">
              {t("invNoMatch")}
            </p>
          ) : (
            <div className="space-y-5">
              {groups.map((g) => (
                <section key={g.id} aria-label={g.name}>
                  <h4 className="mb-2 flex items-center gap-2 text-[11px] font-bold uppercase tracking-[0.14em] text-stone-500">
                    {g.name}
                    <span className="tabular-nums font-semibold tracking-normal text-stone-400" style={NUM}>
                      {g.rows.length}
                    </span>
                  </h4>
                  <ul className="space-y-2">
                    {g.rows.map((r) => (
                      <UseRow key={r.unit.key} row={r} canEdit={canEdit} onOpen={() => setOpenKey(r.unit.key)} />
                    ))}
                  </ul>
                </section>
              ))}
            </div>
          )}
        </>
      )}

      {openRow && canEdit ? (
        <StockUseEditor
          // A different item → a fresh form.
          key={openRow.unit.key}
          unit={openRow.unit}
          branchId={branchId}
          user={user}
          items={items}
          invByKey={invByKey}
          ownRecipe={recipeMap.get(openRow.unit.key)}
          inheritedRecipe={openRow.inherited ? openRow.recipe : undefined}
          autoLines={stockUsePreview(openRow.unit, products, invByKey, withoutRecipeOf(recipeMap, openRow.unit))}
          onClose={() => setOpenKey(null)}
        />
      ) : null}
    </div>
  );
}

function UseRow({ row, canEdit, onOpen }: { row: UseRowData; canEdit: boolean; onOpen: () => void }) {
  const { t } = useLocale();
  const { unit, status } = row;
  const name = soldUnitName(unit);

  const body = (
    <>
      <span className={`absolute inset-y-0 start-0 w-1 ${STATUS_BAR[status]}`} aria-hidden />
      <div className="min-w-0 flex-1">
        <p className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <span className="truncate text-[15px] font-bold text-[var(--ink)]">{unit.product.name}</span>
          {unit.variation ? (
            <span className="rounded-md bg-[#f6e6d4] px-1.5 py-0.5 text-[11px] font-bold text-[var(--gold-deep)]">
              {unit.variation.label}
            </span>
          ) : null}
          {unit.isDeal ? (
            <span className="rounded-md bg-sky-50 px-1.5 py-0.5 text-[11px] font-bold text-sky-700">{t("suDealTag")}</span>
          ) : null}
        </p>
        <div className="mt-1.5">
          <StockUseSummary
            lines={row.lines}
            picks={unit.picks}
            emptyTone={status === "none" ? "warn" : "muted"}
            missing={row.missing}
          />
        </div>
      </div>
      <span className="flex shrink-0 flex-col items-end gap-1">
        {status === "custom" ? (
          <span className="rounded-full bg-[#fff3d6] px-2.5 py-1 text-[11px] font-bold text-[var(--gold-deep)] ring-1 ring-[var(--gold)]/30 dark:bg-[rgba(240,176,40,0.16)]">
            {t("suBadgeCustom")}
          </span>
        ) : (
          <span className="inline-flex items-center gap-1 rounded-full bg-stone-100 px-2.5 py-1 text-[11px] font-bold text-stone-600">
            <Icon d={ICONS.auto} size={11} />
            {t("suBadgeAuto")}
          </span>
        )}
        {row.inherited ? <span className="text-[10px] font-semibold text-stone-500">{t("suAllSizes")}</span> : null}
      </span>
      {canEdit ? (
        <span className="-me-1 shrink-0 text-stone-400" aria-hidden>
          <Icon d={ICONS.chevronEnd} size={18} className="rtl:-scale-x-100" />
        </span>
      ) : null}
    </>
  );

  const shell =
    "relative flex w-full items-center gap-3 overflow-hidden rounded-2xl border border-[var(--border)] bg-white py-3 pe-3 ps-4 text-start shadow-[0_1px_2px_rgba(42,20,14,0.04)]";

  return (
    <li>
      {canEdit ? (
        <button
          type="button"
          className={`${shell} min-h-[3.75rem] transition hover:border-[var(--gold)]/50 hover:shadow-[0_2px_8px_rgba(42,20,14,0.08)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--gold)]`}
          onClick={onOpen}
          aria-haspopup="dialog"
          title={t("suEditFor").replace("{name}", name)}
        >
          {body}
        </button>
      ) : (
        <div className={shell}>{body}</div>
      )}
    </li>
  );
}
