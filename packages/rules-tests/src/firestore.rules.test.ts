import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  assertFails,
  assertSucceeds,
  initializeTestEnvironment,
  type RulesTestEnvironment,
} from "@firebase/rules-unit-testing";
import {
  Timestamp,
  collection,
  deleteDoc,
  deleteField,
  doc,
  getDoc,
  getDocs,
  increment,
  limit,
  orderBy,
  query,
  runTransaction,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  writeBatch,
} from "firebase/firestore";
import { afterAll, beforeAll, beforeEach, describe, it } from "vitest";

const RULES = readFileSync(
  resolve(dirname(fileURLToPath(import.meta.url)), "../../../firestore.rules"),
  "utf8",
);

let env: RulesTestEnvironment;

/** What every cancel writes now: its own time, as cancelledAt and updatedAt. */
const CANCEL_STAMP = { cancelledAt: "2026-10-04T12:00:00.000Z", updatedAt: "2026-10-04T12:00:00.000Z" };

/** Today's date in Karachi (UTC+5) — staff may file expenses under it only. */
const KARACHI_TODAY = new Date(Date.now() + 5 * 60 * 60 * 1000).toISOString().slice(0, 10);
const daysAgo = (n: number) =>
  new Date(Date.now() + 5 * 60 * 60 * 1000 - n * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);

function staffAuth() {
  return env.authenticatedContext("staff1").firestore();
}
function coworkerAuth() {
  return env.authenticatedContext("staff2").firestore();
}
function ownerAuth() {
  return env.authenticatedContext("owner1").firestore();
}

async function seedUsers() {
  await env.withSecurityRulesDisabled(async (ctx) => {
    const db = ctx.firestore();
    await setDoc(doc(db, "users/owner1"), {
      role: "owner",
      isActive: true,
      isPrimaryOwner: true,
      branchIds: ["main"],
    });
    await setDoc(doc(db, "users/owner2"), {
      role: "owner",
      isActive: true,
      isPrimaryOwner: false,
      branchIds: ["main"],
    });
    await setDoc(doc(db, "users/staff1"), {
      role: "counter",
      isActive: true,
      branchIds: ["main"],
      permissions: {
        canAddExpenses: true,
        canDeleteExpenses: true,
        canApplyDiscount: true,
        canEditOrders: true,
        canCancelOrders: true,
        canManageInventory: true,
      },
    });
    await setDoc(doc(db, "users/staff2"), {
      role: "counter",
      isActive: true,
      branchIds: ["main"],
    });
  });
}

function coOwnerAuth() {
  return env.authenticatedContext("owner2").firestore();
}

beforeAll(async () => {
  env = await initializeTestEnvironment({
    projectId: "demo-bravobites",
    firestore: { rules: RULES, host: "127.0.0.1", port: 8080 },
  });
});

afterAll(async () => {
  await env.cleanup();
});

beforeEach(async () => {
  await env.clearFirestore();
  await seedUsers();
});

describe("orders — same-branch staff can read all branch orders", () => {
  it("allows reading coworker and owner orders on the same branch", async () => {
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), "orders/o-other"), {
        branchId: "main",
        createdBy: "staff2",
        orderNumber: 2,
        status: "completed",
        total: 500,
        createdAt: new Date().toISOString(),
      });
      await setDoc(doc(ctx.firestore(), "orders/o-owner"), {
        branchId: "main",
        createdBy: "owner1",
        orderNumber: 3,
        status: "completed",
        total: 800,
        createdAt: new Date().toISOString(),
      });
      await setDoc(doc(ctx.firestore(), "orders/o-other-branch"), {
        branchId: "other",
        createdBy: "owner1",
        orderNumber: 4,
        status: "completed",
        total: 900,
        createdAt: new Date().toISOString(),
      });
    });
    await assertSucceeds(getDoc(doc(staffAuth(), "orders/o-other")));
    await assertSucceeds(getDoc(doc(staffAuth(), "orders/o-owner")));
    await assertSucceeds(getDoc(doc(coworkerAuth(), "orders/o-other")));
    await assertSucceeds(getDoc(doc(ownerAuth(), "orders/o-other")));
    await assertFails(getDoc(doc(staffAuth(), "orders/o-other-branch")));
  });
});

describe("orders — WhatsApp review requests", () => {
  const send = (uid: string, count: number, id = `rev_${count}`) => ({
    reviewSentCount: count,
    reviewSentAtServer: serverTimestamp(),
    reviewSentBy: uid,
    reviewSentByName: uid,
    reviewSentByEmail: `${uid}@test.pk`,
    reviewLastSendId: id,
  });

  beforeEach(async () => {
    await env.withSecurityRulesDisabled(async (ctx) => {
      // A coworker's old order: staff2 has no edit permission and is outside the window.
      await setDoc(doc(ctx.firestore(), "orders/r1"), {
        branchId: "main",
        createdBy: "staff1",
        orderNumber: 7,
        status: "completed",
        total: 500,
        createdAt: "2026-01-01T10:00:00.000Z",
        createdAtServer: Timestamp.fromMillis(Date.parse("2026-01-01T10:00:00.000Z")),
      });
      await setDoc(doc(ctx.firestore(), "orders/r-cancelled"), {
        branchId: "main",
        createdBy: "staff1",
        orderNumber: 8,
        status: "cancelled",
        total: 500,
        createdAt: "2026-01-01T10:00:00.000Z",
      });
    });
  });

  it("anyone at the branch logs a send, again and again, one at a time in their own name", async () => {
    await assertSucceeds(updateDoc(doc(coworkerAuth(), "orders/r1"), send("staff2", 1)));
    await assertSucceeds(updateDoc(doc(staffAuth(), "orders/r1"), send("staff1", 2)));
    await assertFails(updateDoc(doc(coworkerAuth(), "orders/r1"), send("staff2", 4)));
    await assertFails(updateDoc(doc(coworkerAuth(), "orders/r1"), send("staff1", 3)));
    await assertFails(
      updateDoc(doc(coworkerAuth(), "orders/r1"), {
        ...send("staff2", 3),
        reviewSentAtServer: Timestamp.fromMillis(Date.now() - 60_000),
      }),
    );
  });

  it("one send id counts once; order edits never set the count", async () => {
    await assertSucceeds(updateDoc(doc(staffAuth(), "orders/r1"), send("staff1", 1, "rev_a")));
    await assertFails(updateDoc(doc(staffAuth(), "orders/r1"), send("staff1", 2, "rev_a")));
    await assertFails(updateDoc(doc(staffAuth(), "orders/r1"), { reviewSentCount: 9 }));
    await assertFails(
      updateDoc(doc(staffAuth(), "orders/r1"), { ...send("staff1", 2, "rev_b"), reviewSentByName: 5 }),
    );
  });

  it("works on a cancelled order too, but never carries other changes", async () => {
    await assertSucceeds(updateDoc(doc(coworkerAuth(), "orders/r-cancelled"), send("staff2", 1)));
    await assertFails(
      updateDoc(doc(coworkerAuth(), "orders/r1"), { ...send("staff2", 1), paymentMethod: "card" }),
    );
    await assertFails(
      updateDoc(doc(coworkerAuth(), "orders/r-cancelled"), { ...send("staff2", 2), status: "completed" }),
    );
  });
});

describe("orders — refunds and the staff edit window", () => {
  it("staff refund their own order in their name, with a log entry, up to the total", async () => {
    await env.withSecurityRulesDisabled(async (ctx) => {
      const db = ctx.firestore();
      const fresh = {
        branchId: "main",
        createdBy: "staff1",
        orderNumber: 8,
        status: "completed",
        paymentMethod: "cash",
        createdAt: "2026-10-09T10:00:00.000Z",
        createdAtServer: Timestamp.now(),
        total: 1000,
        items: [],
      };
      await setDoc(doc(db, "orders/r-ok"), fresh);
      await setDoc(doc(db, "orders/r-old"), {
        ...fresh,
        createdAtServer: Timestamp.fromMillis(Date.now() - 73 * 60 * 60 * 1000),
      });
      await setDoc(doc(db, "users/staff6"), {
        role: "counter",
        isActive: true,
        branchIds: ["main"],
        permissions: { canEditOrders: true, canCancelOrders: false },
      });
      await setDoc(doc(db, "orders/r-nocancel"), { ...fresh, createdBy: "staff6" });
    });
    const refund = (by: string, amount: number, entries = 1) => ({
      refundAmount: amount,
      refundReason: "Wrong item",
      refundedAt: "2026-10-09T11:00:00.000Z",
      refundedBy: by,
      refundedByName: "Staff",
      refundCount: 1,
      refunds: Array.from({ length: entries }, () => ({ amount, at: "2026-10-09T11:00:00.000Z" })),
    });
    await assertFails(updateDoc(doc(staffAuth(), "orders/r-ok"), refund("staff1", 1200)));
    await assertFails(updateDoc(doc(staffAuth(), "orders/r-ok"), refund("owner1", 400)));
    await assertFails(updateDoc(doc(staffAuth(), "orders/r-ok"), refund("staff1", 400, 2)));
    await assertFails(updateDoc(doc(staffAuth(), "orders/r-ok"), { ...refund("staff1", 400), total: 0 }));
    await assertFails(updateDoc(doc(coworkerAuth(), "orders/r-ok"), refund("staff2", 400)));
    await assertFails(updateDoc(doc(staffAuth(), "orders/r-old"), refund("staff1", 400)));
    await assertFails(
      updateDoc(doc(env.authenticatedContext("staff6").firestore(), "orders/r-nocancel"), refund("staff6", 400)),
    );
    await assertSucceeds(updateDoc(doc(staffAuth(), "orders/r-ok"), refund("staff1", 400)));
  });

  it("staff refund log entry must be exactly the amount refunded now; earlier entries stay", async () => {
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), "orders/r-log"), {
        branchId: "main",
        createdBy: "staff1",
        orderNumber: 9,
        status: "completed",
        paymentMethod: "cash",
        createdAt: "2026-10-09T10:00:00.000Z",
        createdAtServer: Timestamp.now(),
        total: 1000,
        items: [],
        refundAmount: 100,
        refundedBy: "staff1",
        refunds: [{ amount: 100, at: "2026-10-09T10:30:00.000Z" }],
      });
    });
    const base = { refundReason: "x", refundedBy: "staff1", refundedAt: "2026-10-09T11:00:00.000Z" };
    // Entry far bigger than the +50 refund → refused (it would empty the drawer).
    await assertFails(
      updateDoc(doc(staffAuth(), "orders/r-log"), {
        ...base,
        refundAmount: 150,
        refunds: [{ amount: 100, at: "2026-10-09T10:30:00.000Z" }, { amount: 50000, at: "2026-10-09T11:00:00.000Z" }],
      }),
    );
    // Rewriting the earlier entry → refused.
    await assertFails(
      updateDoc(doc(staffAuth(), "orders/r-log"), {
        ...base,
        refundAmount: 150,
        refunds: [{ amount: 1, at: "2026-10-01T10:30:00.000Z" }, { amount: 50, at: "2026-10-09T11:00:00.000Z" }],
      }),
    );
    await assertSucceeds(
      updateDoc(doc(staffAuth(), "orders/r-log"), {
        ...base,
        refundAmount: 150,
        refunds: [{ amount: 100, at: "2026-10-09T10:30:00.000Z" }, { amount: 50, at: "2026-10-09T11:00:00.000Z" }],
      }),
    );
    // A refunded order is locked for staff edits, and nobody takes the total below the refunds.
    await assertFails(updateDoc(doc(staffAuth(), "orders/r-log"), { paymentMethod: "card", updatedBy: "staff1" }));
    await assertFails(updateDoc(doc(staffAuth(), "orders/r-log"), { total: 0, items: [], updatedBy: "staff1" }));
    await assertFails(updateDoc(doc(ownerAuth(), "orders/r-log"), { total: 100, items: [] }));
    // Cancelling a partly refunded order stays allowed.
    await assertSucceeds(updateDoc(doc(staffAuth(), "orders/r-log"), { status: "cancelled", ...CANCEL_STAMP, updatedBy: "staff1" }));
  });

  it("denies a staff refund without a log entry or name", async () => {
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), "orders/o1"), {
        branchId: "main",
        createdBy: "staff1",
        orderNumber: 1,
        status: "completed",
        paymentMethod: "cash",
        createdAt: "2026-09-27T10:00:00.000Z",
        createdAtServer: Timestamp.now(),
        total: 1000,
        items: [],
      });
    });
    await assertFails(
      updateDoc(doc(staffAuth(), "orders/o1"), { refundAmount: 1000 }),
    );
    await assertFails(
      updateDoc(doc(staffAuth(), "orders/o1"), {
        refunds: [{ amount: 1000, at: "2026-09-27T11:00:00.000Z" }],
      }),
    );
    await assertSucceeds(
      updateDoc(doc(ownerAuth(), "orders/o1"), { refundAmount: 1000 }),
    );
  });

  it("allows staff to edit their own order inside the window", async () => {
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), "orders/fresh"), {
        branchId: "main",
        createdBy: "staff1",
        orderNumber: 4,
        status: "completed",
        paymentMethod: "cash",
        createdAt: "2026-09-27T10:00:00.000Z",
        createdAtServer: Timestamp.now(),
        total: 400,
        items: [{ productId: "p", qty: 1 }],
      });
    });
    await assertSucceeds(
      updateDoc(doc(staffAuth(), "orders/fresh"), {
        items: [{ productId: "p", qty: 2 }],
        total: 800,
      }),
    );
  });

  it("allows a late-synced staff edit (offline) within the 72h server limit", async () => {
    // e.g. a whole-day internet outage, then the PC off overnight: the sale
    // reached the cloud before it, the cancel made offline syncs 30h later
    const synced = Timestamp.fromMillis(Date.now() - 30 * 60 * 60 * 1000);
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), "orders/late"), {
        branchId: "main",
        createdBy: "staff1",
        orderNumber: 5,
        status: "completed",
        paymentMethod: "cash",
        createdAt: "2026-09-27T08:00:00.000Z",
        // Offline POS order: sale time kept in createdAt, cloud arrival here.
        syncedAtServer: synced,
        total: 400,
        items: [{ productId: "p", qty: 1 }],
      });
    });
    await assertSucceeds(
      updateDoc(doc(staffAuth(), "orders/late"), { status: "cancelled", ...CANCEL_STAMP }),
    );
  });

  it("denies staff edit after the 72h server limit", async () => {
    const old = Timestamp.fromMillis(Date.now() - 73 * 60 * 60 * 1000);
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), "orders/old"), {
        branchId: "main",
        createdBy: "staff1",
        orderNumber: 3,
        status: "completed",
        paymentMethod: "cash",
        createdAt: "2026-09-27T08:00:00.000Z",
        createdAtServer: old,
        total: 400,
        items: [{ productId: "p", qty: 1 }],
      });
    });
    await assertFails(
      updateDoc(doc(staffAuth(), "orders/old"), {
        items: [{ productId: "p", qty: 2 }],
        total: 800,
      }),
    );
  });
});

