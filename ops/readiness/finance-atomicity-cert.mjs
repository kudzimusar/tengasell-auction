// ops/readiness/finance-atomicity-cert.mjs — TENGASELL-BACKEND-READINESS-01
// LR03 Task 2 — FINANCIAL ATOMICITY + RECOVERY CERTIFICATION (A1–A13).
//
// Certifies, against a THROWAWAY finance.db (never the live store), that
// every financial state transition in the finance-service is atomic and
// recoverable at EVERY one of the 13 published FINANCE_FAULT points
// (mini-services/finance-service/money.ts FAULT_POINTS):
//
//   A1  fund:after-ledger            escrow funding dies after the legs
//   A2  fund:after-receipt           ... after the receipt row
//   A3  fund:after-order-finance     ... after the order_finance row
//   A4  release:after-ledger         escrow release dies after the legs
//   A5  cancel:after-ledger          escrow reversal dies after the legs
//   A6  refund:after-ledger          refund processing dies after the legs
//   A7  refund:after-credit-note     refund processing dies after the note
//   A8  payout.approve:after-ledger  admin payout earmark dies after the legs
//   A9  payout.pay:after-ledger      admin payout settlement dies after the legs
//   A10 payout.unearmark:after-ledger  admin payout reversal dies after the legs
//   A11 payout.return:after-ledger     admin payout recall dies after the legs
//   A12 chargeback:after-ledger      admin chargeback resolve dies after the legs
//   A13 disburse:after-ledger        §4A shipping disbursement dies after the legs
//
// BOTH failure modes are certified per point:
//   · THROW mode (FINANCE_FAULT=<point>) — the transition throws inside the
//     transaction → the whole transition rolls back.
//   · EXIT mode (FINANCE_FAULT=exit:<point>) — the process itself DIES at
//     the point (a spawned subprocess, expected exit code 86) → SQLite
//     rolls the uncommitted transaction back on recovery.
// After either failure the driver proves:
//   (i)   ZERO durable writes — no ledger legs, no finance_ops claim, no
//         status or row flips: nothing half-written survives the fault;
//   (ii)  the REPLAY completes the transition exactly once (recovery);
//   (iii) the replayed replay is refused / a no-op (exactly-once).
//
// The §4A disbursement gate (409 shipping_policy_required under the default
// platform_hold policy) and the versioned owner act that opens it are
// certified along the way (ops/readiness/SHIPPING-POLICY.md §5), and the
// whole book must balance through every fault + recovery cycle (FIN-009).
//
//   bun ops/readiness/finance-atomicity-cert.mjs
//
// Exit-case children are spawned by the driver itself (`--exit-case
// <point>`): never run that flag by hand against a live store — the child
// deliberately crashes mid-transaction.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const argv = process.argv;
const EXIT_CASE = argv.includes("--exit-case") ? argv[argv.indexOf("--exit-case") + 1] : null;

const POINTS = [
  "fund:after-ledger",
  "fund:after-receipt",
  "fund:after-order-finance",
  "release:after-ledger",
  "cancel:after-ledger",
  "refund:after-ledger",
  "refund:after-credit-note",
  "payout.approve:after-ledger",
  "payout.pay:after-ledger",
  "payout.unearmark:after-ledger",
  "payout.return:after-ledger",
  "chargeback:after-ledger",
  "disburse:after-ledger",
];

// The parent works on a fresh throwaway store; an --exit-case child inherits
// FINANCE_DB_PATH + FINANCE_FAULT=exit:<point> from its environment.
let TMP_ROOT = null;
if (!EXIT_CASE) {
  TMP_ROOT = mkdtempSync(join(tmpdir(), "fin-atomic-"));
  process.env.FINANCE_DB_PATH = join(TMP_ROOT, "finance.db");
  process.env.FINANCE_FAULT = "";
}
console.log(`throwaway store: ${process.env.FINANCE_DB_PATH}${EXIT_CASE ? ` · exit-case ${EXIT_CASE}\n` : "\n"}`);

