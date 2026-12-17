/**
 * "Sound is off — tap to turn on": after every page load (Mac restart, Chrome
 * relaunch, the reload after a deploy) the browser keeps audio locked until a
 * click. With online ordering on, the POS says so; a web order that comes in
 * meanwhile is not lost — it rings once on the first click.
 *
 * Headless Chromium lets audio start without a click, so the test puts back
 * the real browser's rule (an init script): an AudioContext stays "suspended"
 * until resume() is called after a user gesture. Every sound the page plays is
 * recorded (AudioBufferSourceNode / OscillatorNode start) to count rings.
 *
 * Changes settings.onlineOrdering* (put back afterwards) — run with --workers=1.
 * Screenshots go to E2E_FIX_SHOTS_DIR (default test-results/fix-shots).
 */
import { mkdirSync } from "fs";
import { join } from "path";
import { expect, test, type Page } from "@playwright/test";
import {
  BASE_URL,
  BRANCH_ID,
  commitAdmin,
  deleteWrite,
  fetchFreshMenu,
  getDoc,
  newSession,
  Pos,
  queryDocs,
  serialOnly,
  updateWrite,
  type Json,
} from "./support";

const SHOTS = process.env.E2E_FIX_SHOTS_DIR || join(__dirname, "..", "test-results", "fix-shots");
mkdirSync(SHOTS, { recursive: true });

const SIMPLE = "Mexican Sandwich"; // Rs 400
const SETTINGS_KEYS = ["onlineOrderingEnabled", "onlineOrderFrom", "onlineOrderTo"] as const;
const WAIT_MINUTES = 60; // WEB_ORDER_LIMITS.expireMinutes: older "new" orders are Missed (no ring)

/** Chrome's autoplay rule (no audio before a user gesture) + a log of every sound started. */
function lockedAudioScript() {
  type W = Window & { __woSounds?: { kind: string; at: number }[] };
  const w = window as W;
  w.__woSounds = [];
  const log = (kind: string) => w.__woSounds!.push({ kind, at: Date.now() });
  const Real = window.AudioContext;
  if (!Real) return;
  class GestureLockedAudioContext extends Real {
    private unlocked = false;
    get state(): AudioContextState {
      const s = super.state;
      return s === "running" && !this.unlocked ? "suspended" : s;
    }
    resume(): Promise<void> {
      if (!navigator.userActivation?.hasBeenActive) return Promise.resolve();
      // A real resume takes a moment (the audio device starts): not before the
      // press that asked for it has reached the page's own handlers.
      return new Promise((r) => setTimeout(r, 40))
        .then(() => super.resume())
        .then(() => {
          if (this.unlocked) return;
          this.unlocked = true;
          this.dispatchEvent(new Event("statechange"));
        });
    }
  }
  window.AudioContext = GestureLockedAudioContext;
  // What the voice says after the tune ("New web order. Ref 4 8 2 1. Ali").
  (w as Window & { __woSpoken?: string[] }).__woSpoken = [];
  if (window.speechSynthesis) {
    const speak = window.speechSynthesis.speak.bind(window.speechSynthesis);
    window.speechSynthesis.speak = (u: SpeechSynthesisUtterance) => {
      (w as Window & { __woSpoken?: string[] }).__woSpoken!.push(u.text);
      return speak(u);
    };
  }
  const clip = AudioBufferSourceNode.prototype.start;
  AudioBufferSourceNode.prototype.start = function (this: AudioBufferSourceNode, ...a: number[]) {
    log("clip");
    return clip.apply(this, a as []);
  };
  const osc = OscillatorNode.prototype.start;
  OscillatorNode.prototype.start = function (this: OscillatorNode, ...a: number[]) {
    log("osc");
    return osc.apply(this, a as []);
  };
}

/** Everything the voice said so far. */
async function spoken(page: Page): Promise<string[]> {
  return page.evaluate(() => (window as Window & { __woSpoken?: string[] }).__woSpoken ?? []);
}

/** Rings heard so far: sounds started within 2.5 s of each other are one ring. */
async function rings(page: Page): Promise<number> {
  const sounds = await page.evaluate(
    () => (window as Window & { __woSounds?: { at: number }[] }).__woSounds ?? [],
  );
  let n = 0;
  let last = -Infinity;
  for (const s of sounds) {
    if (s.at - last > 2_500) n += 1;
    last = s.at;
  }
  return n;
}

async function setSettings(fields: Json) {
  const r = await commitAdmin([updateWrite("settings/shop", fields, { mask: Object.keys(fields) })]);
  expect(r.status, r.body).toBe(200);
  expect((await fetchFreshMenu()).ok).toBe(true);
}

function freshPhone(): string {
  return `0300${String(Math.floor(1_000_000 + Math.random() * 8_999_999))}`;
}

const soundOff = (page: Page) => page.getByTestId("web-orders-sound-off");

