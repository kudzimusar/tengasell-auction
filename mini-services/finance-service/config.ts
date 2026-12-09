import { resolveServicePort } from "../service-port";
// finance-service configuration — hardcoded port + db path (MSCS 12-b §B),
// TrailBase admin credentials (same convention as trade-engine) and the
// DEFAULT money model config (§G). Runtime overrides live in the `config`
// table and are managed via GET/POST /admin/config.

// Service-scoped port: see the note in the trade engine. PORT belongs to the
// public gateway in the container, so it must never be inherited here.
export const PORT = resolveServicePort(process.env, "FINANCE_PORT", 3006);
/** Internal money service — loopback only, never network-facing. */
export const HOST = process.env.FINANCE_HOST ?? "127.0.0.1";
export const DB_PATH =
  process.env.FINANCE_DB_PATH ?? "/home/z/my-project/db/finance.db";

export const TRAILBASE = process.env.TRAILBASE_URL ?? "http://localhost:3001";
export const ADMIN_USERNAME = process.env.ADMIN_USERNAME ?? "admin";

// SEC-LR03 Task 1 — NO DEFAULT ADMIN PASSWORD. The old fallback
// ("Tengasell#2025") was a shipped, publicly-known credential: anyone who
// could reach the service could drive the TrailBase admin API as the
// finance service. There is no development fallback any more — mirrors the
// trade-engine fail-closed service identity fix (commit 0aab594). When unset,
// reconciliation reads against TrailBase fail loudly and the 60s sweep
// degrades to its no-TrailBase path instead of silently authenticating.
export const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD ?? "";

// SEC-LR03 Task 1 — the shared static internal token (`x-tgs-internal`,
// default "tengasell-internal-v1") is REMOVED. Internal event submission is
// now a verifiable HMAC service identity (mini-services/service-auth.ts,
// TGS_SERVICES_SECRET) with a database-enforced single-use nonce. The
// trust-service ↔ finance surface (/internal/refund) accepts exactly the
// "trust" service identity, signed per request.

// ── Default money model (§G MONEY MODEL, canonical) ─────────────────────
// Values are stored in the config table as JSON on first boot and are
// editable at runtime; units: fee_pct/vat_pct are fractions, fee_cap /
// featured_fee / payout_min / dual_approval_threshold are USD, escrow_days
// is days, currency is the display/reporting currency.
//
// READINESS-01 commercial policy (versioned — see money.ts
// `commercial_policy_versions`):
//   · fee_pct 0.05 — PROVISIONAL 5% commission on the WINNING BID only
//     (never on shipping; shipping is the buyer's courier liability and
//     is tracked separately — see shipping_recipient below).
//   · vat_pct 0 — EXPLICIT SYNTHETIC 0% TAX PLACEHOLDER: no tax authority
//     has been certified for TengaSell, so the placeholder books no VAT.
//     Setting it to a real rate is an owner decision that will be recorded
//     as a NEW policy version — historical versions are preserved, never
//     mutated.
//   · shipping_recipient "platform_hold" — SEC-LR03 Task 3 (§4A): at
//     escrow release the shipping portion is NOT credited to the seller
//     by default. It moves to a per-order `shipping_liability:<orderId>`
//     account and stays there until the responsible party and the
//     disbursement arrangement are established by an explicit, versioned
//     shipping-recipient policy (ops/readiness/SHIPPING-POLICY.md). The
//     previous automatic seller credit of shipping was a policy conflict
//     with §4A — documented, reconciled, and now version-gated.
export const DEFAULT_CONFIG = {
  fee_pct: 0.05,
  fee_cap: 50,
  featured_fee: 2,
  vat_pct: 0,
  payout_min: 10,
  dual_approval_threshold: 100,
  escrow_days: 7,
  currency: "USD",
  /** Refunds up to this USD amount auto-process when raised by an admin. */
  refund_auto_max: 20,
  /** §4A shipping custody: "platform_hold" (default) | "seller". */
  shipping_recipient: "platform_hold",
} as const;

export const ALLOWED_CONFIG_KEYS = [
  "fee_pct",
  "fee_cap",
  "featured_fee",
  "vat_pct",
  "payout_min",
  "dual_approval_threshold",
  "escrow_days",
  "currency",
  "refund_auto_max",
  "shipping_recipient",
] as const;

/** Legal values for the versioned shipping-recipient policy field. */
export const SHIPPING_RECIPIENTS = ["platform_hold", "seller"] as const;
export type ShippingRecipient = (typeof SHIPPING_RECIPIENTS)[number];
