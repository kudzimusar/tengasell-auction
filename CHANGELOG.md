# Changelog

Tengasell — Zimbabwe's auction marketplace (Yahoo Auctions functionality, eBay-grade operations).

## [Unreleased] MSCS 12 — Corporate Readiness Programme

Conformance to the 11-11 Tech **MSCS 1.0** (609 controls) + **UDPCS 1.0** standards. Target profile: **M2 Operationally Ready** with selected M4 controls elevated by Zimbabwe legal obligation (Cyber & Data Protection Act [Chapter 12:07], VAT [Chapter 23:12], Consumer Protection Act [Chapter 14:44], POTRAZ).

### Added — Finance plane (12-b)
- finance-service `:3006`: double-entry ledger (balanced-transaction integrity check), escrow hold/release on delivery + 7-day dispute window, final-value fee (8%, cap US$50) + VAT (15% on fee), seller balances, payout requests with dual controls (reason + GOV-009 sanctions confirmation; >US$100 requires a second admin to pay), full/partial refunds with proportional fee+VAT reversal, credit notes, chargeback register, bank-line matcher, reconciliation runs, VAT tax packs (CSV export).
- Finance console (admin): ledger · payouts · refunds · invoices · reconciliation · tax.
- Seller Earnings section: balance cards, payout requests (KYC ID required), payout history, order-level fee breakdown.
- Receipts card on order detail; trade-engine finance event wiring (order.paid / order.delivered / order.cancelled — engine stays healthy when finance is down).

### Added — Support & Trust plane (12-c)
- trust-service `:3007`: support tickets (SLA clocks, internal notes, macros, attachments, CSAT), abuse/fraud/illegal-content reports, trust cases with immutable evidence snapshots, enforcement ladder (warning → restriction → suspension → ban; dual approval; appeals; reinstatement), listing screening (14 Zimbabwe-relevant prohibited-goods rules + Scan now + takedown with buyer notification), role registry (admin/support/finance/moderator/compliance), seller health scoring, sign-in activity log, TOTP state + account-recovery code custody, suspension status gate (consumed by sign-in).
- Support & Trust console (admin): tickets · reports · enforcement · screening.
- User surfaces: Support tickets section, item Report button, order Open-dispute button (7-day window), help-page ticket intake.

### Added — Governance plane (12-d)
- govern-service `:3008`: versioned bilingual policy system (draft → review → approve → publish → rollback) with 8 published v1.0 policies (Terms of Service, Privacy Policy, Marketplace Rules, Seller Agreement, Acceptable Use, Refunds, IP/Copyright, Accessibility), Privacy Centre/DSAR engine (access, correction, deletion with legal-hold blocking + retention exceptions, portability, restriction, objection; 30-day statutory clock; export bundles), corporate registers (entity/ownership/directors/contracts/assets/licences/domains/insurance/procurement/vendors/approvals/compliance calendar…), incident management (severity, timeline, RCA, corrective actions), risk register + risk exceptions, legal requests + legal holds, decision records (ADRs), threat model, security reviews, training records, **MSCS 609-control conformance register** (imported from the master worksheet; status/evidence tracking; CSV export).
- Governance console (admin): policies · privacy · registers · incidents · risk.
- Compliance console (admin): the tick-every-box 609-control checklist with filters, per-row status updates and evidence notes.
- Public policy pages `#/policies/{key}` (EN/JA, version + effective date + acceptance records).
- Privacy Centre in My Tengasell; home page fully localized to Japanese (I18N-009 closed).

