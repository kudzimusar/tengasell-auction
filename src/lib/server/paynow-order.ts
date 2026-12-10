import { randomBytes } from "node:crypto";
import { tbCreate, tbGet, tbList, tbPatch, nowIso } from "./trailbase-admin";
import { isMockMode } from "./paynow";
import { loadSecret, signInternalRequest } from "../../../mini-services/service-auth";
import { computeOrderMoney, resolveChargeMode } from "../../../mini-services/trade-engine/order-money";

const TRAILBASE = process.env.TRAILBASE_URL ?? "http://localhost:3001";
const FINANCE_URL = process.env.FINANCE_URL ?? "http://localhost:3006";
const FINANCE_SECRET = loadSecret();

// ── finance bridge (parity with the trade engine's order:pay) ────────

/**
 * Fire-and-forget lifecycle event to the finance-service (:3006) — 2s
 * timeout, errors swallowed: settlement NEVER waits on finance (the 60s
 * finance sweep backfills escrow for paid orders regardless).
 *
 * G6G8 runtime finding: the LR03 finance HMAC channel requires a VERIFIED
 * service identity on /events — the unsigned POST used before was answered
 * 401 and escrow funding silently fell back to the 60s sweep (the journey's
 * immediate money-coherence checks exposed it). The event is now signed as
 * the "bff" service identity when TGS_SERVICES_SECRET is provisioned; the
 * sweep remains the safety net when it is not.
 */
function financeEvent(type: string, payload: Record<string, unknown>): void {
  const body = JSON.stringify({ type, ...payload });
  const signed =
    FINANCE_SECRET != null
      ? signInternalRequest(FINANCE_SECRET, {
          service: "bff",
          method: "POST",
          path: "/events",
          body,
        })
      : null;
  void fetch(`${FINANCE_URL}/events`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(signed ?? {}),
    },
    body,
    signal: AbortSignal.timeout(2000),
  }).catch(() => undefined);
}

// ── row shapes (mirror the SQLite schema) ─────────────────────────────

