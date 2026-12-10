# G6G8 — SOURCE-CUSTODY AND INTEGRATION REGISTER

**Programme:** TENGASELL-BACKEND-READINESS-01 — G6G8
**Prepared:** 2026-12-10 (UTC) · **Custodian:** the integration specialist (single integration custodian owns the combined candidate, per the task book §3)

## §1 The verified starting reference (read from the remote, not assumed)

| Item | Observed state (2026-12-10) |
|---|---|
| PR #28 (reconstructed implementation) | open Draft, head `9b0d5ff5d2f0dc5bde4e50945c47eb76e004aaa0`, branch `integration/tengasell-backend-readiness-01-r2`, 27 commits, mergeable clean |
| R5 parent | `3906b039` (base branch `feat/tengasell-paynow-r4-integration` — matches the task book reference) |
| LR03 evidence on PR #28 | drivers `finance-atomicity-cert.mjs` (A1–A13) + `finance-policy-cert.mjs` (§4A-corrected) + receipts (112/112, 15/15) present on the branch — the G6G8 task book's premise verified true at the actual remote. |
| PR #27 | source-recovery evidence only, untouched |
| Files read at the exact HEAD (per the task book §3 list) | `ops/readiness/TENGASELL-BACKEND-READINESS-EXECUTION-PLAN.md`, `TENGASELL-BACKEND-READINESS-01-LR02.md`, `SHIPPING-POLICY.md`, `finance-atomicity-cert.mjs`, `finance-policy-cert.mjs`, `receipts/`, `mini-services/service-auth.ts`, `finance-service/*`, `trade-engine/*`, `trailbase-db/traildepot/*`, `ops/preview/RUNBOOK.md`, `docs/REAL_STACK.md`, `docs/DEPLOY_FLY.md` |

**Custody conclusion:** the remote HEAD had NOT changed from the task book's source authority (`9b0d5ff`). No reconciliation was required; the G6G8 branch was created FROM that exact HEAD.

## §2 The G6G8 integration candidate (this branch)

| Item | Value |
|---|---|
| Branch | `integration/tengasell-backend-readiness-01-g6g8` (created from `9b0d5ff`, never force-pushed) |
| Draft PR | #29 → base `integration/tengasell-backend-readiness-01-r2` |
| Changed source surface | 7 files (+438/−54 lines vs `9b0d5ff` (register/login/auth/auth-core/store/register-UI/identity-bridge) + the D-07 signed-events fix (trade-engine + paynow-order) — the narrowly scoped §6 remediation + the connected-runtime defect fix |
| Not touched | every LR02/LR03 remediation file (money.ts, admin.ts, service-auth.ts, events.ts, me.ts, config.ts, db.ts, index.ts, SHIPPING-POLICY.md, all drivers) — byte-identical to `9b0d5ff` except the two financeEvent callers fixed under D-07 |

## §3 The disposable staging environment (isolated runtime custody)

| Item | Value |
|---|---|
| Stack root | `/home/z/tgs-integ` (disposable; the repository is never mutated by the runtime) |
| TrailBase | v0.35.1 x86_64-linux, SHA-256 `208e37e3c369b57da7cded2cfcff0aed2c4ba173d048aa0f6a1b024095e62996` (digest-verified at download; matches the official release asset) |
| Depot | COPY of the repository depot + the readiness users migration (`U1000000010`) — the canonical depot untouched |
| Stores | `staging/db/platform.db` (Prisma, pushed schema), `finance.db`, `comms.db`, `trust.db`, `govern.db` (service-created), `staging/traildepot/data/*.db` |
| Services | trade-engine :3002 · finance :3006 · comms :3005 · trust :3007 · govern :3008 · gis :3004 · BFF :4330 · gateway :4340 · TrailBase :4310 |
| Secrets | disposable staging values ONLY in the uncommitted `staging/stack.env`; `TGS_SERVICES_SECRET` ≥16 chars provisions the HMAC internal-service channel; no production secret is present anywhere |
| Boundaries | no production DB, no live payments (`PAYMENT_ENV=staging`, `PAYNOW_ALLOW_MOCK=1`), loopback-only bindings |

## §4 Publication discipline (the recycled-sandbox lesson, held this round)

Every meaningful checkpoint was pushed to GitHub BEFORE extended runtime testing (task book §21). The identity bridge was pushed immediately after typecheck/lint, before the stack boot; the §6.3 driver and its 20/20 receipt are pushed with the artifacts; the sandbox recycling that destroyed the local worktree twice during this round lost nothing published. Byte-diff discipline after every MCP push caught and repaired three transcription slips (D-09).
