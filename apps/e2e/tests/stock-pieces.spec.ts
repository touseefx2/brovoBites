/**
 * Stock counted in pieces: Nuggets stocked as "pcs" (one row for every size).
 * A 12 pcs sale takes 12, two loose pieces in a custom deal take 2, and a
 * cancel gives the same pieces back.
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
  waitForOne,
} from "./support";

const NUGGETS = "Nuggets"; // e2e menu: sizes "6 pcs" (Rs 450) / "12 pcs" (Rs 900)

function editor(page: Page): Locator {
  return page.getByRole("dialog").filter({ has: page.locator("#deal-editor-title") });
}

test.beforeEach(() => serialOnly());

test("nuggets stocked in pieces: 12 pcs sale → −12, 2 loose in a custom deal → −2, cancel → +2", async ({ browser }) => {
  test.setTimeout(240_000);
  const owner = await ownerToken();
  const [product] = await queryDocs("products", { name: NUGGETS });
  expect(product, `${NUGGETS} is in the seeded menu`).toBeTruthy();
  const id = product!.id;

  const invPath = `inventory/${tag("pcs-inv")}`;
  const seeded = await commitAdmin([
    updateWrite(
      invPath,
      {
        branchId: BRANCH_ID,
        productId: id,
        productName: NUGGETS,
        currentStock: 100,
        lowStockThreshold: 10,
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
  const cleanup = [invPath];
  const stock = async () => (await getDoc(invPath))?.data.currentStock;

  try {
    const { context, page } = await newSession(browser, "owner");
    await page.route("http://127.0.0.1:17800/**", (r) => r.abort());
    await page.route("**/api/local-print", (r) => r.fulfill({ status: 500, body: "" }));
    const pos = new Pos(page);
    await pos.goto();
    await pos.waitCounterReady();

    // 1. A 12 pcs box → 12 pieces.
    await pos.addProduct(NUGGETS);
    await page.getByRole("button", { name: /12 pcs/ }).click();
    const boxBuyer = tag("pcs-box");
    await pos.checkout({ customer: boxBuyer, print: false });
    const box = await waitForOne("orders", { customerName: boxBuyer }, (d) => isTimestamp(d.data.syncedAtServer), 90_000);
    await expect.poll(stock, { timeout: 45_000 }).toBe(88);
    cleanup.push(`stockMovements/${box.id}__${id}`);
    expect((await getDoc(`stockMovements/${box.id}__${id}`))?.data).toMatchObject({ movementType: "sale", quantity: 12 });

    // 2. A custom deal with 2 loose pieces → 2, not a whole pack.
    await page.getByRole("button", { name: /Custom deal/ }).click();
    const ed = editor(page);
    await expect(ed).toBeVisible();
    await ed.locator("#deal-editor-title").fill("Two Nuggets");
    await ed
      .locator(".pos-deal-tile", { has: page.locator(".pos-deal-tile-name", { hasText: /^Nuggets$/ }) })
      .click();
    const nug = ed.locator(".pos-deal-row.is-added", { has: page.locator(".pos-deal-row-print", { hasText: /^Nuggets \(/ }) });
    await nug.locator(".pos-deal-pcs", { hasText: /^2$/ }).click();
    await expect(nug.locator(".pos-deal-row-print")).toHaveText("Nuggets (2 pcs)");
    await ed.getByRole("button", { name: /Add to order/ }).click();
    await expect(ed).toBeHidden();
    const dealBuyer = tag("pcs-deal");
    await pos.checkout({ customer: dealBuyer, print: false });
    const deal = await waitForOne("orders", { customerName: dealBuyer }, (d) => isTimestamp(d.data.syncedAtServer), 90_000);
    await expect.poll(stock, { timeout: 45_000 }).toBe(86);
    cleanup.push(`stockMovements/${deal.id}__${id}`);
    expect((await getDoc(`stockMovements/${deal.id}__${id}`))?.data).toMatchObject({ movementType: "sale", quantity: 2 });

    // 3. Cancel the deal → the same 2 pieces back.
    const sheet = await pos.openOrder(dealBuyer);
    await sheet.getByRole("button", { name: "Cancel order" }).click();
    await confirmAlert(page, "Cancel this order?");
    await acknowledgeSuccess(page, "Order cancelled");
    await expect.poll(stock, { timeout: 45_000 }).toBe(88);
    cleanup.push(`stockMovements/restock_${deal.id}__${id}`);
    await pos.waitAllSynced(60_000);
    expect(await stock()).toBe(88);

    // 4. A menu deal with "4 Nuggets": Admin shows it in pieces; set to 3 → a sale takes 3.
    const [like] = await queryDocs("products", { name: "1. Solo Zinger Deal" });
    const dealId = tag("pcs-menu-deal");
    const DEAL = `E2E Nugget Deal ${dealId.slice(-5)}`;
    const dealPath = `products/${dealId}`;
    cleanup.push(dealPath);
    const made = await commitAdmin([
      updateWrite(
        dealPath,
        {
          branchId: String(like!.data.branchId),
          categoryId: String(like!.data.categoryId),
          name: DEAL,
          type: "bundle",
          basePrice: 300,
          variations: [],
          dealItems: [{ productId: id, label: "4 Nuggets", qty: 1, pieces: 4, pack: 6 }],
          imageUrl: "",
          compareAtPrice: null,
          isActive: true,
          sortOrder: 999,
        },
        { exists: false },
      ),
    ]);
    expect(made.status, made.body).toBe(200);

    await page.goto(`/admin/menu/${dealId}/edit`);
    const piecesBox = page.getByRole("spinbutton", { name: /^Pieces — Nuggets$/ });
    await expect(piecesBox).toHaveValue("4", { timeout: 30_000 });
    await piecesBox.fill("3");
    await page.locator('button[type="submit"]').click();
    await expect(page).not.toHaveURL(/\/edit/, { timeout: 20_000 });
    await expect
      .poll(async () => ((await getDoc(dealPath))?.data.dealItems as { pieces?: number }[] | undefined)?.[0]?.pieces, {
        timeout: 20_000,
      })
      .toBe(3);

    await pos.goto();
    await pos.waitCounterReady();
    // The POS shows this browser's saved menu first; the live one (the deal now 3 pieces)
    // follows within a moment — add only then, or the old 4-piece deal is sold.
    await page.waitForTimeout(3_000);
    await pos.addProduct(DEAL);
    const menuBuyer = tag("pcs-menu");
    await pos.checkout({ customer: menuBuyer, print: false });
    const menuSale = await waitForOne("orders", { customerName: menuBuyer }, (d) => isTimestamp(d.data.syncedAtServer), 90_000);
    await expect.poll(stock, { timeout: 45_000 }).toBe(85);
    cleanup.push(`stockMovements/${menuSale.id}__${id}`);
    // The saved name says the new count, so the receipt / kitchen print "Nuggets (3 pcs)".
    expect((menuSale.data.items as { parts?: unknown[] }[])[0]!.parts).toEqual([
      { productId: id, label: "Nuggets (3 pcs)", qty: 1, pieces: 3, pack: 6 },
    ]);
    await context.close();
  } finally {
    await commitAdmin(cleanup.map(deleteWrite));
  }
});