const PASS = [];
const FAIL = [];
function check(label, ok, detail = "") {
  console.log(`[${ok ? "PASS" : "FAIL"}] ${label}${detail ? ` — ${detail}` : ""}`);
  (ok ? PASS : FAIL).push(label);
}
const STEP = (name) => console.log(`\n── ${name} ${"─".repeat(Math.max(0, 62 - name.length))}`);

const money = await import("../../mini-services/finance-service/money.ts");
const dbm = await import("../../mini-services/finance-service/db.ts");

// The admin money-mutation routes are captured in-process and their
// handlers driven directly (the HTTP surface itself — service identity,
// nonce replay fencing — is the journey's scope, not this certification:
// here every fault point inside routes/admin.ts must be reachable).
const ROUTES = new Map();
(await import("../../mini-services/finance-service/routes/admin.ts")).registerAdminRoutes(
  (method, path, handler) => ROUTES.set(`${method} ${path}`, handler),
);

function mkCtx(path, params, body) {
  return {
    params,
    body,
    rawBody: body == null ? null : JSON.stringify(body),
    url: new URL(`http://cert.local${path.replace(/:([A-Za-z]+)/g, "1")}`),
    user: "cert-admin",
    admin: true,
    service: "bff",
    requireUser: () => "cert-admin",
    requireAdmin: () => {},
    requireService: () => "bff",
  };
}
async function call(method, path, params = {}, body = null) {
  const handler = ROUTES.get(`${method} ${path}`);
  if (!handler) throw new Error(`route not captured: ${method} ${path}`);
  return await handler(mkCtx(path, params, body));
}

// ── state helpers ─────────────────────────────────────────────────────
const cnt = (sql, params = []) => dbm.scalar(sql, params);
const legCount = (opKey) => cnt(`SELECT COUNT(*) AS n FROM ledger_entries WHERE balanced_tx = ?`, [opKey]);
const claimCount = (opKey) => cnt(`SELECT COUNT(*) AS n FROM finance_ops WHERE op_key = ?`, [opKey]);
const receiptCount = (o) => cnt(`SELECT COUNT(*) AS n FROM receipts WHERE order_id = ?`, [o]);
const of = (o) => money.orderFinanceById(o);

async function attempt(fn) {
  try {
    return { ok: true, value: await fn() };
  } catch (e) {
    return { ok: false, error: e };
  }
}
async function expectFault(point, fn) {
  process.env.FINANCE_FAULT = point;
  let err = null;
  try {
    await fn();
  } catch (e) {
    err = e;
  }
  process.env.FINANCE_FAULT = "";
  return err;
}

