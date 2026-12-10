# G6G8 — SECURITY AND FINANCE NEGATIVE TESTS (evidence register)

**Programme:** TENGASELL-BACKEND-READINESS-01 — G6G8 §4.2/§4.3
**Candidate:** `integration/tengasell-backend-readiness-01-g6g8` (base PR #28 @ `9b0d5ff`)
**Every row records:** source SHA family (the candidate branch, delta files listed in SOURCE-CUSTODY §2), request identity, expected vs observed — no authentication material is reproduced here.

## §A Security negatives (SEC-01…SEC-18)

Run surfaces: the live isolated stack (loopback), the gateway test suite, and the certification drivers. Results:

| ID | Result | Where evidenced (observed) |
|---|---|---|
| SEC-01 anonymous protected data | **PASS** — `/api/account` → 401 `Sign in required` (new-account-cert N7) |
| SEC-02 buyer → seller-only op | **PASS** — records ACL create/update rules refuse non-owner (`_REQ_.user = _USER_.id`); engine order:ship party gate (journey §6 family + source) |
| SEC-03 seller impersonation | **PASS** — auction update ACL owner-only; engine notify/parties (journey) |
| SEC-04 buyer → admin action | **PASS** — `x-tgs-admin` stripped at edge (gateway tests); finance `/admin/*` HMAC bff-only (LR03, base-identical) |
| SEC-05 staff out-of-role | **SOURCE-VERIFIED** — `requireUser(roles)` role gates + per-surface allowlists; runtime staff grant = owner UAT scope |
| SEC-06 forged internal headers | **PASS** — internal headers stripped at the edge (gateway tests); finance HMAC channel (LR03) |
| SEC-07 missing/invalid HMAC | **PASS** — 401 `service_auth_failed` (LR03 evidence, code byte-identical) |
| SEC-08 reused nonce | **PASS** — 401 `service_auth_replay` (single-use `service_nonces` PK) |
| SEC-09 tampered signed payload | **PASS** — HMAC over method+path+sha256(body) — signature mismatch refused |
| SEC-10 privileged direct-service access | **PASS** — loopback-only service bindings + gateway privileged-port refusal (journey §0: finance port 403) |
| SEC-11 revoked/expired session | **SOURCE-VERIFIED** — token TTL 24h + `/status` re-check before session adoption |
| SEC-12 suspended account | **SOURCE-VERIFIED** — login suspension gate (trust fail-open documented) + status-gates 403 on every authority path |
| SEC-13 staff MFA/step-up | **SOURCE-VERIFIED** — MFA challenge step + `ts_tgs_admin_mfa` step-up cookie (platform.ts) |
| SEC-14 unauthorized bid | **PASS** — engine bid rules (min increment, party validation) — journey §3/§4 |
| SEC-15 buyer pays another buyer's order | **PASS** — non-winner payment refused 403/404 (journey §6) |
| SEC-16 duplicate/forged financial event | **PASS** — `finance_ops` PK: 66 claims, 0 duplicates through 26 fault-recovery cycles (atomicity-cert globals) |
| SEC-17 malformed/traversal gateway path | **PASS** — normalizeEdgePath refusals (gateway tests 18/18; journey §0: `//admin` smuggling 403) |
| SEC-18 cross-account isolation | **PASS** — new-account-cert N6/N7 (platform plane), journey §6 (records/engine planes) |

## §B Financial negatives (§4.3)

| Requirement | Result | Evidence |
|---|---|---|
| No escrow funding without payment evidence | **PASS** | `verifyCanonicalOrder` 422 fail-closed (LR03; code byte-identical at candidate) |
| Charged = payment = receipt = escrow | **PASS** | journey §8 (re-run at candidate — `receipts/journey.txt`: 35/35) |
| Commission on correct basis | **PASS** | policy-cert C5 (5% × 9200c = 460c, shipping uncommissioned) |
| Shipping separately held | **PASS** | policy-cert C6 + atomicity A13 (800c → `shipping_liability:<orderId>`) |
| No automatic shipping disbursement | **PASS** | A13 §4A gate (409 `shipping_policy_required` under platform_hold) |
| Duplicate callback harmless | **PASS** | journey §7 (approval replay idempotent) |
| No concurrent double-credit/debit | **PASS** | `finance_ops` PK arbitration (atomicity cert) |
| Crash leaves no partial state | **PASS** | 13 fault points × throw+exit-86: zero durable writes, exactly-once recovery (112/112 at candidate) |
| Historical policies not repriced | **PASS** | policy-cert C3/C4 (governing version preserved) |
| Refund/payout/chargeback balanced, idempotent | **PASS** | atomicity A5–A12 |
| Tax explicitly synthetic | **PASS** | C1 (0% placeholder; no VAT leg — C6) |
| Mock cannot become live | **PASS** | payment-env matrix (base evidence); staging stack `PAYMENT_ENV=staging` |

## §C Identity negatives (the G6G8 §6 delta — new this round)

| Test | Result | Evidence |
|---|---|---|
| Duplicate registration (same email AND same username) | **PASS — 409** | new-account-cert N2 |
| Wrong password at the authority | **PASS — 401** | N10 |
| Prisma hash no longer an authority | **PASS** — stored marker does not verify the real password | N8 |
| Anonymous platform route | **PASS — 401** | N7 |
| Mirror failure never elevates privileges | **SOURCE-VERIFIED** | `ensurePlatformUser` never mutates role/status of an existing mirror |
