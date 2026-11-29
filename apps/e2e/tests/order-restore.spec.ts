/**
 * Edit order with the menu beside the bill (POS-style cards), then cancel →
 * restore (undo cancel) → cancel again. Restore makes the order a sale again:
 * status completed, restoredCount 1, stock taken again, logged; the sheet stays
 * open and editable. Each cancel / restore is its own stock step (no step is
 * skipped as "already done" on the second cancel).
 */
import { expect, test } from "@playwright/test";
import {
  acknowledgeSuccess,
  commitAdmin,
  confirmAlert,
  deleteWrite,
  getDoc,
  newSession,
  ownerToken,
  Pos,
  queryDocs,
  tag,
  updateWrite,
  waitForOne,
} from "./support";

const TRACKED = "Special Spring Roll"; // Rs 480, stock row seeded below
const ADDED = "Chicken Tikka Spring Roll"; // Rs 410, added from the sheet's menu

test("edit from the menu pane, cancel, restore, cancel again — stock and log follow", async ({ browser }) => {
  test.setTimeout(240_000);
  const owner = await ownerToken();
  const [product] = await queryDocs("products", { name: TRACKED });
  expect(product, `${TRACKED} is in the seeded menu`).toBeTruthy();
  const PID = product!.id;
  expect(await queryDocs("inventory", { branchId: "main", productId: PID })).toHaveLength(0);

  const invPath = `inventory/${tag("inv-restore")}`;
  const cleanup = [invPath];
  const seeded = await commitAdmin([
    updateWrite(
      invPath,
      {
        branchId: "main",
        productId: PID,
        productName: TRACKED,
        currentStock: 5,
        lowStockThreshold: 1,
        unit: "pcs",
        lastUpdated: new Date().toISOString(),
        createdBy: owner.uid,
        createdByName: "E2E Owner",
        createdAt: new Date(Date.now() - 60_000).toISOString(),
      },
      { serverTime: ["lastUpdatedServer"], exists: false },
    ),
  ]);
  expect(seeded.status, seeded.body).toBe(200);
  const stock = () => getDoc(invPath).then((d) => d?.data.currentStock);

  try {
    const { context, page } = await newSession(browser, "owner");
    const pos = new Pos(page);
    await pos.goto();
    const customer = tag("restore");
    const sale = await pos.sell(TRACKED, customer);
    expect(sale.data.total).toBe(480);
    await pos.waitAllSynced(60_000);
    await expect.poll(stock, { timeout: 30_000 }).toBe(4);

    // ── Edit: the menu sits beside the bill (wide screen) — tap a card to add ──
    let sheet = await pos.openOrder(customer);
    const menu = sheet.getByTestId("order-menu-picker");
    await expect(menu).toBeVisible();
    await expect(sheet.getByTestId("order-add-items")).toBeHidden();
    // The item already on the order is marked on its card.
    await menu.getByTestId("order-menu-search").fill("Spring Roll");
    await expect(menu.getByTestId("order-menu-item").filter({ hasText: TRACKED })).toContainText("×1");
    await menu.getByTestId("order-menu-item").filter({ hasText: ADDED }).click();
    await expect(menu.getByTestId("order-menu-item").filter({ hasText: ADDED })).toContainText("×1");
    await expect(sheet.locator("footer")).toContainText("Rs 890");
    await sheet.getByRole("button", { name: "Save changes" }).click();
    await confirmAlert(page, "Save order changes?");
    await acknowledgeSuccess(page, "Order updated");
    await waitForOne("orders", { customerName: customer }, (d) => d.data.total === 890);
    await pos.waitAllSynced(60_000);

    // ── Cancel: stock back ──
    sheet = await pos.openOrder(customer);
    await sheet.getByRole("button", { name: "Cancel order" }).click();
    await confirmAlert(page, "Cancel this order?");
    await acknowledgeSuccess(page, "Order cancelled");
    await waitForOne("orders", { customerName: customer }, (d) => d.data.status === "cancelled");
    await expect.poll(stock, { timeout: 45_000 }).toBe(5);
    expect((await getDoc(`stockMovements/restock_${sale.id}__${PID}`))?.data.movementType).toBe("restock");
    await pos.waitAllSynced(60_000);

    // ── Cancelled: read-only, no menu — Restore ──
    sheet = await pos.openOrder(customer);
    await expect(sheet.getByTestId("order-cancelled-panel")).toBeVisible();
    await expect(sheet.getByTestId("order-menu-picker")).toHaveCount(0);
    await expect(sheet.getByRole("button", { name: "Save changes" })).toHaveCount(0);
    await sheet.getByTestId("order-restore").click();
    await confirmAlert(page, "Restore this order?", "Restore order");
    await acknowledgeSuccess(page, "Order restored");
    // Still open, now a sale again: editable, with the menu.
    await expect(sheet).toBeVisible();
    await expect(sheet.getByTestId("order-cancelled-panel")).toHaveCount(0);
    await expect(sheet.getByTestId("order-menu-picker")).toBeVisible();
    await expect(sheet.getByRole("button", { name: "Save changes" })).toBeVisible();

    const restored = await waitForOne("orders", { customerName: customer }, (d) => d.data.status === "completed");
    expect(restored.data.restoredCount).toBe(1);
    expect(restored.data.total).toBe(890);
    expect(restored.data.updatedBy).toBe(owner.uid);
    await expect.poll(stock, { timeout: 45_000 }).toBe(4);
    // Keyed by the restore itself (resale_<order>_<restore id>), so a retry finishes its own take.
    const resales = (await queryDocs("stockMovements", { productId: PID, movementType: "sale" })).filter((d) =>
      d.id.startsWith(`resale_${sale.id}_`),
    );
    expect(resales).toHaveLength(1);
    expect(resales[0]!.data).toMatchObject({ movementType: "sale", quantity: 1, previousStock: 5, newStock: 4 });
    cleanup.push(`stockMovements/${resales[0]!.id}`);
    // The drawer's restore log: when the cancel was made and when it was undone.
    const restores = restored.data.restores as { cancelAt: string; at: string }[];
    expect(restores).toHaveLength(1);
    expect(restores[0]!.cancelAt < restores[0]!.at).toBe(true);
    expect((restored.data.restoreTake as { take: boolean }).take).toBe(true);
    // The order has two "update" logs now (the edit and the restore).
    await expect
      .poll(
        async () =>
          (await queryDocs("activityLogs", { entityId: sale.id, action: "update" }))
            .filter((d) => String(d.data.summary).startsWith("Restored order"))
            .map((d) => [d.data.createdBy, (d.data.change as { restored?: boolean } | undefined)?.restored]),
        { timeout: 45_000 },
      )
      .toEqual([[owner.uid, true]]);
    await pos.waitAllSynced(60_000);

    // ── Cancel again from the same sheet: its own give-back (not skipped) ──
    await sheet.getByRole("button", { name: "Cancel order" }).click();
    await confirmAlert(page, "Cancel this order?");
    await acknowledgeSuccess(page, "Order cancelled");
    await waitForOne("orders", { customerName: customer }, (d) => d.data.status === "cancelled");
    await expect.poll(stock, { timeout: 45_000 }).toBe(5);
    expect((await getDoc(`stockMovements/restock_${sale.id}_r1__${PID}`))?.data.movementType).toBe("restock");
    cleanup.push(`stockMovements/restock_${sale.id}_r1__${PID}`, `stockMovements/restock_${sale.id}__${PID}`);
    await pos.waitAllSynced(60_000);
    expect(await stock()).toBe(5);

    // Activity log (POS): the restore shows with its own label.
    await context.close();
  } finally {
    await commitAdmin(cleanup.map((p) => deleteWrite(p)));
  }
});

