// ── Tengasell identity bridge (G6G8 §6 — identity authority unification) ──
//
// G6G8-01 finding: the published source carried TWO incompletely
// synchronized identity authorities —
//   * TrailBase (login/register, records ACL, trade-engine socket, paynow
//     BFF): the authority every real browser flow actually authenticates
//     against (username + password → auth_token), and
//   * the Prisma platform `User` + NextAuth Credentials surface (email +
//     password → scrypt hash → JWT session) which gated 42 `/api/*` routes
//     that no real browser user could ever reach, because the real sign-in flow
//     never established a NextAuth session.
//
// The single effective identity model implemented here (per the G6G8 §6.2
// required identity contract):
//   * DESIGNATED AUTHENTICATION AUTHORITY — TrailBase. Every password
//     verification (registration, BFF login, NextAuth credentials) goes
//     through TrailBase. The Prisma passwordHash is no longer an authority.
//   * PLATFORM MIRROR — the Prisma `User` row (role/status/consents/
//     preferences/audit) is an idempotent mirror keyed by handle=username,
//     healed on every successful login by ensurePlatformUser().
//   * ROLE MAPPING is server-side only: TrailBase admin=TRUE → ADMIN,
//     everything else → BUYER. No client-selected privileged roles, and no
//     privilege can be elevated from a failed/partial synchronization.
//
// This module is server-side only ("use server" contexts — route handlers,
// NextAuth callbacks). It never imports client code.

import { randomBytes, randomUUID, scryptSync } from "crypto"
import { db } from "@/lib/db"

const TRAILBASE = process.env.TRAILBASE_URL ?? "http://localhost:3001"

/** TrailBase usernames are alphanumeric-only (see depot users.sql note). */
export const USERNAME_RE = /^[a-z0-9]{3,24}$/

/** Derive a TrailBase-safe username from a legacy email/handle input. */
export function deriveUsername(raw: string): string | null {
  const u = String(raw ?? "").toLowerCase().replace(/[^a-z0-9]/g, "")
  if (USERNAME_RE.test(u)) return u
  return null
}

/**
 * A non-verifiable passwordHash marker for mirrored accounts: a valid
 * scrypt-format string whose preimage is an unguessable random UUID. The
 * Prisma hash is NOT an authority for bridged accounts — passwords verify
 * at TrailBase only — so this marker merely satisfies the schema.
 */
function mirrorPasswordMarker(): string {
  const salt = randomBytes(16).toString("hex")
  const hash = scryptSync(randomUUID(), salt, 64).toString("hex")
  return `${salt}:${hash}`
}

/** Bridge-local email for mirrors created without a known email. */
function bridgeEmail(username: string): string {
  return `${username}@bridge.tengasell.local`
}

// ── TrailBase API calls (the designated authentication authority) ─────────

export interface TbLoginResult {
  status: number
  ok: boolean
  data: Record<string, unknown>
}

/** POST /api/auth/v1/register — create the authoritative TrailBase user.
 *
 * The authority identity is the USERNAME (depot `user_identifier:
 * REQUIRE_USERNAME`). The email is deliberately NOT forwarded to the
 * authority in this bridge: a depot without a mail transport (the
 * disposable staging topology — `email {}`) answers a email-carrying
 * registration with 424 Failed Dependency and leaves the user row
 * UNVERIFIED — created but permanently un-login-able, which would break
 * the register→login continuity this bridge exists to guarantee. The
 * email is recorded (uniquely) on the platform mirror instead; a
 * deployment that configures mail delivery can reintroduce
 * authority-side email verification as its own verified flow.
 */
export async function tbRegister(
  username: string,
  password: string,
): Promise<{ ok: boolean; status: number; error?: string }> {
  try {
    const res = await fetch(`${TRAILBASE}/api/auth/v1/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        username,
        password,
        password_repeat: password,
      }),
      signal: AbortSignal.timeout(8000),
    })
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>
    if (res.ok) return { ok: true, status: res.status }
    const msg = typeof data.error === "string" ? data.error : typeof data.detail === "string" ? data.detail : ""
    return { ok: false, status: res.status, error: msg }
  } catch {
    return { ok: false, status: 502, error: "Could not reach the registration service." }
  }
}

/** POST /api/auth/v1/login — verify a credential pair at the authority. */
export async function tbLogin(username: string, password: string): Promise<TbLoginResult> {
  let status = 0
  let data: Record<string, unknown> = {}
  try {
    const res = await fetch(`${TRAILBASE}/api/auth/v1/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username, password }),
      signal: AbortSignal.timeout(8000),
    })
    status = res.status
    data = (await res.json().catch(() => ({}))) as Record<string, unknown>
  } catch {
    return { status: 502, ok: false, data: {} }
  }
  return { status, ok: !!data.auth_token || !!data.mfa_token, data }
}

// ── Platform mirror (idempotent; heals partial synchronizations) ──────────

export interface MirrorOptions {
  email?: string
  name?: string
  /** The authority's admin claim — server-side only role mapping. */
  admin?: boolean
}

/**
 * Ensure a Prisma platform `User` mirror exists for the TrailBase identity
 * `username`, creating it idempotently when missing. Never mutates the
 * role/status of an existing mirror (no privilege elevation from partial
 * synchronization), never resurrects DELETED accounts, and never un-
 * suspends anyone.
 *
 * Returns the live Prisma user (or null when the mirror write fails — the
 * TrailBase account itself remains fully usable; the mirror heals on a
 * later login).
 */
export async function ensurePlatformUser(
  username: string,
  opts: MirrorOptions = {},
): Promise<import("@prisma/client").User | null> {
  const handle = username.trim().toLowerCase()
  if (!USERNAME_RE.test(handle)) return null

  const existing = await db.user.findUnique({ where: { handle } }).catch(() => null)
  if (existing) return existing

  // Email resolution: the caller's real email when provided and still
  // free; otherwise the deterministic bridge address (unique per handle).
  let email = opts.email?.toLowerCase().trim() || bridgeEmail(handle)
  const clash = await db.user.findUnique({ where: { email } }).catch(() => null)
  if (clash && clash.handle !== handle) email = bridgeEmail(handle)

  try {
    return await db.user.create({
      data: {
        email,
        handle,
        name: opts.name || handle,
        passwordHash: mirrorPasswordMarker(),
        role: opts.admin === true ? "ADMIN" : "BUYER",
        status: "ACTIVE",
      },
    })
  } catch {
    // Lost a creation race (or the derived email collided) — re-read.
    return await db.user.findUnique({ where: { handle } }).catch(() => null)
  }
}
