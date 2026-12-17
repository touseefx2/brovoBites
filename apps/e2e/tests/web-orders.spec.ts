/**
 * Web ordering end to end (local emulators only): a customer orders on the
 * website (landing page → cart → checkout → /orders/<id>), the counter gets a
 * banner + count pill in the POS, confirms it (a real sale orders/web_<id>
 * through the normal POS queue: number, stock, customer, Payment pending) or
 * cancels it, and the customer's status page follows along.
 *
 * Shop-wide state (settings.onlineOrdering*, the branch pin) is changed here and
 * put back afterwards — run with --workers=1.
 *
 * Screenshots go to E2E_SHOTS_DIR (default test-results/web-orders-shots); the
 * floating-basket ones to E2E_BASKET_SHOTS_DIR (default …/basket under it), the
 * closed-hours ones to E2E_CLOSED_SHOTS_DIR (default …/closed under it).
 */
import { mkdirSync } from "fs";
import { join } from "path";
import {
  devices,
  expect,
  test,
  type Browser,
  type BrowserContext,
  type Locator,
  type Page,
} from "@playwright/test";
import {
  acknowledgeSuccess,
  BASE_URL,
  BRANCH_ID,
  commitAdmin,
  confirmAlert,
  deleteWrite,
  fetchFreshMenu,
  getDoc,
  isTimestamp,
  newSession,
  orderSheet,
  ownerToken,
  Pos,
  queryDocs,
  serialOnly,
  staffToken,
  tag,
  updateWrite,
  waitForOne,
  type FsDoc,
  type Json,
} from "./support";

const SIMPLE = "Mexican Sandwich"; // simple, Rs 400
const DEAL = "1. Solo Zinger Deal"; // bundle, Rs 580
const POS_ITEM = "Classic Zinger"; // Rs 380 (the returning customer's earlier counter sale)

/** branches/main pin on DEV and LIVE. */
const BRANCH_PIN = { latitude: 33.6514049, longitude: 72.9771488 };
/** The status page's Call / WhatsApp help needs a number (the e2e seed has none). */
const BRANCH_PHONE = "0300 1234567";

const SHOTS = process.env.E2E_SHOTS_DIR || join(__dirname, "..", "test-results", "web-orders-shots");
mkdirSync(SHOTS, { recursive: true });
const shot = (name: string) => join(SHOTS, `${name}.png`);
const BASKET_SHOTS = process.env.E2E_BASKET_SHOTS_DIR || join(SHOTS, "basket");
mkdirSync(BASKET_SHOTS, { recursive: true });
const basketShot = (name: string) => join(BASKET_SHOTS, `${name}.png`);
const CLOSED_SHOTS = process.env.E2E_CLOSED_SHOTS_DIR || join(SHOTS, "closed");
mkdirSync(CLOSED_SHOTS, { recursive: true });
const closedShot = (name: string) => join(CLOSED_SHOTS, `${name}.png`);
const EDIT_SHOTS = process.env.E2E_EDIT_SHOTS_DIR || join(SHOTS, "edit");
mkdirSync(EDIT_SHOTS, { recursive: true });
const editShot = (name: string) => join(EDIT_SHOTS, `${name}.png`);
/* ───────────────────────── fixtures ───────────────────────── */

const SETTINGS_KEYS = ["onlineOrderingEnabled", "onlineOrderFrom", "onlineOrderTo", "freeDeliveryKm"] as const;
let savedSettings: Json = {};
let savedBranch: Json = {};

async function setSettings(fields: Json) {
  const r = await commitAdmin([updateWrite("settings/shop", fields, { mask: Object.keys(fields) })]);
  expect(r.status, r.body).toBe(200);
  // The public menu (and "/") is cached ~1–2 min: ask for a fresh read (staff
  // only), which refreshes the cache when the settings changed…
  const res = await fetchFreshMenu();
  expect(res.ok, `fresh menu → ${res.status}`).toBe(true);
  // …but the next render may still get the old copy once (stale-while-revalidate):
  // wait until "/" itself carries the new values.
  await waitForLandingHtml(
    Object.entries(fields).map(([k, v]) => `"${k}":${JSON.stringify(v)}`),
  );
}

/** Poll the server-rendered "/" until its embedded data contains every snippet. */
async function waitForLandingHtml(snippets: string[], timeout = 150_000) {
  await expect
    .poll(
      async () => {
        const html = (await (await fetch(`${BASE_URL}/`, { cache: "no-store" })).text()).replace(/\\/g, "");
        return snippets.filter((s) => !html.includes(s));
      },
      { timeout, intervals: [1_000, 2_000, 3_000] },
    )
    .toEqual([]);
}

/** A fresh mobile number each run (0300 + 7 digits). */
function freshPhone(): string {
  return `0300${String(Math.floor(1_000_000 + Math.random() * 8_999_999))}`;
}

/** Letters only: the website wants a name in English letters. */
function freshName(label: string): string {
  const letters = "abcdefghijklmnopqrstuvwxyz";
  let s = "";
  for (let i = 0; i < 6; i++) s += letters[Math.floor(Math.random() * letters.length)];
  return `${label} ${s}`;
}

function karachiHour(): number {
  return Number(
    new Date().toLocaleString("en-US", { timeZone: "Asia/Karachi", hour: "2-digit", hour12: false }),
  ) % 24;
}

const hh = (h: number) => `${String(((h % 24) + 24) % 24).padStart(2, "0")}:00`;
/** The site's 12-hour label for a whole hour: 15 → "3 PM", 0 → "12 AM". */
const h12 = (h: number) => {
  const x = ((h % 24) + 24) % 24;
  return `${x % 12 || 12} ${x >= 12 ? "PM" : "AM"}`;
};

/** Pakistan (UTC+5, no DST) wall clock "HH:MM" of an instant — wraps past midnight. */
const pkHm = (ms: number) => {
  const d = new Date(ms + 5 * 3_600_000);
  return `${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")}`;
};
/** The site's 12-hour label (formatTime12h) for an instant: "3 PM", "9:05 PM". */
const pk12 = (ms: number) => {
  const d = new Date(ms + 5 * 3_600_000);
  const h = d.getUTCHours();
  const m = d.getUTCMinutes();
  const hh12 = `${h % 12 || 12}`;
  return `${m > 0 ? `${hh12}:${String(m).padStart(2, "0")}` : hh12} ${h >= 12 ? "PM" : "AM"}`;
};
/** The minute turn at or before `ms` (order hours open / close on whole minutes). */
const minuteFloor = (ms: number) => Math.floor(ms / 60_000) * 60_000;
const MIN_MS = 60_000;

/* ───────────────────────── customer site ───────────────────────── */

async function customerContext(
  browser: Browser,
  opts: {
    mobile?: boolean;
    width?: number;
    locale?: "en" | "ur";
    reducedMotion?: boolean;
  } = {},
): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({
    ...(opts.mobile ? devices["Pixel 7"] : { viewport: { width: opts.width ?? 1280, height: 860 } }),
    baseURL: BASE_URL,
    ...(opts.reducedMotion ? { reducedMotion: "reduce" as const } : {}),
  });
  if (opts.locale) {
    await context.addInitScript((l) => {
      try {
        localStorage.setItem("bravobites-locale", l);
      } catch {
        /* no storage */
      }
    }, opts.locale);
  }
  const page = await context.newPage();
  return { context, page };
}

/** The floating basket button (bottom-end corner; on phones with items, a full-width bar at the bottom). */
function basket(page: Page): Locator {
  return page.getByTestId("wo-basket");
}

/**
 * Count every flying copy ever added to the page (a MutationObserver, so a
 * flight that ends between two polls is still seen). Read with flyersSeen().
 */
async function watchFlyers(page: Page, freeze: { flightAt?: number; landing?: boolean } = {}) {
  await page.evaluate(({ flightAt, landing }) => {
    type W = {
      __woFlyers?: number;
      __woFlyObs?: MutationObserver;
      __woLandFrozen?: boolean;
      __woRejects?: number;
      __woRejectObs?: MutationObserver;
    };
    const w = window as unknown as W;
    w.__woFlyers = 0;
    w.__woLandFrozen = false;
    w.__woRejects = 0;
    w.__woFlyObs?.disconnect();
    w.__woRejectObs?.disconnect();
    // Closed hours: the basket says data-reject="on" while a rejected item flies in and back out.
    const bk = document.querySelector('[data-testid="wo-basket"]');
    if (bk) {
      w.__woRejectObs = new MutationObserver(() => {
        if (bk.getAttribute("data-reject") === "on") w.__woRejects! += 1;
      });
      w.__woRejectObs.observe(bk, { attributes: true, attributeFilter: ["data-reject"] });
    }
    const isFlyer = (n: Node): n is Element => n instanceof Element && n.getAttribute("data-testid") === "wo-flyer";
    w.__woFlyObs = new MutationObserver((list) => {
      for (const m of list) {
        m.addedNodes.forEach((n) => {
          if (!isFlyer(n)) return;
          w.__woFlyers! += 1;
          // Screenshots: hold the flight at a fixed point of its path.
          if (flightAt != null) {
            const a = n.getAnimations()[0];
            if (a) {
              a.pause();
              a.currentTime = flightAt;
            }
          }
        });
        m.removedNodes.forEach((n) => {
          if (!isFlyer(n) || !landing) return;
          // Hold the basket wobble + badge pop just after the landing.
          window.setTimeout(() => {
            document.querySelectorAll(".wo-basket-circle, .wo-basket-count").forEach((el) =>
              el.getAnimations().forEach((a) => {
                a.pause();
                a.currentTime = 120;
              }),
            );
            w.__woLandFrozen = true;
          }, 90);
        });
      }
    });
    w.__woFlyObs.observe(document.body, { childList: true });
  }, freeze);
}

async function resumeAll(page: Page) {
  await page.evaluate(() => document.getAnimations().forEach((a) => a.playState === "paused" && a.play()));
}

/** The basket corner, a little wider than the button. */
async function basketClip(page: Page) {
  const b = (await page.locator(".wo-basket-wrap").boundingBox())!;
  const vp = page.viewportSize()!;
  const x = Math.max(0, b.x - 120);
  const y = Math.max(0, b.y - 140);
  return { x, y, width: Math.min(vp.width - x, b.width + 240), height: Math.min(vp.height - y, b.height + 180) };
}

async function flyersSeen(page: Page): Promise<number> {
  return page.evaluate(() => (window as unknown as { __woFlyers?: number }).__woFlyers ?? 0);
}

/** Count the recordings the page plays from now on (their lengths, seconds): the bite / closed-pop clips. */
async function watchSounds(page: Page) {
  await page.evaluate(() => {
    const w = window as unknown as { __woPlayed: number[] };
    w.__woPlayed = [];
    const start = AudioBufferSourceNode.prototype.start;
    AudioBufferSourceNode.prototype.start = function (this: AudioBufferSourceNode, ...a: number[]) {
      w.__woPlayed.push(this.buffer?.duration ?? 0);
      return start.apply(this, a as []);
    };
  });
}
async function soundsPlayed(page: Page): Promise<number[]> {
  return page.evaluate(() => (window as unknown as { __woPlayed?: number[] }).__woPlayed ?? []);
}

/** Times the basket went data-reject="on" since watchFlyers() (closed hours: the item bounced off). */
async function rejectsSeen(page: Page): Promise<number> {
  return page.evaluate(() => (window as unknown as { __woRejects?: number }).__woRejects ?? 0);
}

/** A closed-hours screenshot that never fails the test. */
async function closedShotSafe(page: Page, name: string) {
  await page.screenshot({ path: closedShot(name) }).catch(() => {});
}

async function openLanding(page: Page) {
  await page.goto("/");
  await expect(page.locator(".landing-deal").first()).toBeVisible({ timeout: 45_000 });
}

function addButton(page: Page, name: string): Locator {
  return page.getByRole("button", { name: `Add ${name}`, exact: true }).first();
}

async function addToCart(page: Page, name: string) {
  const btn = addButton(page, name);
  await expect(btn).toBeEnabled({ timeout: 15_000 });
  await btn.click();
  // Add turns into − 1 +.
  await expect(page.getByRole("group", { name, exact: true }).first()).toContainText("1");
}

async function openCart(page: Page): Promise<Locator> {
  await basket(page).click();
  const sheet = page.getByRole("dialog", { name: "Your order" });
  await expect(sheet).toBeVisible();
  return sheet;
}

type Details = {
  type: "Pickup" | "Delivery";
  name: string;
  phone: string;
  address?: string;
  note?: string;
};

/** The cart's step 1 (Your basket) → step 2 (Your details). */
async function toDetails(sheet: Locator) {
  await sheet.getByTestId("wo-continue").click();
  await expect(sheet.getByRole("radiogroup", { name: "Pickup or delivery" })).toBeVisible();
}

async function fillDetails(sheet: Locator, d: Details) {
  await toDetails(sheet);
  await sheet.getByRole("radio", { name: d.type, exact: true }).click();
  await expect(sheet.getByRole("radio", { name: d.type, exact: true })).toHaveAttribute("aria-checked", "true");
  // A returning customer sees "Ordering as" (name + number): Change opens the fields.
  const change = sheet.getByTestId("wo-contact-change");
  if (await change.isVisible()) await change.click();
  await sheet.getByLabel("Name", { exact: true }).fill(d.name);
  await sheet.getByLabel("Mobile number", { exact: true }).fill(d.phone);
  if (d.address) await sheet.getByLabel("Delivery address", { exact: true }).fill(d.address);
  if (d.note) await sheet.getByLabel("Note for the restaurant (optional)", { exact: true }).fill(d.note);
}

/** Place order → /orders/<id>; returns the web order id. */
async function placeOrder(page: Page, sheet: Locator): Promise<string> {
  await sheet.getByRole("button", { name: /^Place order/ }).click();
  await page.waitForURL(/\/orders\/[A-Za-z0-9-]{16,40}$/, { timeout: 30_000 });
  const id = decodeURIComponent(new URL(page.url()).pathname.split("/").pop()!);
  await expect(statusChip(page)).toBeVisible({ timeout: 30_000 });
  // The placed order's details (its note too) are not kept as a draft for the next order.
  expect(await page.evaluate(() => sessionStorage.getItem("bravobites.web-draft.v1"))).toBeNull();
  return id;
}

/** A pickup order of SIMPLE through the site (desktop); returns the web order id. */
async function quickOrder(page: Page, d: Details): Promise<string> {
  await openLanding(page);
  await addToCart(page, SIMPLE);
  const sheet = await openCart(page);
  await fillDetails(sheet, d);
  return placeOrder(page, sheet);
}

function statusChip(page: Page): Locator {
  return page.locator(".wo-status-head .wo-status-chip");
}

/* ───────────────────────── POS ───────────────────────── */

/** No printer in tests: local route 404, no counter-Mac helper, browser dialogs accepted. */
async function stubPrinting(page: Page) {
  await page.route("**/api/local-print", (r) => r.fulfill({ status: 404, body: "" }));
  await page.route("http://127.0.0.1:17800/**", (r) => r.abort());
  page.on("dialog", (d) => void d.accept());
}

let posSession: { context: BrowserContext; page: Page; pos: Pos } | null = null;

async function posPage(browser: Browser): Promise<{ page: Page; pos: Pos }> {
  if (posSession && !posSession.page.isClosed()) return posSession;
  const { context, page } = await newSession(browser, "staff");
  await stubPrinting(page);
  const pos = new Pos(page);
  await pos.goto();
  await pos.waitCounterReady();
  posSession = { context, page, pos };
  return posSession;
}

function webOrdersButton(page: Page): Locator {
  return page.getByTestId("web-orders-button");
}

async function openWebOrders(page: Page): Promise<Locator> {
  const dlg = page.getByTestId("web-orders-dialog");
  if (!(await dlg.isVisible())) await webOrdersButton(page).click();
  await expect(dlg).toBeVisible();
  return dlg;
}

async function closeWebOrders(page: Page) {
  const dlg = page.getByTestId("web-orders-dialog");
  if (await dlg.isVisible()) {
    await dlg.locator(".modal-dark-head").getByRole("button", { name: "Close", exact: true }).click();
  }
  await expect(dlg).toBeHidden();
}

/** Web orders → New → the card for `customer` → the confirm dialog. */
async function openWebOrder(page: Page, customer: string): Promise<Locator> {
  const dlg = await openWebOrders(page);
  await dlg.getByRole("tab", { name: /^New/ }).click();
  const card = dlg.locator(".wo-card-main", { hasText: customer });
  await expect(card).toHaveCount(1, { timeout: 30_000 });
  await card.click();
  const confirm = page.getByTestId("web-order-confirm");
  await expect(confirm).toBeVisible();
  return confirm;
}

/** DealEditorSheet (Customise / Custom deal) — its own dialog, over the web order or the sale sheet. */
function dealEditor(page: Page): Locator {
  return page.locator('[role="dialog"][aria-labelledby="deal-editor-title"]');
}