test("smaller screen: Add item opens the menu over the bill; Done goes back", async ({ browser }) => {
  test.setTimeout(120_000);
  const { context, page } = await newSession(browser, "owner");
  const pos = new Pos(page);
  await pos.goto();
  const customer = tag("restore-tablet");
  await pos.sell("Classic Zinger", customer);
  await pos.waitAllSynced(60_000);
  // Tablet width: no menu beside the bill.
  await page.setViewportSize({ width: 820, height: 1180 });
  const sheet = await pos.openOrder(customer);
  await expect(sheet.getByTestId("order-menu-picker")).toHaveCount(0);
  await sheet.getByTestId("order-add-items").click();
  const menu = sheet.getByTestId("order-menu-picker");
  await expect(menu).toBeVisible();
  await menu.getByTestId("order-menu-search").fill("Mint Margarita");
  await menu.getByTestId("order-menu-item").filter({ hasText: "Mint Margarita" }).click();
  await menu.getByTestId("order-menu-item").filter({ hasText: "Mint Margarita" }).click();
  await expect(menu.getByTestId("order-menu-item").filter({ hasText: "Mint Margarita" })).toContainText("×2");
  await menu.getByTestId("order-menu-done").click();
  await expect(menu).toHaveCount(0);
  await expect(sheet.locator("footer")).toContainText("Rs 780");
  await context.close();
});

