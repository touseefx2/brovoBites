import type { CartLine, DealChoiceOption, DealLineItem, DealPick, OrderItem, OrderItemPart, Product, ProductVariation } from "./types";
import { CUSTOM_DEAL_ID } from "./types";
import { money } from "./money";

export function cartLineKey(productId: string, variationId?: string): string {
  return variationId ? `${productId}__${variationId}` : productId;
}

export function getVariation(
  product: Product,
  variationId?: string,
): ProductVariation | undefined {
  if (!variationId) return undefined;
  return product.variations.find((v) => v.id === variationId);
}

export function resolveUnitPrice(
  product: Product,
  variationId?: string,
): number {
  if (product.type === "sized") {
    const v = getVariation(product, variationId);
    if (!v) {
      throw new Error(`Size/variation required for ${product.name}`);
    }
    return money(v.price);
  }
  return money(product.basePrice);
}

export function lineTotal(unitPrice: number, qty: number): number {
  if (qty <= 0) return 0;
  return money(unitPrice * qty);
}

export function cartSubtotal(lines: CartLine[]): number {
  return money(lines.reduce((sum, l) => sum + lineTotal(l.unitPrice, l.qty), 0));
}

export function toOrderItems(lines: CartLine[]): OrderItem[] {
  return lines.map((l) => {
    const item: OrderItem = {
      productId: l.productId,
      productName: l.productName,
      unitPrice: money(l.unitPrice),
      qty: l.qty,
      lineTotal: lineTotal(l.unitPrice, l.qty),
    };
    // Firestore rejects `undefined` — only set size fields when present
    if (l.variationId) item.variationId = l.variationId;
    if (l.variationLabel) item.variationLabel = l.variationLabel;
    if (l.note) item.note = l.note;
    if (l.parts?.length) {
      item.parts = cleanParts(l.parts);
      // Always written on deal lines: a line with parts and no flag is one
      // saved before the flag existed (only changed deals had parts then).
      item.changed = l.changed === true;
    }
    return item;
  });
}

/**
 * Parts without undefined fields (Firestore refuses them), every field coerced
 * — also used to read them back, so a tampered order can't put markup or
 * non-numbers into receipts.
 */
export function cleanParts(parts: unknown[]): OrderItemPart[] {
  return parts.map((raw) => {
    const p = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
    const part: OrderItemPart = {
      label: String(p.label ?? ""),
      qty: Math.max(0, Math.floor(Number(p.qty) || 0)),
    };
    if (p.productId) part.productId = String(p.productId);
    if (p.variationId) part.variationId = String(p.variationId);
    if (p.noStock) part.noStock = true;
    const pieces = Math.floor(Number(p.pieces) || 0);
    const pack = Math.floor(Number(p.pack) || 0);
    if (pieces > 0) {
      part.pieces = pieces;
      if (pack > 1) part.pack = pack;
    }
    const price = Number(p.price);
    if (p.price != null && Number.isFinite(price) && price >= 0) part.price = money(price);
    const choiceOf = typeof p.choiceOf === "string" ? p.choiceOf.trim().slice(0, 80) : "";
    if (choiceOf) part.choiceOf = choiceOf;
    return part;
  });
}

/* ── Deal choices ("Chilled Drink": Cola / Fizzup / Water) ─────────────── */

/** A deal part the cashier / customer picks: two or more options. */
export function isChoicePart(d: Pick<DealLineItem, "choices">): boolean {
  return (d.choices?.length ?? 0) >= 2;
}

export interface DealChoiceGroup {
  /** Index in the deal's dealItems. */
  part: number;
  /** The choice's name ("Chilled Drink"). */
  label: string;
  /** How many to pick (a "2x Chilled Drink" part can be 1 Cola + 1 Fizzup). */
  qty: number;
  options: DealChoiceOption[];
}

const sameOption = (a: { productId: string; variationId?: string }, b: { productId: string; variationId?: string }) =>
  a.productId === b.productId && (a.variationId ?? "") === (b.variationId ?? "");

