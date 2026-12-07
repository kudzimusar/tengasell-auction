// service-port.ts — port resolution shared by the Bun mini-services.
//
// The container exports PORT for the PUBLIC gateway. A mini-service that reads
// PORT would bind the gateway's port, collide with it, and still be unreachable
// by the callers that target its real port (review finding on PR #26).
// Each service therefore reads only its own variable.
export function resolveServicePort(
  env: Record<string, string | undefined>,
  specific: string,
  fallback: number,
): number {
  const raw = env[specific];
  if (raw == null || String(raw).trim() === "") return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}
