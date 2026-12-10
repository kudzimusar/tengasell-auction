# G6G8 — DEFECT REGISTER

**Programme:** TENGASELL-BACKEND-READINESS-01 — G6G8
**Defect classes recorded honestly: found → diagnosed → fixed (this round) or open.**

## D-01 (P0, FOUND & FIXED this round) — Registration-to-login identity discontinuity

- **Found:** exact-source §6.1 investigation (G6-01). The register UI created TrailBase users; the Prisma platform register route created separate scrypt users; the sign-in flow never established a NextAuth session → 42 `requireUser()` platform routes 401'd for every real browser user (seller listing POST, orders, watch, notifications, account…).
- **Diagnosis:** two incompletely synchronized/competing identity authorities.
- **Fix:** the identity bridge (7 files, Draft PR #29) — TrailBase designated authority, Prisma mirror healed idempotently, dual-authority `requireUser()`, unified BFF registration with email capture.
- **Verification:** new-account-cert 20/20 on the real stack (register → login → platform route 200 with Bearer; anonymous still 401; NextAuth roundtrip; non-verifiable Prisma hash; duplicate 409; wrong password 401).
- **Residual:** none at the API plane. Browser-level confirmation = owner UAT (pending staging warrant).

## D-02 (P1, FOUND & FIXED this round) — TrailBase 424 on email-carrying registration (no mail transport)

- **Found:** during the first new-account-cert run — the authority refused email-carrying registration with **424 Failed Dependency** (empty `email {}` depot config), leaving an UNVERIFIED, un-login-able user row → my first bridge version forwarded the email and got 502.
- **Fix:** `tbRegister` registers the USERNAME identity at the authority (the depot's `REQUIRE_USERNAME` identifier); the email is recorded (uniquely) on the platform mirror. Documented in `identity-bridge.ts`; deployments with mail transport can reintroduce authority-side email verification as a verified flow.
- **Cleanup:** the unverified orphan rows created during the failed probes were deleted from the disposable depot copy (no repository file touched).
- **Residual:** none for the register→login continuity; email-based account recovery flows via TrailBase remain dependent on a configured mail transport (see D-04).

## D-03 (P2, OPEN — runtime observation) — Google Fonts transient build failure

- **Found:** `next build --webpack` failed once with `next/font` loader `TypeError` (transient Google Fonts CSS response); clean retry succeeded.
- **Status:** OPEN/low — environment-dependent flake during cold builds; workaround documented (clean `.next`, retry). Not a source defect; no code change made for it.

## D-04 (P1, OPEN — real dependency, honestly classified) — External email delivery unavailable

- **Found:** staging has no mail transport (depot `email {}`); in-app notifications work; transactional email cannot be delivered.
- **Per the task book §8/UAT-15:** recorded as in-app PASS + **email-delivery BLOCK (provider dependency)** — NOT claimed as delivered. The persistent staging warrant includes the decision on configuring a mail provider.

## D-05 (P0-adjacent, OPEN — governance, not code) — G8 external staging requires the Owner warrant

- **Found:** §9.3 forbids any new paid infrastructure/external deployment without the Owner's specific approval; it is not yet granted → the persistent HTTPS entry point does not exist (G8-01/02 BLOCKED, warrant request prepared in STAGING-ARCHITECTURE §4).
- **Residual:** the smallest exact Owner action: approve the warrant (provider/cost/HEAD/isolation/access/secrets/rollback — all seven items specified).

## D-06 (P2, OPEN — reviewer process) — Independent G6 review not yet executed

- The task book assigns G6-02 to a separately assigned independent reviewer; the implementer cannot self-certify. The full review scope package is prepared (`INDEPENDENT-G6-SOURCE-REVIEW.md`) with reproduction commands; awaiting the reviewer.

## D-07 (P1, FOUND & FIXED this round) — Finance lifecycle events unsigned against the LR03 HMAC channel

- **Found:** the G7 journey re-run at the candidate HEAD: §8 money-coherence checks failed (order_finance undefined immediately after payment) while the finance log showed `POST /events 401`. Root cause: the LR03 remediation hardened the finance-service intake surface (verified HMAC service identity, per-surface allowlist) but **never upgraded the two CALLERS** — `trade-engine/index.ts financeEvent` and the BFF's `paynow-order.ts financeEvent` still POSTed unsigned → 401 → escrow funding silently fell back to the 60s self-heal sweep (which is why the store held correct values minutes later). The LR03 evidence chain (money-layer drivers) never drove the HTTP event path, so the gap was invisible until this round's connected-runtime journey.
- **Fix (narrow):** both callers now sign their events with the shared `mini-services/service-auth.ts` identity (`trade-engine` / `bff`) when `TGS_SERVICES_SECRET` is provisioned — exactly the channel the finance router's allowlist admits; without a secret the submission stays unsigned and the sweep remains the documented safety net. Fire-and-forget doctrine unchanged (2s timeout, settlement never waits).
- **Verification:** journey re-run at the fixed HEAD — §8 green immediately after payment (`receipts/journey.txt`: JOURNEY PASS 35/35, escrow 10000c · fee 460c · vat 0c · policy v1 at payment time).

## D-08 (P2, OPEN — process) — LR03 evidence-chain gap (the lesson behind D-07)

- The LR03 round certified the money layer with in-process drivers but did not re-run the connected journey at its HEAD; the caller-side break survived an entire evidence round. **Standing instruction for every future HEAD: the journey (the only end-to-end HTTP-path driver) runs before any disposition.** This round's regression matrix now enforces it.

## D-09 (P3, FOUND & FIXED this round) — MCP transcription slips in the published bytes

- Three regex literals in the first pushed `paynow-order.ts` arrived as `/\...Z$/` instead of `/\.\d+Z$/` (the LR02-documented transcription failure mode). Caught by byte-diffing the remote against the local tree; repaired in a dedicated commit. Standing discipline: after every MCP push, byte-verify the remote against the local tree.

## Pre-existing diagnostics (honestly disclosed, NOT introduced this round)

- `tsc --noEmit` at the candidate HEAD: 71 pre-existing src errors (unchanged from the base `9b0d5ff` — zero new errors introduced; the delta was verified by diffing before/after lists).
- `agent-ctx/*` legacy artifacts carry pre-existing TS errors — out of the build path; unchanged.
- Register UI footer string still cites the old "8% final value fee" marketing copy (the fee engine is the versioned 5% provisional policy; a cosmetic copy fix belongs to the owner UAT remediation list, not this P0 scope).
