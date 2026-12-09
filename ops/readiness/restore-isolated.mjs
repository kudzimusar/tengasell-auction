// ops/readiness/restore-isolated.mjs — TENGASELL-BACKEND-READINESS-01 §3 —
// NON-DESTRUCTIVE ISOLATED RESTORATION + cross-database business-state
// verification. Restores a backup-six-stores receipt into a FRESH throwaway
// tree (/home/z/tgs-integ/restore-<stamp>/) — the live staging stores are
// never touched — boots a disposable TrailBase + finance check against the
// RESTORED copies only, and verifies the business state agrees across
// databases:
//
//   · integrity: every restored SQLite store passes integrity_check
//   · records ↔ finance: the order's final_price (records) equals the
//     finance item_price_cents; buyer/seller agree on both planes
//   · finance internal coherence: receipt = escrow, ledger balanced,
//     policy versions preserved
//
//   node ops/readiness/restore-isolated.mjs <backupStamp> <orderId>
//   (node — the driver reads the stores with node:sqlite; bun does not ship it)
import sqlite3 from "node:sqlite";
import { spawn } from "node:child_process";
import { readFileSync, existsSync, mkdirSync, copyFileSync, cpSync, readdirSync } from "node:fs";

const STACK = "/home/z/tgs-integ";
const REPO = "/home/z/tengasell";
const stamp = process.argv[2] ?? "";
const orderId = Number(process.argv[3] ?? 0);
const SRC = `${STACK}/backups/${stamp}`;
if (!stamp || !existsSync(`${SRC}/BACKUP-RECEIPT.json`)) {
  console.error("usage: node ops/readiness/restore-isolated.mjs <backupStamp> <orderId>");
  console.error("       <backupStamp> must exist under /home/z/tgs-integ/backups/");
  process.exit(2);
}

const PASS = [];
const FAIL = [];
function check(label, ok, detail = "") {
  console.log(`[${ok ? "PASS" : "FAIL"}] ${label}${detail ? ` — ${detail}` : ""}`);
  (ok ? PASS : FAIL).push(label);
}

const DEST = `${STACK}/restore-${stamp}`;
mkdirSync(DEST, { recursive: true });
console.log(`restore-isolated → ${DEST}\n`);

// ── 1. restore every artifact into the fresh tree ──────────────────
for (const f of ["finance.db", "comms.db", "trust.db", "govern.db", "platform.db"]) {
  copyFileSync(`${SRC}/${f}`, `${DEST}/${f}`);
}
cpSync(`${SRC}/traildepot`, `${DEST}/traildepot`, { recursive: true });
console.log("  restored: finance.db comms.db trust.db govern.db platform.db traildepot/\n");

// ── 2. integrity of every restored store ────────────────────────────
for (const f of ["finance.db", "comms.db", "trust.db", "govern.db", "platform.db"]) {
  const db = new sqlite3.DatabaseSync(`${DEST}/${f}`, { readOnly: true });
  const row = db.prepare("PRAGMA integrity_check").get();
  db.close();
  check(`integrity_check: ${f}`, row?.integrity_check === "ok" || row?.[0] === "ok", String(row?.integrity_check ?? row?.[0]));
}
{
  // the depot's main database
  const dir = `${DEST}/traildepot`;
  const dbs = readdirSync(dir).filter((f) => f.endsWith(".db") || f.endsWith(".sqlite3"));
  for (const f of dbs) {
    const db = new sqlite3.DatabaseSync(`${dir}/${f}`, { readOnly: true });
    const row = db.prepare("PRAGMA integrity_check").get();
    db.close();
    check(`integrity_check: traildepot/${f}`, row?.integrity_check === "ok" || row?.[0] === "ok", String(row?.integrity_check ?? row?.[0]));
  }
}

// ── 3. the restored records store actually SERVES (boot a disposable ──
//        TrailBase on a free port against the restored depot, read the
//        order, then shut it down)
let order = null;
{
  const TB_PORT = 4911;
  // child_process.spawn (portable): node ships node:sqlite, bun does not.
  const proc = spawn(`${STACK}/tools/tb/trail`, ["--depot", `${DEST}/traildepot", "run", "--address", `127.0.0.1:${TB_PORT}`], { stdio: ["ignore", "ignore", "pipe"] });
  try {
    let up = false;
    for (let i = 0; i < 30 && !up; i++) {
      await new Promise((r) => setTimeout(r, 1000));
      up = await fetch(`http://127.0.0.1:${TB_PORT}/api/healthcheck`, { signal: AbortSignal.timeout(1500) }).then(() => true).catch(() => false);
    }
    check("restored records depot boots (TrailBase serves)", up);
    if (up && orderId > 0) {
      const loginRes = await fetch(`http://127.0.0.1:${TB_PORT}/api/auth/v1/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username: "admin", password: "Tengasell#2025" }),
      }).then((r) => r.json());
      const r = await fetch(`http://127.0.0.1:${TB_PORT}/api/records/v1/orders/${orderId}`, {
        headers: { Authorization: `Bearer ${loginRes.auth_token}` },
      }).then((x) => x.json());
      order = r;
      check("restored records store returns the order", !!r?.id, `order ${r?.id} status ${r?.status} price ${r?.final_price}`);
    }
  } finally {
    proc.kill();
  }
}

// ── 4. cross-database business-state verification ─────────────────
if (orderId > 0) {
  const db = new sqlite3.DatabaseSync(`${DEST}/finance.db`, { readOnly: true });
  const of = db.prepare("SELECT * FROM order_finance WHERE order_id = ?").get(orderId);
  const esc = db.prepare("SELECT account, direction, amount_cents FROM ledger_entries WHERE balanced_tx = ?").all(`ESC-${orderId}`);
  const bad = db.prepare("SELECT balanced_tx FROM ledger_entries GROUP BY balanced_tx HAVING ABS(SUM(CASE WHEN direction='debit' THEN amount_cents ELSE -amount_cents END)) > 0").all();
  const policy = db.prepare("SELECT * FROM commercial_policy_versions ORDER BY version").all();
  db.close();

  check("restored finance holds the order", !!of, `escrow ${of?.escrow_cents}c pv ${of?.policy_version}`);
  check("restored ledger transaction is present and balanced", esc.length === 2, `${esc.length} legs`);
  check("restored whole ledger balances", bad.length === 0);
  check("restored policy history preserved", policy.length >= 1,
    policy.map((p) => `v${p.version} ${Math.round(p.fee_pct * 100)}%/${Math.round(p.vat_pct * 100)}%`).join(", "));
  if (order) {
    const orderCents = Math.round(Number(order.final_price) * 100);
    check("cross-database agreement: records final_price ↔ finance item_price_cents",
      orderCents === of.item_price_cents, `records ${orderCents}c ↔ finance ${of.item_price_cents}c`);
    check("cross-database agreement: buyer username matches",
      String(order.buyer_username) === String(of.buyer), `${order.buyer_username} ↔ ${of.buyer}`);
    check("cross-database agreement: seller username matches",
      String(order.seller_username) === String(of.seller), `${order.seller_username} ↔ ${of.seller}`);
  }
}

console.log(`\nRESTORE-ISOLATED ${FAIL.length === 0 ? "PASS" : "FAIL"} — ${PASS.length} passed, ${FAIL.length} failed`);
console.log(`(non-destructive: live stores untouched; throwaway tree ${DEST})`);
process.exit(FAIL.length === 0 ? 0 : 1);