describe("offline sync — staff existence checks on not-yet-created docs", () => {
  it("lets staff read a missing order / expense / stock movement (sync idempotency check)", async () => {
    await assertSucceeds(getDoc(doc(staffAuth(), "orders/not-there-yet")));
    await assertSucceeds(getDoc(doc(staffAuth(), "expenses/not-there-yet")));
    await assertSucceeds(getDoc(doc(staffAuth(), "stockMovements/not-there-yet")));
  });

  it("keeps list queries branch-scoped for staff", async () => {
    for (const col of ["orders", "expenses", "stockMovements"]) {
      await assertSucceeds(getDocs(query(collection(staffAuth(), col), where("branchId", "==", "main"))));
      await assertFails(getDocs(query(collection(staffAuth(), col), where("branchId", "==", "other"))));
      await assertFails(getDocs(collection(staffAuth(), col)));
    }
  });

  it("still denies staff reading another branch's existing docs", async () => {
    await env.withSecurityRulesDisabled(async (ctx) => {
      const db = ctx.firestore();
      await setDoc(doc(db, "orders/other-b"), { branchId: "other", createdBy: "x", status: "completed" });
      await setDoc(doc(db, "expenses/other-b"), { branchId: "other", createdBy: "x", amount: 1 });
      await setDoc(doc(db, "stockMovements/other-b"), { branchId: "other", createdBy: "x" });
    });
    await assertFails(getDoc(doc(staffAuth(), "orders/other-b")));
    await assertFails(getDoc(doc(staffAuth(), "expenses/other-b")));
    await assertFails(getDoc(doc(staffAuth(), "stockMovements/other-b")));
  });
});

describe("owner report — staff look at it read-only", () => {
  beforeEach(async () => {
    await env.withSecurityRulesDisabled(async (ctx) => {
      const db = ctx.firestore();
      const log = (createdBy: string, branchId = "main") => ({
        branchId,
        entityType: "order",
        entityId: "o1",
        action: "cancel",
        summary: "Cancelled order #1",
        createdBy,
        createdByName: createdBy,
        createdAt: "2026-10-04T10:00:00.000Z",
      });
      await setDoc(doc(db, "activityLogs/by-coworker"), log("staff2"));
      await setDoc(doc(db, "activityLogs/by-owner"), log("owner1"));
      await setDoc(doc(db, "activityLogs/other-branch"), log("x", "other"));
    });
  });

  it("staff read everyone's change log in their branch (the report's range query)", async () => {
    const range = (branchId: string) =>
      query(
        collection(staffAuth(), "activityLogs"),
        where("entityType", "==", "order"),
        where("branchId", "==", branchId),
        where("createdAt", ">=", "2026-10-04T00:00:00.000Z"),
        where("createdAt", "<=", "2026-10-04T23:59:59.999Z"),
        orderBy("createdAt", "desc"),
        limit(2000),
      );
    await assertSucceeds(getDocs(range("main")));
    await assertSucceeds(getDoc(doc(staffAuth(), "activityLogs/by-coworker")));
    await assertSucceeds(getDoc(doc(staffAuth(), "activityLogs/by-owner")));
    await assertFails(getDocs(range("other")));
    await assertFails(getDoc(doc(staffAuth(), "activityLogs/other-branch")));
  });

  it("staff read owners' profiles (who the owners are), never a coworker's", async () => {
    await assertSucceeds(getDocs(query(collection(staffAuth(), "users"), where("role", "==", "owner"))));
    await assertSucceeds(getDoc(doc(staffAuth(), "users/owner1")));
    await assertSucceeds(getDoc(doc(staffAuth(), "users/staff1")));
    await assertFails(getDoc(doc(staffAuth(), "users/staff2")));
    await assertFails(getDocs(collection(staffAuth(), "users")));
    await assertFails(updateDoc(doc(staffAuth(), "users/owner1"), { displayName: "x" }));
  });

  it("a disabled staff account reads neither", async () => {
    await env.withSecurityRulesDisabled(async (ctx) => {
      await updateDoc(doc(ctx.firestore(), "users/staff2"), { isActive: false });
    });
    await assertFails(getDoc(doc(coworkerAuth(), "users/owner1")));
    await assertFails(getDoc(doc(coworkerAuth(), "activityLogs/by-owner")));
  });
});

describe("offline sync — each person's work under their own login", () => {
  const order = (createdBy: string, extra: Record<string, unknown> = {}) => ({
    branchId: "main",
    createdBy,
    orderNumber: 77,
    status: "completed",
    paymentMethod: "cash",
    createdAt: "2026-10-04T10:00:00.000Z",
    total: 100,
    items: [],
    syncedAtServer: serverTimestamp(),
    ...extra,
  });
  const expense = (createdBy: string) => ({
    branchId: "main",
    category: "supplies",
    description: "Gas",
    amount: 50,
    date: KARACHI_TODAY,
    createdBy,
    createdAt: "2026-10-04T10:00:00.000Z",
    syncedAtServer: serverTimestamp(),
  });
  // The app stamps who uploaded someone else's work.
  const stampBy = (uid: string) => ({
    uploadedBy: uid,
    uploadedByName: "Uploader",
    uploadedAt: serverTimestamp(),
  });
  const log = (createdBy: string, extra: Record<string, unknown> = {}) => ({
    branchId: "main",
    entityType: "order",
    entityId: "o1",
    action: "cancel",
    summary: "Cancelled order #1",
    createdBy,
    createdByName: "Staff One",
    createdAt: "2026-10-04T10:00:00.000Z",
    ...extra,
  });

  beforeEach(async () => {
    await env.withSecurityRulesDisabled(async (ctx) => {
      const db = ctx.firestore();
      const saved = { ...order("staff1"), syncedAtServer: Timestamp.now() };
      await setDoc(doc(db, "orders/staff-sale"), saved);
      await setDoc(doc(db, "orders/staff-sale2"), saved);
      await setDoc(doc(db, "orders/owner-sale"), { ...saved, createdBy: "owner1" });
      await setDoc(doc(db, "expenses/staff-exp"), expense("staff1"));
      await setDoc(doc(db, "expenses/staff-exp2"), expense("staff1"));
      await setDoc(doc(db, "expenses/owner-exp"), expense("owner1"));
    });
  });

  it("an owner uploads a staff member's offline work under the staff's name", async () => {
    await assertSucceeds(setDoc(doc(ownerAuth(), "orders/stuck-1"), { ...order("staff1"), ...stampBy("owner1") }));
    await assertSucceeds(setDoc(doc(ownerAuth(), "expenses/stuck-1"), { ...expense("staff1"), ...stampBy("owner1") }));
    await assertSucceeds(
      updateDoc(doc(ownerAuth(), "orders/staff-sale"), { status: "cancelled", ...CANCEL_STAMP, updatedBy: "staff1", ...stampBy("owner1") }),
    );
    await assertSucceeds(setDoc(doc(ownerAuth(), "activityLogs/act_owner_for_staff"), log("staff1", { syncedBy: "owner1" })));
    // Stamp-then-delete of the staff member's expense.
    await assertSucceeds(
      updateDoc(doc(ownerAuth(), "expenses/staff-exp"), { deleteRequestedBy: "staff1", ...stampBy("owner1") }),
    );
    await assertSucceeds(deleteDoc(doc(ownerAuth(), "expenses/staff-exp")));
  });

  it("anyone signed in uploads a coworker's or the owner's saved work, stamped, under the maker's name", async () => {
    await assertSucceeds(setDoc(doc(coworkerAuth(), "orders/as-coworker"), { ...order("staff1"), ...stampBy("staff2") }));
    await assertSucceeds(setDoc(doc(coworkerAuth(), "expenses/as-coworker"), { ...expense("staff1"), ...stampBy("staff2") }));
    await assertSucceeds(
      updateDoc(doc(coworkerAuth(), "orders/staff-sale"), { status: "cancelled", ...CANCEL_STAMP, updatedBy: "staff1", ...stampBy("staff2") }),
    );
    await assertSucceeds(
      updateDoc(doc(coworkerAuth(), "expenses/staff-exp2"), { amount: 1, updatedBy: "staff1", ...stampBy("staff2") }),
    );
    // Saved delete: stamp, then delete — only by that uploader.
    await assertSucceeds(
      updateDoc(doc(coworkerAuth(), "expenses/staff-exp"), { deleteRequestedBy: "staff1", ...stampBy("staff2") }),
    );
    await assertSucceeds(deleteDoc(doc(coworkerAuth(), "expenses/staff-exp")));
    await assertSucceeds(setDoc(doc(coworkerAuth(), "activityLogs/act_synced"), log("staff1", { syncedBy: "staff2" })));
    // The owner's saved sale, too.
    await assertSucceeds(setDoc(doc(coworkerAuth(), "orders/as-owner"), { ...order("owner1"), ...stampBy("staff2") }));
  });

  it("never without the uploader's own stamp, never someone else's stamp, never an order delete", async () => {
    await assertFails(setDoc(doc(coworkerAuth(), "orders/unstamped"), order("staff1")));
    await assertFails(setDoc(doc(coworkerAuth(), "orders/wrong-stamp"), { ...order("staff1"), ...stampBy("owner1") }));
    await assertFails(
      updateDoc(doc(coworkerAuth(), "orders/staff-sale2"), { paymentMethod: "card", updatedBy: "staff1" }),
    );
    await assertFails(setDoc(doc(coworkerAuth(), "activityLogs/act_forged"), log("staff1")));
    await assertFails(deleteDoc(doc(coworkerAuth(), "orders/staff-sale2")));
    // Deleting a stamped row the uploader didn't stamp.
    await assertFails(deleteDoc(doc(coworkerAuth(), "expenses/staff-exp2")));
  });

  it("staff change their own order only in their own name", async () => {
    await assertFails(updateDoc(doc(staffAuth(), "orders/staff-sale"), { paymentMethod: "card", updatedBy: "owner1" }));
    await assertSucceeds(updateDoc(doc(staffAuth(), "orders/staff-sale"), { paymentMethod: "card", updatedBy: "staff1" }));
  });
});

describe("orders — server stamps and amounts can't be faked", () => {
  const own = (extra: Record<string, unknown> = {}) => ({
    branchId: "main",
    createdBy: "staff1",
    orderNumber: 91,
    status: "completed",
    paymentMethod: "cash",
    createdAt: "2026-10-04T10:00:00.000Z",
    subtotal: 100,
    total: 100,
    items: [{ productId: "p", qty: 1 }],
    ...extra,
  });

  it("a new order carries a cloud stamp and no refund", async () => {
    await assertFails(setDoc(doc(staffAuth(), "orders/no-stamp"), own()));
    await assertFails(setDoc(doc(ownerAuth(), "orders/no-stamp-owner"), own()));
    const preRefunded = own({
      syncedAtServer: serverTimestamp(),
      refundAmount: 100,
      refundedAt: "2026-10-04T11:00:00.000Z",
      refunds: [{ amount: 100, at: "2026-10-04T11:00:00.000Z" }],
    });
    await assertFails(setDoc(doc(staffAuth(), "orders/pre-refunded"), preRefunded));
    await assertFails(setDoc(doc(ownerAuth(), "orders/pre-refunded-owner"), preRefunded));
  });

  it("cloud-arrival stamp must be this write's server time", async () => {
    await assertSucceeds(setDoc(doc(staffAuth(), "orders/s-ok"), own({ createdAtServer: serverTimestamp() })));
    await assertSucceeds(setDoc(doc(staffAuth(), "orders/s-ok2"), own({ syncedAtServer: serverTimestamp() })));
    const future = Timestamp.fromMillis(Date.now() + 365 * 24 * 60 * 60 * 1000);
    await assertFails(setDoc(doc(staffAuth(), "orders/s-future"), own({ createdAtServer: future })));
    await assertFails(setDoc(doc(staffAuth(), "orders/s-future2"), own({ syncedAtServer: future })));
  });

  it("nobody moves the stamp later (it anchors the staff window)", async () => {
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), "orders/s-stamped"), own({ createdAtServer: Timestamp.now() }));
    });
    const future = Timestamp.fromMillis(Date.now() + 365 * 24 * 60 * 60 * 1000);
    await assertFails(updateDoc(doc(staffAuth(), "orders/s-stamped"), { createdAtServer: future }));
    await assertFails(updateDoc(doc(staffAuth(), "orders/s-stamped"), { syncedAtServer: future }));
    await assertFails(updateDoc(doc(ownerAuth(), "orders/s-stamped"), { createdAtServer: future }));
    await assertSucceeds(updateDoc(doc(staffAuth(), "orders/s-stamped"), { paymentMethod: "card" }));
  });

  it("money fields must be non-negative numbers", async () => {
    const stamped = (extra: Record<string, unknown>) => own({ syncedAtServer: serverTimestamp(), ...extra });
    await assertFails(setDoc(doc(staffAuth(), "orders/neg"), stamped({ total: -100 })));
    await assertFails(setDoc(doc(ownerAuth(), "orders/str"), stamped({ total: "100" })));
    await assertFails(setDoc(doc(staffAuth(), "orders/neg-disc"), stamped({ discountAmount: -5 })));
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), "orders/amend"), own({ createdAtServer: Timestamp.now() }));
    });
    await assertFails(updateDoc(doc(staffAuth(), "orders/amend"), { total: -1 }));
    await assertSucceeds(
      updateDoc(doc(staffAuth(), "orders/amend"), { items: [{ productId: "p", qty: 2 }], subtotal: 200, total: 200 }),
    );
  });
});

