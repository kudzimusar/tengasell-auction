// R2 §5 — settlement recovery window, negative tests:
//   · a paid settlement incomplete for 1 HOUR is recovered (journal-driven)
//   · a paid settlement incomplete for 49 HOURS is still recovered — the old
//     48h window no longer silently drops it (buyer payment-SLA ≠ retention)
//   · a paid settlement incomplete for 7 DAYS is still recovered
//   · a paid settlement that CANNOT complete (persistent store outage) is
//     surfaced as a durable finance exception exactly once, and recovered
//     once the outage clears — never silently dropped
//   · a missing webhook with the buyer offline (paid session, no journal —
//     the settle attempt crashed before the claim insert) is recovered by
//     the safety-net lane regardless of age
//   · recovery with a completed settlement journal is a cheap no-op

import { describe, it, expect, beforeEach } from "vitest";
import {
  createDb,
  installFetchMock,
  freshModules,
  OLD,
  WEEK_OLD,
  count,
  type DbState,
  type SessionSeed,
} from "./test-utils";

const REF = "TS-ORDR11-1760000000011";

let db: DbState;

function seed(sessionUpdated: string) {
  db = createDb({
    orders: [
      { id: 11, buyer_username: "buyer1", seller_username: "seller1", final_price: 10 },
    ],
    sessions: [
      {
        id: 1,
        order_id: 11,
        reference: REF,
        amount: 10,
        method: "ecocash",
        status: "paid",
        updated_at: sessionUpdated,
      } as SessionSeed,
    ],
  });
  installFetchMock(db);
}

async function loadRecovery() {
  const { paynowReconcile } = await freshModules();
  return paynowReconcile.sweepSettlementRecovery;
}

async function loadSettle() {
  const { paynowOrder } = await freshModules();
  return paynowOrder.settlePaidOrder;
}

function journal(): Record<string, unknown> | undefined {
  return db.rows.paynow_settlements[0];
}

function financePaid(): number {
  return db.financeEvents.filter((e) => e.type === "order.paid").length;
}

/** Simulate a crashed settle for a paid session at a given age: claim row
 *  pending, lease expired, no other write. */
function crashedClaim(age: string, extra: Record<string, unknown> = {}) {
  db.rows.paynow_settlements = [
    {
      id: 1,
      reference: REF,
      order_id: 11,
      status: "pending",
      attempts: 1,
      claim_token: "crashed-worker",
      lease_expires: age,
      last_error: "notification insert failed",
      created_at: age,
      updated_at: age,
      ...extra,
    },
  ];
}

beforeEach(() => {
  seed(OLD);
});

describe("R2 §5 — the recovery window never ages out a paid settlement", () => {
  it("paid settlement incomplete for 1 hour → recovered", async () => {
    const HOUR = new Date(Date.now() - 60 * 60 * 1000)
      .toISOString()
      .replace(/\.\d+Z$/, "Z");
    seed(HOUR);
    crashedClaim(HOUR);
    const recovery = await loadRecovery();
    const result = await recovery();
    expect(result.recovered).toBe(1);
    expect(journal()?.status).toBe("done");
    expect(financePaid()).toBe(1);
  });

  it("paid settlement incomplete for 49 hours (beyond the buyer payment-SLA) → STILL recovered", async () => {
    const H49 = new Date(Date.now() - 49 * 60 * 60 * 1000)
      .toISOString()
      .replace(/\.\d+Z$/, "Z");
    seed(H49);
    crashedClaim(H49);
    const recovery = await loadRecovery();
    const result = await recovery();
    expect(result.recovered).toBe(1); // the old code dropped this row
    expect(journal()?.status).toBe("done");
    // no aged exception — the sweep completed it, no finance action needed
    expect(
      count(db, "audit_events", (a) => a.action === "paynow:recovery-exception"),
    ).toBe(0);
  });

  it("paid settlement incomplete for 7 days → STILL recovered", async () => {
    seed(WEEK_OLD);
    crashedClaim(WEEK_OLD);
    const recovery = await loadRecovery();
    const result = await recovery();
    expect(result.recovered).toBe(1);
    expect(journal()?.status).toBe("done");
    expect(financePaid()).toBe(1);
  });

  it("paid settlement that CANNOT complete (store outage) is surfaced as a durable finance exception exactly once — never dropped", async () => {
    seed(WEEK_OLD);
    crashedClaim(WEEK_OLD);
    db.failAlways.notificationInsert = true; // the outage

    const recovery = await loadRecovery();
    const r1 = await recovery();
    // could not complete — but the exception was raised, durably
    expect(r1.recovered).toBe(0);
    expect(r1.exceptions).toBe(1);
    expect(
      count(db, "audit_events", (a) => a.action === "paynow:recovery-exception"),
    ).toBe(1);
    const audit = db.rows.audit_events.find((a) => a.action === "paynow:recovery-exception");
    const payload = JSON.parse(String(audit?.payload));
    expect(payload.reason).toContain("finance action required");
    expect(journal()?.status).toBe("pending"); // still eligible for recovery
    expect(String(journal()?.last_error)).toContain("finance action required");

    // repeated sweeps do not duplicate the exception signal (dedup)
    await recovery();
    expect(
      count(db, "audit_events", (a) => a.action === "paynow:recovery-exception"),
    ).toBe(1);

    // the outage clears → the very next sweep completes the settlement
    db.failAlways.notificationInsert = false;
    const r2 = await recovery();
    expect(r2.recovered).toBe(1);
    expect(journal()?.status).toBe("done");
    expect(financePaid()).toBe(1);
  });

  it("missing webhook with the buyer offline: paid session, NO journal row (crash before the claim) → the safety net settles it regardless of age", async () => {
    seed(WEEK_OLD); // a week-old paid session, settlement never started
    const recovery = await loadRecovery();
    const result = await recovery();
    expect(result.recovered).toBe(1);
    expect(db.rows.orders.find((o) => o.id === 11)?.status).toBe("paid");
    expect(journal()?.status).toBe("done");
    expect(count(db, "payments", (p) => p.reference === REF)).toBe(1);
    expect(financePaid()).toBe(1);
  });

  it("recovery with a completed settlement journal is a cheap no-op", async () => {
    const settle = await loadSettle();
    const { paynowOrder } = await freshModules();
    const session = paynowOrder.toSessionRow(db.rows.paynow_sessions[0])!;
    await settle(session);
    expect(journal()?.status).toBe("done");

    const writesBefore = {
      payments: count(db, "payments", () => true),
      notifications: count(db, "notifications", () => true),
      audits: count(db, "audit_events", () => true),
    };
    const recovery = await loadRecovery();
    const result = await recovery();
    expect(result.recovered).toBe(0);
    expect(count(db, "payments", () => true)).toBe(writesBefore.payments);
    expect(count(db, "notifications", () => true)).toBe(writesBefore.notifications);
    expect(count(db, "audit_events", () => true)).toBe(writesBefore.audits);
  });
});
