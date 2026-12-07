// paynow.ts — Paynow (paynow.co.zw) Web Payments client, server-side only.
//
// Faithful implementation of the documented "Web Payments" interface:
//   1. initiateTransaction — POST form-urlencoded to
//      https://www.paynow.co.zw/interface/initiatetransaction with the
//      fields id, reference, amount, additionalinfo, returnurl, resulturl,
//      authemail, status ("Message"), optional method + phone (mobile
//      money). The response is a url-encoded form: status, browserurl,
//      redirecturl, pollurl, hash — the returned hash is VERIFIED before
//      the response is trusted.
//   2. pollStatus — GET {pollurl} returns a url-encoded body whose status
//      becomes "paid" | "awaiting delivery" (settled), "cancelled" |
//      "cancelled by user" | "disputed" | "failed" (terminal).
//   3. validateCallback — hash check for the fields Paynow POSTs to the
//      merchant resulturl webhook (the API route answers plain "OK").
//
// HASH ALGORITHM (Paynow-documented):
//   paynowHash(values, key):
//     1. concatenate the values in order
//     2. encodeURIComponent() the concatenation
//     3. append the integration key
//     4. MD5 hex digest, UPPERCASE
//
// MOCK / SANDBOX MODE — active whenever PAYNOW_INTEGRATION_ID or
// PAYNOW_INTEGRATION_KEY is absent: an adapter with the exact same response
// shapes and NO network calls. redirecturl points at our hosted sandbox
// page (#/pay/{reference}); the authoritative session state lives in the
// paynow_sessions TrailBase table (written by the /api/paynow/* routes),
// while an in-memory map keeps standalone pollStatus() calls in sync.
//
// Production env vars:
//   PAYNOW_INTEGRATION_ID, PAYNOW_INTEGRATION_KEY,
//   PAYNOW_RETURN_URL (buyer return), PAYNOW_RESULT_URL (server webhook)

import { createHash } from "node:crypto";

const INITIATE_URL = "https://www.paynow.co.zw/interface/initiatetransaction";

/** Fixed field order for initiate requests (Paynow spec). */
const INITIATE_FIELD_ORDER = [
  "id",
  "reference",
  "amount",
  "additionalinfo",
  "returnurl",
  "resulturl",
  "authemail",
  "status",
] as const;

/** Live credentials present (both integration id and key). */
export function credentialsConfigured(): boolean {
  return !!process.env.PAYNOW_INTEGRATION_ID && !!process.env.PAYNOW_INTEGRATION_KEY;
}

/** Sandbox mode — activates when env credentials are absent. */
export function isMockMode(): boolean {
  return !credentialsConfigured();
}

function readFlag(name: string): boolean | null {
  const v = process.env[name];
  if (v == null || v === "") return null;
  const t = String(v).trim().toLowerCase();
  if (t === "1" || t === "true" || t === "yes" || t === "on") return true;
  if (t === "0" || t === "false" || t === "no" || t === "off") return false;
  return null;
}

// ── payment-environment policy (R2 §4) ─────────────────────────────────
//
// The authority tier that governs ALL simulated-settlement surfaces (the
// mock Paynow adapter here, and the trade engine's simulated order:pay —
// mirrored in mini-services/trade-engine/pay-gate.ts, which enforces the
// identical policy independently):
//
//   PAYMENT_ENV=production → simulated settlement prohibited, full stop.
//     No flag can enable it — a real-money deployment's orders settle only
//     through the real gateway (webhook / return-poll / sweep).
//   PAYMENT_ENV=staging → the isolated, non-live-money environment
//     authority for production-mode builds (demo/preview): simulated
//     settlement allowed only with an EXPLICIT PAYNOW_ALLOW_MOCK=1 (BFF)
//     / ALLOW_SIMULATED_PAYMENTS=1 (engine) opt-in.
//   PAYMENT_ENV=dev (default when NODE_ENV≠production) → current dev
//     semantics: explicit flag decides, unset = dev default allowed.
//
// The policy reads server-side process environment only — no
// browser-controlled input can elevate payment authority.

