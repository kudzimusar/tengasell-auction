// service-auth.ts — VERIFIABLE INTERNAL SERVICE IDENTITY (SEC-LR03 Task 1).
//
// The finance-service trusts exactly one thing: a request whose HMAC-SHA256
// signature was computed over the canonical request material with the shared
// `TGS_SERVICES_SECRET`. The asserted `x-tgs-user` / `x-tgs-admin` headers
// stay as the USER identity the BFF vouches for, but they are only honoured
// INSIDE a channel that already proved a legitimate internal caller — they
// are never sufficient on their own again.
//
// Canonical signature material (v1):
//   service \n ts \n nonce \n METHOD \n path \n sha256hex(rawBody)
//
//   · service   caller identity: "bff" | "trade-engine" | "trust"
//   · ts        unix epoch seconds (±300s window; replay fencing)
//   · nonce     ≥16 hex chars, random per request (single-use, replay proof)
//   · path      url.pathname exactly as requested (query excluded)
//   · rawBody   the exact bytes sent ("" when none)
//
// This module is PURE (node:crypto only) so the SAME code is importable by
// every runtime in the programme: the bun microservices, the Next.js BFF
// (webpack/Node), and vitest. The finance-service verifier adds the
// database-backed nonce store and fail-closed secret policy on top.
//
// Fail-closed secret policy: `TGS_SERVICES_SECRET` unset or shorter than 16
// chars ⇒ NO authenticated internal surface answers at all — there is no
// development fallback. Stacks that need the surface must provision a real
// secret (see ops/readiness/stack.env).

import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export type ServiceId = "bff" | "trade-engine" | "trust";

/** The only service identities the finance-service will ever accept. */
export const KNOWN_SERVICES: readonly ServiceId[] = ["bff", "trade-engine", "trust"];

export const SECRET_ENV = "TGS_SERVICES_SECRET";

/** Signature clock window (both directions, seconds). */
export const CLOCK_WINDOW_SECONDS = 300;

/** Headers carrying the service identity. The public gateway strips ALL of
 *  these from browser traffic (scripts/gateway-rules.mjs INTERNAL_HEADERS),
 *  so a browser can never present a service identity through the edge. */
export const SERVICE_AUTH_HEADERS = ["x-tgs-service", "x-tgs-ts", "x-tgs-nonce", "x-tgs-sig"] as const;

/**
 * Load and enforce the shared secret. Fail-closed policy: unset or shorter
 * than 16 chars ⇒ null ⇒ every authenticated internal surface refuses to
 * answer (the finance-service treats that as 503 unavailable). There is NO
 * development fallback value — a stack that wants the surface provisions a
 * real secret.
 */
export function loadSecret(env: Record<string, string | undefined> = process.env): string | null {
  const s = env[SECRET_ENV] ?? "";
  return s.length >= 16 ? s : null;
}

export interface ServiceAuthMaterial {
  service: string;
  ts: string;
  nonce: string;
  method: string;
  path: string;
  /** exact request body bytes; "" when the request has no body */
  rawBody?: string | null;
}

/** The canonical string that is signed. Query string is deliberately NOT
 *  part of the material: the path + body digest bind the money-relevant
 *  content; query is transport detail. */
export function canonicalMaterial(m: ServiceAuthMaterial): string {
  return [
    m.service,
    m.ts,
    m.nonce,
    m.method.toUpperCase(),
    m.path,
    createHash("sha256").update(m.rawBody ?? "", "utf8").digest("hex"),
  ].join("\n");
}

/** HMAC-SHA256(secret, canonicalMaterial) — hex. */
export function computeSignature(secret: string, m: ServiceAuthMaterial): string {
  return createHmac("sha256", secret).update(canonicalMaterial(m), "utf8").digest("hex");
}

export interface SignedHeaders {
  "x-tgs-service": string;
  "x-tgs-ts": string;
  "x-tgs-nonce": string;
  "x-tgs-sig": string;
}

/** Sign one request as a service identity. Returns the four headers to
 *  attach. The caller MUST send `body` EXACTLY as the string signed here. */
export function signInternalRequest(
  secret: string,
  input: { service: ServiceId; method: string; path: string; body?: string | null },
): SignedHeaders {
  const ts = String(Math.floor(Date.now() / 1000));
  const nonce = randomBytes(16).toString("hex");
  const sig = computeSignature(secret, {
    service: input.service,
    ts,
    nonce,
    method: input.method,
    path: input.path,
    rawBody: input.body ?? "",
  });
  return {
    "x-tgs-service": input.service,
    "x-tgs-ts": ts,
    "x-tgs-nonce": nonce,
    "x-tgs-sig": sig,
  };
}

export type VerifyFailure =
  | "secret_not_configured"
  | "missing_headers"
  | "unknown_service"
  | "bad_timestamp"
  | "stale_timestamp"
  | "bad_nonce"
  | "bad_signature";

export interface VerifyOutcome {
  ok: boolean;
  service?: ServiceId;
  reason?: VerifyFailure;
}

/** Verify the signature side (identity + clock + HMAC). Single-use nonce
 *  replay fencing is the verifier's database responsibility — this function
 *  only checks that the nonce is well-formed. */
export function verifyServiceSignature(
  secret: string | null,
  headers: Record<string, string | null | undefined>,
  m: { method: string; path: string; rawBody?: string | null },
  nowMs: number = Date.now(),
): VerifyOutcome {
  if (secret == null || secret.length < 16) return { ok: false, reason: "secret_not_configured" };
  const service = headers["x-tgs-service"];
  const ts = headers["x-tgs-ts"];
  const nonce = headers["x-tgs-nonce"];
  const sig = headers["x-tgs-sig"];
  if (!service || !ts || !nonce || !sig) return { ok: false, reason: "missing_headers" };
  if (!(KNOWN_SERVICES as readonly string[]).includes(service)) {
    return { ok: false, reason: "unknown_service" };
  }
  if (!/^\d{1,12}$/.test(ts)) return { ok: false, reason: "bad_timestamp" };
  const delta = Math.abs(Math.floor(nowMs / 1000) - Number(ts));
  if (delta > CLOCK_WINDOW_SECONDS) return { ok: false, reason: "stale_timestamp" };
  if (!/^[0-9a-fA-F]{16,64}$/.test(nonce)) return { ok: false, reason: "bad_nonce" };
  if (!/^[0-9a-fA-F]{64}$/.test(sig)) return { ok: false, reason: "bad_signature" };

  const expected = computeSignature(secret, { service, ts, nonce, method: m.method, path: m.path, rawBody: m.rawBody });
  const a = Buffer.from(sig.toLowerCase(), "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length || !timingSafeEqual(a, b)) return { ok: false, reason: "bad_signature" };
  return { ok: true, service: service as ServiceId };
}
