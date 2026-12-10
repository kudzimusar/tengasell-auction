// Tengasell finance-service — the money layer (port 3006, MSCS 12-b).
//
// Double-entry ledger · escrow · final-value fees + VAT · seller balances ·
// payouts (KYC + dual approval + sanctions confirm) · refunds + credit
// notes · chargebacks · invoices · receipts · bank reconciliation lite ·
// VAT tax packs · reconciliation tie-out against TrailBase.
//
// AUTH MODEL (SEC-LR03 Task 1): /health is public for stack probes. EVERY
// other surface requires a VERIFIED INTERNAL SERVICE IDENTITY — an
// HMAC-SHA256 signature over the canonical request material
// (mini-services/service-auth.ts) with a database-enforced single-use
// nonce. The asserted headers (`x-tgs-user`, `x-tgs-admin`) are honoured
// only inside that already-authenticated channel as the USER identity the
// BFF vouches for — they are never sufficient on their own.
//
//   · POST /events      → trade-engine (fire-and-forget) or the BFF (paynow
//                         settlement path); each event additionally verifies
//                         the canonical order/payment state against the
//                         records authority before any obligation is created
//   · POST /internal/refund → the trust service identity
//   · /admin/* /me/*    → the BFF service identity (+ user/admin assertion)
//
// A 60s internal sweep self-heals the ledger against TrailBase:
//   · funds escrow for paid orders the events missed (any payment path),
//   · opens dispute windows for delivered orders,
//   · releases escrow when the dispute window elapses,
//   · reverses escrow for cancelled orders,
//   · refreshes the cached seller balances.

import { PORT, HOST, DB_PATH } from "./config";
import { all, scalar, run } from "./db"; // module load runs idempotent migrations
import { HttpError, type Ctx, type Method, type RouteHandler } from "./http";
import { toCents } from "./util";
import {
  loadSecret,
  verifyServiceSignature,
  type ServiceId,
  type VerifyFailure,
} from "../service-auth";
import {
  fundEscrow,
  startDisputeWindow,
  releaseEscrow,
  cancelEscrow,
  orderFinanceById,
  refreshSellerBalance,
  verifyLedger,
} from "./money";
import { tbListOrders, tbGetAuction } from "./trailbase";
import { computeOrderMoney, resolveChargeMode } from "../trade-engine/order-money";
import { registerMeRoutes } from "./routes/me";
import { registerEventRoutes } from "./routes/events";
import { registerAdminRoutes } from "./routes/admin";

// ── Router ──────────────────────────────────────────────────────────────────────────

interface CompiledRoute {
  method: Method;
  regex: RegExp;
  keys: string[];
  handler: RouteHandler;
}

function compilePattern(pattern: string): { regex: RegExp; keys: string[] } {
  const keys: string[] = [];
  const src = pattern
    .split("/")
    .map((seg) => {
      if (seg.startsWith(":")) {
        keys.push(seg.slice(1));
        return "([^/]+)";
      }
      return seg.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    })
    .join("/");
  return { regex: new RegExp(`^${src}/?$`), keys };
}

const routes: CompiledRoute[] = [];

function on(method: Method, pattern: string, handler: RouteHandler): void {
  const { regex, keys } = compilePattern(pattern);
  routes.push({ method, regex, keys, handler });
}

on("GET", "/health", () => healthPayload());

registerMeRoutes(on);
registerEventRoutes(on);
registerAdminRoutes(on);

// ── Health ──────────────────────────────────────────────────────────────────────────

function healthPayload() {
  const ledgerEntries = scalar(`SELECT COUNT(*) AS n FROM ledger_entries`);
  const escrowHolding = scalar(
    `SELECT COALESCE(SUM(escrow_cents),0) AS n FROM order_finance WHERE status IN('holding','partial')`,
  );
  const payoutsPending = scalar(`SELECT COUNT(*) AS n FROM payouts WHERE status IN('requested','approved')`);
  const integrity = verifyLedger();
  return {
    status: "ok",
    service: "finance",
    port: PORT,
    db: "ok",
    ledger: { entries: ledgerEntries, balancedTxs: integrity.transactions, verify: integrity.ok ? "ok" : "fail" },
    escrow: { holdingCents: escrowHolding },
    payouts: { pending: payoutsPending },
  };
}

// ── Internal service identity verification (SEC-LR03 Task 1) ───────────────────

const SERVICE_SECRET = loadSecret();

/** Which verified service identities may reach which surface. The route
 *  table below is the boundary: everything not listed is refused for EVERY
 *  service (404 for unauthenticated callers — the route never runs). */
const SERVICE_ROUTES: { prefix: string; allowed: ServiceId[] }[] = [
  { prefix: "/events", allowed: ["trade-engine", "bff"] },
  { prefix: "/internal/refund", allowed: ["trust"] },
  { prefix: "/admin", allowed: ["bff"] },
  { prefix: "/me", allowed: ["bff"] },
];