// ── the 13 cases ──────────────────────────────────────────────────────
// Each case: setup (clean state), probe (parent-only §4A gate evidence),
// preFault (state the exit-case child also needs), transit (the transition
// under test — dies at the fault point), rolled / done / replayed (the
// zero-writes, exactly-once and recovery assertions).
function buildCase(point, o) {
  const buyer = `ab${o}`;
  const seller = `as${o}`;
  const dest = `cert-dest-${o}`;
  const fund = () =>
    money.fundEscrow({ orderId: o, buyer, seller, itemPriceCents: 9200, shippingCents: 800, collectedCents: 10000 });
  const fundRelease = () => {
    fund();
    money.startDisputeWindow(o);
    money.releaseEscrow(o, "cert");
  };
  const payoutId = () => Number(dbm.get(`SELECT id FROM payouts WHERE destination = ?`, [dest])?.id ?? 0);
  const payoutRow = () => dbm.get(`SELECT * FROM payouts WHERE destination = ?`, [dest]);
  const sellerAvailable = () => money.accountBalance(`seller_balance:${seller}`);
  const mkPayout = () =>
    call("POST", "/admin/payouts", {}, { username: seller, amountCents: 1000, method: "bank", destination: dest, idNumber: `ID-${o}` });
  const approve = () =>
    call("POST", "/admin/payouts/:id/approve", { id: String(payoutId()) }, { reason: `cert approve ${o}`, sanctionsConfirmed: true });
  const pay = () => call("POST", "/admin/payouts/:id/pay", { id: String(payoutId()) }, { reference: `CERT-REF-${o}` });
  const reverse = () => call("POST", "/admin/payouts/:id/reverse", { id: String(payoutId()) }, { reason: `cert reverse ${o}` });
  const refundId = () => Number(dbm.get(`SELECT id FROM refunds WHERE order_id = ?`, [o])?.id ?? 0);
  const refundRow = () => dbm.get(`SELECT * FROM refunds WHERE id = ?`, [refundId()]);
  const cnCount = () => cnt(`SELECT COUNT(*) AS n FROM credit_notes WHERE refund_ref = ?`, [`RFD-${refundId()}`]);
  const mkRefund = () =>
    dbm.insert(
      `INSERT INTO refunds(order_id, amount_cents, kind, reason_code, reason_note, status, requested_by, dual_approval)
       VALUES(?, 500, 'partial', 'not_as_described', NULL, 'approved', 'cert', 0)`,
      [o],
    );
  const processRefund = () => money.processRefund(money.refundById(refundId()), "cert-admin");
  const cbRow = () => dbm.get(`SELECT * FROM chargebacks WHERE order_id = ?`, [o]);
  const mkChargeback = () =>
    call("POST", "/admin/chargebacks", {}, { orderId: o, amountCents: 3000, providerRef: `CERT-CBK-${o}`, evidence: {} });
  const resolve = () =>
    call("POST", "/admin/chargebacks/:id/resolve", { id: String(Number(cbRow()?.id ?? 0)) }, { resolution: "seller_liability", note: `cert ${o}` });
  const disburse = () => call("POST", "/admin/shipping/:orderId/disburse", { orderId: String(o) }, null);
  const ownerSaysSeller = () => call("POST", "/admin/config", {}, { shipping_recipient: "seller" });
  const ownerSaysHold = () => call("POST", "/admin/config", {}, { shipping_recipient: "platform_hold" });
  const noop = async () => {};

  switch (point) {
    case "fund:after-ledger":
    case "fund:after-receipt":
    case "fund:after-order-finance":
      return {
        setup: noop, probe: noop, preFault: noop, transit: fund,
        rolled: (t) =>
          check(`${t}: ZERO durable writes after the fault (legs, claim, receipt, order_finance)`,
            legCount(`ESC-${o}`) === 0 && claimCount(`ESC-${o}`) === 0 &&
            of(o) === null && receiptCount(o) === 0, ""),
        done: (t, res) =>
          check(`${t}: the replay completes the funding exactly once`,
            res?.created === true && legCount(`ESC-${o}`) === 2 && claimCount(`ESC-${o}`) === 1 &&
            of(o) != null && receiptCount(o) === 1, `escrow legs ${legCount(`ESC-${o}`)}`),
        replayed: (t, res2) =>
          check(`${t}: the replayed funding is a no-op (exactly-once)`,
            res2.ok === true && res2.value?.created === false && legCount(`ESC-${o}`) === 2 && claimCount(`ESC-${o}`) === 1, ""),
      };

    case "release:after-ledger":
      return {
        setup: () => { fund(); money.startDisputeWindow(o); }, probe: noop, preFault: noop,
        transit: () => money.releaseEscrow(o, "cert"),
        rolled: (t) =>
          check(`${t}: ZERO durable writes after the fault (legs, claim, status, custody, balance)`,
            legCount(`REL-${o}`) === 0 && claimCount(`REL-${o}`) === 0 &&
            of(o)?.status === "holding" && (of(o)?.shipping_held_cents ?? 0) === 0 &&
            sellerAvailable() === 0 && money.accountBalance(`shipping_liability:${o}`) === 0, ""),
        done: (t) =>
          check(`${t}: the recovery replay releases exactly once — §4A split: seller 8740c + revenue 460c + custody 800c`,
            of(o)?.status === "released" && of(o)?.shipping_held_cents === 800 &&
            sellerAvailable() === 8740 && money.accountBalance(`shipping_liability:${o}`) === 800 &&
            legCount(`REL-${o}`) === 4 && claimCount(`REL-${o}`) === 1,
            `legs ${legCount(`REL-${o}`)} · net ${of(o)?.net_to_seller_cents}c`),
        replayed: (t, res2) =>
          check(`${t}: the replayed release is a no-op (exactly-once)`,
            res2.ok === true && res2.value === false && legCount(`REL-${o}`) === 4 && claimCount(`REL-${o}`) === 1, ""),
      };

    case "cancel:after-ledger":
      return {
        setup: fund, probe: noop, preFault: noop,
        transit: () => money.cancelEscrow(o, "cert", "atomicity certification"),
        rolled: (t) =>
          check(`${t}: ZERO durable writes after the fault (legs, claim, status)`,
            legCount(`CNL-${o}`) === 0 && claimCount(`CNL-${o}`) === 0 && of(o)?.status === "holding", ""),
        done: (t) =>
          check(`${t}: the recovery replay cancels exactly once`,
            of(o)?.status === "refunded" && legCount(`CNL-${o}`) === 2 && claimCount(`CNL-${o}`) === 1, ""),
        replayed: (t, res2) =>
          check(`${t}: the replayed cancel is a no-op (exactly-once)`,
            res2.ok === true && res2.value === false && legCount(`CNL-${o}`) === 2, ""),
      };

    case "refund:after-ledger":
    case "refund:after-credit-note":
      return {
        setup: () => { fund(); mkRefund(); }, probe: noop, preFault: noop, transit: processRefund,
        rolled: (t) =>
          check(`${t}: ZERO durable writes after the fault (legs, claim, escrow, refund, credit note)`,
            legCount(`RFD-${refundId()}`) === 0 && claimCount(`RFD-${refundId()}`) === 0 &&
            of(o)?.escrow_cents === 10000 && (of(o)?.refunded_cents ?? 0) === 0 &&
            refundRow()?.status === "approved" && cnCount() === 0, ""),
        done: (t) =>
          check(`${t}: the recovery replay processes the refund exactly once`,
            of(o)?.escrow_cents === 9500 && of(o)?.status === "partial" &&
            refundRow()?.status === "processed" && cnCount() === 1 &&
            legCount(`RFD-${refundId()}`) === 2 && claimCount(`RFD-${refundId()}`) === 1,
            `escrow ${of(o)?.escrow_cents}c`),
        replayed: (t, res2) =>
          check(`${t}: the replayed refund processing is a no-op (idempotent)`,
            res2.ok === true && of(o)?.escrow_cents === 9500 && legCount(`RFD-${refundId()}`) === 2, ""),
      };

    case "payout.approve:after-ledger":
      return {
        setup: () => { fundRelease(); mkPayout(); }, probe: noop, preFault: noop, transit: approve,
        rolled: (t) =>
          check(`${t}: ZERO durable writes after the fault (legs, claim, payout flip)`,
            legCount(`PYE-${payoutId()}`) === 0 && claimCount(`PYE-${payoutId()}`) === 0 &&
            payoutRow()?.status === "requested" && (payoutRow()?.approved_by ?? null) === null &&
            Number(payoutRow()?.sanctions_confirmed ?? 0) === 0, ""),
        done: (t) =>
          check(`${t}: the recovery replay approves exactly once`,
            payoutRow()?.status === "approved" && payoutRow()?.approved_by === "cert-admin" &&
            Number(payoutRow()?.sanctions_confirmed ?? 0) === 1 &&
            legCount(`PYE-${payoutId()}`) === 2 && claimCount(`PYE-${payoutId()}`) === 1 &&
            sellerAvailable() === 7740, `available ${sellerAvailable()}c`),
        replayed: (t, res2) =>
          check(`${t}: the replayed approval is refused (exactly-once)`,
            res2.ok === false && /payout is approved/.test(String(res2.error?.message ?? "")),
            res2.ok ? "no refusal" : String(res2.error?.message)),
      };

    case "payout.pay:after-ledger":
      return {
        setup: () => { fundRelease(); mkPayout(); approve(); }, probe: noop, preFault: noop, transit: pay,
        rolled: (t) =>
          check(`${t}: ZERO durable writes after the fault (legs, claim, payout flip)`,
            legCount(`PYP-${payoutId()}`) === 0 && claimCount(`PYP-${payoutId()}`) === 0 &&
            payoutRow()?.status === "approved" && (payoutRow()?.paid_at ?? null) === null, ""),
        done: (t) =>
          check(`${t}: the recovery replay pays exactly once`,
            payoutRow()?.status === "paid" && payoutRow()?.paid_by === "cert-admin" &&
            legCount(`PYP-${payoutId()}`) === 2 && claimCount(`PYP-${payoutId()}`) === 1, ""),
        replayed: (t, res2) =>
          check(`${t}: the replayed payment is refused (exactly-once)`,
            res2.ok === false && /payout is paid/.test(String(res2.error?.message ?? "")),
            res2.ok ? "no refusal" : String(res2.error?.message)),
      };

    case "payout.unearmark:after-ledger":
      return {
        setup: () => { fundRelease(); mkPayout(); approve(); }, probe: noop, preFault: noop, transit: reverse,
        rolled: (t) =>
          check(`${t}: ZERO durable writes after the fault (legs, claim, payout flip)`,
            legCount(`PYU-${payoutId()}`) === 0 && claimCount(`PYU-${payoutId()}`) === 0 &&
            payoutRow()?.status === "approved" && (payoutRow()?.reversal_reason ?? null) === null, ""),
        done: (t) =>
          check(`${t}: the recovery replay un-earmarks exactly once`,
            payoutRow()?.status === "rejected" && String(payoutRow()?.reversal_reason ?? "") !== "" &&
            legCount(`PYU-${payoutId()}`) === 2 && claimCount(`PYU-${payoutId()}`) === 1 &&
            sellerAvailable() === 8740, `available ${sellerAvailable()}c`),
        replayed: (t, res2) =>
          check(`${t}: the replayed reversal changes nothing (idempotent)`,
            res2.ok === true && res2.value?.payout?.status === "rejected" && legCount(`PYU-${payoutId()}`) === 2, ""),
      };

    case "payout.return:after-ledger":
      return {
        setup: () => { fundRelease(); mkPayout(); approve(); pay(); }, probe: noop, preFault: noop, transit: reverse,
        rolled: (t) =>
          check(`${t}: ZERO durable writes after the fault (legs, claim, payout flip)`,
            legCount(`PYR-${payoutId()}`) === 0 && claimCount(`PYR-${payoutId()}`) === 0 &&
            payoutRow()?.status === "paid", ""),
        done: (t) =>
          check(`${t}: the recovery replay recalls the funds exactly once`,
            payoutRow()?.status === "reversed" &&
            legCount(`PYR-${payoutId()}`) === 2 && claimCount(`PYR-${payoutId()}`) === 1 &&
            sellerAvailable() === 8740, `available ${sellerAvailable()}c`),
        replayed: (t, res2) =>
          check(`${t}: the replayed reversal changes nothing (idempotent)`,
            res2.ok === true && res2.value?.payout?.status === "reversed" && legCount(`PYR-${payoutId()}`) === 2, ""),
      };

    case "chargeback:after-ledger":
      return {
        setup: () => { fundRelease(); mkChargeback(); }, probe: noop, preFault: noop, transit: resolve,
        rolled: (t) =>
          check(`${t}: ZERO durable writes after the fault (legs, claim, chargeback, custody)`,
            legCount(`CBK-${Number(cbRow()?.id ?? 0)}`) === 0 && claimCount(`CBK-${Number(cbRow()?.id ?? 0)}`) === 0 &&
            cbRow()?.status === "open" && of(o)?.shipping_held_cents === 800 && (of(o)?.refunded_cents ?? 0) === 0, ""),
        done: (t) =>
          check(`${t}: the recovery replay resolves exactly once — §4A custody drained first (800c), never clawed from the seller`,
            cbRow()?.status === "resolved" && of(o)?.shipping_held_cents === 0 &&
            legCount(`CBK-${Number(cbRow()?.id ?? 0)}`) === 4 && claimCount(`CBK-${Number(cbRow()?.id ?? 0)}`) === 1 &&
            sellerAvailable() === 6678, `seller ${sellerAvailable()}c (8740 − 2062 clawback)`),
        replayed: (t, res2) =>
          check(`${t}: the replayed resolution is refused (exactly-once)`,
            res2.ok === false && /chargeback already resolved/.test(String(res2.error?.message ?? "")),
            res2.ok ? "no refusal" : String(res2.error?.message)),
      };

    case "disburse:after-ledger":
      return {
        setup: fundRelease,
        // §4A gate evidence (parent-only): the disbursement is REFUSED under
        // the default platform_hold policy — shipping money cannot move
        // without the owner's recorded, versioned determination
        // (SHIPPING-POLICY.md §5, guarantees 3 + 4).
        probe: async () => {
          const gate = await attempt(disburse);
          check("A13 §4A gate: disbursement is refused under the default platform_hold policy",
            gate.ok === false && /shipping disbursement requires an active policy version/.test(String(gate.error?.message ?? "")),
            gate.ok ? "no refusal" : String(gate.error?.message));
          const ownerAct = await ownerSaysSeller();
          check("A13 §4A owner act: recording seller appends a NEW immutable policy version",
            Number(ownerAct?.policyVersion ?? 0) >= 2, `policyVersion ${ownerAct?.policyVersion}`);
          const hist = money.policyHistory();
          check("A13 §4A history: the superseded platform_hold version is preserved verbatim",
            hist.length === 2 && hist[0].superseded_at != null && /platform_hold/.test(String(hist[0].snapshot)),
            `v1→v${hist[hist.length - 1].version} · ${hist.length} versions`);
        },
        preFault: ownerSaysSeller, // the exit-case child reaches the same state
        transit: disburse,
        rolled: (t) =>
          check(`${t}: ZERO durable writes after the fault (legs, claim, custody flip)`,
            legCount(`SHP-${o}`) === 0 && claimCount(`SHP-${o}`) === 0 &&
            of(o)?.shipping_held_cents === 800 && sellerAvailable() === 8740, ""),
        done: (t, res) =>
          check(`${t}: the recovery replay disburses exactly once`,
            res?.ok === true && res?.disbursedCents === 800 &&
            of(o)?.shipping_held_cents === 0 && legCount(`SHP-${o}`) === 2 && claimCount(`SHP-${o}`) === 1 &&
            sellerAvailable() === 9540, `seller ${sellerAvailable()}c`),
        replayed: async (t, res2) => {
          check(`${t}: the replayed disbursement is refused (exactly-once)`,
            res2.ok === false && /already disbursed/.test(String(res2.error?.message ?? "")),
            res2.ok ? "no refusal" : String(res2.error?.message));
          // restore the default platform_hold — itself one more versioned
          // owner act; the driver leaves the store's policy as it found it.
          await ownerSaysHold();
          const active = money.activePolicyVersion();
          check(`${t}: §4A restore: platform_hold is re-recorded as a NEW version (history never rewritten)`,
            active != null && /platform_hold/.test(String(active.snapshot)) && money.policyHistory().length >= 3,
            `v${active?.version} active · ${money.policyHistory().length} versions preserved`);
        },
      };

    default:
      throw new Error(`unknown fault point: ${point}`);
  }
}

