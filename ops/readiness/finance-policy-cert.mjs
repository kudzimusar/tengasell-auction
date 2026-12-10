// ops/readiness/finance-policy-cert.mjs — TENGASELL-BACKEND-READINESS-01
// Gate 5 — versioned commercial policy certification, run against a
// THROWAWAY finance.db (never the live store):
//
//   C1  default policy: provisional 5% commission + explicit synthetic 0% VAT
//   C2  snapshot + idempotence: config is recorded as an immutable version;
//       re-ensure writes nothing
//   C3  historical preservation: changing the live config appends a NEW
//       version; prior versions remain verbatim (superseded, never mutated)
//   C4  orders stamp their governing version; fees differ per version
//   C5  commission basis: 5% on the WINNING BID ONLY — shipping never
//       commissions (shipping-liability separation)
//   C6  zero-value ledger treatment + §4A custody split: 0% VAT books NO
//       vat leg; under the default platform_hold policy the release credits
//       the seller item − fee − VAT only and moves the shipping portion to
//       shipping_liability:<orderId> custody (SEC-LR03 Task 3)
//   C7  duplicate-settlement protection: fundEscrow/releaseEscrow replays
//       are no-ops (exactly-once)
//   C8  ledger integrity: every balanced transaction sums to zero
//
//   bun ops/readiness/finance-policy-cert.mjs
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.FINANCE_DB_PATH = join(mkdtempSync(join(tmpdir(), "fin-policy-")), "finance.db");
console.log(`throwaway store: ${process.env.FINANCE_DB_PATH}\n`);

const PASS = [];
const FAIL = [];
function check(label, ok, detail = "") {
  console.log(`[${ok ? "PASS" : "FAIL"}] ${label}${detail ? ` — ${detail}` : ""}`);
  (ok ? PASS : FAIL).push(label);
}

const money = await import("../../mini-services/finance-service/money.ts");

// C1 — default policy
{
  const v1 = money.ensurePolicyVersion();
  check("C1 default policy: provisional 5% commission + synthetic 0% tax",
    v1.fee_pct === 0.05 && v1.vat_pct === 0, `fee_pct ${v1.fee_pct} · vat_pct ${v1.vat_pct}`);
}

// C2 — snapshot + idempotence
{
  const before = money.policyHistory().length;
  money.ensurePolicyVersion();
  const after = money.policyHistory().length;
  check("C2 re-ensure is idempotent (no duplicate version rows)", before === after, `${before} → ${after}`);
}

// C3 + C4 — historical preservation + per-version fees
let orderA = 0, orderB = 0;
{
  const v1 = money.activePolicyVersion();
  money.fundEscrow({ orderId: 101, buyer: "b1", seller: "s1", itemPriceCents: 9200, shippingCents: 800, collectedCents: 10000 });
  orderA = 101;
  const rowA = money.orderFinanceById(101);
  check("C4 order A stamps governing version v1", rowA.policy_version === v1.version, `pv ${rowA.policy_version} = v${v1.version}`);
  check("C5 commission on the winning bid only: 5% × 9200c = 460c (not 5% × 10000c)",
    rowA.fee_cents === 460, `fee ${rowA.fee_cents}c`);

  // the operator changes the live policy AFTER order A was funded
  money.setConfigKey("fee_pct", 0.08);
  money.setConfigKey("vat_pct", 0.15);
  const v2 = money.ensurePolicyVersion();
  money.fundEscrow({ orderId: 102, buyer: "b2", seller: "s2", itemPriceCents: 9200, shippingCents: 800, collectedCents: 10000 });
  orderB = 102;
  const rowB = money.orderFinanceById(102);
  const hist = money.policyHistory();
  check("C3 policy change appends a NEW version (history grows, never rewrites)",
    hist.length === 2 && v2.version > v1.version, `v${v1.version} → v${v2.version}`);
  check("C3 historical version preserved verbatim",
    hist[0].fee_pct === 0.05 && hist[0].vat_pct === 0 && hist[0].superseded_at != null,
    `v1 [${hist[0].fee_pct}, ${hist[0].vat_pct}, superseded]`);
  check("C4 order B stamps the NEW governing version with NEW pricing",
    rowB.policy_version === v2.version && rowB.fee_cents === 736, `pv ${rowB.policy_version} · fee ${rowB.fee_cents}c (8% × 9200)`);
  check("C4 order A keeps the ORIGINAL pricing after the change", rowA.fee_cents === 460, `fee ${rowA.fee_cents}c`);
}

// C6 + C7 + C8 — release paths, zero-value legs, duplicates
{
  money.startDisputeWindow(orderA);
  money.startDisputeWindow(orderB);
  const relA = money.releaseEscrow(orderA, "cert");
  const relB = money.releaseEscrow(orderB, "cert");
  check("C6 both releases succeed under 0% and 15% VAT policies", relA && relB);

  const legsA = (await import("../../mini-services/finance-service/db.ts")).all(
    "SELECT account, direction, amount_cents FROM ledger_entries WHERE balanced_tx = ?", [`REL-${orderA}`]);
  const vatLegs = legsA.filter((l) => l.account === "vat_liability");
  check("C6 zero-value treatment: 0% VAT books NO vat_liability leg", vatLegs.length === 0,
    `${legsA.length} legs: ${legsA.map((l) => `${l.account}:${l.amount_cents}`).join(", ")}`);
  // SEC-LR03 Task 3 (§4A) — the release split under the default
  // platform_hold policy: the seller is credited item − fee − VAT ONLY;
  // the shipping portion moves to per-order custody
  // (shipping_liability:<orderId>, tracked on order_finance.
  // shipping_held_cents) until the explicit versioned disbursement
  // decision. The pre-§4A assertion (seller 9540c) credited the seller
  // with the shipping portion — the policy conflict this remediation
  // removed.
  check("C6 §4A release split: escrow 10000c = seller 8740c + revenue 460c + shipping custody 800c",
    legsA.find((l) => l.account.startsWith("seller_balance"))?.amount_cents === 8740 &&
    legsA.find((l) => l.account === "platform_revenue")?.amount_cents === 460 &&
    legsA.find((l) => l.account === `shipping_liability:${orderA}`)?.amount_cents === 800, "");
  check("C6 §4A custody is tracked separately (shipping_held_cents + the custody account balance)",
    money.orderFinanceById(orderA)?.shipping_held_cents === 800 &&
    money.accountBalance(`shipping_liability:${orderA}`) === 800, "");

  // duplicate replays
  const fundAgain = money.fundEscrow({ orderId: orderA, buyer: "b1", seller: "s1", itemPriceCents: 9200, shippingCents: 800, collectedCents: 10000 });
  const releaseAgain = money.releaseEscrow(orderA, "cert");
  check("C7 duplicate fundEscrow replay is a no-op", fundAgain.created === false);
  check("C7 duplicate releaseEscrow replay is a no-op", releaseAgain === false);

  const verify = money.verifyLedger();
  check("C8 whole ledger balances (FIN-009)", verify.ok && verify.transactions >= 4,
    `${verify.transactions} transactions`);
}

console.log(`\nPOLICY-CERT ${FAIL.length === 0 ? "PASS" : "FAIL"} — ${PASS.length} passed, ${FAIL.length} failed`);
rmSync(process.env.FINANCE_DB_PATH, { force: true });
process.exit(FAIL.length === 0 ? 0 : 1);
