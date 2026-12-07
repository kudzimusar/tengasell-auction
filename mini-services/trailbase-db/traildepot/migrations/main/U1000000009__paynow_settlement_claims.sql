-- Paynow settlement claims — append-only claim ledger (R3 §3).
--
-- TENGASELL-PAY-R1-SECURITY-01-R3 corrects the R2 claim-takeover design:
-- the previous mechanism took an expired claim over with a records-API
-- DELETE + re-INSERT, but the committed ACL for paynow_settlements
-- authorizes only CREATE, READ and UPDATE — the takeover was never
-- provable against the real TrailBase runtime (the in-memory emulator
-- did not enforce authorization).
--
-- The corrected protocol uses ONE append-only ledger row per claim epoch:
--
--   claim = INSERT INTO paynow_settlement_claims (reference, epoch, token,
--          lease_expires) with UNIQUE(reference, epoch)
--
--   · Initial acquisition  — epoch 1. Two workers racing for a fresh
--     reference both insert epoch 1; SQLite's UNIQUE constraint makes
--     exactly one succeed — the loser's insert fails (fail closed).
--   · Expired-lease takeover — read the current epoch E (lease expired),
--     insert epoch E+1. Two racing takers both insert E+1; UNIQUE
--     (reference, epoch) again admits exactly one claimant.
--   · Fencing — the CURRENT claimant is the row with the highest epoch.
--     Every financially significant write is separately fenced at the
--     database level: paynow_order_settled (order_id PRIMARY KEY — one
--     authoritative settlement per order, inserted BEFORE any financial
--     write, R3 §4) and payments (partial UNIQUE index on reference).
--     A worker that lost its lease can therefore never commit a second
--     authoritative settlement or a second payments row.
--   · Crash recovery — nothing is ever deleted: the ledger is append-only
--     evidence (claim history per reference), the journal row and the
--     marker row persist across crashes.
--   · Lease expiry on acknowledged failure — the failing claimant PATCHes
--     its own ledger row's lease_expires into the past so the next sweep
--     or replay can take over at once (UPDATE is ACL-authorized).
--
-- Least privilege: this table needs CREATE (claim), READ (current-epoch
-- lookup) and UPDATE (lease expiry on failure) only — no DELETE, ever:
-- payment evidence is never destroyed by the claim protocol.
--
-- No backfill is required: references with no ledger rows (pre-R3 rows)
-- simply have no current claim — their next settlement attempt inserts
-- epoch 1 and proceeds.

CREATE TABLE IF NOT EXISTS paynow_settlement_claims (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  reference     TEXT NOT NULL,
  epoch         INTEGER NOT NULL,
  claim_token   TEXT NOT NULL,
  lease_expires TEXT NOT NULL,
  created_at    TEXT NOT NULL,
  UNIQUE(reference, epoch)
) STRICT;

-- Current-claim lookup: highest epoch for a reference. An index on
-- (reference, epoch DESC) serves the ORDER BY epoch DESC LIMIT 1 query
-- the claim protocol issues on every settlement attempt.
CREATE INDEX IF NOT EXISTS idx_settlement_claims_current
  ON paynow_settlement_claims (reference, epoch DESC);