// ── main ───────────────────────────────────────────────────────────────
async function main() {
  console.log(`TENGASELL-BACKEND-READINESS-01 LR03 — financial atomicity + recovery certification`);

  check("A0 the published FAULT_POINTS inventory is exactly the 13 certified points",
    JSON.stringify([...money.FAULT_POINTS]) === JSON.stringify(POINTS), `${money.FAULT_POINTS.length} points`);

  if (EXIT_CASE) {
    // spawned by the parent with FINANCE_FAULT=exit:<point>: build the same
    // state, run the transition, and DIE inside it. Returning is a defect.
    const i = POINTS.indexOf(EXIT_CASE);
    if (i < 0) {
      console.error(`unknown exit-case point: ${EXIT_CASE}`);
      process.exit(64);
    }
    const c = buildCase(EXIT_CASE, 500 + i + 1);
    await c.setup();
    await c.preFault();
    await c.transit();
    console.error(`[exit-case] ${EXIT_CASE} RETURNED without dying — the fault did not fire`);
    process.exit(1);
  }

  STEP("Phase 1 — THROW mode (A1–A13): the transition faults, rolls back, replays once");
  for (let i = 0; i < POINTS.length; i++) {
    const point = POINTS[i];
    const o = 300 + i + 1;
    const c = buildCase(point, o);
    const tag = `A${i + 1} ${point}`;
    await c.setup();
    await c.probe();
    await c.preFault();
    const err = await expectFault(point, c.transit);
    check(`${tag} THROW mode: the transition faults inside the transaction`,
      err != null && String(err?.message) === `fault injection at ${point}`,
      err == null ? "no throw" : String(err?.message));
    await c.rolled(tag);
    const res = await c.transit();
    await c.done(tag, res);
    const res2 = await attempt(c.transit);
    await c.replayed(tag, res2);
  }

  STEP("Phase 2 — EXIT mode (hard-crash matrix): the process dies at the point, SQLite recovers");
  const SELF = fileURLToPath(import.meta.url);
  for (let i = 0; i < POINTS.length; i++) {
    const point = POINTS[i];
    const o = 500 + i + 1;
    const tag = `A${i + 1} ${point}`;
    const child = spawnSync(process.execPath, [SELF, "--exit-case", point], {
      env: { ...process.env, FINANCE_FAULT: `exit:${point}` },
      encoding: "utf8",
      timeout: 60_000,
    });
    check(`${tag} EXIT mode: the process dies at the point (exit 86)`, child.status === 86,
      `status ${child.status}${child.stderr ? ` · ${String(child.stderr).trim().split("\n").pop()?.slice(0, 90)}` : ""}`);
    const c = buildCase(point, o);
    await c.rolled(`${tag} (after the hard crash)`);
    const res = await c.transit();
    await c.done(`${tag} (recovered)`, res);
    const res2 = await attempt(c.transit);
    await c.replayed(`${tag} (recovered)`, res2);
  }

  STEP("globals");
  {
    const verify = money.verifyLedger();
    check("FIN-009 the whole book balances through every fault + recovery cycle",
      verify.ok && verify.transactions >= 26, `${verify.transactions} transactions`);
    const claimsTotal = cnt(`SELECT COUNT(*) AS n FROM finance_ops`, []);
    const dupClaims = cnt(
      `SELECT COUNT(*) AS n FROM (SELECT op_key FROM finance_ops GROUP BY op_key HAVING COUNT(*) > 1)`, []);
    check("finance_ops holds exactly one claim per completed transition (durable idempotency)",
      dupClaims === 0 && claimsTotal >= 26, `${claimsTotal} claims · 0 duplicates`);
  }

  console.log(`\n${"─".repeat(72)}\nATOMICITY-CERT ${FAIL.length === 0 ? "PASS" : "FAIL"} — ${PASS.length} passed, ${FAIL.length} failed`);
  for (const f of FAIL) console.log(`  FAIL: ${f}`);
  rmSync(TMP_ROOT, { recursive: true, force: true });
  process.exit(FAIL.length === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error("\nATOMICITY-CERT ABORTED:", err?.stack ?? err?.message ?? err);
  process.exit(2);
});