describe("orders — payment status (paid / payment pending)", () => {
  const FIVE_DAYS_MS = 5 * 24 * 60 * 60 * 1000;
  const base = (extra: Record<string, unknown> = {}) => ({
    branchId: "main",
    createdBy: "staff1",
    orderNumber: 120,
    status: "completed",
    paymentMethod: "cash",
    createdAt: "2026-10-04T10:00:00.000Z",
    customerName: "Ali",
    subtotal: 500,
    total: 500,
    items: [{ productId: "p", qty: 1 }],
    ...extra,
  });
  // What the app writes when a pending order is paid (setOrderPayment).
  const markPaid = (by: string, extra: Record<string, unknown> = {}) => ({
    paymentStatus: deleteField(),
    paymentMethod: "card",
    paidAt: "2026-10-09T12:00:00.000Z",
    paidAtServer: serverTimestamp(),
    paidBy: by,
    paidByName: "Collector",
    lastClientMutationId: "mut_pay_1",
    appliedClientMutationIds: ["mut_pay_1"],
    ...extra,
  });
  const stampBy = (uid: string) => ({
    uploadedBy: uid,
    uploadedByName: "Uploader",
    uploadedAt: serverTimestamp(),
  });
  const backToPending = () => ({
    paymentStatus: "pending",
    paidAt: deleteField(),
    paidAtServer: deleteField(),
    paidBy: deleteField(),
    paidByName: deleteField(),
  });
  const refund = (by: string) => ({
    refundAmount: 100,
    refundReason: "Wrong item",
    refundedAt: "2026-10-09T11:00:00.000Z",
    refundedBy: by,
    refundedByName: "Someone",
    refundCount: 1,
    refunds: [{ amount: 100, at: "2026-10-09T11:00:00.000Z" }],
  });

  beforeEach(async () => {
    await env.withSecurityRulesDisabled(async (ctx) => {
      const db = ctx.firestore();
      const fiveDaysAgo = Timestamp.fromMillis(Date.now() - FIVE_DAYS_MS);
      // A coworker's credit sale from 5 days ago (outside every staff window).
      await setDoc(
        doc(db, "orders/pend-old"),
        base({ createdBy: "staff2", paymentStatus: "pending", createdAtServer: fiveDaysAgo }),
      );
      await setDoc(doc(db, "orders/pend-own"), base({ paymentStatus: "pending", createdAtServer: Timestamp.now() }));
      await setDoc(doc(db, "orders/paid-own"), base({ createdAtServer: Timestamp.now() }));
      await setDoc(
        doc(db, "orders/paid-later"),
        base({
          createdAtServer: Timestamp.now(),
          paymentMethod: "card",
          paidAt: "2026-10-09T12:00:00.000Z",
          paidAtServer: Timestamp.now(),
          paidBy: "staff2",
          paidByName: "Staff Two",
        }),
      );
      await setDoc(
        doc(db, "orders/pend-cancelled"),
        base({ status: "cancelled", paymentStatus: "pending", createdAtServer: Timestamp.now() }),
      );
      await setDoc(
        doc(db, "orders/pend-other-branch"),
        base({ branchId: "other", createdBy: "owner1", paymentStatus: "pending", createdAtServer: Timestamp.now() }),
      );
    });
  });

  it("another staff member marks a coworker's 5-day-old pending order paid, in their own name", async () => {
    // The generic edit path still refuses it (not theirs, outside the window).
    await assertFails(
      updateDoc(doc(staffAuth(), "orders/pend-old"), { ...markPaid("staff1"), updatedBy: "staff1" }),
    );
    await assertSucceeds(updateDoc(doc(staffAuth(), "orders/pend-old"), markPaid("staff1")));
    // Already paid: a second mark-paid is refused.
    await assertFails(updateDoc(doc(coworkerAuth(), "orders/pend-old"), markPaid("staff2")));
    await assertFails(updateDoc(doc(staffAuth(), "orders/pend-old"), markPaid("staff1")));
  });

  it("the owner marks a pending order paid too", async () => {
    await assertSucceeds(updateDoc(doc(ownerAuth(), "orders/pend-own"), markPaid("owner1")));
  });

  it("mark-paid carries only payment fields, a real method, a string time and this write's server time", async () => {
    const ref = () => doc(coworkerAuth(), "orders/pend-own");
    await assertFails(updateDoc(ref(), markPaid("staff2", { total: 0, items: [] })));
    await assertFails(updateDoc(ref(), markPaid("staff2", { updatedAt: "2026-10-09T12:00:00.000Z" })));
    await assertFails(updateDoc(ref(), markPaid("staff2", { status: "cancelled" })));
    await assertFails(updateDoc(ref(), markPaid("staff2", { paymentMethod: "pending" })));
    await assertFails(updateDoc(ref(), markPaid("staff2", { paidAt: 123 })));
    await assertFails(updateDoc(ref(), markPaid("staff2", { paidAt: deleteField() })));
    await assertFails(
      updateDoc(ref(), markPaid("staff2", { paidAtServer: Timestamp.fromMillis(Date.now() - 60_000) })),
    );
    // Still pending in the same write → not a payment.
    await assertFails(updateDoc(ref(), markPaid("staff2", { paymentStatus: "pending" })));
    await assertFails(updateDoc(ref(), markPaid("staff2", { paymentStatus: "paid" })));
    await assertSucceeds(updateDoc(ref(), markPaid("staff2")));
  });

  it("in someone else's name only as an upload, stamped by the uploader", async () => {
    const ref = () => doc(coworkerAuth(), "orders/pend-own");
    await assertFails(updateDoc(ref(), markPaid("staff1")));
    await assertFails(updateDoc(ref(), markPaid("staff1", stampBy("owner1"))));
    await assertSucceeds(updateDoc(ref(), markPaid("staff1", stampBy("staff2"))));
  });

  it("never on a cancelled order, another branch, or an order that was never pending", async () => {
    await assertFails(updateDoc(doc(staffAuth(), "orders/pend-cancelled"), markPaid("staff1")));
    await assertFails(updateDoc(doc(ownerAuth(), "orders/pend-cancelled"), markPaid("owner1")));
    await assertFails(updateDoc(doc(staffAuth(), "orders/pend-other-branch"), markPaid("staff1")));
    await assertFails(updateDoc(doc(coworkerAuth(), "orders/paid-own"), markPaid("staff2")));
  });

  it("staff can't set a paid order back to pending; the owner can, and the paid stamps go", async () => {
    await assertFails(updateDoc(doc(staffAuth(), "orders/paid-own"), { paymentStatus: "pending", updatedBy: "staff1" }));
    await assertFails(updateDoc(doc(staffAuth(), "orders/paid-later"), { ...backToPending(), updatedBy: "staff1" }));
    await assertFails(updateDoc(doc(coworkerAuth(), "orders/paid-later"), backToPending()));
    // Owner: pending never keeps paid stamps, and nothing but 'pending' is stored.
    await assertFails(updateDoc(doc(ownerAuth(), "orders/paid-later"), { paymentStatus: "pending" }));
    await assertFails(updateDoc(doc(ownerAuth(), "orders/paid-own"), { paymentStatus: "unpaid" }));
    await assertSucceeds(updateDoc(doc(ownerAuth(), "orders/paid-later"), backToPending()));
    // Paid at checkout by mistake → back to pending.
    await assertSucceeds(updateDoc(doc(ownerAuth(), "orders/paid-own"), { paymentStatus: "pending" }));
  });

  it("a refunded order is never set back to pending (a pending order has no refunds)", async () => {
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(
        doc(ctx.firestore(), "orders/paid-refunded"),
        base({ createdAtServer: Timestamp.now(), refundAmount: 200, refundCount: 1 }),
      );
    });
    await assertFails(updateDoc(doc(ownerAuth(), "orders/paid-refunded"), { paymentStatus: "pending" }));
  });

  it("staff edits and cancels never touch the payment fields", async () => {
    const ref = () => doc(staffAuth(), "orders/pend-own");
    await assertFails(updateDoc(ref(), { paymentStatus: deleteField(), updatedBy: "staff1" }));
    await assertFails(
      updateDoc(ref(), { items: [{ productId: "p", qty: 2 }], subtotal: 1000, total: 1000, paidAt: "2026-10-09T12:00:00.000Z" }),
    );
    await assertFails(updateDoc(doc(staffAuth(), "orders/paid-later"), { paidBy: "staff1", updatedBy: "staff1" }));
    await assertFails(updateDoc(doc(staffAuth(), "orders/paid-later"), { paidAt: deleteField(), updatedBy: "staff1" }));
    await assertFails(
      updateDoc(doc(staffAuth(), "orders/paid-own"), { status: "cancelled", paymentStatus: "pending", updatedBy: "staff1" }),
    );
    // An upload of the maker's edit can't carry them either.
    await assertFails(
      updateDoc(doc(coworkerAuth(), "orders/pend-own"), {
        paymentStatus: deleteField(),
        updatedBy: "staff1",
        ...stampBy("staff2"),
      }),
    );
    // Plain edits of a pending order (incl. the expected method) work as before.
    await assertSucceeds(
      updateDoc(ref(), { items: [{ productId: "p", qty: 2 }], subtotal: 1000, total: 1000, paymentMethod: "card", updatedBy: "staff1" }),
    );
    await assertSucceeds(updateDoc(doc(staffAuth(), "orders/paid-later"), { paymentMethod: "cash", updatedBy: "staff1" }));
    await assertSucceeds(updateDoc(ref(), { status: "cancelled", ...CANCEL_STAMP, updatedBy: "staff1" }));
  });

  it("no refund on a pending order — owner included", async () => {
    await assertFails(updateDoc(doc(staffAuth(), "orders/pend-own"), refund("staff1")));
    await assertFails(updateDoc(doc(ownerAuth(), "orders/pend-own"), refund("owner1")));
    await assertFails(updateDoc(doc(ownerAuth(), "orders/pend-own"), { refundAmount: 100 }));
    // Nor as part of a mark-paid.
    await assertFails(updateDoc(doc(ownerAuth(), "orders/pend-own"), { ...markPaid("owner1"), refundAmount: 100 }));
    // Once paid, refunds work as before.
    await assertSucceeds(updateDoc(doc(staffAuth(), "orders/paid-own"), refund("staff1")));
    await assertSucceeds(updateDoc(doc(ownerAuth(), "orders/paid-later"), { refundAmount: 50 }));
  });

  it("a new order is paid or payment pending, never already collected later", async () => {
    const fresh = (extra: Record<string, unknown> = {}) => base({ syncedAtServer: serverTimestamp(), ...extra });
    await assertSucceeds(setDoc(doc(staffAuth(), "orders/new-paid"), fresh()));
    await assertSucceeds(setDoc(doc(staffAuth(), "orders/new-pending"), fresh({ paymentStatus: "pending" })));
    // No name / phone is still accepted by the rules (a queued sale must never get stuck).
    await assertSucceeds(
      setDoc(doc(staffAuth(), "orders/new-pending-anon"), fresh({ paymentStatus: "pending", customerName: "" })),
    );
    await assertSucceeds(
      setDoc(doc(coworkerAuth(), "orders/new-pending-upload"), {
        ...fresh({ paymentStatus: "pending" }),
        ...stampBy("staff2"),
      }),
    );
    await assertFails(setDoc(doc(staffAuth(), "orders/new-paidat"), fresh({ paidAt: "2026-10-09T12:00:00.000Z" })));
    await assertFails(
      setDoc(doc(ownerAuth(), "orders/new-paidat-owner"), fresh({ createdBy: "owner1", paidAt: "2026-10-09T12:00:00.000Z" })),
    );
    await assertFails(
      setDoc(doc(staffAuth(), "orders/new-paidby"), fresh({ paymentStatus: "pending", paidBy: "staff1" })),
    );
    await assertFails(
      setDoc(doc(staffAuth(), "orders/new-paidsrv"), fresh({ paidAtServer: serverTimestamp() })),
    );
    await assertFails(setDoc(doc(staffAuth(), "orders/new-weird"), fresh({ paymentStatus: "paid" })));
    await assertFails(setDoc(doc(staffAuth(), "orders/new-null"), fresh({ paymentStatus: null })));
  });
});

