// /events + /internal/refund — the intake surface of the finance service.
//
// SEC-LR03 Task 1: every event now carries a VERIFIED internal service
// identity (HMAC, see ../service-auth.ts + index.ts gate) AND is checked
// against the CANONICAL order/payment state in the records authority
// (TrailBase) BEFORE any financial obligation is created. Money follows
// evidence, not assertions: an event whose order is unknown, unpaid, or
// whose amounts diverge from the authority is refused (422) — the 60s sweep
// backfills from the same canonical source, so refusing never loses money,
// it only prevents unverified obligations.
//
// POST /events is called by the trade-engine (fire-and-forget) or the BFF
// (paynow settlement path):
//   order.paid          {orderId, buyer, seller, itemPrice, shipping, method, reference}
//   order.delivered     {orderId, deliveredAt?}
//   order.dispute_window_elapsed {orderId}
//   order.cancelled     {orderId, reason?}
//   listing.featured    {auctionId, seller, auctionRef}  ← Gap-8 sell wizard fee
// POST /internal/refund is the trust-service surface (verified service
// identity "trust") — it creates a PENDING refund for the finance console
// to approve.

import { HttpError, bodyStr, type AddRoute } from "../http";
import { insert } from "../db";
import { toCents } from "../util";
import {
  fundEscrow,
  startDisputeWindow,
  releaseEscrow,
  cancelEscrow,
  orderFinanceById,
  getConfig,
  isReasonCode,
  chargeFeaturedFee,
} from "../money";
import { tbGetOrder, tbGetAuction } from "../trailbase";
import { computeOrderMoney, resolveChargeMode } from "../../trade-engine/order-money";

function logEvent(type: string, payload: Record<string, unknown>): void {
  insert(`INSERT INTO events_log(type, payload) VALUES(?, ?)`, [type, JSON.stringify(payload)]);
}

/**
 * Verify the CANONICAL order state against the records authority before a
 * lifecycle event may create or move a financial obligation. Returns the
 * canonical order row. Unknown orders, unpaid orders, status mismatches and
 * records-authority failures are all refused — fail-closed on evidence.
 */
async function verifyCanonicalOrder(
  orderId: number,
  expect: { paid?: boolean; statuses?: string[] },
): Promise<Record<string, unknown>> {
  const order = await tbGetOrder(orderId).catch(() => null);
  if (!order || order?.id == null) {
    throw new HttpError(422, "order is unknown to the records authority — no obligation is created", "unverified_order");
  }
  const status = String(order.status ?? "");
  if (expect.paid && !order.paid_at) {
    throw new HttpError(422, "records show no paid_at for this order — payment evidence is unverified", "unverified_payment");
  }
  if (expect.statuses && expect.statuses.length > 0 && !expect.statuses.includes(status)) {
    throw new HttpError(
      422,
      `order status is '${status}' in the records authority — this event does not match the canonical state`,
      "canonical_state_mismatch",
    );
  }
  return order as Record<string, unknown>;
}

/** Backfill an order from TrailBase when an event arrives before order.paid. */
async function ensureFundedFromTrailbase(orderId: number): Promise<void> {
  if (orderFinanceById(orderId)) return;
  const order = await tbGetOrder(orderId).catch(() => null);
  if (!order || !order.paid_at) return;
  const paymentAmounts = await tbGetAuction(order.auction_id)
    .then((a) => ({ shipping: Number(a?.shipping_fee ?? 0) }))
    .catch(() => ({ shipping: 0 }));
  const money = computeOrderMoney({
    finalPrice: order.final_price,
    shippingFee: paymentAmounts.shipping,
    mode: resolveChargeMode(),
  });
  fundEscrow({
    orderId,
    buyer: String(order.buyer_username ?? ""),
    seller: String(order.seller_username ?? ""),
    itemPriceCents: money.itemCents,
    shippingCents: money.appliedShippingCents,
    collectedCents: money.chargeCents,
    method: "backfill",
    reference: undefined,
    paidAt: order.paid_at,
    actor: "system:backfill",
  });
}

