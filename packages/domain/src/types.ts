export type UserRole = "owner" | "counter";

export type ProductType = "simple" | "sized" | "bundle";

export type OrderStatus = "completed" | "cancelled";

export type PaymentMethod = "cash" | "card" | "digital";

/** Takeaway = walk-in taking food now; pickup = ordered ahead (web / phone), collected later. */
export type OrderType = "dine-in" | "takeaway" | "pickup" | "delivery";

export interface Branch {
  id: string;
  name: string;
  phone: string;
  address: string;
  /** Optional map pin — e.g. 31.5204 */
  latitude: number | null;
  /** Optional map pin — e.g. 74.3587 */
  longitude: number | null;
  isActive: boolean;
  createdAt: string;
}

export interface AppUser {
  uid: string;
  email: string;
  displayName: string;
  phone: string;
  role: UserRole;
  branchIds: string[];
  isActive: boolean;
  createdAt: string;
  /**
   * Exactly one owner should have this true (the main owner).
   * Co-owners are role "owner" with isPrimaryOwner false/undefined.
   */
  isPrimaryOwner?: boolean;
  permissions?: StaffPermissions;
}

/**
 * Menu is central (shared across all branches). Stored on Category/Product as
 * branchId for backward compatibility — always SHARED_MENU_ID for new docs.
 * Orders / inventory / cash drawer stay per real branch.
 */
export const SHARED_MENU_ID = "shared";

export interface Category {
  id: string;
  /** Legacy field — menu is central; prefer SHARED_MENU_ID */
  branchId: string;
  name: string;
  /** Optional cover image for public menu / landing */
  imageUrl: string;
  sortOrder: number;
  isActive: boolean;
}

export interface ProductVariation {
  id: string;
  label: string;
  price: number;
}

export interface DealLineItem {
  /** Linked menu product for stock deduct (preferred). */
  productId?: string;
  /** Display text on menu / POS (usually product name). */
  label: string;
  qty: number;
  /**
   * Never touches stock, whatever the label says. For parts the menu doesn't sell on
   * their own or sells in other units ("4 Crispy Wings" from a 6-piece item).
   */
  noStock?: boolean;
  /**
   * A pack item counted by the piece ("4 Wings" from "Wings (6 pcs)"): pieces
   * in one deal. Stock counted in pieces takes exactly these; `qty` is then the
   * packs it counts as for stock kept in packs (4 of 6 → 1).
   */
  pieces?: number;
  /** Pieces in the linked item's pack — set with `pieces`. */
  pack?: number;
  /**
   * Two or more → this part is a choice ("Chilled Drink": Cola / Fizzup /
   * Water). `label` names the choice; what the cashier / customer picks is
   * what is sold, printed and taken off stock (see DealPick).
   */
  choices?: DealChoiceOption[];
}

/** One item that can be picked for a deal's choice part ("Fizzup 350ml"). */
export interface DealChoiceOption {
  productId: string;
  /** A size of a sized item ("Soft Drink" · "1.5 Litre") — its own stock row. */
  variationId?: string;
  /** Printed name, size included, as set in Admin. */
  label: string;
}

/**
 * What was picked for one choice part of a deal. `part` = index in the
 * deal's dealItems; a part of qty 2 can be split (1 Cola + 1 Fizzup).
 */
export interface DealPick {
  part: number;
  productId: string;
  variationId?: string;
  qty: number;
}

export interface Product {
  id: string;
  /** Legacy field — menu is central; prefer SHARED_MENU_ID */
  branchId: string;
  categoryId: string;
  name: string;
  type: ProductType;
  /** Used when type === "simple" or as fallback */
  basePrice: number;
  variations: ProductVariation[];
  /** Human-readable contents for bundle/deal products */
  dealItems: DealLineItem[];
  /** Optional product / deal photo for public menu */
  imageUrl: string;
  /** Optional original price (strikethrough) for deals */
  compareAtPrice: number | null;
  isActive: boolean;
  sortOrder: number;
}

/** Product id of a deal made up at the counter (not on the menu). */
export const CUSTOM_DEAL_ID = "custom-deal";

