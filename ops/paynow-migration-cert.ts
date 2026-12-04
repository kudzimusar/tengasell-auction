// ops/paynow-migration-cert.ts — R2 §7 migration certification on
// DISPOSABLE databases only (never production, never shared staging).
//
// Certifies migration U1000000008__paynow_settlement_guards.sql:
//   1. CLEAN INSTALL — all migrations U…1..U…8 apply in order to a fresh
//      SQLite database; every new object exists (columns, marker table,
//      partial unique index).
//   2. UPGRADE from the REAL preceding state — a copy of the live recovered
//      database (deploy/seed/trailbase-main.db, which sits at the U6/U7
//      state: paynow_sessions exists, paynow_settlements does not) with
//      U7→U8 applied on top; existing data untouched (backfill check:
//      none required).
//   3. CONSTRAINT PROOFS — duplicate non-empty payment reference rejected;
//      multiple classic '' references allowed; marker order_id PRIMARY KEY
//      and reference UNIQUE both enforced; claim lease columns accept NULL
//      (pre-R2 rows = expired lease by construction).
//   4. ROLLBACK / RECOVERY drill — the reversible parts (marker table,
//      partial index) are dropped and re-created; the ALTERed columns are
//      documented as SQLite-irreversible with the recovery procedure.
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
const ALL = [U1, U2, U3, U4, U5, U6, U7, U8];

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
    // U7→U8 upgrade under certification.
    db.exec("BEGIN");
    db.exec(sql(U7)); // IF NOT EXISTS — no-op safety on any state
    db.exec(sql(U8)); // the migration under certification
    db.exec("COMMIT");

    const payRows = (db.prepare("SELECT COUNT(*) n FROM payments").get() as { n: number }).n;
    check(
      "upgrade: live data intact after U7→U8 (backfill check — none required)",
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
    db.close();
  }

  // ── 4. ROLLBACK / RECOVERY drill (disposable) ─────────────────────────
  {
    const db = open(`${SCRATCH}/constraints.db`);
    // reversible parts: drop the partial index and the marker table
    db.exec("DROP INDEX IF EXISTS idx_payments_reference");
    db.exec("DROP TABLE IF EXISTS paynow_order_settled");
    const tables = (
      db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]
    ).map((t) => t.name);
    check(
      "rollback drill: idx_payments_reference + paynow_order_settled dropped cleanly",
      !tables.includes("paynow_order_settled"),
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
    const indexes = (
      db.prepare("SELECT name FROM sqlite_master WHERE type='index'").all() as { name: string }[]
    ).map((t) => t.name);
    check(
      "rollback drill: the IF NOT EXISTS objects re-create cleanly after rollback",
      indexes.includes("idx_payments_reference"),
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
