// Payment-environment authority matrix.
//
// The question this file answers: can a deployment ever settle an order
// directly (no gateway) unless that was explicitly authorised? Every
// combination of PAYMENT_ENV, NODE_ENV and ALLOW_SIMULATED_PAYMENTS is
// enumerated, including missing values, conflicting values and unparseable
// junk. Production must be false even when every flag screams "allow".
import { describe, expect, it } from "vitest";
import {
  paymentEnvironment,
  simulatedPaymentsAllowed,
} from "../../mini-services/trade-engine/pay-gate";

type Env = Record<string, string | undefined>;
const env = (o: Env) => o as unknown as NodeJS.ProcessEnv;

const PAYMENT_ENVS = [undefined, "", "production", "prod", "PRODUCTION", "staging", "Staging", "dev", "development", "test", "garbage"];
const NODE_ENVS = [undefined, "", "production", "development", "test"];
const FLAGS = [undefined, "", "1", "0", "true", "false", "yes", "no", "on", "off", "maybe"];

describe("paymentEnvironment resolution", () => {
  it("explicit PAYMENT_ENV always wins over NODE_ENV", () => {
    expect(paymentEnvironment(env({ PAYMENT_ENV: "staging", NODE_ENV: "production" }))).toBe("staging");
    expect(paymentEnvironment(env({ PAYMENT_ENV: "production", NODE_ENV: "development" }))).toBe("production");
    expect(paymentEnvironment(env({ PAYMENT_ENV: "dev", NODE_ENV: "development" }))).toBe("dev");
  });

  it("a production-mode build cannot be downgraded to dev by an explicit dev declaration", () => {
    expect(paymentEnvironment(env({ PAYMENT_ENV: "dev", NODE_ENV: "production" }))).toBe("production");
    expect(paymentEnvironment(env({ PAYMENT_ENV: "development", NODE_ENV: "production" }))).toBe("production");
  });

  it("missing PAYMENT_ENV falls back to NODE_ENV, defaulting to dev", () => {
    expect(paymentEnvironment(env({ NODE_ENV: "production" }))).toBe("production");
    expect(paymentEnvironment(env({ NODE_ENV: "development" }))).toBe("dev");
    expect(paymentEnvironment(env({ NODE_ENV: undefined }))).toBe("dev");
  });

  it("unrecognised PAYMENT_ENV is not treated as an authority", () => {
    for (const v of ["", "test", "garbage", "prod-ish"]) {
      expect(paymentEnvironment(env({ PAYMENT_ENV: v, NODE_ENV: "production" }))).toBe("production");
      expect(paymentEnvironment(env({ PAYMENT_ENV: v, NODE_ENV: "development" }))).toBe("dev");
    }
  });
});

describe("simulated settlement is impossible in production, whatever the flags say", () => {
  it("production PAYMENT_ENV blocks every flag value", () => {
    for (const flag of FLAGS) {
      expect(
        simulatedPaymentsAllowed(env({ PAYMENT_ENV: "production", ALLOW_SIMULATED_PAYMENTS: flag })),
        `flag=${String(flag)}`,
      ).toBe(false);
    }
  });

  it("NODE_ENV=production with no PAYMENT_ENV blocks every flag value", () => {
    for (const flag of FLAGS) {
      expect(
        simulatedPaymentsAllowed(env({ NODE_ENV: "production", ALLOW_SIMULATED_PAYMENTS: flag })),
        `flag=${String(flag)}`,
      ).toBe(false);
    }
  });

  it("conflicting configuration resolves to the stricter authority", () => {
    // PAYMENT_ENV says production, the flag says allow: production wins.
    expect(
      simulatedPaymentsAllowed(env({ PAYMENT_ENV: "production", ALLOW_SIMULATED_PAYMENTS: "1" })),
    ).toBe(false);
    // A production build with a dev declaration: production wins.
    expect(
      simulatedPaymentsAllowed(
        env({ PAYMENT_ENV: "dev", NODE_ENV: "production", ALLOW_SIMULATED_PAYMENTS: "1" }),
      ),
    ).toBe(false);
  });
});

describe("staging requires an explicit opt-in", () => {
  it("missing or disabled flag keeps staging fail-closed", () => {
    for (const flag of [undefined, "", "0", "false", "no", "off", "maybe"]) {
      expect(
        simulatedPaymentsAllowed(env({ PAYMENT_ENV: "staging", ALLOW_SIMULATED_PAYMENTS: flag })),
        `flag=${String(flag)}`,
      ).toBe(false);
    }
  });

  it("an explicit enabling flag permits simulated settlement", () => {
    for (const flag of ["1", "true", "yes", "on"]) {
      expect(
        simulatedPaymentsAllowed(env({ PAYMENT_ENV: "staging", ALLOW_SIMULATED_PAYMENTS: flag })),
        `flag=${flag}`,
      ).toBe(true);
    }
  });
});

describe("dev keeps its documented default and honours an explicit disable", () => {
  it("unset flag means allowed in dev", () => {
    expect(simulatedPaymentsAllowed(env({ PAYMENT_ENV: "dev" }))).toBe(true);
    expect(simulatedPaymentsAllowed(env({ NODE_ENV: "development" }))).toBe(true);
  });

  it("an explicit disable is respected in dev", () => {
    for (const flag of ["0", "false", "no", "off"]) {
      expect(simulatedPaymentsAllowed(env({ PAYMENT_ENV: "dev", ALLOW_SIMULATED_PAYMENTS: flag }))).toBe(false);
    }
  });
});

describe("exhaustive matrix", () => {
  it("no combination outside staging-opted-in / dev ever permits direct settlement in production mode", () => {
    let checked = 0;
    for (const pe of PAYMENT_ENVS) {
      for (const ne of NODE_ENVS) {
        for (const flag of FLAGS) {
          const e = env({ PAYMENT_ENV: pe, NODE_ENV: ne, ALLOW_SIMULATED_PAYMENTS: flag });
          const resolved = paymentEnvironment(e);
          const allowed = simulatedPaymentsAllowed(e);
          checked++;
          if (resolved === "production") {
            expect(allowed, `pe=${pe} ne=${ne} flag=${flag}`).toBe(false);
          }
          if (allowed) {
            // Anything that settles directly must be a non-production
            // authority: staging with an explicit opt-in, or dev.
            expect(resolved === "staging" || resolved === "dev", `pe=${pe} ne=${ne} flag=${flag}`).toBe(true);
          }
        }
      }
    }
    expect(checked).toBe(PAYMENT_ENVS.length * NODE_ENVS.length * FLAGS.length);
  });

  it("covers at least 500 distinct configurations", () => {
    expect(PAYMENT_ENVS.length * NODE_ENVS.length * FLAGS.length).toBeGreaterThanOrEqual(500);
  });
});
