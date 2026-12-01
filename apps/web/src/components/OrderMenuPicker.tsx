"use client";

import { useMemo, useState } from "react";
import type { Category, DealLineItem, Product } from "@bravobites/domain";
import { formatPkr, isChoicePart } from "@bravobites/domain";
import { useLocale } from "@/i18n/locale-context";
import { MenuMediaImage } from "@/components/MenuMediaImage";
import { resolveProductImage } from "@/lib/menu-images";

/** "1× Burger" · a choice part: "1× Chilled Drink (Cola Next / Fizzup / Water)". */
function dealItemText(d: DealLineItem): string {
  const base = d.pieces ? d.label : `${d.qty}× ${d.label}`;
  return isChoicePart(d) ? `${base} (${d.choices!.map((o) => o.label).join(" / ")})` : base;
}

/**
 * The menu inside "edit order" — same cards as the POS: search, category
 * chips, a photo grid; a sized item asks for its size first. Each tap adds one
 * (the badge shows how many the order has). Used beside the bill on wide
 * screens and as a full-screen picker on smaller ones.
 */
export function OrderMenuPicker({
  products,
  categories,
  loading,
  countByProduct,
  disabled,
  onAdd,
  onDone,
  addedCount,
}: {
  products: Product[];
  categories: Category[];
  loading: boolean;
  /** Units of each product already on the order (badge on its card). */
  countByProduct: Map<string, number>;
  disabled?: boolean;
  onAdd: (product: Product, variationId?: string, variationLabel?: string, price?: number) => void;
  /** Small screens: the picker covers the sheet — "Done" goes back to the bill. */
  onDone?: () => void;
  /** Items on the order (shown on the Done button). */
  addedCount?: number;
}) {
  const { t } = useLocale();
  const [query, setQuery] = useState("");
  const [categoryId, setCategoryId] = useState<string>("all");
  const [sized, setSized] = useState<Product | null>(null);

  const catRank = useMemo(() => {
    const m = new Map<string, number>();
    [...categories]
      .sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0) || a.name.localeCompare(b.name))
      .forEach((c, i) => m.set(c.id, i));
    return m;
  }, [categories]);
  const catName = useMemo(() => new Map(categories.map((c) => [c.id, c.name])), [categories]);

  const ordered = useMemo(
    () =>
      [...products].sort(
        (a, b) =>
          (catRank.get(a.categoryId) ?? 999) - (catRank.get(b.categoryId) ?? 999) ||
          (a.sortOrder ?? 0) - (b.sortOrder ?? 0) ||
          a.name.localeCompare(b.name),
      ),
    [products, catRank],
  );

  // Only categories that have something on the menu.
  const chips = useMemo(() => {
    const used = new Set(products.map((p) => p.categoryId));
    return [...categories]
      .filter((c) => used.has(c.id))
      .sort((a, b) => (catRank.get(a.id) ?? 0) - (catRank.get(b.id) ?? 0));
  }, [categories, products, catRank]);

  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    return ordered.filter((p) => {
      if (!q && categoryId !== "all" && p.categoryId !== categoryId) return false;
      if (!q) return true;
      if (p.name.toLowerCase().includes(q)) return true;
      if (p.variations.some((v) => v.label.toLowerCase().includes(q))) return true;
      return p.dealItems.some(
        (d) =>
          d.label.toLowerCase().includes(q) ||
          (isChoicePart(d) && d.choices!.some((o) => o.label.toLowerCase().includes(q))),
      );
    });
  }, [ordered, query, categoryId]);

  function pick(p: Product) {
    if (disabled) return;
    if (p.type === "sized" && p.variations.length > 0) {
      setSized(p);
      return;
    }
    onAdd(p);
  }

  const chip = (on: boolean) =>
    `inline-flex min-h-8 shrink-0 items-center whitespace-nowrap rounded-full px-3 text-xs font-semibold transition pointer-coarse:min-h-10 ${
      on
        ? "pos-seg-on shadow-sm"
        : "bg-white text-stone-700 ring-1 ring-stone-200 hover:bg-stone-50 hover:text-stone-900"
    }`;

  return (
    <div className="relative flex h-full min-h-0 flex-col bg-[#fff6ea]" data-testid="order-menu-picker">
      <div className="shrink-0 space-y-2 border-b border-stone-200/80 bg-white/80 px-3 py-2.5 sm:px-4">
        {/* One row: title · search · (Done) — more room for the menu. */}
        <div className="flex items-center gap-3">
          <div className="hidden shrink-0 leading-tight sm:block">
            <p className="text-[11px] font-bold uppercase tracking-[0.14em] text-[var(--gold-deep)]">
              {onDone ? t("addItems") : t("menu")}
            </p>
            <p className="text-[11px] font-medium text-stone-500">{t("tapToAddHint")}</p>
          </div>
          <label className="relative block min-w-0 flex-1">
            <span className="sr-only">{t("searchMenu")}</span>
            <svg
              className="pointer-events-none absolute start-3 top-1/2 size-4 -translate-y-1/2 text-stone-400"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2.2"
              strokeLinecap="round"
              aria-hidden
            >
              <circle cx="11" cy="11" r="7" />
              <path d="M20 20l-3-3" />
            </svg>
            <input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={t("searchMenu")}
              autoComplete="off"
              enterKeyHint="search"
              className="min-h-10 w-full rounded-xl border border-stone-200 bg-white ps-9 pe-3 text-sm text-stone-900 outline-none transition placeholder:text-stone-400 focus:border-[var(--gold)] focus:ring-2 focus:ring-[var(--gold)]/25 pointer-coarse:min-h-11 pointer-coarse:text-base"
              data-testid="order-menu-search"
            />
          </label>
          {onDone ? (
            <button
              type="button"
              className="btn btn-sm shrink-0 gap-1.5"
              style={{ minHeight: 40 }}
              onClick={onDone}
              data-testid="order-menu-done"
            >
              {t("menuDone")}
              {addedCount ? (
                <span className="rounded-full bg-white/20 px-1.5 text-xs tabular-nums">{addedCount}</span>
              ) : null}
            </button>
          ) : null}
        </div>
        {chips.length > 0 && !query.trim() ? (
          <div className="order-menu-chips -mx-1 flex gap-1.5 overflow-x-auto px-1 pb-0.5">
            <button type="button" className={chip(categoryId === "all")} aria-pressed={categoryId === "all"} onClick={() => setCategoryId("all")}>
              {t("all")}
            </button>
            {chips.map((c) => (
              <button
                key={c.id}
                type="button"
                className={chip(categoryId === c.id)}
                aria-pressed={categoryId === c.id}
                onClick={() => setCategoryId(c.id)}
              >
                {c.name}
              </button>
            ))}
          </div>
        ) : null}
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-2.5 sm:p-3">
        {loading && products.length === 0 ? (
          <p className="py-10 text-center text-sm text-stone-500">{t("menuLoading")}</p>
        ) : visible.length === 0 ? (
          <p className="py-10 text-center text-sm text-stone-500">
            {query.trim() ? t("noSearchResults") : t("emptyMenu")}
          </p>
        ) : (
          <div className="order-menu-grid">
            {visible.map((p) => {
              const n = countByProduct.get(p.id) ?? 0;
              return (
                <button
                  key={p.id}
                  type="button"
                  className={`pos-product-card order-menu-card ${n > 0 ? "order-menu-card-on" : ""}`}
                  onClick={() => pick(p)}
                  disabled={disabled}
                  data-testid="order-menu-item"
                  aria-label={`${p.name}${n > 0 ? ` (${n})` : ""}`}
                >
                  <div className="pos-product-media">
                    <MenuMediaImage
                      src={resolveProductImage(p.imageUrl, p.name, catName.get(p.categoryId))}
                      alt=""
                      sizes="160px"
                      quality={75}
                      deferOffscreen
                    />
                    {n > 0 ? (
                      <span key={n} className="order-menu-count" dir="ltr">
                        ×{n}
                      </span>
                    ) : null}
                  </div>
                  <div className="pos-product-info">
                    <p className="pos-product-name">{p.name}</p>
                    {p.type === "bundle" && p.dealItems.length > 0 ? (
                      <p className="pos-product-deal">
                        {p.dealItems.map(dealItemText).join(", ")}
                      </p>
                    ) : null}
                    <div className="pos-product-foot">
                      <p className="pos-product-price">
                        {p.type === "sized" ? <span className="pos-product-from">{t("from")}</span> : null}
                        <span className="pos-product-amount" dir="ltr">
                          {formatPkr(
                            p.type === "sized" && p.variations.length > 0
                              ? Math.min(...p.variations.map((v) => v.price))
                              : p.basePrice,
                          )}
                        </span>
                      </p>
                      <span className="pos-product-add" aria-hidden="true">
                        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round"><path d="M12 5v14M5 12h14" /></svg>
                      </span>
                    </div>
                  </div>
                </button>
              );
            })}
          </div>
        )}
      </div>

      {sized ? (
        <div
          className="absolute inset-0 z-10 flex items-center justify-center bg-stone-950/45 p-4 backdrop-blur-[1px]"
          role="dialog"
          aria-modal="true"
          aria-labelledby="order-size-title"
        >
          <button type="button" className="absolute inset-0" aria-label={t("close")} onClick={() => setSized(null)} />
          <div className="relative z-10 w-full max-w-sm overflow-hidden rounded-2xl bg-white shadow-2xl">
            <div className="border-b border-stone-100 px-4 py-3">
              <p className="text-[11px] font-bold uppercase tracking-[0.14em] text-[var(--gold-deep)]">{t("chooseSize")}</p>
              <h4 id="order-size-title" className="truncate text-base font-bold text-[var(--ink)]">
                {sized.name}
              </h4>
            </div>
            <div className="grid grid-cols-2 gap-2.5 p-3.5">
              {sized.variations.map((v) => (
                <button
                  key={v.id}
                  type="button"
                  className="pos-size-opt"
                  onClick={() => {
                    onAdd(sized, v.id, v.label, v.price);
                    setSized(null);
                  }}
                >
                  <span className="pos-size-label">{v.label}</span>
                  <span className="pos-size-price" dir="ltr">
                    {formatPkr(v.price)}
                  </span>
                </button>
              ))}
            </div>
            <div className="px-3.5 pb-3.5">
              <button type="button" className="btn btn-ghost min-h-11 w-full" onClick={() => setSized(null)}>
                {t("cancel")}
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
