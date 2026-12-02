"use client";

import { FormEvent, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import type {
  Category,
  DealChoiceOption,
  DealLineItem,
  Product,
  ProductType,
  ProductVariation,
} from "@bravobites/domain";
import { dealLinePieces, dealPackLabel, packOfProduct, SHARED_MENU_ID } from "@bravobites/domain";
import { useLocale } from "@/i18n/locale-context";
import { fetchProducts, saveProduct } from "@/lib/firestore";
import { getImageUploadProvider, uploadProductImage, deleteUploadedImage } from "@/lib/storage";
import { mapFirebaseError } from "@/lib/errors";
import { useAction } from "@/components/ActionProvider";
import { ImageUploadField } from "@/components/ImageUpload";
import { isBundledPlaceholder } from "@/lib/menu-images";

function newId(prefix: string) {
  return `${prefix}_${Math.random().toString(36).slice(2, 10)}`;
}

/** One deal choice option = a product, or one size of a sized product. */
function choiceKey(o: Pick<DealChoiceOption, "productId" | "variationId">) {
  return `${o.productId}::${o.variationId ?? ""}`;
}

/**
 * In the form, a deal line is a choice while it has a `choices` array — even an
 * empty one, as the owner is still adding options. Saved only with 2+.
 */
function isChoiceLine(d: DealLineItem) {
  return Array.isArray(d.choices);
}

const DEFAULT_SIZES: ProductVariation[] = [
  { id: "s", label: "S", price: 0 },
  { id: "m", label: "M", price: 0 },
  { id: "l", label: "L", price: 0 },
  { id: "xl", label: "XL", price: 0 },
];

/** Central menu — branchId arg ignored. */
export function emptyProduct(_branchId: string | undefined, categoryId: string): Product {
  return {
    id: newId("prod"),
    branchId: SHARED_MENU_ID,
    categoryId,
    name: "",
    type: "simple",
    basePrice: 0,
    variations: [],
    dealItems: [],
    imageUrl: "",
    compareAtPrice: null,
    isActive: true,
    sortOrder: Date.now(),
  };
}

export function ProductForm({
  mode,
  initial,
  categories,
}: {
  mode: "create" | "edit";
  initial: Product;
  categories: Category[];
}) {
  const { t } = useLocale();
  const { runAction, busy: actionBusy } = useAction();
  const router = useRouter();
  const [form, setForm] = useState<Product>(initial);
  const [pendingImage, setPendingImage] = useState<File | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [menuProducts, setMenuProducts] = useState<Product[]>([]);

  const menuHref = "/admin/menu";

  useEffect(() => {
    let cancelled = false;
    void fetchProducts()
      .then((list) => {
        if (!cancelled) setMenuProducts(list);
      })
      .catch(() => {
        if (!cancelled) setMenuProducts([]);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const activeCategories = useMemo(
    () => categories.filter((c) => c.isActive || c.id === form.categoryId),
    [categories, form.categoryId],
  );

  /** Stockable components for deals — not other deals, not self. */
  const dealComponentOptions = useMemo(
    () =>
      menuProducts
        .filter((p) => p.type !== "bundle" && p.id !== form.id && p.isActive)
        .sort((a, b) => a.sortOrder - b.sortOrder || a.name.localeCompare(b.name)),
    [menuProducts, form.id],
  );

  const dealOptionsByCategory = useMemo(() => {
    const catName = new Map(categories.map((c) => [c.id, c.name]));
    const groups = new Map<string, Product[]>();
    for (const p of dealComponentOptions) {
      const key = p.categoryId || "_other";
      const list = groups.get(key) ?? [];
      list.push(p);
      groups.set(key, list);
    }
    const ordered: { key: string; label: string; products: Product[] }[] = [];
    for (const c of categories) {
      const list = groups.get(c.id);
      if (list?.length) ordered.push({ key: c.id, label: c.name, products: list });
    }
    const orphan = groups.get("_other");
    if (orphan?.length) {
      ordered.push({ key: "_other", label: t("other"), products: orphan });
    }
    // Categories not in active list but referenced
    for (const [key, list] of groups) {
      if (key === "_other" || ordered.some((g) => g.key === key)) continue;
      ordered.push({ key, label: catName.get(key) || key, products: list });
    }
    return ordered;
  }, [dealComponentOptions, categories, t]);

  /** Same menu list, one option per size: "Soft Drink (1.5 Litre)" is its own stock row. */
  const choiceOptionsByCategory = useMemo(
    () =>
      dealOptionsByCategory.map((g) => ({
        key: g.key,
        label: g.label,
        options: g.products.flatMap((p): DealChoiceOption[] =>
          p.type === "sized"
            ? p.variations.map((v) => ({
                productId: p.id,
                variationId: v.id,
                label: `${p.name} (${String(v.label ?? "").trim() || String(v.id).toUpperCase()})`,
              }))
            : [{ productId: p.id, label: p.name }],
        ),
      })),
    [dealOptionsByCategory],
  );

  const choiceOptionByKey = useMemo(() => {
    const m = new Map<string, DealChoiceOption>();
    for (const g of choiceOptionsByCategory) for (const o of g.options) m.set(choiceKey(o), o);
    return m;
  }, [choiceOptionsByCategory]);

  function updateDealLine(idx: number, fn: (d: DealLineItem) => DealLineItem) {
    setForm((f) => {
      const prev = f.dealItems[idx];
      if (!prev) return f;
      const dealItems = [...f.dealItems];
      dealItems[idx] = fn(prev);
      return { ...f, dealItems };
    });
  }

  /** "Customer chooses" on/off. On keeps the linked item as the first option. */
  function setDealLineChoice(idx: number, on: boolean) {
    updateDealLine(idx, (d) => {
      if (on) {
        if (isChoiceLine(d)) return d;
        const seed: DealChoiceOption[] = [];
        let label = d.label;
        if (d.productId) {
          const p = menuProducts.find((x) => x.id === d.productId);
          // A sized item has no single option — the owner adds the sizes they want.
          if (p?.type !== "sized") seed.push({ productId: d.productId, label: p?.name || d.label || d.productId });
          // The item's own name is not a choice name ("Chilled Drink") — let the placeholder show.
          if (!p || label.trim() === p.name) label = "";
        }
        return { label, qty: d.qty, choices: seed };
      }
      if (!isChoiceLine(d)) return d;
      const first = d.choices?.[0];
      if (first) return { productId: first.productId, label: first.label, qty: d.qty };
      return { label: d.label, qty: d.qty, noStock: true };
    });
  }

  function addChoiceOption(idx: number, key: string) {
    const opt = choiceOptionByKey.get(key);
    if (!opt) return;
    updateDealLine(idx, (d) => {
      const choices = d.choices ?? [];
      if (choices.some((c) => choiceKey(c) === key)) return d;
      return { ...d, choices: [...choices, { ...opt }] };
    });
  }

  function removeChoiceOption(idx: number, key: string) {
    updateDealLine(idx, (d) => ({
      ...d,
      choices: (d.choices ?? []).filter((c) => choiceKey(c) !== key),
    }));
  }

  function setType(type: ProductType) {
    setForm((f) => ({
      ...f,
      type,
      variations:
        type === "sized"
          ? f.variations.length
            ? f.variations
            : DEFAULT_SIZES.map((v) => ({ ...v }))
          : [],
      dealItems: type === "bundle" ? f.dealItems : [],
      basePrice: type === "sized" ? 0 : f.basePrice,
    }));
  }

  function setDealProduct(idx: number, productId: string) {
    const p = dealComponentOptions.find((x) => x.id === productId);
    setForm((f) => {
      const dealItems = [...f.dealItems];
      const prev = dealItems[idx];
      if (!prev) return f;
      // Another item: its own count (pieces belong to the old item's pack).
      dealItems[idx] = {
        productId,
        label: p?.name ?? prev.label,
        qty: prev.pieces ? 1 : prev.qty,
      };
      return { ...f, dealItems };
    });
  }

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    if (!form.categoryId) {
      setError("Select a category");
      return;
    }
    if (!form.name.trim()) {
      setError("Product name is required");
      return;
    }
    if (pendingImage && getImageUploadProvider() === "none") {
      setError(t("imageUploadNotConfigured"));
      return;
    }
    if (form.type === "bundle") {
      for (const d of form.dealItems) {
        if (!isChoiceLine(d)) continue;
        if (!d.label.trim()) {
          setError(t("dealChoiceNeedName"));
          return;
        }
        if ((d.choices?.length ?? 0) < 2) {
          setError(t("dealChoiceNeedTwo").replace("{label}", d.label.trim()));
          return;
        }
      }
      for (const d of form.dealItems) {
        if (isChoiceLine(d) || !d.productId || d.pieces === undefined || d.pieces >= 1) continue;
        // An empty / 0 pieces box: refuse rather than save 1 piece.
        const p = menuProducts.find((x) => x.id === d.productId);
        if (p && packOfProduct(p) > 1) {
          setError(t("dealPiecesNeedOne").replace("{label}", d.label.trim() || p.name));
          return;
        }
      }
      const lines = form.dealItems.filter((d) => d.productId || d.label.trim());
      if (lines.length === 0) {
        setError(t("dealNeedsProducts"));
        return;
      }
    }

    const result = await runAction(
      async () => {
        const oldImageUrl = initial.imageUrl;
        let imageUrl = form.imageUrl;
        if (pendingImage) {
          try {
            imageUrl = await uploadProductImage(pendingImage, form.branchId);
          } catch (e) {
            throw e instanceof Error ? e : new Error(mapFirebaseError(e));
          }
        }
        const payload: Product = {
          ...form,
          imageUrl,
          name: form.name.trim(),
          basePrice: form.type === "sized" ? 0 : Number(form.basePrice) || 0,
          variations:
            form.type === "sized"
              ? form.variations.map((v) => ({
                  ...v,
                  label: v.label.trim() || v.id.toUpperCase(),
                  price: Number(v.price) || 0,
                }))
              : [],
          dealItems:
            form.type === "bundle"
              ? form.dealItems
                  // A line is a linked menu item (stock deducts), or free text the menu
                  // doesn't sell on its own, e.g. "Regular Fries" (no stock link).
                  .filter((d) => d.productId || d.label.trim())
                  .map((d) => {
                    const qty = Math.max(1, Number(d.qty) || 1);
                    if (isChoiceLine(d)) {
                      // The pick is what is stocked — the part itself has no productId / noStock.
                      // Firestore rejects undefined, so absent fields are left out.
                      const choice: DealLineItem = {
                        label: d.label.trim(),
                        qty,
                        choices: (d.choices ?? []).map((c) => ({
                          productId: c.productId,
                          ...(c.variationId ? { variationId: c.variationId } : {}),
                          label: c.label.trim() || c.productId,
                        })),
                      };
                      return choice;
                    }
                    if (!d.productId) {
                      const custom: DealLineItem = { label: d.label.trim(), qty };
                      if (d.noStock) custom.noStock = true;
                      return custom;
                    }
                    const p = menuProducts.find((x) => x.id === d.productId);
                    // A pack item (wings, nuggets) is given in pieces: "4 Wings" of "Wings (6 pcs)".
                    const pack = p ? packOfProduct(p) : 0;
                    const counted = pack > 1 ? dealLinePieces(d.pieces ?? qty * pack, pack) : { qty };
                    const label = d.label.trim() || p?.name || "";
                    const line: DealLineItem = {
                      productId: d.productId,
                      // Receipt, kitchen and menu print a pieces line by its name: it says the count.
                      label: pack > 1 ? dealPackLabel(label, pack, counted.pieces) : label,
                      ...counted,
                    };
                    return line;
                  })
              : [],
        };
        await saveProduct(payload);
        if (oldImageUrl && oldImageUrl !== imageUrl) {
          void deleteUploadedImage(oldImageUrl);
        }
      },
      {
        label: t("saving"),
        silentFail: true,
      },
    );
    if (!result.ok) {
      const msg =
        result.message !== t("errOffline")
          ? result.message || mapFirebaseError(new Error(result.message))
          : result.message;
      setError(msg);
      if (result.message !== t("errOffline")) window.alert(msg);
      return;
    }
    setPendingImage(null);
    router.push(menuHref);
    router.refresh();
  }

  return (
    <div>
      <div className="mb-6 flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <p className="admin-page-eyebrow">
            {mode === "edit" ? t("editProduct") : t("addMenuItem")}
          </p>
          <h1 className="admin-page-title break-words">
            {mode === "edit" ? form.name || t("editProduct") : t("addProduct")}
          </h1>
        </div>
        <Link href={menuHref} className="btn btn-ghost btn-sm">
          {t("backToMenu")}
        </Link>
      </div>

      {error ? <div className="toast-error mb-4">{error}</div> : null}

      {!activeCategories.length ? (
        <div className="card max-w-xl space-y-3">
          <p className="text-sm text-[var(--muted)]">{t("emptyMenu")}</p>
          <Link
            href="/admin/menu/category/new"
            className="btn btn-sm inline-flex"
          >
            {t("addCategory")}
          </Link>
        </div>
      ) : (
        <form onSubmit={onSubmit} className="card grid max-w-3xl gap-3 md:grid-cols-2">
          <label className="text-sm text-[var(--muted)] md:col-span-2">
            {t("productName")}
            <input
              className="input mt-1"
              value={form.name}
              onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))}
              required
            />
          </label>

          <label className="text-sm text-[var(--muted)]">
            {t("category")}
            <select
              className="input mt-1"
              value={form.categoryId}
              onChange={(e) => setForm((f) => ({ ...f, categoryId: e.target.value }))}
              required
            >
              {activeCategories.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          </label>

          <label className="text-sm text-[var(--muted)]">
            {t("type")}
            <select
              className="input mt-1"
              value={form.type}
              onChange={(e) => setType(e.target.value as ProductType)}
            >
              <option value="simple">{t("simple")}</option>
              <option value="sized">{t("sized")}</option>
              <option value="bundle">{t("bundle")}</option>
            </select>
          </label>

          <ImageUploadField
            label={t("productImage")}
            hint={t("productImageHint")}
            remoteUrl={isBundledPlaceholder(form.imageUrl) ? "" : form.imageUrl}
            pendingFile={pendingImage}
            disabled={actionBusy}
            onPendingFile={setPendingImage}
            onClearRemote={() => setForm((f) => ({ ...f, imageUrl: "" }))}
          />

          {form.type === "bundle" ? (
            <label className="text-sm text-[var(--muted)] md:col-span-2">
              {t("compareAtPrice")}
              <input
                className="input mt-1"
                type="number"
                min={0}
                value={form.compareAtPrice ?? ""}
                placeholder={t("compareAtPriceHint")}
                dir="ltr"
                onChange={(e) => {
                  const raw = e.target.value;
                  setForm((f) => ({
                    ...f,
                    compareAtPrice: raw === "" ? null : Number(raw),
                  }));
                }}
              />
            </label>
          ) : null}

          {form.type !== "sized" ? (
            <label className="text-sm text-[var(--muted)] md:col-span-2">
              {t("price")}
              <input
                className="input mt-1"
                type="number"
                min={0}
                value={form.basePrice}
                onChange={(e) =>
                  setForm((f) => ({ ...f, basePrice: Number(e.target.value) }))
                }
                dir="ltr"
                required
              />
            </label>
          ) : null}

          {form.type === "sized" ? (
            <div className="md:col-span-2 space-y-2 rounded-xl border border-dashed border-[var(--border)] bg-[var(--bb-cream-100)] p-3">
              <div className="flex items-center justify-between gap-2">
                <p className="text-sm font-semibold text-[var(--ink)]">{t("variations")}</p>
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  onClick={() =>
                    setForm((f) => ({
                      ...f,
                      variations: [
                        ...f.variations,
                        { id: newId("v"), label: "", price: 0 },
                      ],
                    }))
                  }
                >
                  {t("addVariation")}
                </button>
              </div>
              {form.variations.map((v, idx) => (
                <div key={v.id} className="grid grid-cols-1 gap-2 sm:grid-cols-[1fr_1fr_auto]">
                  <input
                    className="input"
                    placeholder={t("label")}
                    value={v.label}
                    onChange={(e) => {
                      const variations = [...form.variations];
                      variations[idx] = { ...v, label: e.target.value };
                      setForm((f) => ({ ...f, variations }));
                    }}
                  />
                  <input
                    className="input"
                    type="number"
                    min={0}
                    placeholder={t("price")}
                    value={v.price}
                    dir="ltr"
                    onChange={(e) => {
                      const variations = [...form.variations];
                      variations[idx] = { ...v, price: Number(e.target.value) };
                      setForm((f) => ({ ...f, variations }));
                    }}
                  />
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={() =>
                      setForm((f) => ({
                        ...f,
                        variations: f.variations.filter((_, i) => i !== idx),
                      }))
                    }
                    aria-label={t("remove")}
                  >
                    ×
                  </button>
                </div>
              ))}
            </div>
          ) : null}

          {form.type === "bundle" ? (
            <div className="md:col-span-2 space-y-2 rounded-xl border border-dashed border-[var(--border)] bg-[var(--bb-cream-100)] p-3">
              <div className="flex flex-col gap-1 sm:flex-row sm:items-center sm:justify-between">
                <div>
                  <p className="text-sm font-semibold text-[var(--ink)]">{t("dealContents")}</p>
                  <p className="text-xs text-[var(--muted)]">{t("dealContentsHint")}</p>
                </div>
                <div className="flex shrink-0 flex-wrap gap-2">
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={() =>
                      setForm((f) => ({
                        ...f,
                        dealItems: [
                          ...f.dealItems,
                          {
                            productId: dealComponentOptions[0]?.id,
                            label: dealComponentOptions[0]?.name ?? "",
                            qty: 1,
                          },
                        ],
                      }))
                    }
                    disabled={dealComponentOptions.length === 0}
                  >
                    {t("addDealLine")}
                  </button>
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={() =>
                      setForm((f) => ({
                        ...f,
                        dealItems: [...f.dealItems, { label: "", qty: 1, noStock: true }],
                      }))
                    }
                  >
                    {t("addDealCustomLine")}
                  </button>
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={() =>
                      setForm((f) => ({
                        ...f,
                        dealItems: [...f.dealItems, { label: "", qty: 1, choices: [] }],
                      }))
                    }
                    disabled={dealComponentOptions.length === 0}
                  >
                    {t("addDealChoiceLine")}
                  </button>
                </div>
              </div>
              {dealComponentOptions.length === 0 ? (
                <p className="text-xs text-amber-800">{t("dealNoComponents")}</p>
              ) : null}
              {form.dealItems.map((d: DealLineItem, idx) => {
                const choice = isChoiceLine(d);
                const picked = new Set((d.choices ?? []).map(choiceKey));
                const unpickedGroups = choice
                  ? choiceOptionsByCategory
                      .map((g) => ({ ...g, options: g.options.filter((o) => !picked.has(choiceKey(o))) }))
                      .filter((g) => g.options.length > 0)
                  : [];
                return (
                  <div
                    key={idx}
                    className={
                      choice
                        ? "grid grid-cols-1 items-start gap-2 rounded-xl border border-[var(--gold)] bg-white p-2 sm:grid-cols-[1fr_5rem_auto]"
                        : "grid grid-cols-1 items-start gap-2 sm:grid-cols-[1fr_5rem_auto]"
                    }
                  >
                    <div className="grid min-w-0 gap-2">
                      {choice ? (
                        <>
                          <input
                            className="input min-h-11 text-base font-semibold sm:min-h-0 sm:text-sm"
                            type="text"
                            value={d.label}
                            aria-label={t("dealChoiceToggle")}
                            placeholder={t("dealChoiceNamePlaceholder")}
                            onChange={(e) => updateDealLine(idx, (x) => ({ ...x, label: e.target.value }))}
                          />
                          <div role="group" aria-label={t("dealChoiceOptions")}>
                            <p className="text-xs font-semibold text-[var(--muted)]">
                              {t("dealChoiceOptions")} · <span dir="ltr">{d.choices?.length ?? 0}</span>
                            </p>
                            {d.choices?.length ? (
                              <ul className="mt-1.5 flex flex-wrap gap-1.5">
                                {d.choices.map((c) => {
                                  const key = choiceKey(c);
                                  return (
                                    <li
                                      key={key}
                                      className="inline-flex max-w-full items-center gap-1 rounded-full border border-[var(--border)] bg-[var(--bb-cream-50)] py-0.5 pe-0.5 ps-3 text-sm text-[var(--ink)]"
                                    >
                                      <bdi className="min-w-0 truncate">{c.label}</bdi>
                                      <button
                                        type="button"
                                        className="grid h-8 w-8 shrink-0 place-items-center rounded-full text-base leading-none text-[var(--muted)] hover:bg-[var(--bb-cream-100)] hover:text-[var(--danger)]"
                                        onClick={() => removeChoiceOption(idx, key)}
                                        aria-label={`${t("remove")}: ${c.label}`}
                                      >
                                        ×
                                      </button>
                                    </li>
                                  );
                                })}
                              </ul>
                            ) : null}
                          </div>
                          <select
                            className="input min-h-11 text-base sm:min-h-0 sm:text-sm"
                            value=""
                            aria-label={t("dealChoiceAddOption")}
                            disabled={unpickedGroups.length === 0}
                            onChange={(e) => addChoiceOption(idx, e.target.value)}
                          >
                            <option value="">{t("dealChoiceAddOption")}</option>
                            {unpickedGroups.map((g) => (
                              <optgroup key={g.key} label={g.label}>
                                {g.options.map((o) => (
                                  <option key={choiceKey(o)} value={choiceKey(o)}>
                                    {o.label}
                                  </option>
                                ))}
                              </optgroup>
                            ))}
                          </select>
                          <p className="text-xs text-[var(--muted)]">{t("dealChoiceHint")}</p>
                        </>
                      ) : d.productId === undefined ? (
                        <input
                          className="input min-h-11 text-base sm:min-h-0 sm:text-sm"
                          type="text"
                          value={d.label}
                          placeholder={t("dealCustomLinePlaceholder")}
                          onChange={(e) => {
                            const dealItems = [...form.dealItems];
                            dealItems[idx] = { ...d, label: e.target.value };
                            setForm((f) => ({ ...f, dealItems }));
                          }}
                          required
                        />
                      ) : (
                        <div className="grid gap-2">
                          <select
                            className="input min-h-11 text-base sm:min-h-0 sm:text-sm"
                            value={d.productId}
                            onChange={(e) => setDealProduct(idx, e.target.value)}
                            required
                          >
                            <option value="">{t("dealPickProduct")}</option>
                            {dealOptionsByCategory.map((g) => (
                              <optgroup key={g.key} label={g.label}>
                                {g.products.map((p) => (
                                  <option key={p.id} value={p.id}>
                                    {p.name}
                                  </option>
                                ))}
                              </optgroup>
                            ))}
                          </select>
                          <input
                            className="input min-h-11 text-base sm:min-h-0 sm:text-sm"
                            type="text"
                            value={d.label}
                            aria-label={t("dealLineLabel")}
                            placeholder={t("dealLineLabel")}
                            onChange={(e) => {
                              const dealItems = [...form.dealItems];
                              dealItems[idx] = { ...d, label: e.target.value };
                              setForm((f) => ({ ...f, dealItems }));
                            }}
                          />
                        </div>
                      )}
                      {choice || dealComponentOptions.length > 0 ? (
                        <label className="flex min-h-9 w-fit cursor-pointer items-center gap-2 text-xs font-medium text-[var(--ink)]">
                          <input
                            type="checkbox"
                            className="h-4 w-4 shrink-0 accent-[var(--gold-deep)]"
                            checked={choice}
                            onChange={(e) => setDealLineChoice(idx, e.target.checked)}
                          />
                          {t("dealChoiceToggle")}
                        </label>
                      ) : null}
                    </div>
                    {(() => {
                      const linked = !choice && d.productId ? menuProducts.find((x) => x.id === d.productId) : undefined;
                      const pack = linked ? packOfProduct(linked) : 0;
                      if (pack > 1) {
                        // Wings / nuggets: the deal gives pieces ("4" of a 6-piece pack).
                        const pieces = d.pieces ?? d.qty * pack;
                        return (
                          <label className="grid gap-0.5">
                            <input
                              className="input min-h-11 text-base sm:min-h-0 sm:text-sm"
                              type="number"
                              min={1}
                              aria-label={`${t("pieces")} — ${linked!.name}`}
                              placeholder={t("pieces")}
                              value={pieces}
                              dir="ltr"
                              onChange={(e) => updateDealLine(idx, (x) => ({ ...x, pieces: Number(e.target.value), pack }))}
                            />
                            <span className="text-center text-xs text-[var(--muted)]" dir="ltr">
                              pcs
                            </span>
                          </label>
                        );
                      }
                      return (
                        <input
                          className="input min-h-11 text-base sm:min-h-0 sm:text-sm"
                          type="number"
                          min={1}
                          placeholder={t("qty")}
                          value={d.qty}
                          dir="ltr"
                          onChange={(e) => {
                            const dealItems = [...form.dealItems];
                            dealItems[idx] = { ...d, qty: Number(e.target.value) };
                            setForm((f) => ({ ...f, dealItems }));
                          }}
                        />
                      );
                    })()}
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      onClick={() =>
                        setForm((f) => ({
                          ...f,
                          dealItems: f.dealItems.filter((_, i) => i !== idx),
                        }))
                      }
                      aria-label={t("remove")}
                    >
                      ×
                    </button>
                  </div>
                );
              })}
            </div>
          ) : null}

          <div className="md:col-span-2 flex flex-wrap items-center gap-2 pt-1">
            <button className="btn" type="submit" disabled={actionBusy}>
              {actionBusy ? t("saving") : t("save")}
            </button>
            <Link href={menuHref} className="btn btn-ghost">
              {t("cancel")}
            </Link>
          </div>
        </form>
      )}
    </div>
  );
}
