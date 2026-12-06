// Paynow reconciliation sweep — webhook-independent payment completion.
//
// Paynow's resulturl webhook (/api/paynow/callback) is the primary
// settlement path, but webhooks can trail the buyer's redirect, get
// dropped by the network, or be misconfigured (wrong PAYNOW_RESULT_URL).
// A paid buyer must NEVER fall through to the 48h payment-SLA cancellation
// because a webhook went missing — so this sweep, started once per server
// process from instrumentation.ts (LIVE MODE ONLY), closes the loop:
//
//   lane 1 — status fairness sweep (R2): every 60s, pending sessions
//     older than 120s are re-polled on Paynow, IN A ROTATING BATCH: a
//     cursor remembers the last checked session id and the next sweep
//     continues after it (wrapping around at the end). Abandoned pending
//     sessions can therefore never monopolize the batch — every pending
//     session is checked at least once per full rotation (proven in
//     tests/paynow/reconcile-fairness.test.ts).
//
//   lane 2 — settlement recovery (R3): sessions already marked paid but
//     whose settlement did NOT complete (order still pending_payment, or
//     the paynow_settlements journal not done — a crash between writes)
//     are re-settled; settlePaidOrder is journal-guarded idempotent, so
//     repeats converge and never double-write.
//
//     R2 §5 — the recovery window: the buyer's payment-SLA (48h) and the
//     reconciliation retention policy are now SEPARATE concepts. Recovery
//     candidates are driven by the settlement journal (status pending),
//     which is bounded by construction (completed settlements exit), so
//     no paid transaction can age out of recovery: 1 hour, 49 hours or 7
//     days old, an incomplete paid settlement remains eligible for safe
//     automatic recovery. When such a settlement is still incomplete
//     beyond the payment-SLA window, a durable operational exception
//     (audit row "paynow:recovery-exception" + journal last_error) is
//     raised ONCE for explicit finance action — never silently dropped.
//     A session-status safety net (paid sessions with no journal row at
//     all — settle attempt crashed before the claim insert) is scanned in
//     a rotating batch with no age cutoff either.
//
// Idempotent by construction: settlePaidOrder claims the unique
// paynow_settlements journal row before writing and marks it done after
// the last write. A transition audit row (action "paynow:reconcile") is
// written only when a session actually changes state — signal, not noise.
//
// Mock mode: skipped entirely (mock sessions resolve through the hosted
// sandbox page → /api/paynow/sandbox, which drives the same settlement).

import { isMockMode, isSafeGatewayUrl, pollStatus } from "./paynow";
import {
  getSettlementByReference,
  patchSession,
  settlePaidOrder,
  toSessionRow,
} from "./paynow-order";
import { tbCreate, tbList, tbPatch, nowIso } from "./trailbase-admin";

/** Only re-check sessions that have been pending for at least this long —
 *  the buyer's return-page poll (every 4s) handles the hot path; this
 *  sweep is the cold backup, so it stays behind by 2 minutes. */
const SWEEP_MIN_AGE_MS = 120_000;
const SWEEP_LIMIT = 20;
/** Buyer payment-SLA window — the deadline for paying, NOT a retention
 *  policy for reconciliation (R2 §5: recovery itself has no age limit). */
const PAYMENT_SLA_MS = 48 * 60 * 60 * 1000;

const g = globalThis as unknown as {
  __tgsPaynowSweep?: NodeJS.Timeout;
  /** R2 fairness cursor — last session id checked by lane 1 (rotating). */
  __tgsPaynowSweepCursor?: number;
  __tgsPaynowRecoveryCursor?: number;
  /** Safety-net cursor — paid sessions with no journal row (rotating). */
  __tgsPaynowNetCursor?: number;
};

function toSweepIso(msAgo: number): string {
  return new Date(Date.now() - msAgo).toISOString().replace(/\.\d+Z$/, "Z");
}

/** Normalize a pollStatus() result into a paynow_sessions status value. */
function sessionStatusFromPoll(result: Awaited<ReturnType<typeof pollStatus>>): string {
  if (result.paid) return "paid";
  if (result.failed) return "failed";
  if (result.cancelled) return "cancelled";
  if (result.disputed) return "disputed";
  return "pending";
}

/** Gateway-reported amount vs the session amount (cents compare). */
function gatewayAmountMismatch(
  sessionAmount: number,
  gatewayAmount: string | undefined,
): string | null {
  if (gatewayAmount == null || gatewayAmount === "") return null;
  const n = Number(gatewayAmount);
  if (!Number.isFinite(n)) return gatewayAmount; // unparseable → mismatch
  return Math.round(n * 100) === Math.round(sessionAmount * 100)
    ? null
    : gatewayAmount;
}

export interface SweepResult {
  checked: number;
  updated: number;
  settled: number;
}

export interface RecoveryResult {
  checked: number;
  recovered: number;
  /** Aged paid settlements surfaced as durable finance exceptions. */
  exceptions: number;
}

