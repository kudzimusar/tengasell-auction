// money.ts — the finance core (MSCS 12-b): config, the fee engine (§G),
// the double-entry ledger writer, escrow lifecycle (hold → release →
// refund/cancel), seller balances and the integrity verifier.
//
// DESIGN LAWS
//   · All amounts are integer cents.
//   · Every movement = ONE balanced transaction (balanced_tx key) written as
//     ≥2 rows; debits == credits per balanced_tx. /admin/ledger?verify=1
//     proves it over the whole book (FIN-009).
//   · Idempotency: balanced_tx keys are deterministic per action
//     (ESC-<orderId>, REL-<orderId>, RFD-<refundId>, PYE/PYP/PYU/PYR-<payoutId>,
//     CNL-<orderId>, CBK-<chargebackId>, FEA-<n>, SHP-<orderId>) — replays
//     are no-ops.
//   · SEC-LR03 Task 2 — DURABLE, DATABASE-ENFORCED IDEMPOTENCY + ATOMICITY:
//     every financial state transition claims its op key in `finance_ops`
//     INSIDE the SAME SQLite transaction as its ledger legs, receipts,
//     credit notes and order_finance rows. The finance_ops PRIMARY KEY is
//     the arbiter, so concurrent duplicate events cannot double-fund,
//     double-release or leave a partial transaction behind — and a crash at
//     ANY fault-injection point (FINANCE_FAULT) rolls the whole transition
//     back to zero, from where a replay completes exactly once.
//   · Revenue recognition: FVF + VAT on fee are booked at ESCROW RELEASE,
//     not at payment (FIN-013 policy).
//   · ZERO-VALUE LEDGER TREATMENT (READINESS-01): a zero-value leg is a
//     no-op and is OMITTED — it is never an error and never a booked row
//     (ledger_entries CHECK(amount_cents > 0) enforces the same law at the
//     storage layer). A synthetic 0% VAT therefore books no VAT leg at all,
//     and the transaction stays balanced because omitted legs contribute 0
//     to both the debit and the credit side.
//   · VERSIONED COMMERCIAL POLICY (READINESS-01): the live `config` is the
//     editable working copy; every order stamps the immutable policy
//     version that governed its fee computation onto order_finance —
//     historical versions are preserved verbatim, and releases re-derive
//     their split from the GOVERNING version, not the current one.
//   · VERSIONED SHIPPING-RECIPIENT POLICY (SEC-LR03 Task 3, §4A): at
//     release, the shipping portion of the escrow is credited to the seller
//     ONLY when the order's governing policy version explicitly says
//     shipping_recipient = "seller". Under the default "platform_hold" the
//     shipping portion moves to shipping_liability:<orderId> and is tracked
//     separately until the responsible party and the disbursement
//     arrangement are established (ops/readiness/SHIPPING-POLICY.md). Never
//     is seller entitlement to shipping silently invented: absent field on
//     a legacy snapshot = the legacy policy in force at funding time
//     (documented grandfathering, see governingShippingRecipient).

import { all, get, insert, run, scalar, inTransaction } from "./db";
import { HttpError } from "./http";
import { nowIso, toIsoOut } from "./util";
import type { ShippingRecipient } from "./config";

// ── Fault injection (SEC-LR03 Task 2 — test-only, never set in production) ──
// FINANCE_FAULT=<point>  → the transition THROWS at that point (inside the
//                         transaction: the whole transition rolls back)
// FINANCE_FAULT=exit:<point> → the process DIES at that point (hard crash:
//                         the uncommitted transaction is rolled back by
//                         SQLite itself when the process dies)
// Both leave ZERO durable writes; a replay without the fault then completes
// the transition exactly once. Points:
//   fund:after-ledger        after the ESC ledger legs, before the receipt
//   fund:after-receipt       after the receipt row, before order_finance
//   fund:after-order-finance after order_finance, before the balance refresh
//   release:after-ledger    after the REL ledger legs, before the status flip
//   cancel:after-ledger     after the CNL ledger legs, before the status flip
//   refund:after-ledger     after the RFD ledger legs, before the credit note
//   refund:after-credit-note after the credit note, before the refund status
//   payout.approve:after-ledger    after the PYE legs, before the payout flip (admin.ts)
//   payout.pay:after-ledger        after the PYP legs, before the payout flip (admin.ts)
//   payout.unearmark:after-ledger  after the PYU legs, before the payout flip (admin.ts)
//   payout.return:after-ledger     after the PYR legs, before the payout flip (admin.ts)
//   chargeback:after-ledger        after the CBK legs, before the chargeback flip (admin.ts)
//   disburse:after-ledger          after the SHP legs, before the custody flip
export const FAULT_POINTS = [
  "fund:after-ledger",
  "fund:after-receipt",
  "fund:after-order-finance",
  "release:after-ledger",
  "cancel:after-ledger",
  "refund:after-ledger",
  "refund:after-credit-note",
  "payout.approve:after-ledger",
  "payout.pay:after-ledger",
  "payout.unearmark:after-ledger",
  "payout.return:after-ledger",
  "chargeback:after-ledger",
  "disburse:after-ledger",
] as const;

/** The fault injector (SEC-LR03 Task 2) — exported so the admin-surface
 *  transitions (routes/admin.ts) share the same injection discipline:
 *  every financial mutation in this service can be crashed at every
 *  write-boundary and must prove zero-durable-writes rollback. */
export function fault(point: string): void {
  const active = process.env.FINANCE_FAULT ?? "";
  if (!active) return;
  if (active === point) {
    throw new HttpError(500, `fault injection at ${point}`, "fault_injected");
  }
  if (active === `exit:${point}`) {
    console.error(`[finance] FINANCE_FAULT hard exit at ${point}`);
    process.exit(86);
  }
}

// ── Config ─────────────────────────────────────────────────────────────

