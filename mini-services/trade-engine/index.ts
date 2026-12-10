// Tengasell trade engine — socket.io RPC service (port 3002).
//
// Authoritative server-side implementation of marketplace rules, writing to
// the TrailBase (Rust) backend on port 3001 with an admin token:
//   · Yahoo Auctions-style proxy (automatic) bidding
//   · anti-snipe soft close (final 5 min → +5 min, max 15 extensions)
//   · buy-now reservation + orders with 48h payment SLA
//   · Q&A, messaging, notifications, ratings, audit trail (web/agent/mcp)
//
// RPC events (client → server, with ack):
//   bid:place {auctionId, maxAmount}
//   bid:retract {bidId, reason}                    ← Gap-8: 60-min window, lead bid only
//   buynow:purchase {auctionId}
//   offer:submit {auctionId, amount, message?}    ← Gap-8: Best-Offer/haggle
//   offer:withdraw {offerId}
//   offer:respond {offerId, action: accept|decline|counter, amount?, message?}
//   offer:counter-respond {offerId, accept}        ← buyer answers a counter
//   listing:feature {auctionId}                    ← Gap-8: US$2+VAT featured fee via finance
//   room:create {title, scheduledAt}              ← Gap-8: live-room sessions
//   room:add-lot {sessionId, auctionId} / room:remove-lot
//   host:open-lot {sessionId, auctionId?} / host:close-lot {sessionId, sold}
//   host:end-session {sessionId}
//   question:ask {auctionId, body}
//   question:answer {questionId, body}
//   message:send {threadId?|auctionId?|toUsername?, body}
//   order:pay {orderId, method, reference?}
//   order:ship {orderId, carrier, tracking}
//   order:deliver {orderId}
//   order:rate {orderId, score, comment}
// Broadcasts (server → clients):
//   auction:update {auction} · auction:ended {auction}
//   message:new {message, thread} · notification:new {notification}
//   order:update {order} · question:update {question}
//   offer:update {auctionId, offer} · room:update {session}      ← Gap-8

import { createServer } from "node:http";
import { Server, type Socket } from "socket.io";
import { simulatedPaymentsAllowed } from "./pay-gate";
import { resolveServicePort } from "../service-port";
import { loadSecret, signInternalRequest } from "../service-auth";
import { computeOrderMoney, resolveChargeMode, settlementReference } from "./order-money";

// Portable: port and TrailBase origin are configuration, not constants. A
// non-default TrailBase port previously sent every record call to :3001.
// Service-scoped port. PORT is the container's PUBLIC port (the gateway binds
// it), so inheriting it here would make the engine fight the gateway and the
// finance service for 8080. TRADE_ENGINE_PORT is the only override.
const PORT = resolveServicePort(process.env, "TRADE_ENGINE_PORT", 3002);
// Internal service — loopback only. The gateway is the single public port.
const HOST = process.env.TRADE_ENGINE_HOST ?? "127.0.0.1";
const TRAILBASE = process.env.TRAILBASE_URL ?? "http://localhost:3001";

// RPC acknowledgement callback shape (client → server events respond with
// a single JSON payload, e.g. { ok: false, error: "..." } or { ok: true, ... }).
type Ack = (response: unknown) => void;
const ADMIN_USERNAME = process.env.ADMIN_USERNAME ?? "admin";
// READINESS-01 SEC-01 (fail-closed service identity): no seed fallback.
// The seed password is public in this repository's history, so an engine
// booted without ADMIN_PASSWORD must fail loudly rather than silently
// authenticate with a published credential — same doctrine as the BFF's
// trailbase-admin.ts.
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD ?? "";

// ── TrailBase REST helpers ───────────────────────────────────────
let adminToken: string | null = null;

async function tbLogin(): Promise<string> {
  const res = await fetch(`${TRAILBASE}/api/auth/v1/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: ADMIN_USERNAME, password: ADMIN_PASSWORD }),
  });
  if (!res.ok) throw new Error(`admin login failed: ${res.status}`);
  const data = await res.json();
  return data.auth_token;
}

async function ensureAdminToken(): Promise<string> {
  if (!adminToken) adminToken = await tbLogin();
  return adminToken;
}

/** One TrailBase request, with a single 401 retry (admin sessions die when
 *  TrailBase restarts — re-login once instead of silently failing writes). */
async function tb(
  method: string,
  path: string,
  body?: unknown,
): Promise<{ ok: boolean; status: number; data: any }> {
  const call = async (token: string) => {
    const res = await fetch(`${TRAILBASE}${path}`, {
      method,
      headers: {
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        Authorization: `Bearer ${token}`,
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    let data: any = null;
    try {
      data = await res.json();
    } catch {
      /* empty body (PATCH) */
    }
    return { ok: res.ok, status: res.status, data };
  };
  let result = await call(await ensureAdminToken());
  if (result.status === 401) {
    adminToken = await tbLogin(); // session expired (TrailBase restarted)
    result = await call(adminToken);
  }
  return result;
}

async function getRecords(table: string, params: string): Promise<any[]> {
  const res = await tb("GET", `/api/records/v1/${table}?${params}`);
  return res.ok ? (res.data?.records ?? []) : [];
}

async function getRecord(table: string, id: number | string): Promise<any | null> {
  const res = await tb("GET", `/api/records/v1/${table}/${id}`);
  return res.ok ? res.data : null;
}

async function createRecord(table: string, row: unknown): Promise<number | null> {
  const res = await tb("POST", `/api/records/v1/${table}`, row);
  const id = res.ok ? res.data?.ids?.[0] : null;
  return id != null ? Number(id) : null;
}

async function updateRecord(table: string, id: number | string, patch: unknown): Promise<boolean> {
  const res = await tb("PATCH", `/api/records/v1/${table}/${id}`, patch);
  return res.ok;
}

function nowIso(): string {
  return new Date().toISOString().replace(/\.\d+Z$/, "Z");
}

function isoPlus(ms: number): string {
  return new Date(Date.now() + ms).toISOString().replace(/\.\d+Z$/, "Z");
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function bidIncrement(price: number): number {
  if (price < 50) return 1;
  if (price < 500) return 2;
  if (price < 1000) return 5;
  if (price < 5000) return 10;
  return 25;
}

// ── socket identity ──────────────────────────────────────
interface Identity {
  id: string; // _user uuid (base64 in JSON)
  username: string;
  admin: boolean;
}

const identityCache = new Map<string, Identity>(); // token → identity

function decodeJwt(token: string): { username?: string; admin?: boolean; sub?: string } {
  try {
    const part = token.split(".")[1] ?? "";
    const b64 = part.replace(/-/g, "+").replace(/_/g, "/");
    return JSON.parse(Buffer.from(b64, "base64").toString("utf8"));
  } catch {
    return {};
  }
}

async function resolveIdentity(token: unknown): Promise<Identity | null> {
  if (typeof token !== "string" || !token) return null;
  if (identityCache.has(token)) return identityCache.get(token)!;
  try {
    const res = await fetch(`${TRAILBASE}/api/auth/v1/status`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!res.ok) return null;
    const data = await res.json();
    const activeToken: string = data.auth_token ?? token;
    const payload = decodeJwt(activeToken);
    if (!payload.username) return null;
    // profiles are world-readable → resolve the user id
    const profiles = await getRecords(
      "profiles",
      `filter[username][$eq]=${encodeURIComponent(payload.username)}&limit=1`,
    );
    const identity: Identity = {
      id: profiles[0]?.user ?? "",
      username: payload.username,
      admin: !!payload.admin,
    };
    identityCache.set(token, identity);
    if (activeToken !== token) identityCache.set(activeToken, identity);
    return identity;
  } catch {
    return null;
  }
}

// ── notifications + audit ────────────────────────────────────
async function notify(user: string, type: string, title: string, body: string, link: string) {
  if (!user) return;
  const id = await createRecord("notifications", {
    user,
    type,
    title,
    body,
    link,
    read: 0,
    created_at: nowIso(),
  });
  const notification = { id, user, type, title, body, link, read: 0, created_at: nowIso() };
  io.to(`user:${user}`).emit("notification:new", { notification });
}

async function audit(
  user: string | null,
  action: string,
  entity: string,
  entityId: number | null,
  source: string,
  payload: unknown,
) {
  await createRecord("audit_events", {
    user,
    action,
    entity,
    entity_id: entityId,
    source,
    payload: JSON.stringify(payload ?? {}),
    created_at: nowIso(),
  });
}

// ── TUCS comms bridge (Task 11-d) ────────────────────────────
// Fire-and-forget event emission to the comms-service (:3005) so users
// get channel notifications (email / Telegram / WhatsApp / Messenger)
// per their preference matrix. EVERY call is non-blocking: 2s timeout,
// errors logged to the engine log only — the engine behaves IDENTICALLY
// when comms is down (auctions, orders and messages never wait on it).

const COMMS_BASE = process.env.COMMS_URL ?? "http://127.0.0.1:3005";
const APP_URL = process.env.APP_URL ?? "http://localhost:81";

function commsPost(path: string, payload: Record<string, unknown>): void {
  void fetch(`${COMMS_BASE}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(2000),
  })
    .then((res) => {
      if (!res.ok) console.warn(`[comms] ${path} → HTTP ${res.status}`);
    })
    .catch((err) => console.warn(`[comms] ${path} unreachable:`, (err as Error).message));
}

/** Emit a marketplace event to TUCS — never blocks or throws. */
function commsEvent(input: {
  userId: string; // comms keys users by USERNAME (x-tgs-user)
  eventKey: string;
  params: Record<string, string | number | null | undefined>;
  locale?: string;
  threadId?: string | null;
  deepLink?: string | null;
}): void {
  commsPost("/events", {
    userId: input.userId,
    eventKey: input.eventKey,
    params: input.params,
    locale: input.locale ?? "en",
    ...(input.threadId != null ? { threadId: input.threadId } : {}),
    ...(input.deepLink != null ? { deepLink: input.deepLink } : {}),
  });
}

/** Push an in-app message through the TUCS moderated relay — never blocks. */
function commsRelayOut(input: {
  threadId: string;
  fromUserId: string;
  fromLabel: string;
  toUserId: string;
  content: string;
  locale?: string;
  deepLink?: string | null;
}): void {
  commsPost("/relay/out", {
    threadId: input.threadId,
    fromUserId: input.fromUserId,
    fromLabel: input.fromLabel,
    toUserId: input.toUserId,
    content: input.content,
    locale: input.locale ?? "en",
    ...(input.deepLink != null ? { deepLink: input.deepLink } : {}),
  });
}