/**
 * One thing inside a deal as it was sold. Every deal line carries its contents
 * (a snapshot of the menu deal when it was added, or what the counter changed
 * it to): receipts, the kitchen slip, reports and stock follow these, not the
 * menu, so an old order still says what was in it after the menu changes.
 */
export interface OrderItemPart {
  /** Menu product (stock deduct); absent for text-only deal parts. */
  productId?: string;
  variationId?: string;
  /** Printed text, size / pieces included ("Fries (Full)", "Nuggets (3 pcs)"). */
  label: string;
  /** Per one of the line. 0 = taken out of the deal (prints "No …"). */
  qty: number;
  /**
   * Loose pieces of a pack item ("Nuggets (6 pcs)" sold as 3): the label says
   * "(3 pcs)", `qty` is the packs it counts as for stock.
   */
  pieces?: number;
  /** Pieces in a full pack — set with `pieces`, so the editor can reopen it. */
  pack?: number;
  /** Price of the whole part, for parts added at the counter. Absent = paid by the deal price. */
  price?: number;
  noStock?: boolean;
  /**
   * Picked for the deal's choice part of this name ("Chilled Drink"): this
   * part is the pick (Fizzup 350ml). Lets the counter switch the pick later.
   */
  choiceOf?: string;
}

export interface CartLine {
  /** Stable key for cart line (productId + variationId) */
  key: string;
  productId: string;
  productName: string;
  variationId?: string;
  variationLabel?: string;
  unitPrice: number;
  qty: number;
  /** Optional note for kitchen */
  note?: string;
  /** What is inside a deal line (see OrderItemPart). */
  parts?: OrderItemPart[];
  /** The counter changed this deal's contents / price, or it is a custom deal. */
  changed?: boolean;
}

export interface OrderItem {
  productId: string;
  productName: string;
  variationId?: string;
  variationLabel?: string;
  unitPrice: number;
  qty: number;
  lineTotal: number;
  note?: string;
  /** What is inside a deal line (see OrderItemPart). */
  parts?: OrderItemPart[];
  /** The counter changed this deal's contents / price, or it is a custom deal. */
  changed?: boolean;
  /**
   * What ONE of this line takes from stock, copied from its stock recipe when
   * it was sold (see StockRecipe, withStockUse) — so a recipe edited later
   * never changes what this sale took or gives back. Only set when a recipe
   * applied; [] = takes nothing. Deal picks (choiceOf parts) are not in it:
   * they are still taken from the parts. Receipts and printing ignore it.
   */
  stockUse?: StockUseLine[];
  /**
   * The own recipes of this deal line's whole linked parts (and picks) when it
   * was sold — the same no-drift copy as stockUse, one per part product/size
   * whose recipe applied. A part not listed falls back to the recipes as of
   * the sale. Receipts and printing ignore it.
   */
  partStockUse?: PartStockUse[];
}

/** A deal part's own recipe as sold: the recipe's key (product, size or all sizes) and its per-part lines. */
export interface PartStockUse {
  productId: string;
  variationId?: string;
  lines: StockUseLine[];
}

/** One stock row a sold unit takes: an inventory row key (product + size) and how many. */
export interface StockUseLine {
  productId: string;
  variationId?: string;
  /** Whole units of the row (its own unit: pcs, bottle…), per ONE sold unit. */
  qty: number;
}

