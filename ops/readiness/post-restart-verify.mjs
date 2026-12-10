// ops/readiness/post-restart-verify.mjs — TENGASELL-BACKEND-READINESS-01
// Gate 6 — cold-restart persistence + cross-database business-state
// verification. Run AFTER ops/readiness/stack-restart.sh: every store must
// have survived the kill/restart cycle with the journey's business state
// intact, and the state must AGREE across databases.
//
//   node ops/readiness/post-restart-verify.mjs <orderId>
import sqlite3 from "node:sqlite";
import { io } from "socket.io-client";

const GW = "http://127.0.0.1:4340";
const FIN = "/home/z/tgs-integ/staging/db/finance.db";
const PASSWORD = "Readiness#2026";
const orderId = Number(process.argv[2] ?? 0);

const PASS = [];
const FAIL = [];
function check(label, ok, detail = "") {
  console.log(`[${ok ? "PASS" : "FAIL"}] ${label}${detail ? ` — ${detail}` : ""}`);
  (ok ? PASS : FAIL).push(label);
}

const fin = () => new sqlite3.DatabaseSync(FIN, { readOnly: true });
const finQ = (sql, ...p) => { const db = fin(); try { return db.prepare(sql).all(...p); } finally { db.close(); } };

async function main() {
  console.log(`TENGASELL-BACKEND-READINESS-01 — post-restart verification @ ${new Date().toISOString()}\n`);

  // 1. the stack answers through the gateway after the restart
  const home = await fetch(`${GW}/`, { signal: AbortSignal.timeout(10000) }).then((r) => r.status).catch(() => "ERR");
  check("gateway + BFF answer after restart", home === 200, `HTTP ${home}`);

  const login = await fetch(`${GW}/api/auth/v1/login?XTransformPort=3001`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: "readybuyer01", password: PASSWORD }),
  }).then((r) => r.json());
  check("TrailBase users survived the restart (login works)", !!login.auth_token);

  // 2. the engine's socket plane re-attaches (live market after restart)
  const sockOk = await new Promise((resolve) => {
    const s = io(`${GW}/?XTransformPort=3002`, { auth: { token: login.auth_token }, transports: ["websocket", "polling"], timeout: 6000 });
    s.on("connect", () => { s.disconnect(); resolve(true); });
    s.on("connect_error", () => resolve(false));
    setTimeout(() => resolve(false), 7000);
  });
  check("trade-engine socket.io re-attaches through the gateway", sockOk);

  // 3. persistence of the journey's business state (finance store)
  if (orderId > 0) {
    const of = finQ("SELECT * FROM order_finance WHERE order_id = ?", orderId)[0];
    check("order_finance row survived the restart", !!of, `escrow ${of?.escrow_cents}c status ${of?.status} pv ${of?.policy_version}`);
    const esc = finQ("SELECT account, direction, amount_cents FROM ledger_entries WHERE balanced_tx = ?", `ESC-${orderId}`);
    check("escrow transaction rows survived", esc.length === 2, `${esc.length} legs`);
    const bad = finQ("SELECT balanced_tx FROM ledger_entries GROUP BY balanced_tx HAVING ABS(SUM(CASE WHEN direction='debit' THEN amount_cents ELSE -amount_cents END)) > 0");
    check("ledger still balances after restart", bad.length === 0);

    // 4. cross-database business-state verification (records ↔ finance)
    const adminLogin = await fetch(`${GW}/api/auth/v1/login?XTransformPort=3001`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "admin", password: process.env.ADMIN_PASSWORD ?? "Tengasell#2025" }),
    }).then((r) => r.json());
    const r = await fetch(`${GW}/api/records/v1/orders/${orderId}?XTransformPort=3001`, {
      headers: { Authorization: `Bearer ${adminLogin.auth_token}` },
      signal: AbortSignal.timeout(10000),
    }).then((x) => x.json());
    const orderCents = Math.round(Number(r.final_price) * 100);
    check("cross-database: records order final_price ↔ finance item_price_cents agree",
      orderCents === of.item_price_cents, `records ${orderCents}c ↔ finance ${of.item_price_cents}c`);
  }

  console.log(`\nPOST-RESTART ${FAIL.length === 0 ? "PASS" : "FAIL"} — ${PASS.length} passed, ${FAIL.length} failed`);
  process.exit(FAIL.length === 0 ? 0 : 1);
}

main().catch((err) => { console.error("ABORTED:", err.message ?? err); process.exit(2); });
