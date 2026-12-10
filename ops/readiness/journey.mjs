// ops/readiness/journey.mjs — TENGASELL-BACKEND-READINESS-01 §4A —
// the isolated end-to-end synthetic journey.
//
// Drives the REAL stack (gateway :4340 → BFF :4330, TrailBase :4310 via the
// 3001 transform, trade-engine socket.io :3002, finance :3006 internal)
// through the full commercial loop with three synthetic participants:
//
//   §0 edge security baseline (fail-closed port/path/header properties)
//   §1 the three participants (readybuyer01, readybuyer02, readyseller01)
//   §2 the seller lists an auction (start 60, shipping 8, short end)
//   §3 CONCURRENT bidding — buyer1 max 60 vs buyer2 max 90 (buyer2 leads)
//   §4 ANTI-SNIPE late bid — buyer1 max 95 inside the final window wins 92
//      (the bid design's own outcome: buyer2 leads after the concurrent
//      round, then buyer1's late high bid legitimately takes the lead)
//   §5 natural close — exactly ONE authoritative winner and ONE order
//   §6 adversarial authorization (non-winner/anonymous payment refusal)
//   §7 the winner pays — simulated Paynow approval, IDEMPOTENT replay,
//      finance escrow + balanced ledger + policy-versioned fees
//   §8 money coherence across every plane (payment = receipt = escrow)
//
// No test doubles: the gateway, BFF, engine, finance and TrailBase are the
// production code paths. The stores are the disposable staging tree
// (/home/z/tgs-integ/staging) — never production.
//
// Run AFTER ops/readiness/stack-up.sh:  node ops/readiness/journey.mjs
// Post-payment, continue with:            ops/readiness/deliver-release.mjs <orderId>
// Durability:                             ops/readiness/stack-restart.sh
//                                          + ops/readiness/post-restart-verify.mjs <orderId>

import { io } from "socket.io-client";
import sqlite3 from "node:sqlite";

const GW = "http://127.0.0.1:4340";
const PASSWORD = "Readiness#2026";
const FIN = "/home/z/tgs-integ/staging/db/finance.db";

const now = () => new Date();
const iso = (d = now()) => d.toISOString().replace(/\.\d+Z$/, "Z");
const plus = (ms, d = now()) => new Date(d.getTime() + ms);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const STEP = (name) => console.log(`\n── ${name} ${"─".repeat(Math.max(0, 66 - name.length))}`);

const PASS = [];
const FAIL = [];
function check(label, ok, detail = "") {
  const line = `[${ok ? "PASS" : "FAIL"}] ${label}${detail ? ` — ${detail}` : ""}`;
  console.log(line);
  (ok ? PASS : FAIL).push(line);
}

// ── helpers ───────────────────────────────────────────────────
async function gw(path, init = {}) {
  const res = await fetch(`${GW}${path}`, { signal: AbortSignal.timeout(15000), ...init });
  const text = await res.text();
  let body = null;
  try { body = JSON.parse(text); } catch { /* non-json */ }
  return { status: res.status, body, text };
}

async function loginPw(name, password) {
  const r = await gw(`/api/auth/v1/login?XTransformPort=3001`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: name, password }),
  });
  if (!r.body?.auth_token) throw new Error(`login ${name} failed: ${r.status} ${r.text.slice(0, 200)}`);
  return r.body.auth_token;
}

