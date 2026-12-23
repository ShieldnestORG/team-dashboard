// PDS-11: the public partner and directory enroll routes had no limit of their
// own and answered the browser with raw internal error messages.

import express from "express";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { publicFormRateLimit } from "../middleware/global-rate-limit.js";
import { useLocalServer } from "./helpers/supertest-server.js";

const mocks = vi.hoisted(() => ({ checkout: vi.fn() }));

vi.mock("../services/partner-onboarding.js", () => ({
  runPartnerOnboarding: vi.fn(),
  prefillPartnerFromWebsite: vi.fn(),
}));
vi.mock("../services/stripe-checkout.js", () => ({ createCheckoutSession: mocks.checkout }));
vi.mock("../services/stripe-client.js", () => ({
  stripeConfigured: () => true,
  stripeRequest: vi.fn(),
  verifyStripeSignature: () => true,
}));
vi.mock("../services/email-templates.js", () => ({ sendTransactional: vi.fn() }));
vi.mock("../services/directory-listings.js", () => ({
  LISTING_TIERS: { verified: {} },
  directoryListingsService: () => ({ createCheckoutSession: mocks.checkout }),
}));

// eslint-disable-next-line import/first
import { partnerRoutes } from "../routes/partner.js";
// eslint-disable-next-line import/first
import { directoryListingsRoutes } from "../routes/directory-listings.js";

// Selects answer `rows` in order (then []); inserts return one partner.
function fakeDb(rows: unknown[][]) {
  const chain = (result: unknown): any =>
    new Proxy(function () {}, {
      get(_t, prop) {
        if (prop === "then") return (resolve: (v: unknown) => void) => resolve(result);
        return () => chain(result);
      },
    });
  return {
    select: () => chain(rows.shift() ?? []),
    insert: () => chain([{ id: "p-1" }]),
    update: () => chain([]),
  };
}

function app(db: unknown) {
  const a = express();
  a.use(express.json());
  a.use("/partners", partnerRoutes(db as never));
  a.use("/directory", directoryListingsRoutes(db as never));
  return a;
}

const local = useLocalServer();
const SECRET = "connect ECONNREFUSED 10.0.0.5:5432 (internal detail)";
const saved = process.env.STRIPE_PRICE_PARTNER_PROOF;

const ROUTES = [
  {
    name: "partners",
    path: "/partners/public/enroll",
    body: { businessName: "Acme", email: "a@acme.test", tier: "proof" },
    rows: () => [[]],
  },
  {
    name: "directory",
    path: "/directory/public/enroll",
    body: { companySlug: "acme", email: "a@acme.test", tier: "verified" },
    rows: () => [[{ id: 1 }]],
  },
];

describe.each(ROUTES)("public enroll: $name", ({ path, body, rows }) => {
  beforeAll(() => {
    process.env.STRIPE_PRICE_PARTNER_PROOF = "price_proof_test";
  });
  afterAll(() => {
    if (saved === undefined) delete process.env.STRIPE_PRICE_PARTNER_PROOF;
    else process.env.STRIPE_PRICE_PARTNER_PROOF = saved;
  });
  beforeEach(() => {
    publicFormRateLimit.resetKey("127.0.0.1");
    mocks.checkout.mockReset();
  });

  it("answers a generic 500, not the internal message", async () => {
    mocks.checkout.mockRejectedValue(new Error(SECRET));
    const res = await request(local.via(app(fakeDb(rows())))).post(path).send(body);
    expect(res.status).toBe(500);
    expect(JSON.stringify(res.body)).not.toContain("internal detail");
    expect(res.body.error).toContain("info@coherencedaddy.com");
  });

  it("limits one address to 20 sign-ups a minute", async () => {
    const server = local.via(app(fakeDb([])));
    const statuses: number[] = [];
    for (let i = 0; i < 21; i++) statuses.push((await request(server).post(path).send({})).status);
    expect(statuses.slice(0, 20).every((s) => s === 400)).toBe(true);
    expect(statuses[20]).toBe(429);
  });
});

describe("public partner enroll: a tier with no price", () => {
  it("does not name the server's env var to the public", async () => {
    publicFormRateLimit.resetKey("127.0.0.1");
    delete process.env.STRIPE_PRICE_PARTNER_PREMIUM;
    const res = await request(local.via(app(fakeDb([]))))
      .post("/partners/public/enroll")
      .send({ businessName: "Acme", email: "a@acme.test", tier: "premium" });
    expect(res.status).toBe(400);
    expect(res.body.error).not.toMatch(/STRIPE_/);
  });
});