test("POS: 'Sound is off' after a load; the first click unlocks it and rings a web order that came in meanwhile, once", async ({
  browser,
}) => {
  test.setTimeout(240_000);
  serialOnly();
  const settings = await getDoc("settings/shop");
  const saved = Object.fromEntries(SETTINGS_KEYS.map((k) => [k, settings?.data[k] ?? null]));
  const placed: string[] = [];
  const { context, page } = await newSession(browser, "owner");
  try {
    await setSettings({ onlineOrderingEnabled: true, onlineOrderFrom: "00:00", onlineOrderTo: "00:00" });
    // Orders still waiting from earlier specs would hide the row (an order line has its own chip).
    const waiting = (await queryDocs("webOrders", { branchId: BRANCH_ID, status: "new" })).filter(
      (d) => Date.now() - Date.parse(String(d.data.createdAt)) < WAIT_MINUTES * 60_000,
    );
    if (waiting.length) await commitAdmin(waiting.map((d) => deleteWrite(d.path)));

    await context.addInitScript(lockedAudioScript);
    const pos = new Pos(page);

    // ── A fresh load, no click: the row shows; a tap turns sound on (one confirmation ring) ──
    await pos.goto();
    await expect(soundOff(page)).toBeVisible({ timeout: 30_000 });
    await expect(soundOff(page)).toHaveText("Sound is off — tap to turn on");
    await expect(page.getByTestId("web-orders-banner")).toHaveCount(0);
    expect(await rings(page)).toBe(0);
    await page.screenshot({ path: join(SHOTS, "pos-sound-off-en.png") }).catch(() => {});
    // A real tap (raw mouse): the press unlocks sound and the row goes away at
    // once, before the click would land — the press itself must turn it on.
    const box = (await soundOff(page).boundingBox())!;
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2, { delay: 120 });
    await expect(soundOff(page)).toHaveCount(0);
    await expect.poll(() => rings(page), { timeout: 10_000 }).toBe(1);

    // Urdu.
    await page.evaluate(() => localStorage.setItem("bravobites-locale", "ur"));
    await pos.goto();
    await expect(soundOff(page)).toHaveText("آواز بند ہے — چالو کرنے کے لیے ٹیپ کریں", { timeout: 30_000 });
    await page.screenshot({ path: join(SHOTS, "pos-sound-off-ur.png") }).catch(() => {});
    await page.evaluate(() => localStorage.setItem("bravobites-locale", "en"));

    // ── Reloaded again (locked): a web order comes in before anyone clicks ──
    await pos.goto();
    await expect(soundOff(page)).toBeVisible({ timeout: 30_000 });
    const [product] = await queryDocs("products", { name: SIMPLE });
    const requestId = `e2e-sound-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    const res = await fetch(`${BASE_URL}/api/public/web-order`, {
      method: "POST",
      headers: {
        Origin: BASE_URL,
        "Content-Type": "application/json",
        "x-forwarded-for": `203.0.113.${Math.floor(1 + Math.random() * 250)}`,
      },
      body: JSON.stringify({
        requestId,
        secret: "s".repeat(40),
        branchId: BRANCH_ID,
        orderType: "pickup",
        name: "Sound Test",
        phone: freshPhone(),
        lines: [{ productId: product!.id, qty: 1 }],
        expectedTotal: 400,
        website: "",
      }),
    });
    expect(res.status, await res.clone().text()).toBe(200);
    placed.push(requestId);

    // The order line takes over (with its own "Enable sound" chip); nothing can ring yet.
    const banner = page.getByTestId("web-orders-banner");
    await expect(banner).toBeVisible({ timeout: 30_000 });
    await expect(banner.getByRole("button", { name: "Enable sound" })).toBeVisible();
    await expect(soundOff(page)).toHaveCount(0);
    await page.screenshot({ path: join(SHOTS, "pos-order-waiting-locked-en.png") }).catch(() => {});
    await page.waitForTimeout(3_000);
    expect(await rings(page), "no sound while locked").toBe(0);

    // The first click anywhere (here: the menu search) unlocks — and the waiting order rings.
    await page.locator("input.pos-menu-search").click();
    await expect.poll(() => rings(page), { timeout: 10_000 }).toBe(1);
    await expect(banner.getByRole("button", { name: "Enable sound" })).toHaveCount(0);
    // After the short bell the voice says "new order", its number (digit by digit) and the name.
    // (Urdu; a Hindi voice gets the same words in Devanagari; no such voice → English.)
    const NEW = /^(نیا آرڈر آیا ہے۔ آرڈر نمبر|नया ऑर्डर आया है। ऑर्डर नंबर|New web order\. Order number) (\d \d \d \d)[،,] Sound Test[۔।.]$/;
    await expect.poll(() => spoken(page), { timeout: 10_000 }).toEqual([expect.stringMatching(NEW)]);
    // Once: no second ring for the same order (no repeating reminder).
    await page.waitForTimeout(6_000);
    expect(await rings(page)).toBe(1);

    // The customer cancels: the other bell, then "Order number … , Sound Test, customer ne cancel kar diya hai."
    const cancel = await fetch(`${BASE_URL}/api/public/web-order/cancel`, {
      method: "POST",
      headers: { Origin: BASE_URL, "Content-Type": "application/json" },
      body: JSON.stringify({ id: requestId, secret: "s".repeat(40) }),
    });
    expect(cancel.status, await cancel.clone().text()).toBe(200);
    await expect.poll(() => rings(page), { timeout: 30_000 }).toBe(2);
    const CANCEL = /^(آرڈر نمبر|ऑर्डर नंबर|Order number) (\d \d \d \d)[،,] Sound Test[،,] (کسٹمر نے کینسل کر دیا ہے۔|कस्टमर ने कैंसल कर दिया है।|cancelled by the customer\.)$/;
    await expect.poll(async () => (await spoken(page))[1] ?? "", { timeout: 10_000 }).toMatch(CANCEL);
    const said = await spoken(page);
    console.log("SPOKEN:", JSON.stringify(said));
    expect(said[0]!.match(NEW)![2]).toBe(said[1]!.match(CANCEL)![2]);
  } finally {
    if (placed.length) await commitAdmin(placed.map((id) => deleteWrite(`webOrders/${id}`)));
    const restore = Object.fromEntries(Object.entries(saved).filter(([, v]) => v !== null));
    const unset = Object.keys(saved).filter((k) => saved[k] === null);
    await commitAdmin([updateWrite("settings/shop", restore, { mask: [...Object.keys(restore), ...unset] })]);
    await fetchFreshMenu().catch(() => {});
    await context.close();
  }
});
