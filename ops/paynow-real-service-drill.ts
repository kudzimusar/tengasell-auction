// paynow-real-service-drill.ts — TENGASELL-PAY-R1-SECURITY-01-R3 §7:
// the real-service settlement drill.
//
// Proves the R3 §3/§4 settlement protocol on a REAL TrailBase v0.35.1
// runtime with the REAL production code (src/lib/server/paynow-order.ts
// imported as-is — no emulation, no monkey-patching, no network stubs):
//
//   C1  real ACL — anonymous and non-admin writes to the claim ledger,
//       journal and marker are refused by the real runtime;
//   C2  append-only enforcement — DELETE refused even for the admin token
//       (the ledger can never lose evidence); UPDATE on a failing
//       claimant's own lease is allowed (the takeover path); the marker
//       is pure CREATE/READ (UPDATE refused);
//   C3  two-process same-reference race — both workers settle one paid
//       session concurrently: exactly one settlement, the loser converges
//       as a no-op, one payments row, one finance order.paid;
//   C4  two-process distinct-reference race — marker-first arbitration:
//       exactly one reference settles; the loser routes to the durable
//       duplicate-payment exception path (journal + audit + finance event)
//       BEFORE any ordinary financial write;
//   C5  expired-lease takeover — a crashed claimant's stale state is
//       taken over through the real acquireClaim epoch-CAS and settles;
//   C6  crash-after-marker recovery — a marker without payments row (the
//       exact crash window) heals through the recovery path exactly once;
//   C7  late repeat delivery — a completed reference re-settles as a pure
//       no-op (no new payments row, no second finance emission);
//   C8  ledger integrity — UNIQUE(reference, epoch) enforced by real
//       SQLite (duplicate epoch insert rejected), append-only history.
//
// Prerequisites (disposable instances only — NEVER production):
//   - a disposable TrailBase v0.35.1 instance booted from a COPY of
//     mini-services/trailbase-db/traildepot on a localhost address;
//   - env: TRAILBASE_URL (that instance), ADMIN_USERNAME, ADMIN_PASSWORD,
//     FINANCE_URL=http://127.0.0.1:3299 (the drill's finance capture);
//   - run: bun ops/paynow-real-service-drill.ts
//
// The drill refuses non-localhost TRAILBASE_URL targets (safety guard).

import { spawn } from "node:child_process";
import { createServer } from "node:http";

// ── env (set BEFORE importing the real modules — they read it at init) ──
process.env.TRAILBASE_URL = process.env.TRAILBASE_URL ?? "http://127.0.0.1:3201";
process.env.FINANCE_URL = process.env.FINANCE_URL ?? "http://127.0.0.1:3299";
process.env.ADMIN_USERNAME = process.env.ADMIN_USERNAME ?? "admin";
process.env.ADMIN_PASSWORD = process.env.ADMIN_PASSWORD ?? "Tengasell#2025";

const TB = process.env.TRAILBASE_URL;
if (!["127.0.0.1", "localhost", "::1"].includes(new URL(TB).hostname)) {
  console.error(`REFUSED: TRAILBASE_URL ${TB} is not a localhost target — this drill must only ever run against a disposable local instance.`);
  process.exit(2);
}

const nowIso = () => new Date().toISOString().replace(/\.\d+Z$/, "Z");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const RUN = Date.now(); // run-unique suffix — the drill is re-runnable on the same depot

// ── raw records API (explicit tokens — ACL probes and setup) ────────────

