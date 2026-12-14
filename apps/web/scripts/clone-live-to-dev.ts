/**
 * Clone LIVE → DEV: DEV's Firestore becomes a copy of LIVE's (every collection,
 * subcollections too, same ids, same values). LIVE is only READ — this script
 * never writes, updates or deletes anything in LIVE.
 *
 * Steps (with --confirm=brovodev):
 *   1. Back up DEV to a local JSON file (scratch dir given by --backup-dir).
 *   2. Delete every document in DEV.
 *   3. Put back DEV's own docs LIVE doesn't have (DEV's logins first).
 *   4. Copy every LIVE document to DEV (Timestamps, GeoPoints, refs kept).
 *   5. Merge DEV's kept settings over the copy.
 *
 * DEV keeps a few of its own settings (owner's choice, 2 Dec 2026) — see KEEP_DEV.
 * A write that still fails after its retries never stops the script half way:
 * every step runs, the failed paths are listed at the end and it exits with an
 * error (the backup file is the way back).
 *
 * Photos need nothing: DEV and LIVE use the same ImageKit account, so the
 * copied image URLs work in both.
 *
 * Inventory only (default, no writes anywhere):
 *   pnpm --filter web exec tsx scripts/clone-live-to-dev.ts
 * Clone:
 *   pnpm --filter web exec tsx scripts/clone-live-to-dev.ts --confirm=brovodev --backup-dir=/path
 */
import { mkdirSync, writeFileSync } from "fs";
import { join, resolve } from "path";
import { readFileSync } from "fs";
import { cert, deleteApp, initializeApp, type App } from "firebase-admin/app";
import {
  DocumentReference,
  GeoPoint,
  Timestamp,
  getFirestore,
  type CollectionReference,
  type DocumentData,
  type Firestore,
} from "firebase-admin/firestore";
import { assertShopFirebaseProject } from "../src/lib/firebase/allowed-projects";

const webRoot = resolve(__dirname, "..");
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

type DocEntry = { path: string; data: DocumentData };

/**
 * DEV's own settings that stay after the clone (owner's choice):
 *  - DEV's login: its users docs LIVE doesn't have (LIVE's owner is another account;
 *    passwords can't be copied, so without this nobody could log in to DEV);
 *  - the owner report email: DEV's (off) — else DEV mails a 2nd daily report;
 *  - the branch address text: DEV's ("G12"); LIVE's pin and the rest are copied;
 *  - web ordering settings LIVE doesn't have yet (DEV tests web ordering);
 *  - DEV's web-push key (LIVE has none);
 *  - Slice Juice, added in DEV for inventory tests (owner's choice, 15 Dec 2026):
 *    its product and its stock item (LIVE has neither).
 */
const KEEP_DEV: { path: RegExp; keep: "doc" | "missingFields" | readonly string[] }[] = [
  { path: /^users\/[^/]+$/, keep: "doc" },
  { path: /^privateSettings\/ownerReport$/, keep: "doc" },
  { path: /^serverState\/webPushVapid$/, keep: "doc" },
  { path: /^products\/prod_slicejuice$/, keep: "doc" },
  { path: /^inventory\/main__prod_slicejuice$/, keep: "doc" },
  { path: /^branches\/main$/, keep: ["address"] },
  { path: /^settings\/shop$/, keep: "missingFields" },
];

/** What DEV keeps of its own, written over the LIVE copy (merge). */
function keepFromDev(devDocs: DocEntry[], liveDocs: DocEntry[]): DocEntry[] {
  const live = new Map(liveDocs.map((d) => [d.path, d.data]));
  const out: DocEntry[] = [];
  for (const d of devDocs) {
    const rule = KEEP_DEV.find((r) => r.path.test(d.path));
    if (!rule) continue;
    const l = live.get(d.path);
    if (rule.keep === "doc") {
      // users: only DEV's own accounts (a LIVE user with the same id is LIVE's copy).
      if (d.path.startsWith("users/") && l) continue;
      out.push({ path: d.path, data: d.data });
    } else if (rule.keep === "missingFields") {
      const extra = Object.fromEntries(Object.entries(d.data).filter(([k]) => !l || !(k in l)));
      if (Object.keys(extra).length) out.push({ path: d.path, data: extra });
    } else {
      const picked = Object.fromEntries(Object.entries(d.data).filter(([k]) => (rule.keep as readonly string[]).includes(k)));
      if (Object.keys(picked).length) out.push({ path: d.path, data: picked });
    }
  }
  return out;
}

