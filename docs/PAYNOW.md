# Paynow (Zimbabwe) — Integration Runbook

Tengasell takes buyer payments through **Paynow Zimbabwe** (`paynow.co.zw`) —
EcoCash, InnBucks (mobile-money pushes) and Visa / Mastercard (hosted card
checkout). This document is the single source of truth for how the
integration works, how to configure it, and how to go live.

---

## 1. Architecture

```
Buyer (PWA)                      Next.js BFF                       Paynow             TrailBase
    │                                │                               │                   │
    │ 1. POST /api/paynow/initiate   │                               │                   │
    │   { orderId, method, phone }   │── 2. initiateTransaction ───▶ │                   │
    │◀─ 3. redirectUrl, reference ──│      (signed form POST)       │──▶ hash-verified  │
    │                                │                               │    response       │
    │ 4. window.location → redirect  │                               │                   │
    │    (sandbox page in mock mode,  │                               │                   │
    │     paynow.co.zw in live mode)  │                               │                   │
    │                                │                               │                   │
    │        ┌──────────── payment happens on Paynow / buyer phone ──┼───────────────────┤
    │        │                       │                               │                   │
    │        │                       │◀ 5. resulturl webhook ──────── │                   │
    │        │                       │   POST /api/paynow/callback   │   (hash-verified) │
    │        │                       │   → settle order ──────────────────────────────▶ │
    │ 6. browser returns to RETURN   │                               │                   │
    │    URL (#/orders/{id})         │                               │                   │
    │ 7. order page polls every 4s ─│ POST /api/paynow/poll         │                   │
    │    ← paid → toast + reload ───│  { orderId } → settle if paid │── pollurl GET ▶  │
    │                                │                               │                   │
    │                                │ 8. sweep (60s, live only)     │                   │
    │                                │    paynow-reconcile.ts polls  │                   │
    │                                │    stale pending sessions ──▶│  (webhook backup) │
```

**Files**

