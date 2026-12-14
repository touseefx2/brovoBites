import { NextRequest, NextResponse } from "next/server";
import { getAdminDb } from "@/lib/firebase/admin";
import { requireOwner } from "@/lib/require-owner";
import { CustomerExistsError, mergeCustomers, rebuildAllCustomers, renameCustomer } from "@/lib/server/customers";
import {
  addCustomerLogged,
  editCustomerLogged,
  listCustomerChanges,
  undoCustomerChange,
} from "@/lib/server/customer-changes";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

/**
 * Owner-only customer changes: rename (a name set by hand), edit (name and / or
 * number, optionally on every order of theirs too), add one by hand — both on
 * record with undo (history / undo) — merge two
 * customers (two numbers, one person), or recount everyone from the orders.
 */
export async function POST(req: NextRequest) {
  try {
    const gate = await requireOwner(req);
    if ("error" in gate && gate.error) return gate.error;
    const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
    const s = (v: unknown) => (typeof v === "string" ? v : "");
    const db = getAdminDb();
    /** The owner, as the change history names them. */
    const who = async () => {
      const uid = "uid" in gate ? String(gate.uid) : "";
      const me = (await db.collection("users").doc(uid).get()).data();
      const name = (typeof me?.displayName === "string" && me.displayName) || (typeof me?.email === "string" ? me.email : "");
      return { uid, name: name.slice(0, 120) };
    };
    switch (body?.action) {
      case "rename":
        return NextResponse.json({ result: await renameCustomer(db, s(body.key), body.name === null ? null : s(body.name)) });
      case "edit": {
        const result = await editCustomerLogged(
          db,
          {
            key: s(body.key),
            phone: s(body.phone),
            name: s(body.name),
            nameChanged: body.nameChanged === true,
            applyToOrders: body.applyToOrders === true,
          },
          await who(),
        );
        return NextResponse.json({ result });
      }
      case "add":
        return NextResponse.json({
          result: await addCustomerLogged(db, { phone: s(body.phone), name: s(body.name), note: s(body.note) }, await who()),
        });
      case "history":
        return NextResponse.json({ result: await listCustomerChanges(db, s(body.key)) });
      case "undo":
        return NextResponse.json({ result: await undoCustomerChange(db, s(body.id), await who()) });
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
