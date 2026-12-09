# TENGASELL-BACKEND-READINESS-01 — LR02 RETURN (FINAL)

**Programme:** TENGASELL-BACKEND-READINESS-01 · **Round:** LR02 (reconstruction + full evidence chain)
**Return of:** the 11-11 TECH Programme Moderator's order (original chain lost to sandbox recycle; real rebuilt backend source required on GitHub)
**Prepared:** 2026-12-09 (UTC) · **Executing agent:** zwork (sandbox)

---

## Part I — What was ordered vs what was delivered

The order required a **real rebuilt backend source** on GitHub: the lost 7-commit chain
(`integration/r5-candidate` @ `d4108dfb`, base `3906b039`) was proven unrecoverable
(`ORIGINAL_SOURCE_UNAVAILABLE`; PR #27 `ARCHIVE-FORENSICS.md`), so this round reconstructs
the implementation on the exact R5 parent and delivers it with a complete evidence chain.

**Published branch:** `integration/tengasell-backend-readiness-01-r2` (base `3906b039`,
head `ce2fd53` at report time)
**Draft PR:** #28 → `feat/tengasell-paynow-r4-integration`
**Custody discipline (this round's lesson):** the executing sandbox was recycled **three
times during the round** (`/home/z/tgs-integ` + working tree lost twice, `/tmp` wiped once).
The source was pushed to GitHub **before** the evidence phase, so no recycle could lose the
implementation again. All runtime evidence below was generated **after** the final publication
from the published bytes.

## Part II — THE 10 RECEIPTS

### R1 — Provenance and branch integrity
- Reconstruction branch built from the exact R5 parent `3906b039` (PR #26's base, PR #27's
  documented base). Original source is NOT byte-identical to the lost chain — this is a
  **fresh reconstruction**; patch 0006's gateway trailing-slash lines + drivers are incorporated
  byte-exact from the PR #27 evidence, everything else re-implemented from the governing
  requirements.
- 17 files changed/added (6 modified, 11 new + receipts). PR #24 / PR #26 / PR #27 untouched.
- **Read-back verification:** a fresh clone of the published branch runs `node --test
  scripts/gateway-rules.test.mjs` → **18/18 PASS** and `bun ops/readiness/finance-policy-cert.mjs`
  → **14/14 PASS** cold (receipt `gateway-tests.txt`, `policy-cert.txt`). SHA-256 comparison
  local evidence-tree ↔ remote: **17/17 byte-exact** at final verification.

### R2 — Security property convergence (SEC-01, P0) — CLOSED
- Fail-closed gateway authorization boundary (`scripts/gateway-rules.mjs`):
  privileged ports (3006/3007/3008) refused (two-key opt-in), unlisted transform ports
  refused, internal assertion headers (`x-tgs-*`) stripped, **path convergence**
  (`normalizeEdgePath`): traversal (`..`) refused, `/internal` + `/admin` prefixes refused
  post-decode, malformed percent-encoding refused, leading-`//` authority smuggling refused,
  socket.io trailing-slash preserved (P6, the recovered patch-0006 regression).
- Service identity fail-closed: BFF **and** trade-engine `ADMIN_PASSWORD` from environment
  only — the public seed password is a fallback nowhere (P5).
- Evidence: gateway tests **18/18** + journey §0 (8/8 live negative probes: anonymous 401,
  unlisted port 403, privileged port 403, header spoof 403, internal path 403, `//admin`
  smuggling 403, allowed port 200).
- Driver defect found & fixed during evidence: `stack-restart.sh kill_port` used `lsof` only
  and missed the BFF's binding — fixed with an `ss` cross-check (`0c486a2`).

### R3 — Finance: provisional 5% commission, synthetic 0% VAT, versioned policy snapshots — CLOSED
- **5% on the winning bid only** — evidenced end-to-end: order #7 (win price US$92 +
  shipping US$8) → fee **460c = 5% × 9200c**, shipping uncommissioned (journey §8 +
  deliver-release `REL-7`).
- **Synthetic 0% VAT** — `vat_cents 0`; REL-7 books **no** `vat_liability` leg (zero-value
  legs omitted by design; storage CHECK enforces `amount_cents > 0`).
- **Versioned policy snapshots** — `commercial_policy_versions` immutable rows
  (full JSON snapshot, effective_at, superseded_at); orders stamp `policy_version` at
  funding; releases re-derive the split from the **governing** snapshot. Certification C1–C8
  (**14/14**): policy change appends a NEW version (5%/0% → 8%/15%), historical rows preserved
  verbatim, orders keep their governing pricing across a mid-flight change.

### R4 — Balanced ledger + idempotent settlement — CLOSED
- Every movement one balanced transaction: ESC-7 (`bank` 10000 / `escrow_liability` 10000),
  REL-7 (`escrow_liability` 10000 / seller 9540 + platform_revenue 460); whole book
  `verifyLedger()` / FIN-009 → **0 unbalanced transactions** (journey §8, post-restart,
  restored-store checks).
- Escrow may only hold the collection (`amount_mismatch` refusal); duplicate settlement
  protections: sandbox approval replay → **idempotent no-op** (journey §7 approve1 == approve2,
  same `paid` state, one payment row); duplicate fundEscrow/releaseEscrow replays are no-ops
  (C7).

### R5 — Six-store backup + non-destructive isolated restoration — CLOSED
- `backup-six-stores.mjs` (stamp `2026-12-09T01-12-41`): finance/comms/trust/govern/platform
  via **VACUUM INTO** + depot via WAL-checkpointed file copy; SHA-256 receipt
  (`receipts/backup-receipt.json`, 6 stores).
- `restore-isolated.mjs <stamp> 7` → **14/14 PASS**: integrity_check ok on every restored
  store; the restored depot **boots a disposable TrailBase** and returns order #7;
  cross-database agreement (records `final_price` ↔ finance `item_price_cents` 9200c ↔ 9200c,
  buyer/seller match on both planes); policy history preserved (v1 5%/0%); ledger balanced.
  Live stores untouched (throwaway tree `restore-<stamp>/`).
- Driver defects found & fixed during evidence: restore-isolated's spawn line was published
  malformed (quote-close typo — the file did not parse; repaired `51e6b65`, remote now parses
  and is byte-exact) + runtime portability (`node:sqlite` is node-only; `Bun.spawn` →
  `child_process.spawn`).

### R6 — E2E UAT journey (§0–§8) — CLOSED, FINAL RUN **35/35 PASS**
- Real stack (gateway :4340 → BFF :4330 → TrailBase :4310 / engine :3002 / finance :3006),
  three synthetic participants; auction #2007: concurrent bidding (buyer2 leads max 90),
  anti-snipe late bid (buyer1 max 95 → lead at **US$92 = min(95, 90+inc)**, end re-extended),
  **natural close** → exactly ONE order #7 (exactly-once); negatives (anonymous 401,
  non-winner refused — 404 ACL-invisibility is also fail-closed); simulated Paynow payment
  US$100 = 92 + 8 shipping (`PAYMENT_CHARGE_MODE=order_total`, the §G canonical mode),
  idempotent replay; money coherence on every plane: payment = receipt = escrow = 10000c,
  fee 460c, VAT 0c, policy v1. Full transcript: `receipts/journey-final.txt`.