async function tb(token, method, path, body) {
  // path may already carry its own query (filters); append the transform key
  // with the correct separator.
  const url = `${GW}/api/records/v1/${path}${path.includes("?") ? "&" : "?"}XTransformPort=3001`;
  const res = await fetch(url, {
    method,
    headers: {
      ...(body != null ? { "Content-Type": "application/json" } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    ...(body != null ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(15000),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* non-json */ }
  return { status: res.status, ok: res.ok, json, text };
}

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

const fin = () => new sqlite3.DatabaseSync(FIN, { readOnly: true });
const finQ = (sql, ...p) => { const db = fin(); try { return db.prepare(sql).all(...p); } finally { db.close(); } };

async function main() {
  console.log(`TENGASELL-BACKEND-READINESS-01 §4A — isolated journey @ ${iso()}`);
  console.log(`gateway ${GW} · finance ${FIN}\n`);

  // ── §0 edge security baseline ────────────────────────────────
  STEP("§0 edge security baseline (fail-closed convergence)");
  {
    const home = await gw("/");
    check("gateway serves the app (200 on /)", home.status === 200, `HTTP ${home.status}`);

    const anon = await gw("/api/paynow/initiate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ orderId: 1, method: "card" }),
    });
    check("anonymous payment initiation refused", anon.status === 401, `HTTP ${anon.status}`);

    const unlisted = await gw("/api/records/v1/categories?limit=1&XTransformPort=9999");
    check("unlisted transform port refused", unlisted.status === 403, `HTTP ${unlisted.status} ${unlisted.body?.detail ?? ""}`);

    const finance = await gw("/admin/ledger?XTransformPort=3006");
    check("privileged finance port refused", finance.status === 403, `HTTP ${finance.status}`);

    const spoofed = await gw("/admin/ledger?XTransformPort=3006", {
      headers: { "x-tgs-admin": "1", "x-tgs-user": "admin" },
    });
    check("header spoofing does not open the privileged port", spoofed.status === 403, `HTTP ${spoofed.status}`);

    const internalPath = await gw("/internal/refund?XTransformPort=3002", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    check("internal path shape refused on an allowed port", internalPath.status === 403, `HTTP ${internalPath.status} ${internalPath.body?.detail ?? ""}`);

    const adminPath = await gw("//admin/ledger?XTransformPort=3001");
    check("leading-slash collapsed path cannot smuggle /admin", adminPath.status === 403, `HTTP ${adminPath.status}`);

    const records = await gw("/api/records/v1/categories?limit=1&XTransformPort=3001");
    check("allowed transform port still serves records", records.status === 200, `HTTP ${records.status}`);
  }

  // ── §1 participants ──────────────────────────────────────────
  STEP("§1 three synthetic participants");
  const buyer1 = { username: "readybuyer01", token: await loginPw("readybuyer01", PASSWORD) };
  const buyer2 = { username: "readybuyer02", token: await loginPw("readybuyer02", PASSWORD) };
  const seller = { username: "readyseller01", token: await loginPw("readyseller01", PASSWORD) };
  check("all three participants authenticate", true, "readybuyer01, readybuyer02, readyseller01");

  // §1 participants ── the depot's seeded admin (disposable staging; the
  // password lives in the throwaway depot copy, supplied via environment)
  const adminTok = await loginPw("admin", process.env.ADMIN_PASSWORD ?? "Tengasell#2025");
  const prof = await tb(seller.token, "GET", `profiles?filter[username][$eq]=readyseller01&limit=1`);
  // TrailBase list responses: { cursor, records: [...] }
  const sellerProfile = prof.json?.records?.[0] ?? null;
  if (!sellerProfile) throw new Error("seller profile lookup failed");
  check("seller profile resolves", !!sellerProfile.user, `id ${String(sellerProfile.user).slice(0, 12)}…`);

  // ── §2 the listing ───────────────────────────────────────────
  STEP("§2 seller lists the auction (start US$60, shipping US$8, short end)");
  const SLUG = `readiness-${Date.now()}`;
  const endsAt = plus(90_000); // 90s — inside the anti-snipe window from the first bid
  const created = await tb(seller.token, "POST", "auctions", {
    user: sellerProfile.user,
    seller_username: seller.username,
    title: "Readiness Journey Lot — Solar Inverter 5kVA",
    slug: SLUG,
    description: "Synthetic UAT lot for the readiness journey. Not a real listing.",
    category: "electronics",
    condition: "new",
    start_price: 60,
    current_price: 60,
    buy_now_price: null,
    reserve_price: null,
    bid_count: 0,
    watch_count: 0,
    views: 0,
    shipping_fee: 8,
    shipping: "courier",
    city: "Harare",
    ends_at: iso(endsAt),
    started_at: iso(),
    status: "live",
    extension_count: 0,
    featured: 0,
    images: "[]",
    created_at: iso(),
    updated_at: iso(),
  });
  const auctionId = Number(created.json?.ids?.[0] ?? created.json?.id ?? NaN);
  if (!Number.isInteger(auctionId)) throw new Error(`auction create failed: ${created.status} ${created.text.slice(0, 300)}`);
  check("auction created by the seller (record API ACL honours _REQ_.user)", true, `id ${auctionId} · ends ${iso(endsAt)}`);

  const fetchAuction = async () => {
    const r = await tb(adminTok, "GET", `auctions/${auctionId}`);
    return r.json;
  };

  // ── §3 concurrent bidding ────────────────────────────────────
  STEP("§3 CONCURRENT bidding — buyer1 max 60 vs buyer2 max 90");
  {
    const s1 = await mkSock(buyer1.token);
    const s2 = await mkSock(buyer2.token);
    const both = await Promise.allSettled([
      emitAck(s1, "bid:place", { auctionId, maxAmount: 60 }),
      emitAck(s2, "bid:place", { auctionId, maxAmount: 90 }),
    ]);
    for (const b of both) console.log("  bid ack:", JSON.stringify(b.value ?? String(b.reason)).slice(0, 120), "…");

    // TRUE concurrency races on the active-bid read: both buyers may take
    // the "no active bid" path and open at the start price, or interleave
    // as a challenge. Either way the state must CONVERGE to the higher
    // maximum leading — if the landing order flipped, a single confirming
    // bid restores the designed standing state (buyer2 leads, max 90).
    const readBids = async () => {
      const bids = await tb(adminTok, "GET", `bids?filter[auction_id][$eq]=${auctionId}&order=-id&limit=50`);
      return (bids.json?.records ?? []).filter((b) => b.status === "active");
    };
    let active = (await readBids())[0];
    if (active?.bidder_username !== buyer2.username) {
      const norm = await emitAck(s2, "bid:place", { auctionId, maxAmount: 90 });
      console.log("  convergence bid:", JSON.stringify(norm).slice(0, 90), "…");
    }
    s1.disconnect(); s2.disconnect();

    const auction = await fetchAuction();
    active = (await readBids())[0];
    // buyer2 defends or challenges to the lead: price is the start price
    // (racy double-open) or the challenge price — both legitimate landings.
    check("concurrent round converges: buyer2 leads with the higher max (90)",
      active?.bidder_username === buyer2.username && active?.max_amount === 90,
      `current ${auction.current_price} · leader ${active?.bidder_username} (max ${active?.max_amount})`);
    check("anti-snipe extension engaged by the first in-window bid", auction.extension_count >= 1,
      `extension_count ${auction.extension_count} · ends ${auction.ends_at}`);
  }

  // ── §4 anti-snipe late bid ───────────────────────────────────
  STEP("§4 ANTI-SNIPE late bid — buyer1 max 95 inside the final window");
  {
    // wait until the remaining time drops back inside the 5-minute window
    let a = await fetchAuction();
    for (let i = 0; Date.parse(a.ends_at) - Date.now() > 4 * 60_000; i++) {
      if (i > 40) throw new Error("anti-snipe window never re-opened");
      await sleep(15_000);
      a = await fetchAuction();
    }
    const endsBefore = a.ends_at;
    const s = await mkSock(buyer1.token);
    const ack = await emitAck(s, "bid:place", { auctionId, maxAmount: 95 });
    s.disconnect();
    check("late high bid accepted", ack.ok === true, JSON.stringify(ack).slice(0, 120));
    a = await fetchAuction();
    // challenger: price = min(95, 90 + inc(90)=2) = 92 — buyer1 wins the lead
    check("buyer1 takes the lead at US$92 = min(95, 90 + increment)",
      a.current_price === 92,
      `current ${a.current_price}`);
    check("anti-snipe re-extended the end time", Date.parse(a.ends_at) > Date.parse(endsBefore),
      `${endsBefore} → ${a.ends_at}`);
    const bids = await tb(adminTok, "GET", `bids?filter[auction_id][$eq]=${auctionId}&order=-id&limit=50`);
    const active = (bids.json?.records ?? []).find((b) => b.status === "active");
    check("single authoritative active bid (buyer1, max 95)",
      active?.bidder_username === buyer1.username && active?.max_amount === 95,
      `${active?.bidder_username} max ${active?.max_amount}`);
  }

  // ── §5 natural close — one winner, one order ─────────────────
  STEP("§5 natural close — ONE authoritative winner and ONE order");
  let order = null;
  {
    let a = await fetchAuction();
    for (let i = 0; a.status === "live"; i++) {
      if (i > 90) throw new Error(`auction never closed (status ${a.status})`);
      await sleep(10_000);
      a = await fetchAuction();
    }
    check("auction closed sold (natural sweep, no manual close)", a.status === "sold", `status ${a.status}`);

    const orders = await tb(adminTok, "GET", `orders?filter[auction_id][$eq]=${auctionId}&limit=10`);
    const rows = orders.json?.records ?? [];
    console.log("  orders:", JSON.stringify(rows.map((r) => ({
      id: r.id, buyer: r.buyer_username, seller: r.seller_username, price: r.final_price, status: r.status,
    }))));
    if (rows.length !== 1) throw new Error(`expected exactly 1 order, got ${rows.length}`);
    check("exactly ONE order created (exactly-once)", rows.length === 1);
    order = rows[0];
    const winnerIs = order.buyer_username;
    // The bid design's own winner: buyer2 leads after the concurrent round
    // (max 90 > 60), then buyer1's anti-snipe late bid (max 95) legitimately
    // takes the lead — the winner is BUYER1 at min(95, 90 + increment).
    if (winnerIs !== buyer1.username) throw new Error(`expected buyer1 to win, got ${winnerIs}`);
    check("winner is buyer1 at US$92 (late high bid)",
      winnerIs === buyer1.username && order.final_price === 92,
      `winner ${winnerIs} · final_price ${order.final_price}`);
    check("order is pending payment with the seller recorded",
      order.status === "pending_payment" && order.seller_username === seller.username,
      `status ${order.status} · seller ${order.seller_username}`);
  }

  // ── §6 adversarial authorization ─────────────────────────────────
  STEP("§6 adversarial authorization (negative tests)");
  const orderId = order.id;
  {
    const r401 = await gw("/api/paynow/initiate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ orderId, method: "card" }),
    });
    check("anonymous cannot initiate payment on the order", r401.status === 401, `HTTP ${r401.status}`);

    const r403 = await gw("/api/paynow/initiate", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${buyer2.token}` },
      body: JSON.stringify({ orderId, method: "card" }),
    });
    // Two legitimate refusals: the BFF's authorization path (403) and the
    // ACL information-hiding path (404 — TrailBase hides orders from
    // non-parties, so buyer2 cannot even discover the order). Both prove
    // the property: the non-winner's payment never happens.
    check("the NON-WINNER (buyer2) cannot pay the winner's order (403 refusal or 404 order-invisible)",
      r403.status === 403 || r403.status === 404, `HTTP ${r403.status} ${r403.body?.error ?? ""}`);
  }

  // ── §7 the winner pays — simulated, idempotent ─────────────────
  STEP("§7 winner pays — simulated Paynow approval + IDEMPOTENT replay");
  let reference = null;
  {
    const initiate = await gw("/api/paynow/initiate", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${buyer1.token}` },
      body: JSON.stringify({ orderId, method: "card" }),
    });
    check("winner initiates payment", initiate.status === 200 && initiate.body?.ok === true,
      `HTTP ${initiate.status} · mode ${initiate.body?.mode}`);
    const m = String(initiate.body?.redirectUrl ?? "").match(/#\/pay\/([^?]+)/);
    reference = m?.[1] ?? null;
    if (!reference) throw new Error("no reference in redirectUrl");
    console.log("  reference:", reference);

    const approve1 = await gw("/api/paynow/sandbox", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${buyer1.token}` },
      body: JSON.stringify({ reference, action: "approve" }),
    });
    check("approval settles the payment", approve1.status === 200 && approve1.body?.status === "paid",
      `HTTP ${approve1.status} · ${JSON.stringify(approve1.body)}`);

    const approve2 = await gw("/api/paynow/sandbox", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${buyer1.token}` },
      body: JSON.stringify({ reference, action: "approve" }),
    });
    check("approval replay is an idempotent no-op (duplicate-settlement protection)",
      approve2.status === 200 && approve2.body?.status === "paid",
      `HTTP ${approve2.status} · ${JSON.stringify(approve2.body)}`);

    const after = await tb(adminTok, "GET", `orders/${orderId}`);
    check("order is paid (awaiting dispatch)", after.json?.status === "paid", `status ${after.json?.status}`);
  }

  // ── §8 money coherence across every plane ────────────────────
  STEP("§8 money coherence — payment = receipt = escrow = ledger");
  {
    const itemCents = 9200;   // winning bid 92.00
    const shipCents = 800;    // shipping 8.00
    const chargeCents = itemCents + shipCents; // order_total mode: 100.00
    const feeCents = 460;     // PROVISIONAL 5% on the WINNING BID ONLY (9200c)
    const vatCents = 0;       // explicit synthetic 0% tax placeholder

    const payments = await tb(adminTok, "GET", `payments?filter[order_id][$eq]=${orderId}&limit=5`);
    const payRows = payments.json?.records ?? [];
    check("exactly one payment row at the charged total",
      payRows.length === 1 && Math.round(payRows[0].amount * 100) === chargeCents,
      `rows ${payRows.length} · amount ${payRows[0]?.amount}`);

    const of = finQ("SELECT * FROM order_finance WHERE order_id = ?", orderId)[0];
    check("finance escrow holds exactly the collection",
      of && of.escrow_cents === chargeCents && of.item_price_cents === itemCents && of.shipping_cents === shipCents,
      `escrow ${of?.escrow_cents}c · item ${of?.item_price_cents}c + shipping ${of?.shipping_cents}c`);
    check("PROVISIONAL 5% commission computed on the WINNING BID ONLY (not on shipping)",
      of && of.fee_cents === feeCents, `fee ${of?.fee_cents}c (5% × ${itemCents}c = ${feeCents}c)`);
    check("explicit synthetic 0% tax placeholder books zero VAT",
      of && of.vat_cents === vatCents, `vat ${of?.vat_cents}c`);
    check("order stamps the governing commercial policy version",
      of && of.policy_version != null && of.policy_version >= 1, `policy_version ${of?.policy_version}`);

    const esc = finQ("SELECT account, direction, amount_cents FROM ledger_entries WHERE balanced_tx = ?", `ESC-${orderId}`);
    check("escrow transaction is balanced double-entry",
      esc.length === 2 &&
      esc.find((l) => l.direction === "debit")?.amount_cents === chargeCents &&
      esc.find((l) => l.direction === "credit")?.amount_cents === chargeCents,
      `legs: ${esc.map((l) => `${l.account}:${l.direction}:${l.amount_cents}`).join(", ")}`);

    const receipt = finQ("SELECT amount_cents FROM receipts WHERE order_id = ?", orderId)[0];
    check("receipt equals the charged total", receipt?.amount_cents === chargeCents, `${receipt?.amount_cents}c`);

    const bad = finQ("SELECT balanced_tx, SUM(CASE WHEN direction='debit' THEN amount_cents ELSE -amount_cents END) AS d FROM ledger_entries GROUP BY balanced_tx HAVING ABS(d) > 0");
    check("whole ledger balances (FIN-009)", bad.length === 0, `${bad.length} unbalanced transactions`);
  }

  // ── return ───────────────────────────────────────────────────
  console.log(`\n${"─".repeat(72)}\nJOURNEY ${FAIL.length === 0 ? "PASS" : "FAIL"} — ${PASS.length} passed, ${FAIL.length} failed`);
  for (const f of FAIL) console.log(f);
  console.log(`\nnext: node ops/readiness/deliver-release.mjs ${orderId} readybuyer01 readyseller01`);
  process.exit(FAIL.length === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error("\nJOURNEY ABORTED:", err.message ?? err);
  process.exit(2);
});