/** Poll stale pending sessions on Paynow and apply their true status. */
export async function sweepPendingPaynowSessions(): Promise<SweepResult> {
  if (isMockMode()) return { checked: 0, updated: 0, settled: 0 };

  // R2 — rotating batch: continue after the last checked id so later
  // sessions cannot be starved by abandoned pending rows ahead of them.
  const cursor = g.__tgsPaynowSweepCursor ?? 0;
  const rows = await tbList("paynow_sessions", {
    "filter[status][$eq]": "pending",
    "filter[updated_at][$lte]": toSweepIso(SWEEP_MIN_AGE_MS),
    "filter[id][$gt]": cursor,
    order: "id",
    limit: SWEEP_LIMIT,
  });

  let updated = 0;
  let settled = 0;

  for (const raw of rows) {
    const session = toSessionRow(raw);
    if (!session || !session.poll_url) continue;

    if (!isSafeGatewayUrl(session.poll_url)) {
      // unsafe destination stored in the row — never call it (fail closed)
      continue;
    }

    let result;
    try {
      result = await pollStatus(session.poll_url);
    } catch {
      continue; // gateway hiccup — next sweep retries
    }
    if (result.status === "error" && !result.raw?.status) continue;

    const mismatch = gatewayAmountMismatch(session.amount, result.amount);
    if (mismatch != null) {
      // Gateway evidence does not match the session — never settle; mark
      // the session disputed for the support path and audit the signal.
      await patchSession(session, {
        status: "disputed",
        error: `amount-mismatch: gateway ${mismatch} vs session ${session.amount}`,
      });
      await tbCreate("audit_events", {
        user: null,
        action: "paynow:reconcile",
        entity: "paynow_sessions",
        entity_id: session.id,
        source: "sweep",
        payload: JSON.stringify({
          reference: session.reference,
          from: session.status,
          to: "disputed",
          reason: "amount-mismatch",
          gatewayAmount: mismatch,
        }),
        created_at: nowIso(),
      });
      updated += 1;
      continue;
    }

    const next = sessionStatusFromPoll(result);
    if (next === "pending" || next === session.status) continue;

    await patchSession(session, { status: next });
    await tbCreate("audit_events", {
      user: null,
      action: "paynow:reconcile",
      entity: "paynow_sessions",
      entity_id: session.id,
      source: "sweep",
      payload: JSON.stringify({
        reference: session.reference,
        from: session.status,
        to: next,
        paynowReference: result.paynowReference ?? null,
      }),
      created_at: nowIso(),
    });
    updated += 1;

    if (next === "paid") {
      const order = await settlePaidOrder({ ...session, status: next });
      if (order) settled += 1;
    }
  }

  // Advance (or wrap) the fairness cursor. Wrapping whenever the batch
  // comes back short guarantees every eligible session is visited within
  // one full rotation — the anti-starvation proof.
  const lastId = rows.length
    ? Number(rows[rows.length - 1]?.id ?? 0)
    : 0;
  g.__tgsPaynowSweepCursor = rows.length < SWEEP_LIMIT ? 0 : lastId;

  return { checked: rows.length, updated, settled };
}

/**
 * R3/R2§5 — settlement recovery, driven by the settlement journal so it
 * has NO age cutoff: every incomplete settlement (journal status pending)
 * is retried regardless of how old it is — 1 hour, 49 hours or 7 days.
 * The journal is bounded by construction (completed settlements exit the
 * pending set), so the lane stays cheap even as the platform grows.
 */