test("edit order: delivery charges Auto (shop fee) | Manual — saved and kept when reopened", async ({ browser }) => {
  test.setTimeout(150_000);
  const { context, page } = await newSession(browser, "owner");
  const pos = new Pos(page);
  await pos.goto();
  const customer = tag("dlv-edit");
  const sale = await pos.sell("Classic Zinger", customer); // Rs 380, dine-in
  await pos.waitAllSynced(60_000);

  let sheet = await pos.openOrder(customer);
  await sheet.getByRole("button", { name: "Delivery", exact: true }).click();
  // Auto: the shop's fee, read-only.
  await expect(sheet.getByTestId("order-dlv-auto")).toHaveAttribute("aria-checked", "true");
  const autoText = (await sheet.getByTestId("order-dlv-auto-amount").innerText()).replace(/,/g, "");
  const shopFee = Number(/Rs\s*([\d.]+)/.exec(autoText)?.[1] ?? "0");
  await expect(sheet.locator("footer")).toContainText(`Rs ${(380 + shopFee).toLocaleString("en-US")}`);
  // Manual: starts from that fee, then typed.
  await sheet.getByTestId("order-dlv-manual").click();
  const amount = sheet.getByTestId("order-dlv-amount");
  await expect(amount).toHaveValue(shopFee ? String(shopFee) : "");
  await amount.fill("250");
  await expect(sheet.locator("footer")).toContainText("Rs 630");
  await sheet.getByRole("button", { name: "Save changes" }).click();
  await confirmAlert(page, "Save order changes?");
  await acknowledgeSuccess(page, "Order updated");

  const saved = await waitForOne("orders", { customerName: customer }, (d) => d.data.total === 630);
  expect(saved.id).toBe(sale.id);
  expect(saved.data.orderType).toBe("delivery");
  expect(saved.data.deliveryCharges).toBe(250);
  await pos.waitAllSynced(60_000);

  // Reopened: the order's own fee is kept (Manual 250 unless that is the shop fee).
  sheet = await pos.openOrder(customer);
  await expect(sheet.locator("footer")).toContainText("Rs 630");
  if (shopFee !== 250) {
    await expect(sheet.getByTestId("order-dlv-manual")).toHaveAttribute("aria-checked", "true");
    await expect(sheet.getByTestId("order-dlv-amount")).toHaveValue("250");
  }
  // Back to Auto: the shop fee again.
  await sheet.getByTestId("order-dlv-auto").click();
  await expect(sheet.locator("footer")).toContainText(`Rs ${(380 + shopFee).toLocaleString("en-US")}`);
  await context.close();
});

