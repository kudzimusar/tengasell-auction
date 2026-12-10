// ops/readiness/g6g8/new-account-cert.mjs — TENGASELL-BACKEND-READINESS-01 G6G8
// G7-02 — NEW-ACCOUNT REGISTRATION → LOGIN → PLATFORM-ACCESS CERTIFICATION.
//
// Drives the REAL isolated stack (gateway :4340 → BFF :4330, TrailBase :4310
// via the 3001 transform, trade-engine :3002) and certifies the G6G8 §6.2
// identity contract end-to-end for a GENUINELY NEW account (never a seed):
//
//   N1  unified registration — POST /api/auth/register (username + email +
//       password) → 201; the account is created at the DESIGNATED authority
//       (TrailBase) AND the platform mirror (Prisma) in one request
//   N2  duplicate registration → explicit 409 (idempotent refusal)
//   N3  TrailBase direct login — the credential issued at registration
//       authenticates at the authority (auth_token)
//   N4  BFF gated login — POST /api/auth/login → suspension/MFA gates pass,
//       token issued; the platform mirror is healed (was created in N1)
//   N5  /api/auth/status with the fresh token → the verified session claims
//   N6  PLATFORM SURFACE UNLOCKED — a requireUser()-gated platform route
//       (GET /api/account) answers 200 with the Bearer token. Before the
//       G6G8 §6 bridge this was 401 for EVERY real browser user (no NextAuth
//       session could ever exist). This is the P0 remediation proof.
//   N7  anonymous access to the same route → 401 (fail-closed unchanged)
//   N8  the Prisma platform mirror row exists with handle = username,
//       email as registered, role BUYER, status ACTIVE — and the stored
//       passwordHash is a NON-VERIFIABLE marker (the Prisma hash is no
//       longer an authority; scrypt(our password) must NOT verify)
//   N9  the NextAuth credentials surface authenticates through TrailBase
//       (full CSRF roundtrip: /api/auth/csrf → /api/auth/callback/
//       credentials → session cookie → /api/auth/session with role/handle)
//   N10 wrong password at the BFF gate → 401 (fail-closed)
//
//   node ops/readiness/g6g8/new-account-cert.mjs
import sqlite3 from "node:sqlite";

const GW = "http://127.0.0.1:4340";
const PLATFORM_DB = "/home/z/tgs-integ/staging/db/platform.db";
const SUFFIX = String(Date.now()).slice(-8);
const USERNAME = `uataccount${SUFFIX}`; // alphanumeric-only, TrailBase constraint
const EMAIL = `uat.${SUFFIX}@owner-test.example`;
const PASSWORD = `G6G8-UAT-${SUFFIX}x!`;

const PASS = [];
const FAIL = [];
function check(label, ok, detail = "") {
  console.log(`[${ok ? "PASS" : "FAIL"}] ${label}${detail ? ` — ${detail}` : ""}`);
  (ok ? PASS : FAIL).push(label);
}
const STEP = (name) => console.log(`\n── ${name} ${"─".repeat(Math.max(0, 64 - name.length))}`);

async function gw(path, init = {}) {
  const res = await fetch(`${GW}${path}`, { signal: AbortSignal.timeout(15000), ...init });
  const text = await res.text();
  let body = null;
  try { body = JSON.parse(text); } catch { /* non-json */ }
  return { status: res.status, body, text, headers: res.headers };
}

