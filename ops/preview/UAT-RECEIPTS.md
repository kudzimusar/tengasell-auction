# LOCAL-UAT-PAY-R4-01 — UAT receipts

Sanitised record of a real run against the isolated staging instance on
2026-12-07. No credentials, tokens or hostnames of private systems appear here;
the disposable preview hostname is included because it is single-use and
revoked on teardown.

## 1. Source under test

| Item | Value |
| ---- | ----- |
| R3 publication | `c63ee38..28c42d1` fast-forward on `feat/tengasell-paynow-completion` (PR #24) |
| R3 head | `28c42d1474b333e896ef7f088113b348386d53d7` |
| R4 correction | Draft PR #25 @ `e89d6f567fd9c30308b516e48fbf92add547e078`, 8 commits |
| Integration branch | `feat/tengasell-paynow-r4-integration` |
| Integration base | `28c42d1` + cherry-picked R4 (`29dfe79` … `ba40c40`) + preview hardening |
| Deployed SHA | the head of `feat/tengasell-paynow-r4-integration` (see PR body) |

R4 committed cleanly onto the R3 head with no conflicts in any of the eight
commits. `PAYMENT_ENV=staging` remains an explicit authority, so the reviewed
fail-closed guard still permits simulated settlement here while closing the
implicit `NODE_ENV=production → dev` downgrade.

## 2. Gates run on the integrated tree

| Check | Command | Result |
| ----- | ------- | ------ |
| Unit/integration | `npx vitest run` | **11 files / 93 tests passed** (91 before R4; +2 mock-safety cases) |
| Migration certification | `node ops/paynow-migration-cert.ts` | **19/19 passed** (needs Node, not Bun — `node:sqlite`) |
| Production build | `npx next build --webpack` | **compiled successfully in 19.1 s**, 93 static pages |

Turbopack build fails on `next/font/google`
(`Can't resolve '@vercel/turbopack-next/internal/font/google/font'`); webpack is
the working path and was used for the deployed build.

## 3. Public access path

| Check | Result |
| ----- | ------ |
| `GET /__gate/health` | `200` |
| `GET /` unauthenticated | `401` — gate login page |
| `POST /__gate/login` (correct) | `303` + `HttpOnly` session cookie |
| `GET /` authenticated | `200` — marketplace renders |
| `GET /_/` (TrailBase admin) | `403` |
| `XTransformPort=9999` | `403` |
| `XTransformPort=3006` (finance) | `403` |
| `XTransformPort=3001` (records) | `200` |
| Records API unauthenticated | `401` |
| `GET /api/public/status` | `200` |

The WebSocket upgrade also works through the tunnel — the header shows
"Live via trade engine" once a buyer is signed in.

Screenshots: `screenshots/01-access-gate.png`.

## 4. Buyer → Paynow sandbox → order → finance journey

Fixture order #6 (`auction 1048`, buyer `panashe`, seller `shamiso`,
US$33.00) was created against the staging database, then driven entirely
through the public HTTPS URL in a real browser.

| Step | Evidence |
| ---- | -------- |
| Gate login | `01-access-gate.png` |
| Buyer sign-in | session token issued by `/api/auth/login` |
| Order awaiting payment | `04-order-awaiting-payment.png` |
| Payment chooser | `screenshots/08-payment-ready.png` — Paynow method, EcoCash channel, phone entered |
| Paynow sandbox | `screenshots/09-paynow-sandbox.png` — "Sandbox mode", US$33, ref `TS-ORDR6-1796635512624` |
| Approve simulated push | sandbox → `#/orders/6` |
| Order paid | `screenshots/10-order-paid.png` — "Paid — awaiting dispatch", "Paynow · EcoCash · US$33" |
| Admin finance console | `screenshots/11-admin-finance-ledger.png` — escrow holding, `ESC-6` |

### Database state after settlement

```
orders                 id 6   status paid   paid_at 2026-12-07T09:25:21Z   final_price 33.0
payments               id 5   order 6   paynow-ecocash   settled   33.0   TS-ORDR6-1796635512624
paynow_sessions        id 12  order 6   TS-ORDR6-1796635512624   paid   ecocash
paynow_order_settled   order 6   reference TS-ORDR6-1796635512624   completed_at 2026-12-07T09:25:21Z
audit_events           action order:pay   entity orders/6   source web
```

### Finance ledger (double-entry, balanced)

```
ESC-6  bank              debit(Buyer payment for order #6 (item 3300c + shipping 800c))
ESC-6  escrow_liability  credit(Escrow held for order #6 — seller shamiso)     4100c
```

Ledger integrity is reachable only through the BFF (`127.0.0.1:3006`, never
allowlisted at the gateway).

## 5. Isolated-data provenance

- TrailBase 0.35.1 (`trail v0.35.1-0-gc5b932db`, sqlite 3.53.2) on a fresh
  depot at `staging/traildepot`; U1–U9 migrations plus the built-in schema
  applied from scratch; 11 categories and 52 auctions seeded.
- Finance service on its own `financedb` file (`FINANCE_DB_PATH`), no shared
  state with production.
- All 16 seeded accounts rotated away from the published `Tengasell#2025`
  before exposure; the old password returns `401`, the new one `200`.

## 6. Findings raised by this run

### P1 — buyer is charged the win price, escrow is funded with win price + shipping

Order #6: the Paynow session, the settled payment and the buyer's receipt all
say **US$33**, while the escrow hold is **4100 cents (US$41)** =
`item 3300c + shipping 800c`.

- `src/app/api/paynow/initiate/route.ts` charges `order.final_price` only.
- `mini-services/trade-engine/index.ts` funds escrow with `itemPrice + shipping`
  per programme §G ("buyer pays win price + shipping").

The marketplace therefore holds more escrow than it collected. Changing this
changes what the buyer is charged and trips the `order-amount-mismatch`
validation, so it needs an explicit payment-plane decision rather than a
preview patch.

### P2 — the migration/ledger accounting and the charge disagree by design of the above

The ledger books `bank` debit of 4100c for a 3300c collection; the shortfall is
invisible in the ledger because both legs use the same inflated amount.

### P2 — direct wallet methods settle without a gateway

Selecting the **EcoCash** tile at the method level (as opposed to the EcoCash
*channel* inside Paynow) marks an order `paid` with
`payments.method = "ecocash"` and `reference = <the buyer's phone number>`, and
writes **no** `paynow_sessions` and **no** settlement marker. Order #5 settled
this way during exploratory testing:

```
orders     id 5  status paid
payments   id 4  method ecocash  settled  150.0  reference 0771000001
paynow_sessions    (none for order 5)
```

In staging this is the simulated-wallet path. It should be confirmed that this
path cannot exist with `PAYMENT_ENV=production`, because a buyer-side action
that marks an order paid without any gateway confirmation is a fraud surface.

### P2 — sign-in page still advertises the retired demo password

`03-signin-page.png` shows `Tengasell#2025` with three "Fill demo credentials"
buttons. Those credentials were rotated on this instance before exposure, so the
buttons now fail. Any credential rotation must also disable the seeded demo
affordances.

## 7. Teardown

`RUNBOOK.md` §5. Killing the tunnel process revokes the public hostname; the
staging depot, finance database and worktree are then deleted.
