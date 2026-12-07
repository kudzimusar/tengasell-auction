// scripts/gateway.mjs — Caddy equivalent for local/production use without Caddy.
//
// The application is built around one public port. Every request carrying
// ?XTransformPort=<port> is reverse-proxied to that localhost port; everything
// else goes to the Next.js app. This mirrors the repo's Caddyfile:
//
//   :81 {
//     @transform_port_query { query XTransformPort=* }
//     handle @transform_port_query { reverse_proxy localhost:{query.XTransformPort} }
//     handle { reverse_proxy localhost:3000 }
//   }
//
// Ports used by TengaSell:
//   3000 Next.js app · 3001 Trailbase (Rust) · 3002 trade engine
//   3004 GIS · 3005 comms · 3006 finance · 3007 trust · 3008 govern
//
// Usage: node scripts/gateway.mjs [--port 8080] [--app 3000]

import http from "node:http";
import net from "node:net";
import { createRules } from "./gateway-rules.mjs";

const args = process.argv.slice(2);
const argOf = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};

const LISTEN = Number(argOf("--port", process.env.GATEWAY_PORT || 8080));
const APP_PORT = Number(argOf("--app", process.env.APP_PORT || 3000));
// Bind address. The default stays 0.0.0.0 (containers, Fly); a preview can
// bind 127.0.0.1 so only the access gate in front of it is reachable.
const HOST = argOf("--host", process.env.GATEWAY_HOST || "0.0.0.0");

// Integration controls live in gateway-rules.mjs, where they are unit tested.
// The defaults are fail-closed: finance / trust / govern are refused even when
// no allowlist is configured, because those services trust internal headers.
//   GATEWAY_PORT_MAP="3001=4310,3002=3002"  back services on different ports
//   GATEWAY_ALLOW_PORTS="3001,3002"         refuse every other XTransformPort
//   GATEWAY_ALLOW_INTERNAL=1                opt in to privileged ports (two keys)
//   GATEWAY_TRUST_CLIENT_HEADERS=1          never for a browser-facing gateway
const rules = createRules({
  GATEWAY_ALLOW_PORTS: process.env.GATEWAY_ALLOW_PORTS,
  GATEWAY_ALLOW_INTERNAL: process.env.GATEWAY_ALLOW_INTERNAL,
  GATEWAY_TRUST_CLIENT_HEADERS: process.env.GATEWAY_TRUST_CLIENT_HEADERS,
  GATEWAY_PORT_MAP: process.env.GATEWAY_PORT_MAP,
  GATEWAY_APP_PORT: String(APP_PORT),
});
const { resolveTarget, sanitizeHeaders } = rules;

const server = http.createServer((req, res) => {
  const { port, path, blocked, reason } = resolveTarget(req.url || "/");
  if (blocked) {
    res.writeHead(403, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: false, error: "gateway: transform port refused", detail: reason }));
    return;
  }
  if (process.env.GATEWAY_LOG === "1") {
    console.log(`[gateway] ${req.method} :${port} ${path}`);
  }

  const proxied = http.request(
    {
      host: "127.0.0.1",
      port,
      method: req.method,
      path,
      headers: { ...sanitizeHeaders(req.headers), host: `127.0.0.1:${port}` },
    },
    (upstream) => {
      if (process.env.GATEWAY_LOG === "1") {
        console.log(`[gateway] ${req.method} :${port} ${path} -> ${upstream.statusCode}`);
      }
      res.writeHead(upstream.statusCode || 502, upstream.headers);
      upstream.pipe(res);
    },
  );

  proxied.on("error", (err) => {
    res.writeHead(502, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        ok: false,
        error: `gateway: ${port} unreachable`,
        detail: err.code || err.message,
      }),
    );
  });

  req.pipe(proxied);
});

// WebSocket / HTTP upgrade (socket.io trade engine on 3002).
server.on("upgrade", (req, socket, head) => {
  const { port, path, blocked } = resolveTarget(req.url || "/");
  if (blocked) {
    socket.destroy();
    return;
  }
  const upstream = net.connect(port, "127.0.0.1", () => {
    const headers = Object.entries(sanitizeHeaders(req.headers))
      .filter(([k]) => k.toLowerCase() !== "host")
      .map(([k, v]) => `${k}: ${v}`)
      .join("\r\n");
    upstream.write(
      `${req.method} ${path} HTTP/1.1\r\nhost: 127.0.0.1:${port}\r\n${headers}\r\n\r\n`,
    );
    if (head && head.length) upstream.write(head);
    upstream.pipe(socket);
    socket.pipe(upstream);
  });
  upstream.on("error", () => socket.destroy());
});

server.listen(LISTEN, HOST, () => {
  console.log(`tengasell gateway on http://${HOST}:${LISTEN} → app :${APP_PORT}`);
  console.log(`  ?XTransformPort=3001 → Trailbase · 3002 trade engine · 3004 GIS …`);
  console.log(
    `  allowlist: ${rules.allow ? [...rules.allow].join(",") : "(unset — internal ports refused)"}` +
      ` · internal: ${rules.allowInternal ? "OPTED IN" : "refused"}`
  );
});