export interface MoneyConfig {
  fee_pct: number;
  fee_cap: number; // USD
  featured_fee: number; // USD
  vat_pct: number;
  payout_min: number; // USD
  dual_approval_threshold: number; // USD
  escrow_days: number;
  currency: string;
  refund_auto_max: number; // USD
  /** §4A shipping custody — explicit versioned policy field (SEC-LR03 T3). */
  shipping_recipient?: ShippingRecipient;
}

export function getConfig(): MoneyConfig {
  const rows = all<{ key: string; value: string }>(`SELECT key, value FROM config`);
  const out: Record<string, unknown> = {};
  for (const r of rows) {
    try {
      out[r.key] = JSON.parse(r.value);
    } catch {
      /* skip junk */
    }
  }
  return out as unknown as MoneyConfig;
}

export function setConfigKey(key: string, value: number | string): void {
  const encoded = JSON.stringify(value);
  run(
    `INSERT INTO config(key, value) VALUES(?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    [key, encoded],
  );
}

// ── Durable, database-enforced idempotency (SEC-LR03 Task 2) ─────────────────────────────

/**
 * Claim one financial state transition. MUST be called inside the same
 * transaction as the writes it governs. Returns false when the op key is
 * already claimed — a concurrent duplicate or replay — in which case the
 * caller treats the whole transition as a no-op.
 */
export function claimOp(opKey: string, txType: string, orderRef?: string | null, payoutRef?: string | null): boolean {
  try {
    insert(
      `INSERT INTO finance_ops(op_key, tx_type, order_ref, payout_ref) VALUES(?, ?, ?, ?)`,
      [opKey, txType, orderRef ?? null, payoutRef ?? null],
    );
    return true;
  } catch (e: unknown) {
    const msg = String((e as Error)?.message ?? e);
    if (/UNIQUE constraint failed:\s*finance_ops\.op_key/.test(msg)) return false;
    throw e;
  }
}

// ── Versioned commercial policy (READINESS-01) ─────────────────────────────────

export interface PolicyVersionRow {
  version: number;
  snapshot: string;
  fee_pct: number;
  vat_pct: number;
  fee_cap_usd: number;
  effective_at: string;
  superseded_at: string | null;
  created_at: string;
}

/** Parse a policy snapshot JSON into a full MoneyConfig (defensive). */
function parseSnapshot(snapshot: string): MoneyConfig {
  const merged = { ...getConfig(), ...(JSON.parse(snapshot) as Record<string, unknown>) };
  return merged as unknown as MoneyConfig;
}

/** The version currently in force, or null when none has been recorded yet. */
export function activePolicyVersion(): PolicyVersionRow | null {
  return get<PolicyVersionRow>(
    `SELECT * FROM commercial_policy_versions WHERE superseded_at IS NULL ORDER BY version DESC LIMIT 1`,
  );
}

export function policyVersionById(version: number): PolicyVersionRow | null {
  return get<PolicyVersionRow>(
    `SELECT * FROM commercial_policy_versions WHERE version = ?`,
    [version],
  );
}

/** All preserved versions, oldest first (historical evidence). */
export function policyHistory(): PolicyVersionRow[] {
  return all<PolicyVersionRow>(
    `SELECT * FROM commercial_policy_versions ORDER BY version ASC`,
  );
}

/**
 * Record the config currently in force as an immutable policy version.
 * Idempotent: when the active version's snapshot already equals the live
 * config, nothing is written. When the live config has drifted (admin
 * edit at runtime), a NEW version row is appended and the predecessor is
 * stamped superseded_at — historical rows are never mutated further.
 */
export function ensurePolicyVersion(): PolicyVersionRow {
  const cfg = getConfig();
  const snapshot = JSON.stringify(cfg);
  const active = activePolicyVersion();
  if (active && active.snapshot === snapshot) return active;
  if (active && active.superseded_at == null) {
    run(`UPDATE commercial_policy_versions SET superseded_at = ? WHERE version = ?`, [
      nowIso(),
      active.version,
    ]);
  }
  return get<PolicyVersionRow>(
    `INSERT INTO commercial_policy_versions(snapshot, fee_pct, vat_pct, fee_cap_usd, effective_at)
     VALUES(?, ?, ?, ?, ?) RETURNING *`,
    [snapshot, Number(cfg.fee_pct), Number(cfg.vat_pct), Number(cfg.fee_cap), nowIso()],
  )!;
}

/**
 * The policy that governs one order: its stamped version when present,
 * otherwise the active version, otherwise the live config (legacy rows).
 */
export function governingPolicy(row: { policy_version: number | null }): PolicyVersionRow | null {
  if (row.policy_version != null) return policyVersionById(row.policy_version);
  return activePolicyVersion();
}

/**
 * The §4A shipping-recipient policy that governs one order's release.
 *
 * The field is part of the versioned commercial policy: an order funded
 * under a snapshot that says "seller" may be credited the shipping portion
 * at release; "platform_hold" moves it to shipping_liability:<orderId>.
 *
 * LEGACY GRANDFATHERING: snapshots recorded before SEC-LR03 Task 3 carry
 * no shipping_recipient field. The policy in force for those orders at
 * funding time credited the seller with shipping, and historical orders
 * keep their governing commercial policy — so an ABSENT field resolves to
 * "seller". This is documented reconciliation, not silent invention: fresh
 * stores seed "platform_hold" and every newly-recorded snapshot carries an
 * explicit value (ops/readiness/SHIPPING-POLICY.md).
 */
export function governingShippingRecipient(row: { policy_version: number | null }): ShippingRecipient {
  const governing = governingPolicy(row);
  if (governing == null) return "seller";
  try {
    const v = (JSON.parse(governing.snapshot) as Record<string, unknown>).shipping_recipient;
    if (v === "seller" || v === "platform_hold") return v;
  } catch {
    /* malformed snapshot → legacy treatment */
  }
  return "seller";
}

// ── Fee engine (COM-013/COM-014) ─────────────────────────────────────────

export function sellerAccount(username: string): string {
  return `seller_balance:${username.toLowerCase()}`;
}

/** §4A: the per-order custody account for separately-tracked shipping. */
export function shippingAccount(orderId: number): string {
  return `shipping_liability:${orderId}`;
}

export interface FeeBreakdown {
  feeCents: number;
  vatCents: number;
}

/** Final-value fee: fee_pct × item price, capped at fee_cap USD; VAT on fee. */
export function computeFees(itemPriceCents: number, cfg: MoneyConfig): FeeBreakdown {
  const capCents = toCents(cfg.fee_cap);
  const fee = Math.min(capCents, Math.round(itemPriceCents * cfg.fee_pct));
  return { feeCents: fee, vatCents: Math.round(fee * cfg.vat_pct) };
}

/** Featured listing fee (USD → cents) + VAT on it. */
export function computeFeaturedFees(cfg: MoneyConfig): FeeBreakdown {
  const fee = toCents(cfg.featured_fee);
  return { feeCents: fee, vatCents: Math.round(fee * cfg.vat_pct) };
}

function toCents(usd: number): number {
  return Math.round(usd * 100);
}

// ── Double-entry ledger writer ───────────────────────────────────────────

export interface LedgerLeg {
  account: string;
  direction: "debit" | "credit";
  amountCents: number;
  counterAccount?: string;
  memo?: string;
}

export interface LedgerTx {
  balancedTx: string;
  txType: string; // escrow.hold | escrow.release | escrow.refund | order.cancel | payout.earmark | payout.pay | payout.unearmark | payout.return | refund.clawback | chargeback.resolve | featured.fee | shipping.disburse
  orderRef?: string | null;
  payoutRef?: string | null;
  actor?: string | null;
  legs: LedgerLeg[];
}

/** True when a balanced transaction has already been posted. */
export function txExists(balancedTx: string): boolean {
  return !!get(`SELECT id FROM ledger_entries WHERE balanced_tx = ? LIMIT 1`, [balancedTx]);
}

/** Post one balanced transaction atomically. Fails when unbalanced.
 *  Zero-value legs are OMITTED (a no-op books nothing); the remaining legs
 *  must still balance. A transaction whose legs are all zero books no rows
 *  at all.
 *
 *  When called INSIDE an enclosing transaction (the SEC-LR03 atomic
 *  lifecycles) this nests as a savepoint — the legs commit with the outer
 *  transaction, never on their own. */
export function postTransaction(tx: LedgerTx): void {
  // READINESS-01 zero-value treatment: filter first, validate after.
  const legs = tx.legs.filter((leg) => Number(leg.amountCents) > 0);
  if (legs.length === 0) return; // nothing value-changing to book
  if (legs.length < 2) {
    throw new HttpError(500, `ledger tx ${tx.balancedTx} needs ≥2 non-zero legs`, "unbalanced");
  }
  let debits = 0;
  let credits = 0;
  for (const leg of legs) {
    if (!Number.isInteger(leg.amountCents) || leg.amountCents <= 0) {
      throw new HttpError(500, `ledger tx ${tx.balancedTx} has an invalid leg amount`, "unbalanced");
    }
    if (leg.direction === "debit") debits += leg.amountCents;
    else credits += leg.amountCents;
  }
  if (debits !== credits) {
    throw new HttpError(
      500,
      `ledger tx ${tx.balancedTx} unbalanced (debits ${debits} ≠ credits ${credits})`,
      "unbalanced",
    );
  }
  inTransaction(() => {
    for (const leg of legs) {
      insert(
        `INSERT INTO ledger_entries(ts, order_ref, payout_ref, tx_type, account, direction, amount_cents, counter_account, memo, actor, balanced_tx)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          nowIso(),
          tx.orderRef ?? null,
          tx.payoutRef ?? null,
          tx.txType,
          leg.account,
          leg.direction,
          leg.amountCents,
          leg.counterAccount ?? null,
          leg.memo ?? null,
          tx.actor ?? null,
          tx.balancedTx,
        ],
      );
    }
  });
}