/** Every document under these collections (subcollections too, depth first). Reads only. */
async function readAll(cols: CollectionReference[], out: DocEntry[] = []): Promise<DocEntry[]> {
  for (const col of cols) {
    // listDocuments also finds "missing" parent docs that only hold subcollections.
    const refs = await col.listDocuments();
    for (let i = 0; i < refs.length; i += 300) {
      const chunk = refs.slice(i, i + 300);
      const snaps = await col.firestore.getAll(...chunk);
      for (const s of snaps) if (s.exists) out.push({ path: s.ref.path, data: s.data()! });
    }
    // Subcollections of every doc, asked 50 at a time (one by one is thousands of
    // round trips on orders / stockMovements) — still every doc, so nothing is missed.
    for (let i = 0; i < refs.length; i += 50) {
      const found = await Promise.all(refs.slice(i, i + 50).map((ref) => ref.listCollections()));
      for (const subs of found) if (subs.length) await readAll(subs, out);
    }
  }
  return out;
}

/** A LIVE value written into DEV: references re-pointed at DEV's database. */
function toDev(v: unknown, dev: Firestore): unknown {
  if (v instanceof DocumentReference) return dev.doc(v.path);
  if (v instanceof Timestamp || v instanceof GeoPoint || v instanceof Uint8Array || Buffer.isBuffer(v)) return v;
  if (Array.isArray(v)) return v.map((x) => toDev(x, dev));
  if (v && typeof v === "object") {
    const o: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) o[k] = toDev(x, dev);
    return o;
  }
  return v;
}

/** JSON for the DEV backup (types tagged so it could be restored). */
function forJson(v: unknown): unknown {
  if (v instanceof Timestamp) return { __ts: v.toDate().toISOString() };
  if (v instanceof GeoPoint) return { __geo: [v.latitude, v.longitude] };
  if (v instanceof DocumentReference) return { __ref: v.path };
  if (Array.isArray(v)) return v.map(forJson);
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, forJson(x)]));
  return v;
}

function countByCollection(docs: DocEntry[]): Map<string, number> {
  const m = new Map<string, number>();
  for (const d of docs) {
    // "orders/abc" → orders; "a/1/b/2" → a/*/b
    const parts = d.path.split("/");
    const key = parts.filter((_, i) => i % 2 === 0).join("/*/");
    m.set(key, (m.get(key) ?? 0) + 1);
  }
  return m;
}

