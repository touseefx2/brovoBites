/**
 * The customer's bill lines (WebOrderBillLine) made from cart lines or sale
 * items — one builder for the customer's page (sent lines, the sale) and the
 * POS claim's `confirmedLines` snapshot, so all three look the same.
 * Pure, no Firebase: the server view and the POS both import it.
 * Run tests: (cd apps/web && npx tsx --test src/lib/web-orders/bill-lines.test.ts)
 */
import {
  CUSTOM_DEAL_ID,
  cleanParts,
  cleanWebOrderBillLines,
  lineTotal as cartLineTotal,
  partText,
  type CartLine,
  type OrderItem,
  type WebOrderBillLine,
} from "@bravobites/domain";

/** The customer's order note rides on the sale's first line ("…; Web note: …") for the kitchen — not a line note. */
const WEB_NOTE_RE = /(?:^|;\s*)Web note: [\s\S]*$/;
export function stripWebNote(note: unknown): string {
  return String(note ?? "").replace(WEB_NOTE_RE, "").trim();
}

/** What is inside a deal line as the customer reads it ("1x Fries", "No Cold Drink"). */
export function billPartsOf(parts: unknown): string[] {
  if (!Array.isArray(parts) || parts.length === 0) return [];
  return cleanParts(parts)
    .filter((p) => p.label.trim())
    .map((p) => partText(p).trim());
}

/**
 * Cart lines / sale items → the customer's bill lines: name, size, qty, line
 * total, the line's own note (the order's "Web note" taken off), the deal's
 * contents as text (`parts`, picks and "No …" included) and `custom` for a
 * deal changed at the counter or a custom deal. Capped and trimmed by
 * cleanWebOrderBillLines (the same check that reads `confirmedLines` back).
 */
export function publicLinesFromItems(items: readonly (CartLine | OrderItem)[]): WebOrderBillLine[] {
  const raw = items
    .filter((it) => Boolean(it) && typeof it === "object")
    .map((it) => {
      const qty = Number(it.qty) || 0;
      const given = (it as Partial<OrderItem>).lineTotal;
      const total = typeof given === "number" && Number.isFinite(given) ? given : cartLineTotal(Number(it.unitPrice) || 0, qty);
      const parts = billPartsOf(it.parts);
      return {
        name: String(it.productName ?? ""),
        size: it.variationLabel ? String(it.variationLabel) : "",
        qty,
        lineTotal: total,
        note: stripWebNote(it.note),
        parts,
        // Not readChanged(): cart lines (the sent web order) never carry `changed: false`.
        custom: it.productId === CUSTOM_DEAL_ID || it.changed === true,
      };
    });
  return cleanWebOrderBillLines(raw) ?? [];
}

/** One bill line's identity for "did the restaurant change it" (order-free compare). */
export function billLineSig(l: WebOrderBillLine): string {
  return [l.name, l.size ?? "", l.qty, l.lineTotal, l.note ?? "", (l.parts ?? []).join("\u0001"), l.custom ? "c" : ""].join("|");
}

/** Two bills hold different lines (in any order). */
export function billLinesDiffer(a: readonly WebOrderBillLine[], b: readonly WebOrderBillLine[]): boolean {
  if (a.length !== b.length) return true;
  const x = a.map(billLineSig).sort();
  const y = b.map(billLineSig).sort();
  return x.some((s, i) => s !== y[i]);
}

/** FNV-1a (32-bit), base 36: a short, stable fingerprint (not security). */
function fnv1a(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(36);
}

/**
 * A bill's fingerprint as the customer sees it (lines in any order, the total
 * and the type): "did the order change since the last look". The push server
 * (lastSaleSig) and the customer's page (the "updated" toast) each keep their
 * own; equal bills give equal fingerprints. Short (≤ 16 chars).
 */
export function billSignature(lines: readonly WebOrderBillLine[], total: number, orderType: string): string {
  const body = [...lines.map(billLineSig).sort(), `#${Number(total) || 0}`, `@${orderType}`].join("\n");
  return `${fnv1a(body)}.${body.length.toString(36)}`;
}
