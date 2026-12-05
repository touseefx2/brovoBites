import { NextResponse, type NextRequest } from "next/server";
import { PUBLIC_MENU_FRESH_HEADER } from "@/lib/menu-data";
import { requireActiveUser } from "@/lib/require-owner";
import {
  getPublicMenu,
  getPublicMenuFresh,
  PUBLIC_DATA_CACHE_CONTROL,
} from "@/lib/server/public-menu";
import { mayReadMenuFresh } from "@/lib/server/public-menu-fresh";

export const dynamic = "force-dynamic";

/**
 * Public menu for the website (src/lib/menu-data.ts): settings + active
 * categories + active products.
 *
 * - Default: Next data cache + CDN (s-maxage 60s, then up to 60s more served
 *   stale while it refreshes) — shoppers rarely wait on Firestore. Never more
 *   than ~2 minutes old at the server (PUBLIC_DATA_MAX_AGE_MS), so a quiet
 *   spell or an edit made on the staff deployment can't leave a visitor on an
 *   old menu for the whole visit.
 * - `?fresh=1` + `Authorization: Bearer <staff ID token>`: read Firestore now
 *   (rate-limited per user, see public-menu-fresh.ts). The browser that just
 *   edited the menu asks this way; a changed menu also refreshes the cache (and
 *   "/") for everyone on this deployment. Without a valid staff token `?fresh`
 *   gets the cached menu — every Firestore read costs the shared daily quota.
 *   Any `?fresh` answer is private + no-store, so the CDN never keeps a cached
 *   copy at that URL for the editor's next fresh read, and says whether it was
 *   read fresh (`x-menu-fresh: 1`) or served from the cache (`0`: no / bad
 *   token, or the rate brake): the editor's browser never keeps a `0` answer
 *   as fresh — it may be from before the last edit.
 */
export async function GET(request: NextRequest) {
  const askedFresh = request.nextUrl.searchParams.has("fresh");
  try {
    const fresh = await mayReadMenuFresh(askedFresh, request.headers.get("authorization"), (allow) =>
      requireActiveUser(request, { allow }),
    );
    const menu = fresh ? await getPublicMenuFresh() : await getPublicMenu({ revalidate: true });
    return NextResponse.json(menu, {
      headers: askedFresh
        ? { "Cache-Control": "private, no-store", [PUBLIC_MENU_FRESH_HEADER]: fresh ? "1" : "0" }
        : { "Cache-Control": PUBLIC_DATA_CACHE_CONTROL },
    });
  } catch (err) {
    console.warn("[api/public/menu] read failed:", err instanceof Error ? err.message : err);
    return NextResponse.json(
      { error: "Menu unavailable" },
      { status: 503, headers: { "Cache-Control": "no-store" } },
    );
  }
}
