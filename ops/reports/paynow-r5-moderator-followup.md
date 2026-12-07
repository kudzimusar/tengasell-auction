# LOCAL-UAT-PAY-R4-01 — Moderator follow-up (R5)

Answering the seven questions against a running stack, not a test count.
Every number below was produced on the exact SHA named in §0.

## 0. Source under test

| Item | Value |
| ---- | ----- |
| R3 publication | `c63ee38..28c42d1` — authorized fast-forward, no force |
| R4 correction | Draft PR #25 @ `e89d6f5`, 8 commits, cherry-picked conflict-free onto `28c42d1` |
| Moderator gate fix | `3785d00` (+ `29201f7`, `04a93ce`) — malformed-cookie crash |
| This round | `feat/tengasell-paynow-r4-integration` — see PR #26 for the exact head |
| Preview URL | `https://fundamentals-reservation-dam-darwin.trycloudflare.com` (quick tunnel → access gate `:4350`) |

The previous preview hostname expired with its tunnel (quick tunnels are
ephemeral). The new one fronts the same access gate with the same controls; the
staging data and the evidence from the earlier round were preserved.

Staging authority: `PAYMENT_ENV=staging`, `PAYNOW_ALLOW_MOCK=1`,
`ALLOW_SIMULATED_PAYMENTS=1`, `PAYMENT_CHARGE_MODE=order_total`, simulated
funds only, every service loopback-bound.

## 1. What functionally improved

Existing features are marked **pre-existing**; everything else was delivered or
corrected in PR #26.

| Surface | Before | After | Files | Observed effect |
| ------- | ------ | ----- | ----- | --------------- |
| Buyer checkout | Sandbox page polled and approved with bare `fetch`, so it always answered **401 "Could not reach the payment gateway"** | `Authorization: Bearer` like `paynow-return.tsx` | `src/components/tengasell/pages/pay/paynow-sandbox.tsx` | The journey completes: chooser → Paynow sandbox → approve → paid order |
| Authentication | Seed password advertised in the UI, in the client bundle and as a server fallback | Opt-in only; **0 occurrences of the seed password in `.next/static`**; `ADMIN_PASSWORD` required | `account/signin.tsx`, `comms/shared.tsx`, `comms/auth-page.tsx`, `data/seed.ts`, `api/local.ts`, `lib/server/trailbase-admin.ts`, `developers-page.tsx` | Sign-in shows only the gating note; a build without the opt-in cannot advertise or fall back to a published credential |
| Order settlement | `order:pay` wrote the order, then the payment; a failed payment write left a **paid order with no payment row**. Amount recorded as `final_price` while escrow took item+shipping | Payment write is followed by a **compensating revert**; amount comes from the canonical model | `mini-services/trade-engine/index.ts`, `src/lib/server/paynow-order.ts` | Injected fault: order stayed `pending_payment`, 0 payments, journal `pending` / `payments insert failed` |
| Finance accounting | Ledger held **US$41 against a US$33 collection** | `computeOrderMoney()` is the single source; `fundEscrow` refuses a mismatch with 409 `amount_mismatch` | `mini-services/trade-engine/order-money.ts` (new), `finance-service/money.ts`, `routes/events.ts`, `finance-service/index.ts`, `paynow/initiate`, `paynow-order.ts` | Order #8: charge 41.00, payment 41.00, session 41.00, ledger debit 4100 = credit 4100 |
| Seller notification | Fire-and-forget event could lose the duplicate-payment record; the drill worker exited before the drain | 250 ms drain before exit (pre-existing round), notification now states the **collected** amount | `ops/paynow-real-service-drill.worker.ts`, `trade-engine/index.ts` | Drill 8/8 PASS; notification text matches the charge |
| Gateway security | With `GATEWAY_ALLOW_PORTS` unset, **any** internal port was proxied; caller headers were forwarded verbatim, and finance trusts `x-tgs-admin: 1` | Fail-closed rules module; privileged ports need two keys; `x-tgs-*` stripped at the edge | `scripts/gateway-rules.mjs` (new), `scripts/gateway.mjs` | Same request: **200 + full ledger before → 403 `port 3006 is internal` after** |
| Mobile-browser usability | Never exercised at phone width in evidence | 390×844 journey captured; gate, sign-in, paid order render correctly | `ops/preview/screenshots-r5/m0*.png` | No layout breakage on the corrected journey |
| Operating reliability | Ports inherited the container's public `PORT`, so engine and finance would collide with the gateway on 8080 | Service-scoped `TRADE_ENGINE_PORT` / `FINANCE_PORT`, `PORT` deliberately ignored | `mini-services/service-port.ts` (new), engine, finance `config.ts` | Review finding fixed; 4 regression tests pin it |
| Access gate | A malformed cookie (`Cookie: anything=%`) threw `URIError` and killed the process | Safe parser in `gate-cookies.mjs`, all decode failures fail closed | `ops/preview/gate-cookies.mjs`, `access-gate.mjs` (Moderator) | 6/6 tests; live: malformed / prototype / 9 kB headers all answered, gate stayed up |

