import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useLocalServer } from "./helpers/supertest-server.js";

// POST /api/watchtower/checkout: what the public route refuses (2026-12-22 audit).

const mocks = vi.hoisted(() => ({
  checkout: vi.fn(async () => ({ checkoutUrl: "https://checkout.stripe.test/c/wt", sessionId: "cs_wt_1" })),
}));

vi.mock("../services/stripe-checkout.js", () => ({ createCheckoutSession: mocks.checkout }));
vi.mock("../services/stripe-client.js", () => ({
  stripeConfigured: () => true,
  stripeRequest: vi.fn(async () => ({
    data: [{ id: "price_wt_test", active: true, lookup_key: "watchtower_monthly" }],
  })),
  verifyStripeSignature: vi.fn(() => true),
}));
vi.mock("../services/watchtower-stripe-handler.js", () => ({
  handleWatchtowerCheckout: vi.fn(),
  handleWatchtowerSubscriptionUpdated: vi.fn(),
  handleWatchtowerSubscriptionDeleted: vi.fn(),
}));

// eslint-disable-next-line import/first
import { watchtowerCheckoutRoutes } from "../routes/watchtower-checkout.js";

const local = useLocalServer();

function post(body: Record<string, unknown>) {
  const app = express();
  app.use(express.json());
  app.use("/api/watchtower", watchtowerCheckoutRoutes({} as any));
  return request(local.via(app))
    .post("/api/watchtower/checkout")
    .send({ brandName: "Acme", domain: "acme.test", email: "owner@acme.test", prompts: ["best crm"], ...body });
}

function checkoutArgs() {
  expect(mocks.checkout).toHaveBeenCalledTimes(1);
  return (mocks.checkout.mock.calls[0] as unknown[])[0] as {
    successUrl: string;
    cancelUrl: string;
    metadata: Record<string, string>;
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  process.env.WATCHTOWER_ENABLED = "true";
  delete process.env.WATCHTOWER_SUCCESS_URL;
  delete process.env.WATCHTOWER_RETURN_URL;
  delete process.env.WATCHTOWER_CANCEL_URL;
});

describe("returnUrl (WT-3)", () => {
  it.each([
    "https://evil.example/phish",
    "https://evilcoherencedaddy.com/",
    "https://coherencedaddy.com.evil.example/",
    "https://evil.example/?next=https://coherencedaddy.com",
    "https://coherencedaddy.com@evil.example/",
    "http://coherencedaddy.com/watchtower",
    "javascript:alert(1)",
    "/watchtower",
  ])("ignores %s and uses the default addresses", async (returnUrl) => {
    const res = await post({ returnUrl });
    expect(res.status).toBe(200);
    expect(checkoutArgs().successUrl).toBe(
      "https://app.coherencedaddy.com/watchtower?status=success&session_id={CHECKOUT_SESSION_ID}&product=watchtower",
    );
    expect(checkoutArgs().cancelUrl).toBe("https://coherencedaddy.com/watchtower?status=cancelled");
  });

  it.each(["https://coherencedaddy.com/thanks", "https://app.coherencedaddy.com/thanks"])(
    "keeps %s",
    async (returnUrl) => {
      const res = await post({ returnUrl });
      expect(res.status).toBe(200);
      expect(checkoutArgs().successUrl.startsWith(`${returnUrl}?status=success`)).toBe(true);
      expect(checkoutArgs().cancelUrl).toBe(`${returnUrl}?status=cancelled`);
    },
  );

  it("hands Stripe the parsed address, not the raw text", async () => {
    await post({ returnUrl: "https://coherencedaddy.com\\@evil.example/x" });
    expect(new URL(checkoutArgs().successUrl).hostname).toBe("coherencedaddy.com");
    expect(checkoutArgs().successUrl).not.toContain("\\");
  });
});

describe("sign-up closed (WT-2)", () => {
  it.each([undefined, "false", "1"])("answers 503 and sells nothing when WATCHTOWER_ENABLED is %s", async (value) => {
    if (value === undefined) delete process.env.WATCHTOWER_ENABLED;
    else process.env.WATCHTOWER_ENABLED = value;
    const res = await post({});
    expect(res.status).toBe(503);
    expect(res.body.error).toMatch(/not open right now/i);
    expect(mocks.checkout).not.toHaveBeenCalled();
  });
});

describe("competitors (WT-1)", () => {
  it("sends them on to the webhook, trimmed and without repeats", async () => {
    const res = await post({ competitors: [" Globex ", "globex", "", "Initech"] });
    expect(res.status).toBe(200);
    expect(checkoutArgs().metadata.competitors).toBe(JSON.stringify(["Globex", "Initech"]));
  });

  it("leaves the metadata as it was when none are named", async () => {
    await post({ competitors: [] });
    expect(checkoutArgs().metadata).not.toHaveProperty("competitors");
  });

  it.each([
    ["not an array", "Globex"],
    ["not strings", [1]],
    ["more than five", ["a", "b", "c", "d", "e", "f"]],
    ["a name over 80 characters", ["x".repeat(81)]],
    ["too long to travel in metadata", Array.from({ length: 5 }, (_, i) => `${i}${'"'.repeat(70)}`)],
  ])("refuses %s before any Stripe call", async (_label, competitors) => {
    const res = await post({ competitors });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/competitors/i);
    expect(mocks.checkout).not.toHaveBeenCalled();
  });
});

describe("errors", () => {
  it("does not show a buyer the internal message when Stripe checkout fails", async () => {
    mocks.checkout.mockRejectedValueOnce(new Error("Stripe 401: check STRIPE_SECRET_KEY"));
    const res = await post({});
    expect(res.status).toBe(500);
    expect(res.body.error).toBe("Could not start checkout. Please try again.");
  });
});
