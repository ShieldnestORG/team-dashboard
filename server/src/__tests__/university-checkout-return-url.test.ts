// ---------------------------------------------------------------------------
// Coherent Ones University — checkout `returnUrl` allow-list.
//
// body.returnUrl becomes Stripe's success/cancel address on a PUBLIC route, so
// only https pages on coherencedaddy.com (or a subdomain) are accepted; anything
// else is ignored and the default is used. Stripe and the db are stubbed.
// ---------------------------------------------------------------------------

import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
import { useLocalServer } from "./helpers/supertest-server.js";

vi.mock("../services/stripe-client.js", () => ({
  stripeConfigured: () => true,
  universityStripeKey: () => "rk_test_university",
  stripeRequest: vi.fn(async () => ({
    data: [{ id: "price_uni_test", active: true, lookup_key: "university_monthly" }],
  })),
  verifyStripeSignature: () => true,
}));

const { checkoutSpy } = vi.hoisted(() => ({
  checkoutSpy: vi.fn(async (_opts: unknown) => ({
    checkoutUrl: "https://checkout.stripe.test/session",
    sessionId: "cs_test_123",
  })),
}));
vi.mock("../services/stripe-checkout.js", () => ({
  createCheckoutSession: checkoutSpy,
}));

import { universityCheckoutRoutes } from "../routes/university-checkout.js";

function makeApp() {
  const app = express();
  app.use(express.json());
  // Member count 0 (founding window open); no existing membership.
  const db = {
    select: () => ({
      from: () =>
        Object.assign(Promise.resolve([{ n: 0 }]), {
          where: () => ({ limit: async () => [] }),
        }),
    }),
  } as unknown as Db;
  app.use("/api/university", universityCheckoutRoutes(db));
  return app;
}

const local = useLocalServer();

const DEFAULT_SUCCESS = "https://app.coherencedaddy.com/university?";
const DEFAULT_CANCEL = "https://coherencedaddy.com/university?";

async function checkout(returnUrl: unknown) {
  const res = await request(local.via(makeApp()))
    .post("/api/university/checkout")
    .send({ email: "buyer@example.com", returnUrl });
  expect(res.status).toBe(200);
  return checkoutSpy.mock.calls[0]![0] as { successUrl: string; cancelUrl: string };
}

describe("POST /api/university/checkout — returnUrl allow-list", () => {
  beforeEach(() => {
    checkoutSpy.mockClear();
    delete process.env.UNIVERSITY_SUCCESS_URL;
    delete process.env.UNIVERSITY_CANCEL_URL;
  });

  it.each([
    "https://evil.example/landing",
    "https://coherencedaddy.com.evil.example/x",
    "https://evilcoherencedaddy.com/x",
    "https://coherencedaddy.com@evil.example/x",
    "https://evil.example/?next=https://coherencedaddy.com",
    "https://evil.example\\.coherencedaddy.com/x",
    "http://coherencedaddy.com/university",
    "javascript:alert(1)//coherencedaddy.com",
    "//evil.example/x",
    "not a url",
  ])("ignores %s and uses the defaults", async (returnUrl) => {
    const opts = await checkout(returnUrl);
    expect(opts.successUrl.startsWith(DEFAULT_SUCCESS)).toBe(true);
    expect(opts.cancelUrl.startsWith(DEFAULT_CANCEL)).toBe(true);
  });

  it.each([
    "https://coherencedaddy.com/university",
    "https://app.coherencedaddy.com/welcome",
  ])("keeps %s", async (returnUrl) => {
    const opts = await checkout(returnUrl);
    expect(opts.successUrl.startsWith(`${returnUrl}?status=success`)).toBe(true);
    expect(opts.cancelUrl).toBe(`${returnUrl}?status=cancelled`);
  });
});
