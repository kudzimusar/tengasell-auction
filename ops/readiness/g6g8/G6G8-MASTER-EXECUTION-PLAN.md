# G6G8 — MASTER EXECUTION PLAN (living artifact)

**Programme:** TENGASELL-BACKEND-READINESS-01 — G6G8 (Independent Backend Certification, Persistent Staging and Complete Stakeholder Onboarding UAT)
**Repository:** kudzimusar/tengasell-auction
**Task book:** TENGASELL-BACKEND-READINESS-01-G6G8 (11-11 TECH Programme Moderator)
**Candidate branch:** `integration/tengasell-backend-readiness-01-g6g8` (Draft PR #29, base = PR #28 @ `9b0d5ff`)
**This register updated:** 2026-12-10 (UTC)

## §0 Execution order (per the task book §18) and current state

| Stage | Owner | Exit condition | State | Evidence |
|---|---|---|---|---|
| G6-01 | Integration specialist | Exact source and role contracts reconciled | **DONE** | The §6.1 identity discrepancy was investigated at the exact source (two competing authorities: TrailBase vs Prisma+NextAuth) and remediated by the narrowly-scoped identity bridge (7 files, Draft PR #29). `IDENTITY-AUTHORITY-AND-ROLE-MATRIX.md` |
| G6-02 | Independent reviewer | Security/financial source review accepted | **NOT_EXECUTED — requires the separately assigned independent reviewer** (the implementer cannot self-certify). Review scope prepared in `INDEPENDENT-G6-SOURCE-REVIEW.md` |
| G7-01 | Integration specialist | Cold-clone real stack starts successfully | **DONE** | Fresh clone of PR #28 HEAD → G6G8 branch, deps installed, Prisma client generated, disposable DB set provisioned, `next build --webpack` standalone, TrailBase v0.35.1 (digest-verified) + 6 services + BFF + gateway all healthy. `STAGING-ARCHITECTURE-AND-AUTHORIZATION.md` |
| G7-02 | Integration specialist | Registration → TrailBase login → persistence works | **DONE (runtime)** | `new-account-cert.mjs` — 20/20 PASS on the real stack: register → duplicate 409 → authority login → BFF gated login → status claims → **platform route unlocked with the Bearer token** (the P0 proof) → anonymous 401 → Prisma mirror row (BUYER/ACTIVE/non-verifiable hash) → NextAuth credentials roundtrip via TrailBase → wrong-password 401. `receipts/new-account-cert.txt` |
| G7-03 | Integration specialist | Seller and staff role onboarding works | **PARTIAL** | Seller listing flow certified inside the journey (E2E). Staff role provisioning paths documented from source (`ONBOARDING-CAPABILITY-REGISTER.md`); staff-role runtime grants = NOT_EXECUTED (requires role grants on real accounts — owner UAT scope). |
| G7-04 | Independent tester | Full relevant negative and commercial regression passes | **DONE (self-run)** | Gateway 18/18, policy-cert 15/15, atomicity-cert 112/112 at the candidate HEAD, journey 35/35 (see `receipts/`). Independent re-execution by the separate tester remains open. |
| G8-01 | Staging specialist | Persistent staging configuration ready, warrants secured | **CONFIG READY; WARRANT NOT SECURED** | Isolated staging architecture + stack.env + boot/restart drivers delivered. The external HTTPS deployment needs the Owner warrant (§9.3) — see `STAGING-ARCHITECTURE-AND-AUTHORIZATION.md` §warrant |
| G8-02..G8-05 | Staging/UAT/reviewer/moderator | Protected HTTPS deployment … final disposition | **BLOCKED on the Owner warrant** | No paid infrastructure, DNS change or external deployment may start without the Owner's specific approval (§9.3 mandatory restrictions). |

## §1 What this round changed (bounded remediation)

Per the task book's mandatory restrictions, all work happened on a dedicated worktree + dedicated Draft PR (#29) based on the verified PR #28 HEAD — PR #28 itself, PR #24/#26/#27 and `main` untouched. The remediation is exactly the §6 P0 blocker:

1. `src/lib/server/identity-bridge.ts` (new) — designated authority (TrailBase) + idempotent platform mirror.
2. `src/app/api/auth/register/route.ts` — unified registration (one credential, two stores, one authority).
3. `src/app/api/auth/login/route.ts` — post-authority mirror healing.
4. `src/lib/auth.ts` — NextAuth credentials verify at TrailBase (username OR email→handle).
5. `src/lib/server/auth-core.ts` — `requireUser()` dual authority (NextAuth session OR TrailBase Bearer).
6. `src/lib/tengasell/store.ts` — `api()` attaches the live session token.
7. `src/components/tengasell/pages/account/register.tsx` — unified BFF registration UI with email capture.
8. `ops/readiness/g6g8/new-account-cert.mjs` — the §6.3 new-account runtime certification driver (+ receipts).

Diagnostics at the candidate HEAD: `tsc --noEmit` zero new errors (71 pre-existing unchanged); ESLint clean on every touched file.

## §2 Regression state at the candidate HEAD (self-run, throwaway/live-disposable stores)

| Suite | Result | Receipt |
|---|---|---|
| Gateway rules | 18/18 PASS | `receipts/regression.txt` |
| Policy certification C1–C8 | 15/15 PASS | `receipts/regression.txt` |
| 13-point atomicity + recovery | 112/112 PASS | `receipts/regression.txt` |
| New-account identity certification | 20/20 PASS | `receipts/new-account-cert.txt` |
| E2E journey §0–§8 | 35/35 PASS (D-07 fix restored immediate §8 money coherence) | `receipts/journey.txt` |

## §3 Standing boundaries (unchanged, held)

- No merge, no `main`, no deployment over `tengasell-zw.fly.dev`, no production database, no live payments, no force-push.
- PR #24 / PR #26 / PR #27 / PR #28 untouched.
- No credential values in repository artifacts; the disposable staging secrets live only in the throwaway stack.env (never committed).

## §4 Next actions (dependency-safe)

1. Independent reviewer executes the G6 review scope (`INDEPENDENT-G6-SOURCE-REVIEW.md`) at the exact candidate HEAD.
2. Owner decision on the G8 staging warrant (provider/cost/HEAD/isolation plan in `STAGING-ARCHITECTURE-AND-AUTHORIZATION.md` §warrant) — the smallest exact Owner action needed to unblock G8.
3. On warrant approval: persistent protected HTTPS staging deployment + browser-level UAT-01..15 + Owner handoff package finalization.
