// ---------------------------------------------------------------------------
// Actor guards on internal routers.
//
// A router with no guard is open to anyone (boardMutationGuard lets
// `type: "none"` actors through), so each internal router refuses anonymous
// callers itself. For every router below: an anonymous request is refused
// (401/403) and a board request gets past the guard. Where agents are allowed,
// an agent request does too. "Gets past the guard" means the status is not
// 401/403 — the DB is a bare stub, so the handler behind the guard may answer
// 400/500/501; those still prove the guard let the request through.
// ---------------------------------------------------------------------------

import express from "express";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const COMPANY_ID = vi.hoisted(() => {
  const id = "44444444-4444-4444-8444-444444444444";
  process.env.TEAM_DASHBOARD_COMPANY_ID = id;
  return id;
});

import { agentMemoryRoutes } from "../routes/agent-memory.js";
import { automationHealthRoutes } from "../routes/automation-health.js";
import { canvaOauthRoutes } from "../routes/canva-oauth.js";
import { citiesRoutes } from "../routes/cities.js";
import { pluginRoutes } from "../routes/plugins.js";
import { systemHealthRoutes } from "../routes/system-health.js";
import { xAnalyticsRoutes } from "../routes/x-analytics.js";
import { xOauthRoutes } from "../routes/x-oauth.js";
import { watchtowerRoutes } from "../routes/watchtower.js";
import { errorHandler } from "../middleware/index.js";
import { useLocalServer } from "./helpers/supertest-server.js";

vi.mock("../services/activity.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../services/activity.js")>()),
  activityService: () => ({
    issuesForRun: async () => [{ issueId: "issue-1", identifier: "T-1" }],
  }),
}));
// Imported after the mock so the activity router sees the stubbed service.
const { activityRoutes } = await import("../routes/activity.js");

const OTHER_COMPANY_ID = "55555555-5555-4555-8555-555555555555";

const none = { type: "none", source: "none" };
const board = {
  type: "board",
  userId: "user_abc123",
  source: "session",
  isInstanceAdmin: false,
  companyIds: [COMPANY_ID],
};
const boardOtherCompany = { ...board, companyIds: [OTHER_COMPANY_ID] };
const agent = { type: "agent", agentId: "agent-1", companyId: COMPANY_ID, source: "agent_key" };

const local = useLocalServer();

type Mount = (app: express.Express) => void;

function appFor(actor: Record<string, unknown>, mount: Mount) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as unknown as { actor: unknown }).actor = actor;
    next();
  });
  mount(app);
  app.use(errorHandler);
  return app;
}

function agentRequest(actor: Record<string, unknown>, mount: Mount) {
  return request(local.via(appFor(actor, mount)));
}

function expectRefused(status: number) {
  expect([401, 403]).toContain(status);
}

function expectPassed(status: number) {
  expect([401, 403]).not.toContain(status);
}

// ---------------------------------------------------------------------------
describe("agent-memory router", () => {
  const mount: Mount = (app) => app.use("/api/agent-memory", agentMemoryRoutes({} as never));

  it("refuses anonymous reads, writes and deletes", async () => {
    expectRefused((await agentRequest(none, mount).get("/api/agent-memory/stats")).status);
    expectRefused((await agentRequest(none, mount).get("/api/agent-memory/recall")).status);
    expectRefused((await agentRequest(none, mount).get("/api/agent-memory/recall/search?q=x")).status);
    expectRefused((await agentRequest(none, mount).post("/api/agent-memory/recall").send({})).status);
    expectRefused((await agentRequest(none, mount).delete("/api/agent-memory/recall/1")).status);
  });

  it("refuses an agent key (dashboard-only surface)", async () => {
    expectRefused((await agentRequest(agent, mount).get("/api/agent-memory/stats")).status);
  });

  it("lets a board user through", async () => {
    expectPassed((await agentRequest(board, mount).get("/api/agent-memory/stats")).status);
    expectPassed((await agentRequest(board, mount).delete("/api/agent-memory/recall/1")).status);
  });
});

