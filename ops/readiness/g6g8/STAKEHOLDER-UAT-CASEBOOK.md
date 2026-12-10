# G6G8 — STAKEHOLDER UAT CASEBOOK (UAT-01 … UAT-15)

**Programme:** TENGASELL-BACKEND-READINESS-01 — G6G8 §8
**Evidence classes:** VERIFIED_RUNTIME (driven on the isolated real stack this round) · OWNER_BROWSER (to be executed by the Owner on the persistent staging URL once the §9.3 warrant is approved) · SOURCE-VERIFIED.
**Every owner-facing browser case records: preconditions → browser steps → expected user-visible result → the security negative that accompanies it.**

| Case | Journey | Status at the candidate HEAD |
|---|---|---|
| **UAT-01 Guest** | open marketplace → browse categories/listings → inspect seller info → attempt protected action | **VERIFIED_RUNTIME** (journey §0/§2: public app served, listings visible, anonymous paynow initiate 401) — browser polish = OWNER_BROWSER |
| **UAT-02 Buyer account creation** | new buyer registers (username+email+password) → verification n/a (username identity) → new-session login → profile/prefs → saved listing/search → sign-out → return login | **VERIFIED_RUNTIME** (new-account-cert N1–N10: register→login→platform route→status claims→duplicate 409→wrong-password 401) — browser polish = OWNER_BROWSER |
| **UAT-03 Seller onboarding** | eligible user activates seller profile → pending/approved states → capability gating before approval → reviewer authority unbypassable → draft listing | records-plane seller flow **VERIFIED_RUNTIME** (journey §2); approval-state gating SOURCE-VERIFIED; owner browser path = OWNER_BROWSER |
| **UAT-04 Seller publication** | complete listing → submit for review → separate authorized reviewer → reject/resubmit → approve → buyer-visible publication → own-listing-only management | seller listing create **VERIFIED_RUNTIME** (records ACL); moderation queue cycle = OWNER_BROWSER |
| **UAT-05 Two-buyer auction** | buyer A and B sign in independently → same listing → concurrent bids → live updates in both browsers → min-increment + unauthorized-bid refusal → anti-snipe → automatic close → exactly one winner + one order | **VERIFIED_RUNTIME** (journey §3/§4/§5: concurrent round converges, anti-snipe re-extends, ONE order, exactly-once) — two-browser UX = OWNER_BROWSER |
| **UAT-06 Winning buyer checkout** | winner opens order → item+shipping+total → simulated Paynow → approval → receipt/status → loser cannot pay → duplicate callback harmless | **VERIFIED_RUNTIME** (journey §6/§7/§8: 35/35, money coherent at payment time after the D-07 fix) |
| **UAT-07 Seller fulfillment** | seller ships with tracking → buyer confirms delivery → status progression → escrow/§4A custody → no unauthorized shipping claim | **VERIFIED_RUNTIME** (LR02 deliver-release receipt — ship→deliver→release with §4A custody split; re-runnable) |
| **UAT-08 Support** | admin grants support role → MFA sign-in → support records → permitted action → finance/admin-only refusal | SOURCE-VERIFIED + runtime staff grants = OWNER_BROWSER |
| **UAT-09 Moderator** | admin grant → review listing/report → moderation decision → audit history → policy/finance change refusal | SOURCE-VERIFIED + OWNER_BROWSER |
| **UAT-10 Finance** | admin grant → finance views: payment/receipt/escrow/ledger → balanced check → permitted test operations → safeguard bypass refusal | finance surfaces VERIFIED_RUNTIME (LR02/LR03 journeys + 18/18 gateway negatives); staff grant browser path = OWNER_BROWSER |
| **UAT-11 Compliance** | admin grant → compliance/trust controls → one authorized workflow → auditability → unrelated privilege refusal | SOURCE-VERIFIED + OWNER_BROWSER |
| **UAT-12 Administrator** | private provisioning → MFA enroll → step-up → grant/revoke staff role → review verification/moderation → audit records → revoked-role denial → buyer cannot self-promote | service identity VERIFIED_RUNTIME; browser admin console + MFA enroll = OWNER_BROWSER |
| **UAT-13 Cross-account isolation** | distinct browser profiles → private order invisibility → foreign listing modification refusal → support↛finance → moderator↛admin → signed-out operations → suspended credentials → live-vs-local records | **VERIFIED_RUNTIME** on API planes (N6/N7, journey §6, records ACL rules); two/three-browser matrix = OWNER_BROWSER |
| **UAT-14 Persistence & recovery** | create records → restart services → reopen account/records → approvals/listings/orders preserved → verified backup → isolated restore verify | **VERIFIED_RUNTIME** (LR02 7/7 + 14/14 + this round's restart re-login — receipts/persistence-restart.txt) |
| **UAT-15 Notifications & recovery** | outbid notice → order notification → in-app delivery persistence → email when provider configured → password recovery + session expiry → marketing consent | in-app notification path VERIFIED_RUNTIME (engine notify → records); external email = **BLOCKED on the real provider dependency (no mail transport in staging)** — in-app PASS vs email-delivery BLOCK distinction recorded per §8 |

## Evidence matrix note

Tests marked OWNER_BROWSER are precisely scoped: the backend contract they exercise is already runtime-verified; what remains is the Owner's own browser acceptance on the persistent URL — which cannot exist until the §9.3 warrant is approved (STAGING-ARCHITECTURE §4).
