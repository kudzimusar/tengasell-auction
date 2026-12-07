// R3 §3 — database-atomic claim protocol, negative tests:
//   · two independent workers reading the same EXPIRED claim and attempting
//     takeover simultaneously → exactly one owns the settlement (the
//     append-only claim ledger's UNIQUE(reference, epoch) is the
//     compare-and-swap arbiter)
//   · a crashed claimant is recovered safely after lease expiry — its
//     payment write survives, the completion happens exactly once
//   · the original worker resuming after its lease has expired cannot
//     produce duplicate financial side effects (ledger-fenced completion,
//     journal terminal states)
//   · concurrent webhook / browser-poll / reconciliation workers on the
//     same reference converge on exactly one settlement
//   · a live claim blocks every other worker until expiry
//   · repeated webhook delivery after recovery writes nothing
//   · the settlement plane never issues a DELETE (ACL-clean protocol)

import { describe, it, expect, beforeEach } from "vitest";
import {
  createDb,
  installFetchMock,
  freshModules,
  OLD,
  FRESH,
  FRESH_LEASE,
  count,
  type DbState,
  type SessionSeed,
} from "./test-utils";

const REF = "TS-ORDR11-1760000000011";

let db: DbState;

interface JournalSeed {
  id: number;
  reference: string;
  order_id: number;
  status: string;
  attempts: number;
  claim_token: string | null;
  lease_expires: string | null;
  last_error: string | null;
  created_at: string;
  updated_at: string;
}

/** A seeded claim-ledger row — the lease authority (R3 §3). */
interface LedgerSeed {
  id: number;
  reference: string;
  epoch: number;
  claim_token: string;
  lease_expires: string;
  created_at: string;
}

function seed(journals: JournalSeed[] = [], claims: LedgerSeed[] = []) {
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
      } as SessionSeed,
    ],
  });
  db.rows.paynow_settlements = journals;
  db.rows.paynow_settlement_claims = claims;
  installFetchMock(db);
}

async function loadSettle() {
  const { paynowOrder } = await freshModules();
  return paynowOrder.settlePaidOrder;
}

async function sessionArg() {
  const { paynowOrder } = await freshModules();
  return paynowOrder.toSessionRow(db.rows.paynow_sessions[0])!;
}

function journal(): Record<string, unknown> | undefined {
  return db.rows.paynow_settlements[0];
}

function ledger(): Record<string, unknown> | undefined {
  return db.rows.paynow_settlement_claims[0];
}

function financePaid(): number {
  return db.financeEvents.filter((e) => e.type === "order.paid").length;
}

beforeEach(() => {
  seed();
});