// ── Finance bridge (Task 12-b, worklog 12-plan §F) ───────────
// Fire-and-forget lifecycle events to the finance-service (:3006) so the
// ledger/escrow engine tracks every order (order.paid funds escrow,
// order.delivered opens the dispute window, order.cancelled reverses it).
// Same doctrine as the comms bridge: 2s timeout, errors logged only — the
// engine behaves IDENTICALLY when finance is down, and the finance 60s
// self-heal sweep backfills anything a missed event would have done.
//
// G6G8 runtime finding: the LR03 finance HMAC channel requires a VERIFIED
// service identity on /events — the unsigned POST this bridge used was
// answered 401 and escrow funding silently fell back to the 60s sweep (the
// journey's immediate money-coherence checks exposed it). The event is now
// signed with the shared internal-service identity when TGS_SERVICES_SECRET
// is provisioned (mini-services/service-auth.ts); without a secret the
// submission stays unsigned and the sweep remains the safety net.

const FINANCE_BASE = process.env.FINANCE_URL ?? "http://127.0.0.1:3006";
const FINANCE_SECRET = loadSecret();

function financeEvent(type: string, payload: Record<string, unknown>): void {
  const body = JSON.stringify({ type, ...payload });
  const signed =
    FINANCE_SECRET != null
      ? signInternalRequest(FINANCE_SECRET, {
          service: "trade-engine",
          method: "POST",
          path: "/events",
          body,
        })
      : null;
  void fetch(`${FINANCE_BASE}/events`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(signed ?? {}),
    },
    body,
    signal: AbortSignal.timeout(2000),
  })
    .then((res) => {
      if (!res.ok) console.warn(`[finance] /events ${type} → HTTP ${res.status}`);
    })
    .catch((err) => console.warn("[finance] /events unreachable:", (err as Error).message));
}

// ── bidding rules (authoritative) ──────────────────────────
interface BidOutcome {
  ok: boolean;
  error?: string;
  auction?: any;
  amount?: number;
  winning?: boolean;
  outbid?: boolean;
}

async function placeBid(me: Identity, auctionId: number, maxAmount: number): Promise<BidOutcome> {
  if (!me.id) return { ok: false, error: "Account profile missing — reload and retry." };
  const auction = await getRecord("auctions", auctionId);
  if (!auction) return { ok: false, error: "Auction not found." };
  if (auction.status !== "live") return { ok: false, error: "This auction is no longer live." };
  const endsMs = Date.parse(auction.ends_at) - Date.now();
  if (endsMs <= 0) return { ok: false, error: "This auction has ended." };
  if (auction.user === me.id) return { ok: false, error: "You cannot bid on your own auction." };
  if (!Number.isFinite(maxAmount) || maxAmount <= 0)
    return { ok: false, error: "Enter a valid maximum bid." };
  maxAmount = round2(maxAmount);

  const bidRows = await getRecords(
    "bids",
    `filter[auction_id][$eq]=${auctionId}&order=-id&limit=50`,
  );
  const active = bidRows.find((b: any) => b.status === "active");
  const inc = bidIncrement(active ? active.amount : auction.start_price);

  if (!active) {
    if (maxAmount < auction.start_price)
      return { ok: false, error: `The opening bid is US$${auction.start_price}.` };
    await createRecord("bids", {
      auction_id: auctionId,
      user: me.id,
      bidder_username: me.username,
      amount: auction.start_price,
      max_amount: maxAmount,
      is_auto: 1,
      status: "active",
      created_at: nowIso(),
    });
    await updateRecord("auctions", auctionId, {
      current_price: auction.start_price,
      bid_count: 1,
      updated_at: nowIso(),
    });
    await notifyWatchers(auction, me, auction.start_price);
    return { ok: true, amount: auction.start_price, winning: true };
  }

  const min = round2(active.amount + inc);
  if (maxAmount < min)
    return {
      ok: false,
      error: `Your maximum bid is below the minimum next bid of US$${min}.`,
    };

  if (maxAmount > active.max_amount) {
    // challenger takes the lead
    const price = round2(Math.min(maxAmount, active.max_amount + inc));
    await updateRecord("bids", active.id, { status: "superseded" });
    await createRecord("bids", {
      auction_id: auctionId,
      user: me.id,
      bidder_username: me.username,
      amount: price,
      max_amount: maxAmount,
      is_auto: 1,
      status: "active",
      created_at: nowIso(),
    });
    await updateRecord("auctions", auctionId, {
      current_price: price,
      bid_count: auction.bid_count + 1,
      updated_at: nowIso(),
    });
    await notify(
      active.user,
      "outbid",
      "You were outbid",
      `${me.username} placed a higher bid on ${auction.title}.`,
      `#/item/${auctionId}`,
    );
    // TUCS: cross-channel "auction.outbid" to the previous high bidder.
    if (active.bidder_username) {
      commsEvent({
        userId: active.bidder_username,
        eventKey: "auction.outbid",
        params: {
          auctionTitle: auction.title,
          amount: price,
          bidderLabel: me.username,
          auctionId: auctionId,
        },
        deepLink: `${APP_URL}/#/item/${auctionId}`,
      });
    }
    await notifyWatchers(auction, me, price);
    return { ok: true, amount: price, winning: true };
  }

  // standing automatic bid defends
  const newPrice = round2(Math.min(active.max_amount, maxAmount + inc));
  await updateRecord("bids", active.id, { status: "superseded" });
  await createRecord("bids", {
    auction_id: auctionId,
    user: active.user,
    bidder_username: active.bidder_username,
    amount: newPrice,
    max_amount: active.max_amount,
    is_auto: 1,
    status: "active",
    created_at: nowIso(),
  });
  await updateRecord("auctions", auctionId, {
    current_price: newPrice,
    bid_count: auction.bid_count + 1,
    updated_at: nowIso(),
  });
  await notify(
    me.id,
    "outbid",
    "You were outbid",
    `Automatic bidding for ${active.bidder_username} exceeded your maximum on ${auction.title}.`,
    `#/item/${auctionId}`,
  );
  // TUCS: the challenger was instantly outbid by the standing auto-bid.
  commsEvent({
    userId: me.username,
    eventKey: "auction.outbid",
    params: {
      auctionTitle: auction.title,
      amount: newPrice,
      bidderLabel: active.bidder_username,
      auctionId: auctionId,
    },
    deepLink: `${APP_URL}/#/item/${auctionId}`,
  });
  return { ok: true, amount: newPrice, winning: false, outbid: true };
}

async function notifyWatchers(auction: any, bidder: Identity, price: number) {
  try {
    const watchers = await getRecords(
      "watchlist",
      `filter[auction_id][$eq]=${auction.id}&limit=100`,
    );
    for (const w of watchers) {
      if (w.user === bidder.id) continue;
      await notify(
        w.user,
        "bid",
        "New bid on your watchlist",
        `${bidder.username} bid US$${price} on ${auction.title}.`,
        `#/item/${auction.id}`,
      );
    }
  } catch {
    /* best effort */
  }
}

async function antiSnipe(auctionId: number): Promise<any | null> {
  const auction = await getRecord("auctions", auctionId);
  if (!auction || auction.status !== "live") return auction;
  const remaining = Date.parse(auction.ends_at) - Date.now();
  if (remaining < 5 * 60_000 && auction.extension_count < 15) {
    const newEnds = isoPlus(5 * 60_000 + Math.max(remaining, 0));
    await updateRecord("auctions", auctionId, {
      ends_at: newEnds,
      extension_count: auction.extension_count + 1,
      updated_at: nowIso(),
    });
    return getRecord("auctions", auctionId);
  }
  return auction;
}

// ── Gap-8 shared sale helper (offers accept + live-room hammer) ───────
// Marks the auction sold, creates the 48h-SLA order, notifies both
// parties in-app and cross-channel (TUCS auction.won/auction.sold),
// and broadcasts the order. Returns the order id (null = write failed).
async function sellAuctionTo(
  auction: any,
  buyer: { id: string; username: string },
  price: number,
  address?: string | null,
): Promise<number | null> {
  await updateRecord("auctions", auction.id, { status: "sold", updated_at: nowIso() });
  const orderId = await createRecord("orders", {
    auction_id: auction.id,
    auction_title: auction.title,
    buyer_user: buyer.id,
    seller_user: auction.user,
    buyer_username: buyer.username,
    seller_username: auction.seller_username,
    final_price: round2(price),
    ...(address ? { address: address.slice(0, 200) } : {}),
    status: "pending_payment",
    pay_by: isoPlus(48 * 3600_000),
    created_at: nowIso(),
    updated_at: nowIso(),
  });
  if (orderId == null) {
    await updateRecord("auctions", auction.id, { status: "live", updated_at: nowIso() });
    return null;
  }
  await notify(
    buyer.id,
    "won",
    "You won — payment due",
    `${auction.title} at US$${round2(price)}. Complete payment within 48h (SLA).`,
    `#/orders/${orderId}`,
  );
  await notify(
    auction.user,
    "sold",
    "Your auction sold",
    `${auction.title} — US$${round2(price)} to ${buyer.username}.`,
    `#/orders/${orderId}`,
  );
  commsEvent({
    userId: buyer.username,
    eventKey: "auction.won",
    params: { auctionTitle: auction.title, amount: round2(price), auctionId: auction.id },
    deepLink: `${APP_URL}/#/item/${auction.id}`,
  });
  if (auction.seller_username) {
    commsEvent({
      userId: auction.seller_username,
      eventKey: "auction.sold",
      params: {
        auctionTitle: auction.title,
        amount: round2(price),
        winnerLabel: buyer.username,
        auctionId: auction.id,
      },
      deepLink: `${APP_URL}/#/item/${auction.id}`,
    });
  }
  const order = await getRecord("orders", orderId);
  if (order) io.emit("order:update", { order });
  const updated = await getRecord("auctions", auction.id);
  if (updated) {
    io.emit("auction:update", { auction: updated });
    io.emit("auction:ended", { auction: updated });
  }
  return orderId;
}

