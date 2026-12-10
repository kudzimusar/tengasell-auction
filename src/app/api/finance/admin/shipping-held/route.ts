// GET /api/finance/admin/shipping-held → GET :3006/admin/shipping-held
// §4A shipping custody visibility (SEC-LR03 Task 3): every released order
// whose governing policy was platform_hold keeps its shipping portion in
// shipping_liability:<orderId> — this lists those orders, the custody total,
// the governing shipping-recipient per order and the ACTIVE policy version
// in force. Governing document: ops/readiness/SHIPPING-POLICY.md.

import type { NextRequest } from "next/server";
import { adminFinanceProxy } from "@/lib/server/finance";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(req: NextRequest) {
  const search = new URL(req.url).search;
  return adminFinanceProxy(req, "/admin/shipping-held" + search);
}
