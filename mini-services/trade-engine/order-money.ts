// order-money.ts — THE canonical money model for an order.
//
// Every plane that touches money must derive its numbers from here, so that
// what the buyer is charged, what the payment record says, what escrow holds
// and what the ledger books can never drift apart:
//
//   • the BFF before opening a gateway session  (amount charged)
//   • the trade engine when settling an order   (payment record + escrow)
//   • the finance service when funding escrow   (ledger legs)
//
// The historical defect: `initiate` charged `orders.final_price` (the win
// price) while `order:pay` funded escrow with `final_price + shipping`, so the
// marketplace held US$41 of liability against a US$33 collection.
//
// Two authorities exist, and only one may be active at a time:
//
//   mode = "order_total"   charge = item + shipping   (§G: buyer pays win
//                          price + shipping). Canonical, self-consistent.
//   mode = "final_price"   charge = item only (the long-standing production
//                          behaviour). Preserved as the default so this change
//                          does not alter live pricing without the Owner's
//                          authorization; escrow then equals the collection,
//                          which removes the unbacked liability.
//
// INVARIANT (tested): escrowCents === chargeCents, always, in both modes.
// `coherent` reports whether the charge also equals the contract total; when
// false, shipping is not being collected and is therefore not escrowed.

export type ChargeMode = "order_total" | "final_price";

export interface OrderMoney {
  /** win price, in cents */
  itemCents: number;
  /** the auction's shipping fee, in cents (the contract's shipping term) */
  shippingCents: number;
  /** item + shipping — what §G says the buyer owes */
  totalCents: number;
  /** what the gateway is asked to collect, and what the payment record says */
  chargeCents: number;
  /** what escrow must hold — by construction equal to chargeCents */
  escrowCents: number;
  /** shipping actually included in the charge (0 when the item price alone is charged) */
  appliedShippingCents: number;
  /** shipping owed but not collected */
  uncollectedShippingCents: number;
  mode: ChargeMode;
  /** true when the charge equals the contract total */
  coherent: boolean;
}

const toCents = (v: number | string | null | undefined): number => {
  const n = Number(v ?? 0);
  if (!Number.isFinite(n)) return 0;
  return Math.round(n * 100);
};

/** Resolve the charge authority. Anything unrecognised stays on the safe default. */
export function resolveChargeMode(env: Record<string, string | undefined> = process.env): ChargeMode {
  const raw = String(env.PAYMENT_CHARGE_MODE ?? "").trim().toLowerCase();
  if (raw === "order_total" || raw === "order-total" || raw === "total") return "order_total";
  return "final_price";
}

/**
 * Compute the money for one order. Pure: safe to call from the BFF, the engine
 * and tests with identical results.
 */
export function computeOrderMoney(input: {
  finalPrice: number | string;
  shippingFee?: number | string | null;
  mode?: ChargeMode;
}): OrderMoney {
  const itemCents = Math.max(0, toCents(input.finalPrice));
  const shippingCents = Math.max(0, toCents(input.shippingFee));
  const totalCents = itemCents + shippingCents;
  const mode: ChargeMode = input.mode ?? "final_price";

  const chargeCents = mode === "order_total" ? totalCents : itemCents;
  const appliedShippingCents = Math.max(0, chargeCents - itemCents);
  const uncollectedShippingCents = Math.max(0, totalCents - chargeCents);

  return {
    itemCents,
    shippingCents,
    totalCents,
    chargeCents,
    escrowCents: chargeCents,
    appliedShippingCents,
    uncollectedShippingCents,
    mode,
    coherent: chargeCents === totalCents,
  };
}

/**
 * Idempotency key for an order's escrow posting. Two settlement attempts for
 * the same order must collide on this key so the second one is a no-op.
 */
export function escrowKey(orderId: number): string {
  return `ESC-${orderId}`;
}

/**
 * Whether a string looks like a personal phone number rather than a payment
 * reference. Used to keep PII out of payment records and receipts.
 */
export function looksLikePhone(value: string | null | undefined): boolean {
  const v = String(value ?? "").replace(/[\s()-]/g, "");
  return /^\+?\d{9,15}$/.test(v);
}

/**
 * A non-sensitive settlement reference. Gateway references (Paynow's
 * `TS-ORD…`) are preserved verbatim; anything else that looks like a phone
 * number — or is missing — is replaced with a synthetic reference.
 */
export function settlementReference(input: {
  method: string;
  orderId: number;
  supplied?: string | null;
}): string {
  const supplied = String(input.supplied ?? "").trim();
  const isGatewayRef = /^TS-[A-Z0-9]{4}-\d+$/.test(supplied);
  if (supplied && (isGatewayRef || !looksLikePhone(supplied))) return supplied;
  const method = (input.method || "pay").toUpperCase().slice(0, 8);
  return `${method}-ORD${input.orderId}-${Math.floor(Math.random() * 900000 + 100000)}`;
}
