# TENGASELL-PAY-R1-SECURITY-01-R2 — Evidence Record

> **Addendum (2026-12-07, TENGASELL-PAY-R1-SECURITY-01-R3):** two claims in
> this record are corrected by the independent review and superseded by R3.
> (1) §B §3's takeover design ("DELETE + re-INSERT arbitrated by the
> `UNIQUE(reference)` index — DB-enforced CAS") was **not provable against
> the real TrailBase runtime**: the committed ACL grants only
> CREATE/READ/UPDATE on `paynow_settlements`, no DELETE. R2's 87/87 suite
> result was **emulator-grade** for that mechanism (the emulator did not
> enforce authorization). R3 replaces it with the append-only epoch-CAS
> claim ledger (`paynow_settlement_claims`, migration `U1000000009`) —
> INSERT-only, UNIQUE(reference, epoch), never DELETE — proven on a real
> TrailBase v0.35.1 instance by the R3 drill (8/8). (2) §D's environment
> limitation note stands and is now stronger: the settlement plane's
> real-runtime proof is the R3 drill, not this report's suite. See
> `ops/reports/paynow-r3-report.md` and `docs/PAYNOW.md` §10.

**Programme:** TENGASELL-PAY-R1-SECURITY-01-R2 (payment settlement hardening, CI enforcement, certification readiness)
**Branch:** `feat/tengasell-paynow-completion` (PR #24)
**Base SHA:** `bcb95ccfdd863ccd7ad543d4edd93f11b58afd56` (the previously verified candidate)
**Environment note:** the local environment was recycled between sessions; the working tree was re-cloned from GitHub, custody re-verified at `bcb95cc` (0/0 with origin), and the one previously-uncommitted file (`.github/workflows/ci.yml`, blob `68624b5df5d5e18912d6de9bea9569e3f95f60e2`) was reconstructed byte-exactly (blob SHA re-verified after reconstruction).

---

## A. Source custody

| Item | Value |
| --- | --- |
| Starting SHA | `bcb95ccfdd863ccd7ad543d4edd93f11b58afd56` |
| Final SHA | *(filled at publication — see PR #24 head)* |
| Branch | `feat/tengasell-paynow-completion` |
| Remote sync at start | 0 ahead / 0 behind `origin/feat/tengasell-paynow-completion` |
| Working tree at start | 1 modified file (`ci.yml`, the preserved unpublished CI lane) |
| Stashes / untracked | 0 / 0 |

## B. Defect-by-defect remediation

### §2 (P0) — Multiple financial settlements for one order

- **Root cause:** settlement keyed idempotency on the *payment reference* only; a second *distinct* successful gateway reference for an already-settled order re-ran the settlement steps (second payments row, second finance `order.paid`, duplicate escrow funding).
- **Files:** `src/lib/server/paynow-order.ts`; migration `U1000000008__paynow_settlement_guards.sql`; `mini-services/trailbase-db/traildepot/config.textproto`; tests in `tests/paynow/order-invariant.test.ts`.
- **Implementation:** `paynow_order_settled` marker (order_id PRIMARY KEY + UNIQUE reference); steps→marker→side-effects ordering; finance + notification emitted by the marker owner only; duplicate reference → durable exception path (journal `duplicate_payment`, `paynow:duplicate-payment` audit row, finance `paynow.duplicate-payment` exception event).
- **Tests:** 5 cases in `order-invariant.test.ts` — repeated same-reference delivery; sequential distinct reference (no second payments row, exception raised, evidence intact); concurrent distinct references (one authoritative settlement + one exception); partial failure between order update/payment/finance (recovered exactly once, finance fired once); repeated settlement events → exactly one `order.paid` emission.
- **Outcome:** PASS (87/87 suite).

### §3 (P0) — Non-atomic stale-claim takeover

- **Root cause:** claim freshness was a read-then-write on `updated_at`; two processes could both consider a claim stale and both proceed.
- **Files:** `src/lib/server/paynow-order.ts`, `src/lib/server/trailbase-admin.ts` (`tbDelete`), migration `U1000000008`; tests in `tests/paynow/claim-exclusivity.test.ts`.
- **Implementation:** claim = random `claim_token` + `lease_expires`; takeover = DELETE + re-INSERT arbitrated by the `UNIQUE(reference)` index (DB-enforced CAS); completion writes token-checked; failed attempts expire their own lease; pre-R2 rows (NULL token) takeover-eligible.
- **Tests:** 6 cases — two workers racing an expired claim (exactly one settles); crash after ownership with payment write surviving (recovered once); stale worker resuming after lease expiry (no duplicate side effects); concurrent webhook/poll/sweep convergence; live lease blocks others until expiry; repeated webhook delivery post-completion writes nothing.
- **Outcome:** PASS.

### §4 (P0) — Simulated payments in production

- **Root cause:** engine gate `simulatedPaymentsAllowed()` returned the explicit `ALLOW_SIMULATED_PAYMENTS` value regardless of `NODE_ENV`; BFF `PAYNOW_ALLOW_MOCK=1` could enable mock approval in production.
- **Files:** `mini-services/trade-engine/pay-gate.ts`; `src/lib/server/paynow.ts`; `src/lib/server/services-spawn.ts`; tests in `tests/paynow/mock-safety.test.ts`.
- **Implementation:** `PAYMENT_ENV` (production | staging | dev, NODE_ENV fallback) policy; production: simulation prohibited regardless of any flag; staging: explicit opt-in flag required (the isolated demo authority); dev: unchanged. Engine + BFF enforce independently; engine spawn passes resolved env + explicit flag (defence in depth).
- **Tests:** production + flag → sandbox 403 + initiate 503; staging + flag → allowed; staging without flag → blocked; engine matrix incl. `PAYMENT_ENV=production + ALLOW_SIMULATED_PAYMENTS=1` → false; `paymentEnvironment` precedence.
- **Outcome:** PASS. Note: the previous R6 production demo opt-in (`PAYNOW_ALLOW_MOCK=1` under NODE_ENV=production) is deliberately withdrawn — demo deployments must use `PAYMENT_ENV=staging`.

### §5 (P1) — 48h recovery window gap

- **Root cause:** recovery lane filtered sessions by `updated_at >= now−48h` — paid-but-unsettled sessions older than 48h were silently unrecoverable.
- **Files:** `src/lib/server/paynow-reconcile.ts`; tests in `tests/paynow/recovery-window.test.ts`.
- **Implementation:** recovery is journal-driven (`status = pending`) with no age cutoff; payment-SLA (48h) separated from retention; aged still-pending settlements → durable `paynow:recovery-exception` audit row (deduped by session id) + journal `last_error`; safety net for paid sessions with no journal row.
- **Tests:** 6 cases — 1h / 49h / 7d recovery; persistent outage → exception raised exactly once then recovery after outage clears; missing webhook + offline buyer (safety net); completed journal → cheap no-op.
- **Outcome:** PASS.

### §6 (P0) — CI lane publication

- The preserved 34-line `paynow-security` lane (blob `68624b5d…`) is reconstructed byte-exactly and committed with this batch; publication of the workflow file was attempted through the authenticated transport and **failed with 403 "refusing to allow a GitHub App to create or update workflow … without `workflows` permission"** — the same transport limitation previously reported. Per the moderator's instruction, no authorization bypass: the exact single Owner action (commit + push of the preserved file) is documented in the PR description. The lane's content, syntax (validated locally against the working tree) and placement are final; only the transport gate remains.
- The lane runs the full 10-file/87-case suite at every head; no `continue-on-error`; branch-protection recommendation documented in §8 below.

### §7 (P0) — Migration certification

- **Harness:** `ops/paynow-migration-cert.ts` (node, disposable SQLite copies only — never production or shared staging).
- **Results (12/12 PASS):** clean install U1→U8 (all objects created); upgrade from the live recovered DB state (U7→U8; data intact, 4 payments rows unchanged — no backfill required); duplicate non-empty `payments.reference` rejected; multiple `''` classic references allowed; marker PK + reference UNIQUE enforced; NULL leases valid; rollback drill (objects dropped + re-created; ALTERs documented one-time, columns persist harmlessly).

## C. Database & financial safety summary

- **Invariant:** one authoritative settlement per order (DB PRIMARY KEY); one payments row per gateway reference (partial unique index); one escrow funding per order (marker-gated emission + finance-side idempotent `fundEscrow`).
- **Replay:** duplicate webhooks / polls / sweeps converge via journal + marker + token checks; repeat delivery after completion writes nothing.
- **Recovery:** journal-driven, no age cutoff; crash windows (order patch / payments / marker / finance) all healable; duplicate gateway payments preserved as actionable exceptions.

## D. Test evidence (commands actually executed)

| Command | Result |
| --- | --- |
| `npx vitest run` (final, extended suite) | 10 files / **87 passed** (2.7s) |
| `node ops/paynow-migration-cert.ts` | **12/12 certifications passed**, exit 0 |
| `npx tsc --noEmit` | 9 errors — all pre-existing baseline in `mini-services/trade-engine/index.ts` (untouched); **0 errors in changed files** |
| `npx eslint <changed files>` | **0 problems** |

Environment limitations: all payment tests run on in-memory emulators (no database, no network, no DOM) — **emulator-grade verification, not gateway certification**; no real Paynow merchant account, no live transactions, no Android/iOS runtime evidence for this batch. Migration proofs use real SQLite on disposable copies of the shipped seed database.

## E. Scope audit — changed files

`src/lib/server/paynow-order.ts`, `src/lib/server/paynow-reconcile.ts`, `src/lib/server/paynow.ts`, `src/lib/server/services-spawn.ts`, `src/lib/server/trailbase-admin.ts`, `mini-services/trade-engine/pay-gate.ts`, `mini-services/trailbase-db/traildepot/migrations/main/U1000000008__paynow_settlement_guards.sql` (new), `mini-services/trailbase-db/traildepot/config.textproto`, `tests/paynow/test-utils.ts`, `tests/paynow/settlement-durable.test.ts`, `tests/paynow/mock-safety.test.ts`, `tests/paynow/order-invariant.test.ts` (new), `tests/paynow/claim-exclusivity.test.ts` (new), `tests/paynow/recovery-window.test.ts` (new), `ops/paynow-migration-cert.ts` (new), `docs/PAYNOW.md`, `CHANGELOG.md`, `.env.example`, `.github/workflows/ci.yml` (the preserved lane). No unrelated files touched.

## F. §8 — The four original review findings

| # | Original defect | Corrective location | Negative test | Residual risk | Recommendation |
| --- | --- | --- | --- | --- | --- |
| 1 | Unauthorized payment-status access | `api/paynow/poll` auth + party visibility (commit `9ebf3bb`) | `poll-access.test.ts` (11 cases) | none known | **ACCEPT** |
| 2 | Unfair reconciliation batching | sweep cursor wrap (commit `e85c4d6`) | `reconcile-fairness.test.ts` (5 cases) | none known | **ACCEPT** |
| 3 | Settlement recovery failure after paid-session transitions | journal + recovery lane (`8cc1ada`, `c45aa24`; now R2 §3 claim leases + marker) | `settlement-durable.test.ts` (8) + `claim-exclusivity.test.ts` (6) + `order-invariant.test.ts` (5) | none known | **ACCEPT** |
| 4 | Permanent browser polling termination on transient errors | return-poll bounded retry (commit `d1b9490`) | `client-recovery.test.ts` (10 cases) | none known | **ACCEPT** |

Threads remain unresolved on the PR pending the independent reviewer's acceptance — per the moderator's instruction, test passage alone does not close them.

## G. §9 — Customer API privacy boundary

Verified the three customer surfaces remain minimal: initiate → `{ok, redirectUrl, mode, orderId}` (no pollUrl, no reference, no hash material); poll → status/reference/amount/method/masked-phone/orderId/title/payBy (masked display hint only); sandbox → `{ok, status, orderId, amount}`. Completion is server-verified (journal + marker), never browser-reported. The new journal/marker tables are admin-only in the TrailBase ACL and no customer route exposes them. No changes were required — the R2 settlement rework never widened these surfaces. The Pay 2.0 visual redesign is deliberately not undertaken (out of scope; recorded as an integration dependency on the existing minimal DTOs).

## H. Remaining risks

1. **Gateway certification** — all verification is emulator + isolated-DB grade; the real Paynow merchant account, live integration keys and webhook-drop drills remain the go-live gate (docs/PAYNOW.md §3).
2. **Branch protection** — the `paynow-security` lane must be configured as a required status check by the Owner (settings/branches → required checks → `Paynow security suite (blocking)`) before merge; this cannot be verified from the implementation side.
3. **Workflow transport** — the authenticated transport still lacks the `workflows` scope; the CI lane file needs the single documented Owner action.
4. **Pre-existing lint/typecheck baseline debt** in `trade-engine/index.ts` (non-blocking lane) — unchanged, out of R2 scope.
5. **Emulator fidelity** — the records-API emulator mirrors the subset the app uses (incl. unique-violation semantics); a divergence in real TrailBase response shapes would surface at integration time, not in the suite.

## I. Independent review request

`@11-eleven-skm` — please review the final exact HEAD (per PR #24): financial consistency (order-invariant + claim exclusivity), production fail-closed policy, the `paynow-security` CI lane, and the migration certification evidence above.
