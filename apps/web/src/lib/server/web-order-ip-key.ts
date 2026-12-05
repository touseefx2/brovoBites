import "server-only";

import { randomBytes } from "node:crypto";
import { FieldValue, type Firestore } from "firebase-admin/firestore";

/**
 * The secret that keys web orders' `ipHash` (connectionHash). Made on first
 * use and kept in serverState/webOrderIpKey — Admin SDK only, clients can't
 * read it (no rules match serverState). DEV and LIVE are separate Firebase
 * projects, so each world has its own key. No env vars.
 *
 * If the doc is ever deleted a new key is made: hashes stored before it no
 * longer match, so the per-connection counts simply start again from zero.
 */
const KEY_REF = { collection: "serverState", doc: "webOrderIpKey" } as const;

let keyCache: Promise<string> | null = null;

const validKey = (k: unknown): k is string => typeof k === "string" && k.length >= 32;

/** Create-if-absent in a transaction: two cold servers at once still end up with one key. */
async function loadOrCreateKey(db: Firestore): Promise<string> {
  const ref = db.collection(KEY_REF.collection).doc(KEY_REF.doc);
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const existing = snap.exists ? snap.get("key") : undefined;
    if (validKey(existing)) return existing;
    const key = randomBytes(32).toString("base64url");
    tx.set(ref, { v: 1, key, createdAt: FieldValue.serverTimestamp() });
    return key;
  });
}

/** The key, read once per server instance. */
export function getWebOrderIpKey(db: Firestore): Promise<string> {
  if (!keyCache) {
    keyCache = loadOrCreateKey(db).catch((err) => {
      keyCache = null;
      throw err;
    });
  }
  return keyCache;
}
