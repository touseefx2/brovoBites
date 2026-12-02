/**
 * Stock use ("recipes"): the owner sets once, in Inventory → Stock use, what
 * ONE sale of an item takes from stock — here a "Wing Box" whose size text
 * ("Regular") says nothing about pieces, so Auto takes nothing.
 *
 * - The rule (E2E Wings ×6) makes a POS sale take 6 pieces; the sale keeps a
 *   copy of it (`stockUse`), so a cancel / restore after the rule changed to 8
 *   still gives back / takes 6 — and the next sale takes 8.
 * - A deal rule (Wings ×4) plus the drink the cashier picks: both come off.
 * - Reset to Auto deletes the rule: the item takes nothing again.
 *
 * Local emulators only; every doc is made here and removed afterwards.
 */
import { expect, test, type Locator, type Page } from "@playwright/test";
import {
  acknowledgeSuccess,
  BRANCH_ID,
  commitAdmin,
  confirmAlert,
  deleteWrite,
  getDoc,
  isTimestamp,
  newSession,
  ownerToken,
  Pos,
  queryDocs,
  serialOnly,
  tag,
  updateWrite,
  waitForGone,
  waitForOne,
  type Json,
} from "./support";

const SHOTS = process.env.E2E_SHOTS_DIR;
const POS_THEME_KEY = "bravobites-pos-theme";
const shot = (page: Page, name: string) => (SHOTS ? page.screenshot({ path: `${SHOTS}/${name}.png` }) : null);

const WATER = "Mineral Water 500ml";
const SOFT = "Soft Drink";
const SOFT_SIZE = { id: "half", label: "Half Litre" };
const SAME_CATEGORY_AS = "1. Solo Zinger Deal";

const re = (s: string) => new RegExp(s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));

async function productId(name: string): Promise<string> {
  const [p] = await queryDocs("products", { name });
  expect(p, `${name} is in the seeded menu`).toBeTruthy();
  return p!.id;
}

/** No printer in tests. */
async function stubPrinting(page: Page) {
  await page.route("**/api/local-print", (r) => r.fulfill({ status: 404, body: "" }));
  await page.route("http://127.0.0.1:17800/**", (r) => r.abort());
}

/** Admin → Inventory → Stock use, searched down to `name`. */
async function openStockUse(page: Page, name: string): Promise<void> {
  await page.goto("/admin/inventory");
  const tab = page.getByRole("tab", { name: "Stock use" });
  await expect(tab).toBeVisible({ timeout: 30_000 });
  await tab.click();
  await expect(tab).toHaveAttribute("aria-selected", "true");
  await page.getByPlaceholder("Search menu items").fill(name);
}

function useRow(page: Page, name: string, size?: string): Locator {
  const row = page.locator("li").filter({ hasText: name });
  return size ? row.filter({ hasText: size }) : row;
}

test.beforeEach(() => serialOnly());

