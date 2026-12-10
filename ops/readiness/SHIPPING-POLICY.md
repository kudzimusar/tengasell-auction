# TENGASELL §4A SHIPPING-RECIPIENT POLICY — governing document (SEC-LR03 Task 3)

**Programme:** TENGASELL-BACKEND-READINESS-01 — LR03 remediation (Exact-Head Security,
Financial Atomicity and Recovery Remediation)
**Branch:** `integration/tengasell-backend-readiness-01-r2` (PR #28)
**Scope:** `mini-services/finance-service` — money.ts, routes/admin.ts, config.ts
**Status:** IN FORCE from the LR03 remediation commits; this document is the
single governing reference for every `shipping_recipient` code path.

---

## 1. The §4A problem

TengaSell's marketplace fee is a **5% commission on the winning bid only**
(provisional commercial policy, READINESS-01). **Shipping is not
commissioned** — the buyer pays it as the courier liability on top of the
winning bid. Until the owner records a determination of who the rightful
recipient of that shipping money is at escrow release (the seller, the
platform, or a refund to the buyer), the platform has NO authority to move
it to any party automatically.

The pre-LR03 behaviour — silently crediting the shipping portion to the
seller at escrow release — was a **policy conflict with §4A**: it invented an
entitlement the commercial policy had never established. This document
records the remediated rules.

## 2. Custody mechanism (the default: `platform_hold`)

At escrow release, the split is computed from the **GOVERNING policy
version** (the immutable snapshot stamped on the order at funding time —
READINESS-01 versioned commercial policy), never from the live config:

- governing `shipping_recipient = "seller"` → the seller is credited
  `item − fee − VAT-on-fee + shipping` at release (the entitlement is
  explicit in the versioned snapshot).
- governing `shipping_recipient = "platform_hold"` (the LR03 default) → the
  seller is credited `item − fee − VAT-on-fee` only; the shipping portion
  moves to the per-order custody account **`shipping_liability:<orderId>`**
  and is tracked on `order_finance.shipping_held_cents` until a disbursement
  decision. `financeStats().shippingHeldCents` reports the total in custody.

The custody account is real double-entry: its legs balance like every other
account (FIN-009), and it appears in `/admin/ledger` and
`/admin/balances?account=shipping_liability:<orderId>`.

## 3. The versioned policy field

`shipping_recipient` is a field of the **versioned commercial policy**:

| Value           | Meaning at release                                                    |
|-----------------|-----------------------------------------------------------------------|
| `platform_hold` | shipping → `shipping_liability:<orderId>` custody (default)           |
| `seller`        | shipping → credited to the seller with the net proceeds              |

- It is part of every `MoneyConfig` snapshot recorded in
  `commercial_policy_versions` — fresh stores seed `"platform_hold"`.
- **Setting it is an owner decision, and it is never silent:**
  `POST /admin/config { "shipping_recipient": "seller" | "platform_hold" }`
  validates the enum and **immediately stamps a NEW immutable policy
  version** (`ensurePolicyVersion()`; the response carries
  `policyVersion`). Historical versions are preserved verbatim.
- Already-funded orders keep their **governing** version — a mid-flight
  policy change can never reprice them (their release split is fixed at
  funding time; only the disbursement gate below reads the ACTIVE version).

## 4. Legacy grandfathering (documented, not invented)

Snapshots recorded before the LR03 remediation carry **no**
`shipping_recipient` field. The policy actually in force for those orders at
funding time credited the seller with shipping, and historical orders keep
their governing commercial policy — so an **absent field resolves to
`"seller"`** (`governingShippingRecipient()` in money.ts). This is a
documented reconciliation of the historical record, not a new entitlement.

## 5. The gated disbursement surface

Shipping held in custody moves to a party **only** through one explicit,
version-gated admin route:

- **`POST /admin/shipping/:orderId/disburse`** — disburses the custody-held
  shipping for ONE order to the seller. Refused (409, `shipping_policy_required`)
  unless the **ACTIVE policy version** records `shipping_recipient = "seller"`
  (the owner's recorded determination — an unrecorded live-config drift can
  never move money, because config changes stamp versions at the moment they
  are applied). Also refused for replays / concurrent duplicates
  (`already_disbursed`) and for orders that never held shipping (`nothing_held`).
- **`GET /admin/shipping-held`** — ops visibility: every order with
  `shipping_held_cents > 0`, its custody account, its governing
  shipping-recipient, and the active policy version in force.

The disbursement posts ONE balanced transaction **`SHP-<orderId>`**:
`debit shipping_liability:<orderId>` / `credit seller_balance:<seller>`, with
the policy version recorded in the memo. It is **atomically claimed** in
`finance_ops` inside the same SQLite transaction as the legs, the
`order_finance.shipping_held_cents` flip to 0 and the balance refresh
(SEC-LR03 Task 2 discipline — a crash or duplicate can never double-disburse
or leave a half-disbursed order).

## 6. Refund and chargeback interaction with custody

The seller **never owed** the §4A-held shipping, so money flowing back to the
buyer or the payment provider drains custody FIRST and never claws back from
the seller:

- **Post-release refunds** (`processRefund`): `fromShipping =
  min(shipping_held_cents, refundAmount)` debits the custody account to the
  buyer before any seller clawback; `shipping_held_cents` shrinks by the
  drained amount.
- **Post-release chargebacks** (`/admin/chargebacks/:id/resolve`,
  `seller_liability`): the custody-held shipping is repaid to the provider
  first (`fromShipping`) and never enters the seller-share clawback
  computation; `shipping_held_cents` shrinks accordingly.
- Pre-release paths never touch custody — shipping only moves to custody at
  release.

## 7. Guarantees summary (reviewer checklist)

| # | Guarantee | Where enforced |
|---|-----------|----------------|
| 1 | Shipping is never auto-credited under the default policy | `releaseEscrow()` — governing snapshot split |
| 2 | A funded order's release split is immutable | `policy_version` stamped at `fundEscrow()` |
| 3 | The §4A decision is an explicit, versioned owner act | `POST /admin/config` → `ensurePolicyVersion()` |
| 4 | Disbursement requires the recorded seller entitlement | `disburseShippingToSeller()` — ACTIVE version gate |
| 5 | Disbursement is exactly-once and atomic | `finance_ops` claim `SHP-<orderId>` in one transaction |
| 6 | Replays / concurrent duplicates are refused | claim PRIMARY KEY + `already_disbursed` |
| 7 | Custody is drained before any seller clawback | `processRefund()` + chargeback resolve |
| 8 | The whole book stays balanced through every §4A path | FIN-009 `verifyLedger()` — zero-sum per `balanced_tx` |
| 9 | Legacy orders keep their funding-time treatment | `governingShippingRecipient()` grandfathering |

## 8. Reviewer verification path (isolated, throwaway store)

```
FINANCE_DB_PATH=<throwaway> bun <checks>   # never the live store
```

1. fund + release an order with shipping → assert `shipping_held_cents =
   shipping`, seller credited `item − fee − VAT` only, ledger balanced.
2. `disburseShippingToSeller` under the default policy → assert 409
   `shipping_policy_required` (gate holds — no money moved).
3. `POST /admin/config {shipping_recipient:"seller"}` → assert a new policy
   version was appended (history preserved).
4. disburse → assert `SHP-<orderId>` posted exactly once, custody drained to
   0, seller balance + shipping, ledger still balanced.
5. replay the disburse → assert 409 `already_disbursed`, no second movement.