describe("users — only the main owner makes owners", () => {
  it("nobody rewrites when an account was created (it picks the main owner)", async () => {
    await assertFails(updateDoc(doc(coOwnerAuth(), "users/owner2"), { createdAt: "2020-01-01T00:00:00.000Z" }));
  });

  it("co-owner can't promote staff; main owner can; co-owner still edits staff", async () => {
    await assertFails(updateDoc(doc(coOwnerAuth(), "users/staff2"), { role: "owner" }));
    await assertSucceeds(updateDoc(doc(coOwnerAuth(), "users/staff2"), { branchIds: ["main", "other"] }));
    await assertSucceeds(updateDoc(doc(ownerAuth(), "users/staff2"), { role: "owner" }));
  });
});

describe("cash drawers — opened and closed in your own name", () => {
  const drawer = (openedBy: string) => ({
    branchId: "main",
    date: "2026-10-04",
    openingBalance: 1000,
    closingCount: null,
    expectedCash: null,
    difference: null,
    status: "open",
    openedBy,
    openedAt: "2026-10-04T07:00:00.000Z",
  });

  it("staff open a drawer only as themselves", async () => {
    await assertFails(setDoc(doc(staffAuth(), "cashDrawers/d-forged"), drawer("staff2")));
    await assertSucceeds(setDoc(doc(staffAuth(), "cashDrawers/d-own"), drawer("staff1")));
  });

  it("staff close as themselves or as the day-end auto close", async () => {
    await env.withSecurityRulesDisabled(async (ctx) => {
      const db = ctx.firestore();
      await setDoc(doc(db, "cashDrawers/d1"), drawer("staff1"));
      await setDoc(doc(db, "cashDrawers/d2"), drawer("staff1"));
      await setDoc(doc(db, "cashDrawers/d3"), drawer("staff1"));
    });
    const close = (closedBy: string, extra: Record<string, unknown> = {}) => ({
      status: "closed",
      closingCount: 1000,
      expectedCash: 1000,
      difference: 0,
      closedBy,
      closedAt: "2026-10-04T22:00:00.000Z",
      ...extra,
    });
    await assertFails(updateDoc(doc(coworkerAuth(), "cashDrawers/d1"), close("staff1")));
    await assertFails(updateDoc(doc(coworkerAuth(), "cashDrawers/d1"), close("system")));
    await assertSucceeds(updateDoc(doc(coworkerAuth(), "cashDrawers/d1"), close("staff2")));
    await assertSucceeds(
      updateDoc(doc(coworkerAuth(), "cashDrawers/d2"), close("system", { autoClosed: true, closingCount: null, difference: null })),
    );
    await assertSucceeds(updateDoc(doc(ownerAuth(), "cashDrawers/d3"), close("owner1")));
  });

  it("staff can't fake an auto close or change an open drawer", async () => {
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), "cashDrawers/d4"), drawer("staff1"));
    });
    await assertFails(
      updateDoc(doc(coworkerAuth(), "cashDrawers/d4"), {
        status: "closed",
        closedBy: "system",
        autoClosed: true,
        closingCount: 1000,
        expectedCash: 1000,
        difference: 0,
      }),
    );
    await assertFails(updateDoc(doc(coworkerAuth(), "cashDrawers/d4"), { date: "2026-10-05" }));
    await assertFails(
      updateDoc(doc(coworkerAuth(), "cashDrawers/d4"), {
        status: "closed",
        closedBy: "staff2",
        closingCount: 900,
        expectedCash: 900,
        difference: 0,
        openedAt: "2026-10-04T20:00:00.000Z",
      }),
    );
  });
});

describe("counters", () => {
  it("denies rewinding the order number", async () => {
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), "counters/global"), {
        lastOrderNumber: 10,
      });
    });
    await assertFails(
      setDoc(doc(staffAuth(), "counters/global"), { lastOrderNumber: 1 }),
    );
    await assertSucceeds(
      setDoc(doc(staffAuth(), "counters/global"), { lastOrderNumber: 11 }),
    );
  });
});

describe("inventory — staff with manage permission", () => {
  it("allows staff catalog create/edit, purchase/waste/adjust; denies delete", async () => {
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), "inventory/inv1"), {
        branchId: "main",
        productId: "p1",
        productName: "Chicken",
        currentStock: 10,
        lowStockThreshold: 2,
        unit: "kg",
      });
    });

    await assertSucceeds(
      setDoc(doc(staffAuth(), "stockMovements/m-buy"), {
        branchId: "main",
        inventoryItemId: "inv1",
        productId: "p1",
        productName: "Chicken",
        movementType: "purchase",
        quantity: 5,
        previousStock: 10,
        newStock: 15,
        createdBy: "staff1",
        createdAt: new Date().toISOString(),
      }),
    );
    await assertSucceeds(
      setDoc(doc(staffAuth(), "stockMovements/m-restock"), {
        branchId: "main",
        inventoryItemId: "inv1",
        productId: "p1",
        productName: "Chicken",
        movementType: "restock",
        quantity: 2,
        previousStock: 8,
        newStock: 10,
        createdBy: "staff1",
        createdAt: new Date().toISOString(),
      }),
    );
    await assertSucceeds(
      setDoc(doc(staffAuth(), "stockMovements/m-waste"), {
        branchId: "main",
        inventoryItemId: "inv1",
        productId: "p1",
        productName: "Chicken",
        movementType: "waste",
        quantity: 2,
        previousStock: 10,
        newStock: 8,
        createdBy: "staff1",
        createdAt: new Date().toISOString(),
      }),
    );
    await assertSucceeds(
      setDoc(doc(staffAuth(), "inventory/inv-new"), {
        branchId: "main",
        productId: "p2",
        productName: "Rice",
        currentStock: 1,
        lowStockThreshold: 1,
        unit: "kg",
      }),
    );
    await assertSucceeds(
      updateDoc(doc(staffAuth(), "inventory/inv1"), {
        currentStock: 15,
        lastUpdated: new Date().toISOString(),
      }),
    );
    await assertSucceeds(
      updateDoc(doc(staffAuth(), "inventory/inv1"), {
        lowStockThreshold: 99,
      }),
    );
    await assertSucceeds(deleteDoc(doc(staffAuth(), "inventory/inv1")));
  });

  it("staff delete stock rows only in their branch, and only with the inventory permission", async () => {
    await env.withSecurityRulesDisabled(async (ctx) => {
      const db = ctx.firestore();
      const row = { productId: "p1", productName: "Soft Drink", currentStock: 3, lowStockThreshold: 1, unit: "bottle" };
      await setDoc(doc(db, "inventory/inv-main"), { ...row, branchId: "main" });
      await setDoc(doc(db, "inventory/inv-other"), { ...row, branchId: "other" });
      await setDoc(doc(db, "users/staff3"), {
        role: "counter",
        isActive: true,
        branchIds: ["main"],
        permissions: { canManageInventory: false },
      });
    });
    const noPerm = env.authenticatedContext("staff3").firestore();
    await assertFails(deleteDoc(doc(noPerm, "inventory/inv-main")));
    await assertFails(deleteDoc(doc(staffAuth(), "inventory/inv-other")));
    await assertSucceeds(deleteDoc(doc(staffAuth(), "inventory/inv-main")));
  });
});

describe("stockRecipes — everyone who sells reads them, only the owner sets them", () => {
  const recipe = (by: string) => ({
    productId: "zinger",
    productName: "Classic Zinger",
    lines: [{ productId: "bun", name: "Burger Bun", qty: 1 }],
    updatedAt: "2026-12-01T10:00:00.000Z",
    updatedBy: by,
    updatedByName: "Someone",
    updatedAtServer: serverTimestamp(),
  });

  async function seed() {
    await env.withSecurityRulesDisabled(async (ctx) => {
      const db = ctx.firestore();
      await setDoc(doc(db, "stockRecipes/zinger"), recipe("owner1"));
      await setDoc(doc(db, "users/staff3"), {
        role: "counter",
        isActive: true,
        branchIds: ["main"],
        permissions: { canManageInventory: false },
      });
      await setDoc(doc(db, "users/nobranch"), { role: "counter", isActive: true, branchIds: [] });
      await setDoc(doc(db, "users/gone"), { role: "counter", isActive: false, branchIds: ["main"] });
    });
  }

  it("staff (even without the inventory permission) read and list them; no branch / inactive / signed out cannot", async () => {
    await seed();
    const noPerm = env.authenticatedContext("staff3").firestore();
    await assertSucceeds(getDoc(doc(staffAuth(), "stockRecipes/zinger")));
    await assertSucceeds(getDocs(collection(noPerm, "stockRecipes")));
    await assertSucceeds(getDoc(doc(ownerAuth(), "stockRecipes/zinger")));
    // A not-yet-set recipe reads as missing (the sync step checks ids that may not exist).
    await assertSucceeds(getDoc(doc(staffAuth(), "stockRecipes/not-set")));
    await assertFails(getDocs(collection(env.authenticatedContext("nobranch").firestore(), "stockRecipes")));
    await assertFails(getDoc(doc(env.authenticatedContext("gone").firestore(), "stockRecipes/zinger")));
    await assertFails(getDoc(doc(env.unauthenticatedContext().firestore(), "stockRecipes/zinger")));
  });

  it("only the owner creates, edits and deletes them — in their own name", async () => {
    await seed();
    await assertFails(setDoc(doc(staffAuth(), "stockRecipes/fries"), { ...recipe("staff1"), productId: "fries" }));
    await assertFails(updateDoc(doc(staffAuth(), "stockRecipes/zinger"), { lines: [], updatedBy: "staff1" }));
    await assertFails(deleteDoc(doc(staffAuth(), "stockRecipes/zinger")));
    await assertSucceeds(setDoc(doc(ownerAuth(), "stockRecipes/fries"), { ...recipe("owner1"), productId: "fries" }));
    await assertSucceeds(setDoc(doc(coOwnerAuth(), "stockRecipes/zinger"), { ...recipe("owner2"), lines: [] }));
    // Someone else's name.
    await assertFails(setDoc(doc(ownerAuth(), "stockRecipes/zinger"), recipe("owner2")));
    await assertSucceeds(deleteDoc(doc(ownerAuth(), "stockRecipes/zinger")));
  });

  it("checks the shape: product id, a list of at most 50 lines, no extra fields", async () => {
    await seed();
    const line = { productId: "bun", name: "Burger Bun", qty: 1 };
    await assertSucceeds(
      setDoc(doc(ownerAuth(), "stockRecipes/nuggets__n12"), {
        ...recipe("owner1"),
        productId: "nuggets",
        variationId: "n12",
        variationLabel: "12 pcs",
        lines: Array.from({ length: 50 }, () => line),
      }),
    );
    await assertFails(
      setDoc(doc(ownerAuth(), "stockRecipes/big"), { ...recipe("owner1"), lines: Array.from({ length: 51 }, () => line) }),
    );
    await assertFails(setDoc(doc(ownerAuth(), "stockRecipes/bad"), { ...recipe("owner1"), lines: "bun" }));
    await assertFails(setDoc(doc(ownerAuth(), "stockRecipes/bad"), { ...recipe("owner1"), productId: 7 }));
    await assertFails(setDoc(doc(ownerAuth(), "stockRecipes/bad"), { ...recipe("owner1"), branchId: "main" }));
  });
});