/**
 * The choice parts of a deal, in menu order. `isAvailable` drops options no
 * longer sold (hidden / deleted menu items) — a group can then have one option
 * (pick it without asking) or none (sold as its name, no stock).
 */
export function dealChoiceGroups(
  product: Pick<Product, "type" | "dealItems">,
  isAvailable?: (o: DealChoiceOption) => boolean,
): DealChoiceGroup[] {
  if (product.type !== "bundle") return [];
  const out: DealChoiceGroup[] = [];
  product.dealItems.forEach((d, part) => {
    if (!isChoicePart(d) || !(d.qty > 0)) return;
    const options = (d.choices ?? []).filter((o) => !isAvailable || isAvailable(o));
    out.push({ part, label: d.label, qty: d.qty, options });
  });
  return out;
}

/** True when adding this deal has to ask which item (drink…) to put in it. */
export function dealNeedsChoice(product: Pick<Product, "type" | "dealItems">): boolean {
  return dealChoiceGroups(product).length > 0;
}

export type DealPickError = "bad_pick" | "missing_pick";

/**
 * Picks checked against the deal and put in one order (same picks → same
 * cart line): each is for a choice part, is one of its options, a whole qty
 * ≥ 1, and no part gets more than its qty. `allowMissing` = a part may be
 * left unpicked (it then sells as its name, without stock); otherwise every
 * part must be picked in full.
 */
export function checkDealPicks(
  product: Pick<Product, "type" | "dealItems">,
  picks: readonly DealPick[],
  opts: { allowMissing?: boolean } = {},
): { ok: true; picks: DealPick[] } | { ok: false; error: DealPickError } {
  const groups = dealChoiceGroups(product);
  const byPart = new Map(groups.map((g) => [g.part, g]));
  const merged: DealPick[] = [];
  for (const raw of picks) {
    const g = byPart.get(raw.part);
    if (!g || !Number.isInteger(raw.qty) || raw.qty < 1) return { ok: false, error: "bad_pick" };
    const option = g.options.find((o) => sameOption(o, raw));
    if (!option) return { ok: false, error: "bad_pick" };
    const prev = merged.find((m) => m.part === raw.part && sameOption(m, option));
    if (prev) prev.qty += raw.qty;
    else merged.push({ part: raw.part, productId: option.productId, ...(option.variationId ? { variationId: option.variationId } : {}), qty: raw.qty });
  }
  for (const g of groups) {
    const total = merged.filter((m) => m.part === g.part).reduce((s, m) => s + m.qty, 0);
    if (total > g.qty) return { ok: false, error: "bad_pick" };
    if (total > 0 && total < g.qty) return { ok: false, error: "missing_pick" };
    if (total === 0 && !opts.allowMissing) return { ok: false, error: "missing_pick" };
  }
  const order = (p: DealPick) => {
    const g = byPart.get(p.part)!;
    return g.part * 1000 + g.options.findIndex((o) => sameOption(o, p));
  };
  return { ok: true, picks: merged.sort((a, b) => order(a) - order(b)) };
}

/** "" for no picks; else the same text for the same (checked) picks. */
export function picksSignature(picks: readonly DealPick[] | undefined): string {
  if (!picks?.length) return "";
  return picks.map((p) => `${p.part}:${p.productId}:${p.variationId ?? ""}:${p.qty}`).join(",");
}

/**
 * A menu deal's contents as order-line parts with the picks in place of their
 * choice parts ("Chilled Drink" → "1x Fizzup 350ml", linked for stock). A
 * choice part with no pick stays as its name, unlinked: it never takes a
 * guessed bottle off stock. Picks should come from checkDealPicks.
 */