// ── Account balances (derived from the ledger) ───────────────────────────

/** Net signed balance (credits − debits) of one account, in cents. */
export function accountBalance(account: string): number {
  const row = get<{ net: number | null }>(
    `SELECT SUM(CASE WHEN direction='credit' THEN amount_cents ELSE -amount_cents END) AS net
     FROM ledger_entries WHERE account = ?`,
    [account],
  );
  return Math.round(Number(row?.net ?? 0));
}

/** Escrow currently held on behalf of one seller (order_finance holding rows). */
export function escrowPendingFor(username: string): number {
  const row = get<{ n: number | null }>(
    `SELECT SUM(escrow_cents) AS n FROM order_finance WHERE seller = ? AND status IN('holding','partial')`,
    [username],
  );
  return Math.round(Number(row?.n ?? 0));
}

/** Amounts earmarked in approved-but-unpaid payouts for one seller. */
export function withheldFor(username: string): number {
  const row = get<{ n: number | null }>(
    `SELECT SUM(amount_cents) AS n FROM payouts WHERE username = ? AND status = 'approved'`,
    [username],
  );
  return Math.round(Number(row?.n ?? 0));
}

/** Recompute the cached seller_balances row from the ledger. */
export function refreshSellerBalance(username: string): void {
  const u = username.toLowerCase();
  run(
    `INSERT INTO seller_balances(username, available_cents, pending_cents, withheld_cents, updated_at)
     VALUES(?, ?, ?, ?, ?)
     ON CONFLICT(username) DO UPDATE SET
       available_cents = excluded.available_cents,
       pending_cents = excluded.pending_cents,
       withheld_cents = excluded.withheld_cents,
       updated_at = excluded.updated_at`,
    [u, accountBalance(sellerAccount(u)), escrowPendingFor(u), withheldFor(u), nowIso()],
  );
}