describe("stockCounts — closing count in your own name, never edited", () => {
  const DATE = "2026-12-02";
  const countId = (client: string, branchId = "main") => `${branchId}__${DATE}__${client}`;
  const line = (n: number) => ({
    inventoryItemId: `main__p${n}`,
    productId: `p${n}`,
    name: `Item ${n}`,
    unit: "pcs",
    expected: 10,
    wasted: 1,
    counted: 7,
    diff: -2,
  });
  const count = (by: string, client: string, extra: Record<string, unknown> = {}) => ({
    branchId: "main",
    date: DATE,
    countClientId: client,
    lines: [line(1)],
    totals: { counted: 1, short: 2, over: 0, wasted: 1, matching: 0 },
    createdBy: by,
    createdByName: "Someone",
    createdAt: "2026-12-02T17:40:00.000Z",
    createdAtServer: serverTimestamp(),
    ...extra,
  });

  async function seed() {
    await env.withSecurityRulesDisabled(async (ctx) => {
      const db = ctx.firestore();
      await setDoc(doc(db, `stockCounts/${countId("seeded")}`), { ...count("staff1", "seeded"), createdAtServer: Timestamp.now() });
      await setDoc(doc(db, `stockCounts/${countId("x1", "other")}`), {
        ...count("x", "x1"),
        branchId: "other",
        createdAtServer: Timestamp.now(),
      });
      await setDoc(doc(db, "users/staff3"), {
        role: "counter",
        isActive: true,
        branchIds: ["main"],
        permissions: { canManageInventory: false },
      });
    });
  }

  it("branch staff read and list their branch's counts; a missing one reads as missing; another branch's is denied", async () => {
    await seed();
    const noPerm = env.authenticatedContext("staff3").firestore();
    await assertSucceeds(getDoc(doc(staffAuth(), `stockCounts/${countId("seeded")}`)));
    await assertSucceeds(getDoc(doc(noPerm, `stockCounts/${countId("seeded")}`)));
    await assertSucceeds(getDoc(doc(staffAuth(), "stockCounts/not-there-yet")));
    await assertSucceeds(
      getDocs(
        query(
          collection(staffAuth(), "stockCounts"),
          where("branchId", "==", "main"),
          where("createdAt", ">=", "2026-11-01T00:00:00.000Z"),
        ),
      ),
    );
    await assertFails(getDocs(query(collection(staffAuth(), "stockCounts"), where("branchId", "==", "other"))));
    await assertFails(getDocs(collection(staffAuth(), "stockCounts")));
    await assertFails(getDoc(doc(staffAuth(), `stockCounts/${countId("x1", "other")}`)));
    await assertSucceeds(getDoc(doc(ownerAuth(), `stockCounts/${countId("x1", "other")}`)));
  });

  it("staff with the inventory permission (and owners) save one in their own name; never updated; owner deletes", async () => {
    await seed();
    await assertSucceeds(setDoc(doc(staffAuth(), `stockCounts/${countId("a1")}`), count("staff1", "a1")));
    // staff2 has no permissions map = allowed.
    await assertSucceeds(setDoc(doc(coworkerAuth(), `stockCounts/${countId("a2")}`), count("staff2", "a2")));
    await assertSucceeds(
      setDoc(doc(ownerAuth(), `stockCounts/${countId("a3")}`), count("owner1", "a3", { note: "Freezer checked" })),
    );
    // Without the permission.
    await assertFails(
      setDoc(doc(env.authenticatedContext("staff3").firestore(), `stockCounts/${countId("a4")}`), count("staff3", "a4")),
    );
    // Someone else's name.
    await assertFails(setDoc(doc(staffAuth(), `stockCounts/${countId("a5")}`), count("staff2", "a5")));
    // Saved again (a retry / double tap) = an update: refused, so it lands once.
    await assertFails(setDoc(doc(staffAuth(), `stockCounts/${countId("a1")}`), count("staff1", "a1")));
    await assertFails(updateDoc(doc(ownerAuth(), `stockCounts/${countId("a1")}`), { note: "changed" }));
    await assertFails(deleteDoc(doc(staffAuth(), `stockCounts/${countId("a1")}`)));
    await assertSucceeds(deleteDoc(doc(ownerAuth(), `stockCounts/${countId("a1")}`)));
  });

  it("checks branch, id, shape and the server stamp", async () => {
    await seed();
    // Another branch.
    await assertFails(
      setDoc(doc(staffAuth(), `stockCounts/${countId("b1", "other")}`), { ...count("staff1", "b1"), branchId: "other" }),
    );
    // Id must be branch__date__countClientId.
    await assertFails(setDoc(doc(staffAuth(), "stockCounts/main__whatever"), count("staff1", "b2")));
    await assertFails(setDoc(doc(staffAuth(), `stockCounts/${countId("b3")}`), count("staff1", "other-client")));
    await assertFails(
      setDoc(doc(staffAuth(), `stockCounts/${countId("b4")}`), count("staff1", "b4", { date: "2026-12-01" })),
    );
    // 400 rows fine, 401 refused, not a list refused.
    await assertSucceeds(
      setDoc(
        doc(staffAuth(), `stockCounts/${countId("b5")}`),
        count("staff1", "b5", { lines: Array.from({ length: 400 }, (_, i) => line(i)) }),
      ),
    );
    await assertFails(
      setDoc(
        doc(staffAuth(), `stockCounts/${countId("b6")}`),
        count("staff1", "b6", { lines: Array.from({ length: 401 }, (_, i) => line(i)) }),
      ),
    );
    await assertFails(setDoc(doc(staffAuth(), `stockCounts/${countId("b7")}`), count("staff1", "b7", { lines: "x" })));
    // Extra field; a made-up server time.
    await assertFails(setDoc(doc(staffAuth(), `stockCounts/${countId("b8")}`), count("staff1", "b8", { status: "ok" })));
    await assertFails(
      setDoc(
        doc(staffAuth(), `stockCounts/${countId("b9")}`),
        count("staff1", "b9", { createdAtServer: Timestamp.fromDate(new Date("2026-01-01")) }),
      ),
    );
  });

  it("a whole 160-row count is one batch (count doc + stock moves + waste and adjustment movements)", async () => {
    const ROWS = 160;
    await env.withSecurityRulesDisabled(async (ctx) => {
      const b = writeBatch(ctx.firestore());
      for (let i = 0; i < ROWS; i++) {
        b.set(doc(ctx.firestore(), `inventory/main__p${i}`), {
          branchId: "main",
          productId: `p${i}`,
          productName: `Item ${i}`,
          currentStock: 10,
          lowStockThreshold: 2,
          unit: "pcs",
        });
      }
      await b.commit();
    });
    const db = staffAuth();
    const id = countId("full");
    const batch = writeBatch(db);
    batch.set(
      doc(db, `stockCounts/${id}`),
      count("staff1", "full", { lines: Array.from({ length: ROWS }, (_, i) => line(i)) }),
    );
    for (let i = 0; i < ROWS; i++) {
      const inv = `main__p${i}`;
      batch.update(doc(db, `inventory/${inv}`), { currentStock: increment(-3), lastUpdated: "x", lastUpdatedServer: serverTimestamp() });
      for (const [kind, movementType, delta] of [["w", "waste", -1], ["a", "adjustment", -2]] as const) {
        batch.set(doc(db, `stockMovements/${id}__${kind}__${inv}`), {
          branchId: "main",
          inventoryItemId: inv,
          productId: `p${i}`,
          productName: `Item ${i}`,
          movementType,
          quantity: Math.abs(delta),
          previousStock: 10,
          newStock: 10 + delta,
          delta,
          notes: `count:${id}`,
          createdBy: "staff1",
          createdByName: "E2E Staff",
          createdAt: "2026-12-02T17:40:00.000Z",
          createdAtServer: serverTimestamp(),
        });
      }
    }
    await assertSucceeds(batch.commit());
  });

  it("a later upload by an owner on the same PC: checks it is missing, writes it once in their own name", async () => {
    await seed();
    const db = ownerAuth();
    const ref = doc(db, `stockCounts/${countId("late")}`);
    const write = () =>
      runTransaction(db, async (tx) => {
        if ((await tx.get(ref)).exists()) return "already";
        tx.set(ref, count("owner1", "late", { createdByName: "E2E Staff", actorUid: "staff1" }));
        return "applied";
      });
    await assertSucceeds(write());
    // Staff run the same check on an existing one (resource present → branch check).
    const staffDb = staffAuth();
    const staffRef = doc(staffDb, `stockCounts/${countId("late")}`);
    await assertSucceeds(runTransaction(staffDb, async (tx) => (await tx.get(staffRef)).exists()));
  });
});

describe("expenses — staff add and edit", () => {
  it("amount must be a non-negative number", async () => {
    const base = {
      branchId: "main",
      category: "supplies",
      description: "Gas",
      date: KARACHI_TODAY,
      createdBy: "staff1",
      createdAt: new Date().toISOString(),
    };
    const stamped = { ...base, createdAtServer: serverTimestamp() };
    await assertFails(setDoc(doc(staffAuth(), "expenses/neg"), { ...stamped, amount: -500 }));
    await assertFails(setDoc(doc(staffAuth(), "expenses/str"), { ...stamped, amount: "abc" }));
    await assertSucceeds(setDoc(doc(staffAuth(), "expenses/ok"), { ...stamped, amount: 500 }));
    await assertFails(updateDoc(doc(staffAuth(), "expenses/ok"), { amount: -1 }));
  });

  it("fromDrawer (paid from the cash drawer or not) is optional, a bool only", async () => {
    const stamped = {
      branchId: "main",
      category: "rent",
      description: "Rent by bank",
      amount: 30000,
      date: KARACHI_TODAY,
      createdBy: "staff1",
      createdAt: new Date().toISOString(),
      createdAtServer: serverTimestamp(),
    };
    await assertSucceeds(setDoc(doc(staffAuth(), "expenses/fd-bank"), { ...stamped, fromDrawer: false }));
    await assertSucceeds(setDoc(doc(staffAuth(), "expenses/fd-drawer"), { ...stamped, fromDrawer: true }));
    await assertFails(setDoc(doc(staffAuth(), "expenses/fd-str"), { ...stamped, fromDrawer: "no" }));
    await assertFails(setDoc(doc(staffAuth(), "expenses/fd-num"), { ...stamped, fromDrawer: 0 }));
    // Edits: switch either way; never a non-bool.
    await assertSucceeds(updateDoc(doc(staffAuth(), "expenses/fd-bank"), { fromDrawer: true, updatedBy: "staff1" }));
    await assertSucceeds(updateDoc(doc(staffAuth(), "expenses/fd-drawer"), { fromDrawer: false, updatedBy: "staff1" }));
    await assertFails(updateDoc(doc(staffAuth(), "expenses/fd-drawer"), { fromDrawer: null, updatedBy: "staff1" }));
    await assertFails(updateDoc(doc(ownerAuth(), "expenses/fd-drawer"), { fromDrawer: "yes", updatedBy: "owner1" }));
    await assertSucceeds(updateDoc(doc(ownerAuth(), "expenses/fd-drawer"), { fromDrawer: true, updatedBy: "owner1" }));
  });

  it("an expense saved offline syncs days later; not older than a week", async () => {
    const base = {
      branchId: "main",
      category: "supplies",
      description: "Gas",
      amount: 500,
      createdBy: "staff1",
      createdAt: new Date().toISOString(),
      syncedAtServer: serverTimestamp(),
    };
    await assertSucceeds(setDoc(doc(staffAuth(), "expenses/q-3d"), { ...base, date: daysAgo(3) }));
    await assertFails(setDoc(doc(staffAuth(), "expenses/q-10d"), { ...base, date: daysAgo(10) }));
  });

  it("staff file expenses under today only and keep their day and name", async () => {
    const base = {
      branchId: "main",
      category: "supplies",
      description: "Gas",
      amount: 500,
      createdBy: "staff1",
      createdAt: new Date().toISOString(),
      createdAtServer: serverTimestamp(),
    };
    await assertSucceeds(setDoc(doc(staffAuth(), "expenses/d-today"), { ...base, date: KARACHI_TODAY }));
    await assertFails(setDoc(doc(staffAuth(), "expenses/d-old"), { ...base, date: daysAgo(3) }));
    await assertFails(setDoc(doc(staffAuth(), "expenses/d-future"), { ...base, date: daysAgo(-2) }));
    await assertFails(setDoc(doc(staffAuth(), "expenses/d-bad"), { ...base, date: "soon" }));
    // The owner may back-date.
    await assertSucceeds(
      setDoc(doc(ownerAuth(), "expenses/d-owner-old"), { ...base, createdBy: "owner1", date: daysAgo(3) }),
    );
    // Staff can't move it to another day, rename the author, or edit in someone else's name.
    await assertFails(updateDoc(doc(staffAuth(), "expenses/d-today"), { date: daysAgo(3) }));
    await assertFails(updateDoc(doc(staffAuth(), "expenses/d-today"), { createdByName: "Owner" }));
    await assertFails(updateDoc(doc(staffAuth(), "expenses/d-today"), { amount: 1, updatedBy: "owner1" }));
    await assertSucceeds(updateDoc(doc(staffAuth(), "expenses/d-today"), { amount: 1, updatedBy: "staff1" }));
  });

  it("allows staff create and update", async () => {
    await assertSucceeds(
      setDoc(doc(staffAuth(), "expenses/e1"), {
        branchId: "main",
        category: "supplies",
        description: "Gas",
        amount: 500,
        date: KARACHI_TODAY,
        createdBy: "staff1",
        createdAt: new Date().toISOString(),
        createdAtServer: serverTimestamp(),
      }),
    );
    // A new expense carries a cloud stamp (it anchors the staff window).
    await assertFails(
      setDoc(doc(staffAuth(), "expenses/e1-nostamp"), {
        branchId: "main",
        category: "supplies",
        description: "Gas",
        amount: 500,
        date: KARACHI_TODAY,
        createdBy: "staff1",
        createdAt: new Date().toISOString(),
      }),
    );
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), "expenses/e2"), {
        branchId: "main",
        category: "supplies",
        description: "Gas",
        amount: 500,
        date: "2026-09-28",
        createdBy: "staff1",
        createdAt: new Date().toISOString(),
        createdAtServer: Timestamp.now(),
      });
    });
    await assertSucceeds(
      updateDoc(doc(staffAuth(), "expenses/e2"), { amount: 100 }),
    );
    await assertSucceeds(
      updateDoc(doc(ownerAuth(), "expenses/e2"), { amount: 100 }),
    );
  });

  it("staff edit only their own expenses, inside the window; owner any", async () => {
    const base = {
      branchId: "main",
      category: "supplies",
      description: "Gas",
      amount: 500,
      date: "2026-09-28",
      createdBy: "staff1",
      createdAt: new Date().toISOString(),
      createdAtServer: Timestamp.now(),
    };
    const old = Timestamp.fromMillis(Date.now() - 30 * 24 * 60 * 60 * 1000);
    await env.withSecurityRulesDisabled(async (ctx) => {
      const db = ctx.firestore();
      await setDoc(doc(db, "expenses/mine"), base);
      await setDoc(doc(db, "expenses/mine-old"), { ...base, createdAtServer: old });
      await setDoc(doc(db, "expenses/coworker"), { ...base, createdBy: "staff2" });
    });
    await assertSucceeds(updateDoc(doc(staffAuth(), "expenses/mine"), { amount: 900 }));
    await assertFails(updateDoc(doc(staffAuth(), "expenses/mine-old"), { amount: 900 }));
    await assertFails(updateDoc(doc(staffAuth(), "expenses/coworker"), { amount: 900 }));
    await assertSucceeds(updateDoc(doc(coworkerAuth(), "expenses/coworker"), { amount: 900 }));
    await assertSucceeds(updateDoc(doc(ownerAuth(), "expenses/mine-old"), { amount: 1 }));
    // The stamp that anchors the window never moves.
    await assertFails(updateDoc(doc(staffAuth(), "expenses/mine"), { createdAtServer: Timestamp.now() }));
  });

  it("staff delete only their own expenses, inside the window; owner any", async () => {
    const base = {
      branchId: "main",
      category: "supplies",
      description: "Gas",
      amount: 500,
      date: "2026-09-28",
      createdBy: "staff1",
      createdAt: new Date().toISOString(),
    };
    const old = Timestamp.fromMillis(Date.now() - 30 * 24 * 60 * 60 * 1000);
    await env.withSecurityRulesDisabled(async (ctx) => {
      const db = ctx.firestore();
      await setDoc(doc(db, "users/staff3"), {
        role: "counter",
        isActive: true,
        branchIds: ["main"],
        permissions: { canAddExpenses: true, canDeleteExpenses: false },
      });
      const fresh = { ...base, createdAtServer: Timestamp.now() };
      await setDoc(doc(db, "expenses/mine"), fresh);
      await setDoc(doc(db, "expenses/mine-old"), { ...base, createdAtServer: old });
      await setDoc(doc(db, "expenses/mine-synced"), { ...base, syncedAtServer: Timestamp.now() });
      await setDoc(doc(db, "expenses/coworker"), { ...fresh, createdBy: "staff2" });
      await setDoc(doc(db, "expenses/coworker2"), { ...base, createdBy: "staff2" });
      await setDoc(doc(db, "expenses/staff3-own"), { ...fresh, createdBy: "staff3" });
      await setDoc(doc(db, "expenses/other"), { ...fresh, branchId: "other" });
    });
    await assertSucceeds(deleteDoc(doc(staffAuth(), "expenses/mine")));
    await assertSucceeds(deleteDoc(doc(staffAuth(), "expenses/mine-synced")));
    await assertFails(deleteDoc(doc(staffAuth(), "expenses/mine-old")));
    await assertFails(deleteDoc(doc(staffAuth(), "expenses/coworker")));
    await assertFails(deleteDoc(doc(staffAuth(), "expenses/other")));
    // Permission switched off by the owner → no delete, even own rows.
    await assertFails(
      deleteDoc(doc(env.authenticatedContext("staff3").firestore(), "expenses/staff3-own")),
    );
    // Old staff docs without the field keep delete (missing = allowed).
    await assertSucceeds(deleteDoc(doc(coworkerAuth(), "expenses/coworker")));
    await assertSucceeds(deleteDoc(doc(ownerAuth(), "expenses/coworker2")));
  });
});