test("owner undoes a full refund: money back, stock taken again, order editable, can refund again", async ({ browser }) => {
  test.setTimeout(240_000);
  const owner = await ownerToken();
  const NAME = "Chicken Tikka Spring Roll"; // Rs 410
  const [product] = await queryDocs("products", { name: NAME });
  expect(product).toBeTruthy();
  const PID = product!.id;
  expect(await queryDocs("inventory", { branchId: "main", productId: PID })).toHaveLength(0);
  const invPath = `inventory/${tag("inv-unrefund")}`;
  const cleanup = [invPath];
  const seeded = await commitAdmin([
    updateWrite(
      invPath,
      {
        branchId: "main",
        productId: PID,
        productName: NAME,
        currentStock: 5,
        lowStockThreshold: 1,
        unit: "pcs",
        lastUpdated: new Date().toISOString(),
        createdBy: owner.uid,
        createdByName: "E2E Owner",
        createdAt: new Date(Date.now() - 60_000).toISOString(),
      },
      { serverTime: ["lastUpdatedServer"], exists: false },
    ),
  ]);
  expect(seeded.status, seeded.body).toBe(200);
  const stock = () => getDoc(invPath).then((d) => d?.data.currentStock);
  try {
    const { context, page } = await newSession(browser, "owner");
    const pos = new Pos(page);
    await pos.goto();
    const customer = tag("unrefund");
    const sale = await pos.sell(NAME, customer);
    await pos.waitAllSynced(60_000);
    await expect.poll(stock, { timeout: 30_000 }).toBe(4);

    // Full refund → stock back.
    let sheet = await pos.openOrder(customer);
    await sheet.getByRole("button", { name: "Refund order" }).click();
    await sheet.locator('input[type="number"]').fill("410");
    await sheet.getByPlaceholder("e.g. wrong item, quality issue").fill("E2E full refund");
    await sheet.getByRole("button", { name: "Confirm refund" }).click();
    await confirmAlert(page, "Confirm this refund?");
    await acknowledgeSuccess(page, "Refund processed");
    await waitForOne("orders", { customerName: customer }, (d) => d.data.refundAmount === 410);
    await expect.poll(stock, { timeout: 45_000 }).toBe(5);
    await pos.waitAllSynced(60_000);

    // Owner: undo the refund — the order is a full sale again and editable.
    sheet = await pos.openOrder(customer);
    await expect(sheet.getByTestId("order-refunded-panel")).toBeVisible();
    await expect(sheet.getByRole("button", { name: "Save changes" })).toHaveCount(0);
    await sheet.getByTestId("order-undo-refund").click();
    await confirmAlert(page, "Undo this refund?", "Undo refund");
    await acknowledgeSuccess(page, "Refund undone");
    await expect(sheet).toBeVisible();
    await expect(sheet.getByTestId("order-refunded-panel")).toHaveCount(0);
    await expect(sheet.getByTestId("order-menu-picker")).toBeVisible();
    await expect(sheet.getByRole("button", { name: "Save changes" })).toBeVisible();

    const undone = await waitForOne("orders", { customerName: customer }, (d) => d.data.refundAmount === 0);
    expect(undone.id).toBe(sale.id);
    expect(undone.data.refundUndos).toEqual([expect.objectContaining({ amount: 410 })]);
    expect(undone.data.restoredCount).toBe(1); // a full refund's give-back ended a "life"
    await expect.poll(stock, { timeout: 45_000 }).toBe(4);
    const takes = (await queryDocs("stockMovements", { productId: PID, movementType: "sale" })).filter((d) =>
      d.id.startsWith(`unrefund_${sale.id}_`),
    );
    expect(takes).toHaveLength(1);
    cleanup.push(`stockMovements/${takes[0]!.id}`, `stockMovements/${sale.id}__${PID}`, `stockMovements/restock_${sale.id}__${PID}`);
    await expect
      .poll(async () =>
        (await queryDocs("activityLogs", { entityId: sale.id, action: "update" })).some((d) =>
          String(d.data.summary).startsWith("Refund undone"),
        ),
      )
      .toBe(true);
    await pos.waitAllSynced(60_000);

    // Refund again (partial): a fresh refund on the restored sale.
    await sheet.getByRole("button", { name: "Refund order" }).click();
    await sheet.locator('input[type="number"]').fill("100");
    await sheet.getByPlaceholder("e.g. wrong item, quality issue").fill("E2E second refund");
    await sheet.getByRole("button", { name: "Confirm refund" }).click();
    await confirmAlert(page, "Confirm this refund?");
    await acknowledgeSuccess(page, "Refund processed");
    const again = await waitForOne("orders", { customerName: customer }, (d) => d.data.refundAmount === 100);
    expect((again.data.refunds as unknown[]).length).toBe(2);
    await context.close();
  } finally {
    await commitAdmin(cleanup.map((p) => deleteWrite(p)));
  }
});