// ---------------------------------------------------------------------------
describe("cities router", () => {
  const mount: Mount = (app) => app.use("/api/cities", citiesRoutes({} as never));

  it("refuses anonymous reads, scraping, LLM pitch and lead writes", async () => {
    expectRefused((await agentRequest(none, mount).get("/api/cities")).status);
    expectRefused((await agentRequest(none, mount).get("/api/cities/portland")).status);
    expectRefused((await agentRequest(none, mount).post("/api/cities/collect").send({ city: "x" })).status);
    expectRefused((await agentRequest(none, mount).post("/api/cities/portland/refresh").send({})).status);
    expectRefused(
      (await agentRequest(none, mount).post("/api/cities/portland/pitch").send({ productOrService: "x" })).status,
    );
    expectRefused((await agentRequest(none, mount).post("/api/cities/find-businesses").send({})).status);
    expectRefused((await agentRequest(none, mount).get("/api/cities/portland/leads")).status);
    expectRefused((await agentRequest(none, mount).patch("/api/cities/leads/1").send({})).status);
    expectRefused((await agentRequest(none, mount).post("/api/cities/leads/1/promote-partner").send({})).status);
  });

  it("refuses an agent key and a board user without access to the company", async () => {
    expectRefused((await agentRequest(agent, mount).get("/api/cities")).status);
    expect((await agentRequest(boardOtherCompany, mount).get("/api/cities")).status).toBe(403);
  });

  it("lets a board member of the company through", async () => {
    expectPassed((await agentRequest(board, mount).get("/api/cities")).status);
    // 400 comes from the handler's own validation, after the guard.
    expect((await agentRequest(board, mount).post("/api/cities/portland/pitch").send({})).status).toBe(400);
  });
});

// ---------------------------------------------------------------------------
describe.each([
  ["x-oauth", "/api/x/oauth", (app: express.Express) => app.use("/api/x/oauth", xOauthRoutes({} as never))],
  ["canva-oauth", "/api/canva/oauth", (app: express.Express) => app.use("/api/canva/oauth", canvaOauthRoutes({} as never))],
] as const)("%s router", (_name, base, mount) => {
  it("refuses anonymous identity reads, disconnects and token writes", async () => {
    expectRefused((await agentRequest(none, mount).get(`${base}/status`)).status);
    expectRefused((await agentRequest(none, mount).get(`${base}/authorize`)).status);
    expectRefused((await agentRequest(none, mount).post(`${base}/revoke`).send({})).status);
  });

  it("keeps the provider redirect (/callback) reachable, gated by its one-time state", async () => {
    const missing = await agentRequest(none, mount).get(`${base}/callback`);
    expect(missing.status).toBe(400);
    const bogus = await agentRequest(none, mount).get(`${base}/callback?code=c&state=not-issued`);
    expect(bogus.status).toBe(400);
    expect(bogus.body.error).toMatch(/Invalid or expired state/);
  });

  it("refuses an agent key and a board user without access to the company", async () => {
    expectRefused((await agentRequest(agent, mount).get(`${base}/status`)).status);
    expect((await agentRequest(boardOtherCompany, mount).get(`${base}/status`)).status).toBe(403);
  });

  it("lets a board member of the company through", async () => {
    expectPassed((await agentRequest(board, mount).get(`${base}/status`)).status);
  });
});

describe("x-oauth router (X-only routes)", () => {
  const mount: Mount = (app) => app.use("/api/x/oauth", xOauthRoutes({} as never));

  it("refuses anonymous account listing and rate-limit changes", async () => {
    expectRefused((await agentRequest(none, mount).get("/api/x/oauth/accounts")).status);
    expectRefused((await agentRequest(none, mount).get("/api/x/oauth/rate-limits")).status);
    expectRefused(
      (await agentRequest(none, mount).post("/api/x/oauth/rate-limits/multiplier").send({ multiplier: 0.5 })).status,
    );
  });

  it("lets a board member change rate limits (400 = validation after the guard)", async () => {
    expect(
      (await agentRequest(board, mount).post("/api/x/oauth/rate-limits/multiplier").send({ multiplier: 5 })).status,
    ).toBe(400);
    expect((await agentRequest(board, mount).get("/api/x/oauth/rate-limits")).status).toBe(200);
  });
});

// ---------------------------------------------------------------------------
describe("x-analytics router", () => {
  const mount: Mount = (app) => app.use("/api/x/analytics", xAnalyticsRoutes({} as never));

  it("refuses anonymous analytics reads", async () => {
    for (const path of ["rate-limits", "engagement", "posting", "extension-status", "connection"]) {
      expectRefused((await agentRequest(none, mount).get(`/api/x/analytics/${path}`)).status);
    }
  });

  it("keeps the Discord feed (/recent-posts) anonymous", async () => {
    // 400 = the handler ran ("since parameter required"), so the guard let it by.
    expect((await agentRequest(none, mount).get("/api/x/analytics/recent-posts")).status).toBe(400);
  });

  it("refuses an agent key; lets a board member through", async () => {
    expectRefused((await agentRequest(agent, mount).get("/api/x/analytics/rate-limits")).status);
    expect((await agentRequest(board, mount).get("/api/x/analytics/rate-limits")).status).toBe(200);
  });
});