Pre-existing and untouched: auction listing surfaces, bid engine, seller
dashboard, messaging, admin console layout.

## 2. Why a US$33 payment funded US$41 of escrow

Traced end to end:

| Step | Where | Behaviour before | Now |
| ---- | ----- | ---------------- | --- |
| Order creation | `orders` row (TrailBase) | `final_price = 33` — the win price; shipping lives on the **auction** (`shipping_fee = 8`), never on the order | unchanged |
| Shipping calculation | `auctions.shipping_fee` | read only by the escrow path | read by `computeOrderMoney` |
| Paynow initiation | `src/app/api/paynow/initiate/route.ts` | `amount: order.final_price` → **33** | `amount: money.chargeCents / 100` |
| Amount verification | `settlePaidOrder` | compared session amount to `order.final_price` | compared to `money.chargeCents` |
| Payment record | `paynow-order.ts` / engine | `amount = order.final_price` → 33 | `money.chargeCents / 100` |
| Finance event | `order:pay` → `/events` | `itemPrice 33 + shipping 8` | `itemPrice` + `appliedShippingCents`, plus `collectedCents` assertion |
| Ledger | `fundEscrow` | gross = item + shipping = **4100c** booked against a 3300c collection | gross == collection, or the write is refused |

Root cause: two independent derivations of "the amount" — the charge used
`final_price`, escrow used `final_price + shipping` — and no shared function,
so nothing could detect the drift. The US$8 difference was silent unbacked
liability in `escrow_liability`.

### Canonical money model

```
itemCents        = round(final_price * 100)
shippingCents    = round(auction.shipping_fee * 100)
totalCents       = itemCents + shippingCents          // §G: buyer owes this
chargeCents      = mode === "order_total" ? totalCents : itemCents
escrowCents      = chargeCents                        // INVARIANT
appliedShipping  = max(0, chargeCents - itemCents)
coherent         = chargeCents === totalCents
```

`final_price` remains the **default** authority, so production pricing does not
change; the difference is that escrow no longer exceeds the collection.
`order_total` is the §G-correct mode and is what the preview runs.

### Tests

`tests/paynow/order-money.test.ts` (16) — nonzero shipping both modes, zero and
missing shipping, cent rounding, negative input, refund ceiling = collection,
deterministic recompute, stable escrow key per order, duplicate settlement,
phone-to-synthetic reference, gateway reference preserved.