function refreshAllSellerBalances(): void {
  const rows = all<{ username: string }>(`SELECT DISTINCT username FROM (
    SELECT seller AS username FROM order_finance
    UNION SELECT username FROM payouts
    UNION SELECT LOWER(actor) AS username FROM ledger_entries WHERE account LIKE 'seller_balance:%'
  )`);
  for (const r of rows) refreshSellerBalance(r.username);
}

// ── Escrow lifecycle ───────────────────────────────────────────────────────

export interface OrderFinanceRow {
  order_id: number;
  buyer: string;
  seller: string;
  item_price_cents: number;
  shipping_cents: number;
  escrow_cents: number;
  fee_cents: number;
  vat_cents: number;
  net_to_seller_cents: number;
  refunded_cents: number;
  status: "holding" | "released" | "refunded" | "partial";
  dispute_window_ends: string | null;
  released_at: string | null;
  created_at: string;
  updated_at: string | null;
  /** READINESS-01: the immutable commercial policy version governing this order. */
  policy_version: number | null;
  /** SEC-LR03 Task 3: shipping cents held separately under §4A custody. */
  shipping_held_cents: number;
}

export function orderFinanceById(orderId: number): OrderFinanceRow | null {
  return get<OrderFinanceRow>(`SELECT * FROM order_finance WHERE order_id = ?`, [orderId]);
}

export function orderFinanceOut(r: OrderFinanceRow): Record<string, unknown> {
  return {
    orderId: r.order_id,
    buyer: r.buyer,
    seller: r.seller,
    itemPriceCents: r.item_price_cents,
    shippingCents: r.shipping_cents,
    escrowCents: r.escrow_cents,
    feeCents: r.fee_cents,
    vatCents: r.vat_cents,
    netToSellerCents: r.net_to_seller_cents,
    refundedCents: r.refunded_cents,
    status: r.status,
    policyVersion: r.policy_version,
    shippingHeldCents: r.shipping_held_cents ?? 0,
    disputeWindowEnds: toIsoOut(r.dispute_window_ends),
    releasedAt: toIsoOut(r.released_at),
    createdAt: toIsoOut(r.created_at),
  };
}

/**
 * order.paid — buyer paid item + shipping into escrow (COM-015/COM-016/FIN-008).
 * Posts: debit bank / credit escrow_liability. Idempotent per order.
 *
 * SEC-LR03 Task 2: ONE atomic transaction covers the op claim, the policy
 * pin, the ledger legs, the receipt and the order_finance row. Every fault
 * point inside rolls the WHOLE funding back to zero; a replay completes it
 * exactly once. The finance_ops PRIMARY KEY arbitrates concurrent duplicates
 * (double-funding is impossible).
 */
export function fundEscrow(input: {
  orderId: number;
  buyer: string;
  seller: string;
  itemPriceCents: number;
  shippingCents: number;
  /**
   * What the buyer was actually charged, in cents. When supplied it is
   * authoritative: escrow may only ever hold the collection, and a mismatch
   * is refused rather than silently booked (the US$33/US$41 defect).
   */
  collectedCents?: number;
  method?: string;
  reference?: string;
  paidAt?: string | null;
  actor?: string;
}): { created: boolean } {
  const opKey = `ESC-${input.orderId}`;
  // Fast-path no-op check (outside the transaction). The final arbiter is
  // the finance_ops claim inside the transaction.
  if (txExists(opKey) || orderFinanceById(input.orderId)) return { created: false };
  const cfg = getConfig();
  const gross = input.itemPriceCents + input.shippingCents;
  if (input.collectedCents != null && input.collectedCents !== gross) {
    throw new HttpError(
      409,
      `escrow amount does not match the collection (collected ${input.collectedCents}c, escrow ${gross}c)`,
      "amount_mismatch",
    );
  }
  if (gross <= 0) throw new HttpError(400, "order amount must be > 0", "bad_amount");

  return inTransaction(() => {
    if (!claimOp(opKey, "escrow.hold", String(input.orderId))) return { created: false };
    if (txExists(opKey) || orderFinanceById(input.orderId)) return { created: false };
    // READINESS-01: pin the immutable commercial policy version that governs
    // this order's fee computation BEFORE the amounts are derived from it.
    const policy = ensurePolicyVersion();
    const fees = computeFees(input.itemPriceCents, cfg);
    const net = gross - fees.feeCents - fees.vatCents;
    const paidAt = input.paidAt ?? nowIso();

    postTransaction({
      balancedTx: opKey,
      txType: "escrow.hold",
      orderRef: String(input.orderId),
      actor: input.actor ?? `buyer:${input.buyer}`,
      legs: [
        {
          account: "bank",
          direction: "debit",
          amountCents: gross,
          counterAccount: "escrow_liability",
          memo: `Buyer payment for order #${input.orderId} (item ${input.itemPriceCents}c + shipping ${input.shippingCents}c)`,
        },
        {
          account: "escrow_liability",
          direction: "credit",
          amountCents: gross,
          counterAccount: "bank",
          memo: `Escrow held for order #${input.orderId} — seller ${input.seller}`,
        },
      ],
    });
    fault("fund:after-ledger");

    insert(
      `INSERT INTO receipts(order_id, buyer, amount_cents, method, paid_at, payload)
       VALUES(?, ?, ?, ?, ?, ?)
       ON CONFLICT(order_id) DO NOTHING`,
      [
        input.orderId,
        input.buyer,
        gross,
        input.method ?? null,
        paidAt,
        JSON.stringify({
          reference: input.reference ?? null,
          seller: input.seller,
          itemPriceCents: input.itemPriceCents,
          shippingCents: input.shippingCents,
          grossCents: gross,
        }),
      ],
    );
    fault("fund:after-receipt");

    insert(
      `INSERT INTO order_finance(order_id, buyer, seller, item_price_cents, shipping_cents, escrow_cents, fee_cents, vat_cents, net_to_seller_cents, status, created_at, policy_version)
       VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, 'holding', ?, ?)`,
      [
        input.orderId,
        input.buyer,
        input.seller,
        input.itemPriceCents,
        input.shippingCents,
        gross,
        fees.feeCents,
        fees.vatCents,
        net,
        nowIso(),
        policy.version,
      ],
    );
    fault("fund:after-order-finance");

    refreshSellerBalance(input.seller);
    return { created: true };
  });
}