function noncePrune(): void {
  run(`DELETE FROM service_nonces WHERE seen_at < datetime('now', '-30 minutes')`);
}

let nonceCounter = 0;

/** Insert the single-use nonce. UNIQUE violation = replayed request. */
function consumeNonce(nonce: string, service: string): boolean {
  try {
    run(`INSERT INTO service_nonces(nonce, service) VALUES(?, ?)`, [nonce, service]);
    return true;
  } catch (e: unknown) {
    const msg = String((e as Error)?.message ?? e);
    if (/UNIQUE constraint failed:\s*service_nonces\.nonce/.test(msg)) return false;
    throw e;
  }
}

const AUTH_FAILURES: Record<VerifyFailure, string> = {
  secret_not_configured: "internal service authentication is not configured on this deployment",
  missing_headers: "service identity headers are required",
  unknown_service: "unknown service identity",
  bad_timestamp: "malformed timestamp",
  stale_timestamp: "stale timestamp — replays are refused",
  bad_nonce: "malformed nonce",
  bad_signature: "signature verification failed",
};

// ── Request handling ────────────────────────────────────────────────────────────────

function jsonOut(body: unknown, status = 200, contentType = "application/json; charset=utf-8"): Response {
  const payload =
    contentType.startsWith("text/csv") ? String(body ?? "") : JSON.stringify(body ?? { ok: true });
  return new Response(payload, { status, headers: { "Content-Type": contentType } });
}

async function handleRequest(req: Request): Promise<Response> {
  const url = new URL(req.url);
  const started = Date.now();

  try {
    const match = findRoute(req.method, url.pathname);
    if (!match) throw new HttpError(404, "not found", "not_found");

    let rawBody: string | null = null;
    let body: Record<string, unknown> | null = null;
    if (req.method !== "GET" && req.method !== "HEAD") {
      rawBody = await req.text();
      if (rawBody) {
        try {
          const parsed = JSON.parse(rawBody);
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            body = parsed as Record<string, unknown>;
          } else {
            body = { _root: parsed };
          }
        } catch {
          throw new HttpError(400, "invalid JSON body", "invalid_json");
        }
      }
    }

    const user = req.headers.get("x-tgs-user");
    const admin = req.headers.get("x-tgs-admin") === "1";

    // ── SEC-LR03 Task 1: the verifiable internal service identity gate ──
    // /health is the only public surface. Everything else requires a valid
    // HMAC signature over method + path + body digest from a KNOWN service,
    // inside the clock window, with a single-use nonce.
    let service: ServiceId | null = null;
    if (url.pathname !== "/health") {
      if (SERVICE_SECRET == null) {
        // Fail-closed: no secret provisioned → no internal surface answers.
        const res = jsonOut({ error: "finance service authentication is not configured", code: "service_auth_unavailable" }, 503);
        logRequest(req.method, url.pathname, res.status, started);
        return res;
      }
      const headers: Record<string, string | null | undefined> = {
        "x-tgs-service": req.headers.get("x-tgs-service"),
        "x-tgs-ts": req.headers.get("x-tgs-ts"),
        "x-tgs-nonce": req.headers.get("x-tgs-nonce"),
        "x-tgs-sig": req.headers.get("x-tgs-sig"),
      };
      const outcome = verifyServiceSignature(SERVICE_SECRET, headers, {
        method: req.method,
        path: url.pathname,
        rawBody,
      });
      if (!outcome.ok) {
        const res = jsonOut(
          { error: AUTH_FAILURES[outcome.reason ?? "bad_signature"], code: "service_auth_failed" },
          401,
        );
        logRequest(req.method, url.pathname, res.status, started);
        return res;
      }
      // Single-use nonce: a replay (identical signed request) is refused.
      if (!consumeNonce(headers["x-tgs-nonce"]!, outcome.service!)) {
        const res = jsonOut({ error: "replayed nonce — request already processed", code: "service_auth_replay" }, 401);
        logRequest(req.method, url.pathname, res.status, started);
        return res;
      }
      if (++nonceCounter % 1000 === 0) noncePrune();
      service = outcome.service ?? null;
    }

    const params: Record<string, string> = {};
    const groups = url.pathname.match(match.regex);
    match.keys.forEach((k, i) => {
      params[k] = groups?.[i + 1] ? decodeURIComponent(groups[i + 1]) : "";
    });

    const ctx: Ctx = {
      req,
      url,
      params,
      body,
      rawBody,
      user,
      admin,
      service,
      requireUser() {
        if (!user) throw new HttpError(401, "x-tgs-user header required", "unauthorized");
        return user;
      },
      requireAdmin() {
        if (!admin) throw new HttpError(401, "x-tgs-admin: 1 header required", "forbidden");
      },
      requireService(...allowed: ServiceId[]) {
        if (service == null) throw new HttpError(401, "verified service identity required", "unauthorized");
        if (!allowed.includes(service)) {
          throw new HttpError(403, `this surface is not open to the ${service} service`, "wrong_service");
        }
        return service;
      },
    };

    // ── the per-surface service allowlist — DEFAULT-DENY: every route
    // outside the table is refused for every service (only /health and the
    // four internal surfaces exist, and each names its callers) ────────
    if (service != null && url.pathname !== "/health") {
      const rule = SERVICE_ROUTES.find((r) => url.pathname === r.prefix || url.pathname.startsWith(`${r.prefix}/`));
      // DEFAULT-DENY: a path outside the surface table is refused for
      // every service (only /health and the four internal surfaces exist).
      if (!rule || !rule.allowed.includes(service)) {
        const res = jsonOut(
          { error: `this surface is not open to the ${service} service`, code: "wrong_service" },
          403,
        );
        logRequest(req.method, url.pathname, res.status, started);
        return res;
      }
    }

    const out = await match.handler(ctx);
    const contentType =
      url.pathname === "/admin/tax" && url.searchParams.get("format") === "csv"
        ? "text/csv; charset=utf-8"
        : "application/json; charset=utf-8";
    const res = jsonOut(out, 200, contentType);
    logRequest(req.method, url.pathname, res.status, started);
    return res;
  } catch (e) {
    const res = errorResponse(e);
    logRequest(req.method, url.pathname, res.status, started);
    return res;
  }
}

