# LOCAL-UAT-PAY-R4-01 — isolated preview runbook

Disposable, access-controlled UAT instance of the TengaSell payment plane.
Every service binds **loopback only**; the single public entry point is an
access-gated tunnel. Nothing here touches the production Fly app, live money,
or the published seed credentials.

- Public URL (this round): `https://correlation-leasing-drinks-reid.trycloudflare.com`
  — quick tunnels are ephemeral; a new hostname is minted per tunnel and the old
  one stops resolving. Revoking the tunnel is the revocation step.
- Stack root: `/tmp/paynow-r4-integ`
- Integrated worktree: `/tmp/paynow-r4-integ/wt` (branch `feat/tengasell-paynow-r4-integration`)
- Evidence: `/tmp/paynow-r4-integ/evidence`

## 1. Port map (all 127.0.0.1)

| Port | Service | Exposure |
| ---- | ------- | -------- |
| 4310 | TrailBase 0.35.1 (staging depot) | loopback only — `/_/` admin refused by the gate |
| 3002 | trade engine (+ WebSocket) | loopback only, allowlisted through the gateway |
| — | service ports | `TRADE_ENGINE_PORT` / `FINANCE_PORT`; the container's public `PORT` is deliberately ignored |
| 3006 | finance service | loopback only — **never** allowlisted (trusts `x-tgs-admin`) |
| 4330 | Next.js standalone (BFF) | loopback only |
| 4340 | gateway (`scripts/gateway.mjs`) | loopback only |
| 4350 | access gate (`ops/preview/access-gate.mjs`) | **the only public port**, via tunnel |

Port 3001 is deliberately left to an unrelated local app; the gateway maps
the frontend's `XTransformPort=3001` expectations onto 4310.

## 2. Start order

```bash
cd /tmp/paynow-r4-integ
set -a; . ./staging/stack.env; set +a          # app + service config
./start-engine.sh                              # trade engine  :3002
./start-finance.sh                             # finance       :3006
./start-next.sh                                # Next standalone :4330
GATEWAY_PORT_MAP=3001=4310,3002=3002 \
GATEWAY_ALLOW_PORTS=3001,3002 ./start-gateway.sh   # gateway :4340
set -a; . ./staging/gate.env; set +a           # gate credentials
./start-gate.sh                                # access gate :4350
./start-tunnel.sh                              # cloudflared quick tunnel
```

Quick tunnels are ephemeral — Cloudflare reclaims a hostname within hours and
the old URL stops resolving while `cloudflared` may still be running. Use the
supervisor instead of the individual scripts when re-publishing:

```bash
ops/preview/stack-up.sh            # starts whatever is down, fresh tunnel, prints the URL
ops/preview/stack-up.sh --no-tunnel  # local only
```

It writes the live hostname to `staging/public-url.txt` and always provisions a
new one, so "the URL" is whatever that file says — never assume the previously
shared hostname still works.

TrailBase is started from `/tmp/paynow-r4-integ/tools/tb/trail` against
`/tmp/paynow-r4-integ/staging/traildepot` (U1–U9 migrations + built-in schema).

## 3. Access control

The gate is a separate application-layer check in front of the tunnel:

- HMAC-signed, `HttpOnly` + `SameSite=Lax` cookie `tgs_uat`, 8 h TTL.
- Constant-time credential comparison; per-IP login throttle (5 attempts / 5 min).
- Refuses `/_/`, `/_admin`, `/api/_admin`, `/.git`, `/_data` and path traversal.
- Malformed cookies are parsed by `gate-cookies.mjs` and fail closed (6 tests).
- WebSocket upgrades require a valid session.
- Sets `X-Forwarded-*` so the BFF sees the real client.

Verified refusals over the public HTTPS host:

| Request | Result |
| ------- | ------ |
| `GET /` unauthenticated | `401` + gate login page |
| `POST /__gate/login` wrong password | `401` |
| `POST /__gate/login` correct | `303` → session cookie |
| `GET /` authenticated | `200` |
| `GET /_/` (TrailBase admin) | `403` |
| `XTransformPort=9999` | `403` |
| `XTransformPort=3006` (finance) | `403` |
| `XTransformPort=3001` (record API) | `200` |
| `XTransformPort=3006` with no allowlist | `403` — privileged ports are denied by default |
| caller-supplied `x-tgs-admin` | stripped at the edge |
| Records API unauthenticated | `401` |

## 4. Credentials

Held privately, never in PR text:

- Gate: `owner` / *(supplied out of band)*
- Buyer: `panashe` / *(supplied out of band)*
- Seller: `shamiso` / *(supplied out of band)*
- Admin: `admin` / *(supplied out of band)*

All 16 seeded accounts were rotated away from the published `Tengasell#2025`
before any exposure. Files are mode `0600` under `staging/`.

## 5. Teardown

```bash
cd /tmp/paynow-r4-integ
pkill -f 'cloudflared tunnel --url http://127.0.0.1:4350'   # revoke public URL
pkill -f 'ops/preview/access-gate.mjs'                     # :4350
pkill -f 'scripts/gateway.mjs'                             # :4340
pkill -f 'next-server|server.js'                           # :4330 (see pid file)
pkill -f 'trade-engine/index.ts'                           # :3002
pkill -f 'finance-service/index.ts'                        # :3006
pkill -f 'tools/tb/trail'                                  # :4310
rm -rf /tmp/paynow-r4-integ/wt /tmp/paynow-r4-integ/staging /tmp/paynow-r4-integ/evidence
```

Killing `cloudflared` is the revocation step: the `*.trycloudflare.com`
hostname stops resolving immediately and cannot be re-registered.

## 6. Known findings (not fixed here)

- **P1 — payment amount vs escrow amount.** `POST /api/paynow/initiate` charges
  `order.final_price` only (`src/app/api/paynow/initiate/route.ts`), while
  `order:pay` funds escrow with `itemPrice + shipping` per programme §G. The
  buyer's receipt reads "Total paid US$41" for a US$33 charge and a US$41 escrow
  hold. Fixing it changes what the buyer is charged and trips the
  `order-amount-mismatch` validation, so it is a payment-plane decision for
  review, not a preview patch.
- **P2 — sign-in page advertises the retired demo password.** The gate card
  still shows `Tengasell#2025` with "Fill demo credentials" buttons. Those
  credentials were rotated on this instance, so the buttons now fail. Seeded
  demo affordances must be disabled when passwords are rotated.
- **P2 — Turbopack build is broken** on `next/font/google`
  (`Can't resolve '@vercel/turbopack-next/internal/font/google/font'`).
  `next build --webpack` is the working path.
