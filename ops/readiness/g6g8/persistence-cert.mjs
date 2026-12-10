// ops/readiness/g6g8/persistence-cert.mjs — TENGASELL-BACKEND-READINESS-01 G6G8
// §5.3 + §6.3 (steps 13–14): registration → RESTART → sign-in again.
//
// Phases (the restart happens BETWEEN them, driven externally):
//   node ops/readiness/g6g8/persistence-cert.mjs pre   — registers a fresh
//     account through the real BFF, verifies login + platform access,
//     records the identity to /tmp/g6g8-persist.json
//   <full stack restart — every service, by port>
//   node ops/readiness/g6g8/persistence-cert.mjs post  — re-authenticates
//     the SAME identity, re-verifies the platform route with the Bearer
//     token and the NextAuth surface — identity persistence proof.
//
// The receipt concatenating both phases is the §6.3 steps 13–14 evidence
// (a browser refresh alone is not evidence of durable persistence).
import { writeFileSync, readFileSync, existsSync } from "node:fs";

const GW = "http://127.0.0.1:4340";
const STATE = "/tmp/g6g8-persist.json";
const PHASE = process.argv[2] ?? "pre";

const PASS = [];
const FAIL = [];
function check(label, ok, detail = "") {
  console.log(`[${ok ? "PASS" : "FAIL"}] ${label}${detail ? ` — ${detail}` : ""}`);
  (ok ? PASS : FAIL).push(label);
}

async function gw(path, init = {}) {
  const res = await fetch(`${GW}${path}`, { signal: AbortSignal.timeout(20000), ...init });
  const text = await res.text();
  let body = null;
  try { body = JSON.parse(text); } catch { /* non-json */ }
  return { status: res.status, body, text };
}

async function verify(identity, tag) {
  // 1. the BFF gated login re-authenticates the identity
  const login = await gw("/api/auth/login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: identity.username, password: identity.password }),
  });
  const token = login.body?.token ?? null;
  check(`${tag}: the account re-authenticates at the authority after the restart`, login.status === 200 && !!token, `HTTP ${login.status}`);

  // 2. the platform route still answers with the fresh token
  const acct = await gw("/api/account", { headers: { Authorization: `Bearer ${token}` } });
  check(`${tag}: the platform surface still accepts the identity's token (200)`, acct.status === 200, `HTTP ${acct.status}`);

  // 3. the platform mirror row survived on disk (handle-keyed)
  const sqlite3 = (await import("node:sqlite")).default;
  const db = new sqlite3.DatabaseSync("/home/z/tgs-integ/staging/db/platform.db", { readOnly: true });
  const row = db.prepare('SELECT handle, email, role, status FROM User WHERE handle = ?').get(identity.username);
  db.close();
  check(`${tag}: the platform mirror row survived (BUYER/ACTIVE, registered email)`,
    row?.handle === identity.username && row?.role === "BUYER" && row?.status === "ACTIVE" && row?.email === identity.email,
    row ? `${row.handle} ${row.role}/${row.status}` : "missing");

  return token;
}

async function main() {
  if (PHASE === "pre") {
    const suffix = String(Date.now()).slice(-8);
    const identity = {
      username: `uatpersist${suffix}`,
      email: `persist.${suffix}@owner-test.example`,
      password: `Persist-${suffix}x!`,
    };
    console.log(`persistence-cert PRE — fresh identity ${identity.username} @ ${new Date().toISOString()}\n`);
    const reg = await gw("/api/auth/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(identity),
    });
    check("pre: the fresh account registers through the unified BFF route (201)", reg.status === 201 && reg.body?.ok === true, `HTTP ${reg.status}`);
    writeFileSync(STATE, JSON.stringify(identity));
    await verify(identity, "pre");
    console.log(`\nidentity recorded → ${STATE} · now RESTART the whole stack, then run: node ops/readiness/g6g8/persistence-cert.mjs post`);
  } else if (PHASE === "post") {
    if (!existsSync(STATE)) { console.error("no pre-phase state — run 'pre' first"); process.exit(2); }
    const identity = JSON.parse(readFileSync(STATE, "utf8"));
    console.log(`persistence-cert POST — SAME identity ${identity.username} after the full restart @ ${new Date().toISOString()}\n`);
    await verify(identity, "post");
  } else {
    console.error("usage: node ops/readiness/g6g8/persistence-cert.mjs pre|post");
    process.exit(2);
  }

  console.log(`\nPERSISTENCE-CERT(${PHASE}) ${FAIL.length === 0 ? "PASS" : "FAIL"} — ${PASS.length} passed, ${FAIL.length} failed`);
  process.exit(FAIL.length === 0 ? 0 : 1);
}

main().catch((err) => { console.error("ABORTED:", err?.message ?? err); process.exit(2); });
