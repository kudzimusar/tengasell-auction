// TENGASELL-BACKEND-READINESS-01 §4A — ship → deliver → release observer.
// Seller dispatches (order:ship), buyer confirms delivery (order:deliver),
// finance opens the dispute window; we then fast-forward the disposable DB's
// dispute_window_ends so the 60s sweep releases the escrow under §4A and the
// version-gated ledger split becomes observable.
import { io } from "socket.io-client";
import sqlite3 from "node:sqlite";

const GW = "http://127.0.0.1:4340";
const PASSWORD = "Readiness#2026";
const FIN = "/home/z/tgs-integ/staging/db/finance.db";

const orderId = Number(process.argv[2] ?? 6);
const buyer = process.argv[3] ?? "readybuyer01";
const seller = process.argv[4] ?? "readyseller01";

const login = async (name) =>
  (await fetch(`${GW}/api/auth/v1/login?XTransformPort=3001`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: name, password: PASSWORD }),
  }).then((r) => r.json())).auth_token;

const buyerTok = await login(buyer);
const sellerTok = await login(seller);

const emitAck = (s, event, data) =>
  new Promise((resolve) => {
    let done = false;
    const t = setTimeout(() => { if (!done) { done = true; resolve({ ok: false, error: "ack timeout" }); } }, 12000);
    s.emit(event, data, (r) => { if (!done) { done = true; clearTimeout(t); resolve(r ?? { ok: false }); } });
  });

const mkSock = (token) =>
  new Promise((res, rej) => {
    const s = io(`${GW}/?XTransformPort=3002`, { auth: { token }, transports: ["websocket", "polling"] });
    s.on("connect", () => res(s));
    s.on("connect_error", rej);
    setTimeout(() => rej(new Error("socket timeout")), 8000);
  });

// 1. seller ships
const ss = await mkSock(sellerTok);
console.log("[ship]", JSON.stringify(await emitAck(ss, "order:ship", { orderId, carrier: "SwiftExpress", tracking: "TRK123456" })));
ss.disconnect();

// 2. buyer confirms delivery
const bs = await mkSock(buyerTok);
console.log("[deliver]", JSON.stringify(await emitAck(bs, "order:deliver", { orderId })));
bs.disconnect();

// 3. dispute window now open (escrow_days default) — fast-forward the
//    disposable store so the next finance sweep (60s) releases under §4A.
const db = new sqlite3.DatabaseSync(FIN);
const before = db.prepare("SELECT dispute_window_ends FROM order_finance WHERE order_id=?").get(orderId);
console.log("[dispute-window]", JSON.stringify(before));
db.exec(`UPDATE order_finance SET dispute_window_ends = datetime('now','-1 second') WHERE order_id = ${orderId}`);
console.log("[fast-forward]", "dispute_window_ends set to past — waiting for the finance sweep");
db.close();

await new Promise((r) => setTimeout(r, 75_000));

const db2 = new sqlite3.DatabaseSync(FIN);
const fin = db2.prepare("SELECT * FROM order_finance WHERE order_id=?").get(orderId);
console.log("[order_finance]", JSON.stringify(fin));
const legs = db2.prepare("SELECT id, tx_type, account, direction, amount_cents, counter_account, memo, balanced_tx FROM ledger_entries WHERE order_ref=? ORDER BY id").all(String(orderId));
for (const l of legs) console.log("[ledger]", JSON.stringify(l));
const sellerBal = db2.prepare("SELECT * FROM seller_balances WHERE username=?").get(seller);
console.log("[seller_balance]", JSON.stringify(sellerBal));
db2.close();