// ---------------------------------------------------------------------------
describe("system-health router", () => {
  const mount: Mount = (app) => app.use("/api/system-health", systemHealthRoutes({} as never));

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("refuses anonymous reads of logs, alerts, routes, services and the ping", async () => {
    for (const path of ["overview", "ladder", "evals", "alerts", "services", "logs", "api-routes"]) {
      expectRefused((await agentRequest(none, mount).get(`/api/system-health/${path}`)).status);
    }
    expectRefused(
      (await agentRequest(none, mount).post("/api/system-health/api-routes/ping").send({ prefix: "/api/health" })).status,
    );
  });

  it("refuses an agent key; lets a board user through", async () => {
    expectRefused((await agentRequest(agent, mount).get("/api/system-health/alerts")).status);
    expect((await agentRequest(board, mount).get("/api/system-health/alerts")).status).toBe(200);
    expect((await agentRequest(board, mount).get("/api/system-health/logs")).status).toBe(200);
    expect((await agentRequest(board, mount).post("/api/system-health/api-routes/ping").send({})).status).toBe(400);
  });

  it("reports an auth-enforcing route as up, but a public route answering 401 as degraded", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: false, status: 401 }) as Response));
    const guarded = await agentRequest(board, mount)
      .post("/api/system-health/api-routes/ping")
      .send({ prefix: "/api/x/oauth" });
    expect(guarded.body.status).toBe("up");
    const pub = await agentRequest(board, mount)
      .post("/api/system-health/api-routes/ping")
      .send({ prefix: "/api/health" });
    expect(pub.body.status).toBe("degraded");
  });
});

// ---------------------------------------------------------------------------
describe("automation-health router", () => {
  const mount: Mount = (app) => app.use("/api/automation-health", automationHealthRoutes({} as never));

  it("refuses anonymous callers and agent keys; lets a board user through", async () => {
    expectRefused((await agentRequest(none, mount).get("/api/automation-health")).status);
    expectRefused((await agentRequest(agent, mount).get("/api/automation-health")).status);
    expectPassed((await agentRequest(board, mount).get("/api/automation-health")).status);
  });
});

// ---------------------------------------------------------------------------
describe("plugin extension bridge", () => {
  // No toolDeps: a request that clears the guard gets 501, which proves it got
  // past the actor check without needing a plugin worker.
  const mount: Mount = (app) => app.use("/api", pluginRoutes({} as never, {} as never));

  it("refuses anonymous GET and POST tool execution", async () => {
    expectRefused((await agentRequest(none, mount).get("/api/plugins/x/ext/get-queue-status")).status);
    expectRefused((await agentRequest(none, mount).post("/api/plugins/x/ext/queue-post").send({})).status);
  });

  it("refuses an agent key; lets a board key through", async () => {
    expectRefused((await agentRequest(agent, mount).get("/api/plugins/x/ext/get-queue-status")).status);
    expect((await agentRequest(board, mount).get("/api/plugins/x/ext/get-queue-status")).status).toBe(501);
    expect((await agentRequest(board, mount).post("/api/plugins/x/ext/queue-post").send({})).status).toBe(501);
  });

  it("still answers the CORS preflight anonymously", async () => {
    expect((await agentRequest(none, mount).options("/api/plugins/x/ext/queue-post")).status).toBe(204);
  });
});