/** order.delivered — open the dispute window (default escrow_days). */
export function startDisputeWindow(orderId: number, deliveredAt?: string | null): boolean {
  const row = orderFinanceById(orderId);
  if (!row || row.status !== "holding" || row.dispute_window_ends) return false;
  const cfg = getConfig();
  const base = deliveredAt ? Date.parse(deliveredAt) : Date.now();
  const ends = new Date(base + cfg.escrow_days * 86_400_000).toISOString();
  run(`UPDATE order_finance SET dispute_window_ends = ?, updated_at = ? WHERE order_id = ?`, [
    ends,
    nowIso(),
    orderId,
  ]);
  return true;
}

/**
 * Escrow release (COM-015/FIN-008/FIN-013): after delivery + the dispute
 * window elapses with no open dispute, credit the seller net of the FVF and
 * the VAT on the fee, and book platform revenue + VAT liability.
 *
 * SEC-LR03 Task 3 (§4A): the split is derived from the GOVERNING policy
 * version — the immutable snapshot stamped on this order at funding time —
 * never from the live config, so a mid-flight policy change cannot reprice
 * an already-funded order (historical policy preservation). When the
 * governing version says shipping_recipient = "seller" the seller is
 * credited item − fee − VAT + shipping; under the §4A default
 * "platform_hold" the shipping portion is booked to
 * shipping_liability:<orderId> and tracked separately.
 *
 * SEC-LR03 Task 2: ledger legs + the order_finance status flip + the
 * balance refresh are ONE atomic transaction claimed in finance_ops — a
 * crash cannot leave a released ledger with a holding row (or vice versa),
 * and concurrent duplicate release events cannot double-release.
 */
export function releaseEscrow(orderId: number, actor = "system:sweep"): boolean {
  const opKey = `REL-${orderId}`;
  if (txExists(opKey)) return false;
  const pre = orderFinanceById(orderId);
  if (!pre || pre.status !== "holding" || pre.escrow_cents <= 0) return false;

  return inTransaction(() => {
    if (!claimOp(opKey, "escrow.release", String(orderId))) return false;
    if (txExists(opKey)) return false;
    const row = orderFinanceById(orderId)!;
    if (row.status !== "holding" || row.escrow_cents <= 0) return false;

    const originalGross = row.escrow_cents + row.refunded_cents;
    // Partial pre-release refunds shrink the fee proportionally (documented policy).
    const fee =
      row.refunded_cents > 0
        ? Math.round(row.fee_cents * (row.escrow_cents / originalGross))
        : row.fee_cents;
    const governing = governingPolicy(row);
    const snap = governing != null ? parseSnapshot(governing.snapshot) : getConfig();
    const vatPct =
      governing != null ? Number(snap.vat_pct) : Number(getConfig().vat_pct);
    const vat = Math.round(fee * vatPct);

    // SEC-LR03 Task 3 — the versioned §4A shipping-recipient policy. The
    // shipping portion of the remaining escrow follows the governing
    // snapshot; under platform_hold it is held in custody, never credited.
    const recipient = governingShippingRecipient(row);
    const shippingPortion =
      row.refunded_cents > 0
        ? Math.round(row.shipping_cents * (row.escrow_cents / originalGross))
        : row.shipping_cents;
    const shippingHeld =
      recipient === "platform_hold"
        ? Math.max(0, Math.min(shippingPortion, row.escrow_cents - fee - vat))
        : 0;
    const net = row.escrow_cents - fee - vat - shippingHeld;

    postTransaction({
      balancedTx: opKey,
      txType: "escrow.release",
      orderRef: String(orderId),
      actor,
      legs: [
        {
          account: "escrow_liability",
          direction: "debit",
          amountCents: row.escrow_cents,
          counterAccount: sellerAccount(row.seller),
          memo: `Escrow released for order #${orderId}`,
        },
        {
          account: sellerAccount(row.seller),
          direction: "credit",
          amountCents: net,
          counterAccount: "escrow_liability",
          memo: `Net proceeds for order #${orderId} (after FVF ${fee}c + VAT ${vat}c${shippingHeld > 0 ? `, shipping ${shippingHeld}c held under §4A` : ""})`,
        },
        {
          account: "platform_revenue",
          direction: "credit",
          amountCents: fee,
          counterAccount: "escrow_liability",
          memo: `Final-value fee revenue for order #${orderId}`,
        },
        {
          account: "vat_liability",
          direction: "credit",
          amountCents: vat,
          counterAccount: "escrow_liability",
          memo: `VAT (${(vatPct * 100).toFixed(0)}%) on FVF for order #${orderId} — policy v${governing?.version ?? "live"}`,
        },
        ...(shippingHeld > 0
          ? [
              {
                account: shippingAccount(orderId),
                direction: "credit" as const,
                amountCents: shippingHeld,
                counterAccount: "escrow_liability",
                memo: `Shipping ${shippingHeld}c for order #${orderId} tracked separately (§4A) — policy v${governing?.version ?? "live"} recipient=${recipient}, disbursement pending`,
              },
            ]
          : []),
      ],
    });
    fault("release:after-ledger");

    run(
      `UPDATE order_finance
       SET status = 'released', fee_cents = ?, vat_cents = ?, net_to_seller_cents = ?, shipping_held_cents = ?, released_at = ?, updated_at = ?
       WHERE order_id = ?`,
      [fee, vat, net, shippingHeld, nowIso(), nowIso(), orderId],
    );
    refreshSellerBalance(row.seller);
    return true;
  });
}

