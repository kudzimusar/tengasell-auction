# G6G8 — INDEPENDENT G6 SOURCE REVIEW (scope package — for the separately assigned reviewer)

**Programme:** TENGASELL-BACKEND-READINESS-01 — G6G8 §4
**Status of this document:** the REVIEW SCOPE + implementer's evidence, prepared for the independent reviewer. **A specialist cannot self-certify its own implementation** (task book §19) — the reviewer's own return must be exactly one of `ACCEPT_G6_EXACT_HEAD_SOURCE_SECURITY_FINANCE` / `REMEDIATE_G6` / `BLOCK_G6`.

## §1 The exact candidate to review

| Item | Value |
|---|---|
| Repository / branch | kudzimusar/tengasell-auction · `integration/tengasell-backend-readiness-01-g6g8` (Draft PR #29) |
| Base (verified PR #28 HEAD) | `9b0d5ff5d2f0dc5bde4e50945c47eb76e004aaa0` |
| Delta vs base | identity bridge (7 files, +438/−54): `identity-bridge.ts` (new), `auth/register/route.ts`, `auth/login/route.ts`, `src/lib/auth.ts`, `auth-core.ts`, `store.ts`, `register.tsx`; + the D-07 signed-events fix (`trade-engine/index.ts` + `paynow-order.ts` financeEvent callers) + the certification drivers/artifacts under `ops/readiness/g6g8/` |

## §2 Required exact-head review checklist (task book §4.1) — where to look

| Review item | Primary sources (candidate HEAD) | Prior evidence (base HEAD, code unchanged where noted) |
|---|---|---|
| Service-to-service HMAC authentication | `mini-services/service-auth.ts`; `finance-service/index.ts` gate | LR03 receipts (base-identical) |
| Nonce persistence / replay refusal | `finance-service/index.ts` `consumeNonce` + `service_nonces` table | LR03 |
| Finance route-level authorization | `finance-service/index.ts` `SERVICE_ROUTES` allowlist; `routes/me.ts` `requireService` | LR03 |
| Canonical order/payment verification | `finance-service/routes/events.ts` `verifyCanonicalOrder` | LR03 |
| Trade-engine authorization/concurrency | `mini-services/trade-engine/index.ts` (the D-07 delta: signed financeEvent) | journey §3/§5 |
| Public gateway route restrictions | `scripts/gateway-rules.mjs` + tests (18/18 at the candidate HEAD) | gateway receipt |
| **Browser-facing authentication and session handling** | **the G6G8 delta: `identity-bridge.ts`, `auth/register`, `auth/login`, `src/lib/auth.ts`, `auth-core.ts`** | **new-account-cert 20/20** |
| Financial atomicity / idempotency | `money.ts` `finance_ops` claims (base-identical) | atomicity-cert 112/112 re-run at the candidate HEAD |
| Commercial policy versioning | `money.ts` policy versions (base-identical) | policy-cert 15/15 re-run at the candidate HEAD |
| Shipping custody + disbursement gate | `SHIPPING-POLICY.md` + `money.ts` §4A (base-identical) | A13 gate in the atomicity cert |
| DB migrations / backward compatibility | `finance-service/db.ts` idempotent column migrations (base-identical) | LR03 |
| Refunds, payouts, disputes, chargebacks | `money.ts` + `routes/admin.ts` (base-identical) | atomicity cert A6–A12 |
| Backup / isolated restore | `backup-six-stores.mjs`, `restore-isolated.mjs` (base-identical) | LR02 R5 14/14 |
| Historical seed credentials / unsafe defaults | no default `ADMIN_PASSWORD` anywhere (fail-closed); the depot seed password is disposable-staging only | LR02/LR03 |
| Secret handling / deployment topology | `TGS_SERVICES_SECRET` fail-closed (≥16 chars, 503 without); `NEXTAUTH_SECRET` env; no secret committed | source + stack.env (uncommitted) |

## §3 Mandatory security-negative matrix (§4.2) — evidence at the candidate HEAD

| ID | Negative test | Observed | Evidence class |
|---|---|---|---|
| SEC-01 | Anonymous protected data | `/api/account` anonymous → 401 | new-account-cert N7 |
| SEC-02 | Buyer submits seller-only operation | records ACL refuses (create-auction `update_access_rule` / order-ship engine gate) | journey §6 + source |
| SEC-03 | Seller impersonates another seller | records ACL `_REQ_.user = _USER_.id` | journey + gateway tests |
| SEC-04 | Buyer attempts admin action | gateway strips `x-tgs-admin`; finance surfaces HMAC-only | gateway tests 18/18 |
| SEC-05 | Staff outside-role capability | platform role gates in `requireUser(roles)` | source (runtime grant = owner UAT scope) |
| SEC-06 | Forged internal finance headers | stripped at the edge; HMAC channel only | gateway tests + LR03 |
| SEC-07 | Missing/invalid HMAC signature | 401 `service_auth_failed` | LR03 evidence (base-identical code) |
| SEC-08 | Reused nonce | 401 `service_auth_replay` | LR03 evidence |
| SEC-09 | Tampered signed payload | 401 bad signature (HMAC over method+path+body digest) | LR03 evidence |
| SEC-10 | Privileged direct-service access | loopback-only bindings + gateway refusal | journey §0 |
| SEC-11 | Session revoked/expired | TrailBase token TTL + status re-checks | source |
| SEC-12 | Suspended account protected operation | login suspension gate + 403 status gates | source (login route §2 gate) |
| SEC-13 | Staff privileged action without MFA/step-up | MFA challenge + step-up cookie | source (platform step-up) |
| SEC-14 | Manipulated/unauthorized bid | engine bid rules + records ACL | journey §3/§4 |
| SEC-15 | Buyer pays another buyer's order | BFF party-token check (403/404) | journey §6 |
| SEC-16 | Duplicate/forged financial event | `finance_ops` PK arbitration (exactly-once) | atomicity cert (66 claims, 0 dup) |
| SEC-17 | Malformed/encoded/traversal gateway path | normalizeEdgePath fail-closed | gateway tests + journey §0 |
| SEC-18 | Cross-account access (buyer/seller/staff) | per-plane ACLs (records/engine/platform role gates) | journey + new-account-cert N6/N7 |

## §4 Mandatory financial negatives (§4.3) — evidence

- No escrow funding without authoritative payment evidence — `verifyCanonicalOrder` (422 fail-closed) — LR03 evidence, base-identical.
- Charged amount = payment = receipt = escrow — journey §8 money coherence (re-run at the candidate HEAD — `receipts/journey.txt`: 35/35).
- Commission on the correct basis — policy cert C5 (15/15 re-run).
- Shipping separately held — §4A custody (C6, A13).
- No automatic shipping disbursement — 409 `shipping_policy_required` (A13).
- Duplicate callback/settlement — idempotent replays (journey §7, C7, A-series).
- Concurrent transitions — `finance_ops` PK (atomicity cert).
- Crash at each protected boundary — 13 fault points × 2 failure modes, zero durable writes (112/112).
- Historical policies not silently repriced — governing version (C3/C4).
- Refund/payout/chargeback balanced + idempotent — A5–A12.
- Tax explicitly synthetic — 0% VAT placeholder (C1/C6).
- Mock mode cannot become live settlement — payment-env matrix (base evidence, `PAYMENT_ENV=staging` stack).

## §5 Reviewer instructions (reproduction, cold)

```
git clone -b integration/tengasell-backend-readiness-01-g6g8 https://github.com/kudzimusar/tengasell-auction.git && cd tengasell-auction
bun install && bunx prisma generate
node --test scripts/gateway-rules.test.mjs        # 18/18
bun ops/readiness/finance-policy-cert.mjs         # 15/15 (throwaway store)
bun ops/readiness/finance-atomicity-cert.mjs       # 112/112 (throwaway store)
# isolated stack per SOURCE-CUSTODY-AND-INTEGRATION-REGISTER.md §3, then:
node ops/readiness/g6g8/new-account-cert.mjs      # 20/20 (the §6.3 new-account contract)
node ops/readiness/journey.mjs                    # 35/35 (ADMIN_PASSWORD from the disposable stack.env)
```