export interface OrderRow {
  id: number;
  auction_id: number;
  auction_title: string;
  buyer_user: string;
  seller_user: string;
  buyer_username: string;
  seller_username: string;
  final_price: number;
  status: string;
  pay_by: string | null;
  paid_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface PaynowSessionRow {
  id: number;
  order_id: number;
  reference: string;
  amount: number;
  method: string;
  phone: string | null;
  status: string; // pending | paid | cancelled | failed | disputed
  poll_url: string | null;
  redirect_url: string | null;
  paynow_hash: string | null;
  error: string | null;
  created_at: string;
  updated_at: string;
}

/** paynow_settlements row — the durable settlement journal (R3). */
export interface SettlementRow {
  id: number;
  reference: string; // UNIQUE — one journal row per reference
  order_id: number;
  status: string; // pending | done | duplicate_payment | superseded | orphaned
  attempts: number; // = current claim epoch (takeover count + 1)
  claim_token: string | null; // legacy R2 column — evidence mirror, unused by the protocol
  lease_expires: string | null; // legacy R2 column — evidence mirror, unused by the protocol
  last_error: string | null;
  created_at: string;
  updated_at: string;
}

/** paynow_settlement_claims row — the append-only claim ledger (R3 §3). */
export interface ClaimRow {
  id: number;
  reference: string;
  epoch: number; // monotonic takeover count; current claim = max epoch
  claim_token: string; // random lease owner identity
  lease_expires: string; // ISO instant this claim may be superseded
  created_at: string;
}

/** paynow_order_settled row — the authoritative order-level marker (§2). */
export interface OrderSettledRow {
  order_id: number;
  reference: string; // UNIQUE — the authoritative payment
  completed_at: string;
}

export function toSettlementRow(
  r: Record<string, unknown> | null,
): SettlementRow | null {
  if (!r) return null;
  return {
    id: Number(r.id ?? 0),
    reference: String(r.reference ?? ""),
    order_id: Number(r.order_id ?? 0),
    status: String(r.status ?? "pending"),
    attempts: Number(r.attempts ?? 1),
    claim_token: r.claim_token != null ? String(r.claim_token) : null,
    lease_expires: r.lease_expires != null ? String(r.lease_expires) : null,
    last_error: r.last_error != null ? String(r.last_error) : null,
    created_at: String(r.created_at ?? ""),
    updated_at: String(r.updated_at ?? ""),
  };
}

export function toClaimRow(
  r: Record<string, unknown> | null,
): ClaimRow | null {
  if (!r) return null;
  return {
    id: Number(r.id ?? 0),
    reference: String(r.reference ?? ""),
    epoch: Number(r.epoch ?? 0),
    claim_token: String(r.claim_token ?? ""),
    lease_expires: String(r.lease_expires ?? ""),
    created_at: String(r.created_at ?? ""),
  };
}

export function toOrderSettledRow(
  r: Record<string, unknown> | null,
): OrderSettledRow | null {
  if (!r) return null;
  return {
    order_id: Number(r.order_id ?? 0),
    reference: String(r.reference ?? ""),
    completed_at: String(r.completed_at ?? ""),
  };
}

function num(v: unknown): number {
  return typeof v === "number" ? v : Number(v ?? 0);
}

export function toOrderRow(r: Record<string, unknown> | null): OrderRow | null {
  if (!r) return null;
  return {
    id: num(r.id),
    auction_id: num(r.auction_id),
    auction_title: String(r.auction_title ?? ""),
    buyer_user: String(r.buyer_user ?? ""),
    seller_user: String(r.seller_user ?? ""),
    buyer_username: String(r.buyer_username ?? ""),
    seller_username: String(r.seller_username ?? ""),
    final_price: num(r.final_price),
    status: String(r.status ?? ""),
    pay_by: r.pay_by != null ? String(r.pay_by) : null,
    paid_at: r.paid_at != null ? String(r.paid_at) : null,
    created_at: String(r.created_at ?? ""),
    updated_at: String(r.updated_at ?? ""),
  };
}

export function toSessionRow(r: Record<string, unknown> | null): PaynowSessionRow | null {
  if (!r) return null;
  return {
    id: num(r.id),
    order_id: num(r.order_id),
    reference: String(r.reference ?? ""),
    amount: num(r.amount),
    method: String(r.method ?? ""),
    phone: r.phone != null ? String(r.phone) : null,
    status: String(r.status ?? "pending"),
    poll_url: r.poll_url != null ? String(r.poll_url) : null,
    redirect_url: r.redirect_url != null ? String(r.redirect_url) : null,
    paynow_hash: r.paynow_hash != null ? String(r.paynow_hash) : null,
    error: r.error != null ? String(r.error) : null,
    created_at: String(r.created_at ?? ""),
    updated_at: String(r.updated_at ?? ""),
  };
}

// ── buyer authentication (mirrors the trade engine's resolveIdentity) ──

function decodeJwt(token: string): { username?: string; admin?: boolean } {
  try {
    const part = token.split(".")[1] ?? "";
    const b64 = part.replace(/-/g, "+").replace(/_/g, "/");
    return JSON.parse(Buffer.from(b64, "base64").toString("utf8"));
  } catch {
    return {};
  }
}

/**
 * Resolve the caller from an "Authorization: Bearer <trailbase_token>"
 * header: verifies the token with /api/auth/v1/status and decodes the
 * username from the (active) JWT payload. Returns the token too so
 * callers can read records WITH the user's own credentials. Null when
 * invalid.
 */
export async function resolveUserFromToken(
  authHeader: string | null,
): Promise<{ username: string; admin: boolean; token: string } | null> {
  if (!authHeader || !authHeader.toLowerCase().startsWith("bearer ")) return null;
  const token = authHeader.slice(7).trim();
  if (!token) return null;
  try {
    const res = await fetch(`${TRAILBASE}/api/auth/v1/status`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { auth_token?: string };
    const active = typeof data.auth_token === "string" ? data.auth_token : token;
    const payload = decodeJwt(active);
    if (!payload.username) return null;
    return { username: payload.username, admin: !!payload.admin, token };
  } catch {
    return null;
  }
}

/**
 * GET /api/records/v1/orders/{id} WITH the user's token — the ACL lets the
 * buyer and seller read the row, so a hit proves the caller is a party to
 * the order (used by the initiate route instead of an admin fetch).
 */
export async function fetchOrderWithUserToken(
  token: string,
  orderId: number,
): Promise<OrderRow | null> {
  try {
    const res = await fetch(`${TRAILBASE}/api/records/v1/orders/${orderId}`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return null;
    return toOrderRow((await res.json()) as Record<string, unknown>);
  } catch {
    return null;
  }
}

// ── sessions ──────────────────────────────────────────────────────────

export async function loadSessionByReference(
  reference: string,
): Promise<PaynowSessionRow | null> {
  const rows = await tbList("paynow_sessions", {
    [`filter[reference][$eq]`]: reference,
    limit: 1,
  });
  return toSessionRow(rows[0] ?? null);
}

/**
 * Newest session row for an order — the return-page poll loop (after the
 * buyer comes back from paynow.co.zw) and the reconciliation sweep key
 * off the order, not the merchant reference (the buyer's browser only
 * knows the orderId from the return URL).
 */
export async function loadLatestSessionForOrder(
  orderId: number,
): Promise<PaynowSessionRow | null> {
  const rows = await tbList("paynow_sessions", {
    "filter[order_id][$eq]": orderId,
    order: "-id",
    limit: 1,
  });
  return toSessionRow(rows[0] ?? null);
}

export async function patchSession(
  session: PaynowSessionRow,
  patch: Partial<PaynowSessionRow>,
): Promise<PaynowSessionRow> {
  await tbPatch("paynow_sessions", session.id, patch as Record<string, unknown>);
  return { ...session, ...patch, updated_at: nowIso() };
}

// ── settlement journal + claim ledger (durable idempotency — R3) ─────
//
// Two append-friendly stores arbitrate settlement, and NOTHING is ever
// deleted:
//
//   · paynow_settlements journal — one row per reference (UNIQUE), the
//     durable state/evidence record: status pending/done/duplicate_payment/
//     superseded/orphaned, attempts, last_error. Every later caller
//     (webhook, return-page poll, reconcile sweep — in any process) reads
//     the state and can see whether settlement is in flight, complete, or
//     an already-classified duplicate.
//
//   · paynow_settlement_claims ledger — append-only claim epochs (R3 §3).
//     The claim for a reference is INSERTed with the next epoch number;
//     UNIQUE(reference, epoch) is the database-atomic compare-and-swap:
//     racing claimants (fresh acquisition OR expired-lease takeover)
//     insert the same epoch and exactly one wins. The current claimant is
//     the row with the highest epoch; a claim is fresh while its
//     lease_expires is in the future.
//
//   · paynow_order_settled marker (R3 §4) — order_id PRIMARY KEY. The
//     marker INSERT is the atomic order-level settlement arbitration and
//     happens BEFORE any financially significant write. Fencing is
//     therefore structural, not advisory: an expired worker cannot insert
//     a second authoritative settlement (marker PK), cannot insert a
//     second payments row for its reference (partial UNIQUE index), and a
//     losing distinct reference is routed to the duplicate-payment
//     exception path with its gateway evidence preserved.
//
//   The in-process Set is only a fast same-process guard — correctness
//   never depends on it.

/** Journal claims older than this are considered abandoned (claimant
 *  crashed mid-settlement) and may be taken over by any caller. Production
 *  default: 120s. The PAYNOW_CLAIM_LEASE_MS env override exists for the
 *  isolated real-service drill harness (short-lease races) — it is never
 *  set by the application itself. */
function claimLeaseMs(): number {
  const v = Number(process.env.PAYNOW_CLAIM_LEASE_MS);
  if (Number.isFinite(v) && v >= 250 && v <= 60 * 60 * 1000) return v;
  return 120_000;
}
const CLAIM_FRESH_MS = claimLeaseMs();

/** In-process settle guard — fast path only (see journal above). */
const settling = new Set<number>();

function newClaimToken(): string {
  return randomBytes(16).toString("hex");
}

function futureIso(ms: number): string {
  return new Date(Date.now() + ms).toISOString().replace(/\.\d+Z$/, "Z");
}

function isTerminalStatus(status: string): boolean {
  return status === "done" || status === "duplicate_payment" ||
    status === "superseded" || status === "orphaned";
}

/** The current claim for a reference — the highest-epoch ledger row. */
export async function latestClaim(
  reference: string,
): Promise<ClaimRow | null> {
  const rows = await tbList("paynow_settlement_claims", {
    "filter[reference][$eq]": reference,
    order: "-epoch",
    limit: 1,
  });
  return toClaimRow(rows[0] ?? null);
}

function isClaimLeaseFresh(claim: ClaimRow): boolean {
  const t = Date.parse(claim.lease_expires);
  return Number.isFinite(t) && t > Date.now();
}

export async function getSettlementByReference(
  reference: string,
): Promise<SettlementRow | null> {
  const rows = await tbList("paynow_settlements", {
    "filter[reference][$eq]": reference,
    limit: 1,
  });
  return toSettlementRow(rows[0] ?? null);
}

/** The authoritative order-level marker, when the order has completed
 *  settlement (§2 — exactly one reference per order, enforced by the
 *  paynow_order_settled PRIMARY KEY). */
export async function getOrderSettled(
  orderId: number,
): Promise<OrderSettledRow | null> {
  const rows = await tbList("paynow_order_settled", {
    "filter[order_id][$eq]": orderId,
    limit: 1,
  });
  return toOrderSettledRow(rows[0] ?? null);
}

/** A claim this worker successfully acquired. */
interface SettlementClaim {
  token: string;
  epoch: number;
  /** Ledger row id — used to expire our own lease on failure. */
  claimRowId: number;
}

/**
 * Acquire (or take over) the settlement claim for a reference.
 *
 * The claim is one append-only ledger row: (reference, epoch) is UNIQUE,
 * so the INSERT itself is the database-atomic compare-and-swap. Racing
 * workers — whether claiming a fresh reference or taking over an
 * expired lease — insert the same epoch and exactly one wins; the loser
 * fails closed (no claim, no settle).
 *
 * ACL-clean by construction (R3 §3): the protocol uses only CREATE,
 * READ and UPDATE — never DELETE, so it operates within the exact
 * permissions committed for the journal/ledger tables and never
 * destroys payment evidence.
 *
 * Returns the claim, or null when another claimant owns the settlement
 * (fresh lease / terminal state / store failure — all fail closed).
 */
async function acquireClaim(
  session: PaynowSessionRow,
): Promise<SettlementClaim | null> {
  const journal = await getSettlementByReference(session.reference);
  if (journal && isTerminalStatus(journal.status)) return null;

  // Journal bootstrap — the durable evidence row. A failed insert
  // (another worker created it, or a transient store error) is tolerated:
  // the ledger CAS + marker arbitration below are the authority, and the
  // reconcile safety net backfills a missing row.
  if (!journal) {
    await tbCreate("paynow_settlements", {
      reference: session.reference,
      order_id: session.order_id,
      status: "pending",
      attempts: 0,
      created_at: nowIso(),
      updated_at: nowIso(),
    }).catch(() => undefined);
  }

  const current = await latestClaim(session.reference);
  if (current && isClaimLeaseFresh(current)) return null; // active claimant — let it finish

  // The claim: INSERT (reference, epoch+1, token, lease). UNIQUE
  // (reference, epoch) arbitrates — exactly one of any racing claimants
  // or takers succeeds; everyone else fails closed.
  const epoch = (current?.epoch ?? 0) + 1;
  const token = newClaimToken();
  const claimRowId = await tbCreate("paynow_settlement_claims", {
    reference: session.reference,
    epoch,
    claim_token: token,
    lease_expires: futureIso(CLAIM_FRESH_MS),
    created_at: nowIso(),
  });
  if (claimRowId == null) return null;

  // Journal bookkeeping (evidence only — the ledger is the lease authority).
  const row = journal ?? (await getSettlementByReference(session.reference));
  if (row && !isTerminalStatus(row.status)) {
    await tbPatch("paynow_settlements", row.id, {
      attempts: epoch,
      updated_at: nowIso(),
    }).catch(() => undefined);
  }
  return { token, epoch, claimRowId };
}

/** Complete the journal for a reference — fenced by the claim ledger: a
 *  worker that lost its lease to a newer claimant (higher epoch, fresh
 *  token) must NOT overwrite their result. */
async function markSettlementDone(
  reference: string,
  claim: SettlementClaim,
): Promise<void> {
  const row = await getSettlementByReference(reference);
  if (!row || isTerminalStatus(row.status)) return;
  const current = await latestClaim(reference);
  if (current && current.claim_token !== claim.token) {
    // A newer claimant owns the reference — its own completion is
    // authoritative.
    return;
  }
  await tbPatch("paynow_settlements", row.id, {
    status: "done",
    updated_at: nowIso(),
  });
}

/** Route a confirmed additional payment into the durable exception path
 *  (§2): the gateway transaction evidence is preserved on the journal row
 *  (status duplicate_payment), an audit row records both references, and
 *  the finance service receives a durable exception event (its events_log
 *  is the actionable queue for finance action — refund or reconciliation). */
async function recordDuplicatePayment(
  session: PaynowSessionRow,
  order: OrderRow,
  authoritative: OrderSettledRow,
): Promise<void> {
  const journal = await getSettlementByReference(session.reference);
  if (journal && !isTerminalStatus(journal.status)) {
    await tbPatch("paynow_settlements", journal.id, {
      status: "duplicate_payment",
      last_error: `duplicate-payment: order already settled by ${authoritative.reference}`.slice(0, 200),
      updated_at: nowIso(),
    });
  }
  await tbCreate("audit_events", {
    user: null,
    action: "paynow:duplicate-payment",
    entity: "orders",
    entity_id: order.id,
    source: "settle",
    payload: JSON.stringify({
      reference: session.reference,
      authoritativeReference: authoritative.reference,
      sessionAmount: session.amount,
      orderAmount: order.final_price,
      method: session.method,
    }),
    created_at: nowIso(),
  });
  // Fire-and-forget durable exception event for the finance console
  // (events_log) — the finance 60s sweep never funds an order twice, so
  // this is a signal for a human refund decision, not money movement.
  financeEvent("paynow.duplicate-payment", {
    orderId: order.id,
    reference: session.reference,
    authoritativeReference: authoritative.reference,
    amount: session.amount,
    method: session.method,
  });
}

/**
 * Settle a paid session — MIRRORS the trade engine's `order:pay` handler.
 * The payments row records the gateway path (method "paynow-{method}")
 * with the TS-ORDR reference.
 *
 * Idempotency is DURABLE, ORDER-LEVEL, and arbitrated BEFORE any
 * financially significant write (R3 §3/§4):
 *   · the claim ledger (paynow_settlement_claims, UNIQUE(reference,
 *     epoch)) is claimed first — database-atomic compare-and-swap, so
 *     concurrent webhook / poll / sweep workers in any process converge
 *     on exactly one claimant per epoch;
 *   · the ORDER-LEVEL ARBITRATION comes next and BEFORE the order
 *     transition, the payments row, the notification, the audit or any
 *     finance emission: the paynow_order_settled marker insert
 *     (order_id PRIMARY KEY) is the single atomic decision that makes a
 *     settlement authoritative. The winner performs the settlement
 *     steps; a losing DISTINCT reference never reaches a financially
 *     significant write — it is routed straight to the durable
 *     duplicate-payment exception path with its gateway evidence
 *     preserved (journal status + audit row + finance exception event);
 *   · the durable steps (order transition, payments row) are
 *     individually idempotent per reference, so crash-recovery replays
 *     them without double-writing; a crash AFTER the marker but BEFORE
 *     the steps leaves the order un-paid (dispatch safely blocked) and
 *     heals through the journal-driven recovery lane;
 *   · only the marker's owner fires the finance order.paid event, so
 *     escrow is funded exactly once (the finance service is per-order
 *     idempotent besides);
 *   · every repeat webhook / poll / sweep converges on the same state.
 */
/**
 * Canonical money for an order: the same function the BFF used to open the
 * session and the engine uses to settle. `session.amount` must match
 * `chargeCents`, otherwise a legitimate session would be rejected as tampered.
 */
async function orderMoneyFor(order: OrderRow) {
  const auction = await tbGet("auctions", order.auction_id).catch(() => null);
  return computeOrderMoney({
    finalPrice: order.final_price,
    shippingFee: (auction as { shipping_fee?: number } | null)?.shipping_fee,
    mode: resolveChargeMode(),
  });
}

export async function settlePaidOrder(
  session: PaynowSessionRow,
): Promise<OrderRow | null> {
  const order = toOrderRow(await tbGet("orders", session.order_id));
  if (!order) return null;

  // Authoritative-amount invariant: the session must match the order it
  // pays. A mismatch means the row was tampered with or written by a bug —
  // never settle it (fail closed, disputed for the support path).
  const money = await orderMoneyFor(order);
  if (Math.round(session.amount * 100) !== money.chargeCents) {
    const already = session.status === "disputed" &&
      String(session.error ?? "").includes("order-amount-mismatch");
    if (!already) {
      await patchSession(session, {
        status: "disputed",
        error: `order-amount-mismatch: session ${session.amount} vs charge ${money.chargeCents / 100}`,
      });
      await tbCreate("audit_events", {
        user: null,
        action: "paynow:settle-rejected",
        entity: "paynow_sessions",
        entity_id: session.id,
        source: "settle",
        payload: JSON.stringify({
          reference: session.reference,
          reason: "order-amount-mismatch",
          sessionAmount: session.amount,
          chargeCents: money.chargeCents,
          chargeMode: money.mode,
        }),
        created_at: nowIso(),
      });
    }
    return order;
  }

  // 1. fully settled already → cheap no-op for every later caller
  const journal = await getSettlementByReference(session.reference);
  if (journal && isTerminalStatus(journal.status)) return order;

  // 2. same-process fast guard (concurrent webhook/poll/sweep here)
  if (settling.has(session.order_id)) return order;

  settling.add(session.order_id);
  try {
    // 3. DB-arbitrated claim (epoch CAS on the ledger) — exactly one
    //    claimant wins, in this process or any other.
    const claim = await acquireClaim(session);
    if (!claim) return order; // another claimant owns it — fail closed

    try {
      // 4. ★ ORDER-LEVEL ARBITRATION BEFORE ANY FINANCIALLY SIGNIFICANT
      //    WRITE (R3 §4). The marker insert (order_id PRIMARY KEY) is the
      //    atomic single decision that makes this settlement authoritative:
      //    of any racing workers — same reference or distinct references —
      //    exactly one can ever insert it.
      const markerId = await tbCreate("paynow_order_settled", {
        order_id: order.id,
        reference: session.reference,
        completed_at: nowIso(),
      });

      if (markerId == null) {
        // Lost the arbitration — read the winner and route by reference.
        const winner = await getOrderSettled(order.id);
        if (winner && winner.reference === session.reference) {
          // 4a. concurrent worker on the SAME reference — converged, not
          //     duplicated: complete any step the winner's crash left
          //     missing (each is idempotent per reference — order patch,
          //     payments unique index, dedup'd notification/audit, and
          //     the finance service's per-order idempotent fundEscrow).
          const settled = await settlePaidOrderInner(session, order);
          await ensureSellerNotification(order);
          await ensureOrderPayAudit(order, session);
          await fireOrderPaid(order, session);
          await markSettlementDone(session.reference, claim);
          return settled;
        }
        if (winner) {
          // 4b. distinct reference genuinely paid twice — durable
          //     exception path BEFORE any ordinary financial write for
          //     this reference: evidence preserved, no second settled
          //     payments row, no second escrow funding, finance receives
          //     the actionable duplicate-payment exception.
          await recordDuplicatePayment(session, order, winner);
          return order;
        }
        // 4c. transient store failure on the marker insert — leave the
        //     claim pending (fresh lease), the recovery sweep retries.
        return order;
      }

      // 5. WON the order-level arbitration → the settlement steps.
      //    (order transition + payments row — idempotent per reference;
      //    a crash after this point heals through the recovery lane,
      //    which re-enters at step 4a.)
      const settled = await settlePaidOrderInner(session, order);

      // 6. side effects — emitted by the marker's owner ONLY: one seller
      //    notification, one order:pay audit, one finance order.paid (escrow
      //    funded exactly once per order).
      await ensureSellerNotification(order);
      await ensureOrderPayAudit(order, session);
      await fireOrderPaid(order, session);
      await markSettlementDone(session.reference, claim);
      return settled;
    } catch (err) {
      // Leave the claim for the recovery lane, but EXPIRE this claim's
      // lease immediately: the claimant has acknowledged the failure (the
      // error is recorded on the journal), so there is no in-flight work
      // to protect — the next sweep or a repeat webhook can take over at
      // once instead of waiting out the full lease window.
      await tbPatch("paynow_settlement_claims", claim.claimRowId, {
        lease_expires: new Date(Date.now() - 1000).toISOString().replace(/\.\d+Z$/, "Z"),
      }).catch(() => undefined);
      const row = await getSettlementByReference(session.reference);
      if (row && !isTerminalStatus(row.status)) {
        await tbPatch("paynow_settlements", row.id, {
          last_error: String((err as Error)?.message ?? err).slice(0, 200),
          updated_at: nowIso(),
        }).catch(() => undefined);
      }
      console.error("[paynow/settle]", err);
      return order;
    }
  } finally {
    settling.delete(session.order_id);
  }
}

async function settlePaidOrderInner(
  session: PaynowSessionRow,
  order: OrderRow,
): Promise<OrderRow | null> {
  const now = nowIso();
  const money = await orderMoneyFor(order);

  // Write sequence, chosen so that no failure leaves a paid order without a
  // payment record:
  //   1. patch the order to paid
  //   2. create the payment row
  //   3. on failure, REVERT the order to pending_payment and let the journal
  //      carry the error to the recovery sweep
  // A crash between 1 and 2 is covered by the durable-settlement journal: the
  // sweep converges the order exactly once. Idempotency still comes from the
  // partial UNIQUE index on non-empty reference (R2 §3) — the list-check is
  // the fast path, the index is the cross-process guarantee.
  const wasPending = order.status === "pending_payment";
  if (wasPending) {
    const patched = await tbPatch("orders", order.id, {
      status: "paid",
      paid_at: now,
      updated_at: now,
    });
    if (!patched) throw new Error("orders patch failed");
  }

  const existing = await tbList("payments", {
    [`filter[order_id][$eq]`]: order.id,
    limit: 50,
  });
  const duplicate = existing.some((p) => String(p.reference) === session.reference);
  if (!duplicate) {
    let payId: number | null = null;
    try {
      payId = await tbCreate("payments", {
        order_id: order.id,
        user: order.buyer_user,
        method: `paynow-${session.method}`,
        amount: money.chargeCents / 100,
        status: "settled",
        reference: session.reference,
        created_at: now,
      });
    } catch {
      payId = null;
    }
    if (payId == null) {
      const recheck = await tbList("payments", {
        [`filter[reference][$eq]`]: session.reference,
        limit: 1,
      });
      if (recheck.length === 0) {
        // Undo the order transition: a paid order must never exist without a
        // payment row. The journal keeps the error and the sweep retries.
        if (wasPending) {
          await tbPatch("orders", order.id, {
            status: "pending_payment",
            paid_at: null,
            updated_at: nowIso(),
          }).catch(() => false);
        }
        throw new Error("payments insert failed");
      }
    }
  }

  return toOrderRow(await tbGet("orders", order.id));
}

// ── post-marker side effects (emitted by the marker owner only) ──────

/** Finance order.paid — the shipping amount needs the auction row first.
 *  Fire-and-forget semantics are preserved by the 2s timeout + swallowed
 *  errors inside financeEvent; the finance service funds escrow per-order
 *  idempotently (repeated deliveries converge — R2 §2), and its 60s sweep
 *  backfills any delivery lost to a crash. */
async function fireOrderPaid(order: OrderRow, session: PaynowSessionRow): Promise<void> {
  const money = await orderMoneyFor(order);
  financeEvent("order.paid", {
    orderId: order.id,
    buyer: order.buyer_username,
    seller: order.seller_username,
    itemPrice: money.itemCents / 100,
    shipping: money.appliedShippingCents / 100,
    collectedCents: money.chargeCents,
    method: `paynow-${session.method}`,
    reference: session.reference,
  });
}

/** Seller notification — "Payment received … dispatch within 3 days".
 *  Dedup by link+title per order: one notification per order, ever. */
async function ensureSellerNotification(order: OrderRow): Promise<void> {
  const priorNotes = await tbList("notifications", {
    "filter[link][$eq]": `#/orders/${order.id}`,
    "filter[title][$eq]": "Payment received",
    limit: 1,
  });
  if (priorNotes.length > 0) return;
  const noteId = await tbCreate("notifications", {
    user: order.seller_user,
    type: "order",
    title: "Payment received",
    body: `${order.auction_title} — US$${order.final_price}. Dispatch within 3 days (SLA).`,
    link: `#/orders/${order.id}`,
    read: 0,
    created_at: nowIso(),
  });
  if (noteId == null) {
    // a concurrent worker's notification landed between check and insert —
    // converge (verify) instead of failing the settlement
    const recheck = await tbList("notifications", {
      "filter[link][$eq]": `#/orders/${order.id}`,
      "filter[title][$eq]": "Payment received",
      limit: 1,
    });
    if (recheck.length === 0) throw new Error("notification insert failed");
  }
}

/** order:pay audit row — dedup by action+entity: one per order. */
async function ensureOrderPayAudit(
  order: OrderRow,
  session: PaynowSessionRow,
): Promise<void> {
  const priorAudits = await tbList("audit_events", {
    "filter[action][$eq]": "order:pay",
    "filter[entity][$eq]": "orders",
    "filter[entity_id][$eq]": order.id,
    limit: 1,
  });
  if (priorAudits.length > 0) return;
  await tbCreate("audit_events", {
    user: order.buyer_user,
    action: "order:pay",
    entity: "orders",
    entity_id: order.id,
    source: "web",
    payload: JSON.stringify({
      method: session.method,
      reference: session.reference,
      gateway: "paynow",
    }),
    created_at: nowIso(),
  });
}

// ── reference + redirect helpers ──────────────────────────────────────

/** Merchant reference, e.g. TS-ORDR13-1760879823001 (order id + epoch ms). */
export function makeReference(orderId: number): string {
  return `TS-ORDR${orderId}-${Date.now()}`;
}

export function isValidReference(reference: string): boolean {
  return /^TS-ORDR\d{1,10}-\d{10,15}$/.test(reference);
}

/**
 * Sandbox redirect for mock mode — the hosted-checkout simulation page,
 * with display hints as query params (the page re-verifies everything via
 * /api/paynow/poll, so these cannot spoof the payment state). The buyer's
 * raw phone number is deliberately NOT carried in the URL — the page gets
 * a masked hint from the authenticated poll response instead.
 */
export function sandboxRedirectUrl(p: {
  reference: string;
  amount: number;
  method: string;
  title: string;
  orderId: number;
}): string {
  const params = new URLSearchParams({
    amount: p.amount.toFixed(2),
    method: p.method,
    order: String(p.orderId),
    title: p.title,
  });
  return `#/pay/${encodeURIComponent(p.reference)}?${params.toString()}`;
}

/** Masked display hint for a stored phone — never the raw number. */
export function maskPhone(phone: string | null): string | null {
  if (!phone) return null;
  const digits = phone.replace(/\D/g, "");
  const last4 = digits.slice(-4);
  return last4 ? `••• ••• ${last4}` : null;
}

/**
 * Return/result URLs for the real gateway. The buyer's return URL is
 * ALWAYS order-specific (`…/#/orders/{orderId}`) — PAYNOW_RETURN_URL, when
 * set, is the app's base URL (any trailing `/` or `#/…` fragment is
 * normalized away and the order path is appended).
 */
export function paynowUrls(origin: string, orderId: number): { returnUrl: string; resultUrl: string } {
  const base = process.env.PAYNOW_RETURN_URL?.trim();
  const normalized = base
    ? base.replace(/\/+$/, "").replace(/\/#\/(orders\/?)?$/, "")
    : origin.replace(/\/+$/, "");
  const returnUrl = `${normalized}/#/orders/${orderId}`;
  const resultUrl = process.env.PAYNOW_RESULT_URL || `${origin}/api/paynow/callback`;
  return { returnUrl, resultUrl };
}

export { isMockMode };
