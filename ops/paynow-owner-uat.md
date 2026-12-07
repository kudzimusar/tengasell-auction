# Paynow owner-assisted UAT — local real-stack path (R3 §8)

**Status of the hosted staging preview (read this first):** a $0 hosted,
access-controlled HTTPS staging preview **cannot be provisioned from the
implementation sandbox** — the environment exposes a single gateway port
serving the agent sandbox's own preview app, controls no DNS/TLS, and the
programme custody rules prohibit production deployment and DNS changes.
**No URL is invented and no static mock is presented as the app.** The
verified-locally path below is the owner-assisted alternative required by
the R3 dispatch: everything runs on the Owner's machine against a real
TrailBase + the real services, with stage-only simulation and
nonproduction identities.

The settlement plane itself is **not** left to imagination: the
implementation agent already executed `ops/paynow-real-service-drill.ts`
against a real disposable TrailBase v0.35.1 instance — **8/8 PASS**
(including the two-process distinct-reference race and the
duplicate-payment exception path) — see `ops/reports/paynow-r3-report.md`
§D for the captured output. What the UAT below adds is the Owner's
eyes-on confirmation through the actual frontend.

---

## 0. What you need

- a machine with Node 22+, Bun, and unzip (the repo's standard dev env);
- ~1 GB free disk for the TrailBase binary and a disposable depot copy;
- no Paynow merchant credentials — the whole run is mock/stage-only.

## 1. Bring up the real node (disposable — never production)

Follow `docs/REAL_STACK.md` "Bring it up", summarized here:

```bash
git clone https://github.com/kudzimusar/tengasell-auction.git
cd tengasell-auction
git checkout feat/tengasell-paynow-completion   # the R3 candidate head
git rev-parse HEAD   # record it — this exact SHA is your UAT subject

# one-time: fetch the TrailBase v0.35.1 binary (x86_64_linux shown)
mkdir -p .tools && cd .tools
curl -sSL -o tb.zip \
  "https://github.com/trailbaseio/trailbase/releases/download/v0.35.1/trailbase_v0.35.1_x86_64_linux.zip"
# verify the SHA-256 against the release page (208e37e3c369b57d…96), then:
unzip -oq tb.zip && chmod +x trail && cd ..

# disposable depot copy (never point this at any real database)
rm -rf /tmp/tb-node && mkdir -p /tmp/tb-node
cp -R mini-services/trailbase-db/traildepot /tmp/tb-node/traildepot
.tools/trail --depot /tmp/tb-node/traildepot run --address 0.0.0.0:3001 &

# dependencies + the app (dev mode is fine for UAT; PAYMENT_ENV=staging
# keeps simulated settlement an explicit, isolated authority)
bun install
PAYMENT_ENV=staging TRAILBASE_URL=http://127.0.0.1:3001 \
  DATABASE_URL="file:$PWD/ci.db" bunx next dev -p 3000 &

# finance + trade engine (escrow visibility in the finance console)
cd mini-services/finance-service && bun install && bun index.ts &
cd ../trade-engine && bun install && bun index.ts &
cd ../..

# gateway (routes /?XTransformPort= to the right service)
node scripts/gateway.mjs --port 8080 --app 3000
```

Open `http://127.0.0.1:8080`.

## 2. Pre-flight gates (run these first — they must all be green)

```bash
npm ci --no-audit --no-fund
npm install --no-save --no-audit --no-fund vitest@3.2.7
npx vitest run          # → 11 files / 91 tests passed
node ops/paynow-migration-cert.ts   # → 19/19 certifications passed

# the real-service settlement drill against the running TrailBase:
TRAILBASE_URL=http://127.0.0.1:3001 FINANCE_URL=http://127.0.0.1:3299 \
  bun ops/paynow-real-service-drill.ts   # → 8/8 drill checks passed
```

(If the drill complains the finance capture port is taken, retry — 3299 is
scratch space.)

## 3. Buyer UAT (mock checkout through the actual UI)

Test accounts: the seeded marketplace personas (see
`mini-services/trailbase-db/traildepot/migrations/main/U1000000001__users.sql`
— the demo password note is in that file's header; no live identity is
used anywhere in this run).

1. **Sign in as a buyer** (e.g. `panashe`) from `http://127.0.0.1:8080`.
2. Win a low-price auction (or use the seeded `pending_payment` order
   visible on `#/orders`).
3. From the order, choose **Paynow** — pick the EcoCash method, enter the
   phone number, confirm.
   - You land on the hosted sandbox checkout page `#/pay/{reference}` —
     verify the amount/method/title match the order and the phone is
     **masked**, never the raw number in the URL.
4. **Approve** on the sandbox page.
5. You are returned to `#/orders/{id}` — the return-page poll banner must
   flip to **paid** within a few seconds (path 2); the order shows PAID.

**Expected evidence to capture:** the paid order screenshot; the
`paynow_sessions` row (status `paid`) and the `payments` row
(`paynow-ecocash`, `settled`) via the admin console or sqlite; the seller
notification ("Payment received … dispatch within 3 days").

## 4. Finance UAT

1. Open the finance console (finance-service port via the gateway).
2. Verify the escrow ledger funded **exactly once** for that order
   (`order.paid` event → `fundEscrow` idempotent).
3. The events log shows the `order.paid` entry for the settled order.

## 5. Negative UAT (the important part)

1. **Timeout recovery:** kill the app mid-`pending_payment` (Ctrl-C right
   after initiating), restart it, wait 60s+ — the reconcile sweep must
   still settle the approved session (path 3) and the order must NOT fall
   through to 48h cancellation.
2. **Duplicate payment:** re-initiate Paynow on the *already-paid* order
   from the same buyer session and approve it again — the second reference
   must NOT create a second payments row or second escrow funding; instead
   the journal shows `duplicate_payment`, an audit row
   `paynow:duplicate-payment` exists, and the finance console lists the
   duplicate-payment exception for a human refund decision.
3. **Amount tamper (optional, sqlite):** flip the session's `amount` after
   initiation — settlement must refuse (`order-amount-mismatch`, disputed
   session, audit row) and never mark the order paid.

## 6. Receipt

Record: the HEAD SHA you tested, date, operator name, the screenshots
(order paid, finance escrow, duplicate-payment console), and any deviation.
A filled receipt template lives at the end of
`ops/reports/paynow-r3-report.md` §G.

---

## Pre-deployment gate (unchanged, before any live go-live)

The Paynow merchant account checklist in `docs/PAYNOW.md` §3 (integration
ID/key, webhook drop drill, first live transaction) — none of it is
touched by this UAT; live payments remain HELD behind Owner authority.