export type PaymentEnv = "production" | "staging" | "dev";

export function paymentEnvironment(): PaymentEnv {
  const raw = String(process.env.PAYMENT_ENV ?? "").trim().toLowerCase();
  if (raw === "production" || raw === "prod") return "production";
  if (raw === "staging") return "staging";
  // Fail closed if a production-mode app is mistakenly labeled "dev".
  // Staging remains a distinct, explicitly opted-in demo environment.
  if (raw === "dev" || raw === "development") {
    return process.env.NODE_ENV === "production" ? "production" : "dev";
  }
  return process.env.NODE_ENV === "production" ? "production" : "dev";
}

/**
 * MOCK PAYMENT SAFETY — whether the sandbox adapter may create/settle
 * sessions on this deployment at all. Fail closed:
 *   · live credentials configured → never (the real gateway is the only
 *     settlement authority);
 *   · payment environment production → never, REGARDLESS of any flag
 *     (R2 §4 — a real-money deployment cannot fall back to the sandbox,
 *     not even via PAYNOW_ALLOW_MOCK=1);
 *   · payment environment staging → only with an explicit PAYNOW_ALLOW_MOCK=1
 *     opt-in (production-mode builds used as isolated demos);
 *   · payment environment dev → sandbox allowed by default, explicit
 *     flag can disable.
 * Without this gate a production deployment with missing Fly secrets would
 * silently serve the sandbox page and approve REAL orders as paid with no
 * money — the mock must never be the fallback for a misconfigured prod.
 */
export function mockPaymentsAllowed(): boolean {
  if (credentialsConfigured()) return false;
  const pe = paymentEnvironment();
  if (pe === "production") return false; // no override exists (R2 §4)
  const explicit = readFlag("PAYNOW_ALLOW_MOCK");
  if (pe === "staging") return explicit === true;
  return explicit == null ? true : explicit;
}

/** Mock credentials — only ever used to sign sandbox-mode responses. */
export const MOCK_INTEGRATION_ID = "1111";
export const MOCK_INTEGRATION_KEY = "Tengasell-Sandbox-Key";

function integrationId(): string {
  return isMockMode() ? MOCK_INTEGRATION_ID : String(process.env.PAYNOW_INTEGRATION_ID);
}

function integrationKey(): string {
  return isMockMode() ? MOCK_INTEGRATION_KEY : String(process.env.PAYNOW_INTEGRATION_KEY);
}

// ── hash ─────────────────────────────────────────────────────────────

/**
 * Paynow hash: concatenate `values` in order, encodeURIComponent the
 * concatenation, append the integration key, MD5, uppercase hex.
 */
export function paynowHash(values: string[], key: string): string {
  const concatenated = values.join("");
  const toSign = encodeURIComponent(concatenated) + key;
  return createHash("md5").update(toSign, "utf8").digest("hex").toUpperCase();
}

/**
 * Hash a field map (poll/callback/response payloads): every value EXCEPT
 * "hash", in the order the fields appear.
 */
function hashFields(fields: Record<string, string>, key: string): string {
  const values: string[] = [];
  for (const [k, v] of Object.entries(fields)) {
    if (k.toLowerCase() === "hash") continue;
    values.push(v);
  }
  return paynowHash(values, key);
}

/** Parse a url-encoded form body, preserving field order (first wins). */
function parseForm(body: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of new URLSearchParams(body)) {
    if (k in out) continue;
    out[k] = v;
  }
  return out;
}

// ── gateway trust boundary ────────────────────────────────────────────

/** Hosts we will ever call for gateway polling (or store as poll URLs). */
const GATEWAY_HOSTS = new Set(["www.paynow.co.zw", "paynow.co.zw"]);

