// POST /api/finance/admin/shipping/[orderId]/disburse → POST :3006/admin/shipping/:orderId/disburse
// §4A disbursement (SEC-LR03 Task 3): moves the custody-held shipping for
// ONE order to the seller. The finance service enforces the version gate —
// refused (409 shipping_policy_required) unless the ACTIVE policy version
// records shipping_recipient = "seller" (the owner's recorded determination,
// stamped as an immutable version at the moment POST /admin/config applied
// it). Replays / concurrent duplicates are refused (already_disbursed).
// Governing document: ops/readiness/SHIPPING-POLICY.md.

import type { NextRequest } from "next/server";
import { adminFinanceProxy, financeJson } from "@/lib/server/finance";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function POST(
  req: NextRequest,
  ctx: { params: Promise<{ orderId: string }> },
) {
  const { orderId } = await ctx.params;
  const order = Number(orderId);
  if (!Number.isInteger(order) || order <= 0) {
    return financeJson({ ok: false, error: "Unknown order." }, 400);
  }
  // No body is required — the action IS the decision; the actor identity
  // comes from the authenticated admin (x-tgs-user on the internal channel).
  const body = await req.json().catch(() => ({}));
  return adminFinanceProxy(req, `/admin/shipping/${order}/disburse`, {
    body: body && typeof body === "object" ? body : {},
  });
}
