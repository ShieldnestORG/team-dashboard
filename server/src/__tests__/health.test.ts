import { describe, it, expect } from "vitest";
import express from "express";
import request from "supertest";
import { healthRoutes } from "../routes/health.js";
import { serverVersion } from "../version.js";
import { useLocalServer } from "./helpers/supertest-server.js";

const local = useLocalServer();

describe("GET /health", () => {
  const app = express();
  app.use("/health", healthRoutes());

  it("returns 200 with status ok", async () => {
    const res = await request(local.via(app)).get("/health");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: "ok", version: serverVersion });
  });
});

describe("GET /health in authenticated mode", () => {
  const authOpts = {
    deploymentMode: "authenticated" as const,
    deploymentExposure: "public" as const,
    authReady: true,
    companyDeletionEnabled: false,
  };
  // Answers the bootstrap-admin count query; any other select chain resolves to an empty count.
  const dbStub = {
    select: () => ({ from: () => ({ where: () => ({ then: (fn: (rows: unknown[]) => unknown) => fn([{ count: 1 }]) }) }) }),
    execute: async () => undefined,
  };

  function appFor(actorType: "none" | "board" | "agent") {
    const app = express();
    app.use((req, _res, next) => {
      (req as any).actor = { type: actorType };
      next();
    });
    app.use("/health", healthRoutes(dbStub as any, authOpts));
    return app;
  }

  it("hides the version and internals from anonymous callers", async () => {
    const res = await request(local.via(appFor("none"))).get("/health");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      status: "ok",
      deploymentMode: "authenticated",
      bootstrapStatus: "ready",
      bootstrapInviteActive: false,
    });
  });

  it("shows full details to a signed-in caller", async () => {
    const res = await request(local.via(appFor("board"))).get("/health");
    expect(res.status).toBe(200);
    expect(res.body.version).toBe(serverVersion);
    expect(res.body.deploymentExposure).toBe("public");
  });

  it("refuses metrics to anonymous callers", async () => {
    const res = await request(local.via(appFor("none"))).get("/health/metrics");
    expect(res.status).toBe(401);
  });
});