/**
 * Safe destination check for gateway-supplied URLs (pollurl from the
 * initiate response or the resulturl webhook): the sandbox adapter's
 * mock:// scheme, or an https:// URL on a Paynow host. Anything else —
 * http, file, an internal host, a look-alike domain — is rejected and the
 * stored poll URL is left untouched (fail closed: we never fetch it).
 */
export function isSafeGatewayUrl(url: string): boolean {
  if (url.startsWith("mock://")) return true; // sandbox adapter, no network
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" && GATEWAY_HOSTS.has(parsed.hostname);
  } catch {
    return false;
  }
}

// ── initiate ──────────────────────────────────────────────────────────

export interface InitiateTransactionParams {
  reference: string;
  amount: number;
  additionalInfo: string;
  returnUrl: string;
  resultUrl: string;
  authEmail?: string;
  /** "ecocash" | "innbucks" — enables the mobile-money push flow. */
  method?: string;
  /** Buyer mobile number — required with method. */
  phone?: string;
}

export interface InitiateTransactionResult {
  ok: boolean;
  status: string;
  browserUrl: string;
  redirectUrl: string;
  pollUrl: string;
  error?: string;
  hash?: string;
  raw: Record<string, string>;
}

/**
 * Start a Paynow transaction (real gateway, or the sandbox adapter when
 * credentials are absent). The response hash is verified in real mode.
 *
 * Fail closed: when credentials are absent but mock payments are NOT
 * allowed on this deployment (production), the call declines instead of
 * silently opening a sandbox session.
 */
export async function initiateTransaction(
  params: InitiateTransactionParams,
): Promise<InitiateTransactionResult> {
  if (isMockMode()) {
    if (!mockPaymentsAllowed()) {
      return {
        ok: false,
        status: "error",
        browserUrl: "",
        redirectUrl: "",
        pollUrl: "",
        error: "The payment gateway is not configured on this deployment.",
        raw: {},
      };
    }
    return mockInitiate(params);
  }

  const fields: Record<string, string> = {
    id: integrationId(),
    reference: params.reference,
    amount: params.amount.toFixed(2),
    additionalinfo: params.additionalInfo,
    returnurl: params.returnUrl,
    resulturl: params.resultUrl,
    authemail: params.authEmail ?? "",
    status: "Message", // literal required by the web-payments spec
  };
  if (params.method) {
    fields.method = params.method;
    fields.phone = params.phone ?? "";
  }
  // request hash: the field VALUES in the fixed initiate order
  fields.hash = paynowHash(
    INITIATE_FIELD_ORDER.map((k) => fields[k] ?? ""),
    integrationKey(),
  );

  let res: Response;
  try {
    res = await fetch(INITIATE_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(fields).toString(),
      signal: AbortSignal.timeout(15000),
    });
  } catch {
    return {
      ok: false,
      status: "error",
      browserUrl: "",
      redirectUrl: "",
      pollUrl: "",
      error: "Could not reach Paynow — please retry.",
      raw: {},
    };
  }

  const raw = parseForm(await res.text().catch(() => ""));

  // verify the returned hash: all response values except "hash", in order
  if (raw.hash) {
    const expected = hashFields(raw, integrationKey());
    if (expected !== raw.hash.toUpperCase()) {
      return {
        ok: false,
        status: "error",
        browserUrl: "",
        redirectUrl: "",
        pollUrl: "",
        error: "Paynow response hash mismatch.",
        raw,
      };
    }
  }

  const ok = raw.status?.toLowerCase() === "ok";
  return {
    ok,
    status: raw.status ?? "",
    browserUrl: raw.browserurl ?? "",
    redirectUrl: raw.redirecturl ?? "",
    pollUrl: raw.pollurl ?? "",
    error: ok ? undefined : raw.error ?? "Paynow declined the transaction.",
    hash: raw.hash,
    raw,
  };
}

// ── poll ──────────────────────────────────────────────────────────────

