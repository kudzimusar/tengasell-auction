# G6G8 — CLIENT UAT RUNBOOK (Owner's browser test guide)

**Programme:** TENGASELL-BACKEND-READINESS-01 — G6G8
**Status:** the backend contracts of every journey below are already runtime-verified on the isolated stack. The browser-level acceptance runs against the **persistent staging URL**, which exists only after the Owner approves the §9.3 warrant (STAGING-ARCHITECTURE §4). Until then this runbook documents the exact browser steps and expected results so the Owner can execute them immediately on approval.

## A. Getting on staging

1. Open the staging URL (provided at handoff; HTTPS; access-gated — the Owner passes the gate with the access credentials delivered privately, never in the repository).
2. The site is the REAL backend: the footer/status surfaces show live service data (categories, listings) — if the marketplace shows an offline/demo banner instead, STOP: report it (the demo mode is the failure this round eliminated at the API plane).
3. Create the first ordinary account: **Register** → username (3–24 letters/numbers) + a controlled test email + password (≥8) + ToS checkbox → **Create account** → routed to Sign in. (One credential — the same username+password signs in everywhere.)
4. Sign in → the marketplace loads signed-in; profile in **My Tengasell**.

## B. The 15 journeys (browser steps → expected results)

- **UAT-01 Guest:** browse home/category/listing pages signed-out. Expected: listings and seller info visible; pressing any protected action (watch/bid/pay) enforces sign-in.
- **UAT-02 Buyer:** register a SECOND fresh account (two buyers needed later) → sign out → sign in again → edit profile/preferences → save a listing/search → sign out → sign in → expect everything preserved.
- **UAT-03 Seller:** with buyer #2, complete the seller onboarding (seller profile) → expect capability gating until the applicable approval; create a draft listing.
- **UAT-04 Publication:** complete the listing (title/description/category/price/photos/location) → submit → expect PENDING_REVIEW; an authorized separate account reviews → reject once (resubmit path) then approve → expect buyer-visible publication; seller #2 tries to edit seller #1's listing → expect refusal.
- **UAT-05 Two-buyer auction (two browser profiles):** both sign in independently on the same listing → place bids near-simultaneously → both browsers show the same live price/leader (Socket.IO); try a below-increment bid → refusal; late bid inside the final window → end-time extension (anti-snipe); let it close automatically → exactly one winner, one order.
- **UAT-06 Checkout:** winner opens the order → item + shipping + total shown → simulated Paynow (sandbox approval) → paid status + receipt; loser attempts the winner's payment → refused; duplicate approval → harmless no-op.
- **UAT-07 Fulfillment:** seller ships with fictional tracking → buyer confirms delivery → status progression; the shipping portion stays in platform custody (§4A) — no automatic seller credit.
- **UAT-08–UAT-12 Staff roles (admin-granted):** the Owner (admin) grants SUPPORT/MODERATOR/FINANCE/COMPLIANCE to controlled accounts; each signs in (MFA where required), performs one permitted operation, then attempts one out-of-role operation → expect refusal; admin enrolls MFA, exercises step-up, grants/revokes a role → revoked account loses access; an ordinary buyer attempts self-promotion → refused.
- **UAT-13 Isolation (three browser profiles):** each persona inspects the others' private surfaces → expect invisibility/refusal everywhere; signed-out continuation → refused; a suspended account → blocked at sign-in.
- **UAT-14 Persistence:** create/update records → ask the operator to restart the stack (or wait for a maintenance window) → reopen the same account and records → everything preserved; backup + isolated restore receipts available on request.
- **UAT-15 Notifications:** place competing bids → outbid notice in-app; order notifications on payment; email delivery requires the mail provider (explicitly BLOCKED until configured — recorded as such, not claimed); password recovery + session expiry; marketing remains consent-gated.

## C. Record results

For every case: PASS / FAIL / BLOCKED + observation, on the acceptance sheet in `G6G8-OWNER-HANDOFF.md` §G. Screenshots welcome; **never paste credential values into reports**.

## D. Safety rules (fixed)

Fictional records only; no real money (sandbox payments only); test mailboxes under Owner control; credentials established privately; staff roles granted only by the Owner-admin; no production data anywhere.