/**
 * order.cancelled while escrow is still holding — reverse the escrow to the
 * buyer (COM-010 pre-payment-SLAs / admin cancels). Idempotent per order.
 *
 * SEC-LR03 Task 2: single atomic transaction (claim + legs + status flip).
 */
export function cancelEscrow(orderId: number, actor = "system:engine", reason?: string): boolean {
  const opKey = `CNL-${orderId}`;
  if (txExists(opKey)) return false;
  const pre = orderFinanceById(orderId);
  if (!pre || pre.status !== "holding" || pre.escrow_cents <= 0) return false;

  return inTransaction(() => {
    if (!claimOp(opKey, "order.cancel", String(orderId))) return false;
    if (txExists(opKey)) return false;
    const row = orderFinanceById(orderId)!;
    if (row.status !== "holding" || row.escrow_cents <= 0) return false;
    postTransaction({
      balancedTx: opKey,
      txType: "order.cancel",
      orderRef: String(orderId),
      actor,
      legs: [
        {
          account: "escrow_liability",
          direction: "debit",
          amountCents: row.escrow_cents,
          counterAccount: "bank",
          memo: `Escrow reversed on cancel for order #${orderId}`,
        },
        {
          account: "bank",
          direction: "credit",
          amountCents: row.escrow_cents,
          counterAccount: "escrow_liability",
          memo: `Refund to buyer ${row.buyer} for cancelled order #${orderId}${reason ? ` (${reason})` : ""}`,
        },
      ],
    });
    fault("cancel:after-ledger");
    run(`UPDATE order_finance SET status = 'refunded', updated_at = ? WHERE order_id = ?`, [
      nowIso(),
      orderId,
    ]);
    refreshSellerBalance(row.seller);
    return true;
  });
}

// ── Refunds (COM-010/COM-011/FIN-005/FIN-011) ────────────────────────────

export interface RefundRow {
  id: number;
  order_id: number;
  amount_cents: number;
  kind: "full" | "partial";
  reason_code: string;
  reason_note: string | null;
  status: "pending_approval" | "approved" | "processed" | "rejected";
  requested_by: string | null;
  approved_by: string | null;
  approved_at: string | null;
  dual_approval: number;
  credit_note_id: number | null;
  created_at: string;
}

const REASON_CODES = new Set([
  "item_not_received",
  "not_as_described",
  "damaged",
  "seller_cancelled",
  "goodwill",
]);

export function isReasonCode(code: string): boolean {
  return REASON_CODES.has(code);
}

export function refundById(id: number): RefundRow {
  const row = get<RefundRow>(`SELECT * FROM refunds WHERE id = ?`, [id]);
  if (!row) throw new HttpError(404, "refund not found", "not_found");
  return row;
}

export function nextDocNumber(prefix: string, table: "invoices" | "credit_notes"): string {
  const year = new Date().getUTCFullYear();
  const n = scalar(`SELECT COUNT(*) AS n FROM ${table} WHERE number LIKE ?`, [`${prefix}%`]);
  return `${prefix}${year}-${String(n + 1).padStart(4, "0")}`;
}

function issueCreditNote(refundId: number, orderId: number, amountCents: number, vatCents: number): number {
  const number = nextDocNumber("TGS-CN-", "credit_notes");
  return insert(
    `INSERT INTO credit_notes(number, refund_ref, order_id, amount_cents, vat_cents) VALUES(?, ?, ?, ?, ?)`,
    [number, `RFD-${refundId}`, orderId, amountCents, vatCents],
  );
}

/**
 * Process an APPROVED refund — the money engine behind COM-010/COM-011.
 *   · Pre-release (escrow holding): reverse escrow → buyer (bank credit).
 *   · Post-release: claw back the seller share from seller_balance (floored
 *     at 0 — shortfalls hit refund_expense), drain any §4A-held shipping
 *     from shipping_liability:<orderId> first, and reverse the proportional
 *     fee + VAT-on-fee (revenue reversal).
 *
 * Both paths post ONE balanced transaction RFD-<refundId> and issue a
 * credit note (FIN-005).
 *
 * SEC-LR03 Task 2: ledger legs + credit note + refund status + order_finance
 * updates are ONE atomic transaction claimed in finance_ops.
 */