function findRoute(method: string, pathname: string): CompiledRoute | null {
  for (const r of routes) {
    if (r.method !== method) continue;
    if (r.regex.test(pathname)) return r;
  }
  return null;
}

function errorResponse(e: unknown): Response {
  if (e instanceof HttpError) {
    return jsonOut({ error: e.message, code: e.code ?? undefined }, e.status);
  }
  console.error("[finance] unexpected error:", e);
  return jsonOut({ error: "internal finance error" }, 500);
}

/** Contract logging: "METHOD /path status ms". */
function logRequest(method: string, path: string, status: number, started: number): void {
  console.log(`${method} ${path} ${status} ${Date.now() - started}ms`);
}

// ── The 60s self-heal sweep ─────────────────────────────────────────────────────────────

async function sweep(): Promise<void> {
  // 1. release escrows whose dispute window elapsed
  const due = all<{ order_id: number }>(
    `SELECT order_id FROM order_finance
     WHERE status = 'holding' AND dispute_window_ends IS NOT NULL
       AND dispute_window_ends <= datetime('now')`,
  );
  for (const r of due) releaseEscrow(r.order_id);

  // 2. reconcile with TrailBase (backfill missed funding, windows, cancels)
  const orders = await tbListOrders(200).catch(() => null);
  if (!orders) return;
  for (const o of orders) {
    const orderId = Number(o.id);
    const status = String(o.status);
    const fin = orderFinanceById(orderId);
    const paid = ["paid", "shipped", "delivered", "completed"].includes(status);

    if (paid && o.paid_at && !fin) {
      const auction = await tbGetAuction(Number(o.auction_id)).catch(() => null);
      const money = computeOrderMoney({
        finalPrice: o.final_price,
        shippingFee: auction?.shipping_fee,
        mode: resolveChargeMode(),
      });
      fundEscrow({
        orderId,
        buyer: String(o.buyer_username ?? ""),
        seller: String(o.seller_username ?? ""),
        itemPriceCents: money.itemCents,
        shippingCents: money.appliedShippingCents,
        collectedCents: money.chargeCents,
        method: "sweep:backfill",
        paidAt: o.paid_at,
        actor: "system:sweep",
      });
      continue;
    }
    if (!fin) continue;

    if ((status === "delivered" || status === "completed") && fin.status === "holding" && !fin.dispute_window_ends) {
      startDisputeWindow(orderId, o.delivered_at ?? o.completed_at ?? null);
    }
    if (status === "cancelled" && (fin.status === "holding" || fin.status === "partial")) {
      cancelEscrow(orderId, "system:sweep", "order cancelled in TrailBase");
    }
  }

  // 3. refresh cached balances for every known seller
  const sellers = all<{ username: string }>(`SELECT DISTINCT username FROM (
    SELECT seller AS username FROM order_finance
    UNION SELECT username FROM payouts
  )`);
  for (const s of sellers) refreshSellerBalance(s.username);
}

// ── Server ──────────────────────────────────────────────────────────────────────────

Bun.serve({
  port: PORT,
  hostname: HOST,
  async fetch(req) {
    return handleRequest(req);
  },
});

setInterval(() => {
  void sweep().catch((err) => console.error("[finance] sweep error:", (err as Error).message));
}, 60_000);
// first sweep shortly after boot (lets TrailBase settle)
setTimeout(() => {
  void sweep().catch((err) => console.error("[finance] boot sweep error:", (err as Error).message));
}, 5_000);

console.log(`[finance] money layer listening on http://localhost:${PORT} — db=${DB_PATH}`);
console.log(
  `[finance] internal service identity: ${SERVICE_SECRET != null ? "verified HMAC channel" : "NOT CONFIGURED (fail-closed)"} — ${SERVICE_ROUTES.length} internal surfaces gated`,
);
