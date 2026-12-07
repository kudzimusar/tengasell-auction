# TengaSell Paynow R4 — Moderator correction and local preview handoff

Date: 2026-12-07 JST
Controlling PR: #24 (`feat/tengasell-paynow-completion`)
Corrective Draft PR: #25 (`fix/tengasell-paynow-r4-env-authority-guard`)
Baseline: `c63ee387981ea9b9ca690adabcaa3e1689eac063`
Status: REMEDIATE / SOURCE CORRECTION COMMITTED; CI/RUNTIME NOT ACCEPTED.

## Reproduced source defect
In `mini-services/trade-engine/pay-gate.ts`, the previous configuration
`NODE_ENV=production`, `PAYMENT_ENV=dev`,
`ALLOW_SIMULATED_PAYMENTS=1` resolved to the permissive dev authority:
`simulatedPaymentsAllowed(...) === true`. The BFF mirrored this issue.

## Exact bounded corrective files
- `mini-services/trade-engine/pay-gate.ts`: forbid prod-mode -> dev downgrade.
- `src/lib/server/paynow.ts`: same payment-authority guard for BFF.
- `tests/paynow/mock-safety.test.ts`: two negative regression tests.
- `fly.toml`: remove committed default demonstration admin credentials.
- `docs/DEPLOY_FLY.md`: require Fly secret custody and identity rotation.
- `mini-services/launch-service.sh`: remove temporary agent-home path and
  support both macOS (`lsof`, `nohup`) and Linux (`ss`, `setsid`).

## Verification evidence (scope-limited)
- Pre-fix Node 22 TypeScript policy reproduction: confirmed unsafe
  `production + PAYMENT_ENV=dev` outcome.
- Post-fix Node 22 standalone guard matrix: 9/9 PASS. Includes prod/dev
  denied, explicit staging opt-in honored, staging without flag denied,
  development explicit disable denied and invalid config prod fallback.
- Local launcher representative syntax: `bash -n` PASS; missing `bun`
  reports explicit error. Real Mac and service bootstrap **NOT** executed.
- All six source files were read back from GitHub on the corrective branch.
- Full Vitest/Next.js, real TrailBase/Fly and browser integration **NOT**
  independently executed for this branch. CI workflow only triggers on
  pull requests to `main`, so this Draft correction to the Paynow branch
  does not itself produce the required CI evidence.

## Security warning
Removing a committed default administrator password from `fly.toml` does
**not** invalidate previously provisioned TrailBase user credentials,
database password hashes or sessions. The credential must be treated as
exposed; the actual Fly environment/identity store must be assessed and
rotated privately before any internet-accessible authenticated UAT.
No secrets or production state were changed by this correction.

## Prerequisite / integration order
1. The Owner's independently verified R3 archive `c63ee38..28c42d1`
   must be pushed by an authorized fast-forward to the **existing** PR #24.
   Do not update PR #24 first, as this would break simple R3 restoration.
2. Review and cherry-pick/reconcile this PR #25's six-file correction
   onto the new PR #24 head in a disposable branch, then execute full CI
   and isolated real-service tests.
3. Execute existing Issue #18 bounded assignment `LOCAL-UAT-PAY-R4-01`
   (comment #7474911314): boot a disposable real app and provide a verified
   protected HTTPS Owner-accessible link; do not use Fly production data,
   public admin services, live money or paid resources.
4. Independent reviewer acceptance remains separate.

## Controls
No merge to `main`, production deploy, shared database migrations,
live gateway credentials, stored credentials or paid infrastructure.
Programme accepted coverage: NOT_BASELINED.