### Added — Platform plane (12-e)
- Gated sign-in: password → suspension gate (fail-open doctrine when trust is down) → **TOTP MFA challenge** (session held until the 6-digit code verifies; recovery codes shown once, sha256-hashed at rest) → session adoption. Forgot-password recovery flow (sandbox-visible code in mock mode). Change password. Sign-in activity log.
- Admin step-up (IAM-010): MFA re-verification for admins (30-minute window, signed cookie).
- Platform consoles (admin): Users (search/inspect/roles/suspend with reason), Marketplace (takedown/feature/relist/cancel), Audit log (filters + payload expand + CSV), System health (9 service cards + smoke checks 9/9 + test alerts), Analytics (marketplace/revenue/product/operational/funnel/monthly cohorts + metric dictionary + CSV), Configuration (feature flags with who/when/why audit).
- Registration requires Terms-of-service acceptance; acceptance recorded in the governance service.
- Onboarding checklist card in My Tengasell overview.
- Ops evidence: nightly-capable backup script (SQLite backup API + manifest with SHA-256), **restore test executed with evidence (BCP-005: 48/48 table-count checks ok)**, SBOM (ops/sbom.json), synthetic smoke checks, runbooks (on-call, credential compromise, break-glass, RPO 24h / RTO 1h, DR), `robots.txt` + `sitemap.xml`.
- `git tag v0.9.0-mcs` to be cut at certification (12-f).

