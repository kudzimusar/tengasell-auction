# G6G8 — OWNER HANDOFF

**Programme:** TENGASELL-BACKEND-READINESS-01 — G6G8
**Prepared:** 2026-12-10 (UTC) · **Candidate:** `integration/tengasell-backend-readiness-01-g6g8` (Draft PR #29 on the verified PR #28 HEAD)

## Current disposition (single, honest)

**`REMEDIATE_G6G8` → the two bounded items below; `BLOCK_G6G8` is NOT returned because no source/security defect remains open — what remains is (a) the independent review (process) and (b) the external staging warrant (governance).**

Per the task book §20: the verified working environment and the smallest exact Owner actions are returned below. The full `READY_FOR_OWNER_STAKEHOLDER_UAT` recommendation is withheld until: the independent G6 reviewer returns `ACCEPT_G6_EXACT_HEAD_SOURCE_SECURITY_FINANCE` at the exact candidate HEAD, AND the Owner approves the §9.3 staging warrant so the protected HTTPS environment exists for browser UAT.

## `OWNER_CAN_BEGIN_STAKEHOLDER_UAT` (status of each element — A…G)

### A. Working application — **NOT YET LIVE (warrant pending)**

- Persistent protected HTTPS staging URL: **does not exist yet** — creating it requires the Owner's §9.3 approval (see STAGING-ARCHITECTURE §4 warrant request; the mandatory restrictions forbid starting the infrastructure unilaterally). The isolated real stack (loopback) is fully verified and its exact topology/secret/rollback plan is specified for the one-command deployment on approval.
- Environment identity: Fly.io new app `tengasell-staging` (proposed), single instance, persistent volume, isolated secrets — never `tengasell-zw.fly.dev`.
- Exact deployed SHA: the PR #29 head as accepted by the G6 reviewer.
- Health at handoff: to be verified at deployment (G8-02) — health-check table + uptime probe.
- Real backend, not offline mode: the isolated runtime proves the real service plane (gateway → BFF → TrailBase/engine/finance/comms/trust/govern/gis); the persistent deployment repeats the same verification.

### B. Access — **documented, executes on approval**

- Access gate: Fly's per-app access control (or edge allowlist) with credentials delivered privately.
- First ordinary account: any Owner tester self-registers (username + email + password — the §6.3-verified flow; no developer-inserted rows).
- Seller activation: seller profile path (ONBOARDING-CAPABILITY-REGISTER · SELLER row).
- Administrator: private provisioning (env `ADMIN_*` at first boot) + MFA enroll + step-up.
- Staff roles: admin grants (trust admin surfaces) per role matrix.
- MFA: account-security MFA enroll (TOTP); staff per policy.
- Recovery: username + code flow (in-app verified; email-carried recovery blocked on the mail provider — recorded, not claimed).

### C. Test journey — **ready**

`CLIENT-UAT-RUNBOOK.md` — step-by-step browser instructions for UAT-01…15 with expected results and the two/three-browser cases.

### D. Persistence — **architecture proven**

Six SQLite stores on the persistent volume; the LR02 backup/restore drivers (14/14) + this round's restart re-login evidence; records preserved across application restarts; nightly backup schedule proposed in the warrant.

### E. Environment controls — **specified**

Stop/start (scale to zero, data preserved) · rotate secrets (Fly secrets) · restore (restore-isolated driver) · rollback (redeploy pinned SHA) · teardown (app delete + volume destroy) — all in the warrant's seven items.

### F. Known limitations — **explicitly listed**

1. G8 persistent HTTPS staging: **not deployed — awaiting the Owner warrant** (the blocking item).
2. Independent G6 review: **not yet executed** (separate reviewer; scope + reproduction package ready).
3. External email delivery: no mail transport configured → in-app notifications PASS, **email BLOCK** (provider decision needed — D-04).
4. Staff-role runtime grants (SUPPORT/MODERATOR/FINANCE/COMPLIANCE/ADMIN browser journeys): documented paths, executed at owner UAT (not yet runtime-driven).
5. Payments: sandbox/simulated only (never live — boundary).
6. Tax: explicit synthetic 0% placeholder (no tax authority).
7. Cosmetic: register footer still cites the old 8% fee copy (fee engine is the versioned 5% policy) — owner UAT remediation list.
8. Cold-build flake on Google Fonts (retry) — D-03.

### G. Owner acceptance sheet

| UAT case | PASS/FAIL/BLOCKED | Observations |
|---|---|---|
| UAT-01 Guest | ___ | ___ |
| UAT-02 Buyer creation | ___ | ___ |
| UAT-03 Seller onboarding | ___ | ___ |
| UAT-04 Publication | ___ | ___ |
| UAT-05 Two-buyer auction | ___ | ___ |
| UAT-06 Checkout | ___ | ___ |
| UAT-07 Fulfillment | ___ | ___ |
| UAT-08 Support | ___ | ___ |
| UAT-09 Moderator | ___ | ___ |
| UAT-10 Finance | ___ | ___ |
| UAT-11 Compliance | ___ | ___ |
| UAT-12 Administrator | ___ | ___ |
| UAT-13 Cross-account isolation | ___ | ___ |
| UAT-14 Persistence & recovery | ___ | ___ |
| UAT-15 Notifications & recovery | ___ | ___ |

## The two smallest exact Owner actions

1. **Approve the staging warrant** (STAGING-ARCHITECTURE §4 — all seven items pre-specified: Fly new app, cost cap, exact HEAD on G6 acceptance, fresh isolated stores, private access, Fly-secrets provisioning, backup/rollback/shutdown).
2. **Assign the independent G6 reviewer** to execute the prepared review scope (`INDEPENDENT-G6-SOURCE-REVIEW.md` — cold reproduction commands included).

On both: G8-02…G8-04 execute (deployment, browser UAT-01…15, exact-SHA acceptance) and this handoff is finalized with the live URL, health evidence and the final disposition for the Moderator's `TENGASELL-BACKEND-READINESS-01-G6G8-FINAL`.