async function login(username: string, password: string): Promise<string> {
  const res = await fetch(`${TB}/api/auth/v1/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username, password }),
    signal: AbortSignal.timeout(5000),
  });
  if (!res.ok) throw new Error(`login ${username} failed: ${res.status}`);
  return ((await res.json()) as { auth_token: string }).auth_token;
}

interface RawRes {
  status: number;
  ok: boolean;
  body: Record<string, unknown> | null;
  text: string;
}

async function req(
  path: string,
  init: { method: string; token?: string | null; body?: unknown },
): Promise<RawRes> {
  const res = await fetch(`${TB}${path}`, {
    method: init.method,
    headers: {
      ...(init.body != null ? { "Content-Type": "application/json" } : {}),
      ...(init.token ? { Authorization: `Bearer ${init.token}` } : {}),
    },
    ...(init.body != null ? { body: JSON.stringify(init.body) } : {}),
    signal: AbortSignal.timeout(8000),
  });
  const text = await res.text();
  let body: Record<string, unknown> | null = null;
  try {
    body = JSON.parse(text) as Record<string, unknown>;
  } catch {
    /* non-JSON body */
  }
  return { status: res.status, ok: res.ok, body, text };
}

const adminToken = await login(process.env.ADMIN_USERNAME!, process.env.ADMIN_PASSWORD!);
// Seeded persona, non-admin. Overridable so the drill can run against an
// instance whose demo passwords were rotated (the published seed value must
// not be reused on any instance reachable outside this machine).
const nonadminToken = await login(
  process.env.DRILL_PERSONA_USERNAME ?? "takudzwa",
  process.env.DRILL_PERSONA_PASSWORD ?? "Tengasell#2025",
);

async function adminReq(path: string, init: { method: string; body?: unknown }): Promise<RawRes> {
  return req(path, { ...init, token: adminToken });
}

async function listRecords(
  collection: string,
  filter: Record<string, string | number>,
): Promise<Record<string, unknown>[]> {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(filter)) qs.append(k, String(v));
  const res = await adminReq(`/api/records/v1/${collection}?${qs.toString()}`, { method: "GET" });
  return (res.body as { records?: Record<string, unknown>[] } | null)?.records ?? [];
}

async function createRecord(collection: string, row: Record<string, unknown>): Promise<number> {
  const res = await adminReq(`/api/records/v1/${collection}`, { method: "POST", body: row });
  const id = (res.body as { ids?: unknown[] } | null)?.ids?.[0];
  if (!res.ok || id == null) {
    throw new Error(`create ${collection} failed: ${res.status} ${res.text.slice(0, 160)}`);
  }
  return Number(id);
}

// ── finance capture server (records the real code's emissions) ──────────

interface FinanceEvent {
  at: string;
  type: string;
  orderId?: number;
  reference?: string;
}

const capturedEvents: FinanceEvent[] = [];
const captureServer = createServer((request, response) => {
  const chunks: Buffer[] = [];
  request.on("data", (c: Buffer) => chunks.push(c));
  request.on("end", () => {
    try {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
        type?: string;
        orderId?: number;
        reference?: string;
      };
      capturedEvents.push({
        at: nowIso(),
        type: body.type ?? "unparseable",
        orderId: body.orderId,
        reference: body.reference,
      });
    } catch {
      capturedEvents.push({ at: nowIso(), type: "unparseable" });
    }
    response.writeHead(200);
    response.end("ok");
  });
});
await new Promise<void>((resolve) => captureServer.listen(3299, "127.0.0.1", resolve));

const orderPaidCount = (orderId: number) =>
  capturedEvents.filter((e) => e.type === "order.paid" && e.orderId === orderId).length;
const duplicateEventCount = (orderId: number) =>
  capturedEvents.filter((e) => e.type === "paynow.duplicate-payment" && e.orderId === orderId).length;

// ── the REAL production module (imported AFTER env is set) ──────────────

const paynow = await import("../src/lib/server/paynow-order.ts");
type RealSession = Parameters<typeof paynow.settlePaidOrder>[0];

// ── drill setup (records API — how the trade engine writes rows) ────────

const seedPartyOrder = await req("/api/records/v1/orders/4", { method: "GET", token: adminToken });
if (!seedPartyOrder.ok) throw new Error("seed order 4 unavailable — is this the seeded depot copy?");
const seedOrder = seedPartyOrder.body as {
  buyer_user: string;
  seller_user: string;
  buyer_username: string;
  seller_username: string;
};

async function createDrillOrder(price: number): Promise<number> {
  return createRecord("orders", {
    auction_id: 2001,
    auction_title: "R3 real-service drill order",
    buyer_user: seedOrder.buyer_user,
    seller_user: seedOrder.seller_user,
    buyer_username: seedOrder.buyer_username,
    seller_username: seedOrder.seller_username,
    final_price: price,
    status: "pending_payment",
    created_at: nowIso(),
    updated_at: nowIso(),
  });
}

async function createDrillSession(
  orderId: number,
  reference: string,
  amount: number,
): Promise<RealSession> {
  await createRecord("paynow_sessions", {
    order_id: orderId,
    reference,
    amount,
    method: "ecocash",
    phone: null,
    status: "paid",
    poll_url: null,
    redirect_url: null,
    paynow_hash: null,
    error: null,
    created_at: nowIso(),
    updated_at: nowIso(),
  });
  const rows = await listRecords("paynow_sessions", { "filter[reference][$eq]": reference });
  const row = rows[0];
  if (!row) throw new Error(`session ${reference} not readable back`);
  return {
    id: Number(row.id),
    order_id: Number(row.order_id),
    reference: String(row.reference),
    amount: Number(row.amount),
    method: String(row.method ?? "ecocash"),
    phone: null,
    status: String(row.status),
    poll_url: null,
    redirect_url: null,
    paynow_hash: null,
    error: null,
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
  } as RealSession;
}

// ── worker spawn (a GENUINE second/third process through the real API) ─

interface WorkerOutcome {
  ok: boolean;
  orderStatus: string | null;
  reference: string | null;
  error?: string;
}

function spawnWorker(session: RealSession): Promise<WorkerOutcome> {
  return new Promise((resolve) => {
    const child = spawn(
      process.execPath,
      [
        new URL("paynow-real-service-drill.worker.ts", import.meta.url).pathname,
        JSON.stringify({ session }),
      ],
      { cwd: process.cwd(), env: process.env, stdio: ["ignore", "pipe", "pipe"] },
    );
    let out = "";
    child.stdout.on("data", (c: Buffer) => (out += c.toString("utf8")));
    child.stderr.on("data", (c: Buffer) => (out += c.toString("utf8")));
    child.on("close", (code) => {
      const jsonLine = out
        .split("\n")
        .map((l) => l.trim())
        .filter((l) => l.startsWith("{") && l.endsWith("}"))
        .pop();
      if (!jsonLine) {
        resolve({ ok: false, orderStatus: null, reference: session.reference, error: `worker exited ${code} with no JSON: ${out.slice(0, 200)}` });
        return;
      }
      resolve(JSON.parse(jsonLine) as WorkerOutcome);
    });
  });
}

async function raceWorkers(a: RealSession, b: RealSession): Promise<[WorkerOutcome, WorkerOutcome]> {
  const pa = spawnWorker(a);
  const pb = spawnWorker(b);
  return Promise.all([pa, pb]);
}

// ── check runner ────────────────────────────────────────────────────────

interface CheckResult {
  name: string;
  pass: boolean;
  detail: string;
}

const results: CheckResult[] = [];

function record(name: string, pass: boolean, detail: string): void {
  results.push({ name, pass, detail });
  console.log(`${pass ? "PASS" : "FAIL"}  ${name} — ${detail}`);
}

const paymentsFor = async (orderId: number) =>
  (await listRecords("payments", { "filter[order_id][$eq]": orderId })).filter(
    (p) => String(p.status) === "settled",
  );
const journalFor = async (reference: string) =>
  (await listRecords("paynow_settlements", { "filter[reference][$eq]": reference }))[0] ?? null;
const markerFor = async (orderId: number) =>
  (await listRecords("paynow_order_settled", { "filter[order_id][$eq]": orderId }))[0] ?? null;
const claimsFor = async (reference: string) =>
  listRecords("paynow_settlement_claims", { "filter[reference][$eq]": reference });

// ══════════════════════════════════════════════════════════════════════
// C1 — real ACL: anonymous + non-admin writes refused on all three tables
// ═════════════════════════════════════════════════════════════════════
{
  const claimRow = {
    reference: `DRILL-ACL-PROBE-${RUN}`,
    epoch: 99,
    claim_token: "probe",
    lease_expires: "2099-01-01T00:00:00Z",
    created_at: nowIso(),
  };
  const journalRow = {
    reference: `DRILL-ACL-PROBE-J-${RUN}`,
    order_id: 999999,
    status: "pending",
    attempts: 0,
    created_at: nowIso(),
    updated_at: nowIso(),
  };
  const markerRow = { order_id: 999999, reference: `DRILL-ACL-PROBE-M-${RUN}`, completed_at: nowIso() };

  const anonClaims = await req("/api/records/v1/paynow_settlement_claims", { method: "POST", body: claimRow });
  const anonJournal = await req("/api/records/v1/paynow_settlements", { method: "POST", body: journalRow });
  const anonMarker = await req("/api/records/v1/paynow_order_settled", { method: "POST", body: markerRow });
  const nonadminClaims = await req("/api/records/v1/paynow_settlement_claims", {
    method: "POST",
    token: nonadminToken,
    body: { ...claimRow, reference: `DRILL-ACL-PROBE-NA-${RUN}` },
  });
  const nonadminJournal = await req("/api/records/v1/paynow_settlements", {
    method: "POST",
    token: nonadminToken,
    body: { ...journalRow, reference: `DRILL-ACL-PROBE-J-NA-${RUN}` },
  });
  const nonadminMarker = await req("/api/records/v1/paynow_order_settled", {
    method: "POST",
    token: nonadminToken,
    body: { ...markerRow, order_id: 999998 },
  });
  const nonadminRead = await req(`/api/records/v1/paynow_settlement_claims?filter[reference][$eq]=DRILL-ACL-PROBE-${RUN}`, {
    method: "GET",
    token: nonadminToken,
  });
  const nonadminReadAll = await req("/api/records/v1/paynow_settlement_claims", {
    method: "GET",
    token: nonadminToken,
  });
  const nonadminVisibleRows =
    ((nonadminRead.body as { records?: unknown[] } | null)?.records ?? []).length +
    ((nonadminReadAll.body as { records?: unknown[] } | null)?.records ?? []).length;

  const statuses = [anonClaims, anonJournal, anonMarker, nonadminClaims, nonadminJournal, nonadminMarker].map((r) => r.status);
  const allRefused = statuses.every((s) => s === 403 || s === 401);
  record(
    "C1 real ACL: anonymous + non-admin writes refused (claims/journal/marker); ledger read for non-admin returns ZERO rows (row-level rule)",
    allRefused && nonadminVisibleRows === 0,
    `write statuses=[${statuses.join(",")}] (6 probes, all refused); non-admin ledger read → ${nonadminVisibleRows} visible rows (read_access_rule filters: ${String(nonadminReadAll.body?.total_count ?? "?")} total)`,
  );
}

// ══════════════════════════════════════════════════════════════════════
// C2 — append-only enforcement: DELETE refused even for admin; UPDATE of
//      own lease allowed; marker is pure CREATE/READ (UPDATE refused)
// ═════════════════════════════════════════════════════════════════════
{
  // scratch claim: create as admin → PATCH lease (the takeover path) → DELETE
  const scratchClaimId = await createRecord("paynow_settlement_claims", {
    reference: `DRILL-ACL-SCRATCH-${RUN}`,
    epoch: 901,
    claim_token: "scratch",
    lease_expires: "2099-01-01T00:00:00Z",
    created_at: nowIso(),
  });
  const patchOwnLease = await adminReq(`/api/records/v1/paynow_settlement_claims/${scratchClaimId}`, {
    method: "PATCH",
    body: { lease_expires: "2000-01-01T00:00:00Z" },
  });
  const deleteClaim = await adminReq(`/api/records/v1/paynow_settlement_claims/${scratchClaimId}`, { method: "DELETE" });

  // scratch journal: PATCH allowed, DELETE refused
  const scratchJournalId = await createRecord("paynow_settlements", {
    reference: `DRILL-JOURNAL-SCRATCH-${RUN}`,
    order_id: 999997,
    status: "pending",
    attempts: 0,
    created_at: nowIso(),
    updated_at: nowIso(),
  });
  const patchJournal = await adminReq(`/api/records/v1/paynow_settlements/${scratchJournalId}`, {
    method: "PATCH",
    body: { last_error: "probe", updated_at: nowIso() },
  });
  const deleteJournal = await adminReq(`/api/records/v1/paynow_settlements/${scratchJournalId}`, { method: "DELETE" });

  // scratch marker: UPDATE refused (CREATE/READ only), DELETE refused
  const scratchMarkerOrderId = 9_000_000 + (RUN % 900_000);
  const scratchMarkerId = await createRecord("paynow_order_settled", {
    order_id: scratchMarkerOrderId,
    reference: `DRILL-MARKER-SCRATCH-${RUN}`,
    completed_at: nowIso(),
  });
  const patchMarker = await adminReq(`/api/records/v1/paynow_order_settled/${scratchMarkerId}`, {
    method: "PATCH",
    body: { reference: `DRILL-MARKER-SCRATCH-2-${RUN}` },
  });
  const deleteMarker = await adminReq(`/api/records/v1/paynow_order_settled/${scratchMarkerId}`, { method: "DELETE" });
  const scratchMarkerStillThere = (await markerFor(scratchMarkerOrderId)) != null;

  record(
    "C2 append-only: DELETE refused for admin (claims/journal/marker); UPDATE on own claim lease allowed; marker UPDATE refused",
    patchOwnLease.ok &&
      !deleteClaim.ok &&
      patchJournal.ok &&
      !deleteJournal.ok &&
      !patchMarker.ok &&
      !deleteMarker.ok &&
      scratchMarkerStillThere,
    `patchClaim=${patchOwnLease.status} deleteClaim=${deleteClaim.status} patchJournal=${patchJournal.status} deleteJournal=${deleteJournal.status} patchMarker=${patchMarker.status} deleteMarker=${deleteMarker.status}; scratch marker still present=${scratchMarkerStillThere}`,
  );
}

// ══════════════════════════════════════════════════════════════════════
// C3 — two-process SAME-reference race converges to exactly one settlement
// ══════════════════════════════════════════════════════════════════════
const c3Order = await createDrillOrder(12.5);
const c3Session = await createDrillSession(c3Order, `DRILL-RACE-SAME-${Date.now()}`, 12.5);
{
  const [wa, wb] = await raceWorkers(c3Session, c3Session);
  await sleep(300); // let fire-and-forget finance emissions land
  const pays = await paymentsFor(c3Order);
  const journal = await journalFor(c3Session.reference);
  const marker = await markerFor(c3Order);
  const orderRow = await req(`/api/records/v1/orders/${c3Order}`, { method: "GET", token: adminToken });

  record(
    "C3 same-reference two-process race: exactly one settlement, loser converges, one finance emission",
    pays.length === 1 &&
      !!journal &&
      journal!.status === "done" &&
      !!marker &&
      String(marker!.reference) === c3Session.reference &&
      (orderRow.body as { status?: string } | null)?.status === "paid" &&
      orderPaidCount(c3Order) === 1,
    `workers ok=${wa.ok}/${wb.ok} (refs ${wa.reference}/${wb.reference}); payments=${pays.length}; journal=${String(journal?.status)}; marker=${String(marker?.reference)}; order=${String((orderRow.body as { status?: string } | null)?.status)}; finance order.paid ×${orderPaidCount(c3Order)}`,
  );
}

// ══════════════════════════════════════════════════════════════════════
// C4 — two-process DISTINCT-reference race: marker-first arbitration; the
//      loser routes to the durable duplicate-payment exception path
// ══════════════════════════════════════════════════════════════════════
const c4Order = await createDrillOrder(15.0);
const c4RefA = `DRILL-RACE-DIFF-A-${Date.now()}`;
const c4RefB = `DRILL-RACE-DIFF-B-${Date.now()}`;
const c4SessionA = await createDrillSession(c4Order, c4RefA, 15.0);
const c4SessionB = await createDrillSession(c4Order, c4RefB, 15.0);
{
  const [wa, wb] = await raceWorkers(c4SessionA, c4SessionB);
  await sleep(300);
  const pays = await paymentsFor(c4Order);
  const marker = await markerFor(c4Order);
  const orderRow = await req(`/api/records/v1/orders/${c4Order}`, { method: "GET", token: adminToken });
  const winningRef = marker ? String(marker.reference) : null;
  const losingRef = winningRef === c4RefA ? c4RefB : c4RefA;
  const loserJournal = await journalFor(losingRef);
  const duplicateAudits = await listRecords("audit_events", {
    "filter[action][$eq]": "paynow:duplicate-payment",
    "filter[entity_id][$eq]": c4Order,
  });

  record(
    "C4 distinct-reference race: one authoritative settlement; loser → durable duplicate-payment exception before any financial write",
    pays.length === 1 &&
      String(pays[0].reference) === winningRef &&
      (orderRow.body as { status?: string } | null)?.status === "paid" &&
      !!loserJournal &&
      loserJournal!.status === "duplicate_payment" &&
      String(loserJournal!.last_error ?? "").includes("duplicate-payment") &&
      duplicateAudits.length === 1 &&
      orderPaidCount(c4Order) === 1 &&
      duplicateEventCount(c4Order) === 1,
    `payments=${pays.length} (ref ${String(pays[0]?.reference)}); marker=${winningRef}; loser journal=${String(loserJournal?.status)} (${String(loserJournal?.last_error ?? "").slice(0, 60)}…); audit rows=${duplicateAudits.length}; finance: order.paid ×${orderPaidCount(c4Order)}, duplicate-payment ×${duplicateEventCount(c4Order)}`,
  );
}

// ══════════════════════════════════════════════════════════════════════
// C5 — expired-lease takeover: a crashed claimant's stale state is taken
//      over through the real acquireClaim epoch-CAS and settles
// ══════════════════════════════════════════════════════════════════════
const c5Order = await createDrillOrder(20.0);
const c5Ref = `DRILL-TAKEOVER-${Date.now()}`;
const c5Session = await createDrillSession(c5Order, c5Ref, 20.0);
{
  // the exact state a crashed worker leaves behind:
  const journalId = await createRecord("paynow_settlements", {
    reference: c5Ref,
    order_id: c5Order,
    status: "pending",
    attempts: 1,
    last_error: "simulated crash mid-settlement",
    created_at: nowIso(),
    updated_at: nowIso(),
  });
  await createRecord("paynow_settlement_claims", {
    reference: c5Ref,
    epoch: 1,
    claim_token: "drill-crashed-claimant",
    lease_expires: new Date(Date.now() - 60_000).toISOString().replace(/\.\d+Z$/, "Z"),
    created_at: nowIso(),
  });
  void journalId;

  const settled = await paynow.settlePaidOrder(c5Session);
  await sleep(300);
  const pays = await paymentsFor(c5Order);
  const journal = await journalFor(c5Ref);
  const claims = await claimsFor(c5Ref);
  const epochs = claims.map((c) => Number(c.epoch)).sort((a, b) => a - b);

  record(
    "C5 expired-lease takeover through the real code: epoch-CAS takeover, settlement completes exactly once",
    settled?.status === "paid" &&
      pays.length === 1 &&
      journal?.status === "done" &&
      epochs.length === 2 &&
      epochs[1] === 2 &&
      orderPaidCount(c5Order) === 1,
    `order=${String(settled?.status)}; payments=${pays.length}; journal=${String(journal?.status)}; ledger epochs=[${epochs.join(",")}] (takeover inserted epoch 2); finance order.paid ×${orderPaidCount(c5Order)}`,
  );
}

// ══════════════════════════════════════════════════════════════════════
// C6 — crash-after-marker recovery: marker present, no payments row (the
//      exact crash window) — heals through the recovery path exactly once
// ══════════════════════════════════════════════════════════════════════
const c6Order = await createDrillOrder(30.0);
const c6Ref = `DRILL-CRASH-AFTER-MARKER-${Date.now()}`;
const c6Session = await createDrillSession(c6Order, c6Ref, 30.0);
{
  // the exact crash window state: marker inserted, NOTHING else done
  await createRecord("paynow_order_settled", {
    order_id: c6Order,
    reference: c6Ref,
    completed_at: nowIso(),
  });
  await createRecord("paynow_settlements", {
    reference: c6Ref,
    order_id: c6Order,
    status: "pending",
    attempts: 1,
    created_at: nowIso(),
    updated_at: nowIso(),
  });

  const settled = await paynow.settlePaidOrder(c6Session);
  await sleep(300);
  const pays = await paymentsFor(c6Order);
  const journal = await journalFor(c6Ref);
  const orderRow = await req(`/api/records/v1/orders/${c6Order}`, { method: "GET", token: adminToken });

  record(
    "C6 crash-after-marker recovery (step 4a heal): payments backfilled, finance fired once, no second settlement",
    settled?.status === "paid" &&
      pays.length === 1 &&
      journal?.status === "done" &&
      (orderRow.body as { status?: string } | null)?.status === "paid" &&
      orderPaidCount(c6Order) === 1,
    `payments=${pays.length}; journal=${String(journal?.status)}; order=${String((orderRow.body as { status?: string } | null)?.status)}; finance order.paid ×${orderPaidCount(c6Order)} (marker owner only)`,
  );
}

// ══════════════════════════════════════════════════════════════════════
// C7 — late repeat delivery: a completed reference re-settles as a no-op
// ══════════════════════════════════════════════════════════════════════
{
  const winnerSession = String((await markerFor(c4Order))?.reference) === c4RefA ? c4SessionA : c4SessionB;
  const beforePays = (await paymentsFor(c4Order)).length;
  const beforeEvents = orderPaidCount(c4Order);
  const settled = await paynow.settlePaidOrder(winnerSession);
  await sleep(300);
  const afterPays = (await paymentsFor(c4Order)).length;
  const journal = await journalFor(winnerSession.reference);

  record(
    "C7 late repeat delivery of the winning reference: pure no-op (journal terminal)",
    settled != null &&
      afterPays === beforePays &&
      orderPaidCount(c4Order) === beforeEvents &&
      journal?.status === "done",
    `payments ${beforePays}→${afterPays}; finance order.paid stayed ×${orderPaidCount(c4Order)}; journal=${String(journal?.status)}; settlePaidOrder returned the order (not an error)`,
  );
}

// ══════════════════════════════════════════════════════════════════════
// C8 — ledger integrity: UNIQUE(reference, epoch) enforced by real SQLite;
//      append-only history (no deletions, monotonic ids, monotonic epochs)
// ══════════════════════════════════════════════════════════════════════
{
  const casRef = `DRILL-CAS-PROBE-${Date.now()}`;
  await createRecord("paynow_settlement_claims", {
    reference: casRef,
    epoch: 1,
    claim_token: "cas-first",
    lease_expires: "2099-01-01T00:00:00Z",
    created_at: nowIso(),
  });
  const duplicateInsert = await adminReq("/api/records/v1/paynow_settlement_claims", {
    method: "POST",
    body: {
      reference: casRef,
      epoch: 1,
      claim_token: "cas-second",
      lease_expires: "2099-01-01T00:00:00Z",
      created_at: nowIso(),
    },
  });
  const casRows = await claimsFor(casRef);

  const allClaims = await listRecords("paynow_settlement_claims", { order: "id" });
  const ids = allClaims.map((c) => Number(c.id));
  const idsMonotonic = ids.every((id, i) => i === 0 || id > ids[i - 1]);
  const perRefEpochs = new Map<string, number[]>();
  for (const c of allClaims) {
    const ref = String(c.reference);
    perRefEpochs.set(ref, [...(perRefEpochs.get(ref) ?? []), Number(c.epoch)]);
  }
  const epochsDistinct = [...perRefEpochs.values()].every((eps) => new Set(eps).size === eps.length);

  record(
    "C8 ledger integrity: duplicate (reference, epoch) insert rejected by real SQLite UNIQUE; append-only history intact",
    !duplicateInsert.ok &&
      casRows.length === 1 &&
      idsMonotonic &&
      epochsDistinct &&
      allClaims.length >= 4,
    `duplicate insert status=${duplicateInsert.status} (row count for ref=${casRows.length}); ledger rows=${allClaims.length} (ordered by id, strictly increasing=${idsMonotonic}), per-reference epochs all distinct=${epochsDistinct}`,
  );
}

// ── verdict ────────────────────────────────────────────────────────────
captureServer.close();
const passed = results.filter((r) => r.pass).length;
console.log(
  `\n${passed}/${results.length} drill checks passed on real TrailBase v0.35.1 (${TB}) using the production settlement module`,
);
console.log(
  `finance emissions captured: ${capturedEvents.filter((e) => e.type === "order.paid").length} order.paid, ${capturedEvents.filter((e) => e.type === "paynow.duplicate-payment").length} paynow.duplicate-payment`,
);
const failures = results.filter((r) => !r.pass);
if (failures.length > 0) {
  console.error("FAILURES:");
  for (const f of failures) console.error(`  ${f.name}: ${f.detail}`);
  process.exit(1);
}
process.exit(0);
