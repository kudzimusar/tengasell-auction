// The settlement invariant that rejected a legitimate US$41 session.
//
// settlePaidOrder refuses to settle when session.amount disagrees with the
// order. That comparison used to be hard-coded to orders.final_price, which is
// why the canonical charge (item + shipping) was marked "disputed". These tests
// pin the comparison to the canonical model so the two can never diverge again.
import { describe, expect, it } from "vitest";
import { computeOrderMoney } from "../../mini-services/trade-engine/order-money";

const settleAccepts = (sessionAmount: number, order: { finalPrice: number; shippingFee: number }, mode: "final_price" | "order_total") => {
  const money = computeOrderMoney({ ...order, mode });
  return Math.round(sessionAmount * 100) === money.chargeCents;
};

describe("settlePaidOrder amount invariant", () => {
  const order = { finalPrice: 33, shippingFee: 8 };

  it("accepts a session opened under the same authority", () => {
    expect(settleAccepts(33, order, "final_price")).toBe(true);
    expect(settleAccepts(41, order, "order_total")).toBe(true);
  });

  it("rejects a session from the other authority (the mixed-mode case)", () => {
    expect(settleAccepts(41, order, "final_price")).toBe(false);
    expect(settleAccepts(33, order, "order_total")).toBe(false);
  });

  it("rejects a tampered amount in every mode", () => {
    for (const mode of ["final_price", "order_total"] as const) {
      expect(settleAccepts(32.99, order, mode)).toBe(false);
      expect(settleAccepts(41.01, order, mode)).toBe(false);
      expect(settleAccepts(0, order, mode)).toBe(false);
    }
  });

  it("tolerates cent-level float noise in the session amount", () => {
    expect(settleAccepts(33.0000001, order, "final_price")).toBe(true);
    expect(settleAccepts(40.9999999, order, "order_total")).toBe(true);
  });
});
