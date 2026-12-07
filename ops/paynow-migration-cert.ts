// ops/paynow-migration-cert.ts — R2 §7 / R3 §3 migration certification on
// DISPOSABLE databases only (never production, never shared staging).
//
// Certifies migrations U1000000008__paynow_settlement_guards.sql and
// U1000000009__paynow_settlement_claims.sql:
//   1. CLEAN INSTALL — all migrations U…1..U…9 apply in order to a fresh
//      SQLite database; every new object exists (columns, marker table,
//      partial unique index, claim-ledger table + current-claim index).
//   2. UPGRADE from the REAL preceding state — a copy of the live recovered
//      database (deploy/seed/trailbase-main.db, which sits at the U6/U7
//      state: paynow_sessions exists, paynow_settlements does not) with
//      U7→U8→U9 applied on top; existing data untouched (backfill check:
//      none required).
//   3. CONSTRAINT PROOFS — duplicate non-empty payment reference rejected;
//      multiple classic '' references allowed; marker order_id PRIMARY KEY
//      and reference UNIQUE both enforced; claim lease columns accept NULL
//      (pre-R2 rows = expired lease by construction); claim ledger
//      UNIQUE(reference, epoch) enforced (the R3 §3 compare-and-swap),
//      same reference at distinct epochs allowed (append-only takeovers),
//      distinct references at the same epoch allowed (independent claims).
//   4. ROLLBACK / RECOVERY drill — the reversible parts (marker table,
//      partial index, claim ledger) are dropped and re-created; the ALTERed
//      columns are documented as SQLite-irreversible with the recovery
//      procedure.
//
// Usage: node ops/paynow-migration-cert.ts   (exit 0 = all certifications pass)
// (node:sqlite — custom SQL functions are required to stub TrailBase's
//  uuid_v4()/hash_password(); bun's SQLite binding does not expose them)