// ---------------------------------------------------------------------------
describe("heartbeat run issues", () => {
  const RUN_ID = "66666666-6666-4666-8666-666666666666";
  const dbWithRunIn = (companyId: string | null) => ({
    select: () => ({
      from: () => ({ where: () => Promise.resolve(companyId ? [{ companyId }] : []) }),
    }),
  });
  const mountWith = (db: unknown): Mount => (app) => app.use("/api", activityRoutes(db as never));
  const url = `/api/heartbeat-runs/${RUN_ID}/issues`;

  it("refuses anonymous callers without touching the database", async () => {
    expect((await agentRequest(none, mountWith({})).get(url)).status).toBe(401);
  });

  it("refuses a board user or agent from another company", async () => {
    const mount = mountWith(dbWithRunIn(OTHER_COMPANY_ID));
    expect((await agentRequest(board, mount).get(url)).status).toBe(403);
    expect((await agentRequest(agent, mount).get(url)).status).toBe(403);
  });

  it("lets a board member or agent of the run's company read it", async () => {
    const mount = mountWith(dbWithRunIn(COMPANY_ID));
    const asBoard = await agentRequest(board, mount).get(url);
    expect(asBoard.status).toBe(200);
    expect(asBoard.body).toEqual([{ issueId: "issue-1", identifier: "T-1" }]);
    expect((await agentRequest(agent, mount).get(url)).status).toBe(200);
  });

  it("answers an empty list for an unknown run to a signed-in caller", async () => {
    const res = await agentRequest(board, mountWith(dbWithRunIn(null))).get(url);
    expect(res.status).toBe(200);
    expect(res.body).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
describe("knowledge-graph router", () => {
  const KEY = "kg-test-content-key";

  async function mountKg(contentKey: string | undefined): Promise<Mount> {
    vi.resetModules();
    if (contentKey === undefined) vi.stubEnv("CONTENT_API_KEY", "");
    else vi.stubEnv("CONTENT_API_KEY", contentKey);
    const { knowledgeGraphRoutes } = await import("../routes/knowledge-graph.js");
    return (app) => app.use("/api/knowledge-graph", knowledgeGraphRoutes({} as never));
  }

  beforeEach(() => {
    vi.unstubAllEnvs();
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  const rel = { sourceType: "a" }; // incomplete on purpose: a handler that runs answers 400

  it("with CONTENT_API_KEY unset, refuses anonymous reads and writes (no fail-open)", async () => {
    const mount = await mountKg(undefined);
    expect((await agentRequest(none, mount).get("/api/knowledge-graph/stats")).status).toBe(401);
    expect((await agentRequest(none, mount).get("/api/knowledge-graph/visualization")).status).toBe(401);
    expect((await agentRequest(none, mount).post("/api/knowledge-graph/relationships").send(rel)).status).toBe(401);
    expect((await agentRequest(none, mount).delete("/api/knowledge-graph/relationships/1")).status).toBe(401);
    expect((await agentRequest(none, mount).post("/api/knowledge-graph/tags").send({})).status).toBe(401);
    // An empty key header must not match an unset key.
    const emptyKey = await request(local.via(appFor(none, mount)))
      .post("/api/knowledge-graph/relationships")
      .set("x-api-key", "")
      .send(rel);
    expect(emptyKey.status).toBe(401);
  });

  it("lets a board user read and write; lets an agent read but not write", async () => {
    const mount = await mountKg(undefined);
    expectPassed((await agentRequest(board, mount).get("/api/knowledge-graph/stats")).status);
    expect((await agentRequest(board, mount).post("/api/knowledge-graph/relationships").send(rel)).status).toBe(400);
    expectPassed((await agentRequest(agent, mount).get("/api/knowledge-graph/stats")).status);
    expect((await agentRequest(agent, mount).post("/api/knowledge-graph/relationships").send(rel)).status).toBe(403);
  });

  it("with CONTENT_API_KEY set, accepts only the right key from an anonymous caller", async () => {
    const mount = await mountKg(KEY);
    const wrong = await request(local.via(appFor(none, mount)))
      .post("/api/knowledge-graph/relationships")
      .set("x-api-key", "nope")
      .send(rel);
    expect(wrong.status).toBe(401);
    const right = await request(local.via(appFor(none, mount)))
      .post("/api/knowledge-graph/relationships")
      .set("x-api-key", KEY)
      .send(rel);
    expect(right.status).toBe(400);
    const bearer = await request(local.via(appFor(none, mount)))
      .post("/api/knowledge-graph/relationships")
      .set("authorization", `Bearer ${KEY}`)
      .send(rel);
    expect(bearer.status).toBe(400);
  });
});

// ---------------------------------------------------------------------------
describe("database errors on a public-facing route", () => {
  it("never put query text in the response body", async () => {
    const sqlText = 'Failed query: select "id" from "watchtower_subscriptions" where "id" = $1';
    const db = {
      select: () => ({
        from: () => ({
          where: () => {
            throw new Error(sqlText);
          },
        }),
      }),
    };
    const mount: Mount = (app) => app.use("/api/watchtower", watchtowerRoutes(db as never));
    const res = await agentRequest(none, mount).get("/api/watchtower/subscriptions/not-a-uuid");
    expect(res.status).toBe(500);
    expect(JSON.stringify(res.body)).not.toMatch(/Failed query|select|watchtower_subscriptions/i);
    expect(res.text).not.toMatch(/Failed query|at .*\.ts/);
  });
});
