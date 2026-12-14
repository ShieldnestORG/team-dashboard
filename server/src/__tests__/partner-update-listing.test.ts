import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { errorHandler } from "../middleware/index.js";
import { partnerRoutes } from "../routes/partner.js";
import { useLocalServer } from "./helpers/supertest-server.js";

// PUT /api/partners/:slug and the featured order (review of 2026-12-13):
// `featured_order` is a Postgres `integer` column (packages/db/src/schema/
// partners.ts), which holds -2147483648 to 2147483647. A larger number made
// the database write throw, and the route answered 500 "Failed to update
// partner". It must answer 400 with a plain message and write nothing.
// Orchestrator's call, 13 Dec: the server matches the listing card, a whole
// number from 1 up, or null to clear it. Zero or a negative number would sort
// ahead of every partner (the featured list orders by this number, ascending).

vi.mock("../services/partner-onboarding.js", () => ({
  runPartnerOnboarding: vi.fn(),
  prefillPartnerFromWebsite: vi.fn(),
}));
vi.mock("../services/stripe-checkout.js", () => ({ createCheckoutSession: vi.fn() }));
vi.mock("../services/stripe-client.js", () => ({ stripeConfigured: () => true }));
vi.mock("../services/email-templates.js", () => ({ sendTransactional: vi.fn() }));

// Chainable stand-in for the drizzle db (same helper as partner-checkout).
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

const local = useLocalServer();
const ROW = { id: "p-1", slug: "acme", website: "https://acme.test", featuredOrder: 11 };

async function put(body: Record<string, unknown>) {
  const { db, calls } = fakeDb([ROW]);
  const res = await request(local.via(createApp(db))).put("/api/partners/acme").send(body);
  return { res, calls, setArgs: calls.filter((c) => c.method === "set").map((c) => c.args[0] as Record<string, unknown>) };
}

describe("PUT /api/partners/:slug featured order", () => {
  beforeEach(() => vi.clearAllMocks());

  for (const bad of [2147483648, 99999999999999999999, -2147483649, 0, -1, 1.5, "11", true]) {
    it(`refuses featuredOrder ${JSON.stringify(bad)} with a 400 and writes nothing`, async () => {
      const { res, calls } = await put({ featured: true, featuredOrder: bad });
      expect(res.status).toBe(400);
      expect(res.body.error).toBe("Featured order must be a whole number from 1 to 2147483647, or null to clear it.");
      expect(calls.some((c) => c.method === "update")).toBe(false);
    });
  }

  it("saves featured order 1, the lowest allowed (control)", async () => {
    const { res, setArgs } = await put({ featured: true, featuredOrder: 1 });
    expect(res.status).toBe(200);
    expect(setArgs[0]).toMatchObject({ featured: true, featuredOrder: 1 });
  });

  it("saves a featured order inside the column's range (control)", async () => {
    const { res, setArgs } = await put({ featured: true, featuredOrder: 2147483647 });
    expect(res.status).toBe(200);
    expect(setArgs[0]).toMatchObject({ featured: true, featuredOrder: 2147483647 });
  });

  it("still clears the featured order with null", async () => {
    const { res, setArgs } = await put({ featuredOrder: null });
    expect(res.status).toBe(200);
    expect(setArgs[0]).toMatchObject({ featuredOrder: null });
  });

  it("leaves other updates alone when featuredOrder is not sent", async () => {
    const { res, setArgs } = await put({ tagline: "Calm rooms" });
    expect(res.status).toBe(200);
    expect(setArgs[0]).toMatchObject({ tagline: "Calm rooms" });
    expect(setArgs[0]).not.toHaveProperty("featuredOrder");
  });
});
