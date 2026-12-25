import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mockSendEmail = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock("../services/creditscore-email-callback.js", () => ({
  sendCreditscoreEmail: mockSendEmail,
}));

import { portalRoutes } from "../routes/portal.js";
import { errorHandler } from "../middleware/index.js";
import { useLocalServer } from "./helpers/supertest-server.js";

const TRUSTED_ORIGIN = "https://app.test.local";

// POST /login only writes (magic-link row + action log), so a write-only
// stub is enough.
function makeDb() {
  return {
    insert: () => ({ values: () => Promise.resolve() }),
  };
}

// A fresh router per test means fresh limiter stores, so counts never carry
// over between tests. `trust proxy` lets each request pick its client address
// through X-Forwarded-For.
function buildApp() {
  const app = express();
  app.set("trust proxy", 1);
  app.use(express.json());
  app.use("/api/portal", portalRoutes(makeDb() as any));
  app.use(errorHandler);
  return app;
}

const local = useLocalServer();

function login(app: express.Express, email: string, clientAddress: string) {
  return request(local.via(app))
    .post("/api/portal/login")
    .set("Origin", TRUSTED_ORIGIN)
    .set("X-Forwarded-For", clientAddress)
    .send({ email });
}

function sentTo(): string[] {
  return mockSendEmail.mock.calls.map((call) => (call as unknown as [{ to: string }])[0].to);
}

function expectNormalOkResponse(res: request.Response) {
  expect(res.status).toBe(200);
  expect(res.body).toEqual({ ok: true });
  for (const header of [
    "ratelimit",
    "ratelimit-policy",
    "ratelimit-limit",
    "ratelimit-remaining",
    "ratelimit-reset",
    "x-ratelimit-limit",
    "x-ratelimit-remaining",
    "x-ratelimit-reset",
    "retry-after",
  ]) {
    expect(res.headers[header]).toBeUndefined();
  }
}

describe("portal /login sign-in link limits", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.PORTAL_SESSION_SECRET =
      "test-test-test-test-test-test-test-test-test-test-secret";
    process.env.PORTAL_BASE_URL = TRUSTED_ORIGIN;
    process.env.NODE_ENV = "development";
  });

  it("sends at most three links per email address per hour", async () => {
    const app = buildApp();
    // Each request comes from a different client so only the per-email
    // limit applies.
    for (let i = 1; i <= 3; i++) {
      expectNormalOkResponse(await login(app, "user@example.com", `203.0.113.${i}`));
    }
    // Same address with different case and surrounding spaces.
    const fourth = await login(app, "  User@Example.COM ", "203.0.113.4");

    expectNormalOkResponse(fourth);
    expect(mockSendEmail).toHaveBeenCalledTimes(3);
    expect(sentTo()).toEqual(["user@example.com", "user@example.com", "user@example.com"]);
  });

  it("still sends to a different email address once one address is limited", async () => {
    const app = buildApp();
    for (let i = 1; i <= 4; i++) {
      expectNormalOkResponse(await login(app, "user@example.com", `203.0.113.${i}`));
    }
    expect(mockSendEmail).toHaveBeenCalledTimes(3);

    expectNormalOkResponse(await login(app, "other@example.com", "203.0.113.5"));

    expect(mockSendEmail).toHaveBeenCalledTimes(4);
    expect(sentTo().at(-1)).toBe("other@example.com");
  });

  it("sends at most five links per client address per 15 minutes", async () => {
    const app = buildApp();
    for (let i = 1; i <= 5; i++) {
      expectNormalOkResponse(await login(app, `user${i}@example.com`, "198.51.100.7"));
    }
    const sixth = await login(app, "user6@example.com", "198.51.100.7");

    expectNormalOkResponse(sixth);
    expect(mockSendEmail).toHaveBeenCalledTimes(5);
    expect(sentTo()).not.toContain("user6@example.com");

    // Another client is not affected.
    expectNormalOkResponse(await login(app, "user6@example.com", "198.51.100.8"));
    expect(mockSendEmail).toHaveBeenCalledTimes(6);
  });

  it("still rejects a malformed email with 400", async () => {
    const app = buildApp();
    const res = await login(app, "not-an-email", "203.0.113.9");
    expect(res.status).toBe(400);
    expect(mockSendEmail).not.toHaveBeenCalled();
  });
});
