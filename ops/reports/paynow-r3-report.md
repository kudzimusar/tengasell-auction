# TENGASELL-PAY-R1-SECURITY-01-R3 — Evidence Record

**Programme:** TENGASELL-PAY-R1-SECURITY-01-R3 (real-runtime settlement
proof, blocking CI publication, preview/UAT path, custody reporting)
**Branch:** `feat/tengasell-paynow-completion` (PR #24)
**Disposition proposed:** `READY_FOR_INDEPENDENT_REVIEW` for the code
correctness gates (B, C) with two explicitly-owned blockers (D: CI lane
transport; F: hosted preview) — see §H. No self-certification: the
independent reviewer (`@11-eleven-skm`) acceptance remains pending and
separate.

---

## A. Source custody

| Item | Value |
| --- | --- |
| Starting SHA (entry) | `c63ee387981ea9b9ca690adabcaa3e1689eac063` (58th commit, PR #24 head) |
| Environment note | the sandbox was recycled **twice** during R3 (after the completion-record comment) — both times the working tree was re-cloned from GitHub and custody re-verified (0/0 with origin, clean tree, no stashes). The first continuation chain (SHAs `cc521ae`…`70dec37`, referenced in the R3 completion-record PR comment) was lost in the second recycle **without ever being pushed** (the transport refused every write, §E); the identical content was rebuilt as the present chain below. The earlier comment's SHAs are therefore **void** — this report's chain supersedes them. |
| R3 §3/§4 state found on entry | already implemented by the prior R3 session (commits `51a2908`, `5544086`, `25e0d5c`, `8976f23`, `de728fb`, `ff38045`, `429b800`, `c63ee38`) — epoch-CAS claim ledger + marker-first arbitration + U9 + 91-case suite |
| Re-verification on entry | suite **91/91**, migration certification **19/19** on the re-clone |
| Local custody chain (current) | `df1c26c` (ci lane) → `ad79514` (owner handoff artifacts) → `cc49b58` (real-service drill) → `b82d01f` (docs) → this report commit (terminal) |
| Remote sync | **local custody chain is ahead of origin by 5 commits — publication blocked by the transport (403, §E); no force-push, no merge, no main touched** |
| CI at the entry head | build-and-smoke **success** (run 47735966773); lint/typecheck reports the known pre-existing baseline debt (non-blocking lane) |

## B. What R3 corrected (found implemented on entry, verified this session)

The independent review's two P0 findings, both fixed in the prior R3
commits and re-verified on the re-clone this session:

1. **§3 P0 — ACL-impossible claim takeover.** The R2 DELETE+re-INSERT
   takeover used an API the ACL never granted. Replaced by the
   append-only `paynow_settlement_claims` ledger (migration
   `U1000000009`): every claim is one INSERT arbitrated by
   `UNIQUE(reference, epoch)`; racing claimants — fresh or takeover —
   insert the same next epoch and exactly one wins; the loser fails
   closed; nothing is ever deleted; the protocol uses exactly the
   CREATE/READ/UPDATE the ACL grants; a failing claimant expires its own
   lease (UPDATE) for immediate takeover.
2. **§4 P0 — payments row preceded the order marker.** `settlePaidOrder`
   now inserts the `paynow_order_settled` marker BEFORE any financially
   significant write (order transition, payments row, notification,
   audit, finance); the losing distinct reference routes to the durable
   duplicate-payment exception path; the losing same reference converges
   (step-4a heal); the reconcile sweep re-enters marker-present cases as
   heal-or-exception.

Both are pinned by the emulator suite (91/11) and — new this session —
by the **real-runtime drill** below.

## C. This session's additions (the four §6–§9 deliverables)

1. **§6 — the blocking CI lane** (commit `df1c26c`): the
   `paynow-security` job between `build-and-smoke` and `quality` —
   exactly the documented CI-mirror recipe (checkout → Node 22 →
   `npm ci` (the package-lock.json is valid and in sync) →
   `npm install --no-save vitest@3.2.7` → `npx vitest run`), no
   `continue-on-error`. All three steps verified on this tree exactly as
   written. Publication attempted through the authenticated transport —
   **403 "Resource not accessible by integration" on tree creation**
   (the App lost repository write access; read + issue comments still
   work). Per the dispatch, no bypass: the lane ships as the reusable
   Owner artifact `ops/patches/0001-ci-paynow-security-lane.patch` +
   `ops/patches/README.md` (commit `ad79514`) with three one-shot apply
   options and the branch-protection owner action.
2. **§7 — the real-service drill** (commit `cc49b58`): a genuine
   TrailBase v0.35.1 binary (release asset
   `trailbase_v0.35.1_x86_64_linux.zip`, SHA-256
   `208e37e3c369b57da7cded2cfcff0aed2c4ba173d048aa0f6a1b024095e62996`
   — matches the published release digest) booted from a **disposable
   depot copy** on 127.0.0.1:3201 (all 15 main migrations applied,
   incl. U9); `ops/paynow-real-service-drill.ts` + worker import the
   **real production module** (`src/lib/server/paynow-order.ts`) as-is —
   no emulation, no network stubs. The drill refuses non-localhost
   targets.
3. **§8 — the preview decision**: a hosted HTTPS staging preview is
   **honestly blocked** from this sandbox (one exposed gateway port for
   the agent preview app, no DNS/TLS control, custody prohibits
   production/DNS). No URL invented, no static mock presented as the
   app. The locally usable owner-assisted path is
   `ops/paynow-owner-uat.md` (commit `b82d01f`): real-stack bring-up,
   pre-flight gates, buyer/finance/negative UAT checklists, stage-only
   simulation, seeded nonproduction identities, receipt template (§G).
4. **§9 — docs**: `docs/PAYNOW.md` §10, `CHANGELOG.md` R3 entry,
   the r2-report overclaim addendum, and this report.

## D. Executed evidence (commands actually run this session)

| Command | Result |
| --- | --- |
| `npx vitest run` (npm ci → pinned vitest install) | 11 files / **91 passed** |
| `node ops/paynow-migration-cert.ts` | **19/19 certifications passed**, exit 0 |
| `bun ops/paynow-real-service-drill.ts` (real TrailBase v0.35.1, disposable depot, real production module) | **8/8 drill checks passed** |

The drill's captured output (final run of the session):

```
PASS  C1 real ACL: anonymous + non-admin writes refused (claims/journal/marker);
      ledger read for non-admin returns ZERO rows (row-level rule) —
      write statuses=[403,403,403,403,403,403] (6 probes, all refused);
      non-admin ledger read → 0 visible rows
PASS  C2 append-only: DELETE refused for admin (claims/journal/marker);
      UPDATE on own claim lease allowed; marker UPDATE refused —
      patchClaim=200 deleteClaim=403 patchJournal=200 deleteJournal=403
      patchMarker=403 deleteMarker=403; scratch marker still present=true
PASS  C3 same-reference two-process race: exactly one settlement, loser
      converges, one finance emission — payments=1; journal=done;
      marker=<ref>; order=paid; finance order.paid ×1
PASS  C4 distinct-reference race: one authoritative settlement; loser →
      durable duplicate-payment exception before any financial write —
      payments=1; audit rows=1; finance: order.paid ×1, duplicate-payment ×1
PASS  C5 expired-lease takeover through the real code: epoch-CAS takeover,
      settlement completes exactly once — ledger epochs=[1,2]; order.paid ×1
PASS  C6 crash-after-marker recovery (step 4a heal): payments backfilled,
      finance fired once, no second settlement — payments=1; journal=done
PASS  C7 late repeat delivery of the winning reference: pure no-op —
      payments 1→1; finance order.paid stayed ×1
PASS  C8 ledger integrity: duplicate (reference, epoch) insert rejected by
      real SQLite UNIQUE — status=400 (row count 1); ledger rows ordered by
      id, strictly increasing; per-reference epochs all distinct
8/8 drill checks passed on real TrailBase v0.35.1 using the production
settlement module; finance emissions captured: 4 order.paid,
1 paynow.duplicate-payment
```

(The full per-check output of both session runs is reproduced in the
PR completion-record comment; both runs ended 8/8.)

Classic `order:pay` production denial: `mini-services/trade-engine/pay-gate.ts`
re-verified by reading (production → `simulatedPaymentsAllowed()` false
regardless of any flag), pinned by `mock-safety.test.ts` (14-case matrix
incl. production+flag denial, PAYMENT_ENV authority, precedence).

TrailBase runtime evidence: boot log applied migrations
U1000000001…U1000000009 cleanly; admin + seeded-persona logins work;
records-API ACL behaviour matches the committed config exactly.

## E. The publication blocker (honest)

- The GitHub App transport (the only authenticated write path in this
  environment) returns **403 "Resource not accessible by integration"**
  for tree creation — i.e. every file write, workflows and contents
  alike. Read access and issue comments still function. This is a
  **change from R2** (contents writes worked then); the App's repository
  scope appears to have been removed/reconfigured since.
- No permission bypass attempted; no alternative credentials exist in
  the sandbox (no gh CLI, no SSH keys, no PAT).
- Consequence: the five commits in the local custody chain
  (`df1c26c`…this report) are **not yet on the remote branch**. The
  exact reproduction path for the Owner: (a) re-authorize the App for
  this repository (GitHub Settings → Applications → add
  `kudzimusar/tengasell-auction`) and have the agent push the identical
  chain, or (b) receive `ops/patches/0001-….patch` (the CI lane) plus
  the four content commits as patches — the lane is the only
  release-blocking one, and its patch applies one-shot (see
  `ops/patches/README.md`).
- Evidence of this session's durable presence on the PR: the R3 status
  comment and the R3 completion-record comment (both posted via the
  working issue-comment permission) — with the custody-correction note
  posted alongside this report's rebuild (see §A environment note).

## F. The hosted-preview blocker (honest) + the UAT path

- The sandbox exposes **one** gateway port serving the agent sandbox's
  own preview application; it controls no DNS or TLS; programme custody
  prohibits production deployment and DNS changes. A $0 hosted
  access-controlled HTTPS staging preview **cannot be provisioned from
  here**. No URL is invented and no static mock is shown as the app.
- The dispatch's alternative is delivered: `ops/paynow-owner-uat.md` —
  a locally usable owner-assisted testing path (real stack, stage-only
  simulation `PAYMENT_ENV=staging`, seeded nonproduction identities,
  buyer/finance/negative checklists with expected evidence, receipt
  template below).
- The settlement plane itself is NOT left untested: the §D drill is
  a real-backend, real-code, two-process E2E proof of exactly the
  flows the UAT walks through manually.

## G. UAT receipt template (for ops/paynow-owner-uat.md §6)

```
Operator: ………  Date: ………  HEAD SHA tested: ………
Pre-flight: suite 91/91 [ ]  cert 19/19 [ ]  drill 8/8 [ ]
Buyer UAT: sandbox checkout masked phone [ ]  return-page poll → paid [ ]
           payments row paynow-* settled [ ]  seller notification [ ]
Finance UAT: escrow funded exactly once [ ]  order.paid in events log [ ]
Negative UAT: timeout recovery via sweep [ ]  duplicate → exception (no 2nd
           payments row / escrow) [ ]  amount tamper → disputed [ ]
Deviations: ………
```

## H. Residual risk register & classification

| # | Risk | Status |
| --- | --- |
| 1 | CI lane not on the remote branch (transport 403) | Owner action required (patch or re-authorization); lane content final and locally verified 91/91 |
| 2 | Branch protection (required check) | Owner action after the lane lands; cannot be set from the writer side |
| 3 | Hosted HTTPS staging preview | blocked (environment); owner-assisted local UAT path provided; no invented URL |
| 4 | Five custody-chain commits unpublished (rebuilt after the second recycle) | local custody exact (SHAs in §A/§C); owner reproduction path in §E |
| 5 | Gateway certification | unchanged go-live gate: no real Paynow merchant account, keys, live transactions (docs/PAYNOW.md §3) |
| 6 | Engine `order:pay` production denial | code-verified + unit-pinned this session; real-engine live denial exercised only via the drill's settlement plane — acceptable to the dispatch's separation of emulator vs real evidence |
| 7 | Pre-existing lint/typecheck baseline debt | unchanged, non-blocking lane, distinguished from payment security |
| 8 | Environment recycles mid-programme | the first continuation chain was lost unpublished; content rebuilt and re-verified (91/91 · 19/19 · drill re-run 8/8); the void SHAs are superseded by §A's chain |

**Classification (per the dispatch's required return):**
`READY_FOR_INDEPENDENT_REVIEW` — with the explicit, honestly-marked
Owner-held items: the CI lane publication (§E/§H-1), branch protection,
the hosted preview (§F), and the merge decision itself. The R3 gates:
(A) source custody — re-established and re-verified on entry;
(B) atomic settlement/ACL correction — implemented and re-verified;
(C) isolated real-service tests — **executed on a real disposable
TrailBase v0.35.1, 8/8**; (D) published blocking CI — blocked on the
transport, shipped as the reusable owner artifact; (E) independent
exact-SHA review — requested below; (F) guarded sandbox preview —
blocked, owner-assisted UAT path delivered.

## I. Independent review request

`@11-eleven-skm` — please review PR #24's R3 state. The subject heads:
the published R3 head `c63ee38` (already on the branch) for the
protocol/migration/suite, plus this session's five-commit local custody
chain (§A) for the drill, the lane, and the docs — full text of the
record is posted on the PR for items that must remain durable there.
Suggested review anchors: the ledger protocol
(`src/lib/server/paynow-order.ts` `acquireClaim`/`settlePaidOrder`),
migration `U1000000009`, the ACL block in `config.textproto`, the drill
(`ops/paynow-real-service-drill.ts`), the lane patch
(`ops/patches/`), and the duplicate-payment exception path in the C4
evidence above.
