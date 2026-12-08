# TENGASELL-BACKEND-READINESS-01 — EXECUTION PLAN

**Programme:** `TENGASELL-BACKEND-READINESS-01` (11-11 TECH Programme Moderator)
**Branch family:** `integration/tengasell-backend-readiness-01-*`, base `feat/tengasell-paynow-r4-integration` @ `3906b039`
**Scope:** backend integration readiness of the Paynow R4/R5 stack — security property convergence, commercial policy, database recovery, and an executable end-to-end UAT journey on the real services.

## §0 Custody and provenance

- The original 7-commit chain `integration/r5-candidate` (head `d4108dfb`, base `3906b039`) was never pushed; the executing sandbox was recycled. Archive forensics (PR #27 `ARCHIVE-FORENSICS.md`) proved the published custody archive corrupted and patches 0001–0005 unrecoverable.
- **This branch is a RECONSTRUCTION** on the same verified base. Patch 0006 (gateway trailing-slash fix + drivers) is recovered byte-exact and its lines are incorporated verbatim; patch 0007 metadata is preserved. Everything else is re-implemented from the governing requirements and is NOT byte-identical to the lost original. See `TENGASELL-BACKEND-READINESS-01-LR02.md` for the reconstruction report.
- PR #27 (`integration/tengasell-backend-readiness-01-r1` @ `a4f5db9`) is preserved untouched as recovery evidence only.
- **Publication discipline (LR02):** the source was pushed to GitHub immediately after reconstruction, BEFORE the evidence phase — a sandbox recycle can no longer lose the implementation.

## §1 Security — SEC-01 property convergence (P0)

The public gateway is the only browser-reachable surface; the properties it
must guarantee simultaneously (all fail-closed, all regression-tested):

| # | Property | Enforcement |
|---|----------|-------------|
| P1 | Privileged service ports (3006 finance / 3007 trust / 3008 govern) refused | `scripts/gateway-rules.mjs` `PRIVILEGED_PORTS` — two-key opt-in (`GATEWAY_ALLOW_PORTS` + `GATEWAY_ALLOW_INTERNAL`) |
| P2 | Internal path shapes never proxied | `normalizeEdgePath` — traversal (`..`) refused; `/internal` + `/admin` prefixes refused after decode/collapse; malformed percent-encoding refused |
| P3 | Leading-slash authority smuggling refused | request paths are root-relative collapsed before WHATWG parsing (`//x` cannot become a host) |
| P4 | Internal assertion headers stripped | `x-tgs-admin` / `x-tgs-user` / `x-tgs-internal*` / `x-tgs-service` removed at the edge |
| P5 | Service identity fail-closed | BFF **and** trade-engine require `ADMIN_PASSWORD` from the environment — the public seed password is no fallback anywhere |
| P6 | Socket.IO trailing-slash compatibility | the transform preserves the trailing slash (`/socket.io/` mounts with one) — recovered regression from patch 0006 |

Tests: `node --test scripts/gateway-rules.test.mjs` — 18 tests including the
journey-recovered trailing-slash regression.

## §2 Finance — versioned commercial policy

- **Provisional 5% commission on the winning bid only** (`fee_pct 0.05`, basis = item price; shipping never commissions — shipping-liability separation: the courier fee passes through escrow to the seller uncommissioned).
- **Explicit synthetic 0% tax placeholder** (`vat_pct 0`) — no tax authority certified; a real rate is an owner decision.
- **Versioned commercial policy snapshot**: every change to the live config appends an immutable row in `commercial_policy_versions` (full JSON snapshot + effective_at); the predecessor is stamped `superseded_at` and never mutated again.
- **Historical policy preservation**: each `order_finance` row stamps the `policy_version` that governed its fee computation; releases re-derive the split from the governing version, so a mid-flight policy change cannot reprice an already-funded order.
- **Correct ledger treatment of zero-value entries**: zero-value legs are omitted, not booked and not errors (`ledger_entries` CHECK(amount_cents > 0) enforced at storage; the writer filters zero legs — the 0% VAT books no VAT leg and the transaction stays balanced).
- **Buyer payment, escrow, payout and ledger reconciliation** and **duplicate-settlement protections**: escrow may only hold the collection (`amount_mismatch` refusal); balanced double-entry per `balanced_tx`; idempotency keys `ESC-<orderId>` / `REL-<orderId>`; the whole book verifies via `verifyLedger()` (FIN-009).

Certification: `bun ops/readiness/finance-policy-cert.mjs` (C1–C8, throwaway store).

## §3 Database and recovery — six authoritative SQLite stores

| # | Store | Path control |
|---|-------|--------------|
| 1 | Prisma platform (Next.js app) | `DATABASE_URL` |
| 2 | TrailBase records depot | `--depot` (file-level store) |
| 3 | finance | `FINANCE_DB_PATH` |
| 4 | comms | `COMMS_DB_PATH` |
| 5 | trust | `TRUST_DB_PATH` |
| 6 | govern | `GOVERN_DB_PATH` |

All paths are environment-configurable; the isolated stack drives them into
`/home/z/tgs-integ/staging/db/` + `staging/traildepot` (see `stack-up.sh`).

- **Non-destructive isolated restoration**: `ops/readiness/backup-six-stores.mjs` (VACUUM INTO snapshots for the SQLite stores, WAL-checkpointed file copy for the depot, SHA-256 receipt) and `ops/readiness/restore-isolated.mjs` (restores into a fresh throwaway tree — live stores untouched — boots a disposable TrailBase against the restored depot, and verifies).
- **Cross-database business-state verification**: records `orders.final_price` ↔ finance `order_finance.item_price_cents`, buyer/seller agreement across planes, receipt = escrow, ledger balanced, policy versions preserved.
- **Backup integrity and recovery evidence**: `integrity_check` on every restored store + BACKUP-RECEIPT.json hashes.

## §4 End-to-end UAT — the isolated journey

`ops/readiness/journey.mjs` drives the REAL stack (gateway → BFF, TrailBase,
trade-engine socket.io, finance) with three synthetic participants
(`readybuyer01`, `readybuyer02`, `readyseller01` — seeded into the disposable
depot copy only):

1. §0 edge security baseline (unauthorized, port, path, header-spoofing negatives)
2. §3 concurrent bidding (two simultaneous `bid:place`)
3. §4 anti-snipe late bid inside the final window (extension observed)
4. §5 natural close — ONE authoritative winner and ONE order (exactly-once)
5. §6 negative authorization tests (non-winner/anonymous cannot pay)
6. §7 simulated payment via the real BFF Paynow route + idempotent approval replay
7. §8 money coherence across every plane (payment = receipt = escrow = ledger, versioned fees)

Then `ops/readiness/deliver-release.mjs <orderId>` (ship → deliver → dispute
window → finance sweep releases escrow; the version-gated ledger split
observable), `ops/readiness/stack-restart.sh` (kill/restart every service by
port), `ops/readiness/post-restart-verify.mjs <orderId>` (cold-restart
persistence), and §3's restore driver.

No hard-coded production credentials: the disposable staging password
(`Readiness#2026`) exists only in the throwaway depot copy + the isolated
drivers; production secrets are supplied by environment, never by repository.

## §5 Gate register

| Gate | Name | Evidence | State |
|------|------|----------|-------|
| 0 | isolated stack boot | `stack-up.sh` health table | CLOSED (this round) |
| 1 | cold-restart durability | `stack-restart.sh` + `post-restart-verify.mjs` | CLOSED (this round) |
| 2 | market journey (concurrent + anti-snipe + exactly-one order) | `journey.mjs` §2–§5 | CLOSED (this round) |
| 3 | payment + settlement (simulated, idempotent) | `journey.mjs` §6–§8 + `deliver-release.mjs` | CLOSED (this round) |
| 4 | six-store backup + isolated restoration | `backup-six-stores.mjs` + `restore-isolated.mjs` receipts | CLOSED (this round) |
| 5 | security + policy regression suites | `gateway-rules.test.mjs` (18) + `finance-policy-cert.mjs` (C1–C8) + `npx vitest run` | CLOSED (this round) |
| 6 | independent source review | LR02 return + Draft implementation PR | OPEN — moderator/owner |

## §6 Boundaries (unchanged)

- No merge, no `main`, no deployment, no production database, no live payments.
- PR #24 / PR #26 / PR #27 are never modified.
- All runtime evidence is generated on disposable staging stores under `/home/z/tgs-integ` and throwaway directories.
