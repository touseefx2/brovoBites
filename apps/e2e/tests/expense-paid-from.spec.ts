/**
 * Expense "paid from": the cash drawer (default) or bank / own pocket. Only
 * drawer expenses leave the drawer's expected cash; the others are still the
 * day's expenses and show as a note on the cash drawer page and a
 * "Not from drawer" tag in the lists. An expense saved before the field
 * existed (no `fromDrawer`) counts as from the drawer.
 *
 * Shares the branch's drawer for today — run with --workers=1.
 *
 * Screenshots go to E2E_FIX_SHOTS_DIR (default test-results/fix-shots).
 */
import { mkdirSync } from "fs";
import { join } from "path";
import { expect, test, type Locator, type Page } from "@playwright/test";
import {
  commitAdmin,
  confirmAlert,
  deleteWrite,
  karachiDateKey,
  newSession,
  ownerToken,
  Pos,
  queryDocs,
  serialOnly,
  tag,
  updateWrite,
  waitForOne,
} from "./support";

const SHOTS = process.env.E2E_FIX_SHOTS_DIR || join(__dirname, "..", "test-results", "fix-shots");
mkdirSync(SHOTS, { recursive: true });

/** A screenshot that never fails the test. */
async function shot(target: Page | Locator, name: string) {
  await target.screenshot({ path: join(SHOTS, `${name}.png`) }).catch(() => {});
}

/* ─────────────── cash drawer page (as in cash-drawer.spec.ts) ─────────────── */

function openSection(page: Page) {
  return page.locator("section").filter({ has: page.getByRole("heading", { name: "Drawer open" }) });
}

function stat(page: Page, label: string) {
  return openSection(page)
    .locator("div.bg-white.p-4")
    .filter({ has: page.getByText(label, { exact: true }) })
    .locator("p")
    .nth(1);
}

async function gotoDrawer(page: Page) {
  await page.goto("/admin/cash-drawer");
  await expect(page.getByRole("heading", { name: "Cash Drawer", level: 1 })).toBeVisible({ timeout: 30_000 });
  await expect(openSection(page).or(page.getByRole("button", { name: "Open drawer" }))).toBeVisible({
    timeout: 30_000,
  });
}

async function openDrawer(page: Page, amount: number) {
  await page.getByRole("button", { name: "Open drawer" }).click();
  await page.locator('input[type="number"]').fill(String(amount));
  await page.getByRole("button", { name: "Open drawer" }).click();
  await expect(openSection(page)).toBeVisible({ timeout: 15_000 });
  await expect(page.locator(".toast-error")).toHaveCount(0);
}

async function closeDrawer(page: Page, count: number) {
  const section = openSection(page);
  const start = section.getByRole("button", { name: "Close drawer" });
  await expect(start).toBeEnabled({ timeout: 30_000 });
  await start.click();
  await section.locator('input[type="number"]').fill(String(count));
  await section.getByRole("button", { name: "Close drawer" }).click();
  await confirmAlert(page, "Close cash drawer?");
  await expect(section).toBeHidden({ timeout: 15_000 });
  await expect(page.locator(".toast-error")).toHaveCount(0);
}

const otherNote = (page: Page) => page.getByTestId("drawer-other-expenses");
const noteText = (amount: string, count: number) =>
  `${amount} of today's expenses (${count}) paid by bank / own pocket — not taken from the drawer.`;

async function expectDrawer(page: Page, want: { expenses: string; expected: string; note: string | null }) {
  await gotoDrawer(page);
  await expect(stat(page, "Expenses")).toHaveText(want.expenses, { timeout: 30_000 });
  await expect(stat(page, "Expected cash")).toHaveText(want.expected);
  if (want.note) await expect(otherNote(page)).toHaveText(want.note);
  else await expect(otherNote(page)).toHaveCount(0);
}

/* ─────────────── admin Expenses page ─────────────── */

async function gotoAdminExpenses(page: Page) {
  await page.goto("/admin/expenses");
  await expect(page.getByRole("heading", { name: "Expenses", level: 1 })).toBeVisible({ timeout: 30_000 });
  // The branch list must have loaded before "Add expense" (admin-expenses-race.spec.ts).
  await expect(page.locator("select", { has: page.locator("option", { hasText: "All branches" }) })).toBeVisible({
    timeout: 30_000,
  });
}

function adminModal(page: Page, heading: "Add expense" | "Edit expense") {
  return page.locator("div.panel").filter({ has: page.getByRole("heading", { name: heading }) });
}

function adminRow(page: Page, desc: string) {
  return page.locator("div.rounded-xl.border").filter({ hasText: desc });
}

