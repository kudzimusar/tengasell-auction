# G6G8 — STAGING ARCHITECTURE AND AUTHORIZATION

**Programme:** TENGASELL-BACKEND-READINESS-01 — G6G8 §9 (persistent, protected client staging) + §9.3 (Owner warrant)

## §1 What is DELIVERED now: the isolated real-stack runtime (VERIFIED_ISOLATED_RUNTIME)

The complete real application — the exact repository implementation, no browser-local mocks — boots cold from a fresh clone of the candidate branch:

| Component | Binding | Health evidence |
|---|---|---|
| TrailBase v0.35.1 (digest-verified `208e37e3…`) | 127.0.0.1:4310 | categories 200; participants login 200 |
| trade-engine (Socket.IO) | 127.0.0.1:3002 | service 200; admin session established |
| finance-service (HMAC internal channel) | 127.0.0.1:3006 | /health 200 |
| comms-service | 127.0.0.1:3005 | /health 200 |
| trust-service | 127.0.0.1:3007 | /health 200 |
| govern-service | 127.0.0.1:3008 | /health 200 |
| gis-service | 127.0.0.1:3004 | /health 200 |
| Next.js BFF (standalone, webpack build of the candidate HEAD) | 127.0.0.1:4330 | /api/public/status 200 |
| Gateway (fail-closed edge) | 127.0.0.1:4340 | / 200; all §0 negatives green |

Stores (all disposable, all environment-routed): Prisma platform `staging/db/platform.db` · TrailBase depot copy `staging/traildepot/` · finance/comms/trust/govern service stores. Secrets (ADMIN_PASSWORD, TGS_SERVICES_SECRET, NEXTAUTH_SECRET) live only in the uncommitted `staging/stack.env`. Payments are simulated (`PAYMENT_ENV=staging`, `PAYNOW_ALLOW_MOCK=1`, `ALLOW_SIMULATED_PAYMENTS=1`) — no live settlement is possible.

Boot/restart method (repeatable, no manual row inserts): provision the binary + depot copy + `stack.env`, `prisma db push`, `next build --webpack`, then the service/gateway launch sequence (see `SOURCE-CUSTODY-AND-INTEGRATION-REGISTER.md` §3 and the LR02 `stack-up.sh`/`stack-restart.sh` drivers, which drive exactly this topology).

## §2 Environment isolation (§9.2 — verified)

- No production marketplace account, TrailBase/Prisma store, Paynow transaction, notification recipient, staff privilege or domain is reachable from this stack: all bindings are loopback-only; the gateway's privileged internal ports are refused; no production credentials are present anywhere in the tree.
- All marketplace records created on it are synthetic (seeded catalog + readiness participants + freshly registered UAT accounts).

## §3 What is BLOCKED: the persistent protected HTTPS entry point (G8-01/02)

The task book §9.1 requires a **stable HTTPS URL with private/allowlisted access and a persistent isolated database volume** — a hosted deployment. §9.3 forbids starting ANY new paid infrastructure, externally accessible deployment, persistent hosted database write, DNS change or third-party activation without the Owner's specific approval. **That approval is not yet granted**, so no external staging exists and none was started.

## §4 The Owner warrant request (§9.3 — the smallest exact Owner action needed)

**Requested approval — G8 persistent staging deployment:**

1. **Provider/project/target:** Fly.io (the existing deployment family — `docs/DEPLOY_FLY.md` documents the topology), a NEW app (e.g. `tengasell-staging`) — never `tengasell-zw.fly.dev`, which stays untouched per the mandatory restrictions.
2. **Expected cost/spend control:** one small persistent VM + one persistent volume (est. within Fly's smallest paid tier, ~US single-digit monthly), single instance; auto-stop disabled; a hard spend cap set at provider level; teardown = app delete (volume destroyed).
3. **Exact source HEAD:** `integration/tengasell-backend-readiness-01-g6g8` @ the PR #29 head as approved by the G6 reviewer.
4. **Database/data isolation:** fresh empty stores created at first boot (the staging `stack.env` pattern: six SQLite stores on the persistent volume; NO production snapshot reused — the task book's §9.2 restriction honored); fictional UAT records only.
5. **External access policy:** private — Fly's built-in per-app access gate (or an edge allowlist) admitting the Owner's authorized testers only; no public announcement.
6. **Secrets provisioning:** Fly secrets CLI (ADMIN_PASSWORD, TGS_SERVICES_SECRET, NEXTAUTH_SECRET — freshly generated staging values, never production's); no secret in the repository.
7. **Rollback/backup/shutdown:** the six-store backup driver (`backup-six-stores.mjs`) scheduled nightly to the volume + a copy off-box; restore evidence pattern already certified (LR02 14/14); rollback = redeploy the prior pinned SHA; shutdown = `fly scale count 0` (data preserved) or app delete (full teardown).

**On approval, the remaining G8 gates (G8-02…G8-04) execute against this topology, then the Owner handoff package (`G6G8-OWNER-HANDOFF.md`) is finalized with the live URL.**

## §5 Cloudflare Quick Tunnel — explicitly NOT used for the persistent requirement

Per §9.1 a quick tunnel may serve isolated short-lived debugging only; it is ephemeral by nature and does not satisfy persistence. None was opened this round.