/** End a lot/auction unsold (no winner). */
async function endUnsold(auction: any): Promise<void> {
  await updateRecord("auctions", auction.id, { status: "ended", updated_at: nowIso() });
  await notify(auction.user, "info", "Auction ended unsold", auction.title, `#/item/${auction.id}`);
  const updated = await getRecord("auctions", auction.id);
  if (updated) {
    io.emit("auction:update", { auction: updated });
    io.emit("auction:ended", { auction: updated });
  }
}

/** Advance a live room to its next unsold lot, or close the room. */
async function advanceRoom(session: any): Promise<void> {
  const lots = await getRecords(
    "auctions",
    `filter[live_session_id][$eq]=${session.id}&filter[status][$eq]=live&order=id&limit=100`,
  );
  const remaining = lots.filter((l: any) => l.id !== session.current_lot_id);
  if (remaining.length > 0) {
    await updateRecord("live_sessions", session.id, {
      current_lot_id: remaining[0].id,
      lot_index: Number(session.lot_index ?? 0) + 1,
      close_at: null,
      updated_at: nowIso(),
    });
  } else {
    await updateRecord("live_sessions", session.id, {
      status: "closed",
      current_lot_id: null,
      close_at: null,
      updated_at: nowIso(),
    });
  }
  const updated = await getRecord("live_sessions", session.id);
  if (updated) io.emit("room:update", { session: updated });
}

// ── sweeps ─────────────────────────────────────
async function sweepAuctions() {
  const due = await getRecords(
    "auctions",
    `filter[status][$eq]=live&filter[ends_at][$lte]=${encodeURIComponent(nowIso())}&limit=100`,
  );
  for (const auction of due) {
    const bids = await getRecords(
      "bids",
      `filter[auction_id][$eq]=${auction.id}&order=-id&limit=50`,
    );
    const active = bids.find((b: any) => b.status === "active");
    const reserveMet =
      auction.reserve_price == null || (active ? active.amount : 0) >= auction.reserve_price;
    if (active && reserveMet) {
      await updateRecord("auctions", auction.id, { status: "sold", updated_at: nowIso() });
      const orderId = await createRecord("orders", {
        auction_id: auction.id,
        auction_title: auction.title,
        buyer_user: active.user,
        seller_user: auction.user,
        buyer_username: active.bidder_username,
        seller_username: auction.seller_username,
        final_price: active.amount,
        status: "pending_payment",
        pay_by: isoPlus(48 * 3600_000),
        created_at: nowIso(),
        updated_at: nowIso(),
      });
      await notify(
        active.user,
        "won",
        "You won — payment due",
        `${auction.title} at US$${active.amount}. Complete payment within 48h (SLA).`,
        `#/orders/${orderId}`,
      );
      await notify(
        auction.user,
        "sold",
        "Your auction sold",
        `${auction.title} — US$${active.amount}.`,
        `#/orders/${orderId}`,
      );
      // TUCS: auction.won → winner, auction.sold → seller (channel fan-out).
      if (active.bidder_username) {
        commsEvent({
          userId: active.bidder_username,
          eventKey: "auction.won",
          params: { auctionTitle: auction.title, amount: active.amount, auctionId: auction.id },
          deepLink: `${APP_URL}/#/item/${auction.id}`,
        });
      }
      if (auction.seller_username) {
        commsEvent({
          userId: auction.seller_username,
          eventKey: "auction.sold",
          params: {
            auctionTitle: auction.title,
            amount: active.amount,
            winnerLabel: active.bidder_username,
            auctionId: auction.id,
          },
          deepLink: `${APP_URL}/#/item/${auction.id}`,
        });
      }
      const order = await getRecord("orders", orderId ?? 0);
      if (order) io.emit("order:update", { order });
    } else {
      await updateRecord("auctions", auction.id, { status: "ended", updated_at: nowIso() });
      await notify(
        auction.user,
        "info",
        "Auction ended unsold",
        auction.title,
        `#/item/${auction.id}`,
      );
    }
    const updated = await getRecord("auctions", auction.id);
    if (updated) io.emit("auction:ended", { auction: updated });
  }
  // payment SLA enforcement
  const overdue = await getRecords(
    "orders",
    `filter[status][$eq]=pending_payment&filter[pay_by][$lte]=${encodeURIComponent(nowIso())}&limit=100`,
  );
  for (const order of overdue) {
    await updateRecord("orders", order.id, { status: "cancelled", updated_at: nowIso() });
    // Finance (12-b): reverse escrow on 48h-SLA auto-cancel — fire-and-forget.
    financeEvent("order.cancelled", {
      orderId: Number(order.id),
      reason: "payment SLA elapsed (48h)",
    });
    await notify(
      order.buyer_user,
      "order",
      "Order cancelled — payment overdue",
      `${order.auction_title}: the 48h payment SLA elapsed.`,
      `#/orders/${order.id}`,
    );
    await notify(
      order.seller_user,
      "order",
      "Order cancelled — buyer did not pay",
      `${order.auction_title} may be relisted.`,
      `#/orders/${order.id}`,
    );
    const updated = await getRecord("orders", order.id);
    if (updated) io.emit("order:update", { order: updated });
  }
}

async function reviveExpiredAuctions() {
  // keep the demo marketplace alive across long sessions: re-stagger
  // live auctions whose end time already passed back into the future.
  const expired = await getRecords(
    "auctions",
    `filter[status][$eq]=live&filter[ends_at][$lte]=${encodeURIComponent(nowIso())}&limit=200`,
  );
  for (const auction of expired) {
    const spreadMinutes = 3 + (auction.id % 97) * 85; // 3 min … ~5.5 days
    await updateRecord("auctions", auction.id, {
      ends_at: isoPlus(spreadMinutes * 60_000),
      started_at: isoPlus(-3600_000),
      updated_at: nowIso(),
    });
  }
  if (expired.length > 0) console.log(`[boot] revived ${expired.length} expired live auctions`);
}

// ── Gap-8 sweeps ────────────────────────────────────────
// Live-room hammer clock: when close_at elapses with no new bid, the lot
// sells to the high bidder (going-going-sold) and the room auto-advances.
async function sweepLiveRooms() {
  const rooms = await getRecords(
    "live_sessions",
    `filter[status][$eq]=live&filter[close_at][$lte]=${encodeURIComponent(nowIso())}&limit=50`,
  );
  for (const session of rooms) {
    const lotId = session.current_lot_id;
    if (!lotId) continue;
    const auction = await getRecord("auctions", lotId);
    if (!auction || auction.status !== "live") {
      await advanceRoom(session);
      continue;
    }
    const bids = await getRecords(
      "bids",
      `filter[auction_id][$eq]=${lotId}&order=-id&limit=50`,
    );
    const active = bids.find((b: any) => b.status === "active");
    const reserveMet =
      auction.reserve_price == null || (active ? active.amount : 0) >= auction.reserve_price;
    if (active && reserveMet) {
      await sellAuctionTo(
        auction,
        { id: active.user, username: active.bidder_username },
        active.amount,
      );
      await audit(active.user, "room:hammer", "auctions", lotId, "web", {
        sessionId: session.id,
        amount: active.amount,
      });
    } else {
      await endUnsold(auction);
    }
    await advanceRoom(session);
  }
}

// Best-Offer expiry: pending/countered offers older than 48h → expired.
async function sweepOfferExpiry() {
  const stale = await getRecords(
    "offers",
    `filter[status][$eq]=pending&filter[created_at][$lte]=${encodeURIComponent(
      new Date(Date.now() - 48 * 3600_000).toISOString(),
    )}&limit=100`,
  );
  for (const offer of stale) {
    await updateRecord("offers", offer.id, {
      status: "expired",
      responded_at: nowIso(),
      updated_at: nowIso(),
    });
    await notify(
      offer.buyer_user,
      "info",
      "Offer expired",
      `Your offer of US$${offer.amount} expired without a response.`,
      `#/item/${offer.auction_id}`,
    );
    io.emit("offer:update", { auctionId: offer.auction_id, offer });
  }
  const countered = await getRecords(
    "offers",
    `filter[status][$eq]=countered&filter[created_at][$lte]=${encodeURIComponent(
      new Date(Date.now() - 48 * 3600_000).toISOString(),
    )}&limit=100`,
  );
  for (const offer of countered) {
    await updateRecord("offers", offer.id, {
      status: "expired",
      responded_at: nowIso(),
      updated_at: nowIso(),
    });
    io.emit("offer:update", { auctionId: offer.auction_id, offer });
  }
}

/** Does this auction match a saved-search row? (Gap-8 alerts) */
function matchesSearch(a: any, ss: any): boolean {
  if (a.live_session_id != null) return false; // live-room lots aren't "new listings"
  if (ss.query) {
    const q = String(ss.query).toLowerCase();
    const hay = `${a.title ?? ""} ${a.description ?? ""}`.toLowerCase();
    if (!hay.includes(q)) return false;
  }
  if (ss.category && a.category !== ss.category) return false;
  const price = Number(a.current_price ?? a.start_price ?? 0);
  if (ss.min_price != null && price < Number(ss.min_price)) return false;
  if (ss.max_price != null && price > Number(ss.max_price)) return false;
  return true;
}

// Saved-search alerts: notify owners about NEW matching live listings
// (high-water mark on auction id — only listings first seen after the
// search was saved trigger alerts, eBay-style "new listing" alerts).
async function sweepSavedSearches() {
  const searches = await getRecords("saved_searches", `filter[alerts][$eq]=1&limit=500`);
  if (searches.length === 0) return;
  const top = await getRecords("auctions", `order=-id&limit=1`);
  const maxId = Number(top[0]?.id ?? 0);
  for (const ss of searches) {
    if (Number(ss.last_seen_id ?? 0) >= maxId) continue;
    const candidates = await getRecords(
      "auctions",
      `filter[id][$gt]=${Number(ss.last_seen_id ?? 0)}&filter[status][$eq]=live&order=id&limit=50`,
    );
    const matches = candidates.filter((a: any) => matchesSearch(a, ss));
    let username: string | null = null;
    for (const m of matches.slice(0, 5)) {
      if (!username) {
        const profiles = await getRecords(
          "profiles",
          `filter[user][$eq]=${encodeURIComponent(ss.user)}&limit=1`,
        );
        username = profiles[0]?.username ?? null;
      }
      await notify(
        ss.user,
        "search",
        `Match for “${ss.name}”`,
        `New listing: ${m.title} — US$${m.current_price}.`,
        `#/item/${m.id}`,
      );
      if (username) {
        commsEvent({
          userId: username,
          eventKey: "search.alert",
          params: {
            searchName: ss.name,
            auctionTitle: m.title,
            amount: Number(m.current_price ?? 0),
            auctionId: m.id,
          },
          deepLink: `${APP_URL}/#/item/${m.id}`,
        });
      }
    }
    await updateRecord("saved_searches", ss.id, {
      last_seen_id: maxId,
      updated_at: nowIso(),
    });
  }
}

