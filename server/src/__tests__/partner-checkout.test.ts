import express from "express";
import request from "supertest";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { errorHandler } from "../middleware/index.js";
import { partnerRoutes } from "../routes/partner.js";
import { useLocalServer } from "./helpers/supertest-server.js";

// Partner checkout (2026-12-13):
//  (a) a tier that is not sold ("partner" was offered by the admin dropdown)
//      must be refused, not silently billed as Proof;
//  (b) the admin checkout lands the payer on her own partner dashboard (with
//      its token), the same page the public sign-up uses, not the board page;
//  (c) both checkouts put the partner metadata on the Subscription too, so
//      renewal, failed-payment and cancel events can be routed back to the
//      partner handler.

const mocks = vi.hoisted(() => ({
  checkout: vi.fn(async () => ({ checkoutUrl: "https://checkout.stripe.test/c/1", sessionId: "cs_test_1" })),
}));

vi.mock("../services/partner-onboarding.js", () => ({
  runPartnerOnboarding: vi.fn(),
  prefillPartnerFromWebsite: vi.fn(),
}));
vi.mock("../services/stripe-checkout.js", () => ({ createCheckoutSession: mocks.checkout }));
vi.mock("../services/stripe-client.js", () => ({ stripeConfigured: () => true }));
vi.mock("../services/email-templates.js", () => ({ sendTransactional: vi.fn() }));

// Chainable stand-in for the drizzle db: every builder call returns the same
// chain and awaiting it yields `rows` (same helper as partner-routes-auth).
function fakeDb(rows: unknown[] = []) {
  const calls: Array<{ method: string; args: unknown[] }> = [];
  const chain: any = new Proxy(function () {}, {
    get(_target, prop) {
      if (prop === "then") return (resolve: (v: unknown) => void) => resolve(rows);
      return (...args: unknown[]) => {
        calls.push({ method: String(prop), args });
        return chain;
      };
    },
  });
  return { db: chain, calls };
}

function createApp(db: unknown) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as any).actor = { type: "board", userId: "user-1", companyIds: [], source: "session", isInstanceAdmin: false };
    next();
  });
  app.use("/api/partners", partnerRoutes(db as any));
  app.use(errorHandler);
  return app;
}

function partnerRow(overrides: Record<string, unknown> = {}) {
  return {
    id: "p-1",
    slug: "acme",
    name: "Acme",
    contactEmail: "owner@acme.test",
    tier: "performance",
    dashboardToken: "tok-1",
    stripeCustomerId: null,
    ...overrides,
  };
}

const ENV_KEYS = [
  "STRIPE_PRICE_PARTNER_PROOF",
  "STRIPE_PRICE_PARTNER_PERFORMANCE",
  "STRIPE_PRICE_PARTNER_PREMIUM",
  "PARTNER_CHECKOUT_SUCCESS_URL",
  "PARTNER_CHECKOUT_CANCEL_URL",
  "PARTNER_PUBLIC_CHECKOUT_SUCCESS_URL",
  "PARTNER_PUBLIC_CHECKOUT_CANCEL_URL",
  "PAPERCLIP_PUBLIC_URL",
] as const;
const savedEnv: Record<string, string | undefined> = {};
for (const k of ENV_KEYS) savedEnv[k] = process.env[k];

const local = useLocalServer();

function lastCheckoutArgs() {
  expect(mocks.checkout).toHaveBeenCalledTimes(1);
  return (mocks.checkout.mock.calls[0] as unknown[])[0] as {
    priceId: string;
    successUrl: string;
    cancelUrl: string;
    metadata: Record<string, string>;
    subscriptionMetadata?: Record<string, string>;
  };
}

describe("POST /api/partners/:slug/checkout (admin)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    for (const k of ENV_KEYS) delete process.env[k];
    process.env.STRIPE_PRICE_PARTNER_PROOF = "price_proof_test";
    process.env.STRIPE_PRICE_PARTNER_PERFORMANCE = "price_performance_test";
    process.env.STRIPE_PRICE_PARTNER_PREMIUM = "price_premium_test";
  });
  afterAll(() => {
    for (const k of ENV_KEYS) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
  });

  it("bills the Performance price for a performance partner", async () => {
    const { db } = fakeDb([partnerRow()]);
    const res = await request(local.via(createApp(db))).post("/api/partners/acme/checkout");
    expect(res.status).toBe(200);
    expect(lastCheckoutArgs().priceId).toBe("price_performance_test");
  });

  it("refuses a tier that is not sold (the old 'partner' value) instead of billing Proof", async () => {
    const { db } = fakeDb([partnerRow({ tier: "partner" })]);
    const res = await request(local.via(createApp(db))).post("/api/partners/acme/checkout");
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/proof, performance, premium/);
    expect(mocks.checkout).not.toHaveBeenCalled();
  });

  it("lands the payer on her partner dashboard with its token, not the board page", async () => {
    const { db } = fakeDb([partnerRow()]);
    const res = await request(local.via(createApp(db))).post("/api/partners/acme/checkout");
    expect(res.status).toBe(200);
    const args = lastCheckoutArgs();
    expect(args.successUrl).toBe(
      "https://api.coherencedaddy.com/partner-dashboard/acme?token=tok-1&checkout=success",
    );
    expect(args.cancelUrl).toBe("https://api.coherencedaddy.com/partner-dashboard/acme?token=tok-1");
    expect(args.successUrl).not.toContain("/partners/");
    expect(args.cancelUrl).not.toContain("/partners/");
  });

  it("still honours PARTNER_CHECKOUT_SUCCESS_URL / _CANCEL_URL when set", async () => {
    process.env.PARTNER_CHECKOUT_SUCCESS_URL = "https://example.test/ok";
    process.env.PARTNER_CHECKOUT_CANCEL_URL = "https://example.test/back";
    const { db } = fakeDb([partnerRow()]);
    await request(local.via(createApp(db))).post("/api/partners/acme/checkout");
    const args = lastCheckoutArgs();
    expect(args.successUrl).toBe("https://example.test/ok");
    expect(args.cancelUrl).toBe("https://example.test/back");
  });

  it("puts the partner metadata on the Subscription as well as the Checkout session", async () => {
    const { db } = fakeDb([partnerRow()]);
    await request(local.via(createApp(db))).post("/api/partners/acme/checkout");
    const args = lastCheckoutArgs();
    const expected = { source: "partner_network", partner_slug: "acme", partner_id: "p-1", tier: "performance" };
    expect(args.metadata).toEqual(expected);
    expect(args.subscriptionMetadata).toEqual(expected);
  });
});

describe("POST /api/partners/public/enroll", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    for (const k of ENV_KEYS) delete process.env[k];
    process.env.STRIPE_PRICE_PARTNER_PERFORMANCE = "price_performance_test";
  });

  it("puts the partner metadata on the Subscription as well as the Checkout session", async () => {
    const { db } = fakeDb([partnerRow()]);
    const res = await request(local.via(createApp(db)))
      .post("/api/partners/public/enroll")
      .send({ businessName: "Acme", email: "owner@acme.test", tier: "performance" });
    expect(res.status).toBe(200);
    const args = lastCheckoutArgs();
    expect(args.metadata.source).toBe("partner_network");
    expect(args.subscriptionMetadata).toEqual(args.metadata);
    expect(args.subscriptionMetadata?.partner_id).toBe("p-1");
  });
});
