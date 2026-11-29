/**
 * Copy the menu LIVE → DEV (categories + products). LIVE is only READ —
 * this script never writes to LIVE. DEV's menu becomes exactly LIVE's
 * (same ids; DEV items that LIVE doesn't have are removed).
 *
 * Photos need nothing: DEV and LIVE use the same ImageKit account, so the
 * copied imageUrl values work in both.
 *
 * Dry-run (default, no writes):
 *   pnpm --filter web exec tsx scripts/copy-menu-live-to-dev.ts
 * Write DEV:
 *   pnpm --filter web exec tsx scripts/copy-menu-live-to-dev.ts --confirm=brovodev
 */
import { readFileSync } from "fs";
import { resolve } from "path";
import { cert, deleteApp, initializeApp, type App } from "firebase-admin/app";
import { getFirestore, type Firestore } from "firebase-admin/firestore";
import { assertShopFirebaseProject } from "../src/lib/firebase/allowed-projects";

const webRoot = resolve(__dirname, "..");
const COLLECTIONS = ["categories", "products"] as const;
const LIVE_PROJECT = "borovo-ffc56";
const DEV_PROJECT = "brovodev";

const arg = (name: string) =>
  process.argv.find((a) => a.startsWith(`--${name}=`))?.split("=").slice(1).join("=");

/** KEY=value env file (multi-line quoted values allowed, e.g. a private key). */
function parseEnvFile(filePath: string): Record<string, string> {
  const vals: Record<string, string> = {};
  let key: string | null = null;
  let buf: string[] = [];
  let quote: string | null = null;
  for (const raw of readFileSync(filePath, "utf8").split("\n")) {
    if (key === null) {
      const s = raw.trim();
      if (!s || s.startsWith("#") || !s.includes("=")) continue;
      const [k, ...rest] = s.split("=");
      const name = k!.trim();
      let v = rest.join("=").trim();
      if ((v.startsWith('"') && !v.endsWith('"')) || (v.startsWith("'") && !v.endsWith("'"))) {
        quote = v[0]!;
        key = name;
        buf = [v.slice(1)];
      } else {
        if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
        vals[name] = v.replace(/\\n/g, "\n");
      }
    } else if (quote && raw.endsWith(quote)) {
      buf.push(raw.slice(0, -1));
      vals[key] = buf.join("\n").replace(/\\n/g, "\n");
      key = null;
      buf = [];
      quote = null;
    } else {
      buf.push(raw);
    }
  }
  return vals;
}

function connect(name: string, env: Record<string, string>): { app: App; db: Firestore; projectId: string } {
  const projectId = String(env.FIREBASE_ADMIN_PROJECT_ID || "").trim();
  const clientEmail = String(env.FIREBASE_ADMIN_CLIENT_EMAIL || "").trim();
  const privateKey = String(env.FIREBASE_ADMIN_PRIVATE_KEY || "").replace(/\\n/g, "\n").trim();
  if (!projectId || !clientEmail || !privateKey) throw new Error(`Missing admin credentials (${name})`);
  assertShopFirebaseProject(projectId);
  const app = initializeApp({ credential: cert({ projectId, clientEmail, privateKey }) }, name);
  return { app, db: getFirestore(app), projectId };
}

const label = (d: FirebaseFirestore.DocumentData | undefined, id: string) => String(d?.name ?? id);

async function main() {
  const confirm = arg("confirm");
  const live = connect("live-read", parseEnvFile(resolve(webRoot, ".env.production.local")));
  const dev = connect("dev-write", parseEnvFile(resolve(webRoot, ".env.development.local")));
  try {
    if (live.projectId !== LIVE_PROJECT) throw new Error(`Source must be LIVE ${LIVE_PROJECT}, got ${live.projectId}`);
    if (dev.projectId !== DEV_PROJECT) throw new Error(`Target must be DEV ${DEV_PROJECT}, got ${dev.projectId}`);

    console.log("=".repeat(60));
    console.log(`  COPY MENU  LIVE (${live.projectId}, read only) → DEV (${dev.projectId})`);
    console.log(`  mode: ${confirm === DEV_PROJECT ? "WRITE DEV" : "DRY-RUN (no writes)"}`);
    console.log("=".repeat(60));

    const plan: { col: string; set: [string, FirebaseFirestore.DocumentData][]; del: string[] }[] = [];
    for (const col of COLLECTIONS) {
      // LIVE: reads only.
      const [liveSnap, devSnap] = await Promise.all([live.db.collection(col).get(), dev.db.collection(col).get()]);
      const liveDocs = new Map(liveSnap.docs.map((d) => [d.id, d.data()]));
      const devDocs = new Map(devSnap.docs.map((d) => [d.id, d.data()]));
      const added = [...liveDocs.keys()].filter((id) => !devDocs.has(id));
      const changed = [...liveDocs.keys()].filter(
        (id) => devDocs.has(id) && JSON.stringify(devDocs.get(id)) !== JSON.stringify(liveDocs.get(id)),
      );
      const removed = [...devDocs.keys()].filter((id) => !liveDocs.has(id));
      console.log(`\n${col}: LIVE ${liveDocs.size} · DEV ${devDocs.size}`);
      console.log(`  new in DEV (${added.length}): ${added.map((id) => label(liveDocs.get(id), id)).join(", ") || "—"}`);
      console.log(`  updated (${changed.length}): ${changed.map((id) => label(liveDocs.get(id), id)).join(", ") || "—"}`);
      console.log(`  removed from DEV (${removed.length}): ${removed.map((id) => label(devDocs.get(id), id)).join(", ") || "—"}`);
      plan.push({ col, set: [...added, ...changed].map((id) => [id, liveDocs.get(id)!]), del: removed });
    }

    if (confirm !== DEV_PROJECT) {
      console.log(`\nDry-run only. To write DEV: --confirm=${DEV_PROJECT}`);
      return;
    }

    // Writes go to DEV only.
    for (const { col, set, del } of plan) {
      let batch = dev.db.batch();
      let n = 0;
      const flush = async () => {
        if (n > 0) await batch.commit();
        batch = dev.db.batch();
        n = 0;
      };
      for (const [id, data] of set) {
        batch.set(dev.db.collection(col).doc(id), data);
        if (++n >= 400) await flush();
      }
      for (const id of del) {
        batch.delete(dev.db.collection(col).doc(id));
        if (++n >= 400) await flush();
      }
      await flush();
      const after = await dev.db.collection(col).get();
      console.log(`  ${col}: DEV now ${after.size}`);
    }
    console.log("\nDone — DEV menu = LIVE menu. LIVE was not changed.");
  } finally {
    await deleteApp(live.app);
    await deleteApp(dev.app);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