- Intermediate runs 2/3 (30/5, 31/4) diagnosed and fixed: charge-mode env authority
  (default `final_price` is the safe production default; readiness certifies §G
  `order_total`) + the stale-BFF restart bug (R2) + over-strict §6 assertion. All
  documented, all resolved in the final green run.

### R7 — Cold-restart durability — CLOSED
- `stack-restart.sh` (all 9 ports stopped and restarted; health table all 200 —
  `receipts/stack-restart.txt`), then `post-restart-verify.mjs 7` → **7/7 PASS**: users
  survive (login), engine socket.io re-attaches through the gateway, order #7's finance row
  survives (escrow 10000c / released / policy v1), ledger still balances, records ↔ finance
  still agree (9200c ↔ 9200c).

### R8 — Publication quality gates — CLOSED
- Gateway rules **18/18**; policy cert **14/14**; trade-engine TypeScript parse clean
  (after the line-1254 repair `f2392c5`); journey **35/35**; restore **14/14**; post-restart
  **7/7**; deliver-release coherent (R4). Published tree byte-verified 17/17 vs the evidence
  tree at final check.

### R9 — Honest defect disclosure (transcription repairs this round)
The MCP-only publication path (no push credentials in the sandbox) required manual content
transcription; byte-verification caught and repaired three slips, each disclosed in its
commit: (1) trade-engine line 1254 `});` → `);` (syntax error, remote did not parse — fixed
`f2392c5`); (2) restore-isolated spawn-line template close quote → backtick (same class,
fixed `51e6b65` after a first repair `dec86c3` that re-introduced the slip — caught again
by byte-verification); (3) cosmetic comment-divider drift in 6 files (aligned, semantics
unaffected, all suites re-run green after alignment). The published branch is byte-verified
and all suites pass cold from a fresh clone.

