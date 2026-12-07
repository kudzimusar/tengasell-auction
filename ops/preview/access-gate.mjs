// ops/preview/access-gate.mjs — application-layer access gate for a temporary
// owner-access preview of the real TengaSell stack.
//
// A Cloudflare Quick Tunnel is NOT an email allowlist: once a *.trycloudflare.com
// hostname is live, anyone holding the URL reaches whatever the tunnel points at.
// This gate therefore sits *in front of* the repo gateway and enforces the access
// control itself:
//
//   · every non-asset request needs a signed, HttpOnly session cookie;
//   · credentials are compared in constant time;
//   · login attempts are rate limited per client address;
//   · TrailBase's admin surface (/_), admin API and raw depot files are refused
//     outright — for authenticated and anonymous callers alike;
//   · X-Forwarded-For/Proto/Host are set so the app sees the real public origin.
//
// It proxies to scripts/gateway.mjs, which is the only thing that talks to the
// Next app and the mini-services. Nothing else is reachable from the tunnel.

import http from "node:http";
import net from "node:net";
import crypto from "node:crypto";

const GATE_PORT = Number(process.env.GATE_PORT ?? 4350);
const UPSTREAM = process.env.GATE_UPSTREAM ?? "127.0.0.1:4340";
const UPSTREAM_HOST = UPSTREAM.split(":")[0];
const UPSTREAM_PORT = Number(UPSTREAM.split(":")[1]);
const GATE_USER = process.env.GATE_USER ?? "";
const GATE_PASSWORD = process.env.GATE_PASSWORD ?? "";
const GATE_SECRET = process.env.GATE_SECRET ?? "";
const TTL_SECONDS = Number(process.env.GATE_TTL_SECONDS ?? 8 * 60 * 60);
const COOKIE = "tgs_uat";

if (!GATE_USER || !GATE_PASSWORD || GATE_SECRET.length < 32) {
  console.error("[gate] refusing to start: GATE_USER, GATE_PASSWORD and a >=32 char GATE_SECRET are required");
  process.exit(1);
}

// ── credentials: compare digests in constant time ───────────────────────────
const sha = (s) => crypto.createHash("sha256").update(String(s)).digest();
const USER_DIGEST = sha(GATE_USER);
const PASS_DIGEST = sha(GATE_PASSWORD);

function checkCredentials(user, password) {
  const u = sha(user ?? "");
  const p = sha(password ?? "");
  // Both are compared every time so neither short-circuits the other.
  const okUser = crypto.timingSafeEqual(u, USER_DIGEST);
  const okPass = crypto.timingSafeEqual(p, PASS_DIGEST);
  return okUser && okPass;
}

// ── session cookie: payload.signature, HMAC-SHA256 ──────────────────────────
const b64url = (buf) => Buffer.from(buf).toString("base64url");

function sign(payload) {
  return crypto.createHmac("sha256", GATE_SECRET).update(payload).digest("base64url");
}

function issueCookie(user) {
  const payload = b64url(JSON.stringify({ u: user, exp: Date.now() + TTL_SECONDS * 1000 }));
  return `${payload}.${sign(payload)}`;
}

