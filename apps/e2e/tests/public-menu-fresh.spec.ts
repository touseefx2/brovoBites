/**
 * GET /api/public/menu?fresh=1 skips the server cache (a Firestore read) only
 * for signed-in staff — the Admin that just edited the menu. Anyone else, or a
 * bad token, gets the cached menu (200, never an error), so a loop on the
 * public URL can't burn the daily Firestore reads.
 *
 * Proof without counting reads: a product renamed straight in the emulator
 * (no app call, so nothing refreshes the cache) stays under its old name for
 * an anonymous `?fresh=1`, while a staff `?fresh=1` sees the new name at once.
 *
 * Adds one product of its own (removed afterwards) — run with --workers=1.
 */
import { expect, test } from "@playwright/test";
import {
  BASE_URL,
  commitAdmin,
  deleteWrite,
  fetchFreshMenu,
  newSession,
  serialOnly,
  updateWrite,
} from "./support";

type Menu = { serverAt?: number; categories: { id: string }[]; products: { id: string; name: string }[] };

const PUBLIC_CACHE = "public, max-age=0, s-maxage=60, stale-while-revalidate=60";

async function getMenu(opts: { fresh?: boolean; auth?: string } = {}) {
  // No `cache: "no-store"`: Node's fetch would send Cache-Control: no-cache,
  // and the dev server skips its data cache for such a request.
  const res = await fetch(`${BASE_URL}/api/public/menu${opts.fresh ? "?fresh=1" : ""}`, {
    headers: opts.auth ? { Authorization: opts.auth } : {},
  });
  return {
    status: res.status,
    cacheControl: res.headers.get("cache-control"),
    menuFresh: res.headers.get("x-menu-fresh"),
    menu: (await res.json()) as Menu,
  };
}

const nameOf = (m: Menu, id: string) => m.products.find((p) => p.id === id)?.name ?? null;

/**
 * Wait until the server answers the plain URL from its cache: the same read
 * (serverAt) twice in a row, recent and carrying `name`. A cached copy past
 * its max age (2 min) is read from Firestore again on every request, which
 * would make any `?fresh` look fresh.
 */
async function settledCache(name: string, id: string) {
  let last: Awaited<ReturnType<typeof getMenu>> | null = null;
  await expect
    .poll(
      async () => {
        const a = await getMenu();
        const b = await getMenu();
        last = b;
        const at = b.menu.serverAt ?? 0;
        if (a.menu.serverAt !== at) return "not cached";
        if (Date.now() - at > 45_000) return `cache ${Math.round((Date.now() - at) / 1000)} s old`;
        return nameOf(b.menu, id) === name ? "ok" : `cached name ${nameOf(b.menu, id)}`;
      },
      { timeout: 120_000, intervals: [1_000, 2_000] },
    )
    .toBe("ok");
  return last!;
}

