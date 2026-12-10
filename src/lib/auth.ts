import type { NextAuthOptions } from "next-auth"
import Credentials from "next-auth/providers/credentials"
import { db } from "@/lib/db"
import { ensurePlatformUser, tbLogin } from "@/lib/server/identity-bridge"

// ── Tengasell NextAuth configuration (G6G8 §6 identity bridge) ──────────
//
// Password verification is delegated to the DESIGNATED authentication
// authority (TrailBase) — the same authority the marketplace sign-in, the
// records API, the trade-engine socket and the paynow BFF route use. The
// Prisma passwordHash is no longer an authority for anyone: bridged
// accounts carry a non-verifiable mirror marker, and credential checks
// always round-trip to TrailBase.
//
// The identifier field accepts EITHER the account username or the email
// recorded at registration (email → platform mirror → handle → username).
// On success the platform mirror is healed (idempotent
// ensurePlatformUser) and the session claims (id/role/handle) come from
// the platform mirror, so role-gated platform routes see one consistent
// account identity across both stores.

export const authOptions: NextAuthOptions = {
  providers: [
    Credentials({
      name: "Tengasell",
      credentials: { email: { label: "Email or username", type: "text" }, password: { label: "Password", type: "password" } },
      async authorize(credentials, req) {
        if (!credentials?.email || !credentials.password) return null
        const identifier = String(credentials.email).toLowerCase().trim()
        const ip = (req?.headers?.["x-forwarded-for"] as string)?.split(",")[0]?.trim() || "local"
        const log = (kind: string) =>
          db.authEvent.create({ data: { email: identifier, kind, ip } }).catch(() => undefined)

        // Resolve the TrailBase username: direct, or via the platform
        // mirror's email → handle mapping.
        let username = identifier
        if (identifier.includes("@")) {
          const mirror = await db.user.findUnique({ where: { email: identifier } }).catch(() => null)
          if (!mirror) { await log("LOGIN_FAIL"); return null }
          username = mirror.handle
        }

        // Verify the credential at the designated authority.
        const tb = await tbLogin(username, String(credentials.password))
        const token = typeof tb.data.auth_token === "string" ? tb.data.auth_token : null
        const mfaChallenge = typeof tb.data.mfa_token === "string" ? tb.data.mfa_token : null
        if (!((tb.status === 200 || tb.status === 403) && (token || mfaChallenge))) {
          await log("LOGIN_FAIL")
          return null
        }
        // MFA-gated accounts must complete the code step at the authority
        // before any platform session is issued (fail-closed here).
        if (!token) { await log("MFA_REQUIRED"); return null }

        // Heal/resolve the platform mirror; enforce its status gates.
        const user = await ensurePlatformUser(username).catch(() => null)
        if (!user || user.status === "DELETED") { await log("LOGIN_FAIL"); return null }
        if (user.status === "SUSPENDED" || user.status === "BANNED") { await log("LOCKOUT"); return null }

        await log("LOGIN_OK")
        await db.user.update({ where: { id: user.id }, data: { lastLoginAt: new Date(), riskScore: 0 } }).catch(() => undefined)
        await db.sessionRecord.create({ data: { userId: user.id, ip } }).catch(() => undefined)
        return { id: user.id, email: user.email, name: user.name, role: user.role, handle: user.handle, stepUp: false }
      },
    }),
  ],
  session: { strategy: "jwt", maxAge: 24 * 60 * 60 },
  pages: { signIn: "/" },
  callbacks: {
    async jwt({ token, user }) {
      if (user) {
        token.id = user.id
        token.role = (user as { role?: string }).role
        token.handle = (user as { handle?: string }).handle
        token.stepUp = false
      }
      return token
    },
    async session({ session, token }) {
      if (session.user) {
        ;(session.user as Record<string, unknown>).id = token.id as string
        ;(session.user as Record<string, unknown>).role = token.role as string
        ;(session.user as Record<string, unknown>).handle = token.handle as string
        ;(session.user as Record<string, unknown>).stepUp = token.stepUp as boolean
      }
      return session
    },
  },
  secret: process.env.NEXTAUTH_SECRET || "tengasell-dev-secret-change-in-production",
}