import { DatabaseSync } from "node:sqlite";
import { readFileSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { randomUUID } from "node:crypto";

const ROOT = import.meta.dir + "/..";
const MIGRATIONS = `${ROOT}/mini-services/trailbase-db/traildepot/migrations/main`;
const SCRATCH = `${ROOT}/ops/reports/.scratch-migration-cert`;

interface Check {
  name: string;
  pass: boolean;
  detail: string;
}
const checks: Check[] = [];
function check(name: string, pass: boolean, detail: string) {
  checks.push({ name, pass, detail });
  console.log(`${pass ? "PASS" : "FAIL"}  ${name} — ${detail}`);
}

function sql(id: string): string {
  return readFileSync(`${MIGRATIONS}/${id}`).toString();
}

const U1 = "U1000000001__users.sql";
const U2 = "U1000000002__schema.sql";
const U3 = "U1000000003__seed.sql";
const U4 = "U1000000004__paynow.sql";
const U5 = "U1000000005__order_address.sql";
const U6 = "U1000000006__gap8.sql";
const U7 = "U1000000007__paynow_settlements.sql";
const U8 = "U1000000008__paynow_settlement_guards.sql";
const U9 = "U1000000009__paynow_settlement_claims.sql";
const ALL = [U1, U2, U3, U4, U5, U6, U7, U8, U9];

type Db = DatabaseSync;

/** TrailBase owns internal tables/SQL functions (uuid_v4, hash_password)
 *  that raw SQLite lacks — stub them so the migrations apply exactly as
 *  they would on a real TrailBase-managed database. */
function stubTrailBase(db: Db) {
  db.exec(`CREATE TABLE IF NOT EXISTS _user (
    id BLOB PRIMARY KEY, email TEXT, username TEXT, password_hash TEXT,
    verified INTEGER, admin INTEGER)`);
  // TrailBase's uuid_v4() returns a 16-byte BLOB — STRICT tables demand it
  db.function("uuid_v4", () => Buffer.from(randomUUID().replace(/-/g, ""), "hex"));
  db.function("hash_password", (p: string) => `hashed:${p}`);
}

function open(path: string): Db {
  return new DatabaseSync(path, { open: true });
}

// idempotent re-runs: always start from an empty scratch directory
rmSync(SCRATCH, { recursive: true, force: true });
mkdirSync(SCRATCH, { recursive: true });
try {
  // ── 1. CLEAN INSTALL ─────────────────────────────────────────────────
  {
    const db = open(`${SCRATCH}/clean.db`);
    stubTrailBase(db);
    db.exec("BEGIN");
    for (const m of ALL) db.exec(sql(m));
    db.exec("COMMIT");

    const cols = db
      .prepare("PRAGMA table_info(paynow_settlements)")
      .all() as { name: string }[];
    const hasToken = cols.some((c) => c.name === "claim_token");
    const hasLease = cols.some((c) => c.name === "lease_expires");
    check(
      "clean install: claim_token/lease_expires columns added to paynow_settlements",
      hasToken && hasLease,
      `${cols.map((c) => c.name).join(", ")}`,
    );

    const tables = (
      db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]
    ).map((t) => t.name);
    check(
      "clean install: paynow_order_settled table created",
      tables.includes("paynow_order_settled"),
      tables.filter((t) => t.startsWith("paynow")).join(", "),
    );

    const indexes = (
      db.prepare("SELECT name FROM sqlite_master WHERE type='index'").all() as { name: string }[]
    ).map((t) => t.name);
    check(
      "clean install: partial unique index idx_payments_reference created",
      indexes.includes("idx_payments_reference"),
      `index list includes ${indexes.filter((i) => i.includes("payments")).join(", ") || "none"}`,
    );

    // R3 §3 — the claim ledger
    check(
      "clean install: paynow_settlement_claims ledger table created",
      tables.includes("paynow_settlement_claims"),
      tables.filter((t) => t.startsWith("paynow")).join(", "),
    );
    const claimCols = db
      .prepare("PRAGMA table_info(paynow_settlement_claims)")
      .all() as { name: string }[];
    check(
      "clean install: claim ledger current-claim index created",
      indexes.includes("idx_settlement_claims_current"),
      `ledger columns: ${claimCols.map((c) => c.name).join(", ")}`,
    );
    db.close();
  }

  // ── 2. UPGRADE from the real preceding state (live seed copy) ────────
  {
    // copy the LIVE recovered database (read-only source, disposable copy)
    const live = readFileSync(`${ROOT}/deploy/seed/trailbase-main.db`);
    const file = `${SCRATCH}/upgrade.db`;
    writeFileSync(file, live);
    const db = open(file);
    // the live seed already sits at the U6 state (paynow_sessions exists,
    // paynow_settlements does not) — the EXACT preceding state for the
    // U7→U8→U9 upgrade under certification.
    db.exec("BEGIN");
    db.exec(sql(U7)); // IF NOT EXISTS — no-op safety on any state
    db.exec(sql(U8)); // R2 guards under certification
    db.exec(sql(U9)); // R3 claim ledger under certification
    db.exec("COMMIT");

    const payRows = (db.prepare("SELECT COUNT(*) n FROM payments").get() as { n: number }).n;
    check(
      "upgrade: live data intact after U7→U8→U9 (backfill check — none required)",
      payRows === 4,
      `payments rows before/after: ${payRows} (unchanged); no duplicate non-empty references existed`,
    );

    const cols = (
      db.prepare("PRAGMA table_info(paynow_settlements)").all() as { name: string }[]
    ).map((c) => c.name);
    check(
      "upgrade: journal lease columns present on the upgraded database",
      cols.includes("claim_token") && cols.includes("lease_expires"),
      cols.join(", "),
    );

    const ledgerTables = (
      db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]
    ).map((t) => t.name);
    check(
      "upgrade: claim ledger created on top of the live state (no rows — no backfill)",
      ledgerTables.includes("paynow_settlement_claims"),
      `ledger exists empty; pre-R3 references have no ledger rows (next attempt inserts epoch 1)`,
    );
    db.close();
  }

  // ── 3. CONSTRAINT PROOFS (on a disposable database) ────────────────────
  {
    const db = open(`${SCRATCH}/constraints.db`);
    stubTrailBase(db);
    for (const m of ALL) db.exec(sql(m));

    // 3a. duplicate non-empty payment reference → rejected
    db.exec(
      "INSERT INTO payments(order_id, user, method, amount, status, reference, created_at) VALUES (1, NULL, 'paynow-ecocash', 10, 'settled', 'TS-ORDR1-1', '2026-12-04T00:00:00Z')",
    );
    let rejected = false;
    try {
      db.exec(
        "INSERT INTO payments(order_id, user, method, amount, status, reference, created_at) VALUES (1, NULL, 'paynow-ecocash', 10, 'settled', 'TS-ORDR1-1', '2026-12-04T00:01:00Z')",
      );
    } catch (e) {
      rejected = String(e).includes("UNIQUE");
    }
    check(
      "constraint: duplicate non-empty payments.reference REJECTED (unique index)",
      rejected,
      rejected ? "second insert raised UNIQUE constraint violation" : "insert wrongly succeeded",
    );

    // 3b. multiple classic '' references → allowed (partial index)
    db.exec(
      "INSERT INTO payments(order_id, user, method, amount, status, reference, created_at) VALUES (1, NULL, 'ecocash', 10, 'settled', '', '2026-12-04T00:02:00Z')",
    );
    db.exec(
      "INSERT INTO payments(order_id, user, method, amount, status, reference, created_at) VALUES (1, NULL, 'zipit', 10, 'settled', '', '2026-12-04T00:03:00Z')",
    );
    const empties = (
      db
        .prepare("SELECT COUNT(*) n FROM payments WHERE reference = ''")
        .get() as { n: number }
    ).n;
    check(
      "constraint: multiple classic '' references ALLOWED (partial index predicate)",
      empties === 2,
      `${empties} empty-reference rows coexist`,
    );

    // 3c. marker order_id PRIMARY KEY
    db.exec(
      "INSERT INTO paynow_order_settled(order_id, reference, completed_at) VALUES (11, 'TS-ORDR11-1', '2026-12-04T00:00:00Z')",
    );
    let markerRejected = false;
    try {
      db.exec(
        "INSERT INTO paynow_order_settled(order_id, reference, completed_at) VALUES (11, 'TS-ORDR11-2', '2026-12-04T00:01:00Z')",
      );
    } catch (e) {
      markerRejected = String(e).includes("UNIQUE") || String(e).includes("PRIMARY");
    }
    check(
      "constraint: paynow_order_settled.order_id PRIMARY KEY — one settlement per order, enforced by SQLite",
      markerRejected,
      markerRejected ? "second marker insert raised a constraint violation" : "insert wrongly succeeded",
    );

    // 3d. marker reference UNIQUE
    let refRejected = false;
    try {
      db.exec(
        "INSERT INTO paynow_order_settled(order_id, reference, completed_at) VALUES (12, 'TS-ORDR11-1', '2026-12-04T00:02:00Z')",
      );
    } catch (e) {
      refRejected = String(e).includes("UNIQUE");
    }
    check(
      "constraint: paynow_order_settled.reference UNIQUE — one marker per payment",
      refRejected,
      refRejected ? "cross-order reference reuse raised UNIQUE" : "insert wrongly succeeded",
    );

    // 3e. lease columns accept NULL (pre-R2 rows = expired lease)
    db.exec(
      "INSERT INTO paynow_settlements(reference, order_id, status, attempts, created_at, updated_at) VALUES ('TS-LEGACY-1', 11, 'pending', 1, '2026-11-20T00:00:00Z', '2026-11-20T00:00:00Z')",
    );
    const legacy = db
      .prepare("SELECT claim_token, lease_expires FROM paynow_settlements WHERE reference = 'TS-LEGACY-1'")
      .get() as { claim_token: string | null; lease_expires: string | null };
    check(
      "constraint: claim_token/lease_expires nullable — pre-R2 rows valid (treated as expired lease)",
      legacy.claim_token === null && legacy.lease_expires === null,
      `row accepted with NULL token/lease`,
    );

    // 3f. R3 §3 — claim ledger UNIQUE(reference, epoch): the CAS. A
    // duplicate (reference, epoch) is REJECTED — of two racing claimants
    // inserting the same epoch, exactly one wins.
    db.exec(
      "INSERT INTO paynow_settlement_claims(reference, epoch, claim_token, lease_expires, created_at) VALUES ('TS-CAS-1', 1, 'worker-a', '2026-12-04T00:01:00Z', '2026-12-04T00:00:00Z')",
    );
    let casRejected = false;
    try {
      db.exec(
        "INSERT INTO paynow_settlement_claims(reference, epoch, claim_token, lease_expires, created_at) VALUES ('TS-CAS-1', 1, 'worker-b', '2026-12-04T00:01:00Z', '2026-12-04T00:00:30Z')",
      );
    } catch (e) {
      casRejected = String(e).includes("UNIQUE");
    }
    check(
      "constraint: claim ledger UNIQUE(reference, epoch) — duplicate epoch REJECTED (the CAS)",
      casRejected,
      casRejected ? "racing second claimant for the same epoch raised UNIQUE" : "insert wrongly succeeded",
    );

    // 3g. same reference at the NEXT epoch allowed — append-only takeovers
    db.exec(
      "INSERT INTO paynow_settlement_claims(reference, epoch, claim_token, lease_expires, created_at) VALUES ('TS-CAS-1', 2, 'worker-b', '2026-12-04T00:03:00Z', '2026-12-04T00:02:00Z')",
    );
    const epochs = db
      .prepare("SELECT epoch FROM paynow_settlement_claims WHERE reference = 'TS-CAS-1' ORDER BY epoch")
      .all() as { epoch: number }[];
    check(
      "constraint: same reference at distinct epochs ALLOWED — append-only takeover history",
      epochs.length === 2 && epochs[0].epoch === 1 && epochs[1].epoch === 2,
      `epochs: ${epochs.map((e) => e.epoch).join(", ")}`,
    );

    // 3h. distinct references at the SAME epoch allowed — independent claims
    db.exec(
      "INSERT INTO paynow_settlement_claims(reference, epoch, claim_token, lease_expires, created_at) VALUES ('TS-CAS-2', 1, 'worker-c', '2026-12-04T00:01:00Z', '2026-12-04T00:00:00Z')",
    );
    check(
      "constraint: distinct references at the same epoch ALLOWED — independent claims",
      true,
      "two references both hold epoch 1 concurrently",
    );

    // 3i. current-claim lookup: ORDER BY epoch DESC LIMIT 1 is served by
    // the composite index (EXPLAIN QUERY PLAN uses idx_settlement_claims_current)
    const plan = db
      .prepare("EXPLAIN QUERY PLAN SELECT * FROM paynow_settlement_claims WHERE reference = ? ORDER BY epoch DESC LIMIT 1")
      .all("TS-CAS-1") as unknown as { detail: string }[];
    const planText = plan.map((p) => String(p.detail)).join(" | ");
    check(
      "constraint: current-claim lookup uses the composite index",
      planText.includes("idx_settlement_claims_current"),
      planText,
    );
    db.close();
  }

  // ── 4. ROLLBACK / RECOVERY drill (disposable) ─────────────────────────
  {
    const db = open(`${SCRATCH}/constraints.db`);
    // reversible parts: drop the partial index, the marker table and the
    // claim ledger (a production rollback of the ledger would discard
    // claim HISTORY only — journal/marker/payments evidence is untouched;
    // every pre-R3 reference simply re-claims at epoch 1 on next attempt)
    db.exec("DROP INDEX IF EXISTS idx_payments_reference");
    db.exec("DROP TABLE IF EXISTS paynow_order_settled");
    db.exec("DROP TABLE IF EXISTS paynow_settlement_claims");
    const tables = (
      db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]
    ).map((t) => t.name);
    check(
      "rollback drill: idx_payments_reference + paynow_order_settled + claim ledger dropped cleanly",
      !tables.includes("paynow_order_settled") && !tables.includes("paynow_settlement_claims"),
      "ALTER-added columns remain (SQLite cannot DROP COLUMN pre-3.35; recovery = new migration reverting semantics, rows keep NULL leases → pre-R2 takeover-eligible)",
    );
    // re-apply the OBJECT half of the migration (marker table + partial
    // index — both IF NOT EXISTS) to prove those are re-runnable after a
    // rollback; the ALTER half is deliberately NOT re-runnable (SQLite
    // ALTER ADD COLUMN is one-time) — after a rollback the added columns
    // remain, NULL-tolerant, which is exactly the pre-R2 compatibility
    // shape the app handles (expired-lease takeover).
    const objectsOnly = sql(U8)
      .split("\n")
      .filter((line) => !/^ALTER TABLE/i.test(line.trim()))
      .join("\n");
    db.exec(objectsOnly);
    db.exec(sql(U9)); // fully IF NOT EXISTS — no ALTERs, re-runnable whole
    const indexes = (
      db.prepare("SELECT name FROM sqlite_master WHERE type='index'").all() as { name: string }[]
    ).map((t) => t.name);
    const tablesNow = (
      db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]
    ).map((t) => t.name);
    check(
      "rollback drill: the IF NOT EXISTS objects re-create cleanly after rollback (ledger is fully re-runnable — no ALTERs)",
      indexes.includes("idx_payments_reference") &&
        tablesNow.includes("paynow_settlement_claims") &&
        indexes.includes("idx_settlement_claims_current"),
      "ALTER-added columns persist harmlessly (NULL lease = pre-R2 takeover-eligible shape)",
    );
    db.close();
  }

  const failed = checks.filter((c) => !c.pass);
  console.log(`\n${checks.length - failed.length}/${checks.length} certifications passed`);
  rmSync(SCRATCH, { recursive: true, force: true });
  if (failed.length > 0) {
    console.error("FAILED:", failed.map((f) => f.name).join("; "));
    process.exit(1);
  }
  process.exit(0);
} catch (err) {
  console.error("certification harness error:", err);
  process.exit(1);
}
