/**
 * Deal choices ("Chilled Drink": a soft drink / water): the counter or the customer
 * picks the drink, the pick prints with the deal and only that bottle comes
 * off stock — and goes back on a cancel. Local emulators only; shop settings
 * (online ordering) are put back afterwards — run with --workers=1.
 */
import { expect, test, type Page } from "@playwright/test";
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
  ownerToken,
  Pos,
  queryDocs,
  serialOnly,
  tag,
  updateWrite,
  waitForOne,
  type FsDoc,
  type Json,
} from "./support";

// The e2e menu's drinks: a size of a sized item, and a simple item.
const SOFT = "Soft Drink";
const SOFT_SIZE = { id: "half", label: "Half Litre" };
const SOFT_OPTION = "Soft Drink (Half Litre)";
const WATER = "Mineral Water 500ml";
const SAME_CATEGORY_AS = "1. Solo Zinger Deal";
const SETTINGS_KEYS = ["onlineOrderingEnabled", "onlineOrderFrom", "onlineOrderTo"] as const;

async function productId(name: string): Promise<string> {
  const [p] = await queryDocs("products", { name });
  expect(p, `${name} is in the seeded menu`).toBeTruthy();
  return p!.id;
}

async function seedStock(
  owner: { uid: string },
  id: string,
  name: string,
  n: number,
  size?: { id: string; label: string },
): Promise<string> {
  const path = `inventory/${tag("deal-choice-inv")}`;
  const r = await commitAdmin([
    updateWrite(
      path,
      {
        branchId: BRANCH_ID,
        productId: id,
        productName: name,
        ...(size ? { variationId: size.id, variationLabel: size.label } : {}),
        currentStock: n,
        lowStockThreshold: 2,
        unit: "bottle",
        lastUpdated: new Date().toISOString(),
        createdBy: owner.uid,
        createdByName: "E2E Owner",
        createdAt: new Date().toISOString(),
      },
      { serverTime: ["lastUpdatedServer"], exists: false },
    ),
  ]);
  expect(r.status, r.body).toBe(200);
  return path;
}

/** A new deal: a burger (text only) + one "Chilled Drink" picked from Soft Drink (Half Litre) / Water. */
async function seedDeal(name: string, softId: string, waterId: string, drinks = 1): Promise<string> {
  const [like] = await queryDocs("products", { name: SAME_CATEGORY_AS });
  expect(like, `${SAME_CATEGORY_AS} is in the seeded menu`).toBeTruthy();
  const id = tag("deal-choice");
  const r = await commitAdmin([
    updateWrite(
      `products/${id}`,
      {
        branchId: String(like!.data.branchId),
        categoryId: String(like!.data.categoryId),
        name,
        type: "bundle",
        basePrice: 500,
        variations: [],
        dealItems: [
          { label: "E2E Burger", qty: 1, noStock: true },
          {
            label: "Chilled Drink",
            qty: drinks,
            choices: [
              { productId: softId, variationId: SOFT_SIZE.id, label: SOFT_OPTION },
              { productId: waterId, label: WATER },
            ],
          },
        ],
        imageUrl: "",
        compareAtPrice: null,
        isActive: true,
        sortOrder: 999,
      },
      { exists: false },
    ),
  ]);
  expect(r.status, r.body).toBe(200);
  return `products/${id}`;
}