export function processRefund(refund: RefundRow, approvedBy: string): void {
  if (refund.status === "processed") return; // idempotent
  const balancedTx = `RFD-${refund.id}`;
  if (txExists(balancedTx)) return;
  const row = orderFinanceById(refund.order_id);
  if (!row) throw new HttpError(400, "order is not in the finance system", "no_order_finance");

  const amount = refund.amount_cents;
  const gross = row.item_price_cents + row.shipping_cents;
  if (amount <= 0) throw new HttpError(400, "refund amount must be > 0", "bad_amount");

  inTransaction(() => {
    if (!claimOp(balancedTx, "escrow.refund", String(refund.order_id))) return;
    if (txExists(balancedTx)) return;
    const fresh = orderFinanceById(refund.order_id)!;

    let vatReversal = 0;
    if (fresh.status === "holding" || fresh.status === "partial") {
      if (amount > fresh.escrow_cents) {
        throw new HttpError(400, `refund exceeds the ${fresh.escrow_cents}c still in escrow`, "over_refund");
      }
      postTransaction({
        balancedTx,
        txType: "escrow.refund",
        orderRef: String(fresh.order_id),
        actor: `admin:${approvedBy}`,
        legs: [
          {
            account: "escrow_liability",
            direction: "debit",
            amountCents: amount,
            counterAccount: "bank",
            memo: `Refund to buyer ${fresh.buyer} for order #${fresh.order_id} (${refund.reason_code})`,
          },
          {
            account: "bank",
            direction: "credit",
            amountCents: amount,
            counterAccount: "escrow_liability",
            memo: `Refund paid out for order #${fresh.order_id} — refund RFD-${refund.id}`,
          },
        ],
      });
      fault("refund:after-ledger");
      const remaining = fresh.escrow_cents - amount;
      run(
        `UPDATE order_finance SET escrow_cents = ?, refunded_cents = refunded_cents + ?, status = ?, updated_at = ? WHERE order_id = ?`,
        [remaining, amount, remaining === 0 ? "refunded" : "partial", nowIso(), fresh.order_id],
      );
    } else if (fresh.status === "released") {
      if (amount > gross - fresh.refunded_cents) {
        throw new HttpError(400, "refund exceeds the order amount", "over_refund");
      }
      // proportional fee + VAT reversal
      const feeReversal = Math.round((fresh.fee_cents * amount) / gross);
      vatReversal = Math.round((fresh.vat_cents * amount) / gross);
      // SEC-LR03 Task 3 — the §4A-held shipping refunds from custody first;
      // the seller never owed that money, so it is not clawed back from them.
      const shippingHeld = fresh.shipping_held_cents ?? 0;
      const fromShipping = Math.min(Math.max(0, shippingHeld), amount);
      const sellerShare = Math.max(0, amount - feeReversal - vatReversal - fromShipping);
      const available = accountBalance(sellerAccount(fresh.seller));
      const clampedShare = Math.min(sellerShare, available);
      const shortfall = sellerShare - clampedShare;
      const legs: LedgerLeg[] = [];
      if (fromShipping > 0) {
        legs.push({
          account: shippingAccount(fresh.order_id),
          direction: "debit",
          amountCents: fromShipping,
          counterAccount: "bank",
          memo: `§4A-held shipping refunded to buyer for order #${fresh.order_id} — refund RFD-${refund.id}`,
        });
      }
      legs.push(
        {
          account: sellerAccount(fresh.seller),
          direction: "debit",
          amountCents: clampedShare,
          counterAccount: "bank",
          memo: `Refund clawback from seller ${fresh.seller} for order #${fresh.order_id}`,
        },
        {
          account: "platform_revenue",
          direction: "debit",
          amountCents: feeReversal,
          counterAccount: "escrow_liability",
          memo: `Proportional FVF reversal for order #${fresh.order_id}`,
        },
        {
          account: "vat_liability",
          direction: "debit",
          amountCents: vatReversal,
          counterAccount: "platform_revenue",
          memo: `VAT-on-fee reversal for order #${fresh.order_id}`,
        },
      );
      if (shortfall > 0) {
        legs.push({
          account: "refund_expense",
          direction: "debit",
          amountCents: shortfall,
          counterAccount: "bank",
          memo: `Seller balance shortfall absorbed by platform for order #${fresh.order_id}`,
        });
      }
      legs.push({
        account: "bank",
        direction: "credit",
        amountCents: amount,
        counterAccount: sellerAccount(fresh.seller),
        memo: `Refund paid to buyer ${fresh.buyer} for order #${fresh.order_id} — refund RFD-${refund.id}`,
      });
      postTransaction({
        balancedTx,
        txType: "refund.clawback",
        orderRef: String(fresh.order_id),
        actor: `admin:${approvedBy}`,
        legs,
      });
      fault("refund:after-ledger");
      const remaining = gross - fresh.refunded_cents - amount;
      run(
        `UPDATE order_finance SET refunded_cents = refunded_cents + ?, shipping_held_cents = ?, status = ?, updated_at = ? WHERE order_id = ?`,
        [
          amount,
          Math.max(0, shippingHeld - fromShipping),
          remaining === 0 ? "refunded" : "partial",
          nowIso(),
          fresh.order_id,
        ],
      );
    } else {
      throw new HttpError(400, `order #${fresh.order_id} is already fully refunded`, "already_refunded");
    }

    const cnId = issueCreditNote(refund.id, fresh.order_id, amount, vatReversal);
    fault("refund:after-credit-note");
    run(`UPDATE refunds SET status = 'processed', approved_by = ?, approved_at = ?, credit_note_id = ? WHERE id = ?`, [
      approvedBy,
      nowIso(),
      cnId,
      refund.id,
    ]);
    refreshSellerBalance(fresh.seller);
  });
}

// ── Featured listing fee (COM-013: featured US$2 + VAT) ────────────────

/** SEC-LR03 Task 2: atomic claim + legs + balance refresh. */
export function chargeFeaturedFee(username: string, auctionRef: string, balancedTx: string): boolean {
  if (txExists(balancedTx)) return false;
  return inTransaction(() => {
    if (!claimOp(balancedTx, "featured.fee")) return false;
    if (txExists(balancedTx)) return false;
    const cfg = getConfig();
    const { feeCents, vatCents } = computeFeaturedFees(cfg);
    postTransaction({
      balancedTx,
      txType: "featured.fee",
      actor: username.toLowerCase(),
      legs: [
        {
          account: sellerAccount(username),
          direction: "debit",
          amountCents: feeCents + vatCents,
          counterAccount: "platform_revenue",
          memo: `Featured listing fee for ${auctionRef} (fee ${feeCents}c + VAT ${vatCents}c)`,
        },
        {
          account: "platform_revenue",
          direction: "credit",
          amountCents: feeCents,
          counterAccount: sellerAccount(username),
          memo: `Featured listing fee revenue — ${auctionRef}`,
        },
        {
          account: "vat_liability",
          direction: "credit",
          amountCents: vatCents,
          counterAccount: sellerAccount(username),
          memo: `VAT on featured listing fee — ${auctionRef}`,
        },
      ],
    });
    refreshSellerBalance(username);
    return true;
  });
}

// ── §4A shipping disbursement (SEC-LR03 Task 3) ────────────────────────

/**
 * Disburse the separately-tracked shipping held for one order to the
 * seller. §4A requires an EXPLICIT, versioned shipping-recipient policy
 * before any real shipping money moves to a party: the disbursement is
 * refused unless the ACTIVE policy version records shipping_recipient =
 * "seller" (the owner's recorded determination). The movement itself is one
 * balanced transaction SHP-<orderId>, atomically claimed in finance_ops.
 */