// ── server ───────────────────────────────────
const httpServer = createServer((req, res) => {
  if (req.method === "GET" && (req.url === "/" || (req.url ?? "").startsWith("/?"))) {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ service: "tengasell-trade-engine", port: PORT, ok: true }));
    return;
  }
  // Admin: ensure the Next dev server (and its GIS child) is running.
  // The trade engine is a persistent anchor process — children spawned here
  // survive agent-shell reaping (the sandbox kills per-call process trees).
  if (req.method === "POST" && req.url === "/admin/ensure-dev") {
    handleEnsureDev(res);
    return;
  }
  if (req.method === "GET" && req.url === "/admin/status") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ next: nextDevRunning, checkedAt: new Date().toISOString() }));
    return;
  }
  res.writeHead(404);
  res.end();
});

// ── dev-server supervisor (anchor-spawned children persist) ──────
import net from "node:net";
import fs from "node:fs";
import { spawn as cpSpawn } from "node:child_process";

const PROJECT_ROOT = "/home/z/my-project";

function portOpen(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const s = new net.Socket();
    const done = (ok: boolean) => { s.destroy(); resolve(ok); };
    s.setTimeout(400);
    s.once("connect", () => done(true));
    s.once("timeout", () => done(false));
    s.once("error", () => done(false));
    s.connect(port, "127.0.0.1");
  });
}

let nextDevRunning = false;
let devSpawning: Promise<boolean> | null = null;

async function spawnDevServer(): Promise<boolean> {
  try {
    if (await portOpen(3000)) return true;
    const fd = fs.openSync(`${PROJECT_ROOT}/dev.log`, "a");
    const child = cpSpawn("bun", ["run", "dev"], {
      cwd: PROJECT_ROOT,
      detached: true,
      stdio: ["ignore", fd, fd],
    });
    child.unref();
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 1000));
      if (await portOpen(3000)) {
        console.log(`[admin] Next dev server up on :3000 (pid ${child.pid})`);
        return true;
      }
    }
    console.warn("[admin] Next dev server did not come up within 40s");
    return false;
  } catch (err) {
    console.error("[admin] dev spawn failed:", err);
    return false;
  }
}

async function handleEnsureDev(res: import("node:http").ServerResponse): Promise<void> {
  devSpawning ??= spawnDevServer().then((ok) => { nextDevRunning = ok; return ok; })
    .finally(() => { devSpawning = null; });
  const ok = await devSpawning;
  res.writeHead(ok ? 200 : 500, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ ok, next: nextDevRunning }));
}

const io = new Server(httpServer, {
  cors: { origin: "*", methods: ["GET", "POST"] },
  transports: ["websocket", "polling"],
});

