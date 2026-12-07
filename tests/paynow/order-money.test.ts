// Canonical money model — the US$33/US$41 defect, and the cases around it.
import { describe, expect, it } from "vitest";
import {
  computeOrderMoney,
  resolveChargeMode,
  settlementReference,
  looksLikePhone,
  escrowKey,
} from "../../mini-services/trade-engine/order-money";

describe("charge mode authority", () => {
  it("defaults to the long-standing final_price behaviour (no live pricing change)", () => {
    expect(resolveChargeMode({})).toBe("final_price");
    expect(resolveChargeMode({ PAYMENT_CHARGE_MODE: "" })).toBe("final_price");
    expect(resolveChargeMode({ PAYMENT_CHARGE_MODE: "nonsense" })).toBe("final_price");
  });

  it("accepts the canonical order_total authority", () => {
    expect(resolveChargeMode({ PAYMENT_CHARGE_MODE: "order_total" })).toBe("order_total");
    expect(resolveChargeMode({ PAYMENT_CHARGE_MODE: " ORDER-TOTAL " })).toBe("order_total");
  });
});

describe("nonzero shipping", () => {
  const order = { finalPrice: 33, shippingFee: 8 };

  it("legacy mode charges the win price and escrows exactly that", () => {
    const m = computeOrderMoney({ ...order, mode: "final_price" });
    expect(m.itemCents).toBe(3300);
    expect(m.shippingCents).toBe(800);
    expect(m.totalCents).toBe(4100);
    expect(m.chargeCents).toBe(3300);
    expect(m.escrowCents).toBe(3300); // was 4100 — the unbacked liability
    expect(m.appliedShippingCents).toBe(0);
    expect(m.uncollectedShippingCents).toBe(800);
    expect(m.coherent).toBe(false);
  });

  it("canonical mode charges the contract total and escrows the same", () => {
    const m = computeOrderMoney({ ...order, mode: "order_total" });
    expect(m.chargeCents).toBe(4100);
    expect(m.escrowCents).toBe(4100);
    expect(m.appliedShippingCents).toBe(800);
    expect(m.uncollectedShippingCents).toBe(0);
    expect(m.coherent).toBe(true);
  });

  it("the US$33/US$41 defect cannot recur: escrow is always the collection", () => {
    for (const mode of ["final_price", "order_total"] as const) {
      for (const shippingFee of [0, 0.01, 8, 150.5, null, undefined]) {
        const m = computeOrderMoney({ finalPrice: 33, shippingFee, mode });
        expect(m.escrowCents).toBe(m.chargeCents);
        expect(m.appliedShippingCents).toBe(Math.max(0, m.chargeCents - m.itemCents));
        expect(m.appliedShippingCents + m.itemCents).toBe(m.chargeCents);
      }
    }
  });
});

describe("zero and missing shipping", () => {
  it("treats missing shipping as zero in both modes", () => {
    const legacy = computeOrderMoney({ finalPrice: 20, shippingFee: null, mode: "final_price" });
    const canon = computeOrderMoney({ finalPrice: 20, shippingFee: null, mode: "order_total" });
    expect(legacy.chargeCents).toBe(2000);
    expect(canon.chargeCents).toBe(2000);
    expect(legacy.coherent).toBe(true);
    expect(canon.coherent).toBe(true);
  });
});

describe("rounding", () => {
  it("keeps cent arithmetic exact for fractional prices", () => {
    const m = computeOrderMoney({ finalPrice: 33.335, shippingFee: 8.005, mode: "order_total" });
    expect(m.itemCents).toBe(3334);
    expect(m.shippingCents).toBe(801);
    expect(m.chargeCents).toBe(4135);
    expect(m.chargeCents).toBe(m.itemCents + m.shippingCents);
  });

  it("never produces a negative charge from bad input", () => {
    const m = computeOrderMoney({ finalPrice: -5, shippingFee: -2, mode: "order_total" });
    expect(m.chargeCents).toBe(0);
    expect(m.escrowCents).toBe(0);
  });
});

describe("refunds", () => {
  it("the refundable ceiling is what was actually collected", () => {
    const legacy = computeOrderMoney({ finalPrice: 33, shippingFee: 8, mode: "final_price" });
    const canon = computeOrderMoney({ finalPrice: 33, shippingFee: 8, mode: "order_total" });
    // A refund may never exceed the collection, so the legacy mode must not
    // refund the uncollected shipping either.
    expect(legacy.escrowCents).toBe(3300);
    expect(canon.escrowCents).toBe(4100);
  });
});

describe("retries are deterministic", () => {
  it("recomputing for the same order yields identical numbers", () => {
    const a = computeOrderMoney({ finalPrice: 33, shippingFee: 8, mode: "order_total" });
    const b = computeOrderMoney({ finalPrice: 33, shippingFee: 8, mode: "order_total" });
    expect(a).toEqual(b);
  });

  it("the escrow key is stable per order, independent of amounts", () => {
    expect(escrowKey(6)).toBe("ESC-6");
    expect(escrowKey(6)).toBe(escrowKey(6));
    expect(escrowKey(7)).not.toBe(escrowKey(6));
  });
});

describe("duplicate payments", () => {
  it("two settlements of one order share one escrow key", () => {
    const orderId = 6;
    const first = computeOrderMoney({ finalPrice: 33, shippingFee: 8, mode: "order_total" });
    const second = computeOrderMoney({ finalPrice: 33, shippingFee: 8, mode: "order_total" });
    expect(escrowKey(orderId)).toBe(escrowKey(orderId));
    expect(first.chargeCents).toBe(second.chargeCents);
  });
});

describe("settlement references carry no personal data", () => {
  it("recognises phone-like references", () => {
    expect(looksLikePhone("0771000001")).toBe(true);
    expect(looksLikePhone("+263771000001")).toBe(true);
    expect(looksLikePhone("077 100 0001")).toBe(true);
    expect(looksLikePhone("TS-ORDR6-1796635512624")).toBe(false);
    expect(looksLikePhone("ECO-ORD6-123456")).toBe(false);
  });

  it("replaces a phone number with a synthetic reference", () => {
    const ref = settlementReference({ method: "ecocash", orderId: 6, supplied: "0771000001" });
    expect(ref).toMatch(/^ECOCASH-ORD6-\d{6}$/);
    expect(ref).not.toContain("0771000001");
  });

  it("preserves a gateway reference verbatim", () => {
    const ref = settlementReference({
      method: "paynow-ecocash",
      orderId: 6,
      supplied: "TS-ORDR6-1796635512624",
    });
    expect(ref).toBe("TS-ORDR6-1796635512624");
  });

  it("generates a reference when none is supplied", () => {
    const ref = settlementReference({ method: "ecocash", orderId: 9 });
    expect(ref).toMatch(/^ECOCASH-ORD9-\d{6}$/);
  });
});
