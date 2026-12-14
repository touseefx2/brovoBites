import { NextRequest, NextResponse } from "next/server";
import { getAdminDb } from "@/lib/firebase/admin";
import { requireOwner } from "@/lib/require-owner";
import {
  addCustomer,
  changeCustomerPhone,
  CustomerExistsError,
  mergeCustomers,
  rebuildAllCustomers,
  renameCustomer,
  renameCustomerOrders,
} from "@/lib/server/customers";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

/**
 * Owner-only customer changes: rename (a name set by hand), edit (name and / or
 * number, optionally on every order of theirs too), add one by hand, merge two
 * customers (two numbers, one person), or recount everyone from the orders.
 */
export async function POST(req: NextRequest) {
  try {
    const gate = await requireOwner(req);
    if ("error" in gate && gate.error) return gate.error;
    const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
    const s = (v: unknown) => (typeof v === "string" ? v : "");
    const db = getAdminDb();
    switch (body?.action) {
      case "rename":
        return NextResponse.json({ result: await renameCustomer(db, s(body.key), body.name === null ? null : s(body.name)) });
      case "edit": {
        // Number first (the customer then lives under the new one), then the name.
        const moveOrders = body.applyToOrders === true;
        let key = s(body.key);
        let orders = 0;
        if (s(body.phone).trim()) {
          const moved = await changeCustomerPhone(db, key, s(body.phone), moveOrders);
          key = moved.key;
          orders = moved.orders;
        }
        const name = s(body.name).replace(/\s+/g, " ").trim();
        if (name) {
          if (body.nameChanged === true) await renameCustomer(db, key, name);
          if (moveOrders) orders = Math.max(orders, await renameCustomerOrders(db, key, name));
        }
        return NextResponse.json({ result: { key, orders } });
      }
      case "add": {
        const uid = "uid" in gate ? String(gate.uid) : "";
        const me = (await db.collection("users").doc(uid).get()).data();
        const byName = s(me?.displayName) || s(me?.email);
        const result = await addCustomer(
          db,
          { phone: s(body.phone), name: s(body.name), note: s(body.note) },
          { uid, name: byName.slice(0, 120) },
        );
        return NextResponse.json({ result });
      }
      case "merge":
        return NextResponse.json({ result: await mergeCustomers(db, s(body.from), s(body.into)) });
      case "rebuild":
        return NextResponse.json({ result: await rebuildAllCustomers(db) });
      default:
        return NextResponse.json({ error: "Unknown action" }, { status: 400 });
    }
  } catch (err) {
    if (err instanceof CustomerExistsError) {
      return NextResponse.json({ error: err.message, code: "exists", existing: err.existing }, { status: 409 });
    }
    console.error("[customers] manage", err);
    return NextResponse.json({ error: err instanceof Error ? err.message : "Failed" }, { status: 400 });
  }
}
