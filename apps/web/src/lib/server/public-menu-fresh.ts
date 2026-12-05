/**
 * Who may skip the cache on GET /api/public/menu (`?fresh=1`). A fresh read
 * hits Firestore (settings + every category and product), so only signed-in
 * active staff get one — the Admin that just edited the menu — and no more
 * than FRESH_MENU_BUCKET allows per user on this instance. Everyone else gets
 * the cached menu, never an error: the public website must keep working.
 * No Firebase, no Next — unit-tested in public-menu-fresh.test.ts.
 */
import { TokenBucket } from "./web-order-http";

/**
 * 60 fresh reads in a row, then one every 15 s per user: above a quick run of
 * Admin edits (each save can cost 2 reads per open staff tab), far below a
 * loop burning the daily Firestore read quota. A refused read is answered
 * from the cache with `x-menu-fresh: 0`, so the editor's browser never keeps
 * it as fresh and asks again (see loadPublicMenu in menu-data.ts).
 */
export const FRESH_MENU_BUCKET = new TokenBucket(60, 1 / 15_000);

/** `Authorization: Bearer <token>` with a non-empty token. */
export function hasBearerToken(authorization: string | null): boolean {
  return /^Bearer \S+/.test(authorization ?? "");
}

/**
 * Staff check (requireActiveUser): verifies the ID token, then asks `allow`
 * (the rate brake, before any Firestore read), then reads the user profile.
 */
export type FreshMenuStaffCheck = (
  allow: (uid: string) => boolean,
) => Promise<{ uid: string } | { error: unknown }>;

/**
 * True when this request may read the menu straight from Firestore. Not asked,
 * no token, an invalid / non-staff / disabled token, or an empty bucket → false
 * (the caller serves the cached menu).
 */
export async function mayReadMenuFresh(
  askedFresh: boolean,
  authorization: string | null,
  checkStaff: FreshMenuStaffCheck,
  bucket: Pick<TokenBucket, "take"> = FRESH_MENU_BUCKET,
  now: number = Date.now(),
): Promise<boolean> {
  if (!askedFresh || !hasBearerToken(authorization)) return false;
  try {
    const gate = await checkStaff((uid) => bucket.take(uid, now));
    return !("error" in gate);
  } catch {
    // Expired / forged token, or server credentials missing.
    return false;
  }
}
