import { createHmac } from "node:crypto";
import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useLocalServer } from "./helpers/supertest-server.js";

// Public CreditScore routes: who may ask for an entitlement (SS-10).

const mocks = vi.hoisted(() => ({
  createCheckout: vi.fn(async () => ({ url: "https://checkout.stripe.test/c/cs", sessionId: "cs_1" })),
  storeAuditResult: vi.fn(async () => ({ reportId: "r-1", status: "complete" })),
  resolveEntitlement: vi.fn(async () => ({
    tier: "pro",
    status: "active",
    currentPeriodEnd: "2027-01-01T00:00:00.000Z",
  })),
}));

vi.mock("../services/creditscore.js", () => ({
  creditscoreService: () => ({
    createCheckout: mocks.createCheckout,
    storeAuditResult: mocks.storeAuditResult,
    resolveEntitlement: mocks.resolveEntitlement,
  }),
}));

// eslint-disable-next-line import/first
import { creditscoreRoutes } from "../routes/creditscore.js";

const local = useLocalServer();
const KEY = "test-callback-key";

function makeApp() {
  const app = express();
  app.use(express.json({ limit: "10mb" }));
  app.use("/api/creditscore", creditscoreRoutes({} as any));
  return app;
}

function sign(pathWithQuery: string, key = KEY): string {
  return `v1=${createHmac("sha256", key).update(pathWithQuery).digest("hex")}`;
}

describe("GET /api/creditscore/entitlement", () => {
  const path = "/api/creditscore/entitlement?email=buyer%40acme.test";

  beforeEach(() => {
    vi.clearAllMocks();
    process.env.CREDITSCORE_CALLBACK_KEY = KEY;
  });

  it("refuses an unsigned request without looking anything up", async () => {
    const res = await request(local.via(makeApp())).get(path);
    expect(res.status).toBe(401);
    expect(res.body).toEqual({ error: "Unauthorized" });
    expect(mocks.resolveEntitlement).not.toHaveBeenCalled();
  });

  it("refuses a signature made with another key or for another query", async () => {
    const app = makeApp();
    for (const bad of [sign(path, "other-key"), sign("/api/creditscore/entitlement?domain=acme.test")]) {
      const res = await request(local.via(app)).get(path).set("X-Creditscore-Signature", bad);
      expect(res.status).toBe(401);
    }
    expect(mocks.resolveEntitlement).not.toHaveBeenCalled();
  });

  it("refuses everyone when the shared key is not configured", async () => {
    delete process.env.CREDITSCORE_CALLBACK_KEY;
    const res = await request(local.via(makeApp())).get(path).set("X-Creditscore-Signature", sign(path, ""));
    expect(res.status).toBe(401);
    expect(mocks.resolveEntitlement).not.toHaveBeenCalled();
  });

  it("answers a caller that signed the path and query with the shared key", async () => {
    const res = await request(local.via(makeApp())).get(path).set("X-Creditscore-Signature", sign(path));
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      active: true,
      tier: "pro",
      status: "active",
      currentPeriodEnd: "2027-01-01T00:00:00.000Z",
    });
    expect(mocks.resolveEntitlement).toHaveBeenCalledWith({ domain: undefined, email: "buyer@acme.test" });
  });
});