export interface PollStatusResult {
  /** Normalized lowercase status. */
  status: string;
  /** "paid" | "awaiting delivery" — funds confirmed / in flight. */
  paid: boolean;
  cancelled: boolean;
  disputed: boolean;
  failed: boolean;
  paynowReference?: string;
  amount?: string;
  raw: Record<string, string>;
}

function isPaidStatus(s: string): boolean {
  const v = s.trim().toLowerCase();
  return v === "paid" || v === "awaiting delivery";
}

function isCancelledStatus(s: string): boolean {
  const v = s.trim().toLowerCase();
  return v === "cancelled" || v === "cancelled by user";
}

/** GET {pollUrl} → parsed url-encoded status (real gateway or sandbox). */
export async function pollStatus(pollUrl: string): Promise<PollStatusResult> {
  if (pollUrl.startsWith("mock://")) return mockPoll(pollUrl);

  let res: Response;
  try {
    res = await fetch(pollUrl, {
      method: "GET",
      headers: { Accept: "application/x-www-form-urlencoded, text/plain" },
      signal: AbortSignal.timeout(10000),
    });
  } catch {
    return {
      status: "error",
      paid: false,
      cancelled: false,
      disputed: false,
      failed: false,
      raw: {},
    };
  }
  const raw = parseForm(await res.text().catch(() => ""));
  const status = String(raw.status ?? "").trim().toLowerCase();
  return {
    status,
    paid: isPaidStatus(status),
    cancelled: isCancelledStatus(status),
    disputed: status === "disputed",
    failed: status === "failed",
    paynowReference: raw.paynowreference,
    amount: raw.amount,
    raw,
  };
}

// ── resulturl webhook ─────────────────────────────────────────────────

/**
 * Validate the hash of the fields Paynow POSTs to the resulturl. `fields`
 * must preserve the order they appeared in the form body.
 */
export function validateCallback(
  fields: Record<string, string>,
  key: string,
): boolean {
  const provided = fields.hash;
  if (!provided) return false;
  return hashFields(fields, key) === provided.toUpperCase();
}

// ── sandbox (mock) adapter — same shapes, no network ──────────────────

interface MockSession {
  reference: string;
  amount: number;
  status: string; // pending | paid | cancelled | failed
  pollUrl: string;
  redirectUrl: string;
}

const mockSessions = new Map<string, MockSession>();

function mockInitiate(params: InitiateTransactionParams): InitiateTransactionResult {
  const session: MockSession = {
    reference: params.reference,
    amount: params.amount,
    status: "pending",
    pollUrl: `mock://poll/${encodeURIComponent(params.reference)}`,
    redirectUrl: `#/pay/${encodeURIComponent(params.reference)}`, // our sandbox page
  };
  mockSessions.set(params.reference, session);

  // exact real-response shape (url-encoded semantics), hash-signed
  const raw: Record<string, string> = {
    status: "ok",
    browserurl: session.redirectUrl,
    redirecturl: session.redirectUrl,
    pollurl: session.pollUrl,
  };
  return {
    ok: true,
    status: "ok",
    browserUrl: session.redirectUrl,
    redirectUrl: session.redirectUrl,
    pollUrl: session.pollUrl,
    hash: hashFields(raw, MOCK_INTEGRATION_KEY),
    raw,
  };
}

function mockPoll(pollUrl: string): PollStatusResult {
  const reference = decodeURIComponent(pollUrl.replace(/^mock:\/\/poll\//, ""));
  const status = mockSessions.get(reference)?.status ?? "pending";
  return {
    status,
    paid: isPaidStatus(status),
    cancelled: isCancelledStatus(status) || status === "failed",
    disputed: status === "disputed",
    failed: status === "failed",
    paynowReference: reference,
    raw: { status, pollurl: pollUrl, reference },
  };
}

/** Keep the in-memory sandbox session in sync (called by the sandbox route). */
export function mockSetStatus(reference: string, status: string): void {
  const session = mockSessions.get(reference);
  if (session) session.status = status;
}