export interface Order {
  id: string;
  /**
   * Stable client-generated id used for idempotent POS sync.
   * Same as `id` for local-first checkouts; absent on legacy auto-id orders.
   */
  clientId?: string;
  branchId: string;
  /** Snapshot of branch name at order time (optional on older orders) */
  branchName?: string;
  orderNumber: number;
  /** Number printed on the receipt, kept when sync had to give the sale a new one. */
  printedOrderNumber?: number;
  orderType?: OrderType;
  /** Optional name entered at counter (dine-in / takeaway / pickup / delivery) */
  customerName?: string;
  /** Optional phone entered at counter */
  customerPhone?: string;
  /** The phone as a customer key ("03001234567", see phoneKey) — finds a customer's orders. */
  customerKey?: string;
  /** Delivery address — only for delivery orders */
  deliveryAddress?: string;
  /** Optional table number — dine-in only */
  tableNumber?: string;
  items: OrderItem[];
  subtotal: number;
  taxAmount?: number;
  /** Tax rate at checkout — lets amendments re-derive tax on the new subtotal */
  taxPercent?: number;
  deliveryCharges?: number;
  total: number;
  paymentMethod: PaymentMethod;
  status: OrderStatus;
  createdBy: string;
  createdByName: string;
  /** Email of cashier/owner who created the order (optional on older orders) */
  createdByEmail?: string;
  createdAt: string;
  /** Set when order is amended after checkout */
  updatedAt?: string;
  updatedBy?: string;
  updatedByName?: string;
  discountType?: DiscountType;
  discountValue?: number;
  discountAmount?: number;
  refundAmount?: number;
  refundReason?: string;
  refundedAt?: string;
  refundedBy?: string;
  refundedByName?: string;
  /** How many separate refunds were issued (partial refunds accumulate) */
  refundCount?: number;
  /** WhatsApp review requests sent to the customer (each send counts) */
  reviewSentCount?: number;
  /** Last review request — server time, by whom */
  reviewSentAt?: string;
  reviewSentByName?: string;
  /** Unique — shown on the order card */
  reviewSentByEmail?: string;
  /**
   * Each refund given — amount and when. refundAmount is the lifetime total and
   * refundedAt only the latest, so the cash drawer uses these to count a refund
   * on the day the cash left. Absent on orders refunded before it existed.
   */
  refunds?: OrderRefund[];
  /**
   * "pending" = the customer pays later (credit sale). Absent means paid, as
   * every order before this field existed. `paymentMethod` is then the method
   * the customer is expected to use; marking it paid sets the method used.
   */
  paymentStatus?: "pending";
  /**
   * ISO shop time the cashier marked a PENDING order paid (not the sync time).
   * Present and not pending = a credit sale paid later. Never set on create;
   * removed again when the owner sets the order back to pending.
   */
  paidAt?: string;
  paidBy?: string;
  paidByName?: string;
  /**
   * How many times a cancel was undone (order restored). Keeps each cancel's
   * stock give-back and each restore's take-again a separate, retry-safe step
   * (see restockKey). Absent = never restored.
   */
  restoredCount?: number;
  /** ISO shop time of the latest cancel (older cancelled orders: see updatedAt). */
  cancelledAt?: string;
  /**
   * Every cancel that was undone, in order: when that cancel was made and
   * when it was undone. The drawer counts each hand-back and each take-in at
   * its own time (the drawers may differ — drawerCash). Append-only.
   */
  restores?: OrderRestoreEntry[];
  /**
   * What the latest restore takes from stock (the cancelled order's items, or
   * nothing when it was fully refunded) — so a retry of that restore takes the
   * same, whatever the order became since (edited, refunded).
   */
  restoreTake?: { id: string; items: OrderItem[]; take: boolean };
  /**
   * Refunds undone by the owner (append-only): each puts the whole refunded
   * amount back (refundAmount → 0) — the refund money is in the drawer again
   * at `at`. `refunds` keeps the original refunds (when the cash left).
   */
  refundUndos?: OrderRefundUndo[];
}

export interface OrderRefundUndo {
  amount: number;
  /** ISO shop time of the undo. */
  at: string;
}

export interface OrderRestoreEntry {
  /** When the undone cancel was made. */
  cancelAt: string;
  /** When it was undone (the restore). */
  at: string;
}

export interface OrderRefund {
  amount: number;
  /** ISO time the refund was given. */
  at: string;
  /**
   * The sale "life" (restoredCount) it was given in — a retry of a full
   * refund gives the stock back under that life's key (restockKey).
   */
  life?: number;
}

/** 80mm roll prints 72mm wide, 58mm roll prints 48mm; "custom" uses receiptPrintWidthMm. */
export type ReceiptPaper = "80mm" | "58mm" | "custom";

/** Language of the WhatsApp review message. */
export type ReviewMessageLang = "both" | "en" | "ur";