### Added — Paynow completion (payment reliability)
- Webhook-independent settlement for the live gateway: a 60s reconciliation sweep (`paynow-reconcile.ts`, started from instrumentation) re-polls pending `paynow_sessions` on Paynow and settles paid orders — a dropped `resulturl` webhook can no longer strand a paid buyer into the 48h payment-SLA cancellation.
- Return-path closure: `POST /api/paynow/poll` now also accepts `{ orderId }` (latest session for an order); the order detail page polls it every 4s while an order awaits payment, so the page flips to Paid the moment Paynow confirms — also picks up sandbox approvals from another tab in mock mode (inline status banner + toast + auto-reload).
- Callback hardening: `disputed`/`refunded` webhooks map to a `disputed` session status (visible to support), an already-paid session is never downgraded by late repeats, the pollurl is refreshed per delivery, and state transitions are audited (`paynow:callback` / `paynow:reconcile`; repeats that change nothing write nothing).
- Finance parity: Paynow settlement now emits the `order.paid` event to the finance service (same shape as the engine's `order:pay`) — escrow funds instantly instead of waiting for the finance sweep backfill.
- Privacy/UX polish: `phone` is redacted from poll responses (the sandbox page shows its masked hint); payments history labels Paynow channels (`Paynow · EcoCash` …) with proper icons; in-process settle lock prevents double notifications from concurrent webhook/poll/sweep.
- `docs/PAYNOW.md` — full integration runbook: architecture, protocol details, merchant onboarding, completion guarantees (webhook → return poll → sweep → finance backfill) and go-live checklist; `.env.example` documents all four `PAYNOW_*` vars.

### Added — Paynow payment security hardening (TENGASELL-PAY-R1-SECURITY-01)
- **R1 — payment-status access control**: `/api/paynow/poll` (both the `orderId` and `reference` paths) authenticates every caller and enforces buyer/seller/admin visibility; cross-buyer access, guessed sequential order IDs and reference enumeration all answer 404, indistinguishable from unknown references; buyers receive a minimal customer-safe DTO with no admin-shaped fields.
- **R2 — reconciliation fairness**: the sweep cursor wraps (rotating start offset) so all stale pending sessions are checked across sweeps even past the batch limit; abandoned forever-pending sessions cannot starve later-paid ones from settling.
- **R3 — durable settlement**: settlements write a durable TrailBase journal (`paynow_settlements`; atomic claim; unique reference) — a crash mid-settlement leaves the journal `pending` and the recovery lane completes it exactly once; duplicate callbacks and cross-process races write one payments row.
- **R4 — gateway trust boundary**: callback amounts are cross-checked against the order (mismatch → `disputed`, never settles; missing amount fails closed); gateway-returned poll URLs are validated against an allowlist (https + expected host) — an unsafe pollurl is never stored, never called.
- **R5 — client recovery**: the return-page poll only ever confirms *paid* from an `ok:true` 2xx body — server errors and network failures retry within a bounded budget (6 consecutive), 401 stops with a sign-in state, a 5xx carrying a PAID body is never trusted as success; the pay button is disabled while a request is in flight (no double submission).
- **R6 — mock/live isolation**: mock payments fail closed in production (initiate creates no session row; sandbox approval is 403 without credentials), with `PAYNOW_ALLOW_MOCK=1` as the explicit demo opt-in; the trade engine's simulated-settlement gate is wired explicitly by the service spawner (`ALLOW_SIMULATED_PAYMENTS`) — allowed exactly when the app itself runs mock payments, forced off otherwise, and blocked in production regardless.
- **R7 — return & privacy**: return URLs derive from the request origin per order (configured base / trailing slash / `#/orders` fragment all normalize to the buyer's specific order); the sandbox redirect never carries the raw phone in the URL; poll responses mask the phone to its last four digits.
- **Negative-test suite** — 60 adversarial cases across 7 vitest files (`tests/paynow/`; node environment; in-memory TrailBase records API + Paynow gateway emulators on `global.fetch`; no database, network or DOM). Every requirement above is pinned by a failing-by-construction test: unauthenticated access, cross-buyer access, enumeration, stale-session settle, crash-idempotency, cross-process duplicate delivery, amount mismatch, unsafe pollurl, mock-in-production, engine-gate fail-closed. Running as the blocking `paynow-security` CI lane; local recipe in `docs/PAYNOW.md` §8.

### Added — Settlement hardening (TENGASELL-PAY-R1-SECURITY-01-R2)
- **Order-level settlement invariant (§2)**: `paynow_order_settled` marker table (`order_id` PRIMARY KEY — migration `U1000000008`) — an order settles exactly once, ever; only the marker's owner fires the finance `order.paid` event and the seller notification; a second distinct successful gateway reference is routed to a durable duplicate-payment exception path (journal `duplicate_payment` status + `paynow:duplicate-payment` audit row + finance exception event) — evidence preserved, no second settlement, no duplicate escrow funding.
- **Atomic claim takeover (§3)**: settlement claims carry a random `claim_token` + `lease_expires`; stale-claim takeover is DELETE + re-INSERT arbitrated by the `UNIQUE(reference)` index (database compare-and-swap — not a read-then-write); completion writes are token-checked so a stale worker resuming after lease expiry cannot overwrite a newer claimant's completed work; failed attempts expire their own lease for prompt recovery.
- **Payment-environment policy (§4)**: `PAYMENT_ENV` (production | staging | dev, falling back to NODE_ENV) governs every simulated-settlement surface — production prohibits simulation **regardless of any flag** (the R6 `PAYNOW_ALLOW_MOCK=1` production demo opt-in is withdrawn in favour of the isolated `PAYMENT_ENV=staging` authority); staging requires the explicit opt-in flag; dev semantics unchanged. The BFF and the trade engine enforce the identical policy independently (defence in depth).
- **Recovery window closure (§5)**: settlement recovery is journal-driven (`status = pending`) with **no age cutoff** — a paid settlement at 1 hour, 49 hours or 7 days is retried; the 48h buyer payment-SLA and the reconciliation retention policy are now separate concepts; persistently-unresolvable paid settlements are surfaced exactly once as durable `paynow:recovery-exception` audit rows + journal `last_error` for finance action (never silently dropped); a rotating safety net covers paid sessions with no journal row at all.
- **Migration certification harness**: `node ops/paynow-migration-cert.ts` — 12/12 certifications (clean install U1..U8, upgrade from the live recovered DB state U7→U8, constraint proofs, rollback drill) on disposable databases only.
- **Negative-test suite extended** — 87 adversarial cases across 10 vitest files (+`order-invariant.test.ts`, `claim-exclusivity.test.ts`, `recovery-window.test.ts`; production-denial matrix in `mock-safety.test.ts`). Local recipe in `docs/PAYNOW.md` §8–§9.

### Added — Real-runtime proof & CI lane (TENGASELL-PAY-R1-SECURITY-01-R3)
- **Append-only epoch-CAS claim ledger (§3)**: `paynow_settlement_claims` (migration `U1000000009`) replaces the R2 DELETE+re-INSERT takeover the ACL never granted — every claim is one INSERT arbitrated by `UNIQUE(reference, epoch)`; the loser fails closed; nothing is ever deleted (the protocol uses exactly CREATE/READ/UPDATE; payment evidence is preserved); a failing claimant expires its own lease for immediate takeover; current claimant = highest epoch.
- **Marker-first order arbitration (§4)**: `settlePaidOrder` inserts the `paynow_order_settled` marker **before any financially significant write** — a second distinct paid reference can no longer write a payments row ahead of the marker race; it routes straight to the durable duplicate-payment exception path (journal + audit + finance event); the reconcile sweep re-enters marker-present cases as heal-or-exception.
- **Real-service drill (§7)**: `ops/paynow-real-service-drill.ts` + worker — proves the protocol on a real disposable TrailBase v0.35.1 instance with the real production settlement module: 8/8 checks (real ACL refusals incl. DELETE-even-for-admin, append-only integrity, two-process same-reference convergence, two-process distinct-reference duplicate-payment exception, expired-lease takeover, crash-after-marker recovery, late-repeat no-op, UNIQUE(reference, epoch) CAS) — genuine cross-process races, no emulation.
- **Migration certification extended to U9**: 19/19 (clean install incl. the claim ledger, live-state upgrade U7→U8→U9, ledger CAS constraint proofs, index plan verification, rollback drill) — disposable databases only.
- **Suite extended to 91 cases / 11 files**: `order-arbitration.test.ts` (deterministic interleave barrier); the emulator mirrors the DB-enforced guards (claims ledger UNIQUE, marker-first arbitration).
- **Owner-assisted UAT path (§8)**: `ops/paynow-owner-uat.md` — local real-stack bring-up + buyer/finance/negative UAT checklist (stage-only simulation, nonproduction identities); the hosted HTTPS staging preview is honestly reported as blocked from the implementation sandbox (no DNS/TLS control, single exposed port; custody prohibits DNS/production).
- **CI lane (§6)**: the blocking `paynow-security` job (91 cases, pinned runner, no continue-on-error) committed in the custody chain; the transport App's repository write access was revoked mid-programme (403 on tree creation), so the lane ships as a reusable Owner artifact — `ops/patches/0001-ci-paynow-security-lane.patch` + apply instructions — with branch-protection guidance; no permission bypass attempted.
- Docs: `docs/PAYNOW.md` §10 (R3 section); `ops/reports/paynow-r2-report.md` addendum correcting the R2-era overclaims (DELETE-based CAS superseded; emulator-grade scope).

### Changed
- Admin "Comms Console" renamed to **Operations Console** — six control-plane groups (Communications · Finance · Support & Trust · Governance · Compliance · Platform), 28 sections.
- Sign-in session adoption now mirrors into the API in-memory state (no reload needed after gated sign-in).
- Footer: Legal column with the six policy links.

### Verified (orchestrator E2E)
- Payout golden path: request (KYC ID) → approve (reason + sanctions confirm enforced) → pay (reference) → paid; ledger integrity "Balanced".
- DSAR golden path: export request → verify → process (bundle built) → completed; deletion blocked by legal hold with case reference; hold lifted → request closed.
- MFA golden path: enroll (secret + otpauth) → activate (RFC 6238 code) → recovery codes → sign-in challenge → correct code signs in / wrong code rejected; disable restores password-only sign-in.
- Dispute → urgent ticket + trust case; report → admin queue → case; screening takedown; enforcement with required reason codes.
- 390px: zero horizontal overflow on all new surfaces; 44px targets; teal/gold palette only (VLM-verified); lint 0; tsc 0.

## [11] TUCS — Tengasell Unified Communications System
Telegram/WhatsApp/Email/Messenger channel linking with double opt-in, preference matrix (event × channel), strict marketing consent + frequency caps + suppression + one-click unsubscribe; mediated user messaging with PII moderation; cross-channel replies (via WhatsApp/Telegram badges); campaign engine with segments, templates (EN/JA) and delivery/open/click analytics; admin Comms console with mock channel viewers, moderation queue, delivery log. NXS 1.0 certification: 95/100 PASS.

## [1–10] Marketplace core
TrailBase (Rust) backend; trade engine (Yahoo Auctions proxy bidding, anti-snipe soft close, buy-now with 48h payment SLA, Q&A, ratings); Paynow Zimbabwe integration + sandbox; GIS delivery mapping (OSM); search/browse/watch; sell wizard; buyer/seller order flows with tracking maps; AI assistant (Tenga AI); developer/MCP documentation; bilingual EN/JA UI.