`tests/paynow/settlement-invariant.test.ts` (4) — the session-vs-charge
comparison, including the mixed-mode case that produced a `disputed` session
during this round (order #7) before the settle path was corrected.

`tests/paynow/payment-env-matrix.test.ts` (13) — see §4.

## 3. Can the public gateway expose the finance administrator?

**It could, and it did.** Reproduced before the change with the allowlist
**unset** — the documented default:

```
GET /admin/ledger?XTransformPort=3006   (header x-tgs-admin: 1)
before → 200  {"entries":[{"id":18,...  full ledger
after  → 403  {"ok":false,"error":"gateway: transform port refused",
               "detail":"port 3006 is internal"}
```

Two independent hazards, both closed:

1. **Port selection.** `PRIVILEGED_PORTS = {3006 finance, 3007 trust, 3008
   govern}` are refused even with no allowlist. Exposure needs **two keys**:
   the port named in `GATEWAY_ALLOW_PORTS` *and* `GATEWAY_ALLOW_INTERNAL=1`.
2. **Header assertion.** `x-tgs-admin`, `x-tgs-user`, `x-tgs-internal*`,
   `x-tgs-service` are stripped from inbound requests at the edge, so reaching a
   service is not enough to be trusted by it. `authorization` is untouched.

Not broken: app-tier ports 3001/3002/3004 still pass, the app still serves, and
the gateway's production defaults are unchanged apart from the privileged
deny-list. 12 tests in `scripts/gateway-rules.test.mjs` (`node --test`).

Residual risk: the finance service still trusts `x-tgs-admin: 1` from anything
that can reach loopback. That is correct for a loopback-only service and is why
the gateway deny-list exists; a service-side token would be defence in depth.

## 4. Is direct EcoCash settlement disabled in production?

Yes, and now exhaustively demonstrated. `tests/paynow/payment-env-matrix.test.ts`
enumerates **550 combinations** of `PAYMENT_ENV` (11 values incl. missing,
empty, `prod`, uppercase, junk) × `NODE_ENV` (5) × `ALLOW_SIMULATED_PAYMENTS`
(10 incl. missing, empty, junk):

- `paymentEnvironment` resolves `production` for every production-mode
  combination, including `PAYMENT_ENV=dev` + `NODE_ENV=production`.
- `simulatedPaymentsAllowed` is **false in every production combination**,
  whatever the flag says (`PAYMENT_ENV=production` + `ALLOW_SIMULATED_PAYMENTS=1`
  → false).
- Staging requires an explicit enabling flag; unset/`0`/junk stays false.
- Everything that permits direct settlement resolves to `staging`+opt-in or `dev`.

Personal data: `settlementReference()` mints `ECOCASH-ORD<n>-<6 digits>` when the
caller supplies a phone number, and preserves gateway references (`TS-…`). Order
#5 in the earlier round stored `0771000001` as a payment reference; that chain is
now impossible.

Failure between the order and payment writes — live drill, order #9:

```
trigger: BEFORE INSERT ON payments → RAISE(ABORT,'injected payment write failure')
approve payment in the browser
→ orders   id 9  status pending_payment   paid_at NULL
→ payments 0 rows for order 9
→ paynow_settlements  pending  last_error "payments insert failed"
```

No paid order without a payment row; the journal carries the error for the
recovery lane. Convergence is proven by
`tests/paynow/settlement-durable.test.ts` ("…the recovery sweep settles it
exactly once"). **Caveat:** the 60 s sweep is deliberately disabled when
`isMockMode()`, so in the sandbox the live recovery pass was not exercised
end-to-end — only the invariant and the unit-level convergence were.

## 5. Can the preview access gate withstand malformed input?

| Check | Result |
| ----- | ------ |
| `node --test ops/preview/gate-cookies.test.mjs` | **6/6 pass** (malformed, prototype pollution, oversized, absent, unrelated-cookie, encoded) |
| Live `Cookie: tgs_uat=%E0%A4%A` | answered, gate stayed up |
| Live `Cookie: __proto__=x; tgs_uat=bad.sig` | answered, gate stayed up |
| Live 9 kB cookie value | answered, gate stayed up |
| `GET /__gate/health` | 200 |
| Anonymous `GET /` | 401 |
| `POST /__gate/login` correct | 303 + `HttpOnly` cookie |
| Authenticated `GET /` | 200 |
| WebSocket through gate+tunnel | connects ("Live via engine" in the header) |
| `GET /_/` | 403 |

Forwarding-header trust: the gate **overwrites** `X-Forwarded-For` /
`X-Forwarded-Proto` rather than appending, so a caller cannot choose the client
IP that the BFF's rate limiter keys on. Rate limiting: 12/IP and 5/username+IP
per 5 minutes, counted before the credential call, with `Retry-After: 300` —
verified live (429 during this round's repeated automated sign-ins, cleared
after the window).

Residual risk: the limiter is in-process, so a restarted BFF clears it, and a
distributed deployment would need a shared store.

## 6. What the Owner actually sees

- **Sign-in** no longer advertises `Tengasell#2025` or the three "Fill demo
  credentials" buttons; only the non-sensitive gating note remains
  (`screenshots-r5/m02-signin-no-demo-credentials.png`, 390×844).
- **Buyer journey** unchanged in shape — chooser, Paynow sandbox, paid order —
  now reachable at all (`01-access-gate`, `05-payment-chooser`,
  `08-payment-ready`, `09-paynow-sandbox`, `10-order-paid`; `m01`–`m03` at phone
  width).
- **Buyer-visible money change:** with `PAYMENT_CHARGE_MODE=order_total` the
  amount due is the win price **plus shipping** (US$33 → US$41 on this lot), and
  the receipt, payment record and escrow all agree. Under the default mode the
  amount due is unchanged at the win price.

No visual redesign is claimed: the interface differences are the removal of the
credential block and the amount rounding to the charged total.

## 7. What is still missing from certification

- **CI now exists for this head.** `.github/workflows/ci.yml` triggers only for
  PRs into `main`, which is why PR #26 had no run. It was dispatched explicitly
  on this branch (`workflow_dispatch`) — see the PR comment for the run URL and
  job results, including the blocking `paynow-security` lane.
- **Security gate:** `Tengasell Backend Security Gate (SEC-04)` exists only on
  `main` and has no `workflow_dispatch` trigger, so it cannot run on this ref
  without a workflow change. That is an owner decision, not something to work
  around.
- **Two review threads:** the malformed-cookie finding is fixed by the
  Moderator's `3785d00`; the mini-service `PORT` finding is fixed here
  (`service-port.ts` + 4 tests). Both replied to on the PR.
- **Independent review:** `@11-eleven-skm` — readiness is source + tests + CI,
  not a self-certification.

## 8. Unresolved risks

1. `final_price` remains the production default charge. Until the Owner
   authorizes `order_total`, buyers are not charged shipping even though §G says
   they should be; the ledger is now honest about it rather than overstating.
2. Finance still trusts `x-tgs-admin: 1` on loopback (no service-side token).
3. Rate limiting is per-process and in-memory.
4. Recovery sweep disabled in mock mode — a stuck sandbox settlement needs a
   manual/live-mode recovery pass.
5. `tsc` reports pre-existing errors inside `mini-services` (`bun:sqlite`, `Bun`
   globals); those files are outside the Next typecheck target and were not
   touched by this round beyond the port and money-model edits.
6. Order #9 remains `pending_payment` with a `pending` journal entry by design,
   as the drill artefact.
