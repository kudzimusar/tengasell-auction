// Review finding (PR #26): the container exports PORT for the public gateway.
// A mini-service that inherits PORT binds the gateway's port instead of its
// own, collides with it and becomes unreachable at the port callers use.
import { describe, expect, it } from "vitest";
import { resolveServicePort } from "../../mini-services/service-port";

describe("mini-service port resolution", () => {
  it("ignores the container's public PORT", () => {
    expect(resolveServicePort({ PORT: "8080" }, "TRADE_ENGINE_PORT", 3002)).toBe(3002);
    expect(resolveServicePort({ PORT: "8080" }, "FINANCE_PORT", 3006)).toBe(3006);
  });

  it("honours the service-specific variable", () => {
    expect(resolveServicePort({ PORT: "8080", TRADE_ENGINE_PORT: "3102" }, "TRADE_ENGINE_PORT", 3002)).toBe(3102);
    expect(resolveServicePort({ PORT: "8080", FINANCE_PORT: "3106" }, "FINANCE_PORT", 3006)).toBe(3106);
  });

  it("falls back on junk or out-of-range values rather than binding something odd", () => {
    for (const bad of ["", " ", "abc", "0", "-1", "NaN"]) {
      expect(resolveServicePort({ TRADE_ENGINE_PORT: bad }, "TRADE_ENGINE_PORT", 3002)).toBe(3002);
    }
  });

  it("the two services never resolve to the same port by default", () => {
    const env = { PORT: "8080" };
    const engine = resolveServicePort(env, "TRADE_ENGINE_PORT", 3002);
    const finance = resolveServicePort(env, "FINANCE_PORT", 3006);
    expect(engine).not.toBe(finance);
    expect(engine).not.toBe(8080);
    expect(finance).not.toBe(8080);
  });
});