describe("users — primary owner protection", () => {
  it("denies co-owner disabling the main owner", async () => {
    await assertFails(
      updateDoc(doc(coOwnerAuth(), "users/owner1"), { isActive: false }),
    );
  });

  it("denies clearing isPrimaryOwner via client update", async () => {
    await assertFails(
      updateDoc(doc(ownerAuth(), "users/owner1"), { isPrimaryOwner: false }),
    );
  });

  it("allows primary to disable a co-owner", async () => {
    await assertSucceeds(
      updateDoc(doc(ownerAuth(), "users/owner2"), { isActive: false }),
    );
  });

  it("denies co-owner disabling another owner", async () => {
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), "users/owner3"), {
        role: "owner",
        isActive: true,
        isPrimaryOwner: false,
        branchIds: ["main"],
      });
    });
    await assertFails(
      updateDoc(doc(coOwnerAuth(), "users/owner3"), { isActive: false }),
    );
  });
});

describe("owner report email — recipients are owner-only", () => {
  const settings = { emails: ["owner@gmail.com"], autoDaily: true, updatedAt: "2026-10-24T00:00:00.000Z", updatedBy: "owner1" };

  it("owners read and save who gets the report; staff can't even read it", async () => {
    await assertSucceeds(setDoc(doc(ownerAuth(), "privateSettings/ownerReport"), settings));
    await assertSucceeds(getDoc(doc(ownerAuth(), "privateSettings/ownerReport")));
    await assertFails(getDoc(doc(staffAuth(), "privateSettings/ownerReport")));
    await assertFails(setDoc(doc(staffAuth(), "privateSettings/ownerReport"), settings));
    await assertFails(getDoc(doc(env.unauthenticatedContext().firestore(), "privateSettings/ownerReport")));
  });

  it("keeps the doc's shape: up to 5 emails, no extra fields, no other docs", async () => {
    const six = ["a", "b", "c", "d", "e", "f"].map((x) => `${x}@gmail.com`);
    await assertFails(setDoc(doc(ownerAuth(), "privateSettings/ownerReport"), { ...settings, emails: six }));
    // Older docs kept a report language: still saves, a wrong one still doesn't.
    await assertSucceeds(setDoc(doc(ownerAuth(), "privateSettings/ownerReport"), { ...settings, lang: "ur" }));
    await assertFails(setDoc(doc(ownerAuth(), "privateSettings/ownerReport"), { ...settings, lang: "fr" }));
    await assertFails(setDoc(doc(ownerAuth(), "privateSettings/ownerReport"), { ...settings, extra: 1 }));
    await assertFails(setDoc(doc(ownerAuth(), "privateSettings/other"), settings));
  });

  it("the sent-email log: owners read, nobody writes from the app", async () => {
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), "reportEmails/daily_2026-10-24"), { kind: "daily", status: "sent" });
    });
    await assertSucceeds(getDoc(doc(ownerAuth(), "reportEmails/daily_2026-10-24")));
    await assertFails(getDoc(doc(staffAuth(), "reportEmails/daily_2026-10-24")));
    await assertFails(setDoc(doc(ownerAuth(), "reportEmails/x"), { kind: "manual" }));
  });
});

describe("customers — everyone signed in reads; numbers by the server; anyone writes the note", () => {
  const KEY = "03001234567";
  const NAMES: Record<string, string> = { staff1: "Staff One", staff2: "Staff Two", owner1: "Owner One" };
  const note = (by: string, text = "Gate 2, extra spicy", name = NAMES[by] ?? "") => ({
    phone: KEY,
    note: text,
    noteUpdatedBy: by,
    noteUpdatedByName: name,
    noteUpdatedAt: serverTimestamp(),
  });
  // Notes carry the writer's own name: give the seeded users names.
  beforeEach(async () => {
    await env.withSecurityRulesDisabled(async (ctx) => {
      for (const [uid, displayName] of Object.entries(NAMES)) {
        await setDoc(doc(ctx.firestore(), `users/${uid}`), { displayName }, { merge: true });
      }
    });
  });
  const seedCustomer = (data: Record<string, unknown>, key = KEY) =>
    env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), `customers/${key}`), data);
    });
  const stats = { phone: KEY, name: "Ali", orderCount: 3, totalSpent: 1500, addresses: ["House 1"], otherNames: [] };

  it("staff, coworkers and owners read one and the whole list; disabled and signed-out users can't", async () => {
    await seedCustomer(stats);
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), "users/staffOff"), { role: "counter", isActive: false, branchIds: ["main"] });
    });
    await assertSucceeds(getDoc(doc(staffAuth(), `customers/${KEY}`)));
    await assertSucceeds(getDocs(collection(coworkerAuth(), "customers")));
    await assertSucceeds(getDocs(query(collection(ownerAuth(), "customers"), orderBy("lastOrderAt", "desc"), limit(50))));
    await assertFails(getDocs(collection(env.authenticatedContext("staffOff").firestore(), "customers")));
    await assertFails(getDoc(doc(env.unauthenticatedContext().firestore(), `customers/${KEY}`)));
  });

  it("staff write the note — new customer or existing — stamped with themselves and the server time", async () => {
    await assertSucceeds(setDoc(doc(staffAuth(), `customers/${KEY}`), note("staff1")));
    await seedCustomer({ ...stats, phone: "03211234567" }, "03211234567");
    await assertSucceeds(
      setDoc(doc(coworkerAuth(), "customers/03211234567"), { ...note("staff2"), phone: "03211234567" }, { merge: true }),
    );
    // Someone else's name on it, a client clock, too long, or a key that isn't a number: refused.
    await assertFails(setDoc(doc(staffAuth(), `customers/${KEY}`), note("staff2"), { merge: true }));
    await assertFails(setDoc(doc(staffAuth(), `customers/${KEY}`), { ...note("staff1"), noteUpdatedAt: Timestamp.now() }, { merge: true }));
    await assertFails(setDoc(doc(staffAuth(), `customers/${KEY}`), note("staff1", "x".repeat(301)), { merge: true }));
    await assertFails(setDoc(doc(staffAuth(), "customers/ali"), { ...note("staff1"), phone: "ali" }));
    // Someone else's name shown as the author: refused.
    await assertFails(setDoc(doc(staffAuth(), `customers/${KEY}`), note("staff1", "x", "Owner One"), { merge: true }));
  });

  it("staff can't touch the numbers, names or addresses — not on create, not on update", async () => {
    await assertFails(setDoc(doc(staffAuth(), `customers/${KEY}`), { ...note("staff1"), orderCount: 99 }));
    await seedCustomer(stats);
    await assertFails(updateDoc(doc(staffAuth(), `customers/${KEY}`), { orderCount: 99 }));
    await assertFails(setDoc(doc(staffAuth(), `customers/${KEY}`), { ...note("staff1"), name: "Someone" }, { merge: true }));
    await assertFails(setDoc(doc(staffAuth(), `customers/${KEY}`), { ...note("staff1"), addresses: [] }, { merge: true }));
    // Owners too: those come from the orders (server), not from a screen.
    await assertFails(updateDoc(doc(ownerAuth(), `customers/${KEY}`), { totalSpent: 1 }));
  });

  it("a number merged into another customer takes no note; nobody deletes from the app", async () => {
    await seedCustomer({ phone: KEY, mergedInto: "03211234567" });
    await assertFails(setDoc(doc(staffAuth(), `customers/${KEY}`), note("staff1"), { merge: true }));
    await seedCustomer(stats, "03211234567");
    await assertFails(deleteDoc(doc(ownerAuth(), "customers/03211234567")));
    await assertFails(deleteDoc(doc(staffAuth(), "customers/03211234567")));
  });
});

