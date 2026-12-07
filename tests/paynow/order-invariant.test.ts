// R2 §2 — order-level settlement invariant, negative tests:
//   · the same reference delivered repeatedly (repeat webhook + repeat poll)
//     settles the order exactly once — one payments row, one finance
//     order.paid event, one completion marker, journal done
//   · a SECOND distinct successful gateway reference for an order that is
//     already settled NEVER produces a second normal settlement: no
//     second payments row, no second escrow funding — it is routed to the
//     durable duplicate-payment exception path (journal status, audit row,
//     finance exception event) with the gateway evidence preserved
//   · two distinct references arriving concurrently converge on ONE
//     authoritative settlement + one duplicate exception
//   · a partial failure between the order update, payment creation and
//     finance notification (crash mid-settlement) is recovered exactly
//     once — the marker-gated finance event fires exactly once
//   · the finance service receiving repeated settlement events never
//     duplicates escrow funding (emission-side guarantee: exactly one
//     order.paid per order, ever)

import { describe, it, expect, beforeEach } from "vitest";
import {
  createDb,
  installFetchMock,
  freshModules,
  OLD,
  count,
  type DbState,
  type SessionSeed,
} from "./test-utils";

const REF = "TS-ORDR11-1760000000011";
const REF2 = "TS-ORDR11-1760000000022";

let db: DbState;

function seed(twoSessions = false) {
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
        updated_at: OLD,
      },
      ...(twoSessions
        ? [{
            id: 2,
            order_id: 11,
            reference: REF2,
            amount: 10,
            method: "ecocash",
            status: "paid",
            updated_at: OLD,
          }]
        : []),
    ] as SessionSeed[],
  });
  installFetchMock(db);
}

async function loadSettle() {
  const { paynowOrder } = await freshModules();
  return paynowOrder.settlePaidOrder;
}

async function toSessionRowOf(ref: string) {
  const { paynowOrder } = await freshModules();
  const raw = db.rows.paynow_sessions.find((s) => s.reference === ref);
  return paynowOrder.toSessionRow(raw ?? null)!;
}

function financePaid(): number {
  return db.financeEvents.filter((e) => e.type === "order.paid").length;
}

function financeExceptions(): number {
  return db.financeEvents.filter((e) => e.type === "paynow.duplicate-payment").length;
}

function journalOf(ref: string): Record<string, unknown> | undefined {
  return db.rows.paynow_settlements.find((j) => j.reference === ref);
}

beforeEach(() => {
  seed();
});

