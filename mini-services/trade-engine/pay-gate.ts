// pay-gate.ts — trade-engine side of the R6 mock/live payment safety,
// hardened by the R2 §4 payment-environment policy.
//
// The engine's `order:pay` RPC settles orders for the "classic" methods
// (EcoCash direct / ZIPIT / card forms / PayPal / COD) — none of which
// move real money. A real-money production deployment must not be able to
// confirm a payment through ANY simulated path, so the gate resolves an
// explicit payment environment first:
//
//   PAYMENT_ENV  (or NODE_ENV when unset)
//     "production"  → simulated settlement is prohibited, full stop —
//                     ALLOW_SIMULATED_PAYMENTS is ignored, and so is
//                     every other flag. Real orders settle only through
//                     the Paynow gateway (webhook / poll / sweep).
//     "staging"     → an isolated, non-live-money environment authority
//                     for production-mode builds used for demos/previews:
//                     simulated settlement is allowed ONLY when
//                     ALLOW_SIMULATED_PAYMENTS=1 is ALSO set explicitly.
//                     This authority is separate from live production and
//                     cannot be mistaken for it.
//     "dev"         → ALLOW_SIMULATED_PAYMENTS unset → allowed (default);
//                     an explicit flag value decides otherwise.
//
// No browser-controlled input can elevate payment authority: the policy
// reads server-side process environment only (the BFF spawns the engine
// with explicit values and re-evaluates the same policy on its side).

/** Payment environment — the authority tier that governs simulated settlement. */
export type PaymentEnv = "production" | "staging" | "dev";

/** Parse ALLOW_SIMULATED_PAYMENTS-style flags (null = unset). */
function explicitFlag(env: NodeJS.ProcessEnv): boolean | null {
  const v = env.ALLOW_SIMULATED_PAYMENTS;
  if (v == null || v === "") return null;
  const t = String(v).trim().toLowerCase();
  if (t === "1" || t === "true" || t === "yes" || t === "on") return true;
  if (t === "0" || t === "false" || t === "no" || t === "off") return false;
  return null;
}

/**
 * Resolve the payment environment:
 *   PAYMENT_ENV=production|staging|dev wins (explicit authority);
 *   otherwise NODE_ENV=production → production, else dev. NODE_ENV is read
 *   from the passed env with the ambient process env as fallback (the gate
 *   is unit-tested with partial env objects over a stubbed NODE_ENV).
 * Anything unparseable falls back to NODE_ENV-derived (fail-closed side).
 */
export function paymentEnvironment(env: NodeJS.ProcessEnv = process.env): PaymentEnv {
  const raw = String(env.PAYMENT_ENV ?? "").trim().toLowerCase();
  if (raw === "production" || raw === "prod") return "production";
  if (raw === "staging") return "staging";
  const nodeEnv = env.NODE_ENV ?? process.env.NODE_ENV;
  // A production-mode app must not silently downgrade to permissive "dev"
  // simulated settlement. Only the explicit staging authority may opt in.
  if (raw === "dev" || raw === "development") {
    return nodeEnv === "production" ? "production" : "dev";
  }
  return nodeEnv === "production" ? "production" : "dev";
}

/**
 * Whether the engine may settle orders via simulated (non-gateway) methods.
 * Production NEVER allows it, regardless of any flag (R2 §4).
 */
export function simulatedPaymentsAllowed(env: NodeJS.ProcessEnv = process.env): boolean {
  const pe = paymentEnvironment(env);
  if (pe === "production") return false; // fail closed — no override exists
  const explicit = explicitFlag(env);
  if (pe === "staging") {
    // production-mode build used as an isolated demo: requires the explicit
    // opt-in flag; unset or disabled means blocked.
    return explicit === true;
  }
  // dev: explicit flag decides; unset keeps the dev default (allowed).
  return explicit == null ? true : explicit;
}