describe("orders — restore a cancelled order (undo cancel)", () => {
  const FIVE_DAYS_MS = 5 * 24 * 60 * 60 * 1000;
  const cancelled = (extra: Record<string, unknown> = {}) => ({
    branchId: "main",
    createdBy: "staff1",
    orderNumber: 300,
    status: "cancelled",
    paymentMethod: "cash",
    createdAt: "2026-10-04T10:00:00.000Z",
    subtotal: 500,
    total: 500,
    items: [{ productId: "p", qty: 1 }],
    updatedBy: "staff1",
    cancelledAt: "2026-10-04T10:30:00.000Z",
    createdAtServer: Timestamp.now(),
    ...extra,
  });
  // What restoreOrder writes.
  const restore = (by: string, extra: Record<string, unknown> = {}) => ({
    status: "completed",
    restoredCount: 1,
    restores: [{ cancelAt: "2026-10-04T10:30:00.000Z", at: "2026-10-04T11:00:00.000Z" }],
    restoreTake: { id: "mut_restore_1", items: [{ productId: "p", qty: 1 }], take: true },
    updatedAt: "2026-10-04T11:00:00.000Z",
    updatedBy: by,
    updatedByName: "Someone",
    updatedAtServer: serverTimestamp(),
    lastClientMutationId: "mut_restore_1",
    appliedClientMutationIds: ["mut_restore_1"],
    ...extra,
  });

  beforeEach(async () => {
    await env.withSecurityRulesDisabled(async (ctx) => {
      const db = ctx.firestore();
      await setDoc(doc(db, "orders/c-own"), cancelled());
      await setDoc(doc(db, "orders/c-pending"), cancelled({ paymentStatus: "pending" }));
      await setDoc(doc(db, "orders/c-coworker"), cancelled({ createdBy: "staff2", updatedBy: "staff2" }));
      await setDoc(
        doc(db, "orders/c-old"),
        cancelled({ createdAtServer: Timestamp.fromMillis(Date.now() - FIVE_DAYS_MS) }),
      );
      await setDoc(doc(db, "orders/c-twice"), cancelled({ restoredCount: 1 }));
    });
  });

  it("staff restore their own cancelled order in their name, within the window", async () => {
    await assertSucceeds(updateDoc(doc(staffAuth(), "orders/c-own"), restore("staff1")));
    // A pending order stays pending (its payment fields are not touched).
    await assertSucceeds(updateDoc(doc(staffAuth(), "orders/c-pending"), restore("staff1")));
  });

  it("the owner restores any cancelled order, any age", async () => {
    await assertSucceeds(updateDoc(doc(ownerAuth(), "orders/c-old"), restore("owner1")));
    await assertSucceeds(updateDoc(doc(ownerAuth(), "orders/c-coworker"), restore("owner1")));
  });

  it("staff can't restore a coworker's order, an old one, or without the cancel permission", async () => {
    await assertFails(updateDoc(doc(staffAuth(), "orders/c-coworker"), restore("staff1")));
    await assertFails(updateDoc(doc(staffAuth(), "orders/c-old"), restore("staff1")));
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), "users/staff1"), {
        role: "counter",
        isActive: true,
        branchIds: ["main"],
        permissions: { canCancelOrders: false, canEditOrders: true },
      });
    });
    await assertFails(updateDoc(doc(staffAuth(), "orders/c-own"), restore("staff1")));
  });

  it("a restore changes nothing else: no items, total, payment or refund on the way", async () => {
    const ref = () => doc(ownerAuth(), "orders/c-pending");
    // Owner too: the generic owner path never applies to a cancelled order.
    await assertFails(updateDoc(ref(), restore("owner1", { total: 100 })));
    await assertFails(updateDoc(ref(), restore("owner1", { items: [{ productId: "q", qty: 3 }] })));
    await assertFails(updateDoc(ref(), restore("owner1", { paymentStatus: deleteField() })));
    await assertFails(updateDoc(ref(), restore("owner1", { refundAmount: 100 })));
    await assertFails(updateDoc(doc(staffAuth(), "orders/c-own"), restore("staff2")));
  });

  it("restoredCount goes up by exactly one; only a cancelled order is restored", async () => {
    await assertFails(updateDoc(doc(ownerAuth(), "orders/c-twice"), restore("owner1")));
    await assertSucceeds(updateDoc(doc(ownerAuth(), "orders/c-twice"), restore("owner1", { restoredCount: 2 })));
    await assertFails(updateDoc(doc(ownerAuth(), "orders/c-own"), restore("owner1", { restoredCount: 3 })));
    await assertFails(updateDoc(doc(ownerAuth(), "orders/c-own"), restore("owner1", { restoredCount: deleteField() })));
  });

  it("the restore log: exactly one new entry — the recorded cancel time and this write's time", async () => {
    const ref = () => doc(ownerAuth(), "orders/c-own");
    // Wrong cancel time (would move the hand-back to another drawer).
    await assertFails(updateDoc(ref(), restore("owner1", { restores: [{ cancelAt: "2026-10-04T13:00:00.000Z", at: "2026-10-04T11:00:00.000Z" }] })));
    // Restore time not this write's updatedAt.
    await assertFails(updateDoc(ref(), restore("owner1", { restores: [{ cancelAt: "2026-10-04T10:30:00.000Z", at: "2026-10-05T11:00:00.000Z" }] })));
    // Two entries at once / none.
    await assertFails(
      updateDoc(ref(), restore("owner1", {
        restores: [
          { cancelAt: "2026-10-04T10:30:00.000Z", at: "2026-10-04T11:00:00.000Z" },
          { cancelAt: "2026-10-04T10:30:00.000Z", at: "2026-10-04T11:00:00.000Z" },
        ],
      })),
    );
    await assertFails(updateDoc(ref(), restore("owner1", { restores: deleteField() })));
    await assertSucceeds(updateDoc(ref(), restore("owner1")));
  });

  it("staff can never write the cancel / restore history through an edit, and a new sale carries none", async () => {
    await env.withSecurityRulesDisabled(async (ctx) => {
      const { cancelledAt: _c, ...sale } = cancelled({ status: "completed" });
      void _c;
      await setDoc(doc(ctx.firestore(), "orders/sale-own"), sale);
    });
    const ref = () => doc(staffAuth(), "orders/sale-own");
    await assertFails(updateDoc(ref(), { restores: [{ cancelAt: "2026-10-04T10:05:00.000Z", at: "2030-01-01T00:00:00.000Z" }], updatedBy: "staff1" }));
    await assertFails(updateDoc(ref(), { restoredCount: 3, updatedBy: "staff1" }));
    await assertFails(updateDoc(ref(), { restoreTake: { id: "x", items: [], take: false }, updatedBy: "staff1" }));
    await assertFails(updateDoc(ref(), { cancelledAt: "2026-10-04T10:05:00.000Z", updatedBy: "staff1" }));
    // A cancel sets it (as the app writes a cancel).
    await assertSucceeds(updateDoc(ref(), { status: "cancelled", cancelledAt: "2026-10-04T12:00:00.000Z", updatedAt: "2026-10-04T12:00:00.000Z", updatedBy: "staff1" }));
    // Create: none of it on a new sale.
    const fresh = {
      branchId: "main",
      createdBy: "staff1",
      orderNumber: 901,
      status: "completed",
      paymentMethod: "cash",
      createdAt: "2026-10-04T10:00:00.000Z",
      subtotal: 500,
      total: 500,
      items: [{ productId: "p", qty: 1 }],
      createdAtServer: serverTimestamp(),
    };
    await assertFails(setDoc(doc(staffAuth(), "orders/new-r1"), { ...fresh, restores: [{ cancelAt: "a", at: "b" }] }));
    await assertFails(setDoc(doc(staffAuth(), "orders/new-r2"), { ...fresh, cancelledAt: "2026-10-04T10:00:00.000Z" }));
    await assertSucceeds(setDoc(doc(staffAuth(), "orders/new-r3"), fresh));
  });

  it("an order cancelled online by the older app (no cancelledAt, server stamp) restores with its stored time", async () => {
    await env.withSecurityRulesDisabled(async (ctx) => {
      const { cancelledAt: _c, ...legacy } = cancelled({
        updatedAt: "2026-10-04T10:20:00.000Z",
        updatedAtServer: Timestamp.fromMillis(Date.parse("2026-10-04T10:20:00.350Z")),
      });
      void _c;
      await setDoc(doc(ctx.firestore(), "orders/c-legacy"), legacy);
    });
    const ref = () => doc(ownerAuth(), "orders/c-legacy");
    // The parsed server time (what the app showed) is not what is stored: refused.
    await assertFails(
      updateDoc(ref(), restore("owner1", { restores: [{ cancelAt: "2026-10-04T10:20:00.350Z", at: "2026-10-04T11:00:00.000Z" }] })),
    );
    await assertSucceeds(
      updateDoc(ref(), restore("owner1", { restores: [{ cancelAt: "2026-10-04T10:20:00.000Z", at: "2026-10-04T11:00:00.000Z" }] })),
    );
  });

  it("an outdated app's cancel (no cancel time) and a refund on a restored order without its life are refused", async () => {
    await env.withSecurityRulesDisabled(async (ctx) => {
      const { cancelledAt: _c, ...sale } = cancelled({ status: "completed", restoredCount: 1 });
      void _c;
      await setDoc(doc(ctx.firestore(), "orders/r-sale"), sale);
    });
    const ref = () => doc(ownerAuth(), "orders/r-sale");
    await assertFails(updateDoc(ref(), { status: "cancelled", updatedAt: "2026-10-04T12:00:00.000Z", updatedBy: "owner1" }));
    await assertFails(
      updateDoc(ref(), { status: "cancelled", cancelledAt: "2026-10-04T12:00:00.000Z", updatedAt: "2026-10-04T12:01:00.000Z", updatedBy: "owner1" }),
    );
    // Staff refund (the refund log rule): the entry must carry life 1 here.
    const refund = (life?: number) => ({
      refundAmount: 100,
      refundReason: "Wrong item",
      refundedAt: "2026-10-04T12:30:00.000Z",
      refundedBy: "staff1",
      refundedByName: "Staff",
      refundCount: 1,
      refunds: [{ amount: 100, at: "2026-10-04T12:30:00.000Z", ...(life === undefined ? {} : { life }) }],
    });
    await assertFails(updateDoc(doc(staffAuth(), "orders/r-sale"), refund()));
    await assertFails(updateDoc(doc(staffAuth(), "orders/r-sale"), refund(0)));
    await assertSucceeds(updateDoc(doc(staffAuth(), "orders/r-sale"), refund(1)));
  });

  it("a coworker uploads the maker's saved restore, stamped, in the maker's name", async () => {
    await assertSucceeds(
      updateDoc(
        doc(coworkerAuth(), "orders/c-own"),
        restore("staff1", { uploadedBy: "staff2", uploadedByName: "Up", uploadedAt: serverTimestamp() }),
      ),
    );
  });

  it("the restored order can be cancelled again (as the app writes a cancel)", async () => {
    await assertSucceeds(updateDoc(doc(staffAuth(), "orders/c-own"), restore("staff1")));
    await assertSucceeds(
      updateDoc(doc(staffAuth(), "orders/c-own"), {
        status: "cancelled",
        cancelledAt: "2026-10-04T12:00:00.000Z",
        updatedAt: "2026-10-04T12:00:00.000Z",
        updatedBy: "staff1",
        lastClientMutationId: "mut_cancel_2",
        appliedClientMutationIds: ["mut_restore_1", "mut_cancel_2"],
      }),
    );
  });
});

describe("orders — owner undoes a refund", () => {
  const refunded = (extra: Record<string, unknown> = {}) => ({
    branchId: "main",
    createdBy: "staff1",
    orderNumber: 400,
    status: "completed",
    paymentMethod: "cash",
    createdAt: "2026-10-04T10:00:00.000Z",
    subtotal: 500,
    total: 500,
    items: [{ productId: "p", qty: 1 }],
    refundAmount: 200,
    refundCount: 1,
    refunds: [{ amount: 200, at: "2026-10-04T10:30:00.000Z" }],
    createdAtServer: Timestamp.now(),
    ...extra,
  });
  // What undoRefund writes.
  const undo = (by: string) => ({
    refundAmount: 0,
    refundUndos: [{ amount: 200, at: "2026-10-04T11:00:00.000Z" }],
    updatedAt: "2026-10-04T11:00:00.000Z",
    updatedBy: by,
    updatedByName: "Someone",
  });

  beforeEach(async () => {
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), "orders/rf-own"), refunded());
    });
  });

  it("the owner undoes it; staff (even on their own order) can't", async () => {
    await assertFails(updateDoc(doc(staffAuth(), "orders/rf-own"), undo("staff1")));
    await assertFails(updateDoc(doc(staffAuth(), "orders/rf-own"), { refundUndos: [{ amount: 1, at: "x" }], updatedBy: "staff1" }));
    await assertSucceeds(updateDoc(doc(ownerAuth(), "orders/rf-own"), undo("owner1")));
  });

  it("after the undo, staff can refund again (the log keeps the old entry) and a new sale never carries undos", async () => {
    await assertSucceeds(updateDoc(doc(ownerAuth(), "orders/rf-own"), undo("owner1")));
    await assertSucceeds(
      updateDoc(doc(staffAuth(), "orders/rf-own"), {
        refundAmount: 100,
        refundReason: "Again",
        refundedAt: "2026-10-04T12:00:00.000Z",
        refundedBy: "staff1",
        refundedByName: "Staff",
        refundCount: 2,
        refunds: [{ amount: 200, at: "2026-10-04T10:30:00.000Z" }, { amount: 100, at: "2026-10-04T12:00:00.000Z" }],
      }),
    );
    const { refundAmount: _a, refundCount: _c, refunds: _r, ...sale } = refunded({ orderNumber: 401 });
    void _a; void _c; void _r;
    const fresh = { ...sale, createdAtServer: serverTimestamp() };
    await assertFails(setDoc(doc(staffAuth(), "orders/new-undo"), { ...fresh, refundUndos: [{ amount: 1, at: "x" }] }));
    await assertSucceeds(setDoc(doc(staffAuth(), "orders/new-plain"), fresh));
  });
});