export function disburseShippingToSeller(orderId: number, actor: string): { disbursedCents: number } {
  const opKey = `SHP-${orderId}`;
  const row = orderFinanceById(orderId);
  if (!row) throw new HttpError(400, "order is not in the finance system", "no_order_finance");
  const held = row.shipping_held_cents ?? 0;
  if (held <= 0) {
    // distinguish a replay (already disbursed, claimed in finance_ops) from
    // an order that never held shipping under §4A at all
    if (get(`SELECT op_key FROM finance_ops WHERE op_key = ? LIMIT 1`, [opKey])) {
      throw new HttpError(409, "shipping for this order was already disbursed", "already_disbursed");
    }
    throw new HttpError(409, "no shipping is held under §4A for this order", "nothing_held");
  }
  const active = activePolicyVersion();
  let entitled = false;
  if (active != null) {
    try {
      entitled = (JSON.parse(active.snapshot) as Record<string, unknown>).shipping_recipient === "seller";
    } catch {
      entitled = false;
    }
  }
  if (!entitled) {
    throw new HttpError(
      409,
      "shipping disbursement requires an active policy version with shipping_recipient=seller (§4A)",
      "shipping_policy_required",
    );
  }

  return inTransaction(() => {
    if (!claimOp(opKey, "shipping.disburse", String(orderId))) {
      throw new HttpError(409, "shipping for this order was already disbursed", "already_disbursed");
    }
    const fresh = orderFinanceById(orderId)!;
    const amount = fresh.shipping_held_cents ?? 0;
    if (amount <= 0) throw new HttpError(409, "no shipping is held under §4A for this order", "nothing_held");
    postTransaction({
      balancedTx: opKey,
      txType: "shipping.disburse",
      orderRef: String(orderId),
      actor: `admin:${actor}`,
      legs: [
        {
          account: shippingAccount(orderId),
          direction: "debit",
          amountCents: amount,
          counterAccount: sellerAccount(fresh.seller),
          memo: `§4A shipping disbursement for order #${orderId} — policy v${active?.version} (shipping_recipient=seller)`,
        },
        {
          account: sellerAccount(fresh.seller),
          direction: "credit",
          amountCents: amount,
          counterAccount: shippingAccount(orderId),
          memo: `Shipping proceeds for order #${orderId} — disbursed under the explicit versioned §4A policy`,
        },
      ],
    });
    fault("disburse:after-ledger");
    run(
      `UPDATE order_finance SET shipping_held_cents = 0, net_to_seller_cents = net_to_seller_cents + ?, updated_at = ? WHERE order_id = ?`,
      [amount, nowIso(), orderId],
    );
    refreshSellerBalance(fresh.seller);
    return { disbursedCents: amount };
  });
}

// ── Integrity verifier (FIN-009) ───────────────────────────────────────

export function verifyLedger(): { ok: boolean; transactions: number; failures: { balancedTx: string; delta: number }[] } {
  const rows = all<{ balanced_tx: string; delta: number }>(
    `SELECT balanced_tx,
            SUM(CASE WHEN direction='debit' THEN amount_cents ELSE -amount_cents END) AS delta
     FROM ledger_entries GROUP BY balanced_tx`,
  );
  const failures = rows
    .filter((r) => Math.round(Number(r.delta)) !== 0)
    .map((r) => ({ balancedTx: r.balanced_tx, delta: Math.round(Number(r.delta)) }));
  return { ok: failures.length === 0, transactions: rows.length, failures };
}

// ── Stats (EXE-002/FIN-019) ──────────────────────────────────────────

export function financeStats(): Record<string, unknown> {
  const cfg = getConfig();
  const escrowHolding = scalar(
    `SELECT COALESCE(SUM(escrow_cents),0) AS n FROM order_finance WHERE status IN('holding','partial')`,
  );
  const revenue30d = scalar(
    `SELECT COALESCE(SUM(amount_cents),0) AS n FROM ledger_entries
     WHERE account='platform_revenue' AND direction='credit' AND ts >= datetime('now','-30 days')`,
  );
  const revenue30dDebits = scalar(
    `SELECT COALESCE(SUM(amount_cents),0) AS n FROM ledger_entries
     WHERE account='platform_revenue' AND direction='debit' AND ts >= datetime('now','-30 days')`,
  );
  const vatDue = accountBalance("vat_liability");
  const payoutsPending = scalar(
    `SELECT COALESCE(SUM(amount_cents),0) AS n FROM payouts WHERE status IN('requested','approved')`,
  );
  const payoutsPendingCount = scalar(`SELECT COUNT(*) AS n FROM payouts WHERE status IN('requested','approved')`);
  const refunds30d = scalar(
    `SELECT COALESCE(SUM(amount_cents),0) AS n FROM refunds WHERE status='processed' AND created_at >= datetime('now','-30 days')`,
  );
  const bank = accountBalance("bank");
  const escrow = accountBalance("escrow_liability");
  const payable = accountBalance("payout_payable");
  refreshAllSellerBalances();
  const owed = scalar(`SELECT COALESCE(SUM(available_cents),0) AS n FROM seller_balances`);
  const shippingHeld = scalar(
    `SELECT COALESCE(SUM(shipping_held_cents),0) AS n FROM order_finance`,
  );
  return {
    currency: cfg.currency,
    escrowHoldingCents: escrowHolding,
    revenue30dCents: revenue30d - revenue30dDebits,
    vatDueCents: vatDue,
    payoutsPendingCents: payoutsPending,
    payoutsPendingCount,
    refunds30dCents: refunds30d,
    bankCents: bank,
    escrowLiabilityCents: escrow,
    payoutPayableCents: payable,
    sellerOwedCents: owed,
    shippingHeldCents: shippingHeld,
  };
}
