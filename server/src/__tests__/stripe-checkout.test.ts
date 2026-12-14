import { beforeEach, describe, expect, it, vi } from "vitest";

// createCheckoutSession is shared by Partner, Watchtower, University and the
// portal. Subscription metadata is OPT-IN: only a caller that passes
// `subscriptionMetadata` gets `subscription_data[metadata][...]`; every other
// caller's Stripe request stays byte-for-byte what it was (2026-12-13).

const stripe = vi.hoisted(() => ({
  request: vi.fn(async () => ({ id: "cs_test_1", url: "https://checkout.stripe.test/c/1" })),
}));

vi.mock("../services/stripe-client.js", () => ({
  stripeConfigured: () => true,
  stripeRequest: stripe.request,
}));

import { createCheckoutSession } from "../services/stripe-checkout.js";

const BASE = {
  email: "owner@acme.test",
  priceId: "price_test",
  successUrl: "https://example.test/ok",
  cancelUrl: "https://example.test/back",
  metadata: { source: "partner_network", partner_slug: "acme", partner_id: "p-1", tier: "performance" },
};

function sentParams(): Record<string, unknown> {
  expect(stripe.request).toHaveBeenCalledTimes(1);
  const call = stripe.request.mock.calls[0] as unknown[];
  expect(call[0]).toBe("POST");
  expect(call[1]).toBe("/checkout/sessions");
  return call[2] as Record<string, unknown>;
}

describe("createCheckoutSession subscription metadata", () => {
  beforeEach(() => vi.clearAllMocks());

  it("copies subscriptionMetadata into subscription_data[metadata] when given", async () => {
    await createCheckoutSession({ ...BASE, subscriptionMetadata: BASE.metadata } as any);
    const params = sentParams();
    expect(params["subscription_data[metadata][source]"]).toBe("partner_network");
    expect(params["subscription_data[metadata][partner_slug]"]).toBe("acme");
    expect(params["subscription_data[metadata][partner_id]"]).toBe("p-1");
    expect(params["subscription_data[metadata][tier]"]).toBe("performance");
    // The session's own metadata is unchanged.
    expect(params["metadata[source]"]).toBe("partner_network");
  });

  it("sends no subscription_data at all when the caller does not opt in", async () => {
    await createCheckoutSession({ ...BASE, metadata: { product: "watchtower", plan: "watchtower_monthly" } });
    const params = sentParams();
    expect(Object.keys(params).filter((k) => k.startsWith("subscription_data"))).toEqual([]);
    expect(params).toEqual({
      mode: "subscription",
      "line_items[0][price]": "price_test",
      "line_items[0][quantity]": 1,
      success_url: "https://example.test/ok",
      cancel_url: "https://example.test/back",
      customer_email: "owner@acme.test",
      "metadata[product]": "watchtower",
      "metadata[plan]": "watchtower_monthly",
    });
  });
});