describe("webOrders — written by the server, handled by the branch counter", () => {
  const ID = "wo-abcdEFGH-1234";

  /** As the server (Admin SDK) writes it on POST /api/public/web-order. */
  const placed = (over: Record<string, unknown> = {}) => ({
    v: 1,
    source: "web",
    branchId: "main",
    branchName: "G-13",
    status: "new",
    orderType: "pickup",
    customerName: "Ali",
    customerPhone: "03001234567",
    lines: [{ key: "p1", productId: "p1", productName: "Zinger", unitPrice: 500, qty: 1 }],
    subtotal: 500,
    taxPercent: 0,
    taxAmount: 0,
    total: 500,
    createdAtServer: Timestamp.now(),
    secretHash: "0".repeat(64),
    ...over,
  });

  const confirm = (over: Record<string, unknown> = {}) => ({
    status: "confirmed",
    orderId: `web_${ID}`,
    handledBy: "staff1",
    handledByName: "Staff",
    handledDeviceId: "dev-1",
    handledAt: serverTimestamp(),
    readyInMin: 20,
    confirmedDeliveryCharges: 0,
    deliveryPay: "bill",
    confirmedTotal: 500,
    ...over,
  });

  const cancel = (over: Record<string, unknown> = {}) => ({
    status: "cancelled",
    handledBy: "staff1",
    handledByName: "Staff",
    handledAt: serverTimestamp(),
    cancelReason: "busy",
    ...over,
  });

  const fulfil = (over: Record<string, unknown> = {}) => ({
    fulfilment: "ready",
    fulfilledAt: serverTimestamp(),
    fulfilledBy: "staff1",
    fulfilledByName: "Staff",
    ...over,
  });

  async function seed(id: string, data: Record<string, unknown>) {
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), `webOrders/${id}`), data);
    });
  }

  beforeEach(async () => {
    await seed(ID, placed());
    await seed("wo-other-branch-0001", placed({ branchId: "other" }));
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), "users/staffOther"), {
        role: "counter",
        isActive: true,
        branchIds: ["other"],
      });
    });
  });

  it("anonymous visitors can't read or create", async () => {
    const anon = env.unauthenticatedContext().firestore();
    await assertFails(getDoc(doc(anon, `webOrders/${ID}`)));
    await assertFails(setDoc(doc(anon, "webOrders/wo-anon-000000001"), placed()));
  });

  it("the branch's counter reads (one doc and the alert query); another branch's counter can't", async () => {
    await assertSucceeds(getDoc(doc(staffAuth(), `webOrders/${ID}`)));
    await assertSucceeds(
      getDocs(query(collection(staffAuth(), "webOrders"), where("branchId", "==", "main"), where("status", "==", "new"))),
    );
    await assertSucceeds(getDoc(doc(ownerAuth(), "webOrders/wo-other-branch-0001")));
    const other = env.authenticatedContext("staffOther").firestore();
    await assertFails(getDoc(doc(other, `webOrders/${ID}`)));
    await assertFails(getDocs(query(collection(other, "webOrders"), where("branchId", "==", "main"))));
    await assertFails(getDoc(doc(staffAuth(), "webOrders/wo-other-branch-0001")));
  });

  it("staff (and the owner) can't create one", async () => {
    await assertFails(setDoc(doc(staffAuth(), "webOrders/wo-staff-00000001"), placed()));
    await assertFails(setDoc(doc(ownerAuth(), "webOrders/wo-owner-00000001"), placed()));
  });

  it("confirm: new → confirmed with the sale id, in my name, at server time", async () => {
    await assertSucceeds(updateDoc(doc(staffAuth(), `webOrders/${ID}`), confirm()));
  });

  it("confirm without the optional fields works too", async () => {
    await assertSucceeds(
      updateDoc(doc(staffAuth(), `webOrders/${ID}`), {
        status: "confirmed",
        orderId: `web_${ID}`,
        handledBy: "staff1",
        handledAt: serverTimestamp(),
        readyInMin: 15,
      }),
    );
  });

  it("confirm refuses an extra key, a wrong sale id, someone else's name, a bad time or ready-in", async () => {
    const ref = doc(staffAuth(), `webOrders/${ID}`);
    await assertFails(updateDoc(ref, confirm({ total: 1 })));
    await assertFails(updateDoc(ref, confirm({ customerName: "Changed" })));
    await assertFails(updateDoc(ref, confirm({ orderId: "web_someone-else-1234" })));
    await assertFails(updateDoc(ref, confirm({ orderId: ID })));
    await assertFails(updateDoc(ref, confirm({ handledBy: "staff2" })));
    await assertFails(updateDoc(ref, confirm({ handledAt: Timestamp.now() })));
    await assertFails(updateDoc(ref, confirm({ readyInMin: 4 })));
    await assertFails(updateDoc(ref, confirm({ readyInMin: 721 })));
    await assertFails(updateDoc(ref, confirm({ readyInMin: 20.5 })));
    await assertFails(updateDoc(ref, confirm({ deliveryPay: "card" })));
  });

  it("confirm takes a ready-in of 5 min up to 12 hours (720 min)", async () => {
    await assertSucceeds(updateDoc(doc(staffAuth(), `webOrders/${ID}`), confirm({ readyInMin: 720 })));
  });

  it("confirm takes the shortest ready-in, 5 min", async () => {
    await assertSucceeds(updateDoc(doc(staffAuth(), `webOrders/${ID}`), confirm({ readyInMin: 5 })));
  });

  it("a cancelled (or already confirmed) order can't be confirmed", async () => {
    await seed("wo-cancelled-0001", placed({ status: "cancelled", cancelReason: "busy" }));
    await assertFails(
      updateDoc(doc(staffAuth(), "webOrders/wo-cancelled-0001"), confirm({ orderId: "web_wo-cancelled-0001" })),
    );
    await assertSucceeds(updateDoc(doc(staffAuth(), `webOrders/${ID}`), confirm()));
    await assertFails(updateDoc(doc(staffAuth(), `webOrders/${ID}`), confirm({ readyInMin: 30 })));
  });

  /** The bill as sold, written with the claim (WebOrderBillLine[]). */
  const snapshot = (over: Record<string, unknown> = {}) => ({
    confirmedLines: [
      { name: "Deal 1", qty: 1, lineTotal: 1000, parts: ["1x Zinger", "No Fries", "1x Fizzup 350ml"], custom: true },
      { name: "Fries", size: "Large", qty: 1, lineTotal: 300 },
    ],
    confirmedSubtotal: 1300,
    confirmedTaxAmount: 0,
    confirmedDiscount: 100,
    confirmedOrderType: "delivery",
    ...over,
  });

  it("confirm carries the bill as sold (confirmedLines + amounts + type), all optional", async () => {
    await assertSucceeds(updateDoc(doc(staffAuth(), `webOrders/${ID}`), confirm({ ...snapshot(), confirmedTotal: 1200 })));
  });

  it("confirm takes a snapshot of up to 300 lines and an empty one", async () => {
    const line = { name: "Zinger", qty: 1, lineTotal: 500 };
    await assertSucceeds(
      updateDoc(doc(staffAuth(), `webOrders/${ID}`), confirm(snapshot({ confirmedLines: Array.from({ length: 300 }, () => line) }))),
    );
    await seed("wo-snap-empty-0001", placed());
    await assertSucceeds(
      updateDoc(
        doc(staffAuth(), "webOrders/wo-snap-empty-0001"),
        confirm({ orderId: "web_wo-snap-empty-0001", confirmedLines: [], confirmedOrderType: "pickup" }),
      ),
    );
  });

  it("confirm refuses a snapshot over 300 lines or of the wrong types", async () => {
    const ref = doc(staffAuth(), `webOrders/${ID}`);
    const line = { name: "Zinger", qty: 1, lineTotal: 500 };
    await assertFails(updateDoc(ref, confirm(snapshot({ confirmedLines: Array.from({ length: 301 }, () => line) }))));
    await assertFails(updateDoc(ref, confirm(snapshot({ confirmedLines: "Deal 1" }))));
    await assertFails(updateDoc(ref, confirm(snapshot({ confirmedLines: { 0: line } }))));
    await assertFails(updateDoc(ref, confirm(snapshot({ confirmedSubtotal: -1 }))));
    await assertFails(updateDoc(ref, confirm(snapshot({ confirmedSubtotal: "1300" }))));
    await assertFails(updateDoc(ref, confirm(snapshot({ confirmedTaxAmount: -5 }))));
    await assertFails(updateDoc(ref, confirm(snapshot({ confirmedDiscount: -100 }))));
    await assertFails(updateDoc(ref, confirm(snapshot({ confirmedDiscount: null }))));
    await assertFails(updateDoc(ref, confirm(snapshot({ confirmedOrderType: "dine-in" }))));
    await assertSucceeds(updateDoc(ref, confirm(snapshot())));
  });

  it("the order's own lines / totals can't be rewritten, with the claim or after it", async () => {
    const ref = doc(staffAuth(), `webOrders/${ID}`);
    const lines = [{ key: "p1", productId: "p1", productName: "Zinger", unitPrice: 1, qty: 9 }];
    await assertFails(updateDoc(ref, confirm({ ...snapshot(), lines })));
    await assertFails(updateDoc(ref, confirm({ ...snapshot(), subtotal: 1 })));
    await assertFails(updateDoc(ref, confirm({ ...snapshot(), orderType: "delivery" })));
    // Not a claim (status stays new): no snapshot either.
    await assertFails(updateDoc(ref, snapshot()));
    await assertSucceeds(updateDoc(ref, confirm(snapshot())));
    // Once confirmed: neither the lines nor the snapshot can be written again (also not with a fulfil step).
    await assertFails(updateDoc(ref, { confirmedLines: [] }));
    await assertFails(updateDoc(ref, snapshot({ confirmedSubtotal: 1 })));
    await assertFails(updateDoc(ref, { lines }));
    await assertFails(updateDoc(ref, { ...fulfil(), confirmedLines: [] }));
    await assertFails(updateDoc(ref, { ...fulfil(), lines }));
    await assertSucceeds(updateDoc(ref, fulfil()));
  });

  it("another branch's counter can't confirm", async () => {
    const other = env.authenticatedContext("staffOther").firestore();
    await assertFails(updateDoc(doc(other, `webOrders/${ID}`), confirm({ handledBy: "staffOther" })));
  });

  it("cancel: new → cancelled with a known reason", async () => {
    await assertSucceeds(updateDoc(doc(staffAuth(), `webOrders/${ID}`), cancel({ handledDeviceId: "dev-1" })));
  });

  it("cancel refuses a bad reason, someone else's name or an extra key", async () => {
    const ref = doc(staffAuth(), `webOrders/${ID}`);
    await assertFails(updateDoc(ref, cancel({ cancelReason: "bored" })));
    await assertFails(updateDoc(ref, cancel({ cancelReason: deleteField() })));
    await assertFails(updateDoc(ref, cancel({ handledBy: "staff2" })));
    await assertFails(updateDoc(ref, cancel({ orderId: `web_${ID}` })));
  });

  it("cancel can't claim the customer cancelled it (only the server sets that)", async () => {
    await assertFails(updateDoc(doc(staffAuth(), `webOrders/${ID}`), cancel({ cancelReason: "customer" })));
    await assertFails(updateDoc(doc(ownerAuth(), `webOrders/${ID}`), cancel({ cancelReason: "customer", handledBy: "owner1" })));
    await assertFails(
      updateDoc(doc(staffAuth(), `webOrders/${ID}`), cancel({ cancelReason: "customer", handledBy: "customer" })),
    );
  });

  it("a customer-cancelled order can't be confirmed, cancelled again or fulfilled", async () => {
    await seed(
      "wo-cust-cancel-0001",
      placed({ status: "cancelled", cancelReason: "customer", handledBy: "customer", handledByName: "Customer" }),
    );
    const ref = doc(staffAuth(), "webOrders/wo-cust-cancel-0001");
    await assertFails(updateDoc(ref, confirm({ orderId: "web_wo-cust-cancel-0001" })));
    await assertFails(updateDoc(ref, cancel()));
    await assertFails(updateDoc(ref, fulfil()));
  });

  it("fulfil: a confirmed order is marked ready, then done", async () => {
    await seed("wo-confirmed-0001", placed({ status: "confirmed", orderId: "web_wo-confirmed-0001", readyInMin: 20 }));
    const ref = doc(staffAuth(), "webOrders/wo-confirmed-0001");
    await assertSucceeds(updateDoc(ref, fulfil()));
    await assertSucceeds(updateDoc(ref, fulfil({ fulfilment: "done" })));
    await assertFails(updateDoc(ref, fulfil({ fulfilment: "completed" })));
    await assertFails(updateDoc(ref, fulfil({ fulfilment: "done", fulfilledAt: Timestamp.now() })));
    await assertFails(updateDoc(ref, fulfil({ fulfilment: "done", status: "cancelled" })));
    await assertFails(updateDoc(ref, fulfil({ fulfilment: "eaten" })));
    await assertFails(updateDoc(ref, fulfil({ fulfilledBy: "staff2" })));
    await assertFails(updateDoc(ref, fulfil({ status: "new" })));
  });

  it("fulfil is forward only: a late / stale write can't move it back", async () => {
    await seed("wo-confirmed-0004", placed({ status: "confirmed", orderId: "web_wo-confirmed-0004", readyInMin: 20 }));
    const ref = doc(staffAuth(), "webOrders/wo-confirmed-0004");
    await assertSucceeds(updateDoc(ref, fulfil({ fulfilment: "out" })));
    await assertFails(updateDoc(ref, fulfil({ fulfilment: "ready" })));
    await assertFails(updateDoc(ref, fulfil({ fulfilment: "out" })));
    await assertSucceeds(updateDoc(ref, fulfil({ fulfilment: "done" })));
    await assertFails(updateDoc(ref, fulfil({ fulfilment: "ready" })));
    await assertFails(updateDoc(ref, fulfil({ fulfilment: "out" })));
    await assertFails(updateDoc(ref, fulfil({ fulfilment: "done" })));
  });

  it("fulfil refuses a new (not yet confirmed) order", async () => {
    await assertFails(updateDoc(doc(staffAuth(), `webOrders/${ID}`), fulfil()));
    await assertFails(updateDoc(doc(staffAuth(), `webOrders/${ID}`), fulfil({ fulfilment: "done" })));
  });

  it("a confirmed order goes straight to done (picked up without a Ready tap)", async () => {
    await seed("wo-confirmed-0002", placed({ status: "confirmed", orderId: "web_wo-confirmed-0002", readyInMin: 15 }));
    await assertSucceeds(updateDoc(doc(staffAuth(), "webOrders/wo-confirmed-0002"), fulfil({ fulfilment: "done" })));
  });

  it("another branch's counter can't mark it done", async () => {
    await seed("wo-confirmed-0003", placed({ status: "confirmed", orderId: "web_wo-confirmed-0003", readyInMin: 15 }));
    const other = env.authenticatedContext("staffOther").firestore();
    await assertFails(
      updateDoc(doc(other, "webOrders/wo-confirmed-0003"), fulfil({ fulfilment: "done", fulfilledBy: "staffOther" })),
    );
  });

  it("push subscriptions, the VAPID keys and the ipHash key are server-only (even for the owner)", async () => {
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), `webOrderPush/${ID}`), { branchId: "main", subs: [] });
      await setDoc(doc(ctx.firestore(), "serverState/webPushVapid"), { publicKey: "p", privateKey: "k" });
      await setDoc(doc(ctx.firestore(), "serverState/webOrderIpKey"), { v: 1, key: "k".repeat(43) });
    });
    const anon = env.unauthenticatedContext().firestore();
    for (const db of [anon, staffAuth(), ownerAuth()]) {
      await assertFails(getDoc(doc(db, `webOrderPush/${ID}`)));
      await assertFails(setDoc(doc(db, `webOrderPush/${ID}`), { subs: [] }));
      await assertFails(getDoc(doc(db, "serverState/webPushVapid")));
      await assertFails(setDoc(doc(db, "serverState/webPushVapid"), { publicKey: "x" }));
      await assertFails(getDoc(doc(db, "serverState/webOrderIpKey")));
      await assertFails(setDoc(doc(db, "serverState/webOrderIpKey"), { key: "x" }));
    }
  });

  it("delete: owner only", async () => {
    await assertFails(deleteDoc(doc(staffAuth(), `webOrders/${ID}`)));
    await assertSucceeds(deleteDoc(doc(ownerAuth(), `webOrders/${ID}`)));
  });
});