async function main() {
  console.log(`TENGASELL-BACKEND-READINESS-01 G6G8 — new-account certification @ ${new Date().toISOString()}`);
  console.log(`gateway ${GW} · new identity: ${USERNAME} <${EMAIL}>\n`);

  // ── N1 unified registration through the BFF ──────────────────
  STEP("N1 unified registration — one credential, two stores, one authority");
  {
    const r = await gw("/api/auth/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: USERNAME, email: EMAIL, password: PASSWORD }),
    });
    check("N1 registration returns 201 ok", r.status === 201 && r.body?.ok === true,
      `HTTP ${r.status} · ${JSON.stringify(r.body)?.slice(0, 160)}`);
    const reg = r.body?.data ?? r.body;
    check("N1 the stable username is the registered handle", reg?.handle === USERNAME, `handle ${reg?.handle}`);
    check("N1 the platform mirror was created in the same request", reg?.mirrorPending !== true,
      `mirrorPending ${reg?.mirrorPending}`);
  }

  // ── N2 duplicate registration → 409 ────────────────────
  STEP("N2 duplicate registration is refused (409)");
  {
    const dup = await gw("/api/auth/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: USERNAME, email: EMAIL, password: PASSWORD }),
    });
    check("N2 duplicate registration refused", dup.status === 409, `HTTP ${dup.status} · ${dup.body?.error ?? ""}`);
  }

  // ── N3 the credential authenticates at the designated authority ─────
  STEP("N3 TrailBase direct login with the new credential");
  let tbToken = null;
  {
    const r = await gw(`/api/auth/v1/login?XTransformPort=3001`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: USERNAME, password: PASSWORD }),
    });
    tbToken = r.body?.auth_token ?? null;
    check("N3 the registration credential authenticates at the authority", !!tbToken, `HTTP ${r.status}`);
  }

  // ── N4 the BFF gated login issues the session token ─────────────
  STEP("N4 BFF gated login (suspension/MFA gates) issues the session");
  let bffToken = null;
  {
    const r = await gw("/api/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: USERNAME, password: PASSWORD }),
    });
    bffToken = r.body?.token ?? null;
    check("N4 the BFF login succeeds for the new account", r.status === 200 && !!bffToken, `HTTP ${r.status}`);
  }

  // ── N5 the verified session claims ─────────────────────────────
  STEP("N5 /api/auth/status with the fresh token");
  {
    const r = await gw("/api/auth/status", { headers: { Authorization: `Bearer ${bffToken}` } });
    check("N5 status reports the new identity", r.status === 200 && r.body?.username === USERNAME,
      `HTTP ${r.status} · username ${r.body?.username}`);
    check("N5 the account is not an admin claimant", r.body?.admin === false, `admin ${r.body?.admin}`);
  }

  // ── N6 the P0 remediation proof: platform surface unlocked ─────────
  STEP("N6 PLATFORM SURFACE UNLOCKED — requireUser() route with the Bearer token");
  {
    const r = await gw("/api/account", { headers: { Authorization: `Bearer ${bffToken}` } });
    check("N6 GET /api/account answers 200 with the TrailBase token (was 401 pre-bridge)",
      r.status === 200, `HTTP ${r.status} · ${r.text.slice(0, 140)}`);
    check("N6 the platform route sees the mirror identity (handle match)",
      r.status === 200 && (r.body?.user?.handle === USERNAME || r.text.includes(USERNAME)),
      r.status === 200 ? "handle observed in payload" : "");
  }

  // ── N7 anonymous refusal unchanged ─────────────────────────────
  STEP("N7 anonymous access to the platform surface is still refused");
  {
    const r = await gw("/api/account");
    check("N7 anonymous GET /api/account → 401 (fail-closed unchanged)", r.status === 401, `HTTP ${r.status}`);
  }

  // ── N8 the Prisma platform mirror row ──────────────────────
  STEP("N8 the Prisma platform mirror (roles/status/hash-marker)");
  {
    const db = new sqlite3.DatabaseSync(PLATFORM_DB, { readOnly: true });
    const row = db.prepare('SELECT email, handle, role, status, "passwordHash" AS password_hash FROM User WHERE handle = ?').get(USERNAME);
    db.close();
    check("N8 the mirror row exists keyed by handle = username", !!row, row ? `role ${row.role} · status ${row.status}` : "missing");
    check("N8 the mirror carries the registered email", row?.email === EMAIL, row?.email);
    check("N8 the mirror role is the server-side constant BUYER", row?.role === "BUYER", row?.role);
    check("N8 the mirror status is ACTIVE", row?.status === "ACTIVE", row?.status);
    // the Prisma hash is NOT an authority: verifyPassword(our password) must fail
    const { scryptSync, timingSafeEqual } = await import("node:crypto");
    const [salt, hash] = String(row?.password_hash ?? "").split(":");
    let scryptMatch = false;
    try {
      const h = scryptSync(PASSWORD, salt, 64);
      scryptMatch = timingSafeEqual(h, Buffer.from(hash, "hex"));
    } catch { /* malformed marker */ }
    check("N8 the stored hash does NOT verify our password (Prisma hash is not an authority)", scryptMatch === false,
      scryptMatch ? "UNEXPECTED: Prisma hash verifies" : "non-verifiable marker");
  }

  // ── N9 the NextAuth credentials surface authenticates via TrailBase ─
  STEP("N9 NextAuth credentials roundtrip (CSRF → callback → session cookie)");
  {
    // 1. fetch a CSRF token (sets the next-auth.csrf-token cookie)
    const csrf = await gw("/api/auth/csrf");
    const csrfToken = csrf.body?.csrfToken;
    const setCookies = csrf.headers.getSetCookie?.() ?? [];
    const cookie = (name) => setCookies.map((c) => c.split(";")[0]).find((c) => c.startsWith(`${name}=`));
    const csrfCookie = cookie("next-auth.csrf-token");
    check("N9a the NextAuth CSRF token was issued", !!csrfToken && !!csrfCookie, csrfToken ? "csrf ok" : "missing");

    // 2. submit the credentials (identifier = the TrailBase username)
    const cb = await gw("/api/auth/callback/credentials", {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        ...(csrfCookie ? { Cookie: csrfCookie } : {}),
      },
      body: new URLSearchParams({
        csrfToken,
        email: USERNAME, // the identifier field accepts username OR email
        password: PASSWORD,
        callbackUrl: `${GW}/api/auth/session`,
        json: "true",
      }).toString(),
      redirect: "manual",
    });
    const cbCookies = cb.headers.getSetCookie?.() ?? [];
    const sessionCookie = cbCookies.map((c) => c.split(";")[0]).find((c) => c.startsWith("next-auth.session-token="));
    check("N9b the credentials callback issues a session cookie (authorities agree)",
      cb.status === 200 && !!sessionCookie, `HTTP ${cb.status}${sessionCookie ? " · session cookie issued" : " · NO session cookie"}`);

    // 3. read the session claims with the session cookie
    if (sessionCookie) {
      const allCookies = [csrfCookie, sessionCookie].filter(Boolean).join("; ");
      const sess = await gw("/api/auth/session", { headers: { Cookie: allCookies } });
      const user = sess.body?.user;
      check("N9c the NextAuth session carries the mirror identity claims",
        !!user && user.handle === USERNAME && user.role === "BUYER" && (user.id ?? "") !== "",
        `handle ${user?.handle} · role ${user?.role}`);
    }
  }

  // ── N10 wrong password → 401 (fail-closed) ────────────────
  STEP("N10 wrong password is refused at the BFF gate");
  {
    const r = await gw("/api/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: USERNAME, password: `${PASSWORD}-wrong` }),
    });
    check("N10 wrong password → 401", r.status === 401, `HTTP ${r.status}`);
  }

  console.log(`\n${"─".repeat(72)}\nNEW-ACCOUNT-CERT ${FAIL.length === 0 ? "PASS" : "FAIL"} — ${PASS.length} passed, ${FAIL.length} failed`);
  for (const f of FAIL) console.log(`  FAIL: ${f}`);
  process.exit(FAIL.length === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error("\nNEW-ACCOUNT-CERT ABORTED:", err?.stack ?? err?.message ?? err);
  process.exit(2);
});