export function dealPartsWithPicks(product: Product, picks: readonly DealPick[]): OrderItemPart[] | undefined {
  if (product.type !== "bundle" || product.dealItems.length === 0) return undefined;
  const raw: Record<string, unknown>[] = [];
  product.dealItems.forEach((d, part) => {
    if (isChoicePart(d) && d.qty > 0) {
      const mine = picks.filter((p) => p.part === part);
      if (mine.length) {
        for (const p of mine) {
          const option = d.choices!.find((o) => sameOption(o, p));
          raw.push({
            label: option?.label || d.label,
            qty: p.qty,
            productId: p.productId,
            ...(p.variationId ? { variationId: p.variationId } : {}),
            choiceOf: d.label,
          });
        }
        return;
      }
      raw.push({ label: d.label, qty: d.qty });
      return;
    }
    raw.push({
      label: d.label,
      qty: d.qty,
      ...(d.productId ? { productId: d.productId } : {}),
      ...(d.noStock ? { noStock: true } : {}),
      ...(d.productId && d.pieces ? { pieces: d.pieces, ...(d.pack ? { pack: d.pack } : {}) } : {}),
    });
  });
  return cleanParts(raw);
}

/** A menu deal's contents as order-line parts (snapshot when the deal is sold). Choice parts unpicked. */
export function dealParts(product: Product): OrderItemPart[] | undefined {
  return dealPartsWithPicks(product, []);
}

/**
 * The picks a deal line's parts hold (parts marked `choiceOf`), matched to the
 * deal's choice parts by name and option. Two choice parts with the same name
 * fill in menu order. A part is kept only when fully picked: one whose option
 * left the deal since (or was renamed) is asked again whole, the others stay.
 */
export function picksFromParts(product: Pick<Product, "type" | "dealItems">, parts: readonly OrderItemPart[] | undefined): DealPick[] {
  const groups = dealChoiceGroups(product);
  const room = new Map(groups.map((g) => [g.part, g.qty]));
  const found: DealPick[] = [];
  for (const p of parts ?? []) {
    if (!p.choiceOf || !p.productId || !(p.qty > 0)) continue;
    const option = { productId: p.productId, variationId: p.variationId };
    const name = sameName(p.choiceOf);
    const g = groups.find(
      (x) => sameName(x.label) === name && (room.get(x.part) ?? 0) >= p.qty && x.options.some((o) => sameOption(o, option)),
    );
    if (!g) continue;
    room.set(g.part, (room.get(g.part) ?? 0) - p.qty);
    found.push({ part: g.part, productId: p.productId, ...(p.variationId ? { variationId: p.variationId } : {}), qty: p.qty });
  }
  const full = new Set(groups.filter((g) => room.get(g.part) === 0).map((g) => g.part));
  const checked = checkDealPicks(product, found.filter((p) => full.has(p.part)), { allowMissing: true });
  return checked.ok ? checked.picks : [];
}

const sameName = (s: string) => s.trim().toLowerCase().replace(/\s+/g, " ");

/**
 * A sold deal line's parts with only its choice parts replaced by `picks` —
 * everything else stays as sold (the menu deal may have changed since). A
 * choice part is a pick (`choiceOf`) or the unpicked part of that name.
 * Picks should come from checkDealPicks.
 */
export function swapPicksInParts(
  product: Product,
  parts: readonly OrderItemPart[],
  picks: readonly DealPick[],
): OrderItemPart[] {
  const groups = dealChoiceGroups(product);
  const names = new Set(groups.map((g) => sameName(g.label)));
  const fresh = dealPartsWithPicks(product, picks) ?? [];
  /** The new parts for every choice part of this name (picks, or the unpicked name). */
  const freshFor = (name: string) => {
    const mine = groups.filter((g) => sameName(g.label) === name);
    return fresh.filter((f) =>
      f.choiceOf ? sameName(f.choiceOf) === name : !f.productId && mine.some((g) => sameName(g.label) === sameName(f.label)),
    );
  };
  /**
   * The choice part (name) a sold part fills, if any. A pick of a choice part
   * renamed since ("Chilled Drink" → "Cold Drink") goes by its option, so it is
   * replaced, not kept beside the new pick (two drinks for one).
   */
  const choiceName = (p: OrderItemPart): string | undefined => {
    if (!p.choiceOf) return !p.productId && p.price == null && names.has(sameName(p.label)) ? sameName(p.label) : undefined;
    if (names.has(sameName(p.choiceOf))) return sameName(p.choiceOf);
    if (!p.productId) return undefined;
    const option = { productId: p.productId, variationId: p.variationId };
    const g = groups.find((x) => x.options.some((o) => sameOption(o, option)));
    return g ? sameName(g.label) : undefined;
  };
  const out: OrderItemPart[] = [];
  const done = new Set<string>();
  for (const p of parts) {
    const name = choiceName(p);
    if (name === undefined) {
      out.push(p);
      continue;
    }
    if (done.has(name)) continue;
    done.add(name);
    out.push(...freshFor(name));
  }
  // A choice the sold line had no place for: what was picked goes at the end.
  for (const name of names) if (!done.has(name)) out.push(...freshFor(name).filter((f) => f.choiceOf));
  return cleanParts(out);
}

