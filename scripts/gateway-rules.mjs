// gateway-rules.mjs — the authorization boundary for the public gateway.
//
// The gateway is the only surface a browser reaches, so it decides three things
// that must never be left to the caller:
//
//   1. WHICH internal port a request may reach (via ?XTransformPort=).
//   2. WHICH headers may survive into the service.
//   3. WHICH path shapes may be proxied at all — traversal is refused and
//      service-internal path prefixes never reach an upstream.
//
// All defaults are fail-closed. The application still works because the ports
// the client legitimately uses (records/API, trade engine, GIS) stay open, while
// the services that trust internal assertions — finance, trust, govern — are
// refused unless an operator opts in explicitly.
//
// Environment:
//   GATEWAY_ALLOW_PORTS="3001,3002"   exact allowlist; anything else refused
//   GATEWAY_ALLOW_INTERNAL=1          also allow privileged ports that appear
//                                     in GATEWAY_ALLOW_PORTS (two keys to turn)
//   GATEWAY_TRUST_CLIENT_HEADERS=1    forward inbound x-tgs-* headers unchanged
//                                     (never for a browser-facing gateway)
//
// With nothing set, privileged ports are still refused.

/** Services that trust `x-tgs-admin` / `x-tgs-user` / internal tokens. */
export const PRIVILEGED_PORTS = new Set([3006, 3007, 3008]);

/** Headers that only the BFF may assert; the edge always removes them. */
export const INTERNAL_HEADERS = new Set([
  "x-tgs-admin",
  "x-tgs-user",
  "x-tgs-internal",
  "x-tgs-internal-token",
  "x-tgs-internal-secret",
  "x-tgs-service",
]);

/**
 * Path prefixes that are never proxied to a transform target, whatever the
 * port. `/internal` is the service-to-service surface (finance /internal/*,
 * trade-engine /relay/* semantics) and `/admin` is the operator surface both
 * finance and the engine mount behind `x-tgs-admin`; neither may arrive from
 * a public edge even when an operator has deliberately exposed the port.
 */
const INTERNAL_PATH_PREFIXES = ["/internal", "/admin"];

const numSet = (raw) => {
  if (!raw) return null;
  const out = new Set();
  for (const part of String(raw).split(",")) {
    const n = Number(part.trim());
    if (Number.isFinite(n) && part.trim() !== "") out.add(n);
  }
  return out;
};

const pairMap = (raw) => {
  const map = new Map();
  if (!raw) return map;
  for (const pair of String(raw).split(",")) {
    const [from, to] = pair.split("=").map((n) => Number(String(n).trim()));
    if (Number.isFinite(from) && Number.isFinite(to)) map.set(from, to);
  }
  return map;
};

/**
 * Percent-decode and normalize a path for proxying: collapse duplicate
 * separators, strip '.' segments, refuse '..' traversal, refuse internal
 * path prefixes, and keep the shape the upstream mounted (trailing slash).
 * @param {string} rawPath
 * @returns {{path: string, blocked?: boolean, reason?: string}}
 */
export function normalizeEdgePath(rawPath) {
  let decoded;
  try {
    decoded = decodeURIComponent(rawPath);
  } catch {
    // Malformed percent-encoding never reaches an upstream verbatim.
    return { path: rawPath, blocked: true, reason: "malformed path encoding is not proxied" };
  }
  const out = [];
  let traversal = false;
  for (const seg of decoded.split("/")) {
    if (seg === "" || seg === ".") continue; // collapse // and strip .
    if (seg === "..") {
      traversal = true; // recorded, never emitted to the upstream path
      continue;
    }
    out.push(seg);
  }
  if (out.length === 0) return { path: "/" };
  const joined = out.join("/");
  const path = decoded.endsWith("/") ? `/${joined}/` : `/${joined}`;
  if (traversal) {
    return { path, blocked: true, reason: "path traversal is not proxied" };
  }
  for (const prefix of INTERNAL_PATH_PREFIXES) {
    if (path === prefix || path.startsWith(`${prefix}/`)) {
      return { path, blocked: true, reason: `path ${prefix} is internal and not proxied` };
    }
  }
  return { path };
}

/**
 * Build the rule set once from the environment.
 * @param {Record<string, string|undefined>} env
 */
export function createRules(env = process.env) {
  const allow = numSet(env.GATEWAY_ALLOW_PORTS);
  const allowInternal = env.GATEWAY_ALLOW_INTERNAL === "1";
  const trustClientHeaders = env.GATEWAY_TRUST_CLIENT_HEADERS === "1";
  const portMap = pairMap(env.GATEWAY_PORT_MAP);
  const appPort = Number(env.GATEWAY_APP_PORT ?? env.APP_PORT ?? 3000);

  /**
   * @param {string} rawUrl
   * @returns {{port:number,path:string,blocked?:boolean,reason?:string}}
   */
  function resolveTarget(rawUrl) {
    // A request line like "GET //x" makes the WHATWG parser eat the first
    // segment as an AUTHORITY ("//internal/x" → host "internal", path "/x"),
    // which would shift internal prefixes out of the path check. Server
    // request paths are always root-relative: collapse the leading run of
    // slashes to exactly one before parsing.
    const rootRelative = String(rawUrl).replace(/^\/+/, "/");
    const url = new URL(rootRelative, "http://placeholder");
    const transform = url.searchParams.get("XTransformPort");
    if (!transform) return { port: appPort, path: rootRelative };

    url.searchParams.delete("XTransformPort");
    const qs = url.searchParams.toString();
    const requested = Number(transform);

    // Path shape first: a traversal or an internal path is refused before
    // any port decision, so no port exposure can ever smuggle it through.
    const norm = normalizeEdgePath(url.pathname);
    if (norm.blocked) {
      return { port: requested, path: norm.path, blocked: true, reason: norm.reason };
    }
    const path = norm.path + (qs ? `?${qs}` : "");

    if (!Number.isFinite(requested)) {
      return { port: 0, path, blocked: true, reason: "invalid XTransformPort" };
    }

    // Privileged services: refused unless the operator names the port AND
    // acknowledges internal exposure. This holds with or without an allowlist.
    const privileged = PRIVILEGED_PORTS.has(requested);
    if (privileged) {
      const named = allow ? allow.has(requested) : false;
      if (!named || !allowInternal) {
        return { port: requested, path, blocked: true, reason: `port ${requested} is internal` };
      }
    }

    if (allow && !allow.has(requested)) {
      return { port: requested, path, blocked: true, reason: `port ${requested} is not exposed` };
    }

    return { port: portMap.get(requested) ?? requested, path };
  }

  /**
   * Strip inbound headers that a browser must never be able to assert.
   * Returns a new object; the input is untouched.
   */
  function sanitizeHeaders(headers) {
    const out = {};
    for (const [k, v] of Object.entries(headers ?? {})) {
      const lower = k.toLowerCase();
      if (!trustClientHeaders && INTERNAL_HEADERS.has(lower)) continue;
      out[k] = v;
    }
    return out;
  }

  return {
    resolveTarget,
    sanitizeHeaders,
    normalizeEdgePath,
    allow,
    allowInternal,
    trustClientHeaders,
    portMap,
    appPort,
  };
}