async function adminAdd(page: Page, opts: { desc: string; amount: number; bank?: boolean; shotName?: string }) {
  await gotoAdminExpenses(page);
  await page.getByRole("button", { name: "Add expense" }).click();
  const modal = adminModal(page, "Add expense");
  await expect(modal).toBeVisible();
  // A new expense starts as paid from the drawer.
  await expect(modal.getByTestId("expense-paid-drawer")).toHaveAttribute("aria-checked", "true");
  await expect(modal.getByTestId("expense-paid-other")).toHaveAttribute("aria-checked", "false");
  await modal.getByPlaceholder("Description").fill(opts.desc);
  await modal.locator('input[type="number"]').fill(String(opts.amount));
  if (opts.bank) {
    await modal.getByTestId("expense-paid-other").click();
    await expect(modal.getByTestId("expense-paid-other")).toHaveAttribute("aria-checked", "true");
    await expect(modal).toContainText("Not from the drawer — still counted as an expense, drawer cash unchanged");
  }
  if (opts.shotName) await shot(modal, opts.shotName);
  await modal.getByRole("button", { name: "Save", exact: true }).click();
  await expect(modal).toBeHidden({ timeout: 15_000 });
}

async function adminSwitch(page: Page, desc: string, toDrawer: boolean) {
  await gotoAdminExpenses(page);
  const row = adminRow(page, desc);
  await expect(row).toHaveCount(1, { timeout: 30_000 });
  await row.getByRole("button", { name: "Edit", exact: true }).click();
  const modal = adminModal(page, "Edit expense");
  await expect(modal).toBeVisible();
  // The form loads the saved value.
  await expect(modal.getByTestId(toDrawer ? "expense-paid-other" : "expense-paid-drawer")).toHaveAttribute(
    "aria-checked",
    "true",
  );
  await modal.getByTestId(toDrawer ? "expense-paid-drawer" : "expense-paid-other").click();
  await modal.getByRole("button", { name: "Save", exact: true }).click();
  await expect(modal).toBeHidden({ timeout: 15_000 });
}

/* ─────────────── test ─────────────── */