| File | Role |
| --- | --- |
| `src/lib/server/paynow.ts` | Paynow Web Payments client — `initiateTransaction`, `pollStatus`, `validateCallback` (MD5 hash), and the mock/sandbox adapter |
| `src/lib/server/paynow-order.ts` | Order glue — session rows, buyer auth, settlement that mirrors the trade engine's `order:pay` (orders row → paid, payments row, seller notification, audit event, finance `order.paid`) |
| `src/lib/server/paynow-reconcile.ts` | 60s reconciliation sweep — polls pending sessions on Paynow so a payment completes even when the webhook is dropped |
| `src/app/api/paynow/initiate/route.ts` | Buyer-authenticated session opener (order ownership re-verified with the buyer's token) |
| `src/app/api/paynow/poll/route.ts` | Status by merchant `reference` **or by `orderId`** (return-page poll loop) |
| `src/app/api/paynow/callback/route.ts` | `resulturl` webhook — hash-verified, answers plain `OK`, settles paid |
| `src/app/api/paynow/sandbox/route.ts` | Mock-mode approve/decline (403 when live credentials are set) |
| `src/components/tengasell/pages/pay/paynow-sandbox.tsx` | Hosted sandbox checkout page (`#/pay/{reference}`) for mock mode |
| `src/components/tengasell/pages/orders/paynow-return.tsx` | Return-page poll hook + status banner |

**Completion guarantees (defense in depth)** — a paid buyer always gets
their order settled, in this order:

1. **Webhook** — Paynow POSTs the `resulturl` (primary path; hash-verified).
2. **Return-page poll** — the buyer's browser polls `/api/paynow/poll`
   `{ orderId}` every 4s while the order is `pending_payment`.
3. **Reconciliation sweep** — every 60s the BFF re-polls pending sessions
   older than 120s directly on Paynow (`paynow-reconcile.ts`, started from
   `src/instrumentation.ts`).
4. **Finance backfill** — the finance service's own 60s sweep funds escrow
   for any paid order the events missed.

All settlement paths are **idempotent**: the order-status guard, the
payments-row reference de-duplication, and an in-process settle lock keep
concurrent webhook/poll/sweep calls from double-writing.

---

## 2. Modes

| | **Mock / sandbox** | **Live** |
| --- | --- | --- |
| Active when | `PAYNOW_INTEGRATION_ID` or `PAYNOW_INTEGRATION_KEY` unset | both set |
| Checkout | hosted sandbox page `#/pay/{reference}` (approve / decline buttons) | Paynow hosted checkout (EcoCash push, InnBucks push, card) |
| Settlement | `/api/paynow/sandbox` route | webhook + poll + sweep |
| `initiate` response `mode` | `"sandbox"` | `"live"` |

The mock adapter reproduces the real response shapes exactly (url-encoded
forms, hash-signed) so the wiring that runs in sandbox is the wiring that
runs in production — only the endpoint differs.

---

## 3. Getting to live mode

1. **Merchant account** — register at <https://www.paynow.co.zw>
   (business details + bank/settlement account). Approval is manual;
   Paynow support (`support@paynow.co.zw`) responds within days.
2. **Integration credentials** — in the Paynow merchant admin create an
   integration of type **Web Payments**. Copy the **Integration ID** and
   **Integration Key**.
3. **Environment** (Fly secrets for production):

   ```bash
   fly secrets set \
     PAYNOW_INTEGRATION_ID=… \
     PAYNOW_INTEGRATION_KEY=… \
     PAYNOW_RETURN_URL=https://tengasell-zw.fly.dev \
     PAYNOW_RESULT_URL=https://tengasell-zw.fly.dev/api/paynow/callback
   ```

   * `PAYNOW_RETURN_URL` — where the buyer's browser lands after paying.
     Defaults to `{origin}/#/orders/{id}` per order.
   * `PAYNOW_RESULT_URL` — the webhook. Must be publicly reachable and
     answer `200 OK` (exact body `OK`) or Paynow will retry.
   * The integration key is the **only** signing secret — treat it like a
     password (never in the repo, see `docs/SECRETS.md`).
4. **Verify** —
   `curl -X POST https://…/api/paynow/initiate` with a real buyer order, or
   simply pay a US$1 test listing end-to-end and watch:
   - `paynow_sessions` row → status `paid`
   - `orders` row → status `paid`, `paid_at` set
   - `payments` row with method `paynow-{channel}` and the `TS-ORDR…` reference
   - `audit_events` row `order:pay` (source `web`)
   - finance: escrow funded for the order
   - buyer's return page flipped to *Paid* without a manual reload

---

## 4. Protocol details (why the code looks like it does)

- **Hash algorithm** — `MD5( encodeURIComponent( concat(values in order) )
  + integrationKey )`, hex uppercase. Field order matters, which is why
  callback bodies are parsed as ordered forms, never as JSON.
- **Initiate** — POST `application/x-www-form-urlencoded` to
  `https://www.paynow.co.zw/interface/initiatetransaction` with `id`,
  `reference`, `amount` (2dp), `additionalinfo`, `returnurl`, `resulturl`,
  `authemail`, `status: "Message"`, optional `method` + `phone` for
  mobile-money pushes. The **response hash is verified** before anything
  is trusted.
- **Merchant references** — `TS-ORDR{orderId}-{epochMs}` (validated by
  regex; unique per attempt, which is what makes payments rows safely
  de-duplicatable).
- **Statuses** — Paynow speaks `paid` / `awaiting delivery` (settled),
  `cancelled` / `cancelled by user`, `failed`, `disputed`, `refunded`.
  Tengasell maps these onto session statuses `paid` / `cancelled` /
  `failed` / `disputed`; a session that is already **paid is never
  downgraded** by a late repeat webhook. Post-payment disputes surface on
  the session (support path, finance console handles refunds/chargebacks).
- **Webhook response** — plain text `OK` with HTTP 200. Anything else and
  Paynow keeps retrying.

---

## 5. Operations

- **Watch** `paynow_sessions`: `pending` older than a few minutes with a
  live `poll_url` should self-resolve within 60s (the sweep) — if it does
  not, check Paynow's status page and the sweep logs (`paynow-sweep`).
- **Audit trail** — `order:pay` (settlement, buyer user), `paynow:callback`
  (webhook transitions), `paynow:reconcile` (sweep transitions). Repeat
  deliveries that change nothing write nothing.
- **Finance reconciliation** — the admin console reconciliation run flags
  `payment_without_escrow` / `paid_order_without_escrow` exceptions; any
  Paynow-paid order stuck there self-heals on the next finance sweep.
- **Disputed sessions** — do not alter the order; handle through the
  support/refund flow (trust → finance consoles).

---

## 6. Go-live checklist

- [ ] Paynow merchant account approved; Integration ID + Key obtained
- [ ] `PAYNOW_INTEGRATION_ID` / `PAYNOW_INTEGRATION_KEY` set (Fly secrets)
- [ ] `PAYNOW_RETURN_URL` / `PAYNOW_RESULT_URL` point at the public origin
- [ ] Webhook verified: a real US$1 payment settles end-to-end (order →
      payments → notification → finance escrow → receipts)
- [ ] Buyer return page flips to *Paid* without manual reload
- [ ] Webhook-drop drill: pay with `PAYNOW_RESULT_URL` temporarily blocked
      → return-page poll **or** the 60s sweep settles the order
- [ ] Refund path exercised once via the finance console (credit note +
      ledger stays balanced)
- [ ] ZIMRA: Paynow transaction reports exported for the VAT pack

---

## 7. Verifying the build lane locally (CI mirror)

The `CI` workflow ("Build and smoke test") can be mirrored step-for-step on a
workstation before pushing:

```bash
npm ci --no-audit --no-fund
npx prisma generate
DATABASE_URL="file:$PWD/ci.db" npx prisma db push --skip-generate
DATABASE_URL="file:$PWD/ci.db" npm run build
DATABASE_URL="file:$PWD/ci.db" PORT=3100 HOSTNAME=127.0.0.1 node .next/standalone/server.js &
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:3100/                  # 200
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:3100/api/public/status # 200
curl -s http://127.0.0.1:3100/api/public/status | grep -q '"ok":true'            # contract
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:3100/api/v1/listings   # 401
```

Two points where a local run can silently diverge from CI:

- `DATABASE_URL` must be an **absolute** `file:` path for **both** the
  `prisma db push` and the server boot — a relative path resolves against
  `prisma/schema.prisma` for the push but against the standalone server's
  working directory at runtime, so the server opens an empty database and
  `/api/public/status` fails with `P2021 — table does not exist`.
- Use `npm ci`, not `bun install`: `package-lock.json` pins the `next`
  version CI builds with; a `bun.lock`-resolved tree can carry a different
  `next` minor and is not what the lane verifies.

---

## 8. The security suite — running it locally

The Paynow payment plane is pinned by a negative-test suite: **60 adversarial
cases in 7 files** under `tests/paynow/` (vitest, node environment). The
suite ships its own emulators — an in-memory TrailBase records-API emulator
and a Paynow gateway emulator installed on `global.fetch` (with
UNIQUE-reference conflict semantics) — so it needs **no database, no network
and no DOM**.

What it pins — the R1–R7 remediation contract from
TENGASELL-PAY-R1-SECURITY-01:

| Req | Guard under test |
| --- | --- |
| R1 | poll access control — authentication, party visibility, cross-buyer 404, reference enumeration indistinguishable from unknown |
| R2 | sweep fairness — cursor wrap past the batch limit; abandoned sessions cannot starve later paid ones |
| R3 | durable settlement — journal claim/recovery; crash mid-settle completes exactly once; duplicate callbacks and cross-process races write one row |
| R4 | gateway trust — amount cross-check (mismatch → disputed), pollurl allowlist (unsafe never stored/called), invalid hash 403 |
| R5 | client recovery — paid only from an `ok:true` 2xx body; bounded transient-retry budget; 401 → sign-in state; pay button disabled in flight |
| R6 | mock/live isolation — mock fails closed in production; sandbox approval 403 without credentials; `ALLOW_SIMULATED_PAYMENTS` engine gate |
| R7 | return & privacy — per-order return URL normalization; no raw phone in the sandbox redirect; masked phone; minimal customer-safe DTO |

Local run — the exact mirror of the blocking `paynow-security` CI lane:

```bash
npm ci --no-audit --no-fund
npm install --no-save --no-audit --no-fund vitest@3.2.7
npx vitest run
# Test Files  7 passed (7)
#      Tests  60 passed (60)
```

The runner is installed `--no-save` at the pinned version so the shared
`package-lock.json` does not move for a dev-only tool — bun-based local
development installs it the same way when working on the suite.



---

## §9 — Settlement hardening (TENGASELL-PAY-R1-SECURITY-01-R2)

The R2 corrective programme hardens settlement to database-enforced
guarantees. Four changes, all enforced by SQLite itself (migration
`U1000000008__paynow_settlement_guards.sql`):

### 9.1 — The order-level settlement invariant (§2)

`paynow_order_settled` is the authoritative completion marker:
`order_id` is the **PRIMARY KEY** — an order settles exactly once, ever.
The durable settlement steps (order transition, payments row) run first;
the marker INSERT is the atomic instant the settlement becomes
authoritative. Only the marker's owner fires the finance `order.paid`
event (escrow funded once) and the seller notification.

A **second, distinct successful gateway reference** finds the marker
occupied and is routed to the durable duplicate-payment exception path:
journal row → `status = duplicate_payment` (gateway evidence preserved),
an `audit_events` row `paynow:duplicate-payment` (both references,
amounts, method), and a `paynow.duplicate-payment` event to the finance
service (its `events_log` is the actionable queue for a human refund
decision — the finance sweep never funds an order twice, so this signal
moves no money). No second normal settlement, no second payments row on
the sequential path, no duplicate escrow funding — ever.

### 9.2 — Claim leases: database-arbitrated compare-and-swap (§3)

Every settlement claim carries a random `claim_token` and a
`lease_expires` instant. Takeover of a stale claim is DELETE + re-INSERT
on the `UNIQUE(reference)` row — the unique index is the CAS arbiter, so
two workers racing to take over the same claim cannot both win: SQLite
serializes the insert and the loser backs off on a fresh lease it must
respect. Completion writes are token-checked (a stale worker resuming
after its lease expired can never overwrite a newer claimant's completed
work). A failed attempt expires its own lease immediately so recovery
retries without waiting out the window. Pre-R2 rows (NULL token/lease)
are takeover-eligible by construction — no backfill required.

### 9.3 — The payment-environment policy (§4)

`PAYMENT_ENV` (falling back to `NODE_ENV`) resolves to
`production | staging | dev` and governs **every** simulated-settlement
surface — the BFF's mock Paynow adapter and the trade engine's
simulated `order:pay` gate enforce the identical policy independently:

| Environment | Simulated settlement |
| --- | --- |
| `production` | **Prohibited — no flag can enable it** (`PAYNOW_ALLOW_MOCK` / `ALLOW_SIMULATED_PAYMENTS` are ignored) |
| `staging` | Only with the explicit opt-in flag set to 1 (isolated demo authority for production-mode builds — cannot be mistaken for live money) |
| `dev` | Explicit flag decides; unset = dev default (allowed) |

The BFF spawns the engine with the resolved environment + an explicit
flag value; the engine re-evaluates its own copy of the policy from its
environment (defence in depth: a hand-edited engine flag on a production
deployment still fails closed). No browser-controlled input can elevate
payment authority — the policy reads server-side process environment
only.

### 9.4 — The recovery window (§5)

The buyer's payment-SLA (48h deadline to pay) and the reconciliation
retention policy are now separate concepts. Settlement recovery is
driven by the settlement journal (`status = pending` — a bounded set),
so **an incomplete paid settlement never ages out of recovery**: 1 hour,
49 hours or 7 days old, it is retried. A paid settlement that is still
incomplete beyond the payment-SLA is surfaced **once** as a durable
operational exception (`audit_events` row `paynow:recovery-exception`,
journal `last_error`) for explicit finance action — never silently
dropped. A rotating safety net also scans paid sessions with **no journal
row at all** (settle attempt crashed before the claim insert), with no
age cutoff.

### 9.5 — Verification

- The negative-test suite grew from 60 to **87 cases** (10 files): three
  new files pin the order invariant (`order-invariant.test.ts`), claim
  exclusivity (`claim-exclusivity.test.ts`) and the recovery window
  (`recovery-window.test.ts`); `mock-safety.test.ts` gained the
  production-denial matrix (production + flag = still blocked; staging
  authority matrix; `paymentEnvironment` precedence).
- Migration certification is reproducible: `node
  ops/paynow-migration-cert.ts` — clean install, upgrade from the live
  recovered database state (U7→U8), constraint proofs (duplicate
  reference rejected, '' references allowed, marker PK + UNIQUE, NULL
  leases for pre-R2 rows) and a rollback drill — **12/12 pass**, on
  disposable databases only.

```bash
npx vitest run
# Test Files  10 passed (10)
#      Tests   87 passed (87)
```

## §10 — Real-runtime proof & the blocking CI lane (TENGASELL-PAY-R1-SECURITY-01-R3)

### 10.1 — What R3 corrected (the review's two P0 findings)

1. **The claim protocol was ACL-impossible.** R2's stale-claim takeover
   used a records-API **DELETE + re-INSERT** arbitrated by
   `UNIQUE(reference)` — but the committed ACL for
   `paynow_settlements` grants only CREATE/READ/UPDATE. The emulator
   suite could not prove real TrailBase behaviour, and in production the
   takeover would have failed on every real call.
2. **The payments row preceded the marker.** `settlePaidOrderInner()`
   wrote the payments row before the `paynow_order_settled` insert, so
   two distinct paid references could each write a payments row before
   either lost the marker race.

### 10.2 — The corrected protocol (shipped in commits `51a2908`…`c63ee38`)

- **`paynow_settlement_claims`** — an **append-only claim ledger**
  (migration `U1000000009`): every claim is one INSERT with
  `UNIQUE(reference, epoch)`. Racing workers — fresh acquisition or
  expired-lease takeover — insert the same next epoch and **exactly one
  wins**; the loser fails closed. The current claimant is the
  highest-epoch row; a claim is fresh while its `lease_expires` is in
  the future. Nothing is ever deleted (payment evidence is preserved
  and the protocol needs only CREATE/READ/UPDATE — exactly the
  committed ACL).
- **Marker-first arbitration** — `settlePaidOrder` inserts the
  `paynow_order_settled` marker **before any financially significant
  write** (order transition, payments row, notification, audit,
  finance). The losing *distinct* reference routes straight to the
  durable duplicate-payment exception path; the losing *same* reference
  converges (step 4a heal). A failing claimant expires its own lease so
  takeover is immediate.

### 10.3 — The real-service drill (the emulator-grade gap, closed)

`ops/paynow-real-service-drill.ts` proves the protocol on a **real
TrailBase v0.35.1** instance with the **real production module**
(imported as-is — no emulation, no stubbed network): 8 checks — real
ACL refusals (anonymous + non-admin), append-only enforcement (DELETE
refused even for the admin token), a genuine two-process
same-reference race, a two-process **distinct-reference race** with the
duplicate-payment exception path, expired-lease takeover, crash-after-
marker recovery, late-repeat no-op, and ledger integrity. Result:
**8/8 PASS**.

```bash
# against a disposable depot copy (refuses non-localhost targets):
TRAILBASE_URL=http://127.0.0.1:3201 FINANCE_URL=http://127.0.0.1:3299 \
  bun ops/paynow-real-service-drill.ts
```

### 10.4 — Current verification numbers

- negative-test suite: **91 cases / 11 files** (`order-arbitration.test.ts`
  added — deterministic interleave barrier; the emulator mirrors the
  DB-enforced guards);
- migration certification: `node ops/paynow-migration-cert.ts` —
  **19/19** (incl. U9 clean install, live-state upgrade U7→U8→U9, claim
  ledger CAS constraint proofs, rollback drill);
- real-service drill: **8/8** on TrailBase v0.35.1 (§10.3);
- CI at the R3 head: build-and-smoke **success** (lint/typecheck lane
  reports the known pre-existing baseline debt, non-blocking).

### 10.5 — The blocking CI lane & the owner handoff

The `paynow-security` lane (the §8 recipe executed by CI: checkout →
Node 22 → `npm ci` → `npm install --no-save vitest@3.2.7` →
`npx vitest run`, no `continue-on-error`) is committed in the custody
chain between `build-and-smoke` and `quality`. The writing transport
lost repository write access during R3 (403 on tree creation), so the
lane ships as a **reusable Owner artifact** under `ops/patches/`:

- `ops/patches/0001-ci-paynow-security-lane.patch` — the exact
  `git am`-able lane commit;
- `ops/patches/README.md` — three one-shot apply options (GitHub web
  editor / authenticated local git push / re-authorizing the transport
  App) plus the branch-protection owner action (mark *"Paynow security
  suite (blocking)"* a required status check before merging to main).

Until it lands, the suite runs locally exactly as the lane would (§8
recipe) and the 91/91 result is that run. No permission was bypassed.