export interface ShopSettings {
  shopName: string;
  phone: string;
  currency: string;
  slogan: string;
  /** Landing page eyebrow text (e.g. "Burgers · Wings · Fries · Wraps") */
  eyebrow: string;
  /** Uploaded logo URL for branding */
  logoUrl: string;
  /** Footer copyright name */
  copyrightName: string;
  /** Hero background slideshow image URLs */
  heroSlides: string[];
  /** WhatsApp number for the Order Now button */
  whatsappNumber: string;
  /** Google review link (g.page/r/…/review) — receipt QR + WhatsApp review message */
  googleReviewUrl: string;
  /** WhatsApp review message: Urdu + English, or one of them */
  reviewMessageLang: ReviewMessageLang;
  /** Online menu link in the WhatsApp review message; empty → not sent */
  menuUrl: string;
  /** Tax percentage (0 = no tax) */
  taxPercent: number;
  /** Fixed delivery charges (0 = free delivery) */
  deliveryCharges: number;
  /** POS software company name on receipt footer ("Software by …") */
  softwareCompanyName: string;
  /** POS software company phone on receipt footer */
  softwareCompanyPhone: string;
  /** Thermal roll in the counter printer — sets receipt width and type sizes. */
  receiptPaper: ReceiptPaper;
  /** Printable width in mm, used when receiptPaper is "custom" (e.g. 76). */
  receiptPrintWidthMm: number;
  /**
   * Shop day open time in Pakistan (`HH:mm`), e.g. `"12:00"`.
   * Orders from this time count toward that business date.
   */
  businessDayStart: string;
  /**
   * Shop day close time in Pakistan (`HH:mm`), e.g. `"04:00"`.
   * If on/before start, closes the next calendar morning.
   */
  businessDayEnd: string;
  /**
   * Customer website takes orders (Add → cart → Place order). Off → the site
   * is WhatsApp-only, as before. Missing on old docs = off.
   */
  onlineOrderingEnabled: boolean;
  /** Online orders accepted from (`HH:mm`, Pakistan). */
  onlineOrderFrom: string;
  /** Online orders accepted until (`HH:mm`, Pakistan; on/before `from` = next morning). */
  onlineOrderTo: string;
  /** Free delivery within this many km of the branch pin (straight line). */
  freeDeliveryKm: number;
  /**
   * Website anti-abuse (Admin → Landing). 0 = no limit. Orders from one
   * internet connection (IP) still waiting for the counter (not yet confirmed /
   * cancelled / Missed).
   */
  webOrderIpWaitingMax: number;
  /** Website orders from one internet connection in the last hour. 0 = no limit. */
  webOrderIpHourMax: number;
  /** Website orders for one phone number still waiting for the counter. 0 = no limit. */
  webOrderPhoneWaitingMax: number;
}

export const DEFAULT_SETTINGS: ShopSettings = {
  shopName: "Brovo Bites",
  phone: "",
  currency: "PKR",
  slogan: "Dip it. Bite it. Brovo it.",
  eyebrow: "Burgers · Wings · Fries · Wraps",
  logoUrl: "",
  copyrightName: "Brovo Bites",
  heroSlides: [],
  whatsappNumber: "",
  googleReviewUrl: "",
  reviewMessageLang: "both",
  menuUrl: "",
  taxPercent: 0,
  deliveryCharges: 0,
  softwareCompanyName: "Nexora",
  softwareCompanyPhone: "0307-5839836",
  receiptPaper: "80mm",
  receiptPrintWidthMm: 72,
  businessDayStart: "00:00",
  businessDayEnd: "23:59",
  onlineOrderingEnabled: false,
  onlineOrderFrom: "15:00",
  onlineOrderTo: "03:00",
  freeDeliveryKm: 2,
  webOrderIpWaitingMax: 4,
  webOrderIpHourMax: 12,
  webOrderPhoneWaitingMax: 2,
};

export const DEFAULT_BRANCH_ID = "main";

/* ── Expense tracking ── */

export type ExpenseCategory =
  | "rent"
  | "salaries"
  | "utilities"
  | "supplies"
  | "maintenance"
  | "transport"
  | "marketing"
  | "other";

export const EXPENSE_CATEGORIES: ExpenseCategory[] = [
  "rent",
  "salaries",
  "utilities",
  "supplies",
  "maintenance",
  "transport",
  "marketing",
  "other",
];