describe("R2 §2 — one authoritative settlement per order", () => {
  it("the same reference delivered repeatedly settles exactly once (payments, finance, marker, journal)", async () => {
    const settle = await loadSettle();
    for (let i = 0; i < 5; i++) {
      await settle(await toSessionRowOf(REF));
    }
    expect(count(db, "payments", (p) => p.reference === REF)).toBe(1);
    expect(financePaid()).toBe(1);
    expect(count(db, "paynow_order_settled", (m) => Number(m.order_id) === 11)).toBe(1);
    expect(journalOf(REF)?.status).toBe("done");
    expect(count(db, "notifications", (n) => n.link === "#/orders/11")).toBe(1);
  });

  it("a second distinct successful reference does NOT produce a second settlement — it becomes a durable duplicate-payment exception", async () => {
    seed(true); // two paid sessions for the same order
    const settle = await loadSettle();

    await settle(await toSessionRowOf(REF)); // first settles
    await settle(await toSessionRowOf(REF2)); // second arrives after

    // order settled ONCE; no second payments row, no second escrow funding
    expect(count(db, "payments", () => true)).toBe(1);
    expect(financePaid()).toBe(1);
    expect(count(db, "paynow_order_settled", () => true)).toBe(1);

    // the second payment is routed to the exception path, evidence intact
    expect(journalOf(REF)?.status).toBe("done");
    expect(journalOf(REF2)?.status).toBe("duplicate_payment");
    expect(String(journalOf(REF2)?.last_error)).toContain(REF);
    expect(
      count(db, "audit_events", (a) => a.action === "paynow:duplicate-payment"),
    ).toBe(1);
    const audit = db.rows.audit_events.find((a) => a.action === "paynow:duplicate-payment");
    const payload = JSON.parse(String(audit?.payload));
    expect(payload.reference).toBe(REF2);
    expect(payload.authoritativeReference).toBe(REF);
    expect(financeExceptions()).toBe(1);

    // repeat delivery of the duplicate changes nothing (already routed)
    await settle(await toSessionRowOf(REF2));
    expect(count(db, "audit_events", (a) => a.action === "paynow:duplicate-payment")).toBe(1);
    expect(financePaid()).toBe(1);
    expect(count(db, "payments", () => true)).toBe(1);
  });

  it("two distinct references settling CONCURRENTLY (separate processes) converge: one authoritative settlement, one exception", async () => {
    seed(true);
    const a = await loadSettle();
    const b = (await freshModules()).paynowOrder.settlePaidOrder;
    const sA = await toSessionRowOf(REF);
    const sB = (await freshModules()).paynowOrder.toSessionRow(
      db.rows.paynow_sessions.find((s) => s.reference === REF2),
    )!;

    await Promise.all([a(sA), b(sB)]);

    // exactly one authoritative settlement regardless of which reference won
    expect(financePaid()).toBe(1);
    expect(count(db, "paynow_order_settled", () => true)).toBe(1);
    expect(count(db, "notifications", (n) => n.link === "#/orders/11")).toBe(1);
    expect(count(db, "audit_events", (a) => a.action === "order:pay")).toBe(1);

    // exactly one journal done + exactly one duplicate_payment exception
    const done = db.rows.paynow_settlements.filter((j) => j.status === "done");
    const dup = db.rows.paynow_settlements.filter((j) => j.status === "duplicate_payment");
    expect(done.length).toBe(1);
    expect(dup.length).toBe(1);
    expect(done[0]?.reference).not.toBe(dup[0]?.reference);
    expect(financeExceptions()).toBe(1);
    // both gateway transactions remain traceable (journal rows per reference)
    expect(db.rows.paynow_settlements.length).toBe(2);
  });

  it("partial failure between order update, payment creation and finance notification recovers exactly once", async () => {
    // crash AFTER the order patch + payments insert, BEFORE the completion
    // marker: the notification insert fails (mid-settlement crash) — no
    // finance event was fired yet (marker-gated).
    db.failOnce.notificationInsert = true;
    const settle = await loadSettle();
    await settle(await toSessionRowOf(REF));

    expect(db.rows.orders.find((o) => o.id === 11)?.status).toBe("paid");
    expect(count(db, "payments", (p) => p.reference === REF)).toBe(1);
    expect(financePaid()).toBe(0); // marker never reached — finance not fired
    expect(journalOf(REF)?.status).toBe("pending");

    // the lease expires, the recovery sweep completes the settlement
    db.rows.paynow_settlements[0].lease_expires = OLD;
    db.rows.paynow_settlements[0].updated_at = OLD;
    const { paynowReconcile } = await freshModules();
    const result = await paynowReconcile.sweepSettlementRecovery();
    expect(result.recovered).toBe(1);
    expect(journalOf(REF)?.status).toBe("done");
    expect(count(db, "paynow_order_settled", () => true)).toBe(1);
    // finance fired EXACTLY once — on completion, not on attempt
    expect(financePaid()).toBe(1);
    expect(count(db, "payments", (p) => p.reference === REF)).toBe(1);
  });

  it("the finance service receiving repeated settlement events for one order gets exactly one order.paid emission", async () => {
    const settle = await loadSettle();
    const s = await toSessionRowOf(REF);
    // webhook delivery, browser poll retry, sweep retry, another webhook…
    await settle(s);
    await settle(s);
    await settle(s);
    const { paynowReconcile } = await freshModules();
    await paynowReconcile.sweepSettlementRecovery();
    await paynowReconcile.sweepSettlementRecovery();
    expect(financePaid()).toBe(1);
    expect(
      db.financeEvents.filter((e) => e.type === "paynow.duplicate-payment").length,
    ).toBe(0);
  });
});
