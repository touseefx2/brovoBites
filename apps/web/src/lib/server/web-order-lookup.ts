import "server-only";

import type { Firestore } from "firebase-admin/firestore";
import { webOrderClientId, type WebOrder } from "@bravobites/domain";
import type { PublicWebOrderView } from "@/lib/web-orders/api-types";
import { parseWebOrder } from "@/lib/web-orders/parse";
import { branchPlace, secretMatches, toPublicView } from "./web-order-view";

/**
 * The customer's "My orders" (POST /api/public/web-order/lookup): only orders
 * whose secret this device holds; never staff names or the phone. The delivery
 * address goes back only to the device that placed the order.
 */

/** The shop's WhatsApp number, read at most once a minute per instance (it rarely changes). */
let waCache: { at: number; value: string } | null = null;
const WA_CACHE_MS = 60_000;

async function shopWhatsApp(db: Firestore): Promise<string> {
  if (waCache && Date.now() - waCache.at < WA_CACHE_MS) return waCache.value;
  try {
    const snap = await db.collection("settings").limit(1).get();
    const value = String(snap.docs[0]?.get("whatsappNumber") ?? "").trim();
    waCache = { at: Date.now(), value };
    return value;
  } catch {
    return waCache?.value ?? "";
  }
}

export async function lookupWebOrders(
  db: Firestore,
  asked: { id: string; secret: string }[],
  now: Date = new Date(),
): Promise<PublicWebOrderView[]> {
  if (asked.length === 0) return [];
  const snaps = await db.getAll(...asked.map((a) => db.collection("webOrders").doc(a.id)));
  // Unknown ids and wrong secrets are skipped without a word: a lookup must not
  // tell anyone which order ids exist.
  const orders = snaps
    .map((s, i) => (s.exists && secretMatches(asked[i]!.secret, s.get("secretHash")) ? parseWebOrder(s.id, s.data()!) : null))
    .filter((o): o is WebOrder => o != null);
  if (orders.length === 0) return [];

  const confirmed = orders.filter((o) => o.status === "confirmed");
  const branchIds = [...new Set(orders.map((o) => o.branchId).filter(Boolean))];
  const [saleSnaps, branchSnaps, whatsappNumber] = await Promise.all([
    confirmed.length
      ? db.getAll(...confirmed.map((o) => db.collection("orders").doc(webOrderClientId(o.id))))
      : Promise.resolve([]),
    branchIds.length ? db.getAll(...branchIds.map((id) => db.collection("branches").doc(id))) : Promise.resolve([]),
    shopWhatsApp(db),
  ]);
  const sales = new Map(confirmed.map((o, i) => [o.id, saleSnaps[i]?.exists ? saleSnaps[i]!.data() : undefined]));
  const branchDocs = new Map(branchSnaps.map((s) => [s.id, s.exists ? s.data() : undefined]));

  return orders.map((o) => {
    const b = branchDocs.get(o.branchId);
    const place = branchPlace(o.branchName, b);
    return toPublicView(o, {
      now,
      branchPhone: String(b?.phone ?? ""),
      branchAddress: place.address,
      branchMapsUrl: place.mapsUrl,
      whatsappNumber,
      sale: sales.get(o.id),
    });
  });
}