/**
 * Choice parts a (not changed) deal line still has to pick: the line's parts
 * hold fewer picks for them than the deal asks. Empty for other lines.
 */
export function unpickedChoices(
  product: Pick<Product, "type" | "dealItems">,
  parts: readonly OrderItemPart[] | undefined,
): DealChoiceGroup[] {
  const picks = picksFromParts(product, parts);
  return dealChoiceGroups(product).filter(
    (g) => picks.filter((p) => p.part === g.part).reduce((s, p) => s + p.qty, 0) < g.qty,
  );
}

/**
 * Pieces in one of a menu item when it is a pack: "Wings (6 pcs)" → 6, or a
 * sized item whose every size is pieces ("6 pcs" / "12 pcs") → its smallest.
 * 0 = not a pack item.
 */
export function packOfProduct(p: Pick<Product, "name" | "type" | "variations">): number {
  const named = splitPack(p.name).pack;
  if (named) return named;
  if (p.type === "sized" && p.variations.length > 0) {
    const sizes = p.variations.map((v) => packOfSize(v.label));
    if (sizes.every((n) => n > 1)) return Math.min(...sizes);
  }
  return 0;
}

/**
 * A deal line of a pack item given in pieces → its stored fields: `pieces`,
 * `pack` and `qty` in packs (rounded, at least 1). A whole number of packs
 * stays plain packs (2 × "Wings (6 pcs)" = 12 pcs → qty 2, no pieces).
 */
export function dealLinePieces(pieces: number, pack: number): { qty: number; pieces?: number; pack?: number } {
  const n = Math.max(1, Math.floor(pieces) || 1);
  if (!(pack > 1) || n % pack === 0) return { qty: pack > 1 ? n / pack : n };
  return { qty: Math.max(1, Math.round(n / pack)), pieces: n, pack };
}

/**
 * A pack item's deal-line name, carrying its count as receipts, the kitchen and
 * the menu print it: loose pieces → "Wings (4 pcs)"; whole packs → the pack's
 * own "(6 pcs)". A count the name had ("4 Wings", "Wings (6 pcs)") is replaced.
 */
export function dealPackLabel(label: string, pack: number, pieces?: number): string {
  const name = label.trim();
  const own = splitPack(name);
  const bare = own.base.replace(/^\d+\s*x?\s+(?=\S)/i, "") || own.base;
  if (pieces) return `${bare} (${pieces} pcs)`;
  if (!(pack > 1) || (bare === own.base && (!own.pack || own.pack === pack))) return name;
  return `${bare} (${pack} pcs)`;
}

/** "Nuggets (6 pcs)" / "Wings 6 Pc" → the bare name and pieces in the pack (0 = not a pack). */
const PACK_SUFFIX = /\s*\(?\s*(\d+)\s*(?:pcs?|pieces?)\.?\s*\)?\s*$/i;
export function splitPack(name: string): { base: string; pack: number } {
  const m = name.match(PACK_SUFFIX);
  const pack = m ? Number(m[1]) : 0;
  const base = m ? name.replace(PACK_SUFFIX, "").trim() : name;
  return pack > 1 && base ? { base, pack } : { base: name, pack: 0 };
}

/** A size named only by its pieces ("6 pcs", "12 Pc") → that count; else 0. */
export function packOfSize(label: string): number {
  const m = label.match(/^\s*(\d+)\s*(?:pcs?|pieces?)\.?\s*$/i);
  return m ? Number(m[1]) : 0;
}