### R10 — Reproduction instructions (from the published branch, cold)
```
git clone -b integration/tengasell-backend-readiness-01-r2 \
    https://github.com/kudzimusar/tengasell-auction.git && cd tengasell
node --test scripts/gateway-rules.test.mjs          # 18/18
bun ops/readiness/finance-policy-cert.mjs          # 14/14 (throwaway store)
# isolated stack: provision TrailBase v0.35.1 to /home/z/tgs-integ/tools/tb/trail,
# cp -r mini-services/trailbase-db/traildepot /home/z/tgs-integ/staging/traildepot,
# cp ops/readiness/readiness-users.migration.sql \
#    /home/z/tgs-integ/staging/traildepot/migrations/main/U1000000010__readiness_users.sql
# write stack.env (TRAILBASE_URL/DATABASE_URL/ADMIN_*/PAYMENT_CHARGE_MODE=order_total/
# PAYNOW_ALLOW_MOCK=1/PAYMENT_ENV=staging/ALLOW_SIMULATED_PAYMENTS=1 + db paths),
# prisma db push, next build --webpack, then:
bash ops/readiness/stack-restart.sh                # health table all-200
node ops/readiness/journey.mjs                     # 35/35, prints the orderId
node ops/readiness/deliver-release.mjs <orderId> readybuyer01 readyseller01
node ops/readiness/backup-six-stores.mjs           # 6-store receipt
node ops/readiness/restore-isolated.mjs <stamp> <orderId>   # 14/14
bash  ops/readiness/stack-restart.sh && \
node ops/readiness/post-restart-verify.mjs <orderId>        # 7/7
```

## Part III — Disposition

**Single disposition: READY_FOR_INDEPENDENT_SOURCE_REVIEW.**

- The rebuilt backend source is published on GitHub (branch + Draft PR #28), byte-verified,
  provenance-disclosed, and evidenced by a fully green chain (R2–R8).
- Not claimed: byte-identity with the lost original (impossible — source unavailable),
  production tax authority (0% VAT is an explicit synthetic placeholder), production
  deployment (no merge, no `main`, no live payments; boundaries held throughout).
- Open item for the reviewer: none blocking this disposition; the execution plan's Gate 6
  (independent source review) is the next programme step.

*All evidence receipts: `ops/readiness/receipts/` (journey, deliver-release, backup,
restore, restart, post-restart, gateway-tests, policy-cert). All disposable stores under
`/home/z/tgs-integ`. No production system was touched.*