test.describe.serial("public menu: ?fresh only for staff", () => {
  const run = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`;
  const id = `e2e-fresh-${run}`;
  const name = (v: string) => `E2E Fresh ${run} ${v}`;

  test.beforeAll(async () => {
    const res = await fetchFreshMenu();
    expect(res.status).toBe(200);
    const menu = (await res.json()) as Menu;
    const r = await commitAdmin([
      updateWrite(
        `products/${id}`,
        {
          branchId: "shared",
          categoryId: menu.categories[0]!.id,
          name: name("A"),
          type: "simple",
          basePrice: 123,
          variations: [],
          dealItems: [],
          imageUrl: "",
          compareAtPrice: null,
          isActive: true,
          sortOrder: 9_999,
        },
        { exists: false },
      ),
    ]);
    expect(r.status, r.body).toBe(200);
  });

  test.afterAll(async () => {
    await commitAdmin([deleteWrite(`products/${id}`)]);
    // Put the cached menu (and "/") back without the test product.
    await fetchFreshMenu().catch(() => {});
  });

  test.beforeEach(() => serialOnly());

  test("anonymous and bad-token ?fresh get the cached menu; a staff ?fresh reads Firestore", async () => {
    // Staff fresh read: sees the new product and refreshes the cache.
    const staffA = await fetchFreshMenu();
    expect(staffA.status).toBe(200);
    expect(staffA.headers.get("cache-control")).toBe("private, no-store");
    expect(staffA.headers.get("x-menu-fresh")).toBe("1");
    expect(nameOf((await staffA.json()) as Menu, id)).toBe(name("A"));
    // The plain (cached) URL follows; it keeps its CDN header.
    const cached = await settledCache(name("A"), id);
    expect(cached.status).toBe(200);
    expect(cached.cacheControl).toBe(PUBLIC_CACHE);
    expect(cached.menuFresh).toBeNull();

    // Renamed straight in Firestore: nothing tells the server's cache.
    const r = await commitAdmin([updateWrite(`products/${id}`, { name: name("B") }, { mask: ["name"] })]);
    expect(r.status, r.body).toBe(200);

    // Anonymous ?fresh=1 → the cached copy (same server read), private + no-store.
    const anon = await getMenu({ fresh: true });
    expect(anon.status).toBe(200);
    expect(anon.cacheControl).toBe("private, no-store");
    // Says it is the cached copy: the editor's browser never keeps such an answer as fresh.
    expect(anon.menuFresh).toBe("0");
    expect(nameOf(anon.menu, id)).toBe(name("A"));
    expect(anon.menu.serverAt).toBe(cached.menu.serverAt);

    // A garbage / forged token, or another scheme → cached too, never 401 / 500.
    for (const auth of [
      "Bearer not-a-real-token",
      "Bearer eyJhbGciOiJub25lIn0.eyJzdWIiOiJ4In0.",
      "Basic b3duZXI6cGFzcw==",
    ]) {
      const bad = await getMenu({ fresh: true, auth });
      expect(bad.status, auth).toBe(200);
      expect(bad.cacheControl, auth).toBe("private, no-store");
      expect(bad.menuFresh, auth).toBe("0");
      expect(nameOf(bad.menu, id), auth).toBe(name("A"));
    }

    // The plain URL is still the cached copy too.
    expect(nameOf((await getMenu()).menu, id)).toBe(name("A"));

    // Staff ?fresh=1 → straight from Firestore.
    const staffB = await fetchFreshMenu();
    expect(staffB.status).toBe(200);
    expect(nameOf((await staffB.json()) as Menu, id)).toBe(name("B"));
    // …and it refreshed the cache for everyone.
    await expect
      .poll(async () => nameOf((await getMenu()).menu, id), { timeout: 30_000, intervals: [500, 1000] })
      .toBe(name("B"));
  });

  test("an Admin menu edit still shows at once: the browser's fresh read carries the staff token", async ({
    browser,
  }) => {
    test.setTimeout(180_000);
    const { context, page } = await newSession(browser, "owner");
    try {
      await page.goto(`/admin/menu/${id}/edit`);
      const field = page.getByLabel("Product name");
      await expect(field).toHaveValue(/E2E Fresh/, { timeout: 30_000 });

      // After the save the app reloads the menu with ?fresh=1 + the owner's ID token.
      const freshRead = page.waitForResponse(
        async (res) => {
          if (!res.url().includes("/api/public/menu?fresh=1")) return false;
          const auth = await res.request().headerValue("authorization");
          if (!auth?.startsWith("Bearer ")) return false;
          const body = (await res.json().catch(() => null)) as Menu | null;
          return Boolean(body && nameOf(body, id) === name("C"));
        },
        { timeout: 60_000 },
      );
      await field.fill(name("C"));
      await page.locator('button[type="submit"]').click();
      await expect(page).not.toHaveURL(/\/edit/, { timeout: 20_000 });
      const res = await freshRead;
      expect(res.status()).toBe(200);
      expect(res.headers()["cache-control"]).toBe("private, no-store");
      expect(res.headers()["x-menu-fresh"]).toBe("1");

      // Admin menu list shows the new name…
      await expect(page.locator("article", { hasText: name("C") }).first()).toBeVisible({ timeout: 30_000 });
      // …and the website's cached menu follows at once (the editor's fresh read refreshed it).
      await expect
        .poll(async () => nameOf((await getMenu()).menu, id), { timeout: 30_000, intervals: [500, 1000] })
        .toBe(name("C"));
    } finally {
      await context.close();
    }
  });
});
