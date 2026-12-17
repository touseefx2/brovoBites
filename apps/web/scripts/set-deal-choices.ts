/**
 * Give the menu deals their choices: "Chilled Drink" → Cola Next / Fizzup, "Any 1 Salad" → the salads, "Dips (your choice)" → the dips. Only
 * deal lines that have no options yet and match a rule below are touched; a
 * fixed line ("Creamy Garlic Dip", "Juice Pack") stays. The owner can change
 * the options any time in Admin → Menu → the deal.
 *
 * Once a line has options, the website AND the POS ask which one, and the
 * picked bottle / dip / salad comes off stock.
 *
 * Dry-run (default, no writes):
 *   pnpm --filter web exec tsx scripts/set-deal-choices.ts --world=dev
 * Write (the project id is typed as the confirmation):
 *   pnpm --filter web exec tsx scripts/set-deal-choices.ts --world=dev  --confirm=brovodev
 *   pnpm --filter web exec tsx scripts/set-deal-choices.ts --world=live --confirm=borovo-ffc56
 */
import { readFileSync } from "fs";
import { resolve } from "path";
import { parseEnv } from "util";
import { cert, deleteApp, initializeApp } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";
import { assertShopFirebaseProject } from "../src/lib/firebase/allowed-projects";

const WORLDS = {
  dev: { project: "brovodev", env: ".env.development.local" },
  live: { project: "borovo-ffc56", env: ".env.production.local" },
} as const;

const arg = (name: string) => process.argv.find((a) => a.startsWith(`--${name}=`))?.split("=").slice(1).join("=");

/** Which lines are a choice, and which items it offers (active, simple items, in menu order). */
const RULES: { kind: string; line: RegExp; category: string; only?: RegExp }[] = [
  // The small bottles that come with a deal: Cola Next / Fizzup 350ml. Water is
  // sold on its own only (owner, Dec 2026); not the 1 Ltr or the margarita either.
  { kind: "drink", line: /^(chilled|cold) drinks?\b/i, category: "Beverages", only: /^(cola next 350ml|fizzup 350ml)$/i },
  { kind: "salad", line: /^any 1 salad$/i, category: "Salads" },
  { kind: "dip", line: /^dips? \(your choice\)$/i, category: "Dip Sauces" },
];

async function main() {
  const world = arg("world") as keyof typeof WORLDS | undefined;
  if (!world || !WORLDS[world]) throw new Error("Say which: --world=dev or --world=live");
  const { project, env: envFile } = WORLDS[world];
  const env = parseEnv(readFileSync(resolve(__dirname, "..", envFile), "utf8"));
  const projectId = String(env.FIREBASE_ADMIN_PROJECT_ID ?? "").trim();
  if (projectId !== project) throw new Error(`${envFile} is for "${projectId}", expected ${project}`);
  assertShopFirebaseProject(projectId);
  const write = arg("confirm") === project;
  const app = initializeApp({
    credential: cert({
      projectId,
      clientEmail: String(env.FIREBASE_ADMIN_CLIENT_EMAIL ?? "").trim(),
      privateKey: String(env.FIREBASE_ADMIN_PRIVATE_KEY ?? "").replace(/\\n/g, "\n").trim(),
    }),
  });
  const db = getFirestore(app);
  try {
    console.log(`Deal choices · ${world.toUpperCase()} (${project}) · ${write ? "WRITE" : "dry-run, no writes"}\n`);
    const [cats, prods] = await Promise.all([db.collection("categories").get(), db.collection("products").get()]);
    const catId = (name: string) => cats.docs.find((c) => String(c.get("name")).trim() === name)?.id;
    const optionsFor = (r: (typeof RULES)[number]) => {
      const cat = catId(r.category);
      return prods.docs
        .filter((p) => p.get("categoryId") === cat && p.get("isActive") !== false && p.get("type") === "simple")
        .filter((p) => !r.only || r.only.test(String(p.get("name")).trim()))
        .sort((a, b) => (a.get("sortOrder") ?? 0) - (b.get("sortOrder") ?? 0) || String(a.get("name")).localeCompare(String(b.get("name"))))
        .map((p) => ({ productId: p.id, label: String(p.get("name")).trim() }));
    };
    const rules = RULES.map((r) => ({ ...r, options: optionsFor(r) }));
    for (const r of rules) {
      console.log(`${r.kind}: ${r.options.map((o) => o.label).join(" / ") || "—"}`);
      if (r.options.length < 2) throw new Error(`Fewer than two ${r.kind} options on the menu — nothing written.`);
    }
    console.log("");

    let changed = 0;
    for (const p of prods.docs) {
      if (p.get("type") !== "bundle" || p.get("isActive") === false) continue;
      const items = (p.get("dealItems") ?? []) as Record<string, unknown>[];
      const said: string[] = [];
      const pick = (d: Record<string, unknown>) => {
        const label = String(d.label ?? "").trim();
        // Linked to an item, or options already there: the owner's own setting.
        if (d.productId || (Array.isArray(d.choices) && d.choices.length)) return d;
        const rule = rules.find((r) => r.line.test(label));
        if (!rule) return d;
        said.push(`${d.qty}× ${label} → ${rule.kind}`);
        // The pick is what is stocked, so "no stock" goes from the line itself.
        return { label, qty: d.qty, choices: rule.options };
      };
      const next = items.map(pick);
      if (!said.length) continue;
      changed++;
      console.log(`${p.get("name")}: ${said.join(", ")}`);
      if (!write) continue;
      // Only if the deal's contents are still the ones read above.
      await db.runTransaction(async (tx) => {
        const now = await tx.get(p.ref);
        if (JSON.stringify(now.get("dealItems")) !== JSON.stringify(items)) throw new Error(`${p.get("name")} changed meanwhile — run again.`);
        tx.update(p.ref, { dealItems: next });
      });
    }
    console.log(`\n${changed} deal(s) ${write ? "updated" : `would change. To write: --world=${world} --confirm=${project}`}`);
  } finally {
    await deleteApp(app);
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