export async function sweepSettlementRecovery(): Promise<RecoveryResult> {
  if (isMockMode()) return { checked: 0, recovered: 0, exceptions: 0 };

  let recovered = 0;
  let exceptions = 0;
  let checked = 0;

  // ── lane 2a — journal-driven recovery (no age window) ────────────────
  const rows = await tbList("paynow_settlements", {
    "filter[status][$eq]": "pending",
    order: "id",
    limit: SWEEP_LIMIT,
  });
  checked = rows.length;

  for (const raw of rows) {
    const journal = {
      id: Number(raw.id ?? 0),
      reference: String(raw.reference ?? ""),
      order_id: Number(raw.order_id ?? 0),
      updated_at: String(raw.updated_at ?? ""),
    };

    const sessionRows = await tbList("paynow_sessions", {
      "filter[reference][$eq]": journal.reference,
      limit: 1,
    });
    const session = toSessionRow(sessionRows[0] ?? null);

    if (!session) {
      // The session row is gone — nothing to settle, but the journal must
      // not retry forever: close it as orphaned with the evidence intact.
      await tbPatch("paynow_settlements", journal.id, {
        status: "orphaned",
        last_error: "orphaned: session row not found",
        updated_at: nowIso(),
      }).catch(() => undefined);
      continue;
    }

    if (session.status === "paid") {
      // incomplete settlement for a paid session — retry REGARDLESS of age.
      const order = await settlePaidOrder(session);
      if (order?.status === "paid" && (await getSettlementByReference(session.reference))?.status === "done") {
        recovered += 1;
      }
      continue;
    }

    // session no longer paid (cancelled/failed/disputed after the claim —
    // e.g. a dispute superseded the paid state): nothing to settle, ever.
    await tbPatch("paynow_settlements", journal.id, {
      status: "superseded",
      last_error: `superseded: session ${session.status}`,
      updated_at: nowIso(),
    });
  }

  // ── lane 2a′ — aged paid settlements → durable finance exception ──────
  // Paid sessions whose settlement is STILL incomplete beyond the buyer
  // payment-SLA (48h) are surfaced once, durably, for finance action —
  // never silently dropped. Recovery itself keeps retrying (above).
  // Age is measured on the journal's CREATED_AT — retries and takeovers
  // refresh updated_at/lease but preserve created_at, so a persistently
  // failing settlement cannot escape the exception lane by being retried.
  const agedRows = await tbList("paynow_settlements", {
    "filter[status][$eq]": "pending",
    "filter[created_at][$lte]": toSweepIso(PAYMENT_SLA_MS),
    order: "id",
    limit: SWEEP_LIMIT,
  });
  for (const raw of agedRows) {
    const journalId = Number(raw.id ?? 0);
    const reference = String(raw.reference ?? "");
    const sessionRows = await tbList("paynow_sessions", {
      "filter[reference][$eq]": reference,
      limit: 1,
    });
    const session = toSessionRow(sessionRows[0] ?? null);
    if (!session || session.status !== "paid") continue;

    // dedup by action+entity+entity_id on the SESSION row — session ids
    // are stable, unlike journal row ids which takeover replaces — so the
    // exception is raised exactly once per paid session, ever.
    const prior = await tbList("audit_events", {
      "filter[action][$eq]": "paynow:recovery-exception",
      "filter[entity][$eq]": "paynow_sessions",
      "filter[entity_id][$eq]": session.id,
      limit: 1,
    });
    if (prior.length > 0) continue;

    await tbCreate("audit_events", {
      user: null,
      action: "paynow:recovery-exception",
      entity: "paynow_sessions",
      entity_id: session.id,
      source: "recovery",
      payload: JSON.stringify({
        reference,
        journalId,
        orderId: session.order_id,
        amount: session.amount,
        reason: "paid-but-unsettled beyond payment-SLA — finance action required (refund or reconcile)",
        lastError: String(raw.last_error ?? ""),
      }),
      created_at: nowIso(),
    });
    await tbPatch("paynow_settlements", journalId, {
      last_error: "aged-exception: paid session unsettled beyond 48h SLA — finance action required",
      updated_at: nowIso(),
    });
    exceptions += 1;
  }

  // ── lane 2b — safety net: paid sessions with NO journal row at all ────
  // (the settle attempt crashed before the journal insert, or the journal
  // store was unreachable). Rotating batch, no age cutoff: every paid
  // session is visited across rotations and journal-exists rows exit early.
  // With the R3 §4 marker-first arbitration, settlePaidOrder itself routes
  // every marker-present case correctly: a same-reference marker (winner
  // crashed before the steps) converges and heals, and a distinct-reference
  // marker means this is a genuine second payment → durable
  // duplicate-payment exception with the gateway evidence preserved.
  const netCursor = g.__tgsPaynowNetCursor ?? 0;
  const paidRows = await tbList("paynow_sessions", {
    "filter[status][$eq]": "paid",
    "filter[id][$gt]": netCursor,
    order: "id",
    limit: SWEEP_LIMIT,
  });
  for (const raw of paidRows) {
    const session = toSessionRow(raw);
    if (!session) continue;
    const journal = await getSettlementByReference(session.reference);
    if (journal) continue; // exists → any status → lane 2a owns/skips it
    const order = await settlePaidOrder(session);
    // count only genuine completions — a duplicate-payment exception
    // routing (order already settled under another reference) is not a
    // recovery, it is a durable classification of a second payment.
    if (order?.status === "paid") {
      const journalAfter = await getSettlementByReference(session.reference);
      if (journalAfter?.status === "done") recovered += 1;
    }
  }
  const netLastId = paidRows.length ? Number(paidRows[paidRows.length - 1]?.id ?? 0) : 0;
  g.__tgsPaynowNetCursor = paidRows.length < SWEEP_LIMIT ? 0 : netLastId;

  return { checked, recovered, exceptions };
}

/** Start the 60s sweep once per server process (live mode only). */
export function startPaynowSweep(): void {
  if (g.__tgsPaynowSweep) return;
  if (isMockMode()) return; // sandbox sessions resolve via /api/paynow/sandbox
  g.__tgsPaynowSweep = setInterval(() => {
    void sweepPendingPaynowSessions().catch((err) =>
      console.error("[paynow-sweep]", (err as Error).message),
    );
    void sweepSettlementRecovery().catch((err) =>
      console.error("[paynow-recovery]", (err as Error).message),
    );
  }, 60_000);
}
