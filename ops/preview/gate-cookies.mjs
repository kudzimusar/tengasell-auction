// Decode only well-formed preview cookies. Malformed public Cookie headers must
// not throw inside the HTTP or WebSocket upgrade handlers and kill the gate.
export function parseCookies(header) {
  const cookies = Object.create(null);
  if (typeof header !== "string" || header.length > 8192) return cookies;

  for (const part of header.split(";")) {
    const at = part.indexOf("=");
    if (at <= 0) continue;
    const name = part.slice(0, at).trim();
    if (!name) continue;
    try {
      cookies[name] = decodeURIComponent(part.slice(at + 1).trim());
    } catch {
      // Ignore malformed cookies; the required signed session still fails closed.
    }
  }
  return cookies;
}