test("expense paid from: only drawer expenses leave the drawer; bank / own pocket ones show as a note and a tag", async ({
  browser,
}) => {
  test.setTimeout(360_000);
  serialOnly();
  const owner = await ownerToken();
  const today = karachiDateKey();
  const { context, page } = await newSession(browser, "owner");
  const run = tag("paidfrom");
  const descA = `${run}-drawer`;
  const descB = `${run}-bank`;
  const descOld = `${run}-old`;
  const descPos = `${run}-pos`;

  try {
    // Baseline: whatever earlier tests did today ends at a close; this drawer
    // (reopened the same day) counts only expenses entered after it opened.
    await gotoDrawer(page);
    if (!(await openSection(page).isVisible())) await openDrawer(page, 0);
    await closeDrawer(page, 1);
    await openDrawer(page, 1000);
    await expect(stat(page, "Expected cash")).toHaveText("Rs 1,000", { timeout: 30_000 });

    // ── Admin: one from the drawer (default), one by bank ──
    await adminAdd(page, { desc: descA, amount: 70 });
    await adminAdd(page, { desc: descB, amount: 500, bank: true, shotName: "admin-expense-form-bank-en" });
    const a = await waitForOne("expenses", { description: descA });
    const b = await waitForOne("expenses", { description: descB });
    // A drawer expense is saved exactly as before (no field); a bank one says so.
    expect(a.data.fromDrawer).toBeUndefined();
    expect(b.data.fromDrawer).toBe(false);

    // An expense saved before the field existed (no `fromDrawer`): from the drawer.
    const oldId = `${run}-old`;
    const seeded = await commitAdmin([
      updateWrite(
        `expenses/${oldId}`,
        {
          branchId: "main",
          category: "supplies",
          description: descOld,
          amount: 30,
          date: today,
          createdBy: owner.uid,
          createdByName: "E2E Owner",
          createdAt: new Date().toISOString(),
        },
        { serverTime: ["createdAtServer"], exists: false },
      ),
    ]);
    expect(seeded.status, seeded.body).toBe(200);

    // The list tags only the bank one.
    await gotoAdminExpenses(page);
    await expect(adminRow(page, descB).getByTestId("expense-not-from-drawer")).toHaveText("Not from drawer", {
      timeout: 30_000,
    });
    await expect(adminRow(page, descA)).toHaveCount(1);
    await expect(adminRow(page, descA).getByTestId("expense-not-from-drawer")).toHaveCount(0);
    await expect(adminRow(page, descOld).getByTestId("expense-not-from-drawer")).toHaveCount(0);
    await shot(page, "admin-expenses-list-tag-en");

    // 1000 − 70 − 30 = 900; the Rs 500 paid by bank is only a note.
    await expectDrawer(page, { expenses: "-Rs 100", expected: "Rs 900", note: noteText("Rs 500", 1) });
    await shot(page, "cash-drawer-note-en");

    // ── Edits switch it, and the drawer follows ──
    await adminSwitch(page, descB, true);
    await waitForOne("expenses", { description: descB }, (d) => d.data.fromDrawer === true);
    await expectDrawer(page, { expenses: "-Rs 600", expected: "Rs 400", note: null });

    await adminSwitch(page, descA, false);
    await waitForOne("expenses", { description: descA }, (d) => d.data.fromDrawer === false);
    await expectDrawer(page, { expenses: "-Rs 530", expected: "Rs 470", note: noteText("Rs 70", 1) });

    // ── POS expenses sheet: defaults to the drawer, back to it after each save ──
    const pos = new Pos(page);
    await pos.goto();
    let sheet = await pos.openExpenses();
    const drawerOpt = sheet.getByTestId("expense-paid-drawer");
    const otherOpt = sheet.getByTestId("expense-paid-other");
    await expect(drawerOpt).toHaveAttribute("aria-checked", "true");
    await expect(otherOpt).toHaveAttribute("aria-checked", "false");
    await sheet.locator('form input[type="number"]').fill("40");
    await sheet.getByLabel("Description").fill(descPos);
    await otherOpt.click();
    await expect(otherOpt).toHaveAttribute("aria-checked", "true");
    await shot(page, "pos-expense-sheet-bank-en");
    await sheet.getByRole("button", { name: /Add expense/ }).click();
    const posRow = sheet.locator("li").filter({ hasText: descPos });
    await expect(posRow).toBeVisible();
    await expect(posRow.getByTestId("expense-not-from-drawer")).toBeVisible();
    await expect(drawerOpt).toHaveAttribute("aria-checked", "true");
    const d = await waitForOne("expenses", { description: descPos }, (x) => x.data.fromDrawer === false);
    expect(d.data.amount).toBe(40);
    await pos.waitAllSynced(60_000);
    await expectDrawer(page, { expenses: "-Rs 530", expected: "Rs 470", note: noteText("Rs 110", 2) });

    // POS edit (offline queue path): bank → drawer.
    await pos.goto();
    sheet = await pos.openExpenses();
    const row = sheet.locator("li").filter({ hasText: descPos });
    await row.getByRole("button", { name: "Edit" }).click();
    const edit = page.getByRole("dialog", { name: "Edit expense" });
    await expect(edit).toBeVisible();
    await expect(edit.getByTestId("expense-paid-other")).toHaveAttribute("aria-checked", "true");
    const save = edit.getByRole("button", { name: "Save changes" });
    await edit.getByTestId("expense-paid-drawer").click();
    // Changing only where it was paid from is a change.
    await expect(save).toBeEnabled();
    await save.click();
    await expect(edit).toBeHidden();
    await waitForOne("expenses", { description: descPos }, (x) => x.data.fromDrawer === true);
    await pos.waitAllSynced(60_000);
    await expectDrawer(page, { expenses: "-Rs 570", expected: "Rs 430", note: noteText("Rs 70", 1) });

    // Urdu: the note and the form choice.
    await page.evaluate(() => localStorage.setItem("bravobites-locale", "ur"));
    await page.reload();
    await expect(otherNote(page)).toBeVisible({ timeout: 30_000 });
    await expect(otherNote(page)).toContainText("بینک / اپنی جیب");
    await shot(page, "cash-drawer-note-ur");
    await page.goto("/admin/expenses");
    await expect(adminRow(page, descA).getByTestId("expense-not-from-drawer")).toHaveText("دراز سے نہیں", {
      timeout: 30_000,
    });
    await adminRow(page, descA).getByRole("button", { name: "ترمیم", exact: true }).click();
    const urModal = page.locator("div.panel").filter({ has: page.getByRole("heading", { name: "خرچہ ترمیم" }) });
    await expect(urModal.getByTestId("expense-paid-other")).toHaveAttribute("aria-checked", "true");
    await shot(urModal, "admin-expense-form-bank-ur");
    await page.keyboard.press("Escape");
    await page.evaluate(() => localStorage.setItem("bravobites-locale", "en"));

    // The close saves the same expected cash.
    await gotoDrawer(page);
    await expect(stat(page, "Expected cash")).toHaveText("Rs 430", { timeout: 30_000 });
    const open = await waitForOne("cashDrawers", { branchId: "main", status: "open" });
    await closeDrawer(page, 430);
    await expect
      .poll(async () => (await queryDocs("cashDrawers", { branchId: "main", status: "closed" })).find((x) => x.id === open.id)?.data, {
        timeout: 30_000,
      })
      .toMatchObject({ expectedCash: 430, closingCount: 430, difference: 0 });
  } finally {
    await page.evaluate(() => localStorage.setItem("bravobites-locale", "en")).catch(() => {});
    const mine = (
      await Promise.all([descA, descB, descOld, descPos].map((description) => queryDocs("expenses", { description })))
    ).flat();
    if (mine.length) await commitAdmin(mine.map((x) => deleteWrite(x.path)));
    await context.close();
  }
});