export interface Expense {
  id: string;
  branchId: string;
  category: ExpenseCategory;
  description: string;
  amount: number;
  date: string;
  /**
   * Paid with cash from the drawer (the till). false = paid another way (bank,
   * owner's own pocket): still an expense of the day, but not taken from the
   * drawer. Missing (every expense before this field) = from the drawer.
   */
  fromDrawer?: boolean;
  createdBy: string;
  createdByName: string;
  createdAt: string;
  updatedAt?: string;
  updatedBy?: string;
  updatedByName?: string;
}

/** Immutable audit trail: owner sees branch-wide; staff sees own actions only. */
export type ActivityEntityType = "expense" | "order" | "inventory";
export type ActivityAction = "create" | "update" | "delete" | "cancel";

export interface ActivityLog {
  id: string;
  branchId: string;
  entityType: ActivityEntityType;
  entityId: string;
  action: ActivityAction;
  summary: string;
  detail?: string;
  /** What the order / expense looked like before and after (newer logs only). */
  change?: ActivityChange;
  createdBy: string;
  createdByName: string;
  createdAt: string;
}

/** An order's bill as a log keeps it — enough to show "before → after". */
export interface ActivityOrderSnapshot {
  orderNumber: number;
  items: { name: string; qty: number; unitPrice: number; lineTotal: number }[];
  subtotal: number;
  discountAmount: number;
  /** "10%" for a percent discount; empty for a fixed one. */
  discountLabel?: string;
  taxAmount: number;
  deliveryCharges: number;
  total: number;
  paymentMethod: PaymentMethod;
  orderType?: OrderType;
  customerName?: string;
  customerPhone?: string;
  tableNumber?: string;
  deliveryAddress?: string;
  /** Refunded so far (before this change). */
  refundAmount?: number;
  createdAt?: string;
  /** "pending" when the customer had not paid yet; absent = paid (old logs too). */
  paymentStatus?: "pending";
}

export interface ActivityExpenseSnapshot {
  category: string;
  description: string;
  amount: number;
  date: string;
  /** Only when NOT paid from the drawer (missing = from the drawer, as on older logs). */
  fromDrawer?: false;
}

export type ActivityChange =
  | {
      kind: "order";
      /** The bill before the change (edit / cancel / refund / delete). */
      before?: ActivityOrderSnapshot;
      /** The bill after an edit. */
      after?: ActivityOrderSnapshot;
      refund?: { amount: number; reason?: string; totalRefunded: number };
      /** A payment-status change (mark paid / set back to pending) — not an edit. */
      payment?: { to: "paid" | "pending"; method: PaymentMethod; amount: number };
      /** A cancel undone: the order is a sale again (before = cancelled bill, after = restored). */
      restored?: boolean;
      /** The owner undid the order's refund(s): this much came back. */
      refundUndo?: { amount: number };
    }
  | {
      kind: "expense";
      before?: ActivityExpenseSnapshot;
      after?: ActivityExpenseSnapshot;
    };

/* ── Inventory / Stock ── */

export type StockUnit =
  | "pcs"
  | "bottle"
  | "can"
  | "pack"
  | "plate"
  | "kg"
  | "g"
  | "ltr"
  | "ml"
  | "dozen"
  | "box"
  | "bag";

export const STOCK_UNITS: StockUnit[] = ["pcs", "bottle", "can", "pack", "plate", "kg", "g", "ltr", "ml", "dozen", "box", "bag"];

export type StockMovementType = "purchase" | "sale" | "adjustment" | "waste" | "restock";

export interface InventoryItem {
  id: string;
  branchId: string;
  productId: string;
  productName: string;
  /** Set when one size of a sized item (Soft Drink · 1.5 Litre) is stocked on its own. */
  variationId?: string;
  variationLabel?: string;
  description?: string;
  currentStock: number;
  lowStockThreshold: number;
  unit: StockUnit;
  lastUpdated: string;
  /** When it was added to stock: sales made before that never move it. */
  createdAt?: string;
  /** Local write not on the server yet (offline). */
  pendingSync?: boolean;
}

export interface StockMovement {
  id: string;
  branchId: string;
  inventoryItemId: string;
  productId: string;
  productName: string;
  variationId?: string;
  movementType: StockMovementType;
  quantity: number;
  previousStock: number;
  newStock: number;
  /** Signed change to the stock (−2 for a sale of two). Older rows: newStock − previousStock. */
  delta?: number;
  notes: string;
  createdBy: string;
  createdByName: string;
  createdAt: string;
}

