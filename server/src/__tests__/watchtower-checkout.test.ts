import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useLocalServer } from "./helpers/supertest-server.js";

// POST /api/watchtower/checkout (2026-12-13).
//
// Prompts travel to the webhook inside Stripe metadata (500-character cap per
// value), split over as many keys as they need. Cut JSON does not parse, and
// the webhook would create the subscription with ZERO prompts, so a list over
// the total limit is refused with a plain 400 the signup form already shows
// (`json.error`), never cut.
//
// The storefront form (coherencedaddy-landing WatchtowerSignup.tsx) reads
// `json.checkoutUrl`; the route answered `{ url }`. It now answers both.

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

function makeApp() {
  const app = express();
  app.use(express.json());
  app.use("/api/watchtower", watchtowerCheckoutRoutes({} as any));
  return app;
}

const local = useLocalServer();

function body(prompts: string[]) {
  return { brandName: "Acme", domain: "acme.test", email: "owner@acme.test", prompts };
}

// Prompts whose JSON.stringify is exactly `len` characters long.
function promptsWithJsonLength(len: number): string[] {
  // JSON of ["x…x"] is the text plus 4 characters: [ " " ]
  const p = ["a".repeat(len - 4)];
  expect(JSON.stringify(p).length).toBe(len);
  return p;
}

function checkoutArgs() {
  expect(mocks.checkout).toHaveBeenCalledTimes(1);
  return (mocks.checkout.mock.calls[0] as unknown[])[0] as {
    metadata: Record<string, string>;
    subscriptionMetadata?: Record<string, string>;
  };
}

describe("POST /api/watchtower/checkout prompt size", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // The route sells nothing unless the weekly job is on (2026-12-22).
    process.env.WATCHTOWER_ENABLED = "true";
    delete process.env.WATCHTOWER_SUCCESS_URL;
    delete process.env.WATCHTOWER_RETURN_URL;
    delete process.env.WATCHTOWER_CANCEL_URL;
  });

  // What the webhook reads back: key, key_2, key_3 and so on, in order.
  function joined(metadata: Record<string, string>, key: string) {
    const parts = [metadata[key]];
    for (let i = 2; metadata[`${key}_${i}`] !== undefined; i++) parts.push(metadata[`${key}_${i}`]);
    return parts.join("");
  }

  function expectValuesFit(metadata: Record<string, string>) {
    for (const [key, value] of Object.entries(metadata)) {
      expect(value.length, key).toBeLessThanOrEqual(490);
    }
  }

  it("accepts 25 prompts and sends them whole across several metadata values", async () => {
    const prompts = Array.from(
      { length: 25 },
      (_, i) => `best project tool for a small design agency ${i}`,
    );
    const res = await request(local.via(makeApp())).post("/api/watchtower/checkout").send(body(prompts));
    expect(res.status).toBe(200);
    const { metadata } = checkoutArgs();
    expectValuesFit(metadata);
    expect(metadata.prompts_2).toBeDefined();
    expect(JSON.parse(joined(metadata, "prompts"))).toEqual(prompts);
  });

  it("sends a 1500-character brand description whole, and cuts anything longer at 1500", async () => {
    // Spaces and two-unit characters land on the chunk edges.
    const groundTruth = "We sell tea \u{1F375} and cups. ".repeat(100).slice(0, 1499) + ".";
    const res = await request(local.via(makeApp()))
      .post("/api/watchtower/checkout")
      .send({ ...body(["best tea shop"]), groundTruth: `${groundTruth} and more` });
    expect(res.status).toBe(200);
    const { metadata } = checkoutArgs();
    expectValuesFit(metadata);
    for (const [key, value] of Object.entries(metadata)) {
      if (!key.startsWith("ground_truth")) continue;
      expect(value, key).toBe(value.trim());
      // A lone half of a surrogate pair cannot be form-encoded.
      expect(() => encodeURIComponent(value), key).not.toThrow();
    }
    expect(joined(metadata, "ground_truth")).toBe(groundTruth);
  });

  it("does not leave half a character at the 1500 cut", async () => {
    const groundTruth = "a".repeat(1499) + "\u{1F375}";
    const res = await request(local.via(makeApp()))
      .post("/api/watchtower/checkout")
      .send({ ...body(["best tea shop"]), groundTruth });
    expect(res.status).toBe(200);
    expect(joined(checkoutArgs().metadata, "ground_truth")).toBe("a".repeat(1499));
  });

  it("accepts prompts whose JSON is exactly 4900 characters", async () => {
    const prompts = promptsWithJsonLength(4900);
    const res = await request(local.via(makeApp())).post("/api/watchtower/checkout").send(body(prompts));
    expect(res.status).toBe(200);
    const { metadata } = checkoutArgs();
    expectValuesFit(metadata);
    expect(joined(metadata, "prompts")).toBe(JSON.stringify(prompts));
  });

  it("refuses prompts whose JSON is 4901 characters, before any Stripe call", async () => {
    const res = await request(local.via(makeApp()))
      .post("/api/watchtower/checkout")
      .send(body(promptsWithJsonLength(4901)));
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/too long/i);
    expect(res.body.error).toMatch(/4900 characters/);
    expect(res.body.error).toMatch(/after you subscribe/i);
    expect(mocks.checkout).not.toHaveBeenCalled();
  });

  it("sends short prompts unchanged and does not opt in to subscription metadata", async () => {
    const prompts = ["best CRM for a five-person agency", "alternatives to a big-name email tool"];
    const res = await request(local.via(makeApp())).post("/api/watchtower/checkout").send(body(prompts));
    expect(res.status).toBe(200);
    const args = checkoutArgs();
    expect(JSON.parse(args.metadata.prompts)).toEqual(prompts);
    expect(args.subscriptionMetadata).toBeUndefined();
  });

  it("answers with checkoutUrl (what the storefront form reads) and keeps url", async () => {
    const res = await request(local.via(makeApp()))
      .post("/api/watchtower/checkout")
      .send(body(["best CRM for a five-person agency"]));
    expect(res.status).toBe(200);
    expect(res.body.checkoutUrl).toBe("https://checkout.stripe.test/c/wt");
    expect(res.body.url).toBe("https://checkout.stripe.test/c/wt");
    expect(res.body.sessionId).toBe("cs_wt_1");
  });
});
