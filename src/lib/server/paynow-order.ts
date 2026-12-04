// Tengasell × Paynow order glue — server-side only.
//
// Shared helpers for the /api/paynow/* routes: user authentication against
// the TrailBase auth API (mirrors the trade engine's resolveIdentity),
// session-row loading from the paynow_sessions table, and the order
// settlement that MIRRORS the trade engine's `order:pay` handler exactly:
//   · orders row → status "paid", paid_at, updated_at
//   · payments row insert { order_id, user, method, amount, status:
//     "settled", reference }
//   · notifications insert for the seller ("Payment received … dispatch
//     within 3 days (SLA)")
//   · audit_events insert (action "order:pay", source "web")
//   · finance "order.paid" event (fire-and-forget — same shape the trade
//     engine sends; the finance 60s sweep backfills if it is missed)

import { randomBytes } from "node:crypto";
import { tbCreate, tbDelete, tbGet, tbList, tbPatch, nowIso } from "./trailbase-admin";
import { isMockMode } from "./paynow";

const TRAILBASE = process.env.TRAILBASE_URL ?? "http://localhost:3001";
const FINANCE_URL = process.env.FINANCE_URL ?? "http://localhost:3006";

// ── finance bridge (parity with the trade engine's order:pay) ────────

/**
 * Fire-and-forget lifecycle event to the finance-service (:3006) — 2s
 * timeout, errors swallowed: settlement NEVER waits on finance (the 60s
 * finance sweep backfills escrow for paid orders regardless).
 */
function financeEvent(type: string, payload: Record<string, unknown>): void {
  void fetch(`${FINANCE_URL}/events`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ type, ...payload }),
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
  reference: string; // UNIQUE — the atomic claim key
  order_id: number;
  status: string; // pending | done | duplicate_payment | superseded | orphaned
  attempts: number;
  claim_token: string | null; // lease owner (null = pre-R2 row = expired lease)
  lease_expires: string | null; // ISO instant the claim may be taken over
  last_error: string | null;
  created_at: string;
  updated_at: string;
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

// ── settlement journal (durable idempotency — R3) ─────────────────────
//
// The journal row is the atomic claim + completion record for settling a
// paid session. `reference` is UNIQUE in SQLite: the first insert wins and
// every later caller (webhook, return-page poll, reconcile sweep — in any
// process) can see whether settlement is in flight (pending), complete
// (done), or a duplicate that was routed to the exception path
// (duplicate_payment). An in-process Set is kept only as a fast
// same-process guard — correctness never depends on it.
//
// ── claim leases (R2 §3) ─────────────────────────────────────────────
//
// Every claim carries a random `claim_token` and a `lease_expires`
// instant. Claim takeover is DB-arbitrated compare-and-swap: the stale row
// is DELETED by id and re-INSERTED with the new token — the UNIQUE
// (reference) index serializes the insert, so of two racing takeovers
// exactly one wins; the loser re-reads the row and sees a fresh lease it
// must respect. Completion writes are token-checked: a stale worker that
// resumes after losing its lease can never overwrite a newer claimant's
// completed work. Rows with a NULL token (pre-R2) are treated as expired
// leases — takeover-eligible, identical to the previous staleness rule.

/** Journal claims older than this are considered abandoned (claimant
 *  crashed mid-settlement) and may be taken over by any caller. */
const CLAIM_FRESH_MS = 120_000;

/** In-process settle guard — fast path only (see journal above). */
const settling = new Set<number>();

function newClaimToken(): string {
  return randomBytes(16).toString("hex");
}

function isLeaseFresh(row: SettlementRow): boolean {
  // NULL lease (pre-R2 row) = expired: takeover-eligible.
  if (!row.claim_token || !row.lease_expires) return false;
  const t = Date.parse(row.lease_expires);
  return Number.isFinite(t) && t > Date.now();
}

