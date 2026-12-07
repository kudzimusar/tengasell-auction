// R3 §4 — order-level double-payment race, DETERMINISTIC interleave test.
//
// The moderator's required exact sequence, forced with a barrier at the
// arbitration point (the emulator parks BOTH racing workers at the
// paynow_order_settled marker POST — the exact write window where the
// pre-R3 code had already inserted a payments row):
//
//   1. Worker A validates reference A.
//   2. Worker B validates reference B for the same order.
//   3. Both attempt settlement authority (the marker insert).
//   4. Both reach the point that would previously have permitted a
//      payment insertion — proven: NEITHER payments row exists yet.
//   5. Only the authorized worker writes the authoritative settlement.
//   6. The second reference is routed through the duplicate-payment
//      exception path — no ordinary settled payments row for it.
//   7. Workers "restart" (fresh module instances) and replay both
//      transactions.
//   8. Order, payments, journal and finance records remain correct.

import { describe, it, expect, beforeEach } from "vitest";
import {
  createDb,
  installFetchMock,
  freshModules,
  count,
  type DbState,
} from "./test-utils";

const REF_A = "TS-ORDR11-1760000000011";
const REF_B = "TS-ORDR11-1760000000022";

let db: DbState;

beforeEach(() => {
  db = createDb({
    orders: [
      { id: 11, buyer_username: "buyer1", seller_username: "seller1", final_price: 10 },
    ],
    sessions: [
      { id: 1, order_id: 11, reference: REF_A, amount: 10, method: "ecocash", status: "paid" },
      { id: 2, order_id: 11, reference: REF_B, amount: 10, method: "innbucks", status: "paid" },
    ],
  });
  installFetchMock(db);
});

function markerPosts(): number {
  return db.calls.filter(
    (c) => c.method === "POST" && c.url.includes("paynow_order_settled"),
  ).length;
}

function financeByType(type: string): number {
  return db.financeEvents.filter((e) => e.type === type).length;
}

