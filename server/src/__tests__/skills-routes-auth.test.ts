import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useLocalServer } from "./helpers/supertest-server.js";

// The general skill routes need a caller; an invited agent reads the paperclip skill through its live invite token.

vi.mock("../services/index.js", () => ({
  accessService: () => ({}),
  agentService: () => ({}),
  boardAuthService: () => ({}),
  logActivity: vi.fn(),
  notifyHireApproved: vi.fn(),
  deduplicateAgentName: vi.fn((name: string) => name),
}));

let inviteRows: unknown[] = [];
const dbStub = {
  select: () => ({ from: () => ({ where: () => ({ then: (fn: (rows: unknown[]) => unknown) => Promise.resolve(fn(inviteRows)) }) }) }),
};

async function createApp(actor: Record<string, unknown>) {
  const { accessRoutes } = await import("../routes/access.js");
  const { errorHandler } = await import("../middleware/index.js");
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as any).actor = actor;
    next();
  });
  app.use(
    "/api",
    accessRoutes(dbStub as any, {
      deploymentMode: "authenticated",
      deploymentExposure: "public",
      bindHost: "127.0.0.1",
      allowedHostnames: [],
    }),
  );
  app.use(errorHandler);
  return app;
}

const local = useLocalServer();
const anonymous = { type: "none", source: "none" };
const board = { type: "board", userId: "user-1", companyIds: [], source: "session", isInstanceAdmin: false };

describe("skill routes", () => {
  beforeEach(() => {
    inviteRows = [];
  });

  for (const path of ["/api/skills/index", "/api/skills/available", "/api/skills/paperclip"]) {
    it(`refuses anonymous ${path}`, async () => {
      const res = await request(local.via(await createApp(anonymous))).get(path);
      expect(res.status).toBe(401);
    });
  }

  it("serves the skill index to a signed-in caller", async () => {
    const res = await request(local.via(await createApp(board))).get("/api/skills/index");
    expect(res.status).toBe(200);
    expect(res.body.skills.map((s: { name: string }) => s.name)).toContain("paperclip");
  });

  it("serves the paperclip skill through a live invite token", async () => {
    inviteRows = [{ id: "invite-1", revokedAt: null, expiresAt: new Date(Date.now() + 3_600_000) }];
    const res = await request(local.via(await createApp(anonymous))).get("/api/invites/tok-1/skills/paperclip");
    expect(res.status).toBe(200);
    expect(res.text.length).toBeGreaterThan(100);
  });

  it("refuses an unknown invite token", async () => {
    const res = await request(local.via(await createApp(anonymous))).get("/api/invites/tok-1/skills/paperclip");
    expect(res.status).toBe(404);
  });

  it("refuses an expired invite token", async () => {
    inviteRows = [{ id: "invite-1", revokedAt: null, expiresAt: new Date(Date.now() - 1000) }];
    const res = await request(local.via(await createApp(anonymous))).get("/api/invites/tok-1/skills/index");
    expect(res.status).toBe(404);
  });
});