function isTerminalStatus(status: string): boolean {
  return status === "done" || status === "duplicate_payment" ||
    status === "superseded" || status === "orphaned";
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

/**
 * Acquire (or take over) the settlement claim for a reference.
 *
 * The UNIQUE(reference) index is the arbiter — this is compare-and-swap,
 * not a read-then-write: on takeover the stale row is deleted and
 * re-inserted with a fresh token, and the insert itself decides the
 * winner. Returns the winning token, or null when another claimant owns
 * the settlement (fresh lease / terminal state / store failure — all
 * fail closed: no claim, no settle).
 */
async function acquireClaim(
  session: PaynowSessionRow,
): Promise<{ token: string; attempts: number } | null> {
  const journal = await getSettlementByReference(session.reference);
  if (journal && isTerminalStatus(journal.status)) return null;

  const token = newClaimToken();
  const lease = new Date(Date.now() + CLAIM_FRESH_MS)
    .toISOString()
    .replace(/\.\d+Z$/, "Z");
  const now = nowIso();

  // 1. first acquisition — the INSERT decides (UNIQUE reference)
  const id = await tbCreate("paynow_settlements", {
    reference: session.reference,
    order_id: session.order_id,
    status: "pending",
    attempts: journal?.attempts ?? 1,
    claim_token: token,
    lease_expires: lease,
    created_at: now,
    updated_at: now,
  });
  if (id != null) return { token, attempts: journal?.attempts ?? 1 };

  // 2. insert lost — someone holds the reference (or a transient store
  //    failure). Distinguish by re-reading the row.
  const held = await getSettlementByReference(session.reference);
  if (!held) return null; // store failure — no claim, no settle (fail closed)
  if (isTerminalStatus(held.status)) return null;
  if (isLeaseFresh(held)) return null; // active claimant — let it finish

  // 3. stale claim — take over: DELETE + re-INSERT; the unique index
  //    arbitrates between concurrent takers (the loser's INSERT fails).
  const deleted = await tbDelete("paynow_settlements", held.id);
  if (!deleted) return null; // row was replaced mid-takeover — re-read next call
  const retakeToken = newClaimToken();
  const retakeLease = new Date(Date.now() + CLAIM_FRESH_MS)
    .toISOString()
    .replace(/\.\d+Z$/, "Z");
  const retaken = await tbCreate("paynow_settlements", {
    reference: session.reference,
    order_id: session.order_id,
    status: "pending",
    attempts: (held.attempts ?? 1) + 1,
    claim_token: retakeToken,
    lease_expires: retakeLease,
    last_error: held.last_error ?? null,
    created_at: held.created_at ?? nowIso(),
    updated_at: nowIso(),
  });
  if (retaken == null) return null; // another taker won the race
  return { token: retakeToken, attempts: (held.attempts ?? 1) + 1 };
}

/** Complete the journal for a reference — token-checked: a stale worker
 *  (lost its lease to a newer claimant) must NOT overwrite their result. */
async function markSettlementDone(
  reference: string,
  token: string | null,
): Promise<void> {
  const row = await getSettlementByReference(reference);
  if (!row || isTerminalStatus(row.status)) return;
  if (token != null && row.claim_token != null && row.claim_token !== token) {
    // A newer claimant owns the row — its own completion is authoritative.
    return;
  }
  await tbPatch("paynow_settlements", row.id, {
    status: "done",
    claim_token: token,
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
 * Idempotency is DURABLE and now also ORDER-LEVEL (R2 §2/§3):
 *   · the paynow_settlements journal row (UNIQUE on reference) is claimed
 *     with a random token + lease before any write — compare-and-swap via
 *     the unique index, so concurrent webhook / poll / sweep workers in
 *     any process converge on exactly one claimant;
 *   · the durable steps (order transition, payments row) are
 *     individually idempotent, so crash-recovery replays them without
 *     double-writing;
 *   · the paynow_order_settled marker (order_id PRIMARY KEY) is inserted
 *     only AFTER the steps succeed — the DB-enforced invariant that an
 *     order settles exactly once. Only the marker's owner fires the
 *     finance order.paid event, so escrow is funded exactly once;
 *   · a second, distinct successful gateway reference finds the marker
 *     occupied and is routed to the durable duplicate-payment exception
 *     path (journal status + audit + finance exception event) — evidence
 *     preserved, no second settlement, no second escrow funding.
 */
export async function settlePaidOrder(
  session: PaynowSessionRow,
): Promise<OrderRow | null> {
  const order = toOrderRow(await tbGet("orders", session.order_id));
  if (!order) return null;

  // Authoritative-amount invariant: the session must match the order it
  // pays. A mismatch means the row was tampered with or written by a bug —
  // never settle it (fail closed, disputed for the support path).
  if (Math.round(session.amount * 100) !== Math.round(order.final_price * 100)) {
    const already = session.status === "disputed" &&
      String(session.error ?? "").includes("order-amount-mismatch");
    if (!already) {
      await patchSession(session, {
        status: "disputed",
        error: `order-amount-mismatch: session ${session.amount} vs order ${order.final_price}`,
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
          orderAmount: order.final_price,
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
    // 3. DB-arbitrated claim: UNIQUE(reference) + lease — exactly one
    //    claimant wins, in this process or any other.
    const claim = await acquireClaim(session);
    if (!claim) return order; // another claimant owns it — fail closed

    try {
      // 4. order-level marker pre-check: a confirmed payment arriving for
      //    an order that is already authoritatively settled is routed to
      //    the duplicate-payment exception path BEFORE any write (no
      //    second payments row, no second notification).
      const markerBefore = await getOrderSettled(order.id);
      if (markerBefore && markerBefore.reference !== session.reference) {
        await recordDuplicatePayment(session, order, markerBefore);
        return order;
      }

      const settled = await settlePaidOrderInner(session, order);

      // 5. completion marker — written only after the durable steps
      //    succeeded; order_id PRIMARY KEY enforces the once-only
      //    settlement invariant at the database level.
      const markerId = await tbCreate("paynow_order_settled", {
        order_id: order.id,
        reference: session.reference,
        completed_at: nowIso(),
      });

      if (markerId != null) {
        // 5a. this worker is the authoritative settlement → the
        //     settlement side effects (seller notification, order:pay
        //     audit, finance order.paid) are emitted by the marker's
        //     owner ONLY — escrow funding and notification happen exactly
        //     once per order.
        await ensureSellerNotification(order);
        await ensureOrderPayAudit(order, session);
        await fireOrderPaid(order, session);
        await markSettlementDone(session.reference, claim.token);
        return settled;
      }

      // 5b. marker lost — the order completed under another reference.
      const markerNow = await getOrderSettled(order.id);
      if (markerNow && markerNow.reference === session.reference) {
        // same payment completed by a concurrent worker — converged, not
        // duplicated: complete any side effect the winner's crash left
        // missing (notification / audit / finance event — the finance
        // service's fundEscrow is per-order idempotent, so a repeated
        // order.paid delivery is exactly the convergence the events
        // surface is designed for; R2 §2 mandatory case).
        await ensureSellerNotification(order);
        await ensureOrderPayAudit(order, session);
        await fireOrderPaid(order, session);
        await markSettlementDone(session.reference, claim.token);
        return settled;
      }
      if (markerNow) {
        // distinct reference genuinely paid twice — exception path.
        await recordDuplicatePayment(session, order, markerNow);
        return settled;
      }
      // transient store failure on the marker insert — leave the claim
      // pending (fresh lease), the recovery sweep retries.
      return settled;
    } catch (err) {
      // Leave the claim pending for the recovery lane, but EXPIRE the
      // lease immediately: this claimant has acknowledged the failure (the
      // error is recorded below), so there is no in-flight work to protect
      // — the next sweep or a repeat webhook can take over at once instead
      // of waiting out the full lease window.
      const row = await getSettlementByReference(session.reference);
      if (row && !isTerminalStatus(row.status)) {
        await tbPatch("paynow_settlements", row.id, {
          last_error: String((err as Error)?.message ?? err).slice(0, 200),
          lease_expires: new Date(Date.now() - 1000).toISOString().replace(/\.\d+Z$/, "Z"),
          updated_at: nowIso(),
        });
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
  if (order.status === "pending_payment") {
    const patched = await tbPatch("orders", order.id, {
      status: "paid",
      paid_at: now,
      updated_at: now,
    });
    if (!patched) throw new Error("orders patch failed");
  }

  // payments row — idempotent at the DB level (partial UNIQUE index on
  // non-empty reference, R2 §3): the list-check is the fast path, the
  // index is the cross-process guarantee. A failed insert that turns out
  // to be an already-recorded reference converges; anything else is a
  // genuine failure the recovery lane will retry.
  const existing = await tbList("payments", {
    [`filter[order_id][$eq]`]: order.id,
    limit: 50,
  });
  const duplicate = existing.some((p) => String(p.reference) === session.reference);
  if (!duplicate) {
    const payId = await tbCreate("payments", {
      order_id: order.id,
      user: order.buyer_user,
      method: `paynow-${session.method}`,
      amount: order.final_price,
      status: "settled",
      reference: session.reference,
      created_at: now,
    });
    if (payId == null) {
      // unique-constraint convergence (another process recorded this
      // reference) is success; a real store failure is an error.
      const recheck = await tbList("payments", {
        [`filter[reference][$eq]`]: session.reference,
        limit: 1,
      });
      if (recheck.length === 0) throw new Error("payments insert failed");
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
  const auction = await tbGet("auctions", order.auction_id).catch(() => null);
  financeEvent("order.paid", {
    orderId: order.id,
    buyer: order.buyer_username,
    seller: order.seller_username,
    itemPrice: Number(order.final_price ?? 0),
    shipping: Number((auction as { shipping_fee?: number } | null)?.shipping_fee ?? 0),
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