function verifyCookie(value) {
  if (typeof value !== "string") return null;
  const dot = value.lastIndexOf(".");
  if (dot < 0) return null;
  const payload = value.slice(0, dot);
  const provided = Buffer.from(value.slice(dot + 1));
  const expected = Buffer.from(sign(payload));
  if (provided.length !== expected.length || !crypto.timingSafeEqual(provided, expected)) return null;
  let data;
  try {
    data = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (!data || typeof data.exp !== "number" || data.exp < Date.now()) return null;
  return data;
}

function parseCookies(header) {
  const out = {};
  for (const part of String(header ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

const isSecure = (req) => String(req.headers["x-forwarded-proto"] ?? "").split(",")[0].trim() === "https";

function cookieHeader(req, value, maxAge) {
  const bits = [`${COOKIE}=${value}`, "Path=/", "HttpOnly", "SameSite=Lax", `Max-Age=${maxAge}`];
  if (isSecure(req)) bits.push("Secure");
  return bits.join("; ");
}

// ── per-address login rate limit ────────────────────────────────────────────
const attempts = new Map();
const WINDOW_MS = 5 * 60 * 1000;
const MAX_ATTEMPTS = 5;

function clientKey(req) {
  const fwd = String(req.headers["x-forwarded-for"] ?? "").split(",")[0].trim();
  return fwd || req.socket.remoteAddress || "unknown";
}

function rateLimited(key) {
  const now = Date.now();
  const rec = attempts.get(key);
  if (!rec || now - rec.first > WINDOW_MS) {
    attempts.set(key, { first: now, count: 1 });
    return false;
  }
  rec.count += 1;
  return rec.count > MAX_ATTEMPTS;
}

// ── static pages (no external assets: the gate works before the app is up) ──
const escapeHtml = (s) =>
  String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

const page = (title, body) => `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow">
<title>${escapeHtml(title)}</title>
<style>
 :root{color-scheme:dark}
 *{box-sizing:border-box}
 body{margin:0;min-height:100vh;display:grid;place-items:center;
      font:15px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;
      background:#0f172a;color:#e2e8f0;padding:24px}
 .card{width:100%;max-width:380px;background:#111c33;border:1px solid #24344f;
       border-radius:14px;padding:28px;box-shadow:0 18px 40px rgba(0,0,0,.45)}
 h1{font-size:19px;margin:0 0 6px}
 p.sub{margin:0 0 20px;color:#94a3b8;font-size:13px}
 label{display:block;font-size:12px;text-transform:uppercase;letter-spacing:.06em;
       color:#94a3b8;margin:14px 0 6px}
 input{width:100%;padding:11px 12px;border-radius:9px;border:1px solid #2b3d5c;
       background:#0b1526;color:#e2e8f0;font-size:15px}
 input:focus{outline:2px solid #f0b429;outline-offset:1px}
 button{width:100%;margin-top:20px;padding:12px;border:0;border-radius:9px;
        background:#f0b429;color:#1a1503;font-weight:650;font-size:15px;cursor:pointer}
 button:hover{background:#f6c85a}
 .err{margin-top:14px;padding:10px 12px;border-radius:9px;font-size:13px;
      background:#3b1720;border:1px solid #6b2434;color:#fca5a5}
 .foot{margin-top:18px;font-size:11px;color:#64748b;line-height:1.5}
</style></head><body><div class="card">${body}</div></body></html>`;

const loginPage = (error, next) => page(
  "TengaSell UAT — sign in",
  `<h1>TengaSell &middot; staging UAT</h1>
   <p class="sub">Isolated preview. Authorised testers only.</p>
   <form method="POST" action="/__gate/login">
     <input type="hidden" name="next" value="${escapeHtml(next ?? "/")}">
     <label for="u">Username</label>
     <input id="u" name="username" autocomplete="username" autocapitalize="none" required>
     <label for="p">Password</label>
     <input id="p" name="password" type="password" autocomplete="current-password" required>
     <button type="submit">Continue</button>
   </form>
   ${error ? `<div class="err">${escapeHtml(error)}</div>` : ""}
   <div class="foot">This gate protects a disposable staging instance. It holds no
   production data and takes no live payments.</div>`,
);

// ── path policy ─────────────────────────────────────────────────────────────
const BLOCKED_PREFIXES = ["/_/", "/_admin", "/api/_admin", "/.git", "/_data"];

function blockedPath(pathname) {
  const p = pathname.toLowerCase();
  if (BLOCKED_PREFIXES.some((prefix) => p.startsWith(prefix))) return "next-layer admin surface is not exposed";
  if (p.includes("/../") || p.endsWith("/..")) return "path traversal";
  return null;
}

// ── proxying ────────────────────────────────────────────────────────────────
function forwardHeaders(req, resolvedProto) {
  const headers = { ...req.headers };
  headers["x-forwarded-for"] = clientKey(req);
  headers["x-forwarded-proto"] = resolvedProto;
  if (req.headers.host) headers["x-forwarded-host"] = req.headers.host;
  headers.host = req.headers.host ?? `${UPSTREAM_HOST}:${UPSTREAM_PORT}`;
  return headers;
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url || "/", "http://gate.local");
  const secure = isSecure(req);

  if (url.pathname === "/__gate/health") {
    res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(JSON.stringify({ ok: true, gate: "tengasell-preview", auth: "required" }));
    return;
  }

  if (url.pathname === "/__gate/login" && req.method === "GET") {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
    res.end(loginPage(null, url.searchParams.get("next") ?? "/"));
    return;
  }

  if (url.pathname === "/__gate/login" && req.method === "POST") {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
      if (raw.length > 8192) req.destroy();
    });
    req.on("end", () => {
      const key = clientKey(req);
      if (rateLimited(key)) {
        res.writeHead(429, {
          "content-type": "text/html; charset=utf-8",
          "retry-after": "300",
          "cache-control": "no-store",
        });
        res.end(loginPage("Too many attempts. Try again in a few minutes.", "/"));
        return;
      }
      const form = new URLSearchParams(raw);
      if (!checkCredentials(form.get("username"), form.get("password"))) {
        res.writeHead(401, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
        res.end(loginPage("Incorrect username or password.", form.get("next") ?? "/"));
        return;
      }
      attempts.delete(key);
      const next = form.get("next");
      const target = next && next.startsWith("/") && !next.startsWith("//") ? next : "/";
      res.writeHead(303, {
        location: target,
        "set-cookie": cookieHeader(req, issueCookie(form.get("username")), TTL_SECONDS),
        "cache-control": "no-store",
      });
      res.end();
    });
    return;
  }

  if (url.pathname === "/__gate/logout") {
    res.writeHead(303, {
      location: "/__gate/login",
      "set-cookie": cookieHeader(req, "", 0),
      "cache-control": "no-store",
    });
    res.end();
    return;
  }

  const denied = blockedPath(url.pathname);
  if (denied) {
    res.writeHead(403, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(JSON.stringify({ ok: false, error: "not exposed on this preview", detail: denied }));
    return;
  }

  const session = verifyCookie(parseCookies(req.headers.cookie)[COOKIE]);
  if (!session) {
    res.writeHead(401, {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "www-authenticate": 'Gate realm="TengaSell staging UAT"',
    });
    res.end(loginPage(null, req.url || "/"));
    return;
  }

  const proxied = http.request(
    {
      host: UPSTREAM_HOST,
      port: UPSTREAM_PORT,
      method: req.method,
      path: req.url,
      headers: forwardHeaders(req, secure ? "https" : "http"),
    },
    (upstream) => {
      res.writeHead(upstream.statusCode || 502, upstream.headers);
      upstream.pipe(res);
    },
  );

  proxied.on("error", (err) => {
    res.writeHead(502, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(JSON.stringify({ ok: false, error: "gate upstream unreachable", detail: err.code || err.message }));
  });

  req.pipe(proxied);
});

// WebSockets (socket.io trade engine) need the same session check.
server.on("upgrade", (req, socket, head) => {
  const url = new URL(req.url || "/", "http://gate.local");
  const session = verifyCookie(parseCookies(req.headers.cookie)[COOKIE]);
  if (!session || blockedPath(url.pathname)) {
    socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
    socket.destroy();
    return;
  }
  const upstream = net.connect(UPSTREAM_PORT, UPSTREAM_HOST, () => {
    const headers = Object.entries(forwardHeaders(req, isSecure(req) ? "https" : "http"))
      .filter(([k]) => k.toLowerCase() !== "host")
      .map(([k, v]) => `${k}: ${v}`)
      .join("\r\n");
    upstream.write(
      `${req.method} ${req.url} HTTP/1.1\r\nhost: ${req.headers.host ?? `${UPSTREAM_HOST}:${UPSTREAM_PORT}`}\r\n${headers}\r\n\r\n`,
    );
    if (head && head.length) upstream.write(head);
    upstream.pipe(socket);
    socket.pipe(upstream);
  });
  upstream.on("error", () => socket.destroy());
});

server.listen(GATE_PORT, "127.0.0.1", () => {
  console.log(`[gate] access-controlled preview on http://127.0.0.1:${GATE_PORT} → ${UPSTREAM}`);
  console.log(`[gate] session TTL ${TTL_SECONDS}s · TrailBase /_/ refused · login at /__gate/login`);
});