test("Stock use: a rule decides what a sale takes; cancel / restore follow the sale's own copy; deal rule + drink pick; Reset to Auto", async ({ browser }) => {
  test.setTimeout(480_000);
  const owner = await ownerToken();
  const waterId = await productId(WATER);
  const softId = await productId(SOFT);
  const [like] = await queryDocs("products", { name: SAME_CATEGORY_AS });
  expect(like, `${SAME_CATEGORY_AS} is in the seeded menu`).toBeTruthy();

  const id = tag("su");
  const sfx = id.slice(-5);
  const WINGS = `E2E Wings ${sfx}`;
  const BOX = `E2E Wing Box ${sfx}`;
  const DEAL = `E2E Wing Deal ${sfx}`;
  const wingsPid = `${id}-wings`; // a stock row only (raw wings, counted in pieces)
  const boxId = `${id}-box`;
  const dealId = `${id}-deal`;
  const wingsInv = `inventory/${id}-inv-wings`;
  const waterInv = `inventory/${id}-inv-water`;
  const boxRecipe = `stockRecipes/${boxId}__reg`;
  const dealRecipe = `stockRecipes/${dealId}`;
  const cleanup = [`products/${boxId}`, `products/${dealId}`, wingsInv, waterInv, boxRecipe, dealRecipe];

  const product = (pid: string, fields: Json) =>
    updateWrite(
      `products/${pid}`,
      {
        branchId: String(like!.data.branchId),
        categoryId: String(like!.data.categoryId),
        imageUrl: "",
        compareAtPrice: null,
        isActive: true,
        sortOrder: 999,
        dealItems: [],
        variations: [],
        ...fields,
      },
      { exists: false },
    );
  const row = (path: string, fields: Json) =>
    updateWrite(
      path,
      {
        branchId: BRANCH_ID,
        lowStockThreshold: 5,
        lastUpdated: new Date(Date.now() - 60_000).toISOString(),
        createdAt: new Date(Date.now() - 60_000).toISOString(),
        createdBy: owner.uid,
        createdByName: "E2E Owner",
        ...fields,
      },
      { serverTime: ["lastUpdatedServer"], exists: false },
    );
  const seeded = await commitAdmin([
    // Sizes named "Regular" / "Party": nothing says how many pieces → Auto takes nothing.
    product(boxId, {
      name: BOX,
      type: "sized",
      basePrice: 600,
      variations: [
        { id: "reg", label: "Regular", price: 600 },
        { id: "party", label: "Party", price: 1100 },
      ],
    }),
    product(dealId, {
      name: DEAL,
      type: "bundle",
      basePrice: 700,
      dealItems: [
        { label: "Wing Box", qty: 1, noStock: true },
        {
          label: "Chilled Drink",
          qty: 1,
          choices: [
            { productId: softId, variationId: SOFT_SIZE.id, label: `${SOFT} (${SOFT_SIZE.label})` },
            { productId: waterId, label: WATER },
          ],
        },
      ],
    }),
    row(wingsInv, { productId: wingsPid, productName: WINGS, currentStock: 100, unit: "pcs" }),
    row(waterInv, { productId: waterId, productName: WATER, currentStock: 10, unit: "bottle" }),
  ]);
  expect(seeded.status, seeded.body).toBe(200);
  const wings = async () => (await getDoc(wingsInv))?.data.currentStock;
  const water = async () => (await getDoc(waterInv))?.data.currentStock;
  const customers: string[] = [];

  try {
    const { context, page: admin } = await newSession(browser, "owner");

    // ── 1. Admin: Auto takes nothing → set "E2E Wings ×6" for the Regular size ──
    await openStockUse(admin, BOX);
    const regular = useRow(admin, BOX, "Regular");
    await expect(regular).toHaveCount(1, { timeout: 30_000 });
    await expect(regular).toContainText("Takes nothing from stock");
    await expect(regular).toContainText("Auto");
    await admin.getByPlaceholder("Search menu items").fill("");
    await shot(admin, "su-1-admin-stock-use");
    await admin.getByPlaceholder("Search menu items").fill(BOX);

    await regular.getByRole("button").click();
    let editor = admin.getByRole("dialog", { name: `${BOX} · Regular` });
    await expect(editor).toBeVisible();
    await editor.getByRole("button", { name: "Add item" }).click();
    await editor.getByPlaceholder("Search stock items").fill(WINGS);
    await editor.getByRole("button", { name: re(WINGS) }).click();
    await editor.getByLabel(`How many — ${WINGS}`).fill("6");
    await shot(admin, "su-2-admin-editor");
    await editor.getByRole("button", { name: "Save", exact: true }).click();
    await expect(editor).toBeHidden();
    await expect
      .poll(async () => (await getDoc(boxRecipe))?.data, { timeout: 30_000 })
      .toMatchObject({
        productId: boxId,
        variationId: "reg",
        productName: BOX,
        lines: [{ productId: wingsPid, name: WINGS, qty: 6 }],
        updatedBy: owner.uid,
      });
    await expect(regular).toContainText("Custom");
    await expect(regular).toContainText(`${WINGS}×6`);
    // The Party size has no rule of its own: still Auto.
    await expect(useRow(admin, BOX, "Party")).toContainText("Takes nothing from stock");

    // ── 2. POS: a Regular box takes 6 wings; the sale keeps its own copy of the rule ──
    const posPage = await context.newPage();
    await stubPrinting(posPage);
    const pos = new Pos(posPage);
    await pos.goto();
    await pos.waitCounterReady();
    await posPage.waitForTimeout(3_000); // the live menu + rules follow the saved ones
    const c1 = tag("su-box");
    customers.push(c1);
    await pos.addProduct(BOX);
    await posPage.getByRole("button", { name: /^Regular Rs/ }).click();
    await pos.checkout({ customer: c1, print: false });
    const sale1 = await waitForOne("orders", { customerName: c1 }, (d) => isTimestamp(d.data.syncedAtServer), 90_000);
    expect((sale1.data.items as Json[])[0]!.stockUse).toEqual([{ productId: wingsPid, qty: 6 }]);
    await expect.poll(wings, { timeout: 45_000 }).toBe(94);
    cleanup.push(`stockMovements/${sale1.id}__${wingsPid}`);
    expect((await getDoc(`stockMovements/${sale1.id}__${wingsPid}`))?.data).toMatchObject({
      movementType: "sale",
      quantity: 6,
      previousStock: 100,
      newStock: 94,
    });

    // ── 3. The owner changes the rule to 8 ──
    await admin.bringToFront();
    await regular.getByRole("button").click();
    editor = admin.getByRole("dialog", { name: `${BOX} · Regular` });
    await expect(editor.getByLabel(`How many — ${WINGS}`)).toHaveValue("6");
    await editor.getByRole("button", { name: `+1 — ${WINGS}` }).click();
    await editor.getByRole("button", { name: `+1 — ${WINGS}` }).click();
    await expect(editor.getByLabel(`How many — ${WINGS}`)).toHaveValue("8");
    await editor.getByRole("button", { name: "Save", exact: true }).click();
    await expect(editor).toBeHidden();
    await expect
      .poll(async () => ((await getDoc(boxRecipe))?.data.lines as { qty: number }[] | undefined)?.[0]?.qty, { timeout: 30_000 })
      .toBe(8);
    await expect(regular).toContainText(`${WINGS}×8`);

    // ── 4. Cancel the earlier sale → the 6 it took come back (not 8); restore → 6 again ──
    await posPage.bringToFront();
    await posPage.waitForTimeout(2_000);
    let order = await pos.openOrder(c1);
    await order.getByRole("button", { name: "Cancel order" }).click();
    await confirmAlert(posPage, "Cancel this order?");
    await acknowledgeSuccess(posPage, "Order cancelled");
    await expect.poll(wings, { timeout: 45_000 }).toBe(100);
    cleanup.push(`stockMovements/restock_${sale1.id}__${wingsPid}`);
    expect((await getDoc(`stockMovements/restock_${sale1.id}__${wingsPid}`))?.data).toMatchObject({
      movementType: "restock",
      quantity: 6,
    });
    await pos.waitAllSynced(60_000);

    order = await pos.openOrder(c1);
    await order.getByTestId("order-restore").click();
    await confirmAlert(posPage, "Restore this order?", "Restore order");
    await acknowledgeSuccess(posPage, "Order restored");
    await waitForOne("orders", { customerName: c1 }, (d) => d.data.status === "completed");
    await expect.poll(wings, { timeout: 45_000 }).toBe(94);
    const resales = (await queryDocs("stockMovements", { inventoryItemId: wingsInv.split("/")[1]! })).filter((d) =>
      d.id.startsWith(`resale_${sale1.id}_`),
    );
    expect(resales).toHaveLength(1);
    expect(resales[0]!.data).toMatchObject({ movementType: "sale", quantity: 6 });
    await pos.waitAllSynced(60_000);
    await pos.goto();
    await pos.waitCounterReady();
    await posPage.waitForTimeout(3_000);

    // A new sale follows the new rule: 8.
    const c2 = tag("su-box8");
    customers.push(c2);
    await pos.addProduct(BOX);
    await posPage.getByRole("button", { name: /^Regular Rs/ }).click();
    await pos.checkout({ customer: c2, print: false });
    const sale2 = await waitForOne("orders", { customerName: c2 }, (d) => isTimestamp(d.data.syncedAtServer), 90_000);
    expect((sale2.data.items as Json[])[0]!.stockUse).toEqual([{ productId: wingsPid, qty: 8 }]);
    await expect.poll(wings, { timeout: 45_000 }).toBe(86);
    cleanup.push(`stockMovements/${sale2.id}__${wingsPid}`);

    // ── 5. A deal rule (Wings ×4) + the drink the cashier picks ──
    await admin.bringToFront();
    await admin.getByPlaceholder("Search menu items").fill(DEAL);
    const dealRow = useRow(admin, DEAL);
    await expect(dealRow).toHaveCount(1);
    await expect(dealRow).toContainText("Deal");
    await expect(dealRow).toContainText("+ chosen Chilled Drink");
    await dealRow.getByRole("button").click();
    editor = admin.getByRole("dialog", { name: DEAL });
    await expect(editor).toContainText("Picks (Chilled Drink) still come off stock as chosen at the sale.");
    await editor.getByRole("button", { name: "Add item" }).click();
    await editor.getByPlaceholder("Search stock items").fill(WINGS);
    await editor.getByRole("button", { name: re(WINGS) }).click();
    await editor.getByLabel(`How many — ${WINGS}`).fill("4");
    await shot(admin, "su-3-admin-deal-editor");
    await editor.getByRole("button", { name: "Save", exact: true }).click();
    await expect(editor).toBeHidden();
    await expect
      .poll(async () => (await getDoc(dealRecipe))?.data, { timeout: 30_000 })
      .toMatchObject({ productId: dealId, lines: [{ productId: wingsPid, qty: 4 }] });
    await expect(dealRow).toContainText(`${WINGS}×4`);
    await expect(dealRow).toContainText("Custom");

    await posPage.bringToFront();
    await posPage.waitForTimeout(2_000);
    await pos.addProduct(DEAL);
    const choose = posPage.getByRole("dialog", { name: DEAL });
    await expect(choose).toBeVisible();
    await choose.getByRole("button", { name: re(WATER) }).click();
    await choose.getByRole("button", { name: /Add to order/ }).click();
    await expect(choose).toBeHidden();
    const c3 = tag("su-deal");
    customers.push(c3);
    await pos.checkout({ customer: c3, print: false });
    const sale3 = await waitForOne("orders", { customerName: c3 }, (d) => isTimestamp(d.data.syncedAtServer), 90_000);
    const dealItem = (sale3.data.items as Json[])[0]!;
    expect(dealItem.stockUse).toEqual([{ productId: wingsPid, qty: 4 }]);
    expect(dealItem.parts).toContainEqual({ label: WATER, qty: 1, productId: waterId, choiceOf: "Chilled Drink" });
    await expect.poll(wings, { timeout: 45_000 }).toBe(82);
    await expect.poll(water, { timeout: 45_000 }).toBe(9);
    cleanup.push(`stockMovements/${sale3.id}__${wingsPid}`, `stockMovements/${sale3.id}__${waterId}`);
    expect((await getDoc(`stockMovements/${sale3.id}__${wingsPid}`))?.data).toMatchObject({ movementType: "sale", quantity: 4 });
    expect((await getDoc(`stockMovements/${sale3.id}__${waterId}`))?.data).toMatchObject({ movementType: "sale", quantity: 1 });

    // POS Inventory → Stock use (the owner can edit here too); dark too.
    await pos.toolbar().getByRole("button", { name: /^Inventory/ }).click();
    let sheet = posPage.getByRole("dialog", { name: "Inventory" });
    await sheet.getByRole("tab", { name: "Stock use" }).click();
    await sheet.getByPlaceholder("Search menu items").fill(sfx);
    await expect(useRow(posPage, BOX, "Regular")).toContainText("Custom");
    await shot(posPage, "su-4-pos-stock-use");
    await sheet.getByRole("button", { name: "Close" }).last().click();
    await posPage.evaluate((key) => localStorage.setItem(key, "dark"), POS_THEME_KEY);
    await pos.goto();
    await pos.toolbar().getByRole("button", { name: /^Inventory/ }).click();
    sheet = posPage.getByRole("dialog", { name: "Inventory" });
    await sheet.getByRole("tab", { name: "Stock use" }).click();
    await sheet.getByPlaceholder("Search menu items").fill(sfx);
    await expect(useRow(posPage, DEAL)).toContainText("Custom");
    await shot(posPage, "su-5-pos-stock-use-dark");
    await useRow(posPage, DEAL).getByRole("button").click();
    await expect(posPage.getByRole("dialog", { name: DEAL })).toBeVisible();
    await shot(posPage, "su-6-pos-editor-dark");
    await posPage.evaluate((key) => localStorage.setItem(key, "light"), POS_THEME_KEY);

    // ── 6. Reset to Auto → the rule is gone, the box takes nothing again ──
    await admin.bringToFront();
    await admin.getByPlaceholder("Search menu items").fill(BOX);
    await regular.getByRole("button").click();
    editor = admin.getByRole("dialog", { name: `${BOX} · Regular` });
    await editor.getByRole("button", { name: "Reset to Auto" }).click();
    await confirmAlert(admin, "Reset to Auto?", "Reset to Auto");
    await expect(editor).toBeHidden();
    await waitForGone(boxRecipe, 30_000);
    await expect(regular).toContainText("Auto");
    await expect(regular).toContainText("Takes nothing from stock");
    await expect(regular).not.toContainText("Custom");

    await posPage.bringToFront();
    await pos.goto();
    await pos.waitCounterReady();
    await posPage.waitForTimeout(3_000);
    const c4 = tag("su-auto");
    customers.push(c4);
    await pos.addProduct(BOX);
    await posPage.getByRole("button", { name: /^Regular Rs/ }).click();
    await pos.checkout({ customer: c4, print: false });
    const sale4 = await waitForOne("orders", { customerName: c4 }, (d) => isTimestamp(d.data.syncedAtServer), 90_000);
    expect((sale4.data.items as Json[])[0]!.stockUse).toBeUndefined();
    await pos.waitAllSynced(60_000);
    await posPage.waitForTimeout(2_000);
    expect(await wings()).toBe(82);
    expect(await getDoc(`stockMovements/${sale4.id}__${wingsPid}`)).toBeNull();

    // Every wings movement: sale 6, restock 6, resale 6, sale 8, deal 4 — nothing twice.
    const moves = await queryDocs("stockMovements", { inventoryItemId: wingsInv.split("/")[1]! });
    expect(moves.map((m) => `${m.data.movementType}:${m.data.quantity}`).sort()).toEqual(
      ["restock:6", "sale:4", "sale:6", "sale:6", "sale:8"].sort(),
    );
    cleanup.push(...moves.map((m) => `stockMovements/${m.id}`));
    await context.close();
  } finally {
    for (const c of customers) {
      for (const o of await queryDocs("orders", { customerName: c })) cleanup.push(`orders/${o.id}`);
    }
    for (const r of [boxRecipe, dealRecipe]) {
      for (const l of await queryDocs("activityLogs", { entityId: r.split("/")[1]! })) cleanup.push(`activityLogs/${l.id}`);
    }
    for (const inv of [wingsInv, waterInv]) {
      for (const m of await queryDocs("stockMovements", { inventoryItemId: inv.split("/")[1]! })) cleanup.push(`stockMovements/${m.id}`);
    }
    await commitAdmin([...new Set(cleanup)].map(deleteWrite));
  }
});
