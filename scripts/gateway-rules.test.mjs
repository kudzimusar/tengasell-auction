// Tests for the gateway authorization boundary.
// Run: node --test scripts/gateway-rules.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { createRules, PRIVILEGED_PORTS, INTERNAL_HEADERS } from "./gateway-rules.mjs";

const rules = (env = {}) => createRules({ GATEWAY_APP_PORT: "3000", ...env });

test("no allowlist: privileged services are refused (fail closed)", () => {
  const r = rules();
  for (const port of PRIVILEGED_PORTS) {
    const out = r.resolveTarget(`/admin/ledger?XTransformPort=${port}`);
    assert.equal(out.blocked, true, `port ${port} must be refused`);
    assert.match(out.reason, /internal/);
  }
});

test("no allowlist: the finance ledger cannot be reached through the gateway", () => {
  const r = rules();
  const out = r.resolveTarget("/admin/ledger?XTransformPort=3006");
  assert.equal(out.blocked, true);
});

test("no allowlist: app-tier ports still work (the app keeps functioning)", () => {
  const r = rules();
  for (const port of [3001, 3002, 3004]) {
    const out = r.resolveTarget(`/api/records/v1/categories?limit=1&XTransformPort=${port}`);
    assert.equal(out.blocked, undefined, `port ${port} should pass`);
    assert.equal(out.port, port);
    assert.equal(out.path, "/api/records/v1/categories?limit=1");
  }
});

test("allowlist set: unlisted ports are refused", () => {
  const r = rules({ GATEWAY_ALLOW_PORTS: "3001,3002" });
  assert.equal(r.resolveTarget("/x?XTransformPort=3006").blocked, true);
  assert.equal(r.resolveTarget("/x?XTransformPort=3004").blocked, true);
  assert.equal(r.resolveTarget("/x?XTransformPort=3001").blocked, undefined);
});

test("privileged port needs two keys: named in the allowlist AND GATEWAY_ALLOW_INTERNAL=1", () => {
  const named = rules({ GATEWAY_ALLOW_PORTS: "3001,3006" });
  assert.equal(named.resolveTarget("/x?XTransformPort=3006").blocked, true, "allowlist alone is not enough");

  const optedIn = rules({ GATEWAY_ALLOW_PORTS: "3001,3006", GATEWAY_ALLOW_INTERNAL: "1" });
  assert.equal(optedIn.resolveTarget("/x?XTransformPort=3006").blocked, undefined, "explicit opt-in passes");
});

test("GATEWAY_ALLOW_INTERNAL alone does not open a privileged port", () => {
  const r = rules({ GATEWAY_ALLOW_INTERNAL: "1" });
  assert.equal(r.resolveTarget("/x?XTransformPort=3006").blocked, true);
});

test("non-numeric or empty transform ports are refused", () => {
  const r = rules({ GATEWAY_ALLOW_PORTS: "3001" });
  assert.equal(r.resolveTarget("/x?XTransformPort=abc").blocked, true);
  assert.equal(r.resolveTarget("/x?XTransformPort=").blocked, undefined, "empty value means no transform");
});

test("port map is applied after the allow checks", () => {
  const r = rules({ GATEWAY_ALLOW_PORTS: "3001", GATEWAY_PORT_MAP: "3001=4310" });
  const out = r.resolveTarget("/api/records/v1/x?XTransformPort=3001");
  assert.equal(out.port, 4310);
  assert.equal(out.path, "/api/records/v1/x");
});

test("no transform port: request goes to the app", () => {
  const r = rules({ GATEWAY_ALLOW_PORTS: "3001" });
  const out = r.resolveTarget("/#/orders/6");
  assert.equal(out.port, 3000);
  assert.equal(out.path, "/#/orders/6");
});

test("internal assertion headers are stripped from caller requests", () => {
  const r = rules();
  const out = r.sanitizeHeaders({
    host: "example",
    "x-tgs-admin": "1",
    "X-TGS-USER": "attacker",
    "x-tgs-internal-token": "t",
    authorization: "Bearer abc",
  });
  assert.equal(out["x-tgs-admin"], undefined);
  assert.equal(out["X-TGS-USER"], undefined);
  assert.equal(out["x-tgs-internal-token"], undefined);
  assert.equal(out.authorization, "Bearer abc", "application auth is untouched");
  assert.equal(out.host, "example");
});