export function registerEventRoutes(on: AddRoute): void {
  on("POST", "/events", async (ctx) => {
    // The verified caller (trade-engine or BFF — enforced by the index.ts
    // surface allowlist); the user-assertion headers play no role here.
    const type = bodyStr(ctx, "type", { required: true, max: 60 });
    const payload = ctx.body ?? {};
    logEvent(type, payload);

    if (type === "order.paid") {
      const orderId = Number(payload.orderId);
      if (!Number.isInteger(orderId) || orderId <= 0) throw new HttpError(400, "orderId required", "bad_field");

      // ── CANONICAL PAYMENT VERIFICATION (SEC-LR03 Task 1) ──
      // The order must exist, carry paid_at, and be in a paid-or-later state
      // in the records authority BEFORE escrow is funded.
      const order = await verifyCanonicalOrder(orderId, {
        paid: true,
        statuses: ["paid", "shipped", "delivered", "completed"],
      });
      // The buyer/seller assertions must match the canonical order.
      if (String(payload.buyer ?? "") !== String(order.buyer_username ?? "") ||
          String(payload.seller ?? "") !== String(order.seller_username ?? "")) {
        throw new HttpError(422, "buyer/seller do not match the records authority", "identity_mismatch");
      }
      // The asserted amounts must equal the canonical money model derived
      // from the authoritative order + auction rows — an inflated or
      // mismatched pair is refused instead of booked.
      const auction = await tbGetAuction(Number(order.auction_id)).catch(() => null);
      const canonical = computeOrderMoney({
        finalPrice: order.final_price as number,
        shippingFee: auction?.shipping_fee ?? 0,
        mode: resolveChargeMode(),
      });
      const eventItemCents = toCents(Number(payload.itemPrice ?? 0));
      const eventShippingCents = toCents(Number(payload.shipping ?? 0));
      if (eventItemCents !== canonical.itemCents || eventShippingCents !== canonical.appliedShippingCents) {
        throw new HttpError(
          422,
          `event amounts (item ${eventItemCents}c + shipping ${eventShippingCents}c) do not match the canonical money model (item ${canonical.itemCents}c + shipping ${canonical.appliedShippingCents}c)`,
          "amount_mismatch",
        );
      }
      // The engine sends itemPrice/shipping already reconciled to the
      // collection, plus collectedCents as the assertion. A caller that only
      // sends an inflated pair is refused by fundEscrow.
      const created = fundEscrow({
        orderId,
        buyer: String(payload.buyer ?? ""),
        seller: String(payload.seller ?? ""),
        itemPriceCents: eventItemCents,
        shippingCents: eventShippingCents,
        collectedCents:
          payload.collectedCents == null ? canonical.chargeCents : Number(payload.collectedCents),
        method: typeof payload.method === "string" ? payload.method : undefined,
        reference: typeof payload.reference === "string" ? payload.reference : undefined,
        actor: "system:engine",
      });
      return { ok: true, handled: "order.paid", ...created };
    }

    if (type === "order.delivered") {
      const orderId = Number(payload.orderId);
      if (!Number.isInteger(orderId)) throw new HttpError(400, "orderId required", "bad_field");
      await verifyCanonicalOrder(orderId, { statuses: ["delivered", "completed"] });
      await ensureFundedFromTrailbase(orderId);
      const opened = startDisputeWindow(orderId, typeof payload.deliveredAt === "string" ? payload.deliveredAt : null);
      return { ok: true, handled: "order.delivered", opened };
    }

    if (type === "order.dispute_window_elapsed") {
      const orderId = Number(payload.orderId);
      if (!Number.isInteger(orderId)) throw new HttpError(400, "orderId required", "bad_field");
      await verifyCanonicalOrder(orderId, { statuses: ["delivered", "completed"] });
      const released = releaseEscrow(orderId, "system:window_elapsed");
      return { ok: true, handled: "order.dispute_window_elapsed", released };
    }

    if (type === "order.cancelled") {
      const orderId = Number(payload.orderId);
      if (!Number.isInteger(orderId)) throw new HttpError(400, "orderId required", "bad_field");
      await verifyCanonicalOrder(orderId, { statuses: ["cancelled"] });
      const cancelled = cancelEscrow(
        orderId,
        "system:engine",
        typeof payload.reason === "string" ? payload.reason : undefined,
      );
      return { ok: true, handled: "order.cancelled", cancelled };
    }

    if (type === "listing.featured") {
      // Gap-8: seller self-service featured listing (sell wizard checkbox).
      // Idempotent: balancedTx "feat-{auctionId}" guards double charges.
      const auctionId = Number(payload.auctionId);
      if (!Number.isInteger(auctionId) || auctionId <= 0) throw new HttpError(400, "auctionId required", "bad_field");
      const seller = String(payload.seller ?? "");
      if (!seller) throw new HttpError(400, "seller required", "bad_field");
      // Canonical evidence: the auction exists, is live, and belongs to the
      // asserted seller in the records authority.
      const auction = await tbGetAuction(auctionId).catch(() => null);
      if (!auction || auction?.id == null) {
        throw new HttpError(422, "auction is unknown to the records authority", "unverified_auction");
      }
      if (String(auction.seller_username ?? "") !== seller) {
        throw new HttpError(422, "seller does not match the records authority", "identity_mismatch");
      }
      if (String(auction.status ?? "") !== "live") {
        throw new HttpError(422, `auction status is '${auction.status}' — only live listings can be featured`, "canonical_state_mismatch");
      }
      const auctionRef = String(payload.auctionRef ?? `auction #${auctionId}`).slice(0, 120);
      const charged = chargeFeaturedFee(seller, auctionRef, `feat-${auctionId}`);
      return { ok: true, handled: "listing.featured", charged, ref: `feat-${auctionId}` };
    }

    // Unknown event types are logged + acknowledged (engine is fire-and-forget).
    return { ok: true, handled: null };
  });

  on("POST", "/internal/refund", (ctx) => {
    // SEC-LR03 Task 1: the static shared token is gone — this surface accepts
    // exactly the VERIFIED trust-service identity (enforced by the index.ts
    // surface allowlist). requireService is defence in depth for the case
    // where the surface table and the route drift apart.
    ctx.requireService("trust");
    const orderId = Number(ctx.body?.orderId);
    if (!Number.isInteger(orderId) || orderId <= 0) throw new HttpError(400, "orderId required", "bad_field");
    const fin = orderFinanceById(orderId);
    if (!fin) throw new HttpError(400, "order is not in the finance system", "no_order_finance");
    const reasonCode = bodyStr(ctx, "reasonCode", { max: 40 }) || "goodwill";
    if (!isReasonCode(reasonCode)) throw new HttpError(400, "unknown reasonCode", "bad_reason");
    const cfg = getConfig();
    const gross = fin.item_price_cents + fin.shipping_cents;
    const maxAmount = fin.status === "holding" || fin.status === "partial" ? fin.escrow_cents : gross - fin.refunded_cents;
    const amountCents = Number(ctx.body?.amountCents) > 0 ? Math.round(Number(ctx.body?.amountCents)) : maxAmount;
    const kind = amountCents >= maxAmount ? "full" : "partial";
    const dual = amountCents > Math.round(cfg.dual_approval_threshold * 100);
    const id = insert(
      `INSERT INTO refunds(order_id, amount_cents, kind, reason_code, reason_note, status, requested_by, dual_approval)
       VALUES(?, ?, ?, ?, ?, 'pending_approval', ?, ?)`,
      [
        orderId,
        Math.min(amountCents, maxAmount),
        kind,
        reasonCode,
        typeof ctx.body?.reasonNote === "string" ? String(ctx.body.reasonNote).slice(0, 400) : null,
        typeof ctx.body?.requestedBy === "string" ? String(ctx.body.requestedBy).slice(0, 60) : "trust-service",
        dual ? 1 : 0,
      ],
    );
    logEvent("internal.refund", { refundId: id, orderId, amountCents });
    return { ok: true, refundId: id, status: "pending_approval" };
  });
}
