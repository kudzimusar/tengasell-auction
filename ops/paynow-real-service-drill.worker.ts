// paynow-real-service-drill.worker.ts — one real settlement worker.
//
// Spawned (two at a time) by ops/paynow-real-service-drill.ts to create a
// GENUINE two-process race through the real records API: each worker is its
// own process, its own module state (the in-process `settling` Set cannot
// help), its own HTTP connections. Env (TRAILBASE_URL / ADMIN_USERNAME /
// ADMIN_PASSWORD / FINANCE_URL / PAYNOW_CLAIM_LEASE_MS) is inherited.
//
// argv[2] = JSON session row. Prints a JSON outcome line on stdout.

interface Payload {
  session: Record<string, unknown>;
}

const payload: Payload = JSON.parse(process.argv[2] ?? "{}");

import("../src/lib/server/paynow-order.ts")
  .then(async (m) => {
    const session = payload.session as Parameters<typeof m.settlePaidOrder>[0];
    const result = await m.settlePaidOrder(session);
    console.log(
      JSON.stringify({
        ok: true,
        orderStatus: result?.status ?? null,
        paidAt: result?.paid_at ?? null,
        reference: session.reference,
      }),
    );
    // The real settlement worker is a long-lived server process; this drill
    // worker is not. Let the fire-and-forget finance emission leave the socket
    // before teardown, or the duplicate-payment exception event is lost to the
    // exit race (observed as C4 failing with audit+journal written but no event).
    await new Promise((resolve) => setTimeout(resolve, 250));
    process.exit(0);
  })
  .catch((err: unknown) => {
    console.log(
      JSON.stringify({
        ok: false,
        reference: payload.session?.reference ?? null,
        error: String((err as Error)?.message ?? err),
      }),
    );
    process.exit(1);
  });
