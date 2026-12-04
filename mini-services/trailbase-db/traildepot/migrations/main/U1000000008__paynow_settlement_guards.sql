-- Paynow settlement guards — order-level settlement invariant + claim
-- leases (TENGASELL-PAY-R1-SECURITY-01-R2, §2/§3).
--
-- Three protections, all enforced by SQLite itself:
--
-- 1. paynow_order_settled — the authoritative per-order completion marker:
--    `order_id` is the PRIMARY KEY, so exactly ONE settlement may ever
--    complete for an order. The settlement steps run first; the marker
--    INSERT is the atomic instant the order becomes "settled", and the
--    UNIQUE(order_id) constraint is what makes a second distinct gateway
--    reference converge into the duplicate-payment exception path instead
--    of a second settlement. `reference` is also UNIQUE — the marker
--    doubles as the arbitration point for two workers settling the SAME
--    payment (same reference): exactly one row exists either way.
--
-- 2. claim_token + lease_expires on paynow_settlements — the claim lease.
--    Claim takeover is a DELETE-then-INSERT on the UNIQUE(reference) row:
--    the unique index is the compare-and-swap arbiter, so two workers
--    racing to take over the same stale claim cannot both win — SQLite
--    serializes the insert and the loser receives a constraint violation.
--    A stale worker that resumes after losing its lease can therefore
--    never overwrite a newer claimant's completed work: the completion
--    write is token-checked before it is applied.
--
-- 3. partial UNIQUE index on payments(reference) — gateway-payment rows
--    (reference <> '') become idempotent at the database level: a replayed
--    or concurrently duplicated settle for the same merchant reference
--    cannot insert a second payments row. Classic-method rows written by
--    the trade engine carry the default '' and are deliberately outside
--    the index (multiple allowed).
--
-- No backfill is required: existing paynow_settlements rows simply have
-- NULL claim_token / lease_expires, which the app treats as an expired
-- lease (takeover-eligible) — identical to the pre-R2 staleness rule.
-- Existing payments rows were checked for duplicate non-empty references
-- (none exist on the live database) before this index was introduced.

ALTER TABLE paynow_settlements ADD COLUMN claim_token TEXT;
ALTER TABLE paynow_settlements ADD COLUMN lease_expires TEXT;

CREATE TABLE IF NOT EXISTS paynow_order_settled (
  order_id     INTEGER PRIMARY KEY,
  reference    TEXT NOT NULL UNIQUE,
  completed_at TEXT NOT NULL
) STRICT;

CREATE UNIQUE INDEX IF NOT EXISTS idx_payments_reference
  ON payments(reference) WHERE reference <> '';
