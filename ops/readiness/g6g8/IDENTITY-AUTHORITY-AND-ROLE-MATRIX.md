# G6G8 — IDENTITY AUTHORITY AND ROLE MATRIX

**Programme:** TENGASELL-BACKEND-READINESS-01 — G6G8 §6 (G7 P0 — unify and certify account registration and login)

## §1 The §6.1 investigation finding (exact-source, before any change)

The published source (PR #28 @ `9b0d5ff`) carried **two incompletely synchronized identity authorities**:

| Surface | Authority | Password store | Reached by real browser users |
|---|---|---|---|
| Register UI → `POST /api/auth/v1/register`; Sign-in UI → BFF `/api/auth/login` → TrailBase login; records ACL; trade-engine socket; paynow initiate | **TrailBase** (`_user` table, `user_identifier: REQUIRE_USERNAME`) | TrailBase `hash_password()` | **YES** — every real marketplace flow |
| `src/app/api/auth/register/route.ts` (Prisma route) + NextAuth Credentials (`src/lib/auth.ts`, email+password → scrypt `passwordHash` → JWT session) | **Prisma `User` + NextAuth** | a second, independent scrypt store | **NO** — the register UI never called the Prisma route; the sign-in flow never established a NextAuth session |
| 42 `requireUser()`-gated `/api/*` platform routes (listings POST, orders, threads, watch, notifications, account, mscs/*, admin/*…) | NextAuth session only | — | **NO — 401 for every real user.** The seller listing flow (`POST /api/listings`) and the buyer platform surface were unreachable in the browser. |

**Verdict: incompletely synchronized / competing authorities** — precisely the case the task book ordered investigated before building any onboarding flow.

## §2 The single effective identity model (implemented on this branch)

**Designated authentication authority: TrailBase. Platform mirror: the Prisma `User` row, keyed `handle = username`, healed idempotently.**

| Contract clause (§6.2) | Enforcement (file) | Runtime evidence |
|---|---|---|
| One stable account identity across stores | mirror keyed by `handle = username` (`identity-bridge.ts`) | N1/N6/N8 — registration returns handle; `/api/account` sees the same handle; mirror row keyed by handle |
| Unique email and username mapping | Prisma unique email + unique handle; duplicate → 409 | N2 duplicate refused |
| Password verification by the designated authority | all three paths round-trip to TrailBase (`tbLogin`); the Prisma hash carries a non-verifiable marker | N3/N4/N9; N8's hash-does-not-verify check |
| No untrusted client-selected privileged roles | role is a server-side constant (BUYER); admin only from the authority's own JWT claim | N5 (admin=false for a fresh account); mirror role BUYER |
| Verified and appropriate session claims | `/api/auth/status` claims from the authority; NextAuth claims from the mirror | N5, N9c |
| Durable linkage to buyer/seller profiles | the same TrailBase identity drives profiles/records ACL (journey §1) | journey receipt |
| Idempotent account creation | `ensurePlatformUser` idempotent; authority duplicate refused | N2 |
| Recovery when the secondary database write fails | `mirrorPending: true` + login-time healing (`ensurePlatformUser` at every login) | source-verified (the driver asserts mirrorPending !== true on the happy path) |
| Safe handling of duplicate registration | explicit 409 | N2 |
| Account suspension and revocation | status gates at login, NextAuth authorize, and `requireUser` (403 SUSPENDED/BANNED) | source-verified (gates present on every path) |
| Correct logout and session expiry | TrailBase token TTL 24h; NextAuth JWT maxAge 24h | source-verified |
| Privileged MFA and step-up | MFA-gated accounts get NO platform session until the code step (authorize fail-closes on mfa_token) | source-verified |
| No automatic privilege elevation from a failed synchronization | mirror failure never mutates an existing mirror's role/status | source-verified |

**The authority-side email decision (honest disclosure):** a depot without a mail transport (`email {}` — the disposable staging topology) answers an email-carrying TrailBase registration with **424** and leaves the user row un-login-able — which would break the register→login continuity. The bridge therefore registers the USERNAME identity at the authority and records the email (uniquely) on the platform mirror; deployments with mail transport can reintroduce authority-side email verification as their own verified flow. This is documented in `identity-bridge.ts` `tbRegister`.

## §3 Role matrix (source-defined, no invented roles)

The Prisma schema defines seven roles: `BUYER, SELLER, SUPPORT, MODERATOR, FINANCE, COMPLIANCE, ADMIN`.

| Role | Creation | Activation | Login mechanism | MFA | Platform mirror role | Runtime state |
|---|---|---|---|---|---|---|
| Guest | none | none | none (public browse) | — | none | VERIFIED (journey §0: public app served, protected action 401) |
| BUYER | self-registration (§6.3 path) | immediate (ACTIVE) | TrailBase token (BFF gated login) | optional (TOTP surfaces exist) | BUYER | **VERIFIED** (new-account-cert 20/20) |
| SELLER | a BUYER with seller eligibility (profile/isSeller path) | seller profile completion | same TrailBase token | optional | SELLER (platform grant) | VERIFIED for listing/bid/sell flows inside the journey |
| SUPPORT / MODERATOR / FINANCE / COMPLIANCE | admin role grant (trust admin surfaces `/api/trust/admin/roles` etc.) | admin grant | same TrailBase token | mfa per policy (trust `/mfa/verify`) | role row on the mirror | NOT_EXECUTED at runtime (requires real grants — owner UAT scope); paths documented from source |
| ADMIN | bootstrap (staging: depot-seeded `admin`; persistent deployment: private provisioning) | verified | TrailBase token + `x-tgs-admin` assertion inside the verified service channel | MFA + step-up (STEPUP_COOKIE `ts_tgs_admin_mfa`) | ADMIN (authority claim → mirror) | VERIFIED as the stack's service identity; browser admin console = owner UAT scope |

**Staff-role reconciliation:** the platform roles apply as Prisma-mirror attributes; the marketplace capability plane (records ACL, socket) follows the TrailBase identity + per-collection ACL rules; the finance/trust/govern internal surfaces follow their own service identity (HMAC) — one identity, three enforcement planes, all gated from the same source of truth.

## §4 Additional business stakeholders (investigated, not invented)

- **Auction host/auctioneer**: implemented as the live-room capability of the trade-engine (seller-side `createLiveRoom`) — a SELLER capability, not a separate role. VERIFIED_SOURCE.
- **Logistics/courier**: not a role; shipping is a tracked liability (§4A custody, `SHIPPING-POLICY.md`). OUT_OF_SCOPE as an account class.
- **Payment operator**: Paynow is a provider integration, not an account role; the finance admin console carries the operator functions. VERIFIED_SOURCE.
- **Marketplace partner / other business participants**: NOT_IMPLEMENTED — no account contract exists in the schema or ACLs; classified per the task book §7 ("do not fabricate").