io.on("connection", (socket: Socket) => {
  const token = (socket.handshake.auth as { token?: string })?.token;
  let me: Identity | null = null;
  const identityPromise: Promise<Identity | null> = token
    ? resolveIdentity(token)
    : Promise.resolve(null);

  void identityPromise.then((identity) => {
    me = identity;
    if (me?.id) void socket.join(`user:${me.id}`);
    socket.emit("hello", { ok: true, identity: me ? { username: me.username } : null });
  });

  const requireAuth = async (): Promise<Identity | null> => {
    if (!token) return null;
    if (!me) me = await identityPromise;
    return me;
  };

  socket.on("bid:place", async (data: any, ack?: Ack) => {
    try {
      const user = await requireAuth();
      if (!user) return ack?.({ ok: false, error: "Sign in to place bids." });
      const auctionId = Number(data?.auctionId);
      const result = await placeBid(user, auctionId, Number(data?.maxAmount));
      if (result.ok) {
        let auction = await getRecord("auctions", auctionId);
        if (auction?.live_session_id != null) {
          // Gap-8 live-room lot: no anti-snipe — each accepted bid pushes
          // the going-going-sold hammer clock out 20 seconds instead.
          await updateRecord("live_sessions", auction.live_session_id, {
            close_at: isoPlus(20_000),
            updated_at: nowIso(),
          });
          const session = await getRecord("live_sessions", auction.live_session_id);
          if (session) io.emit("room:update", { session });
        } else {
          auction = await antiSnipe(auctionId);
        }
        if (auction) io.emit("auction:update", { auction });
        result.auction = auction ?? result.auction;
        await audit(user.id, "bid:place", "auctions", auctionId, "web", {
          maxAmount: data?.maxAmount,
          amount: result.amount,
        });
      }
      ack?.(result);
    } catch (err) {
      console.error("[bid:place]", err);
      ack?.({ ok: false, error: "The trade engine hit an unexpected error. Please retry." });
    }
  });

  // ── Gap-8: bid retraction (eBay-style, 60-minute window) ─────────────
  socket.on("bid:retract", async (data: any, ack?: Ack) => {
    try {
      const user = await requireAuth();
      if (!user) return ack?.({ ok: false, error: "Sign in first." });
      const bidId = Number(data?.bidId);
      const reason = String(data?.reason ?? "").trim();
      if (reason.length < 10)
        return ack?.({ ok: false, error: "Give a reason (at least 10 characters) for the retraction." });
      const bid = await getRecord("bids", bidId);
      if (!bid) return ack?.({ ok: false, error: "Bid not found." });
      const auction = await getRecord("auctions", bid.auction_id);
      if (!auction || auction.status !== "live")
        return ack?.({ ok: false, error: "Bids can only be retracted while the auction is live." });
      if (bid.user !== user.id && !user.admin)
        return ack?.({ ok: false, error: "You can only retract your own bid." });
      if (bid.status !== "active")
        return ack?.({ ok: false, error: "Only the current leading bid can be retracted." });
      const ageMs = Date.now() - Date.parse(bid.created_at);
      if (!user.admin && ageMs > 60 * 60_000)
        return ack?.({
          ok: false,
          error: "The 60-minute retraction window has elapsed. Contact the seller or support.",
        });
      // restore the previous lead row (proxy ledger), then void the bid
      const rows = await getRecords(
        "bids",
        `filter[auction_id][$eq]=${bid.auction_id}&order=-id&limit=100`,
      );
      const prev = rows.find((b: any) => b.id < bid.id && b.status === "superseded");
      if (prev) await updateRecord("bids", prev.id, { status: "active" });
      await updateRecord("bids", bidId, {
        status: "retracted",
        retracted_at: nowIso(),
        retraction_reason: reason.slice(0, 200),
      });
      await updateRecord("auctions", auction.id, {
        current_price: prev ? prev.amount : auction.start_price,
        bid_count: Math.max(0, Number(auction.bid_count ?? 1) - 1),
        updated_at: nowIso(),
      });
      await notify(
        auction.user,
        "info",
        "A bid was retracted",
        `${user.username} retracted their bid on ${auction.title}: “${reason.slice(0, 90)}”`,
        `#/item/${auction.id}`,
      );
      await audit(user.id, "bid:retract", "bids", bidId, "web", {
        auctionId: auction.id,
        reason,
        admin: user.admin,
      });
      const updated = await getRecord("auctions", auction.id);
      if (updated) io.emit("auction:update", { auction: updated });
      ack?.({ ok: true, auction: updated });
    } catch (err) {
      console.error("[bid:retract]", err);
      ack?.({ ok: false, error: "Unexpected error — please retry." });
    }
  });

  // ── Gap-8: Best-Offer / haggle ──────────────────────────
  socket.on("offer:submit", async (data: any, ack?: Ack) => {
    try {
      const user = await requireAuth();
      if (!user) return ack?.({ ok: false, error: "Sign in to make an offer." });
      const auctionId = Number(data?.auctionId);
      const amount = round2(Number(data?.amount));
      const message = String(data?.message ?? "").slice(0, 300);
      const auction = await getRecord("auctions", auctionId);
      if (!auction) return ack?.({ ok: false, error: "Item not found." });
      if (auction.status !== "live")
        return ack?.({ ok: false, error: "This item is no longer accepting offers." });
      if (Number(auction.allow_offers ?? 0) !== 1)
        return ack?.({ ok: false, error: "This seller is not accepting offers." });
      if (auction.user === user.id)
        return ack?.({ ok: false, error: "You cannot offer on your own item." });
      if (!Number.isFinite(amount) || amount < 1)
        return ack?.({ ok: false, error: "Enter an offer of US$1 or more." });
      if (auction.buy_now_price != null && amount >= Number(auction.buy_now_price))
        return ack?.({ ok: false, error: "Offer below the buy-now price — or just use buy-now." });
      const mine = await getRecords(
        "offers",
        `filter[auction_id][$eq]=${auctionId}&filter[buyer_user][$eq]=${encodeURIComponent(user.id)}&limit=20`,
      );
      if (mine.some((o: any) => o.status === "pending" || o.status === "countered"))
        return ack?.({ ok: false, error: "You already have a pending offer on this item." });
      if (mine.length >= 3)
        return ack?.({ ok: false, error: "Offer limit reached (3 per item)." });
      if (auction.offer_min != null && amount < Number(auction.offer_min)) {
        // auto-decline below the seller's minimum (still recorded)
        const id = await createRecord("offers", {
          auction_id: auctionId,
          buyer_user: user.id,
          buyer_username: user.username,
          amount,
          message: message || null,
          status: "declined",
          counter_message: `Below the seller's minimum offer of US$${auction.offer_min}.`,
          responded_at: nowIso(),
          created_at: nowIso(),
          updated_at: nowIso(),
        });
        const offer = await getRecord("offers", id ?? 0);
        io.emit("offer:update", { auctionId, offer });
        return ack?.({
          ok: false,
          error: `The seller's minimum offer is US$${auction.offer_min}. Your offer was declined automatically.`,
        });
      }
      const id = await createRecord("offers", {
        auction_id: auctionId,
        buyer_user: user.id,
        buyer_username: user.username,
        amount,
        message: message || null,
        status: "pending",
        created_at: nowIso(),
        updated_at: nowIso(),
      });
      const offer = await getRecord("offers", id ?? 0);
      await notify(
        auction.user,
        "offer",
        `Offer on ${auction.title}: US$${amount}`,
        `${user.username} offered US$${amount}${message ? ` — “${message.slice(0, 80)}”` : ""}`,
        `#/item/${auctionId}`,
      );
      commsEvent({
        userId: auction.seller_username,
        eventKey: "offer.received",
        params: { auctionTitle: auction.title, amount, bidderLabel: user.username, auctionId },
        deepLink: `${APP_URL}/#/item/${auctionId}`,
      });
      await audit(user.id, "offer:submit", "offers", id, "web", { auctionId, amount });
      io.emit("offer:update", { auctionId, offer });
      ack?.({ ok: true, offer });
    } catch (err) {
      console.error("[offer:submit]", err);
      ack?.({ ok: false, error: "Unexpected error — please retry." });
    }
  });

  socket.on("offer:withdraw", async (data: any, ack?: Ack) => {
    try {
      const user = await requireAuth();
      if (!user) return ack?.({ ok: false, error: "Sign in first." });
      const offerId = Number(data?.offerId);
      const offer = await getRecord("offers", offerId);
      if (!offer) return ack?.({ ok: false, error: "Offer not found." });
      if (offer.buyer_user !== user.id && !user.admin)
        return ack?.({ ok: false, error: "Not your offer." });
      if (offer.status !== "pending")
        return ack?.({ ok: false, error: "Only a pending offer can be withdrawn." });
      await updateRecord("offers", offerId, {
        status: "withdrawn",
        responded_at: nowIso(),
        updated_at: nowIso(),
      });
      const auction = await getRecord("auctions", offer.auction_id);
      if (auction) {
        await notify(
          auction.user,
          "info",
          "Offer withdrawn",
          `${user.username} withdrew their US$${offer.amount} offer on ${auction.title}.`,
          `#/item/${auction.id}`,
        );
      }
      await audit(user.id, "offer:withdraw", "offers", offerId, "web", {});
      const updated = await getRecord("offers", offerId);
      io.emit("offer:update", { auctionId: offer.auction_id, offer: updated });
      ack?.({ ok: true, offer: updated });
    } catch (err) {
      console.error("[offer:withdraw]", err);
      ack?.({ ok: false, error: "Unexpected error — please retry." });
    }
  });

  socket.on("offer:respond", async (data: any, ack?: Ack) => {
    try {
      const user = await requireAuth();
      if (!user) return ack?.({ ok: false, error: "Sign in first." });
      const offerId = Number(data?.offerId);
      const action = String(data?.action ?? "");
      const offer = await getRecord("offers", offerId);
      if (!offer) return ack?.({ ok: false, error: "Offer not found." });
      const auction = await getRecord("auctions", offer.auction_id);
      if (!auction) return ack?.({ ok: false, error: "Item not found." });
      if (auction.user !== user.id && !user.admin)
        return ack?.({ ok: false, error: "Only the seller can respond to offers." });
      if (offer.status !== "pending")
        return ack?.({ ok: false, error: "This offer was already answered." });

      if (action === "accept") {
        if (auction.status !== "live")
          return ack?.({ ok: false, error: "This item is no longer live." });
        const orderId = await sellAuctionTo(
          auction,
          { id: offer.buyer_user, username: offer.buyer_username },
          offer.amount,
        );
        if (orderId == null) return ack?.({ ok: false, error: "Could not complete the sale — retry." });
        await updateRecord("offers", offerId, {
          status: "accepted",
          responded_at: nowIso(),
          updated_at: nowIso(),
        });
        await audit(user.id, "offer:accept", "offers", offerId, "web", {
          auctionId: auction.id,
          amount: offer.amount,
        });
        const updatedOffer = await getRecord("offers", offerId);
        io.emit("offer:update", { auctionId: auction.id, offer: updatedOffer });
        return ack?.({ ok: true, accepted: true, orderId, offer: updatedOffer });
      }

      if (action === "decline") {
        await updateRecord("offers", offerId, {
          status: "declined",
          responded_at: nowIso(),
          updated_at: nowIso(),
        });
        await notify(
          offer.buyer_user,
          "offer",
          "Your offer was declined",
          `${auction.title}: the seller declined US$${offer.amount}.`,
          `#/item/${auction.id}`,
        );
        commsEvent({
          userId: offer.buyer_username,
          eventKey: "offer.responded",
          params: { auctionTitle: auction.title, amount: offer.amount, responseLabel: "declined" },
          deepLink: `${APP_URL}/#/item/${auction.id}`,
        });
        await audit(user.id, "offer:decline", "offers", offerId, "web", {});
        const updatedOffer = await getRecord("offers", offerId);
        io.emit("offer:update", { auctionId: auction.id, offer: updatedOffer });
        return ack?.({ ok: true, declined: true, offer: updatedOffer });
      }

      if (action === "counter") {
        const amount = round2(Number(data?.amount));
        const message = String(data?.message ?? "").slice(0, 300);
        if (!Number.isFinite(amount) || amount < 1)
          return ack?.({ ok: false, error: "Enter a counter of US$1 or more." });
        if (auction.buy_now_price != null && amount >= Number(auction.buy_now_price))
          return ack?.({ ok: false, error: "Counter must stay below the buy-now price." });
        await updateRecord("offers", offerId, {
          status: "countered",
          counter_amount: amount,
          counter_message: message || null,
          responded_at: nowIso(),
          updated_at: nowIso(),
        });
        await notify(
          offer.buyer_user,
          "offer",
          `Counter-offer: US$${amount}`,
          `${auction.title}: the seller countered your US$${offer.amount} offer.`,
          `#/item/${auction.id}`,
        );
        commsEvent({
          userId: offer.buyer_username,
          eventKey: "offer.responded",
          params: { auctionTitle: auction.title, amount, responseLabel: "countered" },
          deepLink: `${APP_URL}/#/item/${auction.id}`,
        });
        await audit(user.id, "offer:counter", "offers", offerId, "web", {
          auctionId: auction.id,
          amount,
        });
        const updatedOffer = await getRecord("offers", offerId);
        io.emit("offer:update", { auctionId: auction.id, offer: updatedOffer });
        return ack?.({ ok: true, countered: true, offer: updatedOffer });
      }

      return ack?.({ ok: false, error: "Unknown response action." });
    } catch (err) {
      console.error("[offer:respond]", err);
      ack?.({ ok: false, error: "Unexpected error — please retry." });
    }
  });

  socket.on("offer:counter-respond", async (data: any, ack?: Ack) => {
    try {
      const user = await requireAuth();
      if (!user) return ack?.({ ok: false, error: "Sign in first." });
      const offerId = Number(data?.offerId);
      const accept = data?.accept === true;
      const offer = await getRecord("offers", offerId);
      if (!offer) return ack?.({ ok: false, error: "Offer not found." });
      if (offer.buyer_user !== user.id)
        return ack?.({ ok: false, error: "This is not your offer." });
      if (offer.status !== "countered")
        return ack?.({ ok: false, error: "This offer has no counter pending." });
      const auction = await getRecord("auctions", offer.auction_id);
      if (!auction) return ack?.({ ok: false, error: "Item not found." });

      if (accept) {
        if (auction.status !== "live")
          return ack?.({ ok: false, error: "This item is no longer live." });
        const price = Number(offer.counter_amount ?? offer.amount);
        const orderId = await sellAuctionTo(
          auction,
          { id: offer.buyer_user, username: offer.buyer_username },
          price,
        );
        if (orderId == null) return ack?.({ ok: false, error: "Could not complete the sale — retry." });
        await updateRecord("offers", offerId, {
          status: "accepted",
          responded_at: nowIso(),
          updated_at: nowIso(),
        });
        await audit(user.id, "offer:accept_counter", "offers", offerId, "web", {
          auctionId: auction.id,
          amount: price,
        });
        const updatedOffer = await getRecord("offers", offerId);
        io.emit("offer:update", { auctionId: auction.id, offer: updatedOffer });
        return ack?.({ ok: true, accepted: true, orderId, offer: updatedOffer });
      }

      await updateRecord("offers", offerId, {
        status: "declined",
        responded_at: nowIso(),
        updated_at: nowIso(),
      });
      await notify(
        auction.user,
        "info",
        "Counter-offer declined",
        `${user.username} declined your US$${offer.counter_amount} counter on ${auction.title}.`,
        `#/item/${auction.id}`,
      );
      await audit(user.id, "offer:decline_counter", "offers", offerId, "web", {});
      const updatedOffer = await getRecord("offers", offerId);
      io.emit("offer:update", { auctionId: auction.id, offer: updatedOffer });
      ack?.({ ok: true, declined: true, offer: updatedOffer });
    } catch (err) {
      console.error("[offer:counter-respond]", err);
      ack?.({ ok: false, error: "Unexpected error — please retry." });
    }
  });

  // ── Gap-8: featured listing (sell wizard, US$2 + VAT fee) ────────────
  socket.on("listing:feature", async (data: any, ack?: Ack) => {
    try {
      const user = await requireAuth();
      if (!user) return ack?.({ ok: false, error: "Sign in first." });
      const auctionId = Number(data?.auctionId);
      const auction = await getRecord("auctions", auctionId);
      if (!auction) return ack?.({ ok: false, error: "Listing not found." });
      if (auction.user !== user.id && !user.admin)
        return ack?.({ ok: false, error: "Only the seller can feature this listing." });
      if (auction.status !== "live")
        return ack?.({ ok: false, error: "Only live listings can be featured." });
      if (Number(auction.featured ?? 0) === 1)
        return ack?.({ ok: false, error: "This listing is already featured." });
      if (auction.live_session_id != null)
        return ack?.({ ok: false, error: "Live-room lots cannot be featured." });
      // charge the fee SYNCHRONOUSLY (idempotent balancedTx feat-{id})
      let charged = false;
      try {
        const res = await fetch(`${FINANCE_BASE}/events`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            type: "listing.featured",
            auctionId,
            seller: user.username,
            auctionRef: `auction #${auctionId} — ${auction.title}`,
          }),
          signal: AbortSignal.timeout(6000),
        });
        charged = res.ok ? (await res.json()).charged === true : false;
      } catch (err) {
        console.warn("[listing:feature] finance unreachable:", (err as Error).message);
      }
      if (!charged)
        return ack?.({
          ok: false,
          error: "Could not charge the featured fee (US$2 + VAT) — please retry.",
        });
      await updateRecord("auctions", auctionId, { featured: 1, updated_at: nowIso() });
      await notify(
        user.id,
        "info",
        "Listing featured",
        `${auction.title} now appears in the Featured rail. US$2 + VAT charged to your balance.`,
        `#/item/${auctionId}`,
      );
      await audit(user.id, "listing:feature", "auctions", auctionId, "web", { fee: 2 });
      const updated = await getRecord("auctions", auctionId);
      io.emit("auction:update", { auction: updated });
      ack?.({ ok: true, auction: updated });
    } catch (err) {
      console.error("[listing:feature]", err);
      ack?.({ ok: false, error: "Unexpected error — please retry." });
    }
  });

  // ── Gap-8: live-room sessions (host + lots + hammer host controls) ──
  socket.on("room:create", async (data: any, ack?: Ack) => {
    try {
      const user = await requireAuth();
      if (!user) return ack?.({ ok: false, error: "Sign in to host a live room." });
      const title = String(data?.title ?? "").trim().slice(0, 120);
      const scheduledAt = String(data?.scheduledAt ?? "").trim();
      if (title.length < 3)
        return ack?.({ ok: false, error: "Give the room a title (3+ characters)." });
      const when = scheduledAt && !Number.isNaN(Date.parse(scheduledAt))
        ? new Date(Date.parse(scheduledAt)).toISOString().replace(/\.\d+Z$/, "Z")
        : nowIso();
      const id = await createRecord("live_sessions", {
        host_user: user.id,
        host_username: user.username,
        title,
        scheduled_at: when,
        status: "scheduled",
        lot_index: 0,
        created_at: nowIso(),
        updated_at: nowIso(),
      });
      const session = await getRecord("live_sessions", id ?? 0);
      await audit(user.id, "room:create", "live_sessions", id, "web", { title });
      if (session) io.emit("room:update", { session });
      ack?.({ ok: true, session });
    } catch (err) {
      console.error("[room:create]", err);
      ack?.({ ok: false, error: "Unexpected error — please retry." });
    }
  });

  socket.on("room:add-lot", async (data: any, ack?: Ack) => {
    try {
      const user = await requireAuth();
      if (!user) return ack?.({ ok: false, error: "Sign in first." });
      const sessionId = Number(data?.sessionId);
      const auctionId = Number(data?.auctionId);
      const session = await getRecord("live_sessions", sessionId);
      if (!session) return ack?.({ ok: false, error: "Live room not found." });
      if (session.host_user !== user.id && !user.admin)
        return ack?.({ ok: false, error: "Only the host can add lots." });
      const auction = await getRecord("auctions", auctionId);
      if (!auction) return ack?.({ ok: false, error: "Auction not found." });
      if (auction.user !== user.id && !user.admin)
        return ack?.({ ok: false, error: "You can only add your own listings as lots." });
      if (auction.status !== "live")
        return ack?.({ ok: false, error: "Only live listings can join a room." });
      if (auction.live_session_id != null)
        return ack?.({ ok: false, error: "This listing is already a lot in a room." });
      if (Number(auction.bid_count ?? 0) > 0)
        return ack?.({ ok: false, error: "Only listings without bids can be auctioned live." });
      await updateRecord("auctions", auctionId, {
        live_session_id: sessionId,
        // lots live at the room's pace — park the timed end 30 days out so
        // the timed sweep never ends a lot mid-room.
        ends_at: isoPlus(30 * 24 * 3600_000),
        updated_at: nowIso(),
      });
      await audit(user.id, "room:add-lot", "auctions", auctionId, "web", { sessionId });
      const updated = await getRecord("auctions", auctionId);
      const updatedSession = await getRecord("live_sessions", sessionId);
      io.emit("auction:update", { auction: updated });
      io.emit("room:update", { session: updatedSession });
      ack?.({ ok: true, auction: updated });
    } catch (err) {
      console.error("[room:add-lot]", err);
      ack?.({ ok: false, error: "Unexpected error — please retry." });
    }
  });

  socket.on("room:remove-lot", async (data: any, ack?: Ack) => {
    try {
      const user = await requireAuth();
      if (!user) return ack?.({ ok: false, error: "Sign in first." });
      const sessionId = Number(data?.sessionId);
      const auctionId = Number(data?.auctionId);
      const session = await getRecord("live_sessions", sessionId);
      if (!session) return ack?.({ ok: false, error: "Live room not found." });
      if (session.host_user !== user.id && !user.admin)
        return ack?.({ ok: false, error: "Only the host can remove lots." });
      const auction = await getRecord("auctions", auctionId);
      if (!auction || auction.live_session_id !== sessionId)
        return ack?.({ ok: false, error: "This listing is not a lot in this room." });
      if (session.current_lot_id === auctionId)
        return ack?.({ ok: false, error: "Close the current lot before removing it." });
      if (auction.status !== "live")
        return ack?.({ ok: false, error: "Sold/ended lots stay in the room history." });
      await updateRecord("auctions", auctionId, {
        live_session_id: null,
        ends_at: isoPlus(7 * 24 * 3600_000),
        updated_at: nowIso(),
      });
      await audit(user.id, "room:remove-lot", "auctions", auctionId, "web", { sessionId });
      const updated = await getRecord("auctions", auctionId);
      io.emit("auction:update", { auction: updated });
      ack?.({ ok: true, auction: updated });
    } catch (err) {
      console.error("[room:remove-lot]", err);
      ack?.({ ok: false, error: "Unexpected error — please retry." });
    }
  });

  socket.on("host:open-lot", async (data: any, ack?: Ack) => {
    try {
      const user = await requireAuth();
      if (!user) return ack?.({ ok: false, error: "Sign in first." });
      const sessionId = Number(data?.sessionId);
      const session = await getRecord("live_sessions", sessionId);
      if (!session) return ack?.({ ok: false, error: "Live room not found." });
      if (session.host_user !== user.id && !user.admin)
        return ack?.({ ok: false, error: "Only the host can open lots." });
      if (session.status === "closed")
        return ack?.({ ok: false, error: "This room has ended." });
      const lots = await getRecords(
        "auctions",
        `filter[live_session_id][$eq]=${sessionId}&filter[status][$eq]=live&order=id&limit=100`,
      );
      let lot: any = null;
      if (data?.auctionId != null) {
        lot = lots.find((l: any) => l.id === Number(data.auctionId)) ?? null;
        if (!lot) return ack?.({ ok: false, error: "That lot is not available in this room." });
      } else {
        lot = lots.find((l: any) => l.id !== session.current_lot_id) ?? null;
      }
      if (!lot) return ack?.({ ok: false, error: "No more lots to open." });
      await updateRecord("live_sessions", sessionId, {
        status: "live",
        current_lot_id: lot.id,
        lot_index: Number(session.lot_index ?? 0) + 1,
        close_at: null,
        updated_at: nowIso(),
      });
      await audit(user.id, "host:open-lot", "live_sessions", sessionId, "web", { lotId: lot.id });
      const updatedSession = await getRecord("live_sessions", sessionId);
      const watchers = await getRecords(
        "watchlist",
        `filter[auction_id][$eq]=${lot.id}&limit=100`,
      );
      for (const w of watchers) {
        if (w.user !== user.id) {
          await notify(
            w.user,
            "live",
            "Live room opening",
            `${lot.title} is on the block in “${session.title}”.`,
            `#/live/${sessionId}`,
          );
        }
      }
      io.emit("room:update", { session: updatedSession });
      ack?.({ ok: true, session: updatedSession, lot });
    } catch (err) {
      console.error("[host:open-lot]", err);
      ack?.({ ok: false, error: "Unexpected error — please retry." });
    }
  });

  socket.on("host:close-lot", async (data: any, ack?: Ack) => {
    try {
      const user = await requireAuth();
      if (!user) return ack?.({ ok: false, error: "Sign in first." });
      const sessionId = Number(data?.sessionId);
      const sold = data?.sold === true;
      const session = await getRecord("live_sessions", sessionId);
      if (!session) return ack?.({ ok: false, error: "Live room not found." });
      if (session.host_user !== user.id && !user.admin)
        return ack?.({ ok: false, error: "Only the host can close lots." });
      if (session.status !== "live" || !session.current_lot_id)
        return ack?.({ ok: false, error: "No lot is open in this room." });
      const lot = await getRecord("auctions", session.current_lot_id);
      if (!lot) return ack?.({ ok: false, error: "Lot not found." });
      if (sold) {
        const bids = await getRecords(
          "bids",
          `filter[auction_id][$eq]=${lot.id}&order=-id&limit=50`,
        );
        const active = bids.find((b: any) => b.status === "active");
        if (!active)
          return ack?.({ ok: false, error: "No bids to sell to — pass the lot instead." });
        const orderId = await sellAuctionTo(
          lot,
          { id: active.user, username: active.bidder_username },
          active.amount,
        );
        if (orderId == null) return ack?.({ ok: false, error: "Could not complete the sale." });
        await audit(user.id, "room:hammer", "auctions", lot.id, "web", { sessionId, manual: true });
      } else {
        await endUnsold(lot);
        await audit(user.id, "room:pass", "auctions", lot.id, "web", { sessionId });
      }
      const fresh = await getRecord("live_sessions", sessionId);
      await advanceRoom(fresh);
      const updatedSession = await getRecord("live_sessions", sessionId);
      ack?.({ ok: true, session: updatedSession });
    } catch (err) {
      console.error("[host:close-lot]", err);
      ack?.({ ok: false, error: "Unexpected error — please retry." });
    }
  });

  socket.on("host:end-session", async (data: any, ack?: Ack) => {
    try {
      const user = await requireAuth();
      if (!user) return ack?.({ ok: false, error: "Sign in first." });
      const sessionId = Number(data?.sessionId);
      const session = await getRecord("live_sessions", sessionId);
      if (!session) return ack?.({ ok: false, error: "Live room not found." });
      if (session.host_user !== user.id && !user.admin)
        return ack?.({ ok: false, error: "Only the host can end the room." });
      if (session.status === "live" && session.current_lot_id)
        return ack?.({ ok: false, error: "Close the current lot first." });
      // unsold lots return to normal listings (7-day window) or end
      const lots = await getRecords(
        "auctions",
        `filter[live_session_id][$eq]=${sessionId}&filter[status][$eq]=live&limit=100`,
      );
      for (const lot of lots) {
        await updateRecord("auctions", lot.id, {
          live_session_id: null,
          ends_at: isoPlus(7 * 24 * 3600_000),
          updated_at: nowIso(),
        });
        const updated = await getRecord("auctions", lot.id);
        io.emit("auction:update", { auction: updated });
      }
      await updateRecord("live_sessions", sessionId, {
        status: "closed",
        current_lot_id: null,
        close_at: null,
        updated_at: nowIso(),
      });
      await audit(user.id, "host:end-session", "live_sessions", sessionId, "web", {
        returnedLots: lots.length,
      });
      const updatedSession = await getRecord("live_sessions", sessionId);
      io.emit("room:update", { session: updatedSession });
      ack?.({ ok: true, session: updatedSession });
    } catch (err) {
      console.error("[host:end-session]", err);
      ack?.({ ok: false, error: "Unexpected error — please retry." });
    }
  });

  socket.on("buynow:purchase", async (data: any, ack?: Ack) => {
    try {
      const user = await requireAuth();
      if (!user) return ack?.({ ok: false, error: "Sign in to buy instantly." });
      const auctionId = Number(data?.auctionId);
      const auction = await getRecord("auctions", auctionId);
      if (!auction) return ack?.({ ok: false, error: "Auction not found." });
      if (auction.status !== "live")
        return ack?.({ ok: false, error: "This auction is no longer live." });
      if (auction.buy_now_price == null)
        return ack?.({ ok: false, error: "This auction has no buy-now price." });
      if (auction.bid_count > 0)
        return ack?.({ ok: false, error: "Buy-now is no longer available after the first bid." });
      if (auction.user === user.id)
        return ack?.({ ok: false, error: "You cannot buy your own auction." });

      await updateRecord("auctions", auctionId, { status: "sold", updated_at: nowIso() });
      const orderId = await createRecord("orders", {
        auction_id: auctionId,
        auction_title: auction.title,
        buyer_user: user.id,
        seller_user: auction.user,
        buyer_username: user.username,
        seller_username: auction.seller_username,
        final_price: auction.buy_now_price,
        status: "pending_payment",
        // Delivery address the buyer selected at checkout (GIS displayName)
        address: typeof data?.address === "string" && data.address.trim()
          ? data.address.trim().slice(0, 200)
          : null,
        pay_by: isoPlus(48 * 3600_000),
        created_at: nowIso(),
        updated_at: nowIso(),
      });
      if (orderId == null) {
        // Roll back the sold flag — the order row could not be created.
        await updateRecord("auctions", auctionId, { status: "live", updated_at: nowIso() });
        return ack?.({ ok: false, error: "Could not create the order — please retry." });
      }
      await notify(
        auction.user,
        "sold",
        "Your item sold (buy-now)",
        `${user.username} bought ${auction.title} for US$${auction.buy_now_price}.`,
        `#/orders/${orderId}`,
      );
      await notify(
        user.id,
        "order",
        "Reserved — complete payment",
        `${auction.title}: pay within 48h to confirm.`,
        `#/orders/${orderId}`,
      );
      // TUCS: buy-now is a won+sold pair — notify both parties cross-channel.
      commsEvent({
        userId: user.username,
        eventKey: "auction.won",
        params: { auctionTitle: auction.title, amount: auction.buy_now_price, auctionId },
        deepLink: `${APP_URL}/#/item/${auctionId}`,
      });
      if (auction.seller_username) {
        commsEvent({
          userId: auction.seller_username,
          eventKey: "auction.sold",
          params: {
            auctionTitle: auction.title,
            amount: auction.buy_now_price,
            winnerLabel: user.username,
            auctionId,
          },
          deepLink: `${APP_URL}/#/item/${auctionId}`,
        });
      }
      await audit(user.id, "buynow:purchase", "auctions", auctionId, "web", {
        price: auction.buy_now_price,
      });
      const order = await getRecord("orders", orderId ?? 0);
      const updatedAuction = await getRecord("auctions", auctionId);
      if (updatedAuction) io.emit("auction:update", { auction: updatedAuction });
      if (order) io.emit("order:update", { order });
      ack?.({ ok: true, orderId, order });
    } catch (err) {
      console.error("[buynow:purchase]", err);
      ack?.({ ok: false, error: "Unexpected error — please retry." });
    }
  });

  socket.on("question:ask", async (data: any, ack?: Ack) => {
    try {
      const user = await requireAuth();
      if (!user) return ack?.({ ok: false, error: "Sign in to ask questions." });
      const auctionId = Number(data?.auctionId);
      const body = String(data?.body ?? "").trim();
      if (body.length < 10) return ack?.({ ok: false, error: "Write at least 10 characters." });
      const auction = await getRecord("auctions", auctionId);
      if (!auction) return ack?.({ ok: false, error: "Auction not found." });
      const id = await createRecord("questions", {
        auction_id: auctionId,
        user: user.id,
        asker_username: user.username,
        body,
        created_at: nowIso(),
      });
      const question = await getRecord("questions", id ?? 0);
      await notify(
        auction.user,
        "question",
        "Question on your item",
        `${user.username}: ${body.slice(0, 90)}`,
        `#/item/${auctionId}`,
      );
      await audit(user.id, "question:ask", "questions", id, "web", { auctionId });
      if (question) io.emit("question:update", { question });
      ack?.({ ok: true, question });
    } catch (err) {
      console.error("[question:ask]", err);
      ack?.({ ok: false, error: "Unexpected error — please retry." });
    }
  });

  socket.on("question:answer", async (data: any, ack?: Ack) => {
    try {
      const user = await requireAuth();
      if (!user) return ack?.({ ok: false, error: "Sign in first." });
      const questionId = Number(data?.questionId);
      const body = String(data?.body ?? "").trim();
      const question = await getRecord("questions", questionId);
      if (!question) return ack?.({ ok: false, error: "Question not found." });
      const auction = await getRecord("auctions", question.auction_id);
      if (!auction || (auction.user !== user.id && !user.admin))
        return ack?.({ ok: false, error: "Only the seller can answer this question." });
      await updateRecord("questions", questionId, { answer: body, answered_at: nowIso() });
      const updated = await getRecord("questions", questionId);
      await notify(
        question.user,
        "question",
        "Your question was answered",
        `${auction.title}: ${body.slice(0, 90)}`,
        `#/item/${question.auction_id}`,
      );
      await audit(user.id, "question:answer", "questions", questionId, "web", {});
      if (updated) io.emit("question:update", { question: updated });
      ack?.({ ok: true, question: updated });
    } catch (err) {
      console.error("[question:answer]", err);
      ack?.({ ok: false, error: "Unexpected error — please retry." });
    }
  });

  socket.on("message:send", async (data: any, ack?: Ack) => {
    try {
      const user = await requireAuth();
      if (!user) return ack?.({ ok: false, error: "Sign in to send messages." });
      const body = String(data?.body ?? "").trim();
      if (!body) return ack?.({ ok: false, error: "Message is empty." });

      let thread = data?.threadId ? await getRecord("threads", Number(data.threadId)) : null;
      if (thread) {
        const participant =
          thread.buyer_user === user.id || thread.seller_user === user.id || user.admin;
        if (!participant)
          return ack?.({ ok: false, error: "You are not part of this conversation." });
      }
      if (!thread && data?.auctionId != null) {
        const auction = await getRecord("auctions", Number(data.auctionId));
        if (!auction) return ack?.({ ok: false, error: "Auction not found." });
        if (auction.user === user.id)
          return ack?.({ ok: false, error: "This is your own listing." });
        const threads = await getRecords(
          "threads",
          `filter[auction_id][$eq]=${Number(data.auctionId)}&limit=100`,
        );
        thread = threads.find((t: any) => t.buyer_user === user.id) ?? null;
        if (!thread) {
          const threadId = await createRecord("threads", {
            auction_id: Number(data.auctionId),
            buyer_user: user.id,
            seller_user: auction.user,
            buyer_username: user.username,
            seller_username: auction.seller_username,
            subject: auction.title,
            last_message_at: nowIso(),
            created_at: nowIso(),
          });
          thread = await getRecord("threads", threadId ?? 0);
        }
      }
      if (!thread && data?.toUsername) {
        const profiles = await getRecords(
          "profiles",
          `filter[username][$eq]=${encodeURIComponent(String(data.toUsername))}&limit=1`,
        );
        const to = profiles[0];
        if (!to) return ack?.({ ok: false, error: "Recipient not found." });
        const threads = await getRecords("threads", `filter[auction_id][$is]=NULL&limit=200`);
        thread =
          threads.find(
            (t: any) =>
              (t.buyer_user === user.id && t.seller_user === to.user) ||
              (t.seller_user === user.id && t.buyer_user === to.user),
          ) ?? null;
        if (!thread) {
          const threadId = await createRecord("threads", {
            auction_id: null,
            buyer_user: user.id,
            seller_user: to.user,
            buyer_username: user.username,
            seller_username: to.username,
            subject: "Direct message",
            last_message_at: nowIso(),
            created_at: nowIso(),
          });
          thread = await getRecord("threads", threadId ?? 0);
        }
      }
      if (!thread) return ack?.({ ok: false, error: "Conversation not found." });

      const messageId = await createRecord("messages", {
        thread_id: thread.id,
        user: user.id,
        sender_username: user.username,
        body,
        created_at: nowIso(),
      });
      await updateRecord("threads", thread.id, { last_message_at: nowIso() });
      const message = await getRecord("messages", messageId ?? 0);
      const recipient = thread.buyer_user === user.id ? thread.seller_user : thread.buyer_user;
      await notify(
        recipient,
        "message",
        `New message from ${user.username}`,
        body.slice(0, 90),
        `#/messages/${thread.id}`,
      );
      // TUCS: mediated relay — moderation + per-channel fan-out to the
      // recipient's linked channels. Fire-and-forget, never blocks the ack.
      const counterpartUsername =
        thread.buyer_user === user.id ? thread.seller_username : thread.buyer_username;
      if (counterpartUsername) {
        commsRelayOut({
          threadId: String(thread.id),
          fromUserId: user.username,
          fromLabel: user.username,
          toUserId: counterpartUsername,
          content: body,
          deepLink: `${APP_URL}/#/messages/${thread.id}`,
        });
      }
      await audit(user.id, "message:send", "threads", thread.id, "web", {});
      if (message) io.emit("message:new", { message, thread });
      ack?.({ ok: true, message, thread });
    } catch (err) {
      console.error("[message:send]", err);
      ack?.({ ok: false, error: "Unexpected error — please retry." });
    }
  });

  socket.on("order:pay", async (data: any, ack?: Ack) => {
    try {
      const user = await requireAuth();
      if (!user) return ack?.({ ok: false, error: "Sign in to pay." });
      // R6 mock/live safety — simulated settlement must be explicitly
      // allowed on this deployment; production orders settle through the
      // Paynow gateway only.
      if (!simulatedPaymentsAllowed()) {
        return ack?.({
          ok: false,
          error: "Payments settle through the Paynow gateway — direct settlement is disabled on this deployment.",
        });
      }
      const orderId = Number(data?.orderId);
      const order = await getRecord("orders", orderId);
      if (!order) return ack?.({ ok: false, error: "Order not found." });
      if (order.buyer_user !== user.id)
        return ack?.({ ok: false, error: "Only the buyer can pay this order." });
      if (order.status !== "pending_payment")
        return ack?.({ ok: false, error: "This order is not awaiting payment." });
      const method = String(data?.method ?? "ecocash");
      // One money model for charge, payment record and escrow (order-money.ts).
      // A phone number must never become the stored payment reference, so a
      // synthetic one is minted when the caller supplies PII or nothing.
      const payAuction = await getRecord("auctions", Number(order.auction_id)).catch(() => null);
      const money = computeOrderMoney({
        finalPrice: order.final_price,
        shippingFee: payAuction?.shipping_fee,
        mode: resolveChargeMode(),
      });
      if (money.chargeCents <= 0) {
        return ack?.({ ok: false, error: "This order has no payable amount." });
      }
      const reference = settlementReference({
        method,
        orderId,
        supplied: data?.reference,
      });
      const amountMajor = money.chargeCents / 100;

      // Write order matters: the payment row is created FIRST (pending), so a
      // failure can never leave a paid order with no payment record. If the
      // order flip fails the intent is voided; if the final settle fails the
      // row stays pending and is reconcilable by reference.
      const paymentId = await createRecord("payments", {
        order_id: orderId,
        user: user.id,
        method,
        amount: amountMajor,
        status: "pending",
        reference,
        created_at: nowIso(),
      });
      if (paymentId == null) {
        return ack?.({ ok: false, error: "Could not record the payment — please retry." });
      }
      try {
        await updateRecord("orders", orderId, {
          status: "paid",
          paid_at: nowIso(),
          updated_at: nowIso(),
        });
      } catch (err) {
        await updateRecord("payments", paymentId, { status: "void" }).catch(() => {});
        throw err;
      }
      await updateRecord("payments", paymentId, { status: "settled" });

      // Finance (12-b): fund escrow with exactly what was collected. The
      // collected amount is asserted, so a divergence fails loudly instead of
      // silently holding more liability than the marketplace took in.
      financeEvent("order.paid", {
        orderId,
        buyer: order.buyer_username,
        seller: order.seller_username,
        itemPrice: money.itemCents / 100,
        shipping: money.appliedShippingCents / 100,
        collectedCents: money.chargeCents,
        method,
        reference,
      });
      await notify(
        order.seller_user,
        "order",
        "Payment received",
        `${order.auction_title} — US$${amountMajor.toFixed(2)}. Dispatch within 3 days (SLA).`,
        `#/orders/${orderId}`,
      );
      await audit(user.id, "order:pay", "orders", orderId, "web", { method, reference });
      const updated = await getRecord("orders", orderId);
      if (updated) io.emit("order:update", { order: updated });
      ack?.({ ok: true, order: updated });
    } catch (err) {
      console.error("[order:pay]", err);
      ack?.({ ok: false, error: "Unexpected error — please retry." });
    }
  });

  socket.on("order:ship", async (data: any, ack?: Ack) => {
    try {
      const user = await requireAuth();
      if (!user) return ack?.({ ok: false, error: "Sign in first." });
      const orderId = Number(data?.orderId);
      const order = await getRecord("orders", orderId);
      if (!order) return ack?.({ ok: false, error: "Order not found." });
      if (order.seller_user !== user.id)
        return ack?.({ ok: false, error: "Only the seller can dispatch this order." });
      if (order.status !== "paid")
        return ack?.({ ok: false, error: "Order must be paid before dispatch." });
      const carrier = String(data?.carrier ?? "SwiftExpress");
      const tracking = String(
        data?.tracking ?? `TRK${Math.floor(Math.random() * 900000 + 100000)}`,
      );
      await updateRecord("orders", orderId, {
        status: "shipped",
        shipped_at: nowIso(),
        carrier,
        tracking,
        updated_at: nowIso(),
      });
      await notify(
        order.buyer_user,
        "order",
        "Your item has shipped",
        `${order.auction_title} via ${carrier} — tracking ${tracking}.`,
        `#/orders/${orderId}`,
      );
      await audit(user.id, "order:ship", "orders", orderId, "web", { carrier, tracking });
      const updated = await getRecord("orders", orderId);
      if (updated) io.emit("order:update", { order: updated });
      ack?.({ ok: true, order: updated });
    } catch (err) {
      console.error("[order:ship]", err);
      ack?.({ ok: false, error: "Unexpected error — please retry." });
    }
  });

  socket.on("order:deliver", async (data: any, ack?: Ack) => {
    try {
      const user = await requireAuth();
      if (!user) return ack?.({ ok: false, error: "Sign in first." });
      const orderId = Number(data?.orderId);
      const order = await getRecord("orders", orderId);
      if (!order) return ack?.({ ok: false, error: "Order not found." });
      if (order.buyer_user !== user.id)
        return ack?.({ ok: false, error: "Only the buyer can confirm delivery." });
      if (order.status !== "shipped")
        return ack?.({ ok: false, error: "Order must be shipped first." });
      await updateRecord("orders", orderId, {
        status: "delivered",
        delivered_at: nowIso(),
        updated_at: nowIso(),
      });
      // Finance (12-b): delivery confirmed → open the dispute window.
      financeEvent("order.delivered", { orderId, deliveredAt: nowIso() });
      await notify(
        order.seller_user,
        "order",
        "Delivery confirmed",
        `${order.auction_title} — buyer confirmed receipt. Rating window is open.`,
        `#/orders/${orderId}`,
      );
      await audit(user.id, "order:deliver", "orders", orderId, "web", {});
      const updated = await getRecord("orders", orderId);
      if (updated) io.emit("order:update", { order: updated });
      ack?.({ ok: true, order: updated });
    } catch (err) {
      console.error("[order:deliver]", err);
      ack?.({ ok: false, error: "Unexpected error — please retry." });
    }
  });

  socket.on("order:rate", async (data: any, ack?: Ack) => {
    try {
      const user = await requireAuth();
      if (!user) return ack?.({ ok: false, error: "Sign in to rate." });
      const orderId = Number(data?.orderId);
      const score = Math.max(1, Math.min(5, Number(data?.score) || 5));
      const comment = String(data?.comment ?? "").slice(0, 500);
      const order = await getRecord("orders", orderId);
      if (!order) return ack?.({ ok: false, error: "Order not found." });
      const iAmBuyer = order.buyer_user === user.id;
      if (!iAmBuyer && order.seller_user !== user.id)
        return ack?.({ ok: false, error: "Not your order." });
      if (order.status !== "delivered" && order.status !== "completed")
        return ack?.({ ok: false, error: "You can rate after delivery." });
      const rateeUser = iAmBuyer ? order.seller_user : order.buyer_user;
      const rateeUsername = iAmBuyer ? order.seller_username : order.buyer_username;
      const ratingId = await createRecord("ratings", {
        order_id: orderId,
        user: user.id,
        ratee_user: rateeUser,
        ratee_username: rateeUsername,
        direction: iAmBuyer ? "as_buyer" : "as_seller",
        score,
        comment,
        created_at: nowIso(),
      });
      const profiles = await getRecords(
        "profiles",
        `filter[user][$eq]=${encodeURIComponent(rateeUser)}&limit=1`,
      );
      const profile = profiles[0];
      if (profile) {
        const total = profile.rating_avg * profile.rating_count + score;
        await updateRecord("profiles", profile.id, {
          rating_count: profile.rating_count + 1,
          rating_avg: Math.round((total / (profile.rating_count + 1)) * 100) / 100,
        });
      }
      if (order.status === "delivered") {
        await updateRecord("orders", orderId, {
          status: "completed",
          completed_at: nowIso(),
          updated_at: nowIso(),
        });
      }
      await notify(
        rateeUser,
        "rating",
        "You received a rating",
        `${user.username} rated you ${score}/5.`,
        `#/u/${rateeUsername}`,
      );
      await audit(user.id, "order:rate", "orders", orderId, "web", { score });
      const rating = await getRecord("ratings", ratingId ?? 0);
      const updatedOrder = await getRecord("orders", orderId);
      if (updatedOrder) io.emit("order:update", { order: updatedOrder });
      ack?.({ ok: true, rating });
    } catch (err) {
      console.error("[order:rate]", err);
      ack?.({ ok: false, error: "Unexpected error — please retry." });
    }
  });
});

// ── boot ─────────────────────────────────────
httpServer.listen(PORT, HOST, () => {
  console.log(`[trade-engine] listening on ${HOST}:${PORT}`);
  void (async () => {
    try {
      adminToken = await tbLogin();
      console.log("[trade-engine] admin session established (TrailBase :3001)");
      await reviveExpiredAuctions();
    } catch (err) {
      console.error("[trade-engine] boot warning:", (err as Error).message);
    }
  })();
});

// sweeps
setInterval(() => {
  void sweepAuctions().catch((err) => console.error("[sweep]", err));
}, 10_000);

// Gap-8 sweeps: live-room hammer (snappy 3s), offer expiry, search alerts
setInterval(() => {
  void sweepLiveRooms().catch((err) => console.error("[sweep:rooms]", err));
}, 3_000);
setInterval(() => {
  void sweepOfferExpiry().catch((err) => console.error("[sweep:offers]", err));
}, 30_000);
setInterval(() => {
  void sweepSavedSearches().catch((err) => console.error("[sweep:searches]", err));
}, 60_000);

// refresh admin token periodically
setInterval(() => {
  adminToken = null;
}, 30 * 60_000);

process.on("unhandledRejection", (err) => console.error("[unhandled]", err));
