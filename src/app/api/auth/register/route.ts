import { NextRequest } from "next/server"
import { z } from "zod"
import { db } from "@/lib/db"
import { ok, fail, ctxFrom, parseBody, audit } from "@/lib/server/api"
import { ensurePlatformUser, tbRegister, deriveUsername, USERNAME_RE } from "@/lib/server/identity-bridge"

// POST /api/auth/register — G6G8 §6 unified registration.
//
// One account, one credential, two stores, ONE authority:
//   1. TrailBase creates the authoritative login identity (username +
//      password + email) — the designated authentication authority.
//   2. The Prisma platform `User` mirror is created for the platform
//      surface (roles, consents, preferences, audit). Its handle IS the
//      TrailBase username — the stable cross-store account identity.
//
// Identity contract (G6G8 §6.2): idempotent account creation; duplicate
// registration → explicit 409; role is the server-side constant BUYER (no
// client-selected privileged roles); if the secondary mirror write fails
// after the authority succeeded, the account is STILL usable and the
// mirror is healed on the next successful login (ensurePlatformUser) — a
// failed synchronization can never delete the credential or elevate
// privileges.
//
// Backward compatibility: legacy callers that posted {email, password,
// name, handle} without a username keep working — the username is derived
// from the handle/email prefix (alphanumeric-only, TrailBase constraint).

const schema = z.object({
  username: z.string().regex(USERNAME_RE).optional(),
  email: z.string().email().max(200),
  password: z.string().min(8).max(100),
  name: z.string().min(2).max(60).optional(),
  handle: z.string().regex(/^[a-z0-9_]{3,20}$/).optional(),
  locale: z.enum(["en", "ja"]).optional(),
})

export async function POST(req: NextRequest) {
  const { requestId, ip } = ctxFrom(req)
  const { data, error } = await parseBody(req, schema)
  if (error) return error
  const email = data.email.toLowerCase().trim()

  // The stable username: explicit, or derived for legacy callers.
  const username = data.username ?? deriveUsername(data.handle ?? email.split("@")[0])
  if (!username) {
    return fail(
      "Choose a username of 3–24 letters and numbers only (no spaces or symbols).",
      400,
      requestId,
    )
  }

  // Pre-checks (fast, friendly) — the authority responses below remain the
  // final arbiter for duplicates.
  const existingEmail = await db.user.findUnique({ where: { email } })
  if (existingEmail) return fail("An account with this email already exists", 409, requestId)
  const existingHandle = await db.user.findUnique({ where: { handle: username } })
  if (existingHandle) return fail("An account with this username already exists", 409, requestId)

  // 1. create the authoritative TrailBase identity (username + password —
  //    the username is the login identifier under the depot's
  //    REQUIRE_USERNAME policy; the email is recorded on the platform
  //    mirror in step 2, never forwarded to the authority: a depot without
  //    a mail transport refuses email-carrying registrations with 424 and
  //    leaves the user un-login-able — see identity-bridge.ts tbRegister)
  const tb = await tbRegister(username, data.password)
  if (!tb.ok) {
    if (tb.status === 400 || tb.status === 409 || tb.status === 422) {
      const dup = /exist|taken|already|unique/i.test(tb.error ?? "")
      return fail(
        dup ? "That username is already registered." : (tb.error || "Registration was refused by the identity service."),
        409,
        requestId,
      )
    }
    return fail("Could not reach the registration service. Please try again.", 502, requestId)
  }

  // 2. create the platform mirror (roles/consents/preferences)
  let mirrorPending = false
  let user: import("@prisma/client").User | null = null
  try {
    user = await ensurePlatformUser(username, {
      email,
      name: data.name,
    })
  } catch {
    user = null
  }
  if (!user) mirrorPending = true // healed on the next successful login

  if (user) {
    await db.consentRecord.create({
      data: { userId: user.id, purpose: "TERMS", granted: true, source: "signup", grantedAt: new Date(), evidence: "signup-checkbox" },
    }).catch(() => undefined)
    // Default notification preferences: transactional ON, marketing OFF (privacy-by-default)
    for (const ev of ["OUTBID", "WIN", "ORDER", "SHIP", "MSG"]) {
      for (const ch of ["EMAIL", "INAPP"]) {
        await db.notificationPref.create({ data: { userId: user.id, channel: ch, event: ev, enabled: true } }).catch(() => undefined)
      }
    }
    for (const ch of ["EMAIL", "INAPP"]) {
      await db.notificationPref.create({ data: { userId: user.id, channel: ch, event: "MARKETING", enabled: false } }).catch(() => undefined)
    }
  }

  await audit({ actorId: user?.id, actorRole: "BUYER", action: "user.register", targetType: "USER", targetId: user?.id, requestId, ip })
  return ok(
    { id: user?.id, email, handle: username, username, mirrorPending },
    requestId,
    201,
  )
}