/**
 * One line of a stock recipe: an inventory row (the ROW's product / size, as
 * stockKey reads it) and the whole units one sold unit takes from it.
 */
export interface StockRecipeLine {
  productId: string;
  variationId?: string;
  /** The row's name when the recipe was saved (display only). */
  name: string;
  /** Integer ≥ 1, per ONE sold unit. */
  qty: number;
}

/**
 * "Stock use": what one sale of a menu item takes from stock, set once in
 * Inventory (collection `stockRecipes`, shared by every branch like the menu).
 * Keyed per sold unit — a simple item or a deal by productId, a sized item per
 * size (productId + variationId), or for all its sizes (productId alone). No
 * recipe = the automatic matching ("Auto"); `lines: []` = takes nothing.
 */
export interface StockRecipe {
  /** stockRecipeId(productId, variationId). */
  id: string;
  /** The SOLD item (simple item, one size of a sized item, or a deal). */
  productId: string;
  variationId?: string;
  productName: string;
  variationLabel?: string;
  lines: StockRecipeLine[];
  updatedAt: string;
  updatedBy: string;
  updatedByName: string;
}

/**
 * One counted row of a closing count. `expected` is the stock the screen
 * showed (this PC's waiting sales included); `diff = counted − (expected −
 * wasted)`: negative = short, positive = over.
 */
export interface StockCountLine {
  inventoryItemId: string;
  productId: string;
  variationId?: string;
  /** Row name (with size) when counted — display only. */
  name: string;
  unit: StockUnit;
  expected: number;
  /** Thrown away at the count (whole units ≥ 0) — written as a waste movement. */
  wasted: number;
  /** What was on the shelf (whole units ≥ 0). */
  counted: number;
  diff: number;
}

export interface StockCountTotals {
  /** Rows counted. */
  counted: number;
  /** Sum of the shortages, as a positive number. */
  short: number;
  over: number;
  wasted: number;
  /** Rows where the count matched. */
  matching: number;
}

/**
 * A closing count (collection `stockCounts`): staff count the real stock at
 * night; each difference was written as an adjustment movement (and waste as a
 * waste movement). Never edited after saving.
 */
export interface StockCount {
  /** stockCountId(branchId, date, countClientId). */
  id: string;
  branchId: string;
  /** Business date key (YYYY-MM-DD) of the day counted. */
  date: string;
  /** Made once per opened count form, so a retry lands on the same doc. */
  countClientId: string;
  /** Only the rows the person actually counted. */
  lines: StockCountLine[];
  totals: StockCountTotals;
  note?: string;
  /** Who wrote it (the signed-in person; an upload by someone else keeps the counter in actorUid). */
  createdBy: string;
  createdByName: string;
  /** The person who counted, when someone else uploaded it later. */
  actorUid?: string;
  /** Shop clock ISO when counted. */
  createdAt: string;
  /** Saved on this PC, not on the server yet (offline). */
  pendingSync?: boolean;
}

/* ── Discount ── */

export type DiscountType = "percent" | "fixed";

/* ── Cash Drawer ── */

export interface CashDrawerSession {
  id: string;
  branchId: string;
  date: string;
  openingBalance: number;
  closingCount: number | null;
  expectedCash: number | null;
  difference: number | null;
  status: "open" | "closed";
  openedBy: string;
  openedByName: string;
  openedAt: string;
  closedBy?: string;
  closedByName?: string;
  closedAt?: string;
  /** Closed automatically at business-day end (no physical count). */
  autoClosed?: boolean;
}

/* ── Staff Permissions ── */

export interface StaffPermissions {
  canAddExpenses: boolean;
  /** Delete own expenses (owner can always delete any). */
  canDeleteExpenses: boolean;
  canApplyDiscount: boolean;
  canEditOrders: boolean;
  canCancelOrders: boolean;
  canManageInventory: boolean;
}

export const DEFAULT_STAFF_PERMISSIONS: StaffPermissions = {
  canAddExpenses: true,
  canDeleteExpenses: true,
  canApplyDiscount: true,
  canEditOrders: true,
  canCancelOrders: true,
  canManageInventory: true,
};