/** Poll until both racing workers are parked at the arbitration barrier. */
async function untilParked() {
  for (let i = 0; i < 200; i++) {
    if (db.markerBarrier?.waiting.length === 2 && markerPosts() === 2) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error("racing workers never reached the arbitration barrier");
}

describe("R3 §4 — order-level double-payment race (deterministic interleave)", () => {
  it("two distinct successful references race for one order → one authoritative settlement, one durable exception", async () => {
    // Arm the arbitration barrier: both workers will be parked at the
    // marker POST — the atomic settlement-authority decision.
    db.markerBarrier = { armed: true, waiting: [] };

    const workerA = (await freshModules()).paynowOrder.settlePaidOrder;
    const workerB = (await freshModules()).paynowOrder.settlePaidOrder;
    const sA = { ...(await freshModules()).paynowOrder.toSessionRow(db.rows.paynow_sessions[0])! };
    const sB = { ...(await freshModules()).paynowOrder.toSessionRow(db.rows.paynow_sessions[1])! };

    const race = Promise.all([workerA(sA), workerB(sB)]);

    // (1/2/3/4) Both workers have validated their own reference, claimed
    // their own ledger epoch, and are parked AT the arbitration point —
    // in the pre-R3 code this is exactly where each had ALREADY written
    // a payments row. Prove that is no longer possible:
    await untilParked();
    expect(count(db, "payments", () => true)).toBe(0); // no financial write yet
    expect(db.rows.paynow_settlement_claims.length).toBe(2); // both claimed
    expect(markerPosts()).toBe(2); // both at the authority decision

    // (5) Release the barrier — the DB constraint serializes the two
    // marker inserts: exactly one wins the order-level arbitration.
    db.markerBarrier.armed = false;
    for (const release of db.markerBarrier.waiting) release();
    const [orderA, orderB] = await race;

    // exactly one authoritative settlement exists
    expect(count(db, "paynow_order_settled", () => true)).toBe(1);
    const marker = db.rows.paynow_order_settled[0];
    const winnerRef = String(marker.reference);
    const loserRef = winnerRef === REF_A ? REF_B : REF_A;
    expect([REF_A, REF_B]).toContain(winnerRef);

    // the winner is fully settled …
    expect(db.rows.orders.find((o) => o.id === 11)?.status).toBe("paid");
    expect(orderB?.status ?? orderA?.status).toBeDefined();
    expect(count(db, "payments", (p) => p.reference === winnerRef)).toBe(1);
    expect(count(db, "notifications", (n) => n.link === "#/orders/11")).toBe(1);
    expect(count(db, "audit_events", (a) => a.action === "order:pay")).toBe(1);
    expect(financeByType("order.paid")).toBe(1);

    // (6) the loser: durable duplicate-payment exception, evidence
    // preserved, NO ordinary settled payments row, no second escrow:
    expect(count(db, "payments", (p) => p.reference === loserRef)).toBe(0);
    const loserJournal = db.rows.paynow_settlements.find((j) => j.reference === loserRef);
    expect(loserJournal?.status).toBe("duplicate_payment");
    expect(String(loserJournal?.last_error)).toContain("duplicate-payment");
    expect(count(db, "audit_events", (a) => a.action === "paynow:duplicate-payment")).toBe(1);
    expect(financeByType("paynow.duplicate-payment")).toBe(1);
    expect(financeByType("order.paid")).toBe(1); // escrow funded exactly once
    const dupAudit = db.rows.audit_events.find((a) => a.action === "paynow:duplicate-payment");
    expect(String(dupAudit?.payload)).toContain(loserRef); // evidence preserved
    expect(String(dupAudit?.payload)).toContain(winnerRef);

    // (7) workers restart (fresh module instances = fresh process state)
    // and replay BOTH transactions:
    const replayA = (await freshModules()).paynowOrder.settlePaidOrder;
    const replayB = (await freshModules()).paynowOrder.settlePaidOrder;
    const rA = { ...(await freshModules()).paynowOrder.toSessionRow(db.rows.paynow_sessions[0])! };
    const rB = { ...(await freshModules()).paynowOrder.toSessionRow(db.rows.paynow_sessions[1])! };
    await Promise.all([replayA(rA), replayB(rB)]);

    // (8) everything remains correct — replays converge, nothing moves:
    expect(count(db, "payments", () => true)).toBe(1);
    expect(count(db, "paynow_order_settled", () => true)).toBe(1);
    expect(count(db, "notifications", (n) => n.link === "#/orders/11")).toBe(1);
    expect(count(db, "audit_events", (a) => a.action === "order:pay")).toBe(1);
    expect(financeByType("order.paid")).toBe(1);
    expect(financeByType("paynow.duplicate-payment")).toBe(1);
    expect(db.rows.orders.find((o) => o.id === 11)?.status).toBe("paid");
    for (const j of db.rows.paynow_settlements) {
      if (j.reference === winnerRef) expect(j.status).toBe("done");
      else expect(j.status).toBe("duplicate_payment");
    }
  });

  it("marker-won crash window heals exactly once (crash after arbitration, before the steps)", async () => {
    // Force the winner to crash between the marker insert and the
    // settlement steps: the order patch fails once (failOnce.orderPatch),
    // the catch path expires the claim lease, and the recovery sweep
    // completes the settlement through the converge path.
    db.failOnce.orderPatch = true;
    const { paynowOrder, paynowReconcile } = await freshModules();
    const s = { ...paynowOrder.toSessionRow(db.rows.paynow_sessions[0])! };

    const order = await paynowOrder.settlePaidOrder(s);
    expect(order?.status).toBe("pending_payment"); // un-paid — dispatch blocked
    expect(count(db, "paynow_order_settled", () => true)).toBe(1); // arbitration won
    expect(count(db, "payments", () => true)).toBe(0); // steps never ran

    // recovery: the journal is pending and the failed claimant expired
    // its own lease — the sweep completes the settlement exactly once.
    const result = await paynowReconcile.sweepSettlementRecovery();
    expect(result.recovered).toBe(1);
    expect(db.rows.orders.find((o) => o.id === 11)?.status).toBe("paid");
    expect(count(db, "payments", (p) => p.reference === REF_A)).toBe(1);
    expect(count(db, "paynow_order_settled", () => true)).toBe(1);
    expect(financeByType("order.paid")).toBe(1);

    // replay converges — nothing moves
    const replay = (await freshModules()).paynowOrder.settlePaidOrder;
    await replay({ ...(await freshModules()).paynowOrder.toSessionRow(db.rows.paynow_sessions[0])! });
    expect(count(db, "payments", () => true)).toBe(1);
    expect(financeByType("order.paid")).toBe(1);
  });

  it("late paid session for an already-settled order routes to the exception path (safety net)", async () => {
    // order settles under reference A …
    const first = (await freshModules()).paynowOrder.settlePaidOrder;
    await first({ ...(await freshModules()).paynowOrder.toSessionRow(db.rows.paynow_sessions[0])! });
    expect(db.rows.orders.find((o) => o.id === 11)?.status).toBe("paid");

    // … the buyer's second paid session (reference B — a genuine second
    // gateway payment, no journal row yet) surfaces through the safety
    // net lane: durable duplicate exception, never a second settlement.
    const { paynowReconcile } = await freshModules();
    await paynowReconcile.sweepSettlementRecovery();
    expect(count(db, "payments", (p) => p.reference === REF_B)).toBe(0);
    const journalB = db.rows.paynow_settlements.find((j) => j.reference === REF_B);
    expect(journalB?.status).toBe("duplicate_payment");
    expect(financeByType("order.paid")).toBe(1);
    expect(financeByType("paynow.duplicate-payment")).toBe(1);
  });
});