describe("R3 §3 — database-atomic claim protocol", () => {
  it("two workers read the same expired claim and attempt takeover simultaneously → exactly one settles", async () => {
    // an expired claim from a crashed worker: journal row pending, the
    // ledger row (epoch 1) long expired
    seed(
      [
        {
          id: 1,
          reference: REF,
          order_id: 11,
          status: "pending",
          attempts: 1,
          claim_token: null,
          lease_expires: null,
          last_error: "payments insert failed",
          created_at: OLD,
          updated_at: OLD,
        },
      ],
      [
        {
          id: 1,
          reference: REF,
          epoch: 1,
          claim_token: "crashed-worker",
          lease_expires: OLD,
          created_at: OLD,
        },
      ],
    );
    const workerA = await loadSettle();
    const workerB = (await freshModules()).paynowOrder.settlePaidOrder;
    const s1 = await sessionArg();
    const s2 = (await freshModules()).paynowOrder.toSessionRow(db.rows.paynow_sessions[0])!;

    await Promise.all([workerA(s1), workerB(s2)]);

    // exactly one authoritative settlement emerged from the race
    expect(count(db, "payments", (p) => p.reference === REF)).toBe(1);
    expect(financePaid()).toBe(1);
    expect(count(db, "paynow_order_settled", () => true)).toBe(1);
    expect(count(db, "notifications", (n) => n.link === "#/orders/11")).toBe(1);
    // ONE journal row for the reference — evidence rows are never replaced
    expect(db.rows.paynow_settlements.filter((j) => j.reference === REF).length).toBe(1);
    expect(journal()?.status).toBe("done");
    // exactly one takeover epoch succeeded (racing takers inserted the
    // same next epoch; UNIQUE(reference, epoch) admitted exactly one)
    const epochs = db.rows.paynow_settlement_claims
      .filter((c) => c.reference === REF)
      .map((c) => Number(c.epoch));
    expect(epochs.length).toBe(2); // the crashed epoch-1 row + ONE successor
    expect(epochs).toContain(2);
    expect(Number(journal()?.attempts)).toBe(2);
  });

  it("the first worker crashes after taking ownership (payment write succeeded) — recovery completes the settlement exactly once", async () => {
    // worker takes the claim, wins the marker, patches the order, records
    // the payment, then crashes at the notification (payment write before
    // crash, completion never reached)
    db.failOnce.notificationInsert = true;
    const settle = await loadSettle();
    await settle(await sessionArg());

    expect(count(db, "payments", (p) => p.reference === REF)).toBe(1); // survived
    expect(financePaid()).toBe(0); // finance is marker-owner-gated — never fired
    expect(journal()?.status).toBe("pending");

    // the failed claimant expired its own ledger lease on the way out —
    // the recovery sweep takes over and completes it
    const { paynowReconcile } = await freshModules();
    const result = await paynowReconcile.sweepSettlementRecovery();
    expect(result.recovered).toBe(1);
    expect(count(db, "payments", (p) => p.reference === REF)).toBe(1); // still one
    expect(financePaid()).toBe(1); // fired exactly once — on completion
    expect(journal()?.status).toBe("done");
  });

  it("the original worker resuming after its lease expired cannot double-settle or double-fund", async () => {
    // worker A holds a claim whose lease has EXPIRED (ledger epoch 1,
    // expired); worker B takes over (epoch 2) and completes; worker A
    // "resumes" (another settle call for the same reference) — it must
    // produce zero duplicate side effects.
    seed(
      [
        {
          id: 1,
          reference: REF,
          order_id: 11,
          status: "pending",
          attempts: 1,
          claim_token: null,
          lease_expires: null,
          last_error: null,
          created_at: OLD,
          updated_at: OLD,
        },
      ],
      [
        {
          id: 1,
          reference: REF,
          epoch: 1,
          claim_token: "worker-a-token",
          lease_expires: OLD, // expired
          created_at: OLD,
        },
      ],
    );
    // worker B takes over and completes
    const workerB = await loadSettle();
    await workerB(await sessionArg());
    expect(journal()?.status).toBe("done");
    expect(financePaid()).toBe(1);

    // worker A resumes — sees the terminal journal and writes nothing
    const workerA = (await freshModules()).paynowOrder.settlePaidOrder;
    await workerA(await sessionArg());
    expect(financePaid()).toBe(1);
    expect(count(db, "payments", (p) => p.reference === REF)).toBe(1);
    expect(count(db, "paynow_order_settled", () => true)).toBe(1);
  });

  it("concurrent webhook, browser-poll and reconciliation workers converge on one settlement", async () => {
    const webhook = await loadSettle();
    const poll = (await freshModules()).paynowOrder.settlePaidOrder;
    const sweep = (await freshModules()).paynowOrder.settlePaidOrder;
    const s1 = await sessionArg();
    const s2 = (await freshModules()).paynowOrder.toSessionRow(db.rows.paynow_sessions[0])!;
    const s3 = (await freshModules()).paynowOrder.toSessionRow(db.rows.paynow_sessions[0])!;

    await Promise.all([webhook(s1), poll(s2), sweep(s3)]);

    expect(count(db, "payments", (p) => p.reference === REF)).toBe(1);
    expect(financePaid()).toBe(1);
    expect(count(db, "paynow_order_settled", () => true)).toBe(1);
    expect(db.rows.paynow_settlements.filter((j) => j.reference === REF).length).toBe(1);
    expect(count(db, "notifications", (n) => n.link === "#/orders/11")).toBe(1);
  });

  it("a live claim (fresh lease) blocks every other worker — takeover happens only after expiry", async () => {
    seed(
      [
        {
          id: 1,
          reference: REF,
          order_id: 11,
          status: "pending",
          attempts: 1,
          claim_token: null,
          lease_expires: null,
          last_error: null,
          created_at: FRESH,
          updated_at: FRESH,
        },
      ],
      [
        {
          id: 1,
          reference: REF,
          epoch: 1,
          claim_token: "active-worker",
          lease_expires: FRESH_LEASE, // live
          created_at: FRESH,
        },
      ],
    );
    const other = await loadSettle();
    await other(await sessionArg());
    // blocked — the active claimant owns it; nothing was written
    expect(count(db, "payments", () => true)).toBe(0);
    expect(financePaid()).toBe(0);
    expect(count(db, "paynow_order_settled", () => true)).toBe(0);
    expect(journal()?.status).toBe("pending"); // untouched, still owned
    expect(ledger()?.claim_token).toBe("active-worker"); // lease authority untouched
    expect(db.rows.paynow_settlement_claims.length).toBe(1); // no takeover row added

    // the ledger lease expires → takeover now proceeds and completes
    db.rows.paynow_settlement_claims[0].lease_expires = OLD;
    const taker = (await freshModules()).paynowOrder.settlePaidOrder;
    await taker(await sessionArg());
    expect(journal()?.status).toBe("done");
    expect(financePaid()).toBe(1);
  });

  it("recovery after repeated webhook delivery following completion writes nothing", async () => {
    const settle = await loadSettle();
    await settle(await sessionArg());
    expect(journal()?.status).toBe("done");

    const writesBefore = {
      payments: count(db, "payments", () => true),
      notifications: count(db, "notifications", () => true),
      audits: count(db, "audit_events", () => true),
    };
    for (let i = 0; i < 3; i++) {
      const repeat = (await freshModules()).paynowOrder.settlePaidOrder;
      await repeat(await sessionArg());
    }
    expect(count(db, "payments", () => true)).toBe(writesBefore.payments);
    expect(count(db, "notifications", () => true)).toBe(writesBefore.notifications);
    expect(count(db, "audit_events", () => true)).toBe(writesBefore.audits);
  });

  it("the settlement plane never issues a DELETE — the claim protocol is ACL-clean (CREATE/READ/UPDATE only)", async () => {
    const settle = await loadSettle();
    await settle(await sessionArg());
    expect(journal()?.status).toBe("done");

    // every records-API call the settlement plane made: no DELETE, and
    // no write outside CREATE (POST) / UPDATE (PATCH) — the protocol runs
    // inside the committed paynow_* ACLs and never destroys evidence.
    const deletes = db.calls.filter(
      (c) => c.method === "DELETE" && /paynow_settlement/.test(c.url),
    );
    expect(deletes).toHaveLength(0);
    const settlementWrites = db.calls.filter(
      (c) => /paynow_settlement/.test(c.url) && c.method !== "GET",
    );
    expect(settlementWrites.length).toBeGreaterThan(0);
    for (const call of settlementWrites) {
      expect(["POST", "PATCH"]).toContain(call.method);
    }
  });
});
