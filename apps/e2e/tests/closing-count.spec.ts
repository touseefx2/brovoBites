/**
 * Closing count: at night staff count the real stock in the POS (Inventory →
 * Closing count). The form shows what the system expected; saving sets the
 * stock to what was counted (waste first, then the difference as an
 * adjustment, with fixed movement ids), lists the count under Past counts
 * and adds Counted / Short-over to the Day End Report's Inventory tab. Admin
 * has the same tabs. Offline: a sale of an item with a Stock use rule and a
 * count saved without internet both show at once and land exactly once.
 *
 * Local emulators only; every doc is made here and removed afterwards.
 */
import { expect, test, type Locator, type Page } from "@playwright/test";
import {
  BRANCH_ID,
  commitAdmin,
  deleteWrite,
  getDoc,
  isTimestamp,
  newSession,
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

const SHOTS = process.env.E2E_SHOTS_DIR;
const POS_THEME_KEY = "bravobites-pos-theme";
const PHONE = { width: 412, height: 915 };
const shot = (page: Page, name: string) => (SHOTS ? page.screenshot({ path: `${SHOTS}/${name}.png` }) : null);
const SAME_CATEGORY_AS = "1. Solo Zinger Deal";

type Line = { inventoryItemId: string; expected: number; wasted: number; counted: number; diff: number };

async function stubPrinting(page: Page) {
  await page.route("**/api/local-print", (r) => r.fulfill({ status: 404, body: "" }));
  await page.route("http://127.0.0.1:17800/**", (r) => r.abort());
}

function invRow(path: string, ownerUid: string, fields: Json) {
  const hourAgo = new Date(Date.now() - 3_600_000).toISOString();
  return updateWrite(
    path,
    {
      branchId: BRANCH_ID,
      lowStockThreshold: 5,
      lastUpdated: hourAgo,
      createdAt: hourAgo,
      createdBy: ownerUid,
      createdByName: "E2E Owner",
      ...fields,
    },
    { serverTime: ["lastUpdatedServer"], exists: false },
  );
}

/** The counts of this branch that counted `invId`. */
async function countsWith(invId: string): Promise<FsDoc[]> {
  const all = await queryDocs("stockCounts", { branchId: BRANCH_ID });
  return all.filter((c) => (c.data.lines as Line[]).some((l) => l.inventoryItemId === invId));
}

async function openInventory(pos: Pos): Promise<Locator> {
  await pos.toolbar().getByRole("button", { name: /^Inventory/ }).click();
  const sheet = pos.page.getByRole("dialog", { name: "Inventory" });
  await expect(sheet).toBeVisible();
  return sheet;
}

async function closeInventory(sheet: Locator) {
  await sheet.getByRole("button", { name: "Close" }).last().click();
  await expect(sheet).toBeHidden();
}

function countRow(form: Locator, name: string): Locator {
  return form.locator("li").filter({ hasText: name });
}

test.beforeEach(() => serialOnly());

test("closing count in the POS: expected → counted + waste → stock set, fixed movement ids, Past counts, Day End, Admin tabs", async ({ browser }) => {
  test.setTimeout(360_000);
  const owner = await ownerToken();
  const staff = await staffToken();
  const id = tag("cc");
  const sfx = id.slice(-5);
  const A = { path: `inventory/${id}-a`, name: `E2E Count Chicken ${sfx}`, stock: 50, unit: "pcs" };
  const B = { path: `inventory/${id}-b`, name: `E2E Count Cola ${sfx}`, stock: 20, unit: "bottle" };
  const C = { path: `inventory/${id}-c`, name: `E2E Count Buns ${sfx}`, stock: 10, unit: "pcs" };
  const rows = [A, B, C];
  const invId = (r: { path: string }) => r.path.split("/")[1]!;
  const seeded = await commitAdmin(
    rows.map((r, i) =>
      invRow(r.path, owner.uid, { productId: `p-${id}-${i}`, productName: r.name, currentStock: r.stock, unit: r.unit }),
    ),
  );
  expect(seeded.status, seeded.body).toBe(200);
  const cleanup: string[] = rows.map((r) => r.path);
  const stockOf = async (r: { path: string }) => (await getDoc(r.path))?.data.currentStock;

  try {
    const { context, page } = await newSession(browser, "staff");
    await stubPrinting(page);
    const pos = new Pos(page);
    await pos.goto();
    await pos.waitCounterReady();

    // ── Inventory → Closing count ──
    let sheet = await openInventory(pos);
    await expect(sheet.getByRole("tab")).toHaveText(["Stock", "Closing count", "Stock use"]);
    await sheet.getByRole("tab", { name: "Closing count" }).click();
    await expect(sheet).toContainText("Business day");
    await shot(page, "cc-1-pos-count-tab");
    await sheet.getByRole("button", { name: "Start count" }).click();
    const form = page.getByRole("dialog", { name: "Count stock" });
    await expect(form).toBeVisible();
    await form.getByPlaceholder("Search stock items").fill(sfx);
    const rowA = countRow(form, A.name);
    const rowB = countRow(form, B.name);
    const rowC = countRow(form, C.name);
    await expect(rowA).toContainText("Expected");
    await expect(rowA).toContainText("50");
    await expect(rowB).toContainText("20");
    await expect(rowC).toContainText("10");

    // A: 2 thrown away, 45 on the shelf → 3 short. B: 22 → 2 over. C: not counted.
    await form.getByLabel(`Counted — ${A.name}`).fill("45");
    await form.getByRole("button", { name: `Add waste — ${A.name}` }).click();
    await form.getByLabel(`Waste — ${A.name}`, { exact: true }).fill("2");
    await expect(rowA).toContainText("−3short");
    await form.getByLabel(`Counted — ${B.name}`).fill("22");
    await expect(rowB).toContainText("+2over");
    await expect(rowC.getByRole("button", { name: `Same as expected — ${C.name}` })).toBeVisible();
    const footer = form.getByRole("status");
    await expect(footer).toContainText(/Counted\s*2\s*\/\s*3/);
    await expect(footer).toContainText(/Short\s*3/);
    await expect(footer).toContainText(/Over\s*2/);
    await expect(footer).toContainText(/Waste\s*2/);
    await shot(page, "cc-2-pos-count-sheet");

    await form.getByRole("button", { name: "Save count" }).click();
    const confirm = page.getByRole("alertdialog", { name: "Save closing count?" });
    await expect(confirm).toBeVisible();
    await expect(confirm).toContainText("2 of 3 items counted.");
    await expect(confirm).toContainText(`Short: ${A.name} 3`);
    await expect(confirm).toContainText(`Over: ${B.name} 2`);
    await shot(page, "cc-3-pos-count-confirm");
    await confirm.getByRole("button", { name: "Save count" }).click();
    const done = page.getByRole("alertdialog", { name: "Count saved" });
    await expect(done).toBeVisible({ timeout: 30_000 });
    await expect(done).not.toContainText("Saved on this PC");
    await done.getByRole("button", { name: "OK", exact: true }).click();
    await expect(form).toBeHidden();

    // ── Cloud: stock = counted; waste + adjustment movements with fixed ids ──
    await expect.poll(() => stockOf(A), { timeout: 30_000 }).toBe(45);
    await expect.poll(() => stockOf(B), { timeout: 30_000 }).toBe(22);
    expect(await stockOf(C)).toBe(10);
    let counts: FsDoc[] = [];
    await expect.poll(async () => (counts = await countsWith(invId(A))).length, { timeout: 30_000 }).toBe(1);
    const count = counts[0]!;
    cleanup.push(`stockCounts/${count.id}`, `activityLogs/stockcount_${count.id}`);
    expect(count.id).toBe(`${BRANCH_ID}__${count.data.date}__${count.data.countClientId}`);
    expect(count.data).toMatchObject({
      branchId: BRANCH_ID,
      createdBy: staff.uid,
      createdByName: "E2E Staff",
      totals: { counted: 2, short: 3, over: 2, wasted: 2, matching: 0 },
    });
    expect(isTimestamp(count.data.createdAtServer)).toBe(true);
    const lines = count.data.lines as Line[];
    expect(lines).toHaveLength(2);
    expect(lines.find((l) => l.inventoryItemId === invId(A))).toMatchObject({ expected: 50, wasted: 2, counted: 45, diff: -3 });
    expect(lines.find((l) => l.inventoryItemId === invId(B))).toMatchObject({ expected: 20, wasted: 0, counted: 22, diff: 2 });

    const mv = (kind: "w" | "a", r: { path: string }) => `stockMovements/${count.id}__${kind}__${invId(r)}`;
    cleanup.push(mv("w", A), mv("a", A), mv("a", B));
    expect((await getDoc(mv("w", A)))?.data).toMatchObject({
      movementType: "waste",
      quantity: 2,
      delta: -2,
      previousStock: 50,
      newStock: 48,
      notes: `count:${count.id}`,
      createdBy: staff.uid,
    });
    expect((await getDoc(mv("a", A)))?.data).toMatchObject({
      movementType: "adjustment",
      quantity: 3,
      delta: -3,
      previousStock: 48,
      newStock: 45,
      notes: `count:${count.id}`,
    });
    expect((await getDoc(mv("a", B)))?.data).toMatchObject({ movementType: "adjustment", delta: 2, previousStock: 20, newStock: 22 });
    expect(await getDoc(mv("w", B))).toBeNull();
    expect(await queryDocs("stockMovements", { inventoryItemId: invId(A) })).toHaveLength(2);
    expect(await queryDocs("stockMovements", { inventoryItemId: invId(B) })).toHaveLength(1);
    expect(await queryDocs("stockMovements", { inventoryItemId: invId(C) })).toHaveLength(0);
    const log = await getDoc(`activityLogs/stockcount_${count.id}`);
    expect(String(log?.data.summary)).toBe("Closing count · 2 items · short 3 · over 2");
    expect(String(log?.data.detail)).toContain(`${A.name}: expected 50, waste 2, counted 45, short 3`);

    // ── Past counts + the read-only detail ──
    await expect(sheet).toContainText("Last count:");
    await expect(sheet).toContainText("by E2E Staff");
    const card = sheet.getByRole("button", { name: /^Open count — / }).first();
    await expect(card).toContainText("Short 3");
    await expect(card).toContainText("Over 2");
    await expect(card).toContainText("Waste 2");
    await expect(card).not.toContainText("Waiting to upload");
    await shot(page, "cc-4-pos-past-counts");
    await card.click();
    const detail = page.getByRole("dialog", { name: /^Closing count · / });
    await expect(detail).toBeVisible();
    const detailA = detail.locator("tr").filter({ hasText: A.name });
    await expect(detailA.locator("td")).toHaveText([new RegExp(A.name), "50", "2", "45", /−3\s*short/]);
    await expect(detail.locator("tr").filter({ hasText: B.name }).locator("td")).toHaveText([new RegExp(B.name), "20", "—", "22", /\+2\s*over/]);
    await shot(page, "cc-5-pos-count-detail");
    await detail.getByRole("button", { name: "Close" }).last().click();
    await expect(detail).toBeHidden();

    // Stock tab shows the counted numbers.
    await sheet.getByRole("tab", { name: "Stock", exact: true }).click();
    await expect(sheet.locator("li").filter({ hasText: A.name })).toContainText("45");
    await expect(sheet.locator("li").filter({ hasText: B.name })).toContainText("22");

    // Staff see Stock use read-only.
    await sheet.getByRole("tab", { name: "Stock use" }).click();
    await expect(sheet).toContainText("Only the owner can change this");
    await shot(page, "cc-6-pos-stock-use-staff");
    await closeInventory(sheet);

    // ── Day End Report → Inventory: Counted + Short / over ──
    await pos.toolbar().locator("button", { hasText: "Report" }).click();
    let report = page.getByRole("dialog", { name: "Day End Report" });
    await report.getByRole("tab", { name: /Inventory/ }).click();
    let stock = report.locator("#or-stock");
    await expect(stock).toContainText(/Closing count .* by E2E Staff/, { timeout: 30_000 });
    await expect(stock.locator("thead")).toContainText("Counted");
    await expect(stock.locator("thead")).toContainText("Short / over");
    const lineA = stock.locator("tbody tr").filter({ hasText: A.name });
    await expect(lineA).toContainText("45");
    await expect(lineA).toContainText(/−3\s*short/);
    await expect(stock.locator("tbody tr").filter({ hasText: B.name })).toContainText(/\+2\s*over/);
    await lineA.scrollIntoViewIfNeeded();
    await shot(page, "cc-7-pos-day-end-inventory");

    // ── Dark POS: the tab, an empty count sheet, the Day End stock ──
    await page.evaluate((key) => localStorage.setItem(key, "dark"), POS_THEME_KEY);
    await pos.goto();
    sheet = await openInventory(pos);
    await sheet.getByRole("tab", { name: "Closing count" }).click();
    await expect(sheet.getByRole("button", { name: /^Open count — / }).first()).toBeVisible();
    await shot(page, "cc-8-pos-dark-count-tab");
    await sheet.getByRole("button", { name: "Start count" }).click();
    await expect(form).toBeVisible();
    await form.getByPlaceholder("Search stock items").fill(sfx);
    await form.getByLabel(`Counted — ${A.name}`).fill("44");
    await form.getByLabel(`Counted — ${B.name}`).fill("22");
    await form.getByRole("button", { name: `Add waste — ${C.name}` }).click();
    await shot(page, "cc-9-pos-dark-count-sheet");
    // Close without saving: the draft stays ("Continue count"), Discard clears it.
    await form.getByRole("button", { name: "Close" }).last().click();
    await expect(form).toBeHidden();
    await expect(sheet).toContainText("2 counted so far · not saved yet");
    await expect(sheet.getByRole("button", { name: "Continue count" })).toBeVisible();
    await sheet.getByRole("button", { name: "Discard" }).click();
    await page.getByRole("alertdialog", { name: "Discard this count?" }).getByRole("button", { name: "Discard" }).click();
    await expect(sheet.getByRole("button", { name: "Start count" })).toBeVisible();
    await closeInventory(sheet);
    expect(await stockOf(A)).toBe(45);
    await pos.toolbar().locator("button", { hasText: "Report" }).click();
    report = page.getByRole("dialog", { name: "Day End Report" });
    await report.getByRole("tab", { name: /Inventory/ }).click();
    stock = report.locator("#or-stock");
    await expect(stock).toContainText(/Closing count .* by E2E Staff/, { timeout: 30_000 });
    await stock.locator("tbody tr").filter({ hasText: A.name }).scrollIntoViewIfNeeded();
    await shot(page, "cc-10-pos-dark-day-end-inventory");
    await page.evaluate((key) => localStorage.setItem(key, "light"), POS_THEME_KEY);
    await context.close();

    // ── Admin: the same tabs and the same count ──
    const admin = await newSession(browser, "owner");
    const ap = admin.page;
    await ap.goto("/admin/inventory");
    await expect(ap.getByRole("tab")).toHaveText(["Stock", "Closing count", "Stock use"], { timeout: 30_000 });
    await ap.getByRole("tab", { name: "Closing count" }).click();
    const adminCard = ap.getByRole("button", { name: /^Open count — / }).first();
    await expect(adminCard).toContainText("E2E Staff");
    await expect(adminCard).toContainText("Short 3");
    await shot(ap, "cc-11-admin-count-tab");
    await ap.getByRole("tab", { name: "Stock use" }).click();
    await expect(ap.getByText("What each sale takes from stock").first()).toBeVisible();
    await expect(ap.getByText("Only the owner can change this")).toHaveCount(0);

    // Phone width.
    await ap.setViewportSize(PHONE);
    await ap.getByRole("tab", { name: "Closing count" }).click();
    await expect(adminCard).toBeVisible();
    await shot(ap, "cc-12-phone-count-tab");
    await adminCard.click();
    const phoneDetail = ap.getByRole("dialog", { name: /^Closing count · / });
    await expect(phoneDetail).toContainText(A.name);
    await shot(ap, "cc-13-phone-count-detail");
    await phoneDetail.getByRole("button", { name: "Close" }).last().click();
    await ap.getByRole("button", { name: "Start count" }).click();
    const phoneForm = ap.getByRole("dialog", { name: "Count stock" });
    await phoneForm.getByPlaceholder("Search stock items").fill(sfx);
    await phoneForm.getByLabel(`Counted — ${A.name}`).fill("40");
    await shot(ap, "cc-14-phone-count-sheet");
    await phoneForm.getByRole("button", { name: "Close" }).last().click();
    await ap.getByRole("button", { name: "Discard" }).click();
    await ap.getByRole("alertdialog", { name: "Discard this count?" }).getByRole("button", { name: "Discard" }).click();
    await ap.getByRole("tab", { name: "Stock use" }).click();
    await expect(ap.getByText("What each sale takes from stock").first()).toBeVisible();
    await shot(ap, "cc-15-phone-stock-use");
    await admin.context.close();
    expect(await stockOf(A)).toBe(45);
    expect(await countsWith(invId(A))).toHaveLength(1);
  } finally {
    for (const r of rows) {
      for (const m of await queryDocs("stockMovements", { inventoryItemId: invId(r) })) cleanup.push(`stockMovements/${m.id}`);
    }
    for (const c of await countsWith(invId(A))) cleanup.push(`stockCounts/${c.id}`, `activityLogs/stockcount_${c.id}`);
    await commitAdmin([...new Set(cleanup)].map(deleteWrite));
  }
});

test("offline POS: a sale of an item with a Stock use rule and a closing count both show at once and sync exactly once", async ({ browser }) => {
  test.setTimeout(300_000);
  const owner = await ownerToken();
  const staff = await staffToken();
  const [like] = await queryDocs("products", { name: SAME_CATEGORY_AS });
  expect(like, `${SAME_CATEGORY_AS} is in the seeded menu`).toBeTruthy();
  const id = tag("cco");
  const sfx = id.slice(-5);
  const WINGS = `E2E Off Wings ${sfx}`;
  const BOX = `E2E Off Box ${sfx}`;
  const wingsPid = `${id}-wings`;
  const boxId = `${id}-box`;
  const inv = `inventory/${id}-inv`;
  const invId = inv.split("/")[1]!;
  const recipe = `stockRecipes/${boxId}`;
  const cleanup = [`products/${boxId}`, inv, recipe];
  const seeded = await commitAdmin([
    updateWrite(
      `products/${boxId}`,
      {
        branchId: String(like!.data.branchId),
        categoryId: String(like!.data.categoryId),
        name: BOX,
        type: "simple",
        basePrice: 500,
        variations: [],
        dealItems: [],
        imageUrl: "",
        compareAtPrice: null,
        isActive: true,
        sortOrder: 999,
      },
      { exists: false },
    ),
    invRow(inv, owner.uid, { productId: wingsPid, productName: WINGS, currentStock: 100, unit: "pcs" }),
    updateWrite(
      recipe,
      {
        productId: boxId,
        productName: BOX,
        lines: [{ productId: wingsPid, name: WINGS, qty: 6 }],
        updatedAt: new Date().toISOString(),
        updatedBy: owner.uid,
        updatedByName: "E2E Owner",
      },
      { serverTime: ["updatedAtServer"], exists: false },
    ),
  ]);
  expect(seeded.status, seeded.body).toBe(200);
  const stock = async () => (await getDoc(inv))?.data.currentStock;
  const customer = tag("cc-offline");

  try {
    const { context, page } = await newSession(browser, "staff");
    await stubPrinting(page);
    const pos = new Pos(page);
    await pos.goto();
    await pos.waitCounterReady();
    await pos.waitAllSynced(30_000);
    // The menu, stock rows and rules are kept on this PC (cache + saved catalog).
    await page.waitForTimeout(3_000);
    await context.setOffline(true);
    await expect.poll(() => page.evaluate(() => navigator.onLine)).toBe(false);

    // Offline sale: the rule takes 6 → 94 at once, waiting to sync.
    await pos.addProduct(BOX);
    await pos.checkout({ customer, print: false });
    const sheet = await openInventory(pos);
    const stockRow = sheet.locator("li").filter({ hasText: WINGS });
    await expect(stockRow).toContainText("94");
    await expect(stockRow).toContainText("Waiting to sync");

    // Offline count: Expected is the pending 94; the shelf has 90.
    await sheet.getByRole("tab", { name: "Closing count" }).click();
    await sheet.getByRole("button", { name: "Start count" }).click();
    const form = page.getByRole("dialog", { name: "Count stock" });
    await form.getByPlaceholder("Search stock items").fill(sfx);
    const row = countRow(form, WINGS);
    await expect(row).toContainText("94");
    await form.getByLabel(`Counted — ${WINGS}`).fill("90");
    await expect(row).toContainText("−4short");
    await form.getByRole("button", { name: "Save count" }).click();
    await page.getByRole("alertdialog", { name: "Save closing count?" }).getByRole("button", { name: "Save count" }).click();
    const done = page.getByRole("alertdialog", { name: "Count saved" });
    await expect(done).toBeVisible({ timeout: 30_000 });
    await expect(done).toContainText("Saved on this PC. It uploads by itself when the internet is back.");
    await done.getByRole("button", { name: "OK", exact: true }).click();
    const card = sheet.getByRole("button", { name: /^Open count — / }).first();
    await expect(card).toContainText("Waiting to upload");
    await expect(card).toContainText("Short 4");
    await shot(page, "cc-16-pos-offline-count");
    await sheet.getByRole("tab", { name: "Stock", exact: true }).click();
    await expect(stockRow).toContainText("90");
    await expect(stockRow).not.toContainText("94");
    // Nothing reached the cloud yet.
    expect(await stock()).toBe(100);
    expect(await countsWith(invId)).toHaveLength(0);
    expect(await queryDocs("orders", { customerName: customer })).toHaveLength(0);

    // ── Net back: the sale (−6) and the count (−4) land once → 90 ──
    await context.setOffline(false);
    const sale = await waitForOne("orders", { customerName: customer }, (d) => isTimestamp(d.data.syncedAtServer), 90_000);
    cleanup.push(`orders/${sale.id}`);
    expect((sale.data.items as Json[])[0]!.stockUse).toEqual([{ productId: wingsPid, qty: 6 }]);
    await expect.poll(stock, { timeout: 90_000 }).toBe(90);
    let counts: FsDoc[] = [];
    await expect.poll(async () => (counts = await countsWith(invId)).length, { timeout: 60_000 }).toBe(1);
    const count = counts[0]!;
    cleanup.push(`stockCounts/${count.id}`, `activityLogs/stockcount_${count.id}`);
    expect(count.data).toMatchObject({ createdBy: staff.uid, totals: { counted: 1, short: 4, over: 0, wasted: 0 } });
    expect((count.data.lines as Line[])[0]).toMatchObject({ inventoryItemId: invId, expected: 94, counted: 90, diff: -4 });
    await pos.waitAllSynced(90_000);
    await expect(stockRow).toContainText("90");
    await expect(stockRow).not.toContainText("Waiting to sync", { timeout: 60_000 });
    await sheet.getByRole("tab", { name: "Closing count" }).click();
    await expect(card).toContainText("Short 4");
    await expect(card).not.toContainText("Waiting to upload", { timeout: 60_000 });

    // Exactly once, also a while later.
    await page.waitForTimeout(8_000);
    expect(await stock()).toBe(90);
    expect(await countsWith(invId)).toHaveLength(1);
    const moves = await queryDocs("stockMovements", { inventoryItemId: invId });
    expect(moves.map((m) => m.id).sort()).toEqual([`${count.id}__a__${invId}`, `${sale.id}__${wingsPid}`].sort());
    expect(moves.find((m) => m.id === `${sale.id}__${wingsPid}`)?.data).toMatchObject({ movementType: "sale", quantity: 6 });
    expect(moves.find((m) => m.id === `${count.id}__a__${invId}`)?.data).toMatchObject({ movementType: "adjustment", delta: -4 });
    cleanup.push(...moves.map((m) => `stockMovements/${m.id}`));
    await context.close();
  } finally {
    for (const o of await queryDocs("orders", { customerName: customer })) cleanup.push(`orders/${o.id}`);
    for (const m of await queryDocs("stockMovements", { inventoryItemId: invId })) cleanup.push(`stockMovements/${m.id}`);
    for (const c of await countsWith(invId)) cleanup.push(`stockCounts/${c.id}`, `activityLogs/stockcount_${c.id}`);
    await commitAdmin([...new Set(cleanup)].map(deleteWrite));
  }
});