const re = (s: string) => new RegExp(s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
const stockOf = async (path: string) => (await getDoc(path))?.data.currentStock;

/** No printer in tests. */
async function stubPrinting(page: Page) {
  await page.route("**/api/local-print", (r) => r.fulfill({ status: 404, body: "" }));
  await page.route("http://127.0.0.1:17800/**", (r) => r.abort());
  page.on("dialog", (d) => void d.accept());
}

async function waitSynced(path: string, timeout = 60_000): Promise<FsDoc> {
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

test.describe("deal choices", () => {
  test.beforeEach(() => serialOnly());

  test("POS: the cashier picks Water → it prints, only Water comes off stock, cancel puts it back", async ({ browser }) => {
    test.setTimeout(240_000);
    const owner = await ownerToken();
    const softId = await productId(SOFT);
    const waterId = await productId(WATER);
    const DEAL = `E2E Drink Deal ${tag("p").slice(-5)}`;
    const dealPath = await seedDeal(DEAL, softId, waterId);
    const softInv = await seedStock(owner, softId, SOFT, 10, SOFT_SIZE);
    const waterInv = await seedStock(owner, waterId, WATER, 10);
    const cleanup = [dealPath, softInv, waterInv];

    try {
      const { context, page } = await newSession(browser, "staff");
      await stubPrinting(page);
      const pos = new Pos(page);
      await pos.goto();

      // Tapping the deal asks which drink; nothing is added until one is picked.
      await pos.addProduct(DEAL);
      const sheet = page.getByRole("dialog", { name: DEAL });
      await expect(sheet).toBeVisible();
      await expect(sheet.getByRole("region", { name: "Chilled Drink" })).toBeVisible();
      const add = sheet.getByRole("button", { name: /Add to order/ });
      await expect(add).toBeDisabled();
      await expect(sheet.getByRole("button", { name: re(SOFT_OPTION) })).toContainText("10 left");
      await sheet.getByRole("button", { name: re(WATER) }).click();
      await expect(add).toBeEnabled();
      await add.click();
      await expect(sheet).toBeHidden();

      const customer = tag("deal-choice-sale");
      await pos.checkout({ customer, print: false });
      const sale = await waitForOne("orders", { customerName: customer }, (d) => isTimestamp(d.data.syncedAtServer));
      const items = sale.data.items as Json[];
      expect(items).toHaveLength(1);
      expect(items[0]).toMatchObject({ productName: DEAL, qty: 1, changed: false });
      expect(items[0]!.parts).toEqual([
        { label: "E2E Burger", qty: 1, noStock: true },
        { label: WATER, qty: 1, productId: waterId, choiceOf: "Chilled Drink" },
      ]);

      // Only the picked bottle, once.
      await expect.poll(() => stockOf(waterInv), { timeout: 45_000 }).toBe(9);
      expect(await stockOf(softInv)).toBe(10);
      const move = `stockMovements/${sale.id}__${waterId}`;
      cleanup.push(move);
      expect((await getDoc(move))?.data).toMatchObject({ movementType: "sale", quantity: 1, previousStock: 10, newStock: 9 });

      // Cancel → the same bottle back.
      const order = await pos.openOrder(customer);
      await expect(order).toContainText(WATER);
      await order.getByRole("button", { name: "Cancel order" }).click();
      await confirmAlert(page, "Cancel this order?");
      await acknowledgeSuccess(page, "Order cancelled");
      await expect.poll(() => stockOf(waterInv), { timeout: 45_000 }).toBe(10);
      cleanup.push(`stockMovements/restock_${sale.id}__${waterId}`);
      await pos.waitAllSynced(60_000);
      expect(await stockOf(waterInv)).toBe(10);
      expect(await stockOf(softInv)).toBe(10);
      await context.close();
    } finally {
      await commitAdmin(cleanup.map(deleteWrite));
    }
  });

  test("website: a deal with 2 drinks asks twice (Half Litre + Water), the basket lasts for this visit only → tracking page → the POS confirms → both come off stock", async ({ browser }) => {
    test.setTimeout(360_000);
    const owner = await ownerToken();
    const softId = await productId(SOFT);
    const waterId = await productId(WATER);
    const DEAL = `E2E Web Drink Deal ${tag("w").slice(-5)}`;
    const dealPath = await seedDeal(DEAL, softId, waterId, 2);
    const softInv = await seedStock(owner, softId, SOFT, 10, SOFT_SIZE);
    const waterInv = await seedStock(owner, waterId, WATER, 10);
    const cleanup = [dealPath, softInv, waterInv];

    const settings = await getDoc("settings/shop");
    const saved = Object.fromEntries(SETTINGS_KEYS.map((k) => [k, settings?.data[k] ?? null]));
    const setSettings = async (fields: Json) => {
      const r = await commitAdmin([updateWrite("settings/shop", fields, { mask: Object.keys(fields) })]);
      expect(r.status, r.body).toBe(200);
    };
    await setSettings({ onlineOrderingEnabled: true, onlineOrderFrom: "00:00", onlineOrderTo: "00:00" });

    try {
      // "/" is cached for a minute or two: wait until it carries the new deal and ordering is on.
      await fetchFreshMenu();
      await expect
        .poll(
          async () => {
            const html = (await (await fetch(`${BASE_URL}/`, { cache: "no-store" })).text()).replace(/\\/g, "");
            return html.includes(DEAL) && html.includes(`"onlineOrderingEnabled":true`);
          },
          { timeout: 150_000, intervals: [1_000, 2_000, 3_000] },
        )
        .toBe(true);

      const cust = await browser.newContext({ baseURL: BASE_URL, viewport: { width: 1280, height: 860 } });
      const page = await cust.newPage();
      await page.goto("/");
      const addBtn = page.getByRole("button", { name: `Add ${DEAL}`, exact: true }).first();
      await addBtn.scrollIntoViewIfNeeded();
      await expect(addBtn).toBeEnabled({ timeout: 45_000 });
      await addBtn.click();

      // The choose sheet: Add adds nothing until a drink is picked (aria-disabled, so a
      // tap still answers): it says what is missing and the basket stays empty.
      const confirm = page.getByTestId("wo-choice-confirm");
      await expect(confirm).toBeVisible();
      await expect(confirm).toHaveAttribute("aria-disabled", "true");
      await expect(confirm).toContainText("Choose Chilled Drink");
      // A forced tap skips the wait for the sheet's rise: let it settle first (else it lands on the backdrop).
      await page.locator(".wo-choice-sheet").evaluate((el) => Promise.all(el.getAnimations({ subtree: true }).map((a) => a.finished)));
      await confirm.click({ force: true });
      await expect(page.getByTestId("wo-choice-hint")).toHaveText("Choose Chilled Drink first");
      await expect(confirm).toBeVisible();
      await expect(page.getByTestId("wo-basket")).toHaveAttribute("data-count", "0");
      // Two drinks = two questions, nothing copied from the first to the second.
      const slots = page.getByTestId("wo-choice-slot");
      await expect(slots).toHaveCount(2);
      await slots.nth(0).getByRole("radio", { name: re("Half Litre") }).click();
      await expect(confirm).toHaveAttribute("aria-disabled", "true");
      await expect(slots.nth(1).getByRole("radio", { checked: true })).toHaveCount(0);
      await slots.nth(1).getByRole("radio", { name: re(WATER) }).click();
      await expect(page.getByTestId("wo-choice-hint")).toHaveText("");
      await expect(confirm).toBeEnabled();
      await confirm.click();
      await expect(confirm).toBeHidden();
      await expect(page.getByTestId("wo-basket-count")).toHaveText("1");

      // The card's "+" never copies the drink silently: the sheet opens with it already
      // picked, one tap adds the same again (the same basket line), "−" takes it back.
      const cardStepper = page.getByRole("group", { name: DEAL, exact: true }).first();
      await cardStepper.getByRole("button", { name: `One more ${DEAL}`, exact: true }).click();
      await expect(confirm).toBeVisible();
      // Both picks shown folded (one line each, "Change" opens the tiles again).
      await expect(slots.nth(0)).toHaveAttribute("data-picked", softId);
      await expect(slots.nth(0)).toContainText("Half Litre");
      await expect(slots.nth(1)).toHaveAttribute("data-picked", waterId);
      await slots.nth(1).getByRole("button", { name: /^Change/ }).click();
      await expect(slots.nth(1).getByRole("radio", { name: re(WATER) })).toHaveAttribute("aria-checked", "true");
      await slots.nth(1).getByRole("radio", { name: re(WATER) }).click();
      await expect(slots.nth(1)).toHaveAttribute("data-picked", waterId);
      await expect(confirm).not.toHaveAttribute("aria-disabled", "true");
      await confirm.click();
      await expect(confirm).toBeHidden();
      await expect(page.getByTestId("wo-basket-count")).toHaveText("2");
      await expect(cardStepper.locator(".wo-stepper-qty")).toHaveText("2");
      await cardStepper.getByRole("button", { name: `One less ${DEAL}`, exact: true }).click();
      await expect(page.getByTestId("wo-basket-count")).toHaveText("1");

      // A reload keeps the basket; a new tab (the old one closed) starts empty.
      await page.reload();
      await expect(page.getByTestId("wo-basket-count")).toHaveText("1", { timeout: 15_000 });
      const fresh = await cust.newPage();
      await fresh.goto("/");
      await expect(fresh.getByTestId("wo-basket")).toHaveAttribute("data-count", "0");
      await fresh.close();

      await page.getByTestId("wo-basket").click();
      const sheet = page.getByRole("dialog", { name: "Your order" });
      await expect(sheet).toBeVisible();
      await expect(sheet).toContainText(SOFT_OPTION);
      await expect(sheet).toContainText(WATER);
      await sheet.getByTestId("wo-continue").click();
      await sheet.getByRole("radio", { name: "Pickup", exact: true }).click();
      const change = sheet.getByTestId("wo-contact-change");
      if (await change.isVisible()) await change.click();
      const name = `Web Choice ${tag("n").slice(-4).replace(/[^A-Za-z]/g, "") || "Ali"}`;
      const phone = `0300${String(Date.now()).slice(-7)}`;
      await sheet.getByLabel("Name", { exact: true }).fill(name);
      await sheet.getByLabel("Mobile number", { exact: true }).fill(phone);
      await sheet.getByRole("button", { name: /^Place order/ }).click();
      // The server checks the pick against the menu and accepts it.
      await page.waitForURL(/\/orders\/[A-Za-z0-9-]{16,40}$/, { timeout: 30_000 });
      const id = decodeURIComponent(new URL(page.url()).pathname.split("/").pop()!);
      cleanup.push(`webOrders/${id}`);
      // Straight to this order's own page, with its status.
      await expect(page.locator(".wo-status-chip").first()).toBeVisible({ timeout: 30_000 });
      const web = await getDoc(`webOrders/${id}`);
      expect(JSON.stringify(web?.data.lines)).toContain(`"choiceOf":"Chilled Drink"`);
      expect(JSON.stringify(web?.data.lines)).toContain(softId);
      await cust.close();

      // The counter confirms: the sale carries the pick, only that size comes off stock.
      const { context, page: posP } = await newSession(browser, "staff");
      await stubPrinting(posP);
      const pos = new Pos(posP);
      await pos.goto();
      await pos.waitCounterReady();
      const dlg = posP.getByTestId("web-orders-dialog");
      await posP.getByTestId("web-orders-button").click();
      await expect(dlg).toBeVisible();
      await dlg.getByRole("tab", { name: /^New/ }).click();
      const card = dlg.locator(".wo-card-main", { hasText: name });
      await expect(card).toHaveCount(1, { timeout: 30_000 });
      await card.click();
      const confirmDlg = posP.getByTestId("web-order-confirm");
      await expect(confirmDlg).toBeVisible();
      await expect(confirmDlg).toContainText(SOFT_OPTION);
      // Before Confirm the counter changes the customer's Water to a second Half Litre (no Edit order needed).
      const shots = process.env.E2E_SHOTS_DIR;
      if (shots) {
        await confirmDlg.screenshot({ path: `${shots}/pos-pick-change-light.png` });
        await posP.evaluate(() => document.documentElement.setAttribute("data-pos-theme", "dark"));
        await confirmDlg.screenshot({ path: `${shots}/pos-pick-change-dark.png` });
        await posP.evaluate(() => document.documentElement.setAttribute("data-pos-theme", "light"));
      }
      await confirmDlg.getByRole("button", { name: "Change Chilled Drink", exact: true }).click();
      const choose = posP.getByRole("dialog", { name: DEAL });
      await expect(choose).toBeVisible();
      // Already 2 of 2: one tap on "+" swaps (the Water comes off by itself), never blocked.
      await expect(choose.getByRole("button", { name: `+ ${SOFT_OPTION}`, exact: true })).toBeEnabled();
      await expect(choose.getByTestId("deal-choice-picked")).toContainText(`1× ${SOFT_OPTION}`);
      await expect(choose.getByTestId("deal-choice-picked")).toContainText(`1× ${WATER}`);
      if (shots) await choose.screenshot({ path: `${shots}/pos-sheet-before.png` });
      await choose.getByRole("button", { name: `+ ${SOFT_OPTION}`, exact: true }).click();
      await expect(choose.getByTestId("deal-choice-picked")).toHaveText(`Selected: 2× ${SOFT_OPTION}`);
      if (shots) {
        await choose.screenshot({ path: `${shots}/pos-sheet-light.png` });
        await posP.evaluate(() => document.documentElement.setAttribute("data-pos-theme", "dark"));
        await choose.screenshot({ path: `${shots}/pos-sheet-dark.png` });
        await posP.evaluate(() => document.documentElement.setAttribute("data-pos-theme", "light"));
      }
      await choose.getByRole("button", { name: /Save/ }).click();
      await expect(choose).toBeHidden();
      await expect(confirmDlg.getByTestId("wo-line-pick-value").first()).toContainText(`2× ${SOFT_OPTION}`);
      await confirmDlg.getByRole("button", { name: "20 min", exact: true }).click();
      const confirmBtn = confirmDlg.getByTestId("wo-confirm");
      await expect(confirmBtn).toBeEnabled();
      await confirmBtn.click();
      await expect(confirmDlg).toBeHidden({ timeout: 30_000 });

      const sale = await waitSynced(`orders/web_${id}`);
      cleanup.push(`stockMovements/web_${id}__${softId}__${SOFT_SIZE.id}`);
      cleanup.push(`stockMovements/web_${id}__${waterId}`);
      const items = sale.data.items as Json[];
      expect(items[0]!.parts).toContainEqual({ label: SOFT_OPTION, qty: 2, productId: softId, variationId: SOFT_SIZE.id, choiceOf: "Chilled Drink" });
      await expect.poll(() => stockOf(softInv), { timeout: 45_000 }).toBe(8);
      expect(await stockOf(waterInv)).toBe(10);
      await context.close();
    } finally {
      await setSettings(saved);
      await commitAdmin(cleanup.map(deleteWrite));
    }
  });
});
