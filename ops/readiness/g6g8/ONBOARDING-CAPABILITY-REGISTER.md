# G6G8 — ONBOARDING CAPABILITY REGISTER (stakeholder matrix)

**Programme:** TENGASELL-BACKEND-READINESS-01 — G6G8 §7
**Roles (source-defined, no invented roles):** BUYER · SELLER · SUPPORT · MODERATOR · FINANCE · COMPLIANCE · ADMIN (+ Guest)

| Stakeholder | Creation | Approver/activator | Login mechanism | MFA | First permitted business operation | Restricted actions | DB authority | Verification evidence | Status |
|---|---|---|---|---|---|---|---|---|---|
| **Guest** | — | — | none | — | public browse/search/listing detail | every protected action (401) | records (public read) | new-account-cert N7 + journey §0 | **PASS** |
| **BUYER** | self-registration `POST /api/auth/register` (username+email+password; one credential → TrailBase + Prisma mirror) | immediate ACTIVE | BFF `/api/auth/login` → TrailBase token; records Bearer; socket auth | optional TOTP | watch/bid (engine `bid:place`), pay in sandbox (paynow initiate) | seller/staff/admin operations (403) | TrailBase `_user` (credential) + Prisma mirror (role/status) | new-account-cert 20/20 (N1–N10) + journey | **PASS (runtime)** |
| **SELLER** | a BUYER completing seller eligibility/profile | seller profile activation path | same TrailBase token | optional | create listing (records `auctions` create ACL; platform `POST /api/listings` — now reachable via the Bearer token bridge) | only own listings (ACL owner rule) | records `auctions`/`profiles` + platform mirror | journey §2 (seller lists auction via records ACL) | **PASS (records plane)**; platform listing POST = bridge-unlocked, runtime UI case = owner UAT |
| **SUPPORT** | admin grant (trust admin roles surface) | admin | same TrailBase token | MFA per policy (trust `/mfa/verify`) | support tools (tickets surface) | finance/admin-only actions (403) | platform role + trust service | SOURCE-VERIFIED (runtime grant = owner UAT) | **NOT_EXECUTED (runtime)** |
| **MODERATOR** | admin grant | admin | same | MFA per policy | review listing/report, moderation decisions | policy/finance changes (403) | platform role + records status fields | SOURCE-VERIFIED | **NOT_EXECUTED (runtime)** |
| **FINANCE** | admin grant | admin | same | MFA per policy | finance views: receipts/ledger (`/admin/*` via BFF proxy with admin assertion + HMAC channel) | payout/refund only within authority (dual approval etc.) | platform role + finance-service | LR02/LR03 evidence + owner UAT | **NOT_EXECUTED (runtime staff grant)** |
| **COMPLIANCE** | admin grant | admin | same | MFA per policy | compliance/trust workflows, restricted evidence | unrelated operational privileges (403) | platform role + govern service | SOURCE-VERIFIED | **NOT_EXECUTED (runtime)** |
| **ADMIN** | bootstrap (staging: depot-seeded `admin`; persistent deployment: private provisioning) | verified | same + `x-tgs-admin` assertion inside the verified service channel | **MFA + step-up (`ts_tgs_admin_mfa`)** | role grants, platform operations | — (full authority by definition) | TrailBase admin claim → mirror ADMIN | stack service identity verified; browser admin console = owner UAT | **PARTIAL (service identity verified; browser admin = owner UAT)** |

## Additional business stakeholders (§7 — investigated, not fabricated)

- Auction host/auctioneer → live-room capability of SELLER (engine `createLiveRoom` family) — **implemented as a SELLER capability, documented**.
- Logistics/courier → no account role; shipping tracked as §4A custody — **NOT_IMPLEMENTED (as an account class) — by design**.
- Payment operator → Paynow provider + finance console functions — **capability of FINANCE/ADMIN**.
- Marketplace partner / other participants → **NOT_IMPLEMENTED — no schema/ACL contract exists** (per the task book, not fabricated).

## Bootstrap administrator (documented separately, per §10)

The disposable stack boots with the depot-seeded `admin` (staging credential in the throwaway `stack.env`, never committed). A persistent deployment must provision the first admin privately (environment `ADMIN_USERNAME`/`ADMIN_PASSWORD` at first boot) and enroll MFA before any staff grant — the owner UAT runbook carries the steps. No self-service privilege elevation exists anywhere (register always creates BUYER).
