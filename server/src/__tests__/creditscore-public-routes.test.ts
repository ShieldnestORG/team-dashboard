import { createHmac } from "node:crypto";
import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useLocalServer } from "./helpers/supertest-server.js";

// Public CreditScore routes: who may ask for an entitlement (SS-10), and the
// limits on the unauthenticated writes (SS-11).

const mocks = vi.hoisted(() => ({
  createCheckout: vi.fn(async () => ({ url: "https://checkout.stripe.test/c/cs", sessionId: "cs_1" })),
  storeAuditResult: vi.fn(async () => ({ reportId: "r-1", status: "complete" })),
  resolveEntitlement: vi.fn(async () => ({
    tier: "pro",
    status: "active",
    currentPeriodEnd: "2027-01-01T00:00:00.000Z",
  })),
  handleWebhook: vi.fn(async (): Promise<unknown> => ({ received: true })),
  getReport: vi.fn(async (): Promise<unknown> => null),
}));

vi.mock("../services/creditscore.js", () => ({
  creditscoreService: () => ({
    createCheckout: mocks.createCheckout,
    storeAuditResult: mocks.storeAuditResult,
    resolveEntitlement: mocks.resolveEntitlement,
    handleWebhook: mocks.handleWebhook,
    getReport: mocks.getReport,
  }),
}));

// eslint-disable-next-line import/first
import { creditscoreRoutes, creditscoreWebhookRouter } from "../routes/creditscore.js";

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

describe("public writes (SS-11)", () => {
  const result = { score: 50, pagesScraped: 1, rawData: [] };

  beforeEach(() => vi.clearAllMocks());

  it.each([
    ["/api/creditscore/checkout", { tier: "report_onetime", url: "https://acme.test" }],
    ["/api/creditscore/audit/store", { url: "https://acme.test", result }],
  ])("stops one address at 20 calls a minute on %s", async (path, body) => {
    const agent = request(local.via(makeApp()));
    for (let i = 0; i < 20; i++) expect((await agent.post(path).send(body)).status).toBe(200);
    const res = await agent.post(path).send(body);
    expect(res.status).toBe(429);
    expect(res.body.error).toMatch(/try again/i);
  });

  it("refuses an audit result far bigger than a real one", async () => {
    const res = await request(local.via(makeApp()))
      .post("/api/creditscore/audit/store")
      .send({ url: "https://acme.test", result: { ...result, filler: "x".repeat(1_000_001) } });
    expect(res.status).toBe(413);
    expect(mocks.storeAuditResult).not.toHaveBeenCalled();
  });

  it("accepts a full-size real result (three pages of 60,000 characters)", async () => {
    const rawData = [1, 2, 3].map(() => ({ url: "https://acme.test", markdown: "x".repeat(60_000), metadata: {} }));
    const res = await request(local.via(makeApp()))
      .post("/api/creditscore/audit/store")
      .send({ url: "https://acme.test", result: { ...result, rawData } });
    expect(res.status).toBe(200);
  });

  it("does not send internal error text to the caller", async () => {
    const secretText = 'relation "creditscore_reports" does not exist at db:5432';
    mocks.createCheckout.mockRejectedValueOnce(new Error(secretText));
    mocks.storeAuditResult.mockRejectedValueOnce(new Error(secretText));
    mocks.handleWebhook.mockRejectedValueOnce(new Error(secretText));
    const app = makeApp();
    app.use("/api/creditscore-hook", creditscoreWebhookRouter({} as any));
    const agent = request(local.via(app));
    const responses = [
      await agent.post("/api/creditscore/checkout").send({ tier: "report_onetime", url: "https://acme.test" }),
      await agent.post("/api/creditscore/audit/store").send({ url: "https://acme.test", result }),
      await agent.post("/api/creditscore-hook/webhook").set("Content-Type", "application/octet-stream").send("{}"),
    ];
    for (const res of responses) {
      expect(res.status).toBe(500);
      expect(res.body.error).not.toContain("creditscore_reports");
    }
  });
});

describe("GET /api/creditscore/report/:id is shareable, so it names nobody", () => {
  const page = { url: "https://acme.test", markdown: "page text", metadata: {} };

  it("returns the report without the buyer, the payment ids or the scraped pages", async () => {
    mocks.getReport.mockResolvedValueOnce({
      id: "r-1",
      subscriptionId: "sub-row-1",
      domain: "acme.test",
      email: "buyer@acme.test",
      score: 61,
      previousScore: null,
      status: "complete",
      shareableSlug: null,
      createdAt: "2026-12-22T00:00:00.000Z",
      updatedAt: "2026-12-22T00:00:00.000Z",
      rawData: [page],
      resultJson: {
        url: "https://acme.test",
        score: 61,
        breakdown: {},
        competitors: [],
        recommendations: [],
        pagesScraped: 1,
        scannedAt: "2026-12-22T00:00:00.000Z",
        rawData: [page],
        email: "buyer@acme.test",
        error: "insert failed for buyer@acme.test",
      },
    });
    const res = await request(local.via(makeApp())).get("/api/creditscore/report/r-1");
    expect(res.status).toBe(200);
    expect(Object.keys(res.body.report).sort()).toEqual(
      ["createdAt", "domain", "id", "previousScore", "resultJson", "score", "shareableSlug", "status"],
    );
    expect(Object.keys(res.body.report.resultJson).sort()).toEqual(
      ["breakdown", "competitors", "pagesScraped", "recommendations", "scannedAt", "score", "url"],
    );
    for (const hidden of ["buyer@acme.test", "sub-row-1", "page text"]) expect(res.text).not.toContain(hidden);
  });
});