async function main() {
  const confirm = arg("confirm");
  const backupDir = arg("backup-dir");
  const live = connect("live-read", parseEnvFile(resolve(webRoot, ".env.production.local")));
  const dev = connect("dev-write", parseEnvFile(resolve(webRoot, ".env.development.local")));
  try {
    if (live.projectId !== LIVE_PROJECT) throw new Error(`Source must be LIVE ${LIVE_PROJECT}, got ${live.projectId}`);
    if (dev.projectId !== DEV_PROJECT) throw new Error(`Target must be DEV ${DEV_PROJECT}, got ${dev.projectId}`);
    const writing = confirm === DEV_PROJECT;
    console.log("=".repeat(64));
    console.log(`  CLONE  LIVE (${live.projectId}, read only) → DEV (${dev.projectId})`);
    console.log(`  mode: ${writing ? "WRITE DEV" : "INVENTORY (no writes)"}`);
    console.log("=".repeat(64));

    // LIVE: reads only.
    const liveDocs = await readAll(await live.db.listCollections());
    const devDocs = await readAll(await dev.db.listCollections());
    const lc = countByCollection(liveDocs);
    const dc = countByCollection(devDocs);
    const keys = [...new Set([...lc.keys(), ...dc.keys()])].sort();
    console.log(`\n${"collection".padEnd(36)} ${"LIVE".padStart(7)} ${"DEV".padStart(7)}`);
    for (const k of keys) console.log(`${k.padEnd(36)} ${String(lc.get(k) ?? 0).padStart(7)} ${String(dc.get(k) ?? 0).padStart(7)}`);
    console.log(`${"TOTAL".padEnd(36)} ${String(liveDocs.length).padStart(7)} ${String(devDocs.length).padStart(7)}`);
    const keep = keepFromDev(devDocs, liveDocs);
    console.log(`\nDEV keeps (written over the copy): ${keep.map((k) => `${k.path} [${Object.keys(k.data).sort().join(", ")}]`).join("; ") || "—"}`);

    if (!writing) {
      console.log(`\nInventory only. To clone: --confirm=${DEV_PROJECT} --backup-dir=<folder>`);
      return;
    }
    if (!backupDir) throw new Error("--backup-dir is required (DEV is backed up before it is cleared)");

    // 1. DEV backup.
    mkdirSync(backupDir, { recursive: true });
    const file = join(backupDir, `dev-backup-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
    writeFileSync(file, JSON.stringify(devDocs.map((d) => ({ path: d.path, data: forJson(d.data) }))));
    console.log(`\n1. DEV backed up: ${devDocs.length} docs → ${file}`);

    // Writes go to DEV only. Every write is followed from the moment it is queued:
    // one that still fails after its retries rejects, and an unfollowed rejection
    // would end the script between the steps (DEV cleared, its logins not back).
    const writer = dev.db.bulkWriter();
    writer.onWriteError((e) => e.failedAttempts < 5);
    let pending: Promise<string | null>[] = [];
    const track = (path: string, op: Promise<unknown>) => {
      pending.push(op.then(() => null, () => path));
    };
    const failedPaths: string[] = [];
    const settle = async (step: string) => {
      await writer.flush();
      const failed = (await Promise.all(pending)).filter((p): p is string => p !== null);
      pending = [];
      if (failed.length) console.error(`   ${step}: ${failed.length} write(s) FAILED: ${failed.join(", ")}`);
      failedPaths.push(...failed);
    };
    const liveSet = new Set(liveDocs.map((d) => d.path));

    // 2. Clear DEV (deepest paths first).
    for (const d of [...devDocs].sort((a, b) => b.path.split("/").length - a.path.split("/").length)) {
      track(d.path, writer.delete(dev.db.doc(d.path)));
    }
    await settle("clear");
    console.log(`2. DEV cleared: ${devDocs.length} docs deleted`);

    // 3. DEV's own docs LIVE doesn't have (its users = the logins) back first.
    const keepNew = keep.filter((k) => !liveSet.has(k.path));
    for (const k of keepNew) track(k.path, writer.set(dev.db.doc(k.path), k.data, { merge: true }));
    await settle("DEV's own docs");
    console.log(`3. DEV's own docs back: ${keepNew.length} docs`);

    // 4. LIVE → DEV, same paths and values.
    for (const d of liveDocs) track(d.path, writer.set(dev.db.doc(d.path), toDev(d.data, dev.db) as DocumentData));
    await settle("copy");
    console.log(`4. Copied to DEV: ${liveDocs.length} docs`);

    // 5. DEV's own settings over LIVE's copy (merge).
    const keepOver = keep.filter((k) => liveSet.has(k.path));
    for (const k of keepOver) track(k.path, writer.set(dev.db.doc(k.path), k.data, { merge: true }));
    await settle("DEV's own settings");
    await writer.close();
    console.log(`5. DEV's own settings kept: ${keepOver.length} docs`);

    // Check: DEV = LIVE's counts + the docs DEV kept that LIVE doesn't have.
    const expected = countByCollection([...liveDocs, ...keepNew]);
    const after = countByCollection(await readAll(await dev.db.listCollections()));
    const bad = [...new Set([...expected.keys(), ...after.keys()])].filter((k) => (expected.get(k) ?? 0) !== (after.get(k) ?? 0));
    console.log(bad.length ? `MISMATCH: ${bad.map((k) => `${k} expected ${expected.get(k) ?? 0} DEV ${after.get(k) ?? 0}`).join("; ")}` : "Check: DEV counts = LIVE counts (+ DEV's kept docs).");
    if (failedPaths.length) {
      throw new Error(
        `${failedPaths.length} DEV write(s) failed (listed above) — DEV may be incomplete. ` +
          `DEV as it was before the clone (its logins too) is in ${file}. LIVE was only read, never changed.`,
      );
    }
    console.log("\nDone. LIVE was only read, never changed.");
  } finally {
    await deleteApp(live.app);
    await deleteApp(dev.app);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