/**
 * Reading a saved line back: was its deal changed at the counter? Orders saved
 * before `changed` existed only gave parts to changed / custom deals.
 */
export function readChanged(raw: { parts?: unknown; changed?: unknown; productId?: unknown }): boolean {
  if (raw.productId === CUSTOM_DEAL_ID) return true;
  if (!Array.isArray(raw.parts) || raw.parts.length === 0) return false;
  return raw.changed === undefined ? true : raw.changed === true;
}

/** Same contents ↔ same signature ("" for a plain line). */
export function partsSignature(parts: OrderItemPart[] | undefined): string {
  if (!parts?.length) return "";
  return parts
    .map((p) => `${p.productId ?? ""}:${p.variationId ?? ""}:${p.label}:${p.qty}:${p.price ?? ""}`)
    .join("|");
}

/** Identity of an order line: product + size + changed deal contents. */
export function orderItemKey(item: Pick<OrderItem, "productId" | "variationId" | "parts">): string {
  const base = `${item.productId}::${item.variationId ?? ""}`;
  const sig = partsSignature(item.parts);
  return sig ? `${base}::${sig}` : base;
}

/** "1x Fries (Large)" / "Nuggets (3 pcs)" / "No Cold Drink" — what a receipt prints under a changed deal. */
export function partText(p: OrderItemPart): string {
  if (p.qty <= 0) return `No ${p.label}`;
  return p.pieces ? p.label : `${p.qty}x ${p.label}`;
}

/**
 * Cart line key of a deal with picks: the same deal with other picks (Cola vs
 * Fizzup) is its own line, so receipts, the kitchen and stock keep them apart.
 */
export function dealLineKey(productId: string, variationId: string | undefined, picks: readonly DealPick[] | undefined): string {
  const sig = picksSignature(picks);
  return sig ? `${cartLineKey(productId, variationId)}__pick:${sig}` : cartLineKey(productId, variationId);
}

/**
 * Add one or more of a product. A deal with choice parts takes `picks` (see
 * checkDealPicks); a part left unpicked sells as its name, without stock.
 * Throws on a pick that isn't one of the deal's options.
 */
export function addToCart(
  lines: CartLine[],
  product: Product,
  qty: number,
  variationId?: string,
  picks?: readonly DealPick[],
): CartLine[] {
  if (qty <= 0) return lines;

  if (product.type === "sized" && !variationId) {
    throw new Error("Please select a size");
  }

  let cleanPicks: DealPick[] = [];
  if (picks?.length) {
    const checked = checkDealPicks(product, picks, { allowMissing: true });
    if (!checked.ok) throw new Error("Please choose from this deal's options");
    cleanPicks = checked.picks;
  }

  const unitPrice = resolveUnitPrice(product, variationId);
  const variation = getVariation(product, variationId);
  const key = dealLineKey(product.id, variationId, cleanPicks);
  // A changed deal never takes a plain one (its key differs anyway; belt and braces).
  const existing = lines.find((l) => l.key === key && !l.changed);

  if (existing) {
    return lines.map((l) =>
      l === existing ? { ...l, qty: l.qty + qty } : l,
    );
  }

  const parts = dealPartsWithPicks(product, cleanPicks);
  const next: CartLine = {
    key,
    productId: product.id,
    productName: product.name,
    variationId,
    variationLabel: variation?.label,
    unitPrice,
    qty,
    ...(parts ? { parts } : {}),
  };
  return [...lines, next];
}

export function updateCartQty(
  lines: CartLine[],
  key: string,
  qty: number,
): CartLine[] {
  if (qty <= 0) return lines.filter((l) => l.key !== key);
  return lines.map((l) => (l.key === key ? { ...l, qty } : l));
}

export function removeFromCart(lines: CartLine[], key: string): CartLine[] {
  return lines.filter((l) => l.key !== key);
}

export function isCartEmpty(lines: CartLine[]): boolean {
  return lines.length === 0 || lines.every((l) => l.qty <= 0);
}