/** A menu tile in the deal editor, by its exact name. */
function editorTile(ed: Locator, name: string): Locator {
  return ed.locator(".pos-deal-tile", { has: ed.page().locator(".pos-deal-tile-name", { hasText: new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`) }) });
}

async function waitSale(id: string, timeout = 60_000): Promise<FsDoc> {
  const path = `orders/web_${id}`;
  let doc: FsDoc | null = null;
  await expect
    .poll(
      async () => {
        doc = await getDoc(path);
        return doc && isTimestamp(doc.data.syncedAtServer) ? "synced" : doc ? "pending" : "missing";
      },
      { timeout, intervals: [500, 1000, 2000] },
    )
    .toBe("synced");
  return doc!;
}

/* ───────────────────────── setup ───────────────────────── */

test.describe("web orders", () => {
  test.beforeAll(async () => {
    const settings = await getDoc("settings/shop");
    savedSettings = Object.fromEntries(SETTINGS_KEYS.map((k) => [k, settings?.data[k] ?? null]));
    const branch = await getDoc(`branches/${BRANCH_ID}`);
    savedBranch = {
      latitude: branch?.data.latitude ?? null,
      longitude: branch?.data.longitude ?? null,
      phone: branch?.data.phone ?? "",
    };
    // The pin first: the public branches list is cached for up to ~2 min.
    const r = await commitAdmin([
      updateWrite(`branches/${BRANCH_ID}`, { ...BRANCH_PIN, phone: BRANCH_PHONE }, { mask: ["latitude", "longitude", "phone"] }),
    ]);
    expect(r.status, r.body).toBe(200);
    await setSettings({
      onlineOrderingEnabled: true,
      onlineOrderFrom: "00:00",
      onlineOrderTo: "00:00",
      freeDeliveryKm: 2,
    });
  });

  test.beforeEach(async () => {
    serialOnly();
  });

  test.afterAll(async () => {
    await posSession?.context.close().catch(() => {});
    posSession = null;
    // Unset fields come back as null; the parser falls back to its defaults then.
    const restore = Object.fromEntries(Object.entries(savedSettings).filter(([, v]) => v !== null));
    const unset = Object.keys(savedSettings).filter((k) => savedSettings[k] === null);
    await commitAdmin([
      updateWrite("settings/shop", restore, { mask: [...Object.keys(restore), ...unset] }),
      updateWrite(`branches/${BRANCH_ID}`, savedBranch, { mask: ["latitude", "longitude", "phone"] }),
    ]);
    await fetchFreshMenu().catch(() => {});
  });

  /* 1 ─────────────────────────────────────────────────────────── */
  test("switched off: no Add buttons, and the API answers off", async ({ browser, request }) => {
    await setSettings({ onlineOrderingEnabled: false });
    try {
      const { context, page } = await customerContext(browser);
      await openLanding(page);
      await expect(page.locator(".landing-deal", { hasText: DEAL })).toBeVisible();
      await expect(page.locator(".wo-add")).toHaveCount(0);
      await expect(basket(page)).toHaveCount(0);
      await context.close();

      const [product] = await queryDocs("products", { name: SIMPLE });
      const res = await request.post("/api/public/web-order", {
        headers: { Origin: BASE_URL, "Content-Type": "application/json" },
        data: {
          requestId: `e2e-off-${Date.now().toString(36)}-aaaa`,
          secret: "x".repeat(40),
          branchId: BRANCH_ID,
          orderType: "pickup",
          name: "Off Test",
          phone: freshPhone(),
          lines: [{ productId: product!.id, qty: 1 }],
          expectedTotal: 400,
          website: "",
        },
      });
      expect(res.status()).toBe(403);
      expect(await res.json()).toMatchObject({ ok: false, code: "off" });
    } finally {
      await setSettings({ onlineOrderingEnabled: true });
    }
  });

  /* 1a ────────────────────────────────────────────────────────── */
  test("abuse limits: one connection gets 4 waiting orders, the 5th is refused (rate); one phone gets 2 waiting, the 3rd is refused; the IP is stored only as a hash", async ({
    request,
  }) => {
    const [product] = await queryDocs("products", { name: SIMPLE });
    const run = Date.now().toString(36);
    const placed: string[] = [];
    const place = (label: string, phone: string, ip: string) => {
      const requestId = `e2e-lim-${run}-${label}`;
      return request
        .post("/api/public/web-order", {
          headers: { Origin: BASE_URL, "Content-Type": "application/json", "x-forwarded-for": ip },
          data: {
            requestId,
            secret: "z".repeat(40),
            branchId: BRANCH_ID,
            orderType: "pickup",
            name: "Limit Test",
            phone,
            lines: [{ productId: product!.id, qty: 1 }],
            expectedTotal: 400,
            website: "",
          },
        })
        .then(async (res) => {
          const body = await res.json();
          if (res.ok()) placed.push(requestId);
          return { status: res.status(), body };
        });
    };
    // A documentation-range address (never a real caller), fresh per run.
    const ip = `203.0.113.${Math.floor(1 + Math.random() * 250)}`;
    try {
      // One connection (think: one bad actor on one Wi-Fi), a new phone each time.
      for (let i = 0; i < 4; i++) {
        const r = await place(`ip${i}`, freshPhone(), ip);
        expect(r.status, JSON.stringify(r.body)).toBe(200);
      }
      const fifth = await place("ip4", freshPhone(), ip);
      expect(fifth.status).toBe(429);
      expect(fifth.body).toMatchObject({ ok: false, code: "rate" });

      const doc = await getDoc(`webOrders/${placed[0]}`);
      expect(doc?.data.ipHash).toMatch(/^[0-9a-f]{32}$/);
      expect(JSON.stringify(doc?.data)).not.toContain("203.0.113");

      // Another connection is not affected — but one phone gets at most 2 waiting.
      const phone = freshPhone();
      const ip2 = `198.51.100.${Math.floor(1 + Math.random() * 250)}`;
      expect((await place("ph0", phone, ip2)).status).toBe(200);
      expect((await place("ph1", phone, `${ip2.replace(/\d+$/, "")}${(Number(ip2.split(".")[3]) % 250) + 1}`)).status).toBe(200);
      const third = await place("ph2", phone, `192.0.2.${Math.floor(1 + Math.random() * 250)}`);
      expect(third.status).toBe(429);
      expect(third.body).toMatchObject({ ok: false, code: "rate" });
    } finally {
      if (placed.length) await commitAdmin(placed.map((id) => deleteWrite(`webOrders/${id}`)));
    }
  });

  /* 1a2 ───────────────────────────────────────────────────────── */
  test("abuse limits from Admin → Landing: the owner sets 1 per phone and turns the connection limit off (0) → the server follows at once", async ({
    browser,
    request,
  }) => {
    const LIMIT_KEYS = ["webOrderIpWaitingMax", "webOrderIpHourMax", "webOrderPhoneWaitingMax"];
    const [product] = await queryDocs("products", { name: SIMPLE });
    const run = Date.now().toString(36);
    const placed: string[] = [];
    const place = async (label: string, phone: string, ip: string) => {
      const requestId = `e2e-lim2-${run}-${label}`;
      const res = await request.post("/api/public/web-order", {
        headers: { Origin: BASE_URL, "Content-Type": "application/json", "x-forwarded-for": ip },
        data: {
          requestId,
          secret: "w".repeat(40),
          branchId: BRANCH_ID,
          orderType: "pickup",
          name: "Limit Admin",
          phone,
          lines: [{ productId: product!.id, qty: 1 }],
          expectedTotal: 400,
          website: "",
        },
      });
      if (res.ok()) placed.push(requestId);
      return { status: res.status(), body: await res.json() };
    };
    const { context, page } = await newSession(browser, "owner");
    try {
      await page.goto("/admin/landing");
      const box = page.getByTestId("wo-admin-limits");
      await expect(box).toBeVisible({ timeout: 30_000 });
      const ipWaiting = box.getByLabel("Waiting per connection");
      const ipHour = box.getByLabel("Per connection per hour");
      const perPhone = box.getByLabel("Waiting per phone number");
      // Old settings docs (no fields yet) show today's defaults.
      await expect(ipWaiting).toHaveValue("4");
      await expect(ipHour).toHaveValue("12");
      await expect(perPhone).toHaveValue("2");

      await ipWaiting.fill("0");
      await expect(box).toContainText("No limit.");
      await ipHour.fill("0");
      await perPhone.fill("1");
      await box.evaluate((el) => el.scrollIntoView({ block: "center" }));
      await page.screenshot({ path: shot("0-admin-order-limits") });
      await page.getByRole("button", { name: "Save", exact: true }).click();
      await expect(page.getByText("Settings saved")).toBeVisible({ timeout: 30_000 });
      const saved = (await getDoc("settings/shop"))?.data;
      expect(saved).toMatchObject({ webOrderIpWaitingMax: 0, webOrderIpHourMax: 0, webOrderPhoneWaitingMax: 1 });

      // Connection limit off: one connection places 5 waiting orders (default would stop at 4).
      const ip = `203.0.113.${Math.floor(1 + Math.random() * 250)}`;
      for (let i = 0; i < 5; i++) {
        const r = await place(`ip${i}`, freshPhone(), ip);
        expect(r.status, JSON.stringify(r.body)).toBe(200);
      }
      // 1 per phone: the 2nd waiting order for the same number is refused.
      const phone = freshPhone();
      expect((await place("ph0", phone, `198.51.100.${Math.floor(1 + Math.random() * 250)}`)).status).toBe(200);
      const second = await place("ph1", phone, `192.0.2.${Math.floor(1 + Math.random() * 250)}`);
      expect(second.status).toBe(429);
      expect(second.body).toMatchObject({ ok: false, code: "rate" });
    } finally {
      await context.close().catch(() => {});
      // Back to "not set" (= the defaults) for the rest of the suite.
      await commitAdmin([updateWrite("settings/shop", {}, { mask: LIMIT_KEYS })]);
      if (placed.length) await commitAdmin(placed.map((id) => deleteWrite(`webOrders/${id}`)));
    }
  });

  /* 1b ────────────────────────────────────────────────────────── */
  test("floating basket: count 1 → 2, a photo flies in and is removed; menu + checkout show the pickup place", async ({
    browser,
  }) => {
    test.setTimeout(240_000);
    for (const view of ["mobile", "desktop"] as const) {
      const { context, page } = await customerContext(browser, view === "mobile" ? { mobile: true } : { width: 1440 });
      await openLanding(page);
      const b = basket(page);
      await expect(b).toBeVisible();
      await expect(b).toHaveAttribute("data-count", "0");
      await expect(page.getByTestId("wo-basket-count")).toHaveCount(0);
      await expect(page.getByTestId("wo-basket-total")).toHaveCount(0);
      // Empty, it is a bucket in the corner on phones too (the first Add flies into it).
      expect((await b.boundingBox())!.width).toBeLessThan(100);
      await page.waitForTimeout(500); // the basket's entrance
      await page.screenshot({ path: basketShot(`${view}-1-landing-empty`) });

      // The menu says where pickup / delivery is from, with directions.
      const menuPlace = page.getByTestId("wo-menu-place");
      await expect(menuPlace).toBeVisible();
      await expect(page.getByTestId("wo-menu-place-maps")).toHaveAttribute("href", /google\.com\/maps/);
      await menuPlace.scrollIntoViewIfNeeded();
      await page.evaluate(() => window.scrollBy(0, -80));
      await page.waitForTimeout(1_200); // the menu's reveal
      await page.screenshot({ path: basketShot(`${view}-5-menu-pickup-line`) });

      // Sounds: count what plays (the bite recording is a ~0.57 s buffer).
      await watchSounds(page);
      // The first tap fetches the bite recording.
      const biteFile = page.waitForResponse((r) => r.url().endsWith("/sounds/bite.m4a") && r.ok(), { timeout: 15_000 });

      // 1st Add: one flying copy, held mid-flight for the screenshot.
      const add1 = addButton(page, SIMPLE);
      await add1.scrollIntoViewIfNeeded();
      await watchFlyers(page, { flightAt: 250 });
      await add1.click();
      await biteFile;
      await expect.poll(() => flyersSeen(page), { timeout: 3_000, intervals: [20] }).toBe(1);
      // (Held at 250 ms; the basket's own safety timer drops it after ~1.2 s.)
      await page.screenshot({ path: basketShot(`${view}-3-mid-flight`) });
      // A second, later frame of the same flight (further along the arc).
      await page.evaluate(() =>
        document.querySelectorAll('[data-testid="wo-flyer"]').forEach((el) =>
          el.getAnimations().forEach((a) => {
            a.currentTime = 430;
          }),
        ),
      );
      await page.screenshot({ path: basketShot(`${view}-3b-mid-flight-later`) });
      // The badge waits for the landing (count 0 → no badge yet).
      await expect(b).toHaveAttribute("data-count", "1");
      await resumeAll(page);
      await expect(page.getByTestId("wo-flyer")).toHaveCount(0, { timeout: 2_000 });
      await expect(page.getByTestId("wo-basket-count")).toHaveText("1");
      await expect(page.getByTestId("wo-basket-live")).toHaveText(/1 item/);

      // 2nd Add: lands, the basket wobbles and the badge pops 1 → 2.
      await watchFlyers(page, { landing: true });
      await addButton(page, DEAL).click();
      await expect.poll(() => flyersSeen(page), { timeout: 3_000, intervals: [20] }).toBe(1);
      await expect(page.getByTestId("wo-basket-count")).toHaveText("1"); // still in the air
      await expect
        .poll(() => page.evaluate(() => (window as unknown as { __woLandFrozen?: boolean }).__woLandFrozen), {
          timeout: 3_000,
          intervals: [20],
        })
        .toBe(true);
      await expect(page.getByTestId("wo-basket-count")).toHaveText("2");
      // By the 2nd landing the bite recording is loaded: it played (not the made-up crunch).
      await expect
        .poll(async () => (await soundsPlayed(page)).some((d) => d > 0.5 && d < 0.65), { timeout: 3_000 })
        .toBe(true);
      await page.screenshot({ path: basketShot(`${view}-4-landed-bounce`) });
      await page.screenshot({ path: basketShot(`${view}-4b-landed-bounce-zoom`), clip: await basketClip(page) });
      await resumeAll(page);
      await page.waitForTimeout(1_300);
      await expect(page.getByTestId("wo-flyer")).toHaveCount(0);
      expect(await flyersSeen(page)).toBe(1);
      await expect(b).toHaveAttribute("aria-label", "Basket, 2 items");
      await expect(page.getByTestId("wo-basket-total")).toContainText("980");
      // Every screen keeps the bucket with its price tag (phones too: the Add flies into it).
      expect((await b.boundingBox())!.width).toBeLessThan(100);
      await expect(page.getByTestId("wo-basket-total")).toBeVisible();
      await page.screenshot({ path: basketShot(`${view}-2-landing-2-items-menu`) });
      await page.evaluate(() => window.scrollTo(0, 0));
      await page.waitForTimeout(300);
      await page.screenshot({ path: basketShot(`${view}-2-landing-2-items-hero`) });

      // Checkout → Pickup shows the branch, its address and a Google Maps link.
      const sheet = await openCart(page);
      await toDetails(sheet);
      await sheet.getByRole("radio", { name: "Pickup", exact: true }).click();
      const place = sheet.getByTestId("wo-pickup-place");
      await expect(place).toBeVisible();
      await expect(place).toContainText("Pick up from");
      await expect(sheet.getByTestId("wo-pickup-place-maps")).toHaveAttribute("href", /google\.com\/maps/);
      await place.scrollIntoViewIfNeeded();
      await page.screenshot({ path: basketShot(`${view}-6-checkout-pickup`) });
      // Delivery hides it.
      await sheet.getByRole("radio", { name: "Delivery", exact: true }).click();
      await expect(sheet.getByTestId("wo-pickup-place")).toHaveCount(0);
      // Back to the basket (step 1): Clear all lives there.
      await sheet.getByTestId("wo-back").click();

      // Clear all: Keep leaves the basket as it was; Yes, clear empties it.
      await sheet.getByTestId("wo-clear-all").click();
      await expect(sheet.getByTestId("wo-clear-confirm")).toBeVisible();
      await expect(sheet.getByTestId("wo-clear-no")).toBeFocused();
      await sheet.getByTestId("wo-clear-no").click();
      await expect(sheet.getByTestId("wo-clear-confirm")).toHaveCount(0);
      await expect(sheet.getByTestId("wo-clear-all")).toBeFocused();
      await expect(b).toHaveAttribute("data-count", "2");
      await sheet.getByTestId("wo-clear-all").click();
      await sheet.getByTestId("wo-clear-yes").click();
      await expect(sheet.getByTestId("wo-basket-empty")).toBeVisible();
      await expect(sheet.getByTestId("wo-clear-all")).toHaveCount(0);
      await expect(sheet.getByRole("button", { name: /See the menu/ })).toBeFocused();
      await expect(b).toHaveAttribute("data-count", "0");
      await expect(page.getByTestId("wo-basket-count")).toHaveCount(0);
      await expect(page.getByTestId("wo-basket-total")).toHaveCount(0);
      await context.close();
    }
  });

  /* 1c ────────────────────────────────────────────────────────── */
  test("floating basket: reduced motion → no flight, the count still goes up; Urdu mirrors it", async ({
    browser,
  }) => {
    test.setTimeout(180_000);
    {
      const { context, page } = await customerContext(browser, { mobile: true });
      await page.emulateMedia({ reducedMotion: "reduce" });
      await openLanding(page);
      await watchFlyers(page);
      await addToCart(page, SIMPLE);
      await expect(page.getByTestId("wo-basket-count")).toHaveText("1");
      await addToCart(page, DEAL);
      await expect(page.getByTestId("wo-basket-count")).toHaveText("2");
      await page.waitForTimeout(1_000);
      expect(await flyersSeen(page)).toBe(0);
      await expect(page.getByTestId("wo-flyer")).toHaveCount(0);
      await context.close();
    }
    {
      // A size: the sheet covers the card, so it flies from the tapped row into
      // the basket, which sits above the sheet (beside a shortened Done button).
      const { context, page } = await customerContext(browser, { mobile: true });
      await openLanding(page);
      const sized = page.getByRole("button", { name: "Add Sajji with Rice · Choose size", exact: true }).first();
      await sized.scrollIntoViewIfNeeded();
      await sized.click();
      const sizeSheet = page.locator(".wo-size-sheet");
      await expect(sizeSheet).toBeVisible();
      await expect(page.locator(".wo-basket-wrap")).toHaveClass(/is-raised/);
      await watchFlyers(page, { flightAt: 250 });
      await sizeSheet.locator(".wo-size-row .wo-add").first().click();
      await expect.poll(() => flyersSeen(page), { timeout: 3_000, intervals: [20] }).toBe(1);
      await page.screenshot({ path: basketShot("mobile-3b-mid-flight-size-sheet") });
      await resumeAll(page);
      await expect(page.getByTestId("wo-flyer")).toHaveCount(0, { timeout: 2_000 });
      await expect(page.getByTestId("wo-basket-count")).toHaveText("1");
      // The basket is on top (a tap there reaches it) and clear of the Done button.
      const bBox = (await basket(page).locator(".wo-basket-circle").boundingBox())!;
      const onTop = await page.evaluate(
        ({ x, y }) => Boolean(document.elementFromPoint(x, y)?.closest('[data-testid="wo-basket"]')),
        { x: bBox.x + bBox.width / 2, y: bBox.y + bBox.height / 2 },
      );
      expect(onTop).toBe(true);
      const done = (await sizeSheet.getByRole("button", { name: "Done", exact: true }).boundingBox())!;
      const overlaps =
        done.x < bBox.x + bBox.width && bBox.x < done.x + done.width && done.y < bBox.y + bBox.height && bBox.y < done.y + done.height;
      expect(overlaps).toBe(false);
      await page.screenshot({ path: basketShot("mobile-3c-size-sheet-landed") });
      // Tapping the basket there closes the size sheet and opens the cart.
      await basket(page).click();
      await expect(page.getByRole("dialog", { name: "Your order" })).toBeVisible();
      await expect(sizeSheet).toHaveCount(0);
      await context.close();
    }
    for (const view of ["mobile", "desktop"] as const) {
      const { context, page } = await customerContext(
        browser,
        view === "mobile" ? { mobile: true, locale: "ur" } : { width: 1440, locale: "ur" },
      );
      await openLanding(page);
      await expect(page.locator("html")).toHaveAttribute("dir", "rtl");
      // (The first Add on the menu opens a size sheet: use a simple item.)
      const add = page.getByRole("button", { name: `${SIMPLE} شامل کریں`, exact: true }).first();
      await add.scrollIntoViewIfNeeded();
      await add.click();
      await expect(page.getByTestId("wo-basket-count")).toHaveText("1", { timeout: 5_000 });
      await page.waitForTimeout(800);
      const box = (await basket(page).boundingBox())!;
      const vw = page.viewportSize()!.width;
      // Every screen: the bucket, in the bottom-left corner (mirrored).
      expect(box.x + box.width / 2).toBeLessThan(vw / 2);
      await page.screenshot({ path: basketShot(`${view}-7-urdu-rtl-menu`) });
      await page.evaluate(() => window.scrollTo(0, 0));
      await page.waitForTimeout(300);
      await page.screenshot({ path: basketShot(`${view}-7-urdu-rtl-hero`) });
      await context.close();
    }
  });

  /* 2–4 ───────────────────────────────────────────────────────── */
  test("order on the phone → POS confirms (one sale, stock once) → Confirmed → Ready", async ({ browser }) => {
    test.setTimeout(300_000);
    const owner = await ownerToken();
    const [simple] = await queryDocs("products", { name: SIMPLE });
    expect(simple, `${SIMPLE} is in the seeded menu`).toBeTruthy();

    // Stock row for the simple item: the sale must take exactly one, once.
    const invPath = `inventory/${tag("wo-inv")}`;
    const seeded = await commitAdmin([
      updateWrite(
        invPath,
        {
          branchId: BRANCH_ID,
          productId: simple!.id,
          productName: SIMPLE,
          currentStock: 10,
          lowStockThreshold: 2,
          unit: "pcs",
          lastUpdated: new Date().toISOString(),
          createdBy: owner.uid,
          createdByName: "E2E Owner",
          createdAt: new Date().toISOString(),
        },
        { serverTime: ["lastUpdatedServer"], exists: false },
      ),
    ]);
    expect(seeded.status, seeded.body).toBe(200);

    const name = freshName("Web Ali");
    const phone = freshPhone();
    const cleanup: string[] = [invPath];

    try {
      // ── 2. The customer, on a phone ──
      const { context: cust, page } = await customerContext(browser, { mobile: true });
      await openLanding(page);
      await expect(basket(page)).toHaveAttribute("data-count", "0");
      await expect(page.getByTestId("wo-basket-count")).toHaveCount(0);
      await addToCart(page, SIMPLE);
      await expect(page.getByTestId("wo-basket-count")).toHaveText("1");
      await addToCart(page, DEAL);
      await expect(page.getByTestId("wo-basket-count")).toHaveText("2");
      await expect(basket(page)).toHaveAttribute("aria-label", "Basket, 2 items");
      await expect(page.getByTestId("wo-basket-total")).toContainText("980");
      await page.screenshot({ path: shot("1-landing-basket") });

      const sheet = await openCart(page);
      await sheet.getByTestId("wo-add-choices").click();
      await sheet.getByLabel("Note for this deal (optional)").fill("No mayo, extra spicy");
      await fillDetails(sheet, { type: "Pickup", name, phone, note: "Extra ketchup" });
      // Pickup: where to collect it, with a Google Maps link.
      const place = sheet.getByTestId("wo-pickup-place");
      await expect(place).toBeVisible();
      await expect(place).toContainText("Pick up from");
      await expect(sheet.getByTestId("wo-pickup-place-maps")).toHaveAttribute("href", /google\.com\/maps/);
      await expect(sheet.getByTestId("wo-pickup-place-maps")).toHaveAttribute("target", "_blank");
      await expect(sheet.getByRole("button", { name: /^Place order/ })).toContainText("980");
      await page.locator(".wo-sheet-body").evaluate((el) => el.scrollTo(0, 0));
      await page.screenshot({ path: shot("2-checkout-sheet") });
      const id = await placeOrder(page, sheet);
      await expect(statusChip(page)).toHaveText("Waiting");
      await expect(page.locator(".wo-status-head")).toContainText("Waiting for the restaurant");
      // The status page of a pickup order says where to collect it.
      await expect(page.getByTestId("wo-status-place")).toBeVisible();
      await expect(page.getByTestId("wo-status-place-maps")).toHaveAttribute("href", /google\.com\/maps/);
      await page.screenshot({ path: shot("3-status-waiting") });

      const web = await getDoc(`webOrders/${id}`);
      expect(web?.data).toMatchObject({
        status: "new",
        orderType: "pickup",
        customerName: name,
        customerPhone: phone,
        note: "Extra ketchup",
        total: 980,
        branchId: BRANCH_ID,
      });
      expect(web?.data.secretHash).toMatch(/^[0-9a-f]{64}$/);
      expect(JSON.stringify(web?.data.lines)).toContain("No mayo, extra spicy");

      // ── 3. The counter ──
      const { page: posP, pos } = await posPage(browser);
      await expect(posP.getByTestId("web-orders-banner")).toContainText("1 new web order", { timeout: 30_000 });
      await expect(webOrdersButton(posP).locator("span.rounded-full")).toHaveText("1");
      await expect(posP).toHaveTitle(/^\(1\) /);
      await posP.screenshot({ path: shot("5-pos-banner"), clip: { x: 0, y: 0, width: 1440, height: 260 } });

      const dlg = await openWebOrder(posP, name);
      await expect(dlg).toContainText("NEW customer — call to confirm");
      await expect(dlg).toContainText("Extra ketchup");
      await expect(dlg.getByTestId("wo-payment-pending")).toHaveAttribute("aria-checked", "true");
      const confirmBtn = dlg.getByTestId("wo-confirm");
      await expect(confirmBtn).toBeDisabled(); // ready time first
      await dlg.getByRole("button", { name: "20 min", exact: true }).click();
      await expect(confirmBtn).toBeEnabled();
      await posP.waitForTimeout(400); // let the button colours finish their transition
      await posP.screenshot({ path: shot("4-pos-confirm-dialog") });
      // A web pickup prints as PICKUP (ordered ahead), never as a walk-in Takeaway.
      const receipt = dlg.frameLocator("iframe").locator(".receipt").first();
      await expect(receipt.locator(".type")).toHaveText("PICKUP", { useInnerText: true });
      await expect(receipt).not.toContainText("Takeaway");
      await dlg.locator("iframe").first().screenshot({ path: shot("4b-pos-confirm-pickup-receipt") });
      // A double click must still make one sale.
      await confirmBtn.dblclick();
      await expect(dlg).toBeHidden({ timeout: 30_000 });

      const sale = await waitSale(id);
      cleanup.push(`stockMovements/web_${id}__${simple!.id}`);
      expect(sale.data).toMatchObject({
        orderType: "pickup",
        customerName: name,
        customerKey: phone,
        total: 980,
        paymentMethod: "cash",
        paymentStatus: "pending",
        branchId: BRANCH_ID,
      });
      const items = sale.data.items as Json[];
      expect(items).toHaveLength(2);
      expect(String(items[0]!.note ?? "")).toContain("Web note: Extra ketchup");
      expect(JSON.stringify(items)).toContain("No mayo, extra spicy");
      expect(await queryDocs("orders", { customerName: name })).toHaveLength(1);
      expect(await queryDocs("orders", { customerKey: phone })).toHaveLength(1);

      const handled = await getDoc(`webOrders/${id}`);
      expect(handled?.data).toMatchObject({ status: "confirmed", orderId: `web_${id}`, readyInMin: 20 });
      expect(isTimestamp(handled?.data.handledAt)).toBe(true);

      // Stock: 10 − 1, once (fixed movement id).
      await expect.poll(async () => (await getDoc(invPath))?.data.currentStock, { timeout: 45_000 }).toBe(9);
      expect((await getDoc(`stockMovements/web_${id}__${simple!.id}`))?.data).toMatchObject({
        movementType: "sale",
        quantity: 1,
        previousStock: 10,
        newStock: 9,
      });

      // The alert is gone once nothing waits.
      await expect(posP.getByTestId("web-orders-banner")).toBeHidden();
      await expect(posP).not.toHaveTitle(/^\(\d+\) /);

      // ── 4. The customer's page follows: Confirmed + number + ready time ──
      await expect(statusChip(page)).toHaveText("Confirmed", { timeout: 45_000 });
      await expect(async () => {
        await page.reload();
        await expect(page.locator(".wo-order-no")).toHaveText(`Order #${sale.data.orderNumber}`, { timeout: 5_000 });
      }).toPass({ timeout: 60_000, intervals: [2_000, 4_000] });
      await expect(page.locator(".wo-status-head")).toContainText(/Ready around \d{1,2}:\d{2} [AP]M/);
      // Confirmed: the chef cooks the order, our logo on his jacket.
      const chef = page.getByTestId("wo-chef");
      await expect(chef).toBeVisible();
      await expect(chef).toHaveAttribute("aria-label", "Our chef is cooking your order");
      await expect
        .poll(() => chef.locator("img.wo-chef-logo").evaluate((img: HTMLImageElement) => img.naturalWidth))
        .toBeGreaterThan(0);
      await expect(page.getByTestId("wo-rider")).toHaveCount(0);
      await page.screenshot({ path: shot("3b-status-confirmed"), fullPage: true });
      // Sold as sent (the web note rides on line 1): no "updated" note for the customer.
      await expect(page.getByTestId("wo-updated-note")).toHaveCount(0);
      await expect(page.locator(".wo-bill-lines")).not.toContainText("Web note");

      // Ready from the POS (Today tab).
      const list = await openWebOrders(posP);
      await list.getByRole("tab", { name: /^Today/ }).click();
      const todayCard = list.locator(".wo-card", { hasText: name });
      await expect(todayCard).toContainText("Confirmed");
      await todayCard.getByRole("button", { name: "Ready", exact: true }).click();
      await expect(todayCard.getByTestId("wo-state-chip")).toHaveText("Ready");
      // Next step for a pickup: Picked up (Ready is gone).
      await expect(todayCard.getByTestId("wo-step-done")).toHaveText("Picked up");
      await expect(todayCard.getByTestId("wo-step-ready")).toHaveCount(0);
      await closeWebOrders(posP);
      await expect
        .poll(async () => (await getDoc(`webOrders/${id}`))?.data.fulfilment, { timeout: 30_000 })
        .toBe("ready");

      await expect(async () => {
        await page.reload();
        await expect(statusChip(page)).toHaveText("Ready for pickup", { timeout: 5_000 });
      }).toPass({ timeout: 60_000, intervals: [2_000, 4_000] });
      // Cooked: the chef is gone.
      await expect(page.getByTestId("wo-chef")).toHaveCount(0);
      await cust.close();
    } finally {
      await commitAdmin(cleanup.map(deleteWrite));
    }
  });

  /* 5 ─────────────────────────────────────────────────────────── */
  test("cancel (Busy) in the POS → the customer sees Cancelled, no sale", async ({ browser }) => {
    test.setTimeout(180_000);
    const name = freshName("Web Busy");
    const { context: cust, page } = await customerContext(browser);
    const id = await quickOrder(page, { type: "Pickup", name, phone: freshPhone() });

    const { page: posP } = await posPage(browser);
    await expect(posP.getByTestId("web-orders-banner")).toBeVisible({ timeout: 30_000 });
    const dlg = await openWebOrder(posP, name);
    await dlg.getByRole("button", { name: "Cancel order", exact: true }).click();
    await dlg.getByRole("button", { name: "Busy", exact: true }).click();
    await expect(dlg).toBeHidden({ timeout: 20_000 });
    await closeWebOrders(posP);

    await expect.poll(async () => (await getDoc(`webOrders/${id}`))?.data.status, { timeout: 20_000 }).toBe("cancelled");
    expect((await getDoc(`webOrders/${id}`))?.data.cancelReason).toBe("busy");

    await expect(statusChip(page)).toHaveText("Cancelled", { timeout: 45_000 });
    await expect(page.locator(".wo-status-end")).toContainText("We're too busy right now.");
    expect(await getDoc(`orders/web_${id}`)).toBeNull();
    expect(await queryDocs("orders", { customerName: name })).toHaveLength(0);
    await cust.close();
  });

  /* 6 ─────────────────────────────────────────────────────────── */
  test("delivery: the address is typed (no location), the free-delivery rule shows; rider collects → sale delivery 0", async ({ browser }) => {
    test.setTimeout(300_000);
    const name = freshName("Web Dlv");
    const phone = freshPhone();
    const { context: cust, page } = await customerContext(browser);
    await openLanding(page);
    await addToCart(page, SIMPLE);
    const sheet = await openCart(page);
    await toDetails(sheet);
    await sheet.getByRole("radio", { name: "Delivery", exact: true }).click();
    // Place order with nothing typed: every field to fix turns red at once (not one per tap),
    // an empty name just asks for it, and focus lands on the first one (the address).
    await sheet.getByRole("button", { name: /^Place order/ }).click();
    await expect(sheet.getByTestId("wo-submit-error")).toHaveText("Please fix the fields marked in red.");
    for (const label of ["Delivery address", "Name", "Mobile number"]) {
      await expect(sheet.getByLabel(label, { exact: true })).toHaveAttribute("aria-invalid", "true");
    }
    await expect(sheet.getByLabel("Name", { exact: true })).toHaveAccessibleDescription("Please enter your name.");
    await expect(sheet.getByLabel("Delivery address", { exact: true })).toBeFocused();
    await expect(sheet.locator(".wo-cta-note")).toHaveCount(0);
    await sheet.getByLabel("Delivery address", { exact: true }).fill("House 12, Street 4, G-11");
    await sheet.getByLabel("Name", { exact: true }).fill(name);
    // Only the field still empty stays red.
    await expect(sheet.getByLabel("Name", { exact: true })).not.toHaveAttribute("aria-invalid", "true");
    await expect(sheet.getByLabel("Mobile number", { exact: true })).toHaveAttribute("aria-invalid", "true");
    await sheet.getByLabel("Mobile number", { exact: true }).fill(phone);
    // No location button: the customer writes the address; the rule is one line under it.
    await expect(sheet.getByRole("button", { name: /location/i })).toHaveCount(0);
    await expect(sheet.getByTestId("wo-free-within")).toHaveText(
      "Free delivery within 2 km of the restaurant. Further than 2 km, you pay the rider (Bykea) fare.",
    );
    // The total isn't final beyond the free km; the Payment choice sits under the bill.
    await expect(sheet.getByTestId("wo-delivery-charge")).toHaveText("Free within 2 km · further: confirmed by the restaurant");
    await expect(sheet.locator(".wo-totals .wo-total-row dt")).toHaveText("Total (before delivery)");
    // Cash unless they choose otherwise: no account number in the way.
    await expect(sheet.getByRole("radio", { name: "Cash", exact: true })).toHaveAttribute("aria-checked", "true");
    await expect(sheet.getByTestId("wo-pay")).toContainText("Pay cash when your order arrives.");
    await expect(sheet.getByTestId("wo-pay-account")).toHaveCount(0);
    const id = await placeOrder(page, sheet);
    // Changed their mind: the account is one tap away under the bill.
    const cash = page.getByTestId("wo-pay-cash");
    await expect(cash).toContainText("Cash on delivery");
    await expect(page.getByTestId("wo-pay-due")).toHaveCount(0);
    await cash.getByRole("button", { name: "Pay with EasyPaisa" }).click();
    await expect(cash.getByTestId("wo-pay-account")).toContainText("0320 3600842");

    const web = await getDoc(`webOrders/${id}`);
    expect(web?.data).toMatchObject({ orderType: "delivery", deliveryAddress: "House 12, Street 4, G-11" });
    expect(web?.data.location).toBeUndefined();
    expect(web?.data.distanceKm).toBeUndefined();

    const { page: posP } = await posPage(browser);
    const dlg = await openWebOrder(posP, name);
    // Where it goes is on the order itself, not only on the slip.
    await expect(dlg.getByTestId("wo-deliver-to")).toContainText("Delivery address");
    await expect(dlg.getByTestId("wo-edit-address")).toHaveValue("House 12, Street 4, G-11");
    // Ready in → Other: a long time, in hours (5 min – 12 hours).
    await dlg.getByRole("button", { name: "30 min", exact: true }).click();
    await expect(dlg.getByTestId("wo-ready-preview")).toContainText(/Ready around \d{1,2}:\d{2} [AP]M/);
    await dlg.getByTestId("wo-ready-other").click();
    await expect(dlg.getByRole("button", { name: "30 min", exact: true })).toHaveAttribute("aria-pressed", "false");
    const readyNum = dlg.getByTestId("wo-ready-num");
    await expect(readyNum).toHaveValue("30"); // starts from the chip that was on
    await readyNum.fill("13");
    await dlg.getByTestId("wo-ready-unit-h").click();
    await expect(dlg.getByTestId("wo-ready-range")).toBeVisible(); // 13 hours: too long
    await expect(dlg.getByTestId("wo-confirm")).toBeDisabled();
    await readyNum.fill("2");
    await expect(dlg.getByTestId("wo-ready-range")).toHaveCount(0);
    await expect(dlg.getByTestId("wo-ready-preview")).toContainText(/2 hr · Ready around \d{1,2}:\d{2} [AP]M/);
    await dlg.getByText("Customer pays the rider (Bykea)").click();
    await dlg.getByTestId("wo-confirm").click();
    await expect(dlg).toBeHidden({ timeout: 30_000 });
    await closeWebOrders(posP);

    const sale = await waitSale(id);
    expect(sale.data).toMatchObject({
      orderType: "delivery",
      customerName: name,
      deliveryAddress: "House 12, Street 4, G-11",
      total: 400,
      paymentStatus: "pending",
    });
    expect(Number(sale.data.deliveryCharges ?? 0)).toBe(0);
    expect((await getDoc(`webOrders/${id}`))?.data).toMatchObject({
      status: "confirmed",
      deliveryPay: "rider",
      confirmedDeliveryCharges: 0,
      readyInMin: 120,
    });
    await expect(statusChip(page)).toHaveText("Confirmed", { timeout: 45_000 });
    await expect(page.locator(".wo-totals")).toContainText("Pay delivery to the rider");
    // Two hours to go: the clock time and "in about 2 hr".
    await expect(page.locator(".wo-status-head")).toContainText(/Ready around \d{1,2}:\d{2} [AP]M/);
    await expect(page.locator(".wo-status-head")).toContainText(/in about (2 hr|1 hr 5[05] min)/);
    await cust.close();
  });

  /* 6a ────────────────────────────────────────────────────────── */
  test("the customer changes the address until Confirm; the counter sees it at once, can fix address and type itself, and never sells the old one", async ({
    browser,
  }) => {
    test.setTimeout(240_000);
    const name = freshName("Web Addr");
    const phone = freshPhone();
    const { context: cust, page } = await customerContext(browser);
    await openLanding(page);
    await addToCart(page, SIMPLE);
    const sheet = await openCart(page);
    await fillDetails(sheet, { type: "Delivery", name, phone, address: "House 12, Street 4, G-11" });
    const id = await placeOrder(page, sheet);

    const place = page.getByTestId("wo-deliver-to");
    const change = async (to: string) => {
      await place.getByTestId("wo-addr-change").click();
      await place.getByTestId("wo-addr-field").fill(to);
      await place.getByTestId("wo-addr-save").click();
    };
    await expect(place).toContainText("House 12, Street 4, G-11");
    await change("abc");
    await expect(place.getByRole("alert")).toHaveText("Please write your full delivery address.");
    await place.getByTestId("wo-addr-field").fill("مکان نمبر 5 گلی 6");
    await place.getByTestId("wo-addr-save").click();
    await expect(place.getByRole("alert")).toContainText("English letters");
    await page.screenshot({ path: shot("addr-1-customer-form") });
    await place.getByTestId("wo-addr-field").fill("House 99, Street 7, F-10");
    await place.getByTestId("wo-addr-save").click();
    await expect(place).toContainText("House 99, Street 7, F-10");
    await expect(place).toContainText("Address updated.");
    expect((await getDoc(`webOrders/${id}`))?.data).toMatchObject({ status: "new", deliveryAddress: "House 99, Street 7, F-10" });

    // The counter: told on the list and the order; the field holds the new address, no "Edit order" needed.
    const { page: posP } = await posPage(browser);
    const list = await openWebOrders(posP);
    // Opened before the order had loaded, the list starts on Today.
    await list.getByRole("tab", { name: /^New/ }).click();
    await expect(list.locator(".wo-card", { hasText: name }).getByTestId("wo-card-address-changed")).toBeVisible({ timeout: 30_000 });
    await closeWebOrders(posP);
    const dlg = await openWebOrder(posP, name);
    const field = dlg.getByTestId("wo-edit-address");
    await expect(field).toHaveValue("House 99, Street 7, F-10");
    await expect(dlg.getByTestId("wo-address-changed")).toContainText("Customer changed the address");

    // Changed again while the counter has an edit open: an untouched address follows.
    await dlg.getByTestId("wo-edit-discount-fixed").click();
    await dlg.getByTestId("wo-edit-discount").fill("10");
    await expect(dlg.getByTestId("wo-edited-chip")).toBeVisible();
    await change("House 50, Street 1, E-7");
    await expect(field).toHaveValue("House 50, Street 1, E-7", { timeout: 15_000 });

    // The counter's own text stays; the customer's newer one is offered beside it.
    await field.fill("House 50, Street 1, E-7, upper floor");
    await change("House 51, Street 1, E-7");
    await expect(dlg.getByTestId("wo-deliver-to")).toContainText("House 51, Street 1, E-7", { timeout: 15_000 });
    await expect(field).toHaveValue("House 50, Street 1, E-7, upper floor");
    await posP.screenshot({ path: shot("addr-2-pos") });
    await dlg.getByTestId("wo-address-use").click();
    await expect(field).toHaveValue("House 51, Street 1, E-7");

    // Pickup | Delivery is right there too; back to delivery keeps the address.
    await dlg.getByTestId("wo-edit-type-pickup").click();
    await expect(field).toHaveCount(0);
    await dlg.getByTestId("wo-edit-type-delivery").click();
    await expect(field).toHaveValue("House 51, Street 1, E-7");

    await dlg.getByRole("button", { name: "20 min", exact: true }).click();
    await dlg.getByTestId("wo-confirm").click();
    await expect(dlg).toBeHidden({ timeout: 30_000 });
    await closeWebOrders(posP);
    expect((await waitSale(id)).data).toMatchObject({ orderType: "delivery", deliveryAddress: "House 51, Street 1, E-7" });

    // Confirmed: no Change any more (and the server refuses a page still open on it).
    await expect(async () => {
      await page.reload();
      await expect(page.getByTestId("wo-status-eta")).toContainText(/Ready around/, { timeout: 5_000 });
    }).toPass({ timeout: 60_000 });
    await expect(place).toContainText("House 51, Street 1, E-7");
    await expect(place.getByTestId("wo-addr-change")).toHaveCount(0);
    const secret = await page.evaluate((oid) => {
      for (let i = 0; i < localStorage.length; i++) {
        const m = new RegExp(`"id":"${oid}","secret":"([^"]+)"`).exec(localStorage.getItem(localStorage.key(i)!) ?? "");
        if (m) return m[1]!;
      }
      return "";
    }, id);
    const late = await page.evaluate(
      async (body) =>
        (
          await fetch("/api/public/web-order/address", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
          })
        ).status,
      { id, secret, address: "House 1, Street 1" },
    );
    expect(late).toBe(409);
    expect((await getDoc(`webOrders/${id}`))?.data?.deliveryAddress).toBe("House 51, Street 1, E-7");

    // The next order: the counter writes another address before Confirm. The customer list leads with
    // what was sold; the one before stays as history, the replaced one was never delivered to.
    await expect.poll(async () => (await getDoc(`customers/${phone}`))?.data.addresses, { timeout: 60_000 }).toEqual([
      "House 51, Street 1, E-7",
    ]);
    await openLanding(page);
    await addToCart(page, SIMPLE);
    const again = await openCart(page);
    await fillDetails(again, { type: "Delivery", name, phone, address: "Shop 3, Markaz, F-8" });
    const id2 = await placeOrder(page, again);
    const dlg2 = await openWebOrder(posP, name);
    await dlg2.getByTestId("wo-edit-address").fill("Shop 5, Markaz, F-8");
    await dlg2.getByRole("button", { name: "20 min", exact: true }).click();
    await dlg2.getByTestId("wo-confirm").click();
    await expect(dlg2).toBeHidden({ timeout: 30_000 });
    await closeWebOrders(posP);
    expect((await waitSale(id2)).data.deliveryAddress).toBe("Shop 5, Markaz, F-8");
    await expect.poll(async () => (await getDoc(`customers/${phone}`))?.data.addresses, { timeout: 60_000 }).toEqual([
      "Shop 5, Markaz, F-8",
      "House 51, Street 1, E-7",
    ]);
    await cust.close();
  });

  /* 6b ────────────────────────────────────────────────────────── */
  test("EasyPaisa chosen: the order goes in unpaid, its page says how much and where; the counter gets it as Online; Paid there → Payment received", async ({
    browser,
  }) => {
    test.setTimeout(240_000);
    const name = freshName("Web Easy");
    const { context: cust, page } = await customerContext(browser);
    await openLanding(page);
    await addToCart(page, SIMPLE);
    const sheet = await openCart(page);
    await fillDetails(sheet, { type: "Pickup", name, phone: freshPhone() });
    // The line over Place order names the way to pay; Change goes to the choice.
    const foot = sheet.locator(".wo-cta-note");
    await expect(foot).toContainText("Payment: Cash");
    await foot.getByRole("button", { name: "Change payment method" }).click();
    await expect(sheet.getByRole("radio", { name: "Cash", exact: true })).toBeFocused();
    await expect(sheet.getByRole("radio", { name: "Online (EasyPaisa)", exact: true })).toBeInViewport();
    await sheet.getByRole("radio", { name: "Online (EasyPaisa)", exact: true }).click();
    await expect(foot).toContainText("Payment: EasyPaisa");
    const account = sheet.getByTestId("wo-pay-account");
    await expect(account).toContainText("0320 3600842");
    await expect(account.getByRole("link", { name: /screenshot/ })).toHaveAttribute("href", /wa\.me\/923149930219/);
    await account.scrollIntoViewIfNeeded();
    await page.screenshot({ path: shot("pay-1-checkout") });
    // Nothing has to be paid first: the order goes in.
    const id = await placeOrder(page, sheet);
    expect((await getDoc(`webOrders/${id}`))?.data).toMatchObject({ status: "new", payBy: "easypaisa" });
    const due = page.getByTestId("wo-pay-due");
    await expect(due.getByRole("heading")).toHaveText("Send Rs 400 with EasyPaisa");
    await expect(due).toContainText("0320 3600842");
    await expect(due.getByRole("link", { name: /screenshot/ })).toHaveAttribute("href", /wa\.me\/923149930219\?text=.*Ref/);
    await expect(page.getByTestId("wo-pay-cash")).toHaveCount(0);
    await page.screenshot({ path: shot("pay-2-order-page") });

    const { page: posP } = await posPage(browser);
    const list = await openWebOrders(posP);
    await expect(list.locator(".wo-card", { hasText: name }).getByTestId("wo-card-payby")).toHaveText("Online (EasyPaisa)");
    await closeWebOrders(posP);
    const dlg = await openWebOrder(posP, name);
    await expect(dlg.getByTestId("wo-payby")).toHaveText("Online (EasyPaisa)");
    await expect(dlg.getByTestId("wo-customer-chose")).toHaveText("Customer chose: Online (EasyPaisa)");
    // Online, as chosen — and still Pending until the counter has seen the money.
    await expect(dlg.getByTestId("wo-method-digital")).toHaveAttribute("aria-checked", "true");
    await expect(dlg.getByTestId("wo-payment-pending")).toHaveAttribute("aria-checked", "true");
    await posP.screenshot({ path: shot("pay-3-pos-confirm") });
    await dlg.getByTestId("wo-payment-paid").click();
    await dlg.getByRole("button", { name: "20 min", exact: true }).click();
    await dlg.getByTestId("wo-confirm").click();
    await expect(dlg).toBeHidden({ timeout: 30_000 });
    await closeWebOrders(posP);
    const sale = await waitSale(id);
    expect(sale.data.paymentMethod).toBe("digital");
    expect(sale.data.paymentStatus).toBeUndefined();

    await expect(async () => {
      await page.reload();
      await expect(page.getByTestId("wo-pay-paid")).toHaveText("Payment received", { timeout: 5_000 });
    }).toPass({ timeout: 60_000, intervals: [2_000, 4_000] });
    await expect(page.getByTestId("wo-pay-due")).toHaveCount(0);
    await cust.close();
  });

  /* 6b-2 ──────────────────────────────────────────────────────── */
  test("payment changed by the counter: the POS says what the customer chose (cash too); it can be switched on the call and later in the sale; Mark as paid → Payment received", async ({
    browser,
  }) => {
    test.setTimeout(300_000);
    // One customer leaves it on Cash, one picks Online.
    const cashName = freshName("Web PayCash");
    const { context: cashCust, page: cashPage } = await customerContext(browser);
    const cashId = await quickOrder(cashPage, { type: "Pickup", name: cashName, phone: freshPhone() });
    expect((await getDoc(`webOrders/${cashId}`))?.data.payBy).toBeUndefined();

    const name = freshName("Web PaySwap");
    const { context: cust, page } = await customerContext(browser);
    await openLanding(page);
    await addToCart(page, SIMPLE);
    const cart = await openCart(page);
    await fillDetails(cart, { type: "Pickup", name, phone: freshPhone() });
    await cart.getByRole("radio", { name: "Online (EasyPaisa)", exact: true }).click();
    const id = await placeOrder(page, cart);

    const { page: posP } = await posPage(browser);
    let list = await openWebOrders(posP);
    const card = (n: string) => list.locator(".wo-card", { hasText: n });
    await expect(card(cashName).getByTestId("wo-card-payby")).toHaveText("Cash");
    await expect(card(name).getByTestId("wo-card-payby")).toHaveText("Online (EasyPaisa)");
    await posP.screenshot({ path: shot("pay-4-pos-list") });
    await closeWebOrders(posP);

    // Chose Cash, says on the call that they will send it online.
    let dlg = await openWebOrder(posP, cashName);
    await expect(dlg.getByTestId("wo-customer-chose")).toHaveText("Customer chose: Cash");
    await expect(dlg.getByTestId("wo-method-cash")).toHaveAttribute("aria-checked", "true");
    await posP.screenshot({ path: shot("pay-5-pos-cash") });
    await dlg.getByTestId("wo-method-digital").click();
    await dlg.getByRole("button", { name: "20 min", exact: true }).click();
    await dlg.getByTestId("wo-confirm").click();
    await expect(dlg).toBeHidden({ timeout: 30_000 });
    await closeWebOrders(posP);
    expect((await waitSale(cashId)).data).toMatchObject({ paymentMethod: "digital", paymentStatus: "pending" });
    const sees = (p: Page, testId: string) =>
      expect(async () => {
        await p.reload();
        await expect(p.getByTestId(testId)).toBeVisible({ timeout: 5_000 });
      }).toPass({ timeout: 60_000, intervals: [2_000, 4_000] });
    await sees(cashPage, "wo-pay-due");

    // The other way round: chose Online, will pay cash.
    dlg = await openWebOrder(posP, name);
    await dlg.getByTestId("wo-method-cash").click();
    await expect(dlg.getByTestId("wo-customer-chose")).toHaveText("Customer chose: Online (EasyPaisa)");
    await dlg.getByRole("button", { name: "20 min", exact: true }).click();
    await dlg.getByTestId("wo-confirm").click();
    await expect(dlg).toBeHidden({ timeout: 30_000 });
    await closeWebOrders(posP);
    expect((await waitSale(id)).data).toMatchObject({ paymentMethod: "cash", paymentStatus: "pending" });
    await sees(page, "wo-pay-cash");

    // Today: the card shows how it will be paid now; the order still says what the customer chose.
    list = await openWebOrders(posP);
    await list.getByRole("tab", { name: /^Today/ }).click();
    await expect(card(name).getByTestId("wo-card-payby")).toHaveText("Cash");
    await expect(card(cashName).getByTestId("wo-card-payby")).toHaveText("Online (EasyPaisa)");
    await card(name).locator(".wo-card-main").click();
    dlg = posP.getByTestId("web-order-confirm");
    await expect(dlg.getByTestId("wo-customer-chose")).toHaveText("Customer chose: Online (EasyPaisa)");
    await expect(dlg.getByTestId("wo-sale-payment")).toHaveText("Payment: Cash · Payment pending");
    await posP.screenshot({ path: shot("pay-6-pos-today") });

    // After Confirm it can still be changed, in the sale.
    await dlg.getByTestId("wo-change-sale").click();
    const sheet = orderSheet(posP);
    await expect(sheet).toBeVisible({ timeout: 30_000 });
    await sheet.getByRole("button", { name: "Online", exact: true }).click();
    await sheet.getByRole("button", { name: "Save changes" }).click();
    await confirmAlert(posP, "Save order changes?");
    await acknowledgeSuccess(posP, "Order updated");
    const saleField = async (k: string) => (await getDoc(`orders/web_${id}`))?.data[k];
    await expect.poll(() => saleField("paymentMethod"), { timeout: 60_000 }).toBe("digital");
    expect(await saleField("paymentStatus")).toBe("pending");
    await sees(page, "wo-pay-due");

    // The money came: Mark as paid there, Online already picked.
    await closeWebOrders(posP);
    list = await openWebOrders(posP);
    await list.getByRole("tab", { name: /^Today/ }).click();
    await card(name).locator(".wo-card-main").click();
    await dlg.getByTestId("wo-change-sale").click();
    const row = sheet.getByTestId("order-payment-row");
    await row.getByRole("button", { name: "Mark as paid", exact: true }).click();
    await expect(row.getByRole("button", { name: "Online", exact: true })).toHaveAttribute("aria-pressed", "true");
    await row.getByRole("button", { name: "Mark as paid", exact: true }).click();
    await confirmAlert(posP, "Mark as paid");
    await acknowledgeSuccess(posP, "Payment received");
    await closeWebOrders(posP);
    await expect.poll(() => saleField("paymentStatus"), { timeout: 60_000 }).toBeUndefined();
    expect(await saleField("paymentMethod")).toBe("digital");
    await sees(page, "wo-pay-paid");
    await cashCust.close();
    await cust.close();
  });

  /* 6c ────────────────────────────────────────────────────────── */
  test("admin dashboard: a new web order rings there too (line + title count); Open in POS opens the new web orders", async ({
    browser,
  }) => {
    test.setTimeout(240_000);
    const owner = await newSession(browser, "owner");
    const admin = owner.page;
    await admin.goto("/admin");
    await expect(admin.getByTestId("admin-web-alerts")).toBeAttached({ timeout: 30_000 });

    const name = freshName("Web Admin");
    const { context: cust, page } = await customerContext(browser);
    await quickOrder(page, { type: "Pickup", name, phone: freshPhone() });

    const line = admin.getByTestId("web-orders-banner");
    await expect(line).toContainText(/new web order/, { timeout: 30_000 });
    await expect(admin).toHaveTitle(/^\(\d+\) /);
    await admin.screenshot({ path: shot("15-admin-new-web-order") });
    await line.getByRole("button", { name: /Open in POS/ }).click();
    await expect(admin).toHaveURL(/\/pos$/, { timeout: 30_000 });
    const dlg = admin.getByTestId("web-orders-dialog");
    await expect(dlg).toBeVisible({ timeout: 30_000 });
    await expect(dlg).toContainText(name, { timeout: 30_000 });

    // Leave nothing waiting for the later tests: Busy.
    const order = await openWebOrder(admin, name);
    await order.getByRole("button", { name: "Cancel order", exact: true }).click();
    await order.getByRole("button", { name: "Busy", exact: true }).click();
    await expect(order).toBeHidden({ timeout: 20_000 });
    await cust.close();
    await owner.context.close();
  });

  /* 6b ────────────────────────────────────────────────────────── */
  test("edit before Confirm: pickup → delivery, qty, add from the menu, remove → the sale, the claim and the customer page follow", async ({
    browser,
  }) => {
    test.setTimeout(300_000);
    const [simple] = await queryDocs("products", { name: SIMPLE });
    const [deal] = await queryDocs("products", { name: DEAL });
    const [zinger] = await queryDocs("products", { name: POS_ITEM });
    const [drink] = await queryDocs("products", { name: "Soft Drink" });
    expect(simple && deal && zinger && drink, "seeded menu items").toBeTruthy();

    const name = freshName("Web Edit");
    const phone = freshPhone();
    const ADDRESS = "Flat 3, Block B, F-10 Markaz";

    // ── The customer: a PICKUP of two lines ──
    const { context: cust, page } = await customerContext(browser);
    await openLanding(page);
    await addToCart(page, SIMPLE);
    await addToCart(page, DEAL);
    const sheet = await openCart(page);
    await fillDetails(sheet, { type: "Pickup", name, phone, note: "Ring the bell" });
    const id = await placeOrder(page, sheet);
    expect((await getDoc(`webOrders/${id}`))?.data).toMatchObject({ orderType: "pickup", total: 980 });

    // ── The counter ──
    const { page: posP } = await posPage(browser);
    const dlg = await openWebOrder(posP, name);
    await expect(dlg.getByTestId("wo-edit-panel")).toHaveCount(0);
    await dlg.getByTestId("wo-edit-toggle").click();
    await expect(dlg.getByTestId("wo-edit-panel")).toBeVisible();
    await expect(dlg.getByTestId("wo-edit-reset")).toBeDisabled();
    await expect(dlg.getByTestId("wo-edited-chip")).toHaveCount(0);

    const lines = dlg.locator('[data-testid^="wo-edit-line-"]');
    const line = (text: string) => lines.filter({ hasText: text });
    await expect(lines).toHaveCount(2);

    // Reset: + qty and remove, then back to what the customer sent.
    await line(SIMPLE).getByTestId("wo-edit-plus").click();
    await expect(line(SIMPLE).getByTestId("wo-edit-qty")).toHaveText("2");
    await line(DEAL).getByTestId("wo-edit-remove").click();
    await expect(lines).toHaveCount(1);
    await expect(dlg.getByTestId("wo-edited-chip")).toBeVisible();
    await dlg.getByTestId("wo-edit-reset").click();
    await expect(lines).toHaveCount(2);
    await expect(line(SIMPLE).getByTestId("wo-edit-qty")).toHaveText("1");
    await expect(line(DEAL).getByTestId("wo-edit-qty")).toHaveText("1");
    await expect(dlg.getByTestId("wo-edited-chip")).toHaveCount(0);
    await expect(dlg.getByTestId("wo-edit-reset")).toBeDisabled();

    // The real edit.
    await dlg.getByRole("button", { name: "20 min", exact: true }).click();
    const confirmBtn = dlg.getByTestId("wo-confirm");
    await expect(confirmBtn).toBeEnabled();
    await dlg.getByTestId("wo-edit-type-delivery").click();
    await expect(dlg.getByTestId("wo-edit-type-delivery")).toHaveAttribute("aria-checked", "true");
    // A delivery needs an address: Confirm waits for it.
    await expect(dlg.getByTestId("wo-edit-problem")).toContainText("Enter the delivery address.");
    await expect(confirmBtn).toBeDisabled();
    await dlg.getByTestId("wo-edit-address").fill(ADDRESS);
    await expect(dlg.getByTestId("wo-edit-problem")).toHaveCount(0);
    await expect(confirmBtn).toBeEnabled();

    await line(SIMPLE).getByTestId("wo-edit-plus").click();
    await expect(line(SIMPLE).getByTestId("wo-edit-qty")).toHaveText("2");

    const search = dlg.getByTestId("wo-edit-search");
    await search.fill(POS_ITEM);
    await dlg.getByTestId(`wo-edit-result-${zinger!.id}`).click();
    await expect(dlg.getByTestId(`wo-edit-line-${zinger!.id}`).getByTestId("wo-edit-qty")).toHaveText("1");
    // A sized item asks for its size.
    await search.fill("soft drink");
    await dlg.getByTestId(`wo-edit-result-${drink!.id}`).click();
    await expect(dlg.getByTestId("wo-edit-size-half")).toBeVisible();
    await dlg.getByTestId("wo-edit-size-half").scrollIntoViewIfNeeded();
    await posP.waitForTimeout(300);
    await posP.screenshot({ path: editShot("1-pos-edit-search") });
    await dlg.getByTestId("wo-edit-size-half").click();
    await expect(dlg.getByTestId(`wo-edit-line-${drink!.id}__half`)).toContainText("Half Litre");

    await line(DEAL).getByTestId("wo-edit-remove").click();
    await expect(lines).toHaveCount(3);
    await expect(dlg.getByTestId("wo-edited-chip")).toBeVisible();

    // Delivery charge on the bill: 2×400 + 380 + 120 + 150.
    await dlg.locator("#wo-dlv").fill("150");
    const receipt = dlg.frameLocator("iframe").locator(".receipt").first();
    await expect(receipt.locator(".type")).toHaveText("DELIVERY", { useInnerText: true });
    await expect(receipt).toContainText("1,450");
    await expect(receipt).not.toContainText(DEAL);
    await posP.waitForTimeout(300);
    await posP.screenshot({ path: editShot("2-pos-edited") });

    await confirmBtn.click();
    await expect(dlg).toBeHidden({ timeout: 30_000 });

    const sale = await waitSale(id);
    expect(sale.data).toMatchObject({
      orderType: "delivery",
      customerName: name,
      customerKey: phone,
      deliveryAddress: ADDRESS,
      deliveryCharges: 150,
      subtotal: 1300,
      total: 1450,
      paymentStatus: "pending",
    });
    const items = sale.data.items as Json[];
    expect(items.map((it) => [it.productId, it.variationId ?? null, it.qty, it.unitPrice])).toEqual([
      [simple!.id, null, 2, 400],
      [zinger!.id, null, 1, 380],
      [drink!.id, "half", 1, 120],
    ]);
    expect(String(items[0]!.note ?? "")).toContain("Web note: Ring the bell");
    expect(JSON.stringify(items)).not.toContain(deal!.id);

    const web = (await getDoc(`webOrders/${id}`))?.data;
    expect(web).toMatchObject({
      status: "confirmed",
      orderId: `web_${id}`,
      readyInMin: 20,
      confirmedTotal: 1450,
      confirmedDeliveryCharges: 150,
      deliveryPay: "bill",
      // What the customer sent stays as sent.
      orderType: "pickup",
      total: 980,
    });
    // The saved edits are gone once the sale is queued.
    expect(await posP.evaluate((k) => localStorage.getItem(k), `pos:webEdit:${id}`)).toBeNull();

    // Today: the next step follows the sale's type (On the way, not Ready).
    const list = await openWebOrders(posP);
    await list.getByRole("tab", { name: /^Today/ }).click();
    const todayCard = list.locator(".wo-card", { hasText: name });
    await expect(todayCard.getByTestId("wo-step-out")).toBeVisible();
    await expect(todayCard.getByTestId("wo-step-ready")).toHaveCount(0);
    // The rider leaves: the customer's page shows the rider riding.
    await todayCard.getByTestId("wo-step-out").click();
    await expect(todayCard.getByTestId("wo-step-out")).toHaveCount(0);
    await closeWebOrders(posP);

    // ── The customer's page ──
    await expect(async () => {
      await page.reload();
      await expect(page.getByTestId("wo-updated-note")).toBeVisible({ timeout: 5_000 });
    }).toPass({ timeout: 60_000, intervals: [2_000, 4_000] });
    await expect(page.getByTestId("wo-updated-note")).toContainText("The restaurant updated your order");
    await expect(page.locator(".wo-status-meta")).toContainText("Delivery from");
    await expect(page.getByTestId("wo-status-place")).toHaveCount(0);
    await expect(page.locator(".wo-timeline")).toContainText("On the way");
    const rider = page.getByTestId("wo-rider");
    await expect(rider).toBeVisible({ timeout: 45_000 });
    await expect(rider).toHaveAttribute("aria-label", "Your rider is on the way");
    await rider.scrollIntoViewIfNeeded();
    await page.screenshot({ path: shot("rider-on-the-way") });
    const bill = page.locator(".wo-bill-lines");
    await expect(bill.locator("li")).toHaveCount(3);
    await expect(bill).toContainText(`2× ${SIMPLE}`);
    await expect(bill).toContainText(`1× ${POS_ITEM}`);
    await expect(bill).toContainText("Half Litre");
    await expect(bill).not.toContainText(DEAL);
    await expect(bill).not.toContainText("Web note");
    const totalsBox = page.locator(".wo-totals");
    await expect(totalsBox).toContainText("Delivery");
    await expect(totalsBox).toContainText("Rs 150");
    await expect(totalsBox.locator(".wo-total-row")).toContainText("Rs 1,450");
    await page.screenshot({ path: editShot("3-status-updated"), fullPage: true });
    await cust.close();
  });

  /* 6b ────────────────────────────────────────────────────────── */
  test("customise a deal and add a custom deal before Confirm: kept on reopen → the sale, the claim snapshot and the customer page show them", async ({
    browser,
  }) => {
    test.setTimeout(300_000);
    const [deal] = await queryDocs("products", { name: DEAL });
    const [simple] = await queryDocs("products", { name: SIMPLE });
    expect(deal && simple, "seeded menu items").toBeTruthy();

    const name = freshName("Web Custom");
    const phone = freshPhone();
    const COMBO = "Phone Combo";

    // ── The customer: SIMPLE + DEAL, pickup (980) ──
    const { context: cust, page } = await customerContext(browser);
    await openLanding(page);
    await addToCart(page, SIMPLE);
    await addToCart(page, DEAL);
    const sheet = await openCart(page);
    await fillDetails(sheet, { type: "Pickup", name, phone });
    const id = await placeOrder(page, sheet);
    expect((await getDoc(`webOrders/${id}`))?.data).toMatchObject({ orderType: "pickup", total: 980 });

    // ── The counter: Edit order ──
    const { page: posP } = await posPage(browser);
    let dlg = await openWebOrder(posP, name);
    await dlg.getByTestId("wo-edit-toggle").click();
    await expect(dlg.getByTestId("wo-edit-panel")).toBeVisible();
    const lines = dlg.locator('[data-testid^="wo-edit-line-"]');
    const line = (text: string) => lines.filter({ hasText: text });
    await expect(lines).toHaveCount(2);
    // Only the deal can be customised.
    await expect(line(SIMPLE).getByTestId("wo-edit-customise")).toHaveCount(0);

    // Customise the deal: the bottle out, Fries (Half) in, the deal price down to 550 → Rs 730.
    await line(DEAL).getByTestId("wo-edit-customise").click();
    let ed = dealEditor(posP);
    await expect(ed).toBeVisible();
    const bottle = ed.locator(".pos-deal-row", { hasText: "Regular Bottle" });
    await bottle.getByRole("button", { name: "−" }).click();
    await expect(bottle).toContainText("Removed");
    await editorTile(ed, "Fries").click();
    const fries = ed.locator(".pos-deal-row.is-added", { has: posP.locator(".pos-deal-row-print", { hasText: /^Fries \(/ }) });
    await expect(fries.locator(".pos-deal-money input")).toHaveValue("180");
    await ed.locator(".pos-deal-row", { hasText: "Deal price" }).locator(".pos-deal-money input").fill("550");
    await expect(ed.locator(".pos-deal-blocked")).toHaveCount(0);
    await expect(ed.locator(".pos-deal-foot .pos-cart-total-amount")).toHaveText("Rs 730");
    await ed.getByRole("button", { name: /Save changes/ }).click();
    await expect(ed).toBeHidden();
    await expect(lines).toHaveCount(2);
    await expect(line(DEAL).getByTestId("wo-edit-customised-chip")).toBeVisible();
    await expect(line(DEAL)).toContainText("No Regular Bottle");
    await expect(line(DEAL)).toContainText("Fries (Half)");
    await expect(dlg.getByTestId("wo-edited-chip")).toBeVisible();

    // A custom deal: Classic Zinger + Mexican Sandwich, the sandwich at 320 → Rs 700.
    await dlg.getByTestId("wo-edit-custom-deal").click();
    ed = dealEditor(posP);
    await expect(ed).toBeVisible();
    await ed.locator("#deal-editor-title").fill(COMBO);
    await editorTile(ed, POS_ITEM).click();
    await editorTile(ed, SIMPLE).click();
    const added = ed.locator(".pos-deal-row.is-added");
    await expect(added).toHaveCount(2);
    await added.nth(1).locator(".pos-deal-money input").fill("320");
    await expect(ed.locator(".pos-deal-foot .pos-cart-total-amount")).toHaveText("Rs 700");
    await ed.getByRole("button", { name: /Add to order/ }).click();
    await expect(ed).toBeHidden();
    await expect(lines).toHaveCount(3);
    await expect(line(COMBO).getByTestId("wo-edit-custom-chip")).toBeVisible();
    await expect(line(COMBO)).toContainText(POS_ITEM);

    // Order discount: Rs 100 → 400 + 730 + 700 − 100.
    await dlg.getByTestId("wo-edit-discount-fixed").click();
    await dlg.getByTestId("wo-edit-discount").fill("100");
    await expect(dlg.getByTestId("wo-discount-amount")).toHaveText("−Rs 100");
    await expect(dlg.locator(".pos-foot-total")).toHaveText("Rs 1,730");
    const receipt = dlg.frameLocator("iframe").locator(".receipt").first();
    await expect(receipt).toContainText("Discount");
    await expect(receipt).toContainText("1,730");
    await expect(receipt).toContainText("No Regular Bottle");
    await posP.waitForTimeout(400); // autosave debounce (300 ms)
    await posP.screenshot({ path: editShot("4-pos-customised") });

    // Close and reopen: the edits are kept on this PC.
    await dlg.locator(".pos-foot").getByRole("button", { name: "Close", exact: true }).click();
    await expect(dlg).toBeHidden();
    expect(await posP.evaluate((k) => localStorage.getItem(k), `pos:webEdit:${id}`)).not.toBeNull();
    await closeWebOrders(posP);
    dlg = await openWebOrder(posP, name);
    await expect(dlg.getByTestId("wo-edited-chip")).toBeVisible();
    await expect(dlg.locator(".pos-foot-total")).toHaveText("Rs 1,730");
    await dlg.getByTestId("wo-edit-toggle").click();
    await expect(lines).toHaveCount(3);
    await expect(line(DEAL).getByTestId("wo-edit-customised-chip")).toBeVisible();
    await expect(line(DEAL)).toContainText("No Regular Bottle");
    await expect(line(COMBO).getByTestId("wo-edit-custom-chip")).toBeVisible();
    await expect(dlg.getByTestId("wo-edit-discount-fixed")).toHaveAttribute("aria-checked", "true");
    await expect(dlg.getByTestId("wo-edit-discount")).toHaveValue("100");
    await expect(dlg.getByTestId("wo-discount-amount")).toHaveText("−Rs 100");

    // Confirm.
    await dlg.getByRole("button", { name: "20 min", exact: true }).click();
    await dlg.getByTestId("wo-confirm").click();
    await expect(dlg).toBeHidden({ timeout: 30_000 });
    expect(await posP.evaluate((k) => localStorage.getItem(k), `pos:webEdit:${id}`)).toBeNull();

    type Part = { label: string; qty: number; price?: number };
    type Item = { productId: string; productName: string; unitPrice: number; qty: number; changed?: boolean; parts?: Part[] };
    const sale = await waitSale(id);
    expect(sale.data).toMatchObject({
      orderType: "pickup",
      subtotal: 1830,
      discountType: "fixed",
      discountValue: 100,
      discountAmount: 100,
      total: 1730,
    });
    const items = sale.data.items as Item[];
    expect(items).toHaveLength(3);
    expect(items[0]).toMatchObject({ productId: simple!.id, qty: 1, unitPrice: 400 });
    const dealItem = items.find((it) => it.productId === deal!.id)!;
    expect(dealItem).toMatchObject({ qty: 1, unitPrice: 730, changed: true });
    const dealParts = new Map(dealItem.parts!.map((p) => [p.label, p]));
    expect(dealParts.get("Regular Bottle")?.qty).toBe(0);
    expect(dealParts.get("Fries (Half)")).toMatchObject({ qty: 1, price: 180 });
    const customItem = items.find((it) => it.productId === "custom-deal")!;
    expect(customItem).toMatchObject({ productName: COMBO, qty: 1, unitPrice: 700, changed: true });
    expect(customItem.parts!.map((p) => p.label)).toEqual([POS_ITEM, SIMPLE]);

    // The claim: total + the bill snapshot, the same as the sale.
    const web = (await getDoc(`webOrders/${id}`))!.data;
    expect(web).toMatchObject({
      status: "confirmed",
      orderId: `web_${id}`,
      confirmedTotal: sale.data.total,
      confirmedSubtotal: 1830,
      confirmedTaxAmount: 0,
      confirmedDiscount: 100,
      confirmedOrderType: "pickup",
      // What the customer sent stays as sent.
      total: 980,
    });
    type BillLine = { name: string; qty: number; lineTotal: number; parts?: string[]; custom?: boolean };
    const snap = web.confirmedLines as BillLine[];
    expect(snap.map((l) => [l.name, l.qty, l.lineTotal, l.custom ?? false])).toEqual([
      [SIMPLE, 1, 400, false],
      [DEAL, 1, 730, true],
      [COMBO, 1, 700, true],
    ]);
    expect(snap[1]!.parts).toEqual(expect.arrayContaining(["No Regular Bottle", "1x Fries (Half)"]));
    expect(snap[2]!.parts).toEqual([`1x ${POS_ITEM}`, `1x ${SIMPLE}`]);
    expect(
      Number(web.confirmedSubtotal) + Number(web.confirmedTaxAmount) + Number(web.confirmedDeliveryCharges ?? 0) - Number(web.confirmedDiscount),
    ).toBe(web.confirmedTotal);

    // ── The customer's page: the deal as made, Customised tags, the bill adds up ──
    await expect(async () => {
      await page.reload();
      await expect(page.getByTestId("wo-updated-note")).toBeVisible({ timeout: 5_000 });
    }).toPass({ timeout: 60_000, intervals: [2_000, 4_000] });
    const bill = page.locator(".wo-bill-lines");
    await expect(bill.locator("li")).toHaveCount(3);
    const billLine = (text: string) => bill.locator("li", { hasText: text });
    await expect(billLine(DEAL).getByTestId("wo-bill-parts")).toContainText("No Regular Bottle");
    await expect(billLine(DEAL).getByTestId("wo-bill-parts")).toContainText("1x Fries (Half)");
    await expect(billLine(DEAL).getByTestId("wo-bill-custom")).toBeVisible();
    await expect(billLine(COMBO).getByTestId("wo-bill-parts")).toContainText(POS_ITEM);
    await expect(billLine(COMBO).getByTestId("wo-bill-custom")).toBeVisible();
    // The plain line (first; the combo's parts mention SIMPLE too) is not tagged.
    await expect(bill.locator("li").first().locator(".wo-bill-name > bdi")).toHaveText(SIMPLE);
    await expect(bill.locator("li").first().getByTestId("wo-bill-custom")).toHaveCount(0);
    const totalsBox = page.locator(".wo-totals");
    await expect(totalsBox).toContainText("Rs 1,830");
    await expect(totalsBox).toContainText("−Rs 100");
    await expect(totalsBox.locator(".wo-total-row")).toContainText("Rs 1,730");
    // Every row adds up: Σ lines = subtotal; subtotal − discount = total.
    const rupees = (s: string) => Number(s.replace(/[^\d.]/g, ""));
    const lineSums = await bill.locator("li > span:last-child").allInnerTexts();
    expect(lineSums.map(rupees).reduce((a, b) => a + b, 0)).toBe(1830);

    // 390 px screenshots, English and Urdu.
    await page.setViewportSize({ width: 390, height: 844 });
    await billLine(DEAL).scrollIntoViewIfNeeded();
    await page.waitForTimeout(300);
    await page.screenshot({ path: editShot("5-status-custom-390-en"), fullPage: true });
    await page.evaluate(() => localStorage.setItem("bravobites-locale", "ur"));
    await page.reload();
    await expect(page.locator("html")).toHaveAttribute("lang", "ur");
    await expect(page.getByTestId("wo-updated-note")).toBeVisible({ timeout: 30_000 });
    await expect(bill.getByTestId("wo-bill-custom").first()).toHaveText("حسبِ فرمائش");
    await expect(billLine(DEAL).getByTestId("wo-bill-parts")).toContainText("No Regular Bottle");
    await billLine(DEAL).scrollIntoViewIfNeeded();
    await page.waitForTimeout(300);
    await page.screenshot({ path: editShot("6-status-custom-390-ur"), fullPage: true });
    await page.evaluate(() => localStorage.setItem("bravobites-locale", "en"));
    await cust.close();
  });

  /* 6c ────────────────────────────────────────────────────────── */
  test("Change order on a confirmed web order: add an item and a custom deal in the sale sheet → the customer page shows them and the new total", async ({
    browser,
  }) => {
    test.setTimeout(300_000);
    const name = freshName("Web Change");
    const EXTRA = "Mint Margarita"; // Rs 200
    const { context: cust, page } = await customerContext(browser);
    const id = await quickOrder(page, { type: "Pickup", name, phone: freshPhone() });

    const { page: posP } = await posPage(browser);
    let dlg = await openWebOrder(posP, name);
    await dlg.getByRole("button", { name: "15 min", exact: true }).click();
    await dlg.getByTestId("wo-confirm").click();
    await expect(dlg).toBeHidden({ timeout: 30_000 });
    const sale = await waitSale(id);
    expect(sale.data.total).toBe(400);
    await expect(async () => {
      await page.reload();
      await expect(statusChip(page)).toHaveText("Confirmed", { timeout: 5_000 });
    }).toPass({ timeout: 60_000, intervals: [2_000, 4_000] });
    await expect(page.getByTestId("wo-updated-note")).toHaveCount(0);

    // Today → the order → Change order → the sale's own sheet.
    const list = await openWebOrders(posP);
    await list.getByRole("tab", { name: /^Today/ }).click();
    await list.locator(".wo-card", { hasText: name }).locator(".wo-card-main").click();
    dlg = posP.getByTestId("web-order-confirm");
    await expect(dlg).toBeVisible();
    await expect(dlg.getByTestId("wo-cancel-sale")).toBeVisible();
    await dlg.getByTestId("wo-change-sale").click();
    const sheet = orderSheet(posP);
    await expect(sheet).toBeVisible({ timeout: 30_000 });
    await expect(sheet.locator("header h3.font-mono")).toContainText(String(sale.data.orderNumber).padStart(4, "0"));

    // An item from the menu.
    if (await sheet.getByTestId("order-add-items").isVisible()) await sheet.getByTestId("order-add-items").click();
    const menu = sheet.getByTestId("order-menu-picker");
    await expect(menu).toBeVisible();
    await menu.getByTestId("order-menu-search").fill(EXTRA);
    await menu.getByTestId("order-menu-item").filter({ hasText: EXTRA }).click();
    await expect(menu.getByTestId("order-menu-item").filter({ hasText: EXTRA })).toContainText("×1");
    if (await menu.getByTestId("order-menu-done").isVisible()) await menu.getByTestId("order-menu-done").click();

    // A custom deal: Classic Zinger at 350.
    await sheet.getByTestId("order-add-custom-deal").click();
    const ed = dealEditor(posP);
    await expect(ed).toBeVisible();
    await ed.locator("#deal-editor-title").fill("Call Combo");
    await editorTile(ed, POS_ITEM).click();
    await ed.locator(".pos-deal-row.is-added").first().locator(".pos-deal-money input").fill("350");
    await expect(ed.locator(".pos-deal-foot .pos-cart-total-amount")).toHaveText("Rs 350");
    await ed.getByRole("button", { name: /Add to order/ }).click();
    await expect(ed).toBeHidden();
    await expect(sheet).toContainText("Call Combo");
    await expect(sheet).toContainText(`1x ${POS_ITEM}`);
    await expect(sheet.locator("footer")).toContainText("Rs 950"); // 400 + 200 + 350
    await posP.screenshot({ path: editShot("7-pos-change-order") });
    await sheet.getByRole("button", { name: "Save changes" }).click();
    await confirmAlert(posP, "Save order changes?");
    await acknowledgeSuccess(posP, "Order updated");

    type Item = { productId: string; productName: string; unitPrice: number; qty: number; changed?: boolean; parts?: { label: string }[] };
    await expect
      .poll(async () => {
        const d = (await getDoc(`orders/web_${id}`))?.data;
        return d && isTimestamp(d.syncedAtServer) ? d.total : null;
      }, { timeout: 60_000, intervals: [500, 1000, 2000] })
      .toBe(950);
    const items = (await getDoc(`orders/web_${id}`))!.data.items as Item[];
    expect(items.find((it) => it.productId === "custom-deal")).toMatchObject({
      productName: "Call Combo",
      unitPrice: 350,
      qty: 1,
      changed: true,
      parts: [expect.objectContaining({ label: POS_ITEM })],
    });
    expect(items.some((it) => it.productName === EXTRA)).toBe(true);
    await closeWebOrders(posP);

    // The customer's page (left open): an "updated" toast, then the new bill.
    await expect(page.getByTestId("wo-toast").and(page.locator('[data-kind="updated"]'))).toHaveCount(1, { timeout: 75_000 });
    await page.reload();
    await expect(page.getByTestId("wo-updated-note")).toBeVisible({ timeout: 30_000 });
    const bill = page.locator(".wo-bill-lines");
    await expect(bill.locator("li")).toHaveCount(3);
    await expect(bill).toContainText(`1× ${EXTRA}`);
    await expect(bill.locator("li", { hasText: "Call Combo" }).getByTestId("wo-bill-custom")).toBeVisible();
    await expect(bill.locator("li", { hasText: "Call Combo" }).getByTestId("wo-bill-parts")).toContainText(POS_ITEM);
    await expect(page.locator(".wo-totals .wo-total-row")).toContainText("Rs 950");
    await page.screenshot({ path: editShot("8-status-changed"), fullPage: true });
    await cust.close();
  });

  /* 7 ─────────────────────────────────────────────────────────── */
  test("outside the order hours: Add adds nothing (the item bounces off the basket), the 1st tap slides to the closed strip, later taps show the closed alert, a sized Add opens no sheet; in the cart + stays and − works, Place order explains and sends nothing; API answers closed", async ({
    browser,
    request,
  }) => {
    test.setTimeout(180_000);
    const h = karachiHour();
    await setSettings({ onlineOrderFrom: hh(h + 3), onlineOrderTo: hh(h + 5) });
    const from = h12(h + 3);
    const to = h12(h + 5);
    try {
      const [product] = await queryDocs("products", { name: SIMPLE });
      const [deal] = await queryDocs("products", { name: DEAL });
      const { context, page } = await customerContext(browser, { mobile: true });
      const posts: string[] = [];
      page.on("request", (r) => {
        if (r.method() === "POST" && r.url().includes("/api/public/web-order")) posts.push(r.url());
      });
      await openLanding(page);
      await expect(page.getByTestId("wo-closed-menu")).toContainText("We're closed now");
      // Closed and empty: the basket is still there.
      const b = basket(page);
      await expect(b).toBeVisible();
      await expect(b).toHaveAttribute("data-count", "0");
      await page.screenshot({ path: shot("6-landing-closed") });

      const strip = page.getByTestId("wo-closed-menu");
      await expect(strip).toContainText(`Online orders open ${from} – ${to} · Call or WhatsApp us to order now`);
      await expect(strip).not.toContainText("Add to your basket");
      await expect(strip.getByRole("link", { name: "Call", exact: true })).toHaveAttribute("href", /^tel:\+?\d+$/);
      await expect(strip.getByRole("link", { name: "WhatsApp", exact: true })).toHaveAttribute("href", /wa\.me/);
      // The Add buttons look and work as usual (not disabled).
      const add = addButton(page, SIMPLE);
      await expect(add).toBeEnabled({ timeout: 15_000 });
      await expect(page.locator("html.landing-booting")).toHaveCount(0, { timeout: 15_000 });
      await strip.scrollIntoViewIfNeeded();
      await strip.screenshot({ path: closedShot("0-strip") });
      // The Add near the bottom of the screen, as far below the strip as it goes.
      await add.evaluate((el) => {
        const r = el.getBoundingClientRect();
        window.scrollTo(0, Math.max(0, window.scrollY + r.bottom - window.innerHeight + 24));
      });
      const fullyShown = () =>
        strip.evaluate((el) => {
          const r = el.getBoundingClientRect();
          const nav = document.querySelector(".landing-nav")?.getBoundingClientRect().bottom ?? 0;
          return r.top >= nav && r.bottom <= window.innerHeight;
        });
      const stripShownBefore = await fullyShown();
      const yBefore = await page.evaluate(() => window.scrollY);
      const alertCard = page.getByTestId("wo-closed-toast");

      // 1st Add: the photo flies into the basket and back out ("not taken"), the
      // count stays 0; then the page slides up to the closed strip and it glows.
      await watchFlyers(page);
      await watchSounds(page);
      const closedFile = page.waitForResponse((r) => r.url().endsWith("/sounds/closed-pop.m4a") && r.ok(), { timeout: 15_000 });
      await add.click();
      await closedFile;
      // The bite + pop recording plays as it bounces off (no bite: nothing landed).
      await expect.poll(async () => (await soundsPlayed(page)).some((d) => d > 0.4), { timeout: 3_000 }).toBe(true);
      await expect.poll(() => flyersSeen(page), { timeout: 3_000 }).toBeGreaterThan(0);
      await expect.poll(() => rejectsSeen(page), { timeout: 3_000 }).toBeGreaterThan(0);
      await expect(b).toHaveAttribute("data-count", "0");
      await expect(page.getByRole("group", { name: SIMPLE, exact: true })).toHaveCount(0); // still "Add"
      await expect(strip).toHaveAttribute("data-attention", "on", { timeout: 5_000 });
      await expect(b).not.toHaveAttribute("data-reject", "on"); // the bounce is over before the strip glows
      await expect(page.getByTestId("wo-flyer")).toHaveCount(0);
      await expect(alertCard).toHaveCount(0); // the 1st tap slides; no alert card
      // In view and clear of the fixed nav (header + category bar), not under it.
      await expect.poll(fullyShown, { timeout: 5_000 }).toBe(true);
      await expect(strip).toBeInViewport({ ratio: 1 });
      if (!stripShownBefore) expect(await page.evaluate(() => window.scrollY)).toBeLessThan(yBefore);
      await page.waitForTimeout(500); // mid-glow
      await page.screenshot({ path: closedShot("1-slid-to-strip") });
      await expect(strip).not.toHaveAttribute("data-attention", "on", { timeout: 5_000 });
      await expect(b).toHaveAttribute("data-count", "0");

      // A later Add (another product): the same bounce, no slide — the closed alert card instead.
      const dealAdd = addButton(page, DEAL);
      await dealAdd.scrollIntoViewIfNeeded();
      // Hover first and let the card's lift settle: a click on a still-moving
      // button makes Playwright itself scroll the page again before it taps.
      await dealAdd.hover();
      await page.waitForTimeout(400);
      const yBeforeDeal = await page.evaluate(() => window.scrollY);
      await watchFlyers(page);
      await dealAdd.click();
      await expect(alertCard).toBeVisible();
      await expect(alertCard).toContainText("We're closed now");
      await expect(alertCard).toContainText(`Online orders open ${from} – ${to}`);
      await expect(alertCard).toContainText("Call or WhatsApp us to order now");
      await expect(alertCard.getByRole("link", { name: "Call", exact: true })).toHaveAttribute("href", /^tel:/);
      await expect(alertCard.getByRole("link", { name: "WhatsApp", exact: true })).toHaveAttribute("href", /wa\.me/);
      await expect.poll(() => rejectsSeen(page), { timeout: 3_000 }).toBeGreaterThan(0);
      await expect(b).toHaveAttribute("data-count", "0");
      await page.waitForTimeout(400); // the card's drop-in
      await page.screenshot({ path: closedShot("2-closed-alert") });
      await page.waitForTimeout(1_200); // past the bounce: no slide follows a later Add
      await expect(strip).not.toHaveAttribute("data-attention", "on");
      expect(await page.evaluate(() => window.scrollY)).toBe(yBeforeDeal);
      await expect(page.getByRole("group", { name: DEAL, exact: true })).toHaveCount(0);
      await alertCard.getByRole("button", { name: "Close", exact: true }).click();
      await expect(alertCard).toHaveCount(0);

      // A sized item's Add doesn't open the size sheet while closed.
      const sized = page.getByRole("button", { name: "Add Sajji with Rice · Choose size", exact: true }).first();
      await sized.scrollIntoViewIfNeeded();
      await sized.hover();
      await page.waitForTimeout(400);
      await sized.click();
      await expect(alertCard).toBeVisible();
      await page.waitForTimeout(500);
      await expect(page.locator(".wo-size-sheet")).toHaveCount(0);
      await expect(b).toHaveAttribute("data-count", "0");
      expect(posts).toEqual([]);
      await context.close();

      // A basket filled earlier (while open), opened now: + adds nothing, − works.
      const seeded = await customerContext(browser, { mobile: true });
      await seeded.context.addInitScript(
        (items) => {
          try {
            sessionStorage.setItem("bravobites.web-basket.v2", JSON.stringify({ at: Date.now(), items }));
          } catch {
            /* no storage */
          }
        },
        [
          { productId: product!.id, qty: 2 },
          { productId: deal!.id, qty: 1 },
        ],
      );
      const p2 = seeded.page;
      p2.on("request", (r) => {
        if (r.method() === "POST" && r.url().includes("/api/public/web-order")) posts.push(r.url());
      });
      await openLanding(p2);
      const b2 = basket(p2);
      await expect(b2).toHaveAttribute("data-count", "3", { timeout: 15_000 });
      // The menu "+" of an item already in the basket adds nothing either (same bounce).
      const menuStepper = p2.getByRole("group", { name: SIMPLE, exact: true }).first();
      await menuStepper.scrollIntoViewIfNeeded();
      await expect(menuStepper.locator(".wo-stepper-qty")).toHaveText("2");
      await watchFlyers(p2);
      await menuStepper.getByRole("button", { name: `One more ${SIMPLE}`, exact: true }).click();
      await expect.poll(() => rejectsSeen(p2), { timeout: 3_000 }).toBeGreaterThan(0);
      await expect(p2.getByTestId("wo-closed-menu")).toHaveAttribute("data-attention", "on", { timeout: 5_000 });
      await expect(menuStepper.locator(".wo-stepper-qty")).toHaveText("2");
      await expect(b2).toHaveAttribute("data-count", "3");
      const sheet = await openCart(p2);
      await expect(p2.getByTestId("wo-closed-toast")).toHaveCount(0); // the cart has its own line
      const alert = sheet.getByTestId("wo-closed-alert");
      await expect(alert).toContainText(`Closed now · orders open at ${from}`);
      await expect(alert.getByRole("link", { name: "Call", exact: true })).toBeVisible();
      await expect(alert.getByRole("link", { name: "WhatsApp", exact: true })).toBeVisible();
      // Both read in the same frame (the sheet may still be rising).
      const [alertY, firstLineY] = await sheet.evaluate((el) => [
        el.querySelector('[data-testid="wo-closed-alert"]')!.getBoundingClientRect().top,
        el.querySelector(".wo-line")!.getBoundingClientRect().top,
      ]);
      expect(alertY).toBeLessThan(firstLineY);
      await p2.waitForTimeout(400); // the sheet's rise
      await p2.screenshot({ path: closedShot("3-cart-closed-alert") });

      const simpleLine = sheet.locator(".wo-line", { hasText: SIMPLE });
      const simpleQty = simpleLine.locator(".wo-pill-qty");
      await expect(simpleQty).toHaveText("2");
      const plus = simpleLine.getByRole("button", { name: `One more ${SIMPLE}`, exact: true });
      await expect(plus).toBeEnabled();
      await plus.click();
      await expect(alert).toHaveAttribute("data-nudge", "on");
      await p2.waitForTimeout(300);
      await expect(simpleQty).toHaveText("2");
      await expect(b2).toHaveAttribute("data-count", "3");
      await simpleLine.getByRole("button", { name: `One less ${SIMPLE}`, exact: true }).click();
      await expect(simpleQty).toHaveText("1");
      await expect(b2).toHaveAttribute("data-count", "2");

      await toDetails(sheet);
      const place = sheet.getByRole("button", { name: /^Place order/ });
      await expect(place).toBeEnabled();
      await place.click();
      const reason = sheet.getByTestId("wo-submit-error");
      await expect(reason).toContainText(
        `We're closed — online orders open at ${from}. Call or WhatsApp us to order now`,
      );
      await expect(reason.getByRole("link", { name: "Call", exact: true })).toHaveAttribute("href", /^tel:/);
      await expect(reason.getByRole("link", { name: "WhatsApp", exact: true })).toHaveAttribute("href", /wa\.me/);
      await expect(reason.getByRole("link", { name: "Send this order on WhatsApp", exact: true })).toHaveAttribute(
        "href",
        new RegExp(`wa\\.me/.*${encodeURIComponent(SIMPLE)}`),
      );
      await p2.screenshot({ path: closedShot("4-place-order-closed") });
      // Nothing was sent, no order made: still on the menu, basket kept.
      await p2.waitForTimeout(500);
      expect(posts).toEqual([]);
      expect(new URL(p2.url()).pathname).toBe("/");
      await expect(b2).toHaveAttribute("data-count", "2");
      await seeded.context.close();

      const res = await request.post("/api/public/web-order", {
        headers: { Origin: BASE_URL, "Content-Type": "application/json" },
        data: {
          requestId: `e2e-closed-${Date.now().toString(36)}-aa`,
          secret: "y".repeat(40),
          branchId: BRANCH_ID,
          orderType: "pickup",
          name: "Closed Test",
          phone: freshPhone(),
          lines: [{ productId: product!.id, qty: 1 }],
          expectedTotal: 400,
          website: "",
        },
      });
      expect(res.status()).toBe(403);
      expect(await res.json()).toMatchObject({ ok: false, code: "closed" });
    } finally {
      await setSettings({ onlineOrderFrom: "00:00", onlineOrderTo: "00:00" });
    }
  });

  /* 7b ────────────────────────────────────────────────────────── */
  test("order hours edges: Opening in N min before opening; opens at the exact minute without reload (Add then adds); closing soon shows N min left on the menu and in the cart", async ({
    browser,
  }) => {
    // Waits for a real minute turn (+ settings cache refreshes): generous.
    test.setTimeout(600_000);
    const { context, page } = await customerContext(browser, { mobile: true });
    try {
      const strip = page.getByTestId("wo-closed-menu");

      // (a) Opens in ~10 min: the strip counts down, keeps the hours and Call / WhatsApp.
      const openAt = minuteFloor(Date.now() + 10 * MIN_MS);
      const closeLater = openAt + 3 * 60 * MIN_MS;
      await setSettings({ onlineOrderFrom: pkHm(openAt), onlineOrderTo: pkHm(closeLater) });
      await openLanding(page);
      await expect(strip).toContainText(/Opening in \d+ min/, { timeout: 15_000 });
      const shown = Number((await strip.textContent())!.match(/Opening in (\d+) min/)![1]);
      // As a clock counts it (ceil), give or take the minute turning meanwhile.
      const expected = Math.ceil((openAt - Date.now()) / MIN_MS);
      expect(Math.abs(shown - expected), `shown ${shown}, expected ~${expected}`).toBeLessThanOrEqual(1);
      expect(shown).toBeLessThanOrEqual(11);
      await expect(strip).not.toContainText("We're closed now");
      await expect(strip).toContainText(`Online orders open ${pk12(openAt)} – ${pk12(closeLater)}`);
      await expect(strip.getByRole("link", { name: "Call", exact: true })).toBeVisible();
      await expect(strip.getByRole("link", { name: "WhatsApp", exact: true })).toBeVisible();
      await expect(page.getByTestId("wo-closing-soon")).toHaveCount(0);
      // Adds still bounce; the 2nd tap's closed alert says "Opening in" too.
      const add = addButton(page, SIMPLE);
      await expect(add).toBeEnabled({ timeout: 15_000 });
      await add.click();
      await expect(strip).toHaveAttribute("data-attention", "on", { timeout: 5_000 });
      await expect(basket(page)).toHaveAttribute("data-count", "0");
      await add.click();
      await expect(page.getByTestId("wo-closed-toast")).toContainText(/Opening in (\d+ min|less than a minute)/);
      await expect(basket(page)).toHaveAttribute("data-count", "0");
      await closedShotSafe(page, "5-opening-soon");

      // (b) Opens at the next minute turn: no reload, the strip goes at that
      // minute and a menu Add then adds. The settings round trip can be slow,
      // so the turn is picked with room to spare (and picked again if missed).
      let boundary = 0;
      for (const leadMs of [50_000, 110_000, 200_000]) {
        boundary = Math.ceil((Date.now() + leadMs) / MIN_MS) * MIN_MS;
        await setSettings({ onlineOrderFrom: pkHm(boundary), onlineOrderTo: pkHm(boundary + 3 * 60 * MIN_MS) });
        await openLanding(page);
        if (Date.now() < boundary - 5_000) break;
        boundary = 0; // missed it on a slow machine: pick a later turn
      }
      expect(boundary, "could not load the page before the opening minute").toBeGreaterThan(0);
      await expect(strip).toContainText(/Opening in (\d+ min|less than a minute)/);
      await expect(basket(page)).toHaveAttribute("data-count", "0");
      await expect(strip).toHaveCount(0, { timeout: Math.max(0, boundary - Date.now()) + 15_000 });
      // Not before the minute (the browser and this runner share the clock).
      expect(Date.now()).toBeGreaterThanOrEqual(boundary - 1_000);
      expect(new URL(page.url()).pathname).toBe("/");
      await addToCart(page, SIMPLE);
      await expect(basket(page)).toHaveAttribute("data-count", "1");

      // (c) Closes in ~10 min: a calm "Orders close at … · N min left" above the
      // menu and in the cart (both steps); Adds work as usual.
      const closeAt = minuteFloor(Date.now() + 10 * MIN_MS);
      await setSettings({ onlineOrderFrom: pkHm(closeAt - 6 * 60 * MIN_MS), onlineOrderTo: pkHm(closeAt) });
      await openLanding(page);
      const soon = page.getByTestId("wo-closing-soon");
      await expect(soon).toContainText(`Orders close at ${pk12(closeAt)}`, { timeout: 15_000 });
      await expect(soon).toContainText(/\d+ min left/);
      await expect(strip).toHaveCount(0);
      const b = basket(page);
      // The basket from (b) is kept (sessionStorage, same tab); fill it if this page lost it.
      if ((await b.getAttribute("data-count")) === "0") await addToCart(page, SIMPLE);
      await expect(b).not.toHaveAttribute("data-count", "0");
      await soon.scrollIntoViewIfNeeded();
      await closedShotSafe(page, "6-closing-soon");
      const sheet = await openCart(page);
      const line = sheet.getByTestId("wo-closing-cart");
      await expect(line).toContainText(new RegExp(`Orders close at ${pk12(closeAt)} · \\d+ min left`));
      await expect(sheet.getByTestId("wo-closed-alert")).toHaveCount(0);
      await toDetails(sheet);
      await expect(sheet.getByTestId("wo-closing-cart")).toContainText("min left");
      await page.waitForTimeout(400); // the sheet's rise
      await closedShotSafe(page, "7-cart-closing-soon");
    } finally {
      await context.close().catch(() => {});
      await setSettings({ onlineOrderFrom: "00:00", onlineOrderTo: "00:00" });
    }
  });

  /* 7c ────────────────────────────────────────────────────────── */
  test("order hours grace: the cart open at closing flips without reload to 'Orders closing now' and Place order still goes; the menu is closed for Adds", async ({
    browser,
  }) => {
    test.setTimeout(600_000);
    const { context, page } = await customerContext(browser, { mobile: true });
    try {
      // Closes at a minute turn with room to fill the cart first (picked again if missed).
      let closeAt = 0;
      for (const leadMs of [100_000, 160_000, 250_000]) {
        closeAt = Math.ceil((Date.now() + leadMs) / MIN_MS) * MIN_MS;
        await setSettings({ onlineOrderFrom: pkHm(closeAt - 6 * 60 * MIN_MS), onlineOrderTo: pkHm(closeAt) });
        await openLanding(page);
        if (Date.now() < closeAt - 40_000) break;
        closeAt = 0;
      }
      expect(closeAt, "could not load the page before the closing minute").toBeGreaterThan(0);
      await expect(page.getByTestId("wo-closing-soon")).toContainText(/Orders close at .* (\d+ min|less than a minute) left/);
      await addToCart(page, SIMPLE);
      const sheet = await openCart(page);
      await fillDetails(sheet, { type: "Pickup", name: freshName("Web Grace"), phone: freshPhone() });
      const line = sheet.getByTestId("wo-closing-cart");
      await expect(line).toContainText("left");

      // The minute turns with the sheet open: no reload, the grace line shows.
      await expect(line).toContainText("Orders closing now", { timeout: Math.max(0, closeAt - Date.now()) + 15_000 });
      expect(Date.now()).toBeGreaterThanOrEqual(closeAt - 1_000);
      await expect(sheet.getByTestId("wo-closed-alert")).toHaveCount(0);
      await page.waitForTimeout(300);
      await closedShotSafe(page, "8-cart-grace");
      // Place order inside the grace minutes: accepted (server: close + 3 min).
      expect(Date.now()).toBeLessThan(closeAt + 2 * MIN_MS);
      const id = await placeOrder(page, sheet);
      expect((await getDoc(`webOrders/${id}`))?.data.status).toBe("new");
      // Cancel it (as the customer) so no waiting order rings in later tests.
      const cancel = await fetch(`${BASE_URL}/api/public/web-order/cancel`, {
        method: "POST",
        headers: { Origin: BASE_URL, "Content-Type": "application/json" },
        body: JSON.stringify({ id, secret: await orderSecret(page, id) }),
      });
      expect(cancel.status, await cancel.clone().text()).toBe(200);

      // The menu is closed for new Adds already (the grace is for placing only).
      await openLanding(page);
      await expect(page.getByTestId("wo-closed-menu")).toBeVisible({ timeout: 15_000 });
      await expect(page.getByTestId("wo-closing-soon")).toHaveCount(0);
      const add = addButton(page, SIMPLE);
      await add.click();
      await page.waitForTimeout(1_500);
      await expect(basket(page)).toHaveAttribute("data-count", "0");
    } finally {
      await context.close().catch(() => {});
      await setSettings({ onlineOrderFrom: "00:00", onlineOrderTo: "00:00" });
    }
  });

  /* 8 ─────────────────────────────────────────────────────────── */
  test("returning customer: the latest order's name becomes the main name, the saved one becomes another name", async ({ browser }) => {
    test.setTimeout(300_000);
    const phone = freshPhone();
    const savedName = freshName("Saved Khan");
    const webName = freshName("Webby");

    // An earlier counter sale with this phone makes the saved customer.
    const { page: posP, pos } = await posPage(browser);
    await pos.addProduct(POS_ITEM);
    await posP.getByRole("button", { name: "Review bill" }).click();
    const bill = posP.getByRole("dialog", { name: "Receipt preview" });
    await expect(bill).toBeVisible();
    await bill.locator("#checkout-customer-name").fill(savedName);
    await bill.locator("#checkout-customer-phone").fill(phone);
    const sw = bill.getByRole("switch").last();
    if ((await sw.getAttribute("aria-checked")) === "true") await sw.click();
    await bill.getByRole("button", { name: "Checkout", exact: true }).click();
    await expect(bill).toBeHidden({ timeout: 15_000 });
    await waitForOne("orders", { customerName: savedName }, (d) => isTimestamp(d.data.syncedAtServer));
    await expect.poll(async () => (await getDoc(`customers/${phone}`))?.data.orderCount, { timeout: 60_000 }).toBe(1);

    const { context: cust, page } = await customerContext(browser);
    const id = await quickOrder(page, { type: "Pickup", name: webName, phone });

    const dlg = await openWebOrder(posP, webName);
    await expect(dlg).toContainText(/Returning customer · 1 order · last /);
    await expect(dlg.getByTestId("wo-order-split")).toHaveText("Website 0 · Counter 1");
    // The name given on this order is the one used; the old one is shown small.
    await expect(dlg.locator(".wo-cust-name")).toHaveText(webName);
    await expect(dlg.getByTestId("wo-saved-as")).toHaveText(`Saved as: ${savedName}`);
    await dlg.getByRole("button", { name: "15 min", exact: true }).click();
    await dlg.getByTestId("wo-confirm").click();
    await expect(dlg).toBeHidden({ timeout: 30_000 });
    await closeWebOrders(posP);

    const sale = await waitSale(id);
    expect(sale.data).toMatchObject({ customerName: webName, altCustomerName: savedName, customerKey: phone });

    // The server rebuilds the customer from the orders: the latest name leads, the old one is kept.
    await expect.poll(async () => (await getDoc(`customers/${phone}`))?.data.orderCount, { timeout: 60_000 }).toBe(2);
    const c = (await getDoc(`customers/${phone}`))!.data;
    expect(c.name).toBe(webName);
    expect(c.otherNames).toEqual([savedName]);
    expect(c.webOrderCount).toBe(1);

    // A customer saved before website orders were counted apart: opening their order has it recounted.
    await commitAdmin([updateWrite(`customers/${phone}`, {}, { mask: ["webOrderCount"] })]);
    expect((await getDoc(`customers/${phone}`))!.data.webOrderCount).toBeUndefined();
    await quickOrder(page, { type: "Pickup", name: webName, phone });
    const again = await openWebOrder(posP, webName);
    await expect(again).toContainText(/Returning customer · 2 orders · last /);
    await expect(again.getByTestId("wo-order-split")).toHaveText("Website 1 · Counter 1", { timeout: 30_000 });
    await posP.screenshot({ path: shot("pay-8-pos-returning") });
    // Leave nothing open or waiting for the next test (the POS page is shared).
    await again.getByRole("button", { name: "Cancel order", exact: true }).click();
    await again.getByRole("button", { name: "Busy", exact: true }).click();
    await expect(again).toBeHidden({ timeout: 20_000 });
    await closeWebOrders(posP);
    await cust.close();
  });

  /* 8b ────────────────────────────────────────────────────────── */
  test("same phone, two delivery orders (Ali Khan at A, then Ali at B): Admin → Customers shows Ali, other name Ali Khan, address B first then A", async ({
    browser,
  }) => {
    test.setTimeout(300_000);
    const phone = freshPhone();
    const shown = `${phone.slice(0, 4)} ${phone.slice(4)}`; // formatPhone: the POS card shows it
    const addrA = `House 1, Street 2, F-10 (${phone.slice(-4)})`;
    const addrB = `Flat 9, Block C, G-11 (${phone.slice(-4)})`;
    const { context: cust, page } = await customerContext(browser);
    const { page: posP } = await posPage(browser);
    const owner = await newSession(browser, "owner");
    try {
      const delivery = async (name: string, address: string) => {
        await openLanding(page);
        await addToCart(page, SIMPLE);
        const sheet = await openCart(page);
        await fillDetails(sheet, { type: "Delivery", name, phone, address });
        return placeOrder(page, sheet);
      };
      const confirm = async (id: string) => {
        const dlg = await openWebOrder(posP, shown);
        await dlg.getByRole("button", { name: "30 min", exact: true }).click();
        await dlg.getByTestId("wo-confirm").click();
        await expect(dlg).toBeHidden({ timeout: 30_000 });
        await closeWebOrders(posP);
        return waitSale(id);
      };

      // 1st order: "Ali Khan", address A.
      const id1 = await delivery("Ali Khan", addrA);
      // Only a website order so far: nobody in the customer list before Confirm.
      const row = owner.page.locator(`[data-customer="${phone}"]`);
      await owner.page.goto("/admin/customers");
      await owner.page.getByPlaceholder("Search name or phone…").fill(phone.slice(-7));
      await expect(owner.page.locator("[data-customer]")).toHaveCount(0, { timeout: 30_000 });
      expect(await getDoc(`customers/${phone}`)).toBeNull();
      const sale1 = await confirm(id1);
      expect(sale1.data).toMatchObject({ customerName: "Ali Khan", deliveryAddress: addrA, customerKey: phone });
      await expect.poll(async () => (await getDoc(`customers/${phone}`))?.data.orderCount, { timeout: 60_000 }).toBe(1);

      // 2nd order, same phone: "Ali", address B (the checkout opens on "Ordering as Ali Khan" → Change).
      const id2 = await delivery("Ali", addrB);
      const dlg = await openWebOrder(posP, shown);
      await expect(dlg).toContainText(/Returning customer · 1 order · last /);
      // Waiting for Confirm: the saved customer still has the old name and address, one order.
      expect((await getDoc(`customers/${phone}`))!.data).toMatchObject({ name: "Ali Khan", addresses: [addrA], orderCount: 1 });
      await expect(dlg.locator(".wo-cust-name")).toHaveText("Ali");
      await expect(dlg.getByTestId("wo-saved-as")).toHaveText("Saved as: Ali Khan");
      await dlg.getByRole("button", { name: "30 min", exact: true }).click();
      await dlg.getByTestId("wo-confirm").click();
      await expect(dlg).toBeHidden({ timeout: 30_000 });
      await closeWebOrders(posP);
      const sale2 = await waitSale(id2);
      expect(sale2.data).toMatchObject({ customerName: "Ali", altCustomerName: "Ali Khan", deliveryAddress: addrB });

      // The customer record: the latest order's name and address lead, the older ones are kept.
      await expect.poll(async () => (await getDoc(`customers/${phone}`))?.data.orderCount, { timeout: 60_000 }).toBe(2);
      const c = (await getDoc(`customers/${phone}`))!.data;
      expect(c.name).toBe("Ali");
      expect(c.otherNames).toEqual(["Ali Khan"]);
      expect(c.addresses).toEqual([addrB, addrA]);

      // Admin → Customers: the list and the sheet say the same.
      const op = owner.page;
      await op.goto("/admin/customers");
      await op.getByPlaceholder("Search name or phone…").fill(phone.slice(-7));
      await expect(row).toBeVisible({ timeout: 30_000 });
      await expect(row).toContainText("Ali");
      await row.click();
      const sheet = op.getByRole("dialog", { name: "Ali", exact: true });
      await expect(sheet).toBeVisible();
      await expect(sheet.locator("#customer-sheet-title")).toHaveText("Ali");
      await expect(sheet.getByTestId("customer-other-names")).toHaveText("Ali Khan");
      // Name card: the current name, who wrote it (the customer, on the website), the history folded.
      // The header says what the two colours mean.
      await expect(sheet.getByTestId("customer-source-legend")).toContainText("Written by admin / staff");
      await expect(sheet.getByTestId("customer-source-legend")).toContainText("Written by the customer (website)");
      const nameCard = sheet.getByTestId("customer-name-card");
      await expect(nameCard.getByTestId("customer-source").first()).toContainText("Customer · on the website");
      await nameCard.getByTestId("customer-name-history").locator("summary").click();
      const nameRows = nameCard.getByTestId("customer-name-row");
      await expect(nameRows).toHaveCount(2);
      await expect(nameRows.first()).toContainText("Ali");
      await expect(nameRows.first()).toContainText("Current");
      await expect(nameRows.nth(1)).toContainText("Ali Khan");
      await expect(nameRows.nth(1).getByTestId("customer-source")).toContainText("Customer · on the website");
      // Address card: the latest address, history newest first.
      const addrCard = sheet.getByTestId("customer-address-card");
      await expect(addrCard.getByTestId("customer-address-current")).toContainText("Flat 9, Block C");
      await addrCard.getByTestId("customer-address-history").locator("summary").click();
      await expect(addrCard.getByTestId("customer-address")).toHaveCount(2);
      await expect(addrCard.getByTestId("customer-address").first()).toContainText("Latest");
      await expect(addrCard.getByTestId("customer-address").nth(1)).toContainText("House 1, Street 2");
      await addrCard.scrollIntoViewIfNeeded();
      await op.screenshot({ path: shot("16-admin-customer-history") });
      await expect(sheet.getByTestId("customer-orders")).toContainText("Ali Khan");

      // Admin → Orders: "Order from" tells website orders from counter ones, with how many of each.
      await op.goto("/admin/orders");
      const source = op.getByTestId("orders-source");
      await expect(source).toBeEnabled({ timeout: 30_000 });
      await op.locator('.admin-filter-panel input[type="search"]').fill(phone);
      await expect(source.locator('option[value="web"]')).toHaveText("Website (2)", { timeout: 30_000 });
      await expect(source.locator('option[value="counter"]')).toHaveText("Counter (0)");
      await source.selectOption("web");
      await expect(op.getByTestId("orders-count")).toHaveText("2");
      await source.selectOption("counter");
      await expect(op.getByTestId("orders-count")).toHaveText("0");
      await op.locator('.admin-filter-panel input[type="search"]').fill("");
      await source.selectOption("web");
      await op.screenshot({ path: shot("18-admin-orders-web") });
      await op.setViewportSize({ width: 390, height: 844 });
      await op.waitForTimeout(400);
      expect(await op.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
      await op.screenshot({ path: shot("18b-admin-orders-web-390") });
    } finally {
      await owner.context.close().catch(() => {});
      await cust.close().catch(() => {});
    }
  });

  /* 8c ────────────────────────────────────────────────────────── */
  test("never confirmed → the customer list is untouched: a new number is not added, a saved one keeps name, address and count", async ({
    browser,
  }) => {
    test.setTimeout(240_000);
    const phone = freshPhone();
    const shown = `${phone.slice(0, 4)} ${phone.slice(4)}`;
    const addrA = `House 5, Street 7, F-8 (${phone.slice(-4)})`;
    const { context: cust, page } = await customerContext(browser);
    const { page: posP } = await posPage(browser);
    const delivery = async (name: string, address: string) => {
      await openLanding(page);
      await addToCart(page, SIMPLE);
      const sheet = await openCart(page);
      await fillDetails(sheet, { type: "Delivery", name, phone, address });
      return placeOrder(page, sheet);
    };
    const cancelAtCounter = async (id: string) => {
      const dlg = await openWebOrder(posP, shown);
      await dlg.getByRole("button", { name: "Cancel order", exact: true }).click();
      await dlg.getByRole("button", { name: "Busy", exact: true }).click();
      await expect(dlg).toBeHidden({ timeout: 20_000 });
      await expect.poll(async () => (await getDoc(`webOrders/${id}`))?.data.status, { timeout: 30_000 }).toBe("cancelled");
      await closeWebOrders(posP);
      expect(await getDoc(`orders/web_${id}`)).toBeNull();
    };
    const token = await staffToken();
    /** The counter's own "recount" for this number: finds nothing to add from an unconfirmed order. */
    const recount = async () => {
      const res = await posP.request.post("/api/customers/reconcile", {
        headers: { authorization: `Bearer ${token.idToken}` },
        data: { keys: [phone] },
      });
      expect(res.status(), await res.text()).toBe(200);
    };

    await cancelAtCounter(await delivery("Nobody Yet", addrA));
    await recount();
    expect(await getDoc(`customers/${phone}`)).toBeNull();

    // Now a saved customer (confirmed once), then another order that is cancelled unconfirmed.
    const id = await delivery("Sana", addrA);
    const dlg = await openWebOrder(posP, shown);
    await dlg.getByRole("button", { name: "30 min", exact: true }).click();
    await dlg.getByTestId("wo-confirm").click();
    await expect(dlg).toBeHidden({ timeout: 30_000 });
    await closeWebOrders(posP);
    await waitSale(id);
    await expect.poll(async () => (await getDoc(`customers/${phone}`))?.data.orderCount, { timeout: 60_000 }).toBe(1);
    await cancelAtCounter(await delivery("Someone Else", `Other House 9 (${phone.slice(-4)})`));
    await recount();
    const c = (await getDoc(`customers/${phone}`))!.data;
    expect(c).toMatchObject({ name: "Sana", addresses: [addrA], otherNames: [], orderCount: 1 });
    await cust.close();
  });

  /* 9 ─────────────────────────────────────────────────────────── */
  test("account button: after an order it shows the customer; My orders keeps a cancelled order too; Not you? keeps the orders; Log out forgets this phone and the button goes", async ({
    browser,
  }) => {
    test.setTimeout(240_000);
    const name = freshName("Web Forget");
    const first = name.split(" ")[0]!;
    const phone = freshPhone();
    const ids: string[] = [];
    const { context, page } = await customerContext(browser, { width: 1440 });
    const account = page.getByTestId("wo-account");
    try {
      // A phone that remembers nothing: no account button.
      await openLanding(page);
      await expect(page.locator(".landing-nav .lang-toggle-btn").first()).toBeVisible();
      await expect(account).toHaveCount(0);
      // The staff Login is only in the staff build. `pnpm --filter web dev` (the e2e
      // server) is the staff build on localhost; a customer build / customer host
      // (NEXT_PUBLIC_CUSTOMER_MODE=true, brovobites.com, dev.brovobites.com — the
      // same isCustomerMode() as the middleware) never shows it: set
      // E2E_CUSTOMER_MODE=true when running against one.
      if (process.env.E2E_CUSTOMER_MODE === "true") {
        await expect(page.getByTestId("landing-staff-login")).toHaveCount(0);
      } else {
        await expect(page.getByTestId("landing-staff-login")).toBeVisible();
      }

      ids.push(await quickOrder(page, { type: "Pickup", name, phone }));
      await expect(page.getByTestId("wo-status-place")).toContainText("Pick up from");
      await expect(page.getByTestId("wo-status-place-maps")).toHaveAttribute("href", /google\.com\/maps/);
      await page.screenshot({ path: basketShot("desktop-8-status-pickup"), fullPage: true });
      // The order page's header now has the account button with the first name.
      await expect(account).toBeVisible();
      await expect(account).toHaveText(first);
      await expect(account).toHaveAttribute("aria-label", `My account: ${name}`);

      // A second order, cancelled by the customer: it stays in My orders.
      ids.push(await quickOrder(page, { type: "Pickup", name, phone }));
      await page.getByTestId("wo-cancel-btn").click();
      await page.getByTestId("wo-cancel-confirm").click();
      await expect(statusChip(page)).toHaveText("Cancelled", { timeout: 20_000 });

      // Account menu (menu page): saved name + number, My orders (2).
      await openLanding(page);
      await account.click();
      const sheet = page.getByTestId("wo-account-sheet");
      await expect(sheet).toBeVisible();
      await expect(page.getByRole("dialog", { name: "My account" })).toBeVisible();
      await expect(sheet.getByTestId("wo-account-name")).toHaveText(name);
      await expect(sheet.getByTestId("wo-account-phone")).toHaveText(`${phone.slice(0, 4)} ${phone.slice(4)}`);
      await expect(sheet.getByTestId("wo-account-count")).toHaveText("2");
      await page.screenshot({ path: basketShot("desktop-9a-account-sheet") });
      await sheet.getByTestId("wo-account-orders").click();
      await page.waitForURL(/\/orders$/);

      // My orders: newest first — the cancelled one, then the waiting one.
      const rows = page.getByTestId("wo-order-row");
      await expect(rows).toHaveCount(2, { timeout: 30_000 });
      await expect(rows.nth(0)).toHaveAttribute("href", `/orders/${ids[1]}`);
      await expect(rows.nth(0).locator(".wo-status-chip")).toHaveText("Cancelled", { timeout: 30_000 });
      await expect(rows.nth(0)).toContainText("Pickup");
      await expect(rows.nth(1)).toHaveAttribute("href", `/orders/${ids[0]}`);
      await expect(rows.nth(1).locator(".wo-status-chip")).toHaveText("Waiting");
      await expect(page.getByText("Every order placed on this phone in the last 90 days.")).toBeVisible();

      // Next order on this phone: the details come back…
      await openLanding(page);
      await addToCart(page, SIMPLE);
      const cart = await openCart(page);
      await toDetails(cart);
      const nameField = cart.getByLabel("Name", { exact: true });
      const phoneField = cart.getByLabel("Mobile number", { exact: true });
      // …as an "Ordering as" card (name + number); the fields stay closed behind it.
      const contact = cart.getByTestId("wo-contact-card");
      await expect(contact).toContainText("Ordering as");
      await expect(cart.getByTestId("wo-contact-name")).toHaveText(name);
      await expect(cart.getByTestId("wo-contact-phone")).toHaveText(`${phone.slice(0, 4)} ${phone.slice(4)}`);
      await expect(nameField).toHaveCount(0);
      await expect(phoneField).toHaveCount(0);
      const notYou = cart.getByTestId("wo-not-you");
      await expect(notYou).toHaveText("Not you? Log out");
      await page.screenshot({ path: basketShot("desktop-9c-checkout-ordering-as") });
      // Change opens them, filled in and editable.
      await cart.getByTestId("wo-contact-change").click();
      await expect(contact).toHaveCount(0);
      await expect(nameField).toHaveValue(name);
      await expect(phoneField).toHaveValue(phone);
      await expect(nameField).toBeFocused();
      // A different number: "We'll remember this new number on this phone."
      await expect(cart.getByTestId("wo-new-number")).toHaveCount(0);
      await phoneField.fill(freshPhone());
      await expect(cart.getByTestId("wo-new-number")).toHaveText("We'll remember this new number on this phone.");
      await phoneField.fill(phone);
      await expect(cart.getByTestId("wo-new-number")).toHaveCount(0);
      await page.keyboard.press("Escape");
      await expect(cart).toBeHidden();

      // A saved number that no longer passes (old data): Place order opens the card and focuses Mobile.
      const saved = await page.evaluate(() => localStorage.getItem("bravobites.web-customer.v1"));
      await page.evaluate(() => {
        const k = "bravobites.web-customer.v1";
        localStorage.setItem(k, JSON.stringify({ ...JSON.parse(localStorage.getItem(k)!), phone: "12345" }));
      });
      await page.reload();
      await expect(basket(page)).toHaveAttribute("data-count", "1", { timeout: 45_000 });
      const bad = await openCart(page);
      await toDetails(bad);
      await expect(bad.getByTestId("wo-contact-phone")).toHaveText("12345");
      await bad.getByRole("button", { name: /^Place order/ }).click();
      await expect(bad.getByTestId("wo-contact-card")).toHaveCount(0);
      await expect(bad.getByLabel("Mobile number", { exact: true })).toBeFocused();
      await expect(bad.getByLabel("Mobile number", { exact: true })).toHaveAttribute("aria-invalid", "true");
      await page.keyboard.press("Escape");
      await expect(bad).toBeHidden();
      await page.evaluate((v) => localStorage.setItem("bravobites.web-customer.v1", v!), saved);
      await page.reload();
      await expect(basket(page)).toHaveAttribute("data-count", "1", { timeout: 45_000 });

      const again = await openCart(page);
      await toDetails(again);
      await expect(again.getByTestId("wo-contact-card")).toBeVisible();
      // "Not you? Log out" asks first (the account menu's box); Cancel keeps everything.
      await again.getByTestId("wo-not-you").click();
      await expect(again.getByText("Log out on this phone? Your orders stay with the restaurant.")).toBeVisible();
      await again.getByTestId("wo-not-you-cancel").click();
      await expect(again.getByTestId("wo-contact-card")).toBeVisible();
      expect(await page.evaluate(() => localStorage.getItem("bravobites.web-customer.v1"))).not.toBeNull();
      await page.keyboard.press("Escape");
      await expect(again).toBeHidden();
      await expect(account).toHaveText(first);

      // My orders: Log out asks first; Cancel keeps everything.
      await page.goto("/orders");
      await expect(rows).toHaveCount(2, { timeout: 30_000 });
      await page.getByTestId("wo-logout").click();
      await expect(page.getByText("Log out on this phone? Your orders stay with the restaurant.")).toBeVisible();
      await page.getByTestId("wo-logout-cancel").click();
      await expect(rows).toHaveCount(2);

      // Log out from the header's account menu.
      await account.click();
      await page.getByTestId("wo-account-logout").click();
      await expect(sheet.getByText("Log out on this phone? Your orders stay with the restaurant.")).toBeVisible();
      await page.screenshot({ path: basketShot("desktop-9b-account-logout-ask") });
      await page.getByTestId("wo-account-logout-confirm").click();
      await expect(page.getByTestId("wo-logged-out")).toHaveText("Logged out");
      await expect(sheet).toHaveCount(0);
      await expect(account).toHaveCount(0);
      await expect(rows).toHaveCount(0);
      await expect(page.getByTestId("wo-orders-empty")).toContainText("No orders on this phone yet.");
      await expect(page.getByRole("link", { name: "Browse the menu" })).toBeVisible();
      await page.screenshot({ path: basketShot("desktop-9-orders-forgotten") });
      expect(
        await page.evaluate(() => [
          localStorage.getItem("bravobites.web-customer.v1"),
          localStorage.getItem("bravobites.web-orders.v1"),
        ]),
      ).toEqual([null, null]);
      await page.reload();
      await expect(page.getByText("No orders on this phone yet.")).toBeVisible();
      await expect(rows).toHaveCount(0);
      await expect(page.getByTestId("wo-logout")).toHaveCount(0);
      await expect(account).toHaveCount(0);
      // The cart is kept; no account button on the menu either.
      await page.goto("/");
      await expect(basket(page)).toHaveAttribute("data-count", "1", { timeout: 45_000 });
      await expect(account).toHaveCount(0);
    } finally {
      await context.close();
      // Don't leave a waiting order for the next specs' POS.
      if (ids.length) await commitAdmin(ids.map((id) => deleteWrite(`webOrders/${id}`)));
    }
  });

  /* 9b ────────────────────────────────────────────────────────── */
  test("account button on a phone: icon + first name in the menu header, icon only on the order pages; the sheet is a bottom sheet; checkout Not you? Log out blanks the details", async ({
    browser,
  }) => {
    test.setTimeout(180_000);
    const name = freshName("Web Phone");
    const { context, page } = await customerContext(browser, { mobile: true });
    let id = "";
    try {
      await openLanding(page);
      await addToCart(page, SIMPLE);
      const cart = await openCart(page);
      await fillDetails(cart, { type: "Pickup", name, phone: freshPhone() });
      id = await placeOrder(page, cart);
      const account = page.getByTestId("wo-account");
      await expect(account).toBeVisible();
      // Order pages: the name is visually hidden next to "Back to menu" (still its label).
      await expect(account.locator(".wo-account-btn-name")).toHaveCSS("position", "absolute");
      await openLanding(page);
      await expect(account).toHaveText(name.split(" ")[0]!);
      const box = (await account.boundingBox())!;
      expect(box.x + box.width).toBeLessThanOrEqual(page.viewportSize()!.width);
      await account.click();
      const sheet = page.getByTestId("wo-account-sheet");
      await expect(sheet).toBeVisible();
      await expect(sheet.getByTestId("wo-account-count")).toHaveText("1");
      await page.screenshot({ path: basketShot("mobile-9-account-sheet") });
      // No sideways scroll with the button in the header.
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
      await page.keyboard.press("Escape");
      await expect(sheet).toHaveCount(0);

      // Checkout on a phone: "Ordering as" card; "Not you? Log out" → confirm → blank fields, no card.
      await addToCart(page, SIMPLE);
      const again = await openCart(page);
      await toDetails(again);
      const contact = again.getByTestId("wo-contact-card");
      await expect(contact).toBeVisible();
      await expect(again.getByTestId("wo-contact-name")).toHaveText(name);
      // Measured once step 2's slide-in (translateX 28px → 0) has settled.
      await expect
        .poll(async () => {
          const b = (await contact.boundingBox())!;
          return b.x + b.width;
        })
        .toBeLessThanOrEqual(page.viewportSize()!.width);
      await again.getByTestId("wo-not-you").click();
      await expect(again.getByText("Log out on this phone? Your orders stay with the restaurant.")).toBeVisible();
      await page.screenshot({ path: basketShot("mobile-9c-checkout-not-you-ask") });
      await again.getByTestId("wo-not-you-confirm").click();
      await expect(contact).toHaveCount(0);
      await expect(again.getByTestId("wo-not-you")).toHaveCount(0);
      const nameField = again.getByLabel("Name", { exact: true });
      await expect(nameField).toHaveValue("");
      await expect(again.getByLabel("Mobile number", { exact: true })).toHaveValue("");
      await expect(nameField).toBeFocused();
      await expect(page.getByTestId("wo-logged-out")).toHaveText("Logged out");
      expect(
        await page.evaluate(() => [
          localStorage.getItem("bravobites.web-customer.v1"),
          localStorage.getItem("bravobites.web-orders.v1"),
        ]),
      ).toEqual([null, null]);
      await page.screenshot({ path: basketShot("mobile-9d-checkout-logged-out") });
      await page.keyboard.press("Escape");
      await expect(again).toBeHidden();
      await expect(account).toHaveCount(0);
    } finally {
      await context.close();
      if (id) await commitAdmin([deleteWrite(`webOrders/${id}`)]);
    }
  });

  /* 10 ────────────────────────────────────────────────────────── */
  test("customer cancels while waiting → the POS stops ringing, Today says Cancelled by customer; after confirm → too_late", async ({
    browser,
    request,
  }) => {
    test.setTimeout(300_000);
    const name = freshName("Web Self");
    const { context: cust, page } = await customerContext(browser);
    const id = await quickOrder(page, { type: "Pickup", name, phone: freshPhone() });
    await expect(statusChip(page)).toHaveText("Waiting");

    const { page: posP } = await posPage(browser);
    await expect(posP.getByTestId("web-orders-banner")).toContainText("1 new web order", { timeout: 30_000 });
    await expect(posP).toHaveTitle(/^\(1\) /);

    // A wrong secret can't cancel it.
    const wrong = await request.post("/api/public/web-order/cancel", {
      headers: { Origin: BASE_URL, "Content-Type": "application/json" },
      data: { id, secret: "z".repeat(40) },
    });
    expect(wrong.status()).toBe(404);
    expect(await wrong.json()).toMatchObject({ ok: false, code: "not_found" });

    // The customer: Cancel order → Keep my order → Cancel order → Yes.
    await expect(page.getByTestId("wo-help")).toContainText("Need help? Call or WhatsApp us.");
    await expect(page.getByTestId("wo-help").getByRole("link", { name: /Call/ })).toHaveAttribute("href", /^tel:/);
    await page.getByTestId("wo-cancel-btn").click();
    await page.getByTestId("wo-cancel-keep").click();
    await expect(page.getByTestId("wo-cancel-btn")).toBeVisible();
    await page.getByTestId("wo-cancel-btn").click();
    await page.screenshot({ path: shot("10-customer-cancel-ask") });
    await page.getByTestId("wo-cancel-confirm").click();
    await expect(statusChip(page)).toHaveText("Cancelled", { timeout: 20_000 });
    await expect(page.locator(".wo-status-end")).toContainText("You cancelled this order.");
    await expect(page.getByTestId("wo-cancel")).toHaveCount(0);
    // Their own cancel is not announced back to them.
    await expect(page.getByTestId("wo-toast")).toHaveCount(0);
    await page.screenshot({ path: shot("10b-customer-cancelled") });

    const doc = (await getDoc(`webOrders/${id}`))!.data;
    expect(doc).toMatchObject({ status: "cancelled", cancelReason: "customer", handledBy: "customer" });
    expect(isTimestamp(doc.handledAt)).toBe(true);

    // The counter stops ringing (banner, title count and chime share one count).
    await expect(posP.getByTestId("web-orders-banner")).toBeHidden({ timeout: 30_000 });
    await expect(posP).not.toHaveTitle(/^\(\d+\) /);
    // …and is told the customer cancelled it (with the cancel sound), until OK.
    // (Earlier tests' customer cancels may still be listed above it: they stay until OK.)
    const cancelLine = posP.getByTestId("web-orders-cancel-banner").filter({ hasText: name });
    // The same 4-digit ref as on the customer's page (no order number before Confirm).
    const ref = ((await page.getByTestId("wo-order-ref").textContent()) ?? "").replace(/\D/g, "");
    expect(ref).toMatch(/^\d{4}$/);
    await expect(cancelLine).toContainText(`Order ${ref} cancelled by the customer: ${name}`, { timeout: 30_000 });
    await posP.screenshot({ path: shot("10d-pos-customer-cancel-line") });
    await cancelLine.getByRole("button", { name: "OK", exact: true }).click();
    await expect(cancelLine).toHaveCount(0);
    const list = await openWebOrders(posP);
    await list.getByRole("tab", { name: /^Today/ }).click();
    const card = list.locator(".wo-card", { hasText: name });
    await expect(card).toContainText("Cancelled by customer", { timeout: 20_000 });
    await expect(card.getByTestId("wo-cancel-sale")).toHaveCount(0);
    await posP.screenshot({ path: shot("10c-pos-cancelled-by-customer") });
    await closeWebOrders(posP);
    expect(await getDoc(`orders/web_${id}`)).toBeNull();

    // Again: the counter confirms first → the customer can only call.
    const name2 = freshName("Web Late");
    const id2 = await quickOrder(page, { type: "Pickup", name: name2, phone: freshPhone() });
    const secret2 = await orderSecret(page, id2);
    const dlg = await openWebOrder(posP, name2);
    await dlg.getByRole("button", { name: "15 min", exact: true }).click();
    await dlg.getByTestId("wo-confirm").click();
    await expect(dlg).toBeHidden({ timeout: 30_000 });
    await closeWebOrders(posP);
    await expect.poll(async () => (await getDoc(`webOrders/${id2}`))?.data.status, { timeout: 20_000 }).toBe("confirmed");

    const late = await request.post("/api/public/web-order/cancel", {
      headers: { Origin: BASE_URL, "Content-Type": "application/json" },
      data: { id: id2, secret: secret2 },
    });
    expect(late.status()).toBe(409);
    expect(await late.json()).toMatchObject({ ok: false, code: "too_late" });
    expect((await getDoc(`webOrders/${id2}`))?.data.status).toBe("confirmed");

    await expect(async () => {
      await page.reload();
      await expect(statusChip(page)).toHaveText("Confirmed", { timeout: 5_000 });
    }).toPass({ timeout: 60_000, intervals: [2_000, 4_000] });
    await expect(page.getByTestId("wo-cancel")).toHaveCount(0);
    await expect(page.getByTestId("wo-help")).toContainText("Need to cancel or change? Please call us.");
    await waitSale(id2);
    await cust.close();
  });

  /* 11 ────────────────────────────────────────────────────────── */
  test("the menu page tells the customer when the POS confirms; Picked up → Completed", async ({ browser }) => {
    test.setTimeout(300_000);
    const name = freshName("Web Toast");
    const { context: cust, page } = await customerContext(browser);
    const id = await quickOrder(page, { type: "Pickup", name, phone: freshPhone() });
    await expect(statusChip(page)).toHaveText("Waiting"); // seen as waiting on this phone

    // Back on the menu (not the status page): the background watcher.
    await openLanding(page);
    await expect(page.getByTestId("wo-toast")).toHaveCount(0);

    const { page: posP } = await posPage(browser);
    const dlg = await openWebOrder(posP, name);
    await dlg.getByRole("button", { name: "20 min", exact: true }).click();
    await dlg.getByTestId("wo-confirm").click();
    await expect(dlg).toBeHidden({ timeout: 30_000 });
    await closeWebOrders(posP);

    // One lookup every 30 s while the page is visible.
    const toast = page.getByTestId("wo-toast");
    await expect(toast).toHaveCount(1, { timeout: 50_000 });
    await expect(toast).toHaveAttribute("data-status", "confirmed");
    await expect(toast).toContainText(/confirmed · ready around \d{1,2}:\d{2} [AP]M/);
    await expect(toast.getByRole("link")).toHaveAttribute("href", `/orders/${id}`);
    await page.waitForTimeout(500); // its slide-in
    await page.screenshot({ path: shot("11-landing-toast-confirmed") });
    await waitSale(id);

    // POS Today: straight from Confirmed to Picked up.
    const list = await openWebOrders(posP);
    await list.getByRole("tab", { name: /^Today/ }).click();
    const card = list.locator(".wo-card", { hasText: name });
    await expect(card.getByTestId("wo-state-chip")).toHaveText("Confirmed");
    await expect(card.getByTestId("wo-step-ready")).toHaveText("Ready");
    // Not finished yet: Cancel order is still offered.
    await expect(card.getByTestId("wo-cancel-sale")).toBeVisible();
    await card.getByTestId("wo-step-done").click();
    await expect(card.getByTestId("wo-state-chip")).toHaveText("Done");
    await expect(card).toContainText("Picked up");
    await expect(card.getByTestId("wo-step-done")).toHaveCount(0);
    // Picked up = finished: no Cancel on the card, nor in its detail view.
    await expect(card.getByTestId("wo-cancel-sale")).toHaveCount(0);
    await card.locator(".wo-card-main").click();
    const detail = posP.getByTestId("web-order-confirm");
    await expect(detail).toBeVisible();
    await expect(detail.getByTestId("wo-cancel-sale")).toHaveCount(0);
    await expect(detail.getByRole("button", { name: "Cancel order" })).toHaveCount(0);
    await posP.keyboard.press("Escape");
    await expect(detail).toBeHidden();
    await posP.screenshot({ path: shot("11b-pos-picked-up") });
    await closeWebOrders(posP);
    await expect.poll(async () => (await getDoc(`webOrders/${id}`))?.data.fulfilment, { timeout: 30_000 }).toBe("done");

    // The landing watcher announces it too, then the status page shows Completed.
    await expect(page.getByTestId("wo-toast").filter({ hasText: "completed" })).toHaveCount(1, { timeout: 50_000 });
    await page.goto(`/orders/${encodeURIComponent(id)}`);
    await expect(statusChip(page)).toHaveText("Completed", { timeout: 30_000 });
    await expect(page.getByTestId("wo-status-thanks")).toBeVisible();
    await expect(page.locator(".wo-timeline")).toContainText("Picked up — enjoy!");
    await expect(page.getByTestId("wo-cancel")).toHaveCount(0);
    await expect(page.getByTestId("wo-notify")).toHaveCount(0);
    await page.screenshot({ path: shot("11c-status-completed"), fullPage: true });
    await cust.close();
  });

  /* 12 ────────────────────────────────────────────────────────── */
  test("Cancel order on a confirmed web order (Today) cancels its sale → the customer sees Cancelled", async ({
    browser,
  }) => {
    test.setTimeout(300_000);
    const name = freshName("Web Void");
    const { context: cust, page } = await customerContext(browser);
    const id = await quickOrder(page, { type: "Pickup", name, phone: freshPhone() });

    const { page: posP } = await posPage(browser);
    const dlg = await openWebOrder(posP, name);
    await dlg.getByRole("button", { name: "15 min", exact: true }).click();
    await dlg.getByTestId("wo-confirm").click();
    await expect(dlg).toBeHidden({ timeout: 30_000 });
    const sale = await waitSale(id);
    await expect(async () => {
      await page.reload();
      await expect(statusChip(page)).toHaveText("Confirmed", { timeout: 5_000 });
    }).toPass({ timeout: 60_000, intervals: [2_000, 4_000] });

    // Today → Cancel order → the sale's own sheet → Cancel order.
    const list = await openWebOrders(posP);
    await list.getByRole("tab", { name: /^Today/ }).click();
    const card = list.locator(".wo-card", { hasText: name });
    await card.getByTestId("wo-cancel-sale").click();
    await expect(list).toBeHidden();
    const sheet = orderSheet(posP);
    await expect(sheet).toBeVisible();
    // The web order's own sale (its number; the name sits in an input).
    await expect(sheet.locator("header h3.font-mono")).toContainText(String(sale.data.orderNumber).padStart(4, "0"));
    await sheet.getByRole("button", { name: "Cancel order" }).click();
    await confirmAlert(posP, "Cancel this order?");
    await acknowledgeSuccess(posP, "Order cancelled");
    await expect.poll(async () => (await getDoc(`orders/web_${id}`))?.data.status, { timeout: 45_000 }).toBe("cancelled");

    // Back to Web orders, on Today: the card says the sale is cancelled.
    const back = posP.getByTestId("web-orders-dialog");
    await expect(back).toBeVisible();
    await expect(back.getByRole("tab", { name: /^Today/ })).toHaveAttribute("aria-selected", "true");
    const again = back.locator(".wo-card", { hasText: name });
    await expect(again.getByTestId("wo-state-chip")).toHaveText("Sale cancelled", { timeout: 20_000 });
    await expect(again.getByTestId("wo-step-done")).toHaveCount(0);
    await posP.screenshot({ path: shot("12-pos-sale-cancelled") });
    await closeWebOrders(posP);

    await expect(async () => {
      await page.reload();
      await expect(statusChip(page)).toHaveText("Cancelled", { timeout: 5_000 });
    }).toPass({ timeout: 60_000, intervals: [2_000, 4_000] });
    await page.screenshot({ path: shot("12b-status-sale-cancelled") });
    await cust.close();
  });

  /* 13 ────────────────────────────────────────────────────────── */
  test("push routes: notify needs a staff token and answers ok; key + subscribe guard their input", async ({
    browser,
    request,
  }) => {
    test.setTimeout(180_000);
    const name = freshName("Web Push");
    const { context: cust, page } = await customerContext(browser);
    const id = await quickOrder(page, { type: "Pickup", name, phone: freshPhone() });
    const secret = await orderSecret(page, id);
    await cust.close();
    try {
      const staff = await staffToken();
      const notify = (body: Json, token?: string) =>
        request.post("/api/web-order/notify", {
          headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
          data: body,
        });

      expect((await notify({ id })).status()).toBe(401);
      const ok = await notify({ id }, staff.idToken);
      expect(ok.status(), await ok.text()).toBe(200);
      expect(await ok.json()).toEqual({ ok: true, sent: 0 }); // nobody subscribed
      const missing = await notify({ id: `e2e-missing-${Date.now().toString(36)}` }, staff.idToken);
      expect(missing.status()).toBe(404);
      expect((await notify({ id: "bad id!" }, staff.idToken)).status()).toBe(400);

      // The VAPID public key (made on first use, in the emulator).
      const key = await request.get("/api/public/web-push/key");
      expect(key.status()).toBe(200);
      const k = (await key.json()) as { ok: boolean; publicKey?: string };
      expect(k.ok).toBe(true);
      expect(k.publicKey).toMatch(/^[A-Za-z0-9_-]{80,}$/);

      // Subscribe: only a real push service, only with the order's secret.
      const sub = (endpoint: string, s = secret) =>
        request.post("/api/public/web-push/subscribe", {
          headers: { Origin: BASE_URL, "Content-Type": "application/json" },
          data: { id, secret: s, subscription: { endpoint, keys: { p256dh: "B".repeat(87), auth: "A".repeat(22) } } },
        });
      expect((await sub("https://evil.example.com/push/abc")).status()).toBe(400);
      expect((await sub("https://fcm.googleapis.com/fcm/send/abc", "q".repeat(40))).status()).toBe(404);
    } finally {
      await commitAdmin([deleteWrite(`webOrders/${id}`)]);
    }
  });

  /* 14 ────────────────────────────────────────────────────────── */
  test("Place order asks for notifications on the tap (once), then this order's alerts are on without another tap", async ({
    browser,
  }) => {
    test.setTimeout(180_000);
    const name = freshName("Web Ask");
    const { context: cust, page } = await customerContext(browser);
    await cust.grantPermissions(["notifications"]);
    // Headless Chromium has no real push service (and dev has no service
    // worker): the browser's prompt and the push subscription are stubbed;
    // the page code around them (when it asks, what it sends) is real.
    await cust.addInitScript(() => {
      type W = Window & { __e2eAsk?: { calls: number; active: boolean | null } };
      const w = window as W;
      const PERM = "e2e-notif-perm";
      const read = () => {
        try {
          return localStorage.getItem(PERM) || "default";
        } catch {
          return "default";
        }
      };
      Object.defineProperty(Notification, "permission", { configurable: true, get: read });
      Notification.requestPermission = () => {
        const ua = (navigator as Navigator & { userActivation?: { isActive: boolean } }).userActivation;
        w.__e2eAsk = { calls: (w.__e2eAsk?.calls ?? 0) + 1, active: ua ? ua.isActive : null };
        // The customer answers a moment later (the order is already on its way).
        return new Promise((resolve) =>
          window.setTimeout(() => {
            localStorage.setItem(PERM, "granted");
            resolve("granted");
          }, 1200),
        );
      };
      let current: unknown = null;
      const reg = {
        active: {},
        showNotification: async () => {},
        pushManager: {
          getSubscription: async () => current,
          subscribe: async (o: { applicationServerKey: Uint8Array }) => {
            current = {
              endpoint: "https://fcm.googleapis.com/fcm/send/e2e-stub",
              options: { applicationServerKey: o.applicationServerKey.buffer },
              toJSON: () => ({
                endpoint: "https://fcm.googleapis.com/fcm/send/e2e-stub",
                keys: { p256dh: "B".repeat(87), auth: "A".repeat(22) },
              }),
              unsubscribe: async () => true,
            };
            return current;
          },
        },
      };
      ServiceWorkerContainer.prototype.getRegistration = (async () =>
        reg) as unknown as ServiceWorkerContainer["getRegistration"];
    });
    const subscribes: { id?: string; secret?: string; subscription?: { endpoint?: string } }[] = [];
    await page.route("**/api/public/web-push/subscribe", async (route) => {
      subscribes.push(route.request().postDataJSON());
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true }) });
    });

    let id = "";
    try {
      await openLanding(page);
      await addToCart(page, SIMPLE);
      const sheet = await openCart(page);
      await fillDetails(sheet, { type: "Pickup", name, phone: freshPhone() });
      // A quiet heads-up before the browser's prompt.
      await expect(sheet.getByTestId("wo-alerts-note")).toHaveText(
        "Tap Allow for order alerts",
      );
      expect(await page.evaluate(() => (window as Window & { __e2eAsk?: unknown }).__e2eAsk ?? null)).toBeNull();
      await page.screenshot({ path: shot("14-checkout-alerts-note") });
      id = await placeOrder(page, sheet);

      // Asked once, on the tap itself (a user gesture), not on page load.
      const ask = await page.evaluate(() => (window as Window & { __e2eAsk?: { calls: number; active: boolean | null } }).__e2eAsk);
      expect(ask?.calls).toBe(1);
      expect(ask?.active).toBe(true);

      // Allowed → this order is subscribed with its secret, no "Notify me" tap.
      const notify = page.getByTestId("wo-notify");
      await expect(notify).toHaveAttribute("data-state", "on", { timeout: 20_000 });
      await expect(notify).toContainText("Alerts are on for this order.");
      await expect(notify.getByTestId("wo-notify-btn")).toHaveCount(0);
      const secret = await orderSecret(page, id);
      expect(subscribes.length).toBe(1);
      expect(subscribes[0]).toMatchObject({ id, secret, subscription: { endpoint: "https://fcm.googleapis.com/fcm/send/e2e-stub" } });
      await page.screenshot({ path: shot("14b-status-alerts-on") });

      // Reloaded: still on, nothing asked or sent again.
      await page.reload();
      await expect(page.getByTestId("wo-notify")).toHaveAttribute("data-state", "on", { timeout: 20_000 });
      expect(await page.evaluate(() => (window as Window & { __e2eAsk?: unknown }).__e2eAsk ?? null)).toBeNull();
      expect(subscribes.length).toBe(1);

      // The next checkout doesn't ask again (allowed now): no heads-up either.
      await openLanding(page);
      await addToCart(page, SIMPLE);
      const again = await openCart(page);
      await toDetails(again);
      await expect(again.getByTestId("wo-alerts-note")).toHaveCount(0);
    } finally {
      await cust.close();
      if (id) await commitAdmin([deleteWrite(`webOrders/${id}`)]);
    }
  });

  /* 14 ────────────────────────────────────────────────────────── */
  test("alerts strip: not asked yet → 'Turn on web order alerts'; Later hides it for this tab; a new session shows it again; Turn on asks once and hides it; blocked → how-to hint; allowed → never shown", async ({
    browser,
  }) => {
    test.setTimeout(240_000);
    const STRIP = "wo-alerts-onboard";
    /** The POS is up (menu + settings come in together); give the strip a moment to appear if it would. */
    const settle = (page: Page) => page.waitForTimeout(1_500);

    // 1) A fresh browser, nothing asked: the strip shows; Later hides it.
    const first = await newSession(browser, "staff");
    try {
      await stubPrinting(first.page);
      const pos = new Pos(first.page);
      await pos.goto();
      const strip = first.page.getByTestId(STRIP);
      await expect(strip).toBeVisible({ timeout: 30_000 });
      await expect(strip).toContainText("Turn on web order alerts");
      await expect(strip).toContainText("Ring + Mac notification when a website order arrives");
      await expect(strip.getByTestId("wo-alerts-on")).toHaveText("Turn on");
      await expect(strip.getByTestId("wo-alerts-later")).toHaveText("Later");
      await first.page.screenshot({ path: shot("14a-alerts-strip") });

      await strip.getByTestId("wo-alerts-later").click();
      await expect(strip).toHaveCount(0);
      // Same tab (sessionStorage): still hidden after going to /pos again and after a reload.
      await pos.goto();
      await settle(first.page);
      await expect(first.page.getByTestId(STRIP)).toHaveCount(0);
      await first.page.reload();
      await expect(first.page.locator(".pos-product-card").first()).toBeVisible({ timeout: 45_000 });
      await settle(first.page);
      await expect(first.page.getByTestId(STRIP)).toHaveCount(0);
    } finally {
      await first.context.close().catch(() => {});
    }

    // 2) Next browser session: back again. Turn on (the browser's answer stubbed: Playwright
    //    can't click the native prompt) → asked once, the strip goes; blocked → the how-to hint.
    const second = await newSession(browser, "staff");
    try {
      await second.context.addInitScript(() => {
        const w = window as unknown as { __woAsked: number };
        w.__woAsked = 0;
        let perm: NotificationPermission = "default";
        Object.defineProperty(Notification, "permission", { configurable: true, get: () => perm });
        Notification.requestPermission = () => {
          w.__woAsked += 1;
          // The answer: "granted" unless the tab set another one (read at click time).
          perm = (sessionStorage.getItem("e2e.woAnswer") as NotificationPermission | null) ?? "granted";
          return Promise.resolve(perm);
        };
      });
      await stubPrinting(second.page);
      const pos = new Pos(second.page);
      await pos.goto();
      const strip = second.page.getByTestId(STRIP);
      await expect(strip).toBeVisible({ timeout: 30_000 });
      await strip.getByTestId("wo-alerts-on").click();
      await expect(strip).toHaveCount(0);
      expect(await second.page.evaluate(() => (window as unknown as { __woAsked: number }).__woAsked)).toBe(1);
      expect(await second.page.evaluate(() => Notification.permission)).toBe("granted");

      // A new tab of the same browser (own session storage), and the person says Block.
      const tab = await second.context.newPage();
      await second.page.close();
      await stubPrinting(tab);
      await tab.addInitScript(() => sessionStorage.setItem("e2e.woAnswer", "denied"));
      await new Pos(tab).goto();
      const strip2 = tab.getByTestId(STRIP);
      await expect(strip2).toBeVisible({ timeout: 30_000 });
      await strip2.getByTestId("wo-alerts-on").click();
      await expect(strip2).toHaveAttribute("data-phase", "blocked");
      await expect(strip2).toContainText("Notifications are blocked");
      await expect(strip2).toContainText("Site settings");
      await tab.screenshot({ path: shot("14b-alerts-blocked") });
      await strip2.getByTestId("wo-alerts-dismiss").click();
      await expect(strip2).toHaveCount(0);
    } finally {
      await second.context.close().catch(() => {});
    }

    // 3) Notifications already allowed: never shown.
    const third = await newSession(browser, "staff");
    try {
      await third.context.grantPermissions(["notifications"]);
      await stubPrinting(third.page);
      await new Pos(third.page).goto();
      await settle(third.page);
      await expect(third.page.getByTestId(STRIP)).toHaveCount(0);
    } finally {
      await third.context.close().catch(() => {});
    }
  });
});

/** The order's secret, as this phone keeps it. */
async function orderSecret(page: Page, id: string): Promise<string> {
  const secret = await page.evaluate((wanted) => {
    const raw = localStorage.getItem("bravobites.web-orders.v1");
    const list = raw ? (JSON.parse(raw) as { id: string; secret: string }[]) : [];
    return list.find((o) => o.id === wanted)?.secret ?? "";
  }, id);
  expect(secret.length).toBeGreaterThan(20);
  return secret;
}