test("every internal header name is stripped, case-insensitively", () => {
  const r = rules();
  for (const h of INTERNAL_HEADERS) {
    const out = r.sanitizeHeaders({ [h]: "1", [h.toUpperCase()]: "1" });
    assert.deepEqual(out, {}, `${h} must be stripped`);
  }
});

test("trust-client-headers escape hatch restores pass-through", () => {
  const r = rules({ GATEWAY_TRUST_CLIENT_HEADERS: "1" });
  const out = r.sanitizeHeaders({ "x-tgs-admin": "1" });
  assert.equal(out["x-tgs-admin"], "1");
});

// ── Internal path restrictions (READINESS-01 SEC-01 property convergence) ──
// The port allowlist decides WHICH service a caller may reach; these tests
// pin the third axis: no path shape a service trusts (internal/admin) and
// no traversal may survive the transform, whatever the port allows.

test("traversal segments are refused, not resolved", () => {
  const r = rules({ GATEWAY_ALLOW_PORTS: "3001,3002" });
  const out = r.resolveTarget("/api/..%2F..%2Fsecret?XTransformPort=3001");
  assert.equal(out.blocked, true);
  assert.match(out.reason, /not proxied/);
});

test("internal path shapes are refused even on an allowed port", () => {
  const r = rules({ GATEWAY_ALLOW_PORTS: "3001,3002" });
  const internal = r.resolveTarget("/internal/refund?XTransformPort=3002");
  assert.equal(internal.blocked, true);
  assert.match(internal.reason, /internal.*not proxied/);
  const admin = r.resolveTarget("/admin/ledger?XTransformPort=3001");
  assert.equal(admin.blocked, true);
  assert.match(admin.reason, /internal.*not proxied/);
});

test("double separators collapse but do not unlock internal shapes", () => {
  const r = rules({ GATEWAY_ALLOW_PORTS: "3001,3002" });
  const ok = r.resolveTarget("//api//records//v1//categories?XTransformPort=3001");
  assert.equal(ok.blocked, undefined);
  assert.equal(ok.path, "/api/records/v1/categories");
  const smug = r.resolveTarget("///internal///refund?XTransformPort=3001");
  assert.equal(smug.blocked, true);
  assert.equal(smug.path, "/internal/refund");
});

test("malformed percent-encoding fails closed", () => {
  const r = rules({ GATEWAY_ALLOW_PORTS: "3001,3002" });
  const out = r.resolveTarget("/%zz%internal?XTransformPort=3001");
  assert.equal(out.blocked, true);
  assert.match(out.reason, /not proxied/);
});

test("encoded variants cannot smuggle traversal or internal paths", () => {
  const rules = createRules({
    GATEWAY_ALLOW_PORTS: "3001,3002",
    GATEWAY_PORT_MAP: "3001=4310,3002=3002",
    GATEWAY_APP_PORT: "4330",
  });
  const encoded = rules.resolveTarget("/%2F%2Finternal%2Fauth%2Frevoke?XTransformPort=3001");
  assert.match(encoded.reason, /not proxied/);
  assert.equal(encoded.path, "/internal/auth/revoke");
});

// §4A journey regression: a trailing slash must survive normalization —
// socket.io mounts on "/socket.io/" and a collapsed path 404s upstream.
test("socket.io path keeps its trailing slash through the transform", () => {
  const rules = createRules({
    GATEWAY_ALLOW_PORTS: "3001,3002",
    GATEWAY_PORT_MAP: "3001=4310,3002=3002",
    GATEWAY_APP_PORT: "4330",
  });
  const t = rules.resolveTarget("/socket.io/?XTransformPort=3002&EIO=4&transport=polling&t=abc");
  assert.equal(t.blocked, undefined);
  assert.equal(t.port, 3002);
  assert.equal(t.path, "/socket.io/?EIO=4&transport=polling&t=abc");
});
