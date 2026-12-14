// ---------------------------------------------------------------------------
// POST /api/watchtower/subscriptions/:id/runs/manual — a long "Run now".
//
// Since Gemini calls are spaced 6.5 s apart (2026-12-13), a manual run takes
// from about a minute to several (longer while the weekly run holds the
// Gemini queue). The route now:
//   * waits up to WATCHTOWER_MANUAL_RUN_WAIT_MS for the run, then answers
//     202 {ok: true, status: "running"} and lets the run finish on its own
//     (the portal treats any 2xx as "Run started");
//   * refuses a second manual run of the same subscription while one is in
//     progress (429 manual_run_in_progress), so a retry cannot start a second
//     paid run.
//
// No database: runSubscription is replaced by a controllable promise, and a
// board actor skips the database-counted caps.
// ---------------------------------------------------------------------------

import express from "express";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useLocalServer } from "./helpers/supertest-server.js";

const mocks = vi.hoisted(() => ({ runSubscription: vi.fn() }));

vi.mock("../services/watchtower-monitor.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/watchtower-monitor.js")>();
  return { ...actual, runSubscription: mocks.runSubscription };
});

// eslint-disable-next-line import/first
import { watchtowerRoutes } from "../routes/watchtower.js";

const SUB_ID = "00000000-0000-4000-8000-000000000001";
const ORIGINAL_ENV = { ...process.env };

// Minimal drizzle stand-in: every select answers the one subscription row.
function dbStub() {
  const row = { id: SUB_ID, accountId: null, brandName: "Acme" };
  const chain: any = {
    from: () => chain,
    where: () => chain,
    then: (ok: (v: unknown) => unknown) => Promise.resolve([row]).then(ok),
  };
  return { select: () => chain } as unknown as import("@paperclipai/db").Db;
}

function createApp() {
  const app = express();
  app.use((req, _res, next) => {
    (req as any).actor = {
      type: "board",
      userId: "test-board-user",
      companyIds: [],
      source: "session",
      isInstanceAdmin: true,
    };
    next();
  });
  app.use("/api/watchtower", watchtowerRoutes(dbStub()));
  return app;
}

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const RESULT = { runId: "run-1", mentionCount: 1, totalPrompts: 3, summary: {} };

describe("manual run route", () => {
  const local = useLocalServer();

  beforeEach(() => {
    mocks.runSubscription.mockReset();
    process.env.WATCHTOWER_MANUAL_RUN_WAIT_MS = "50";
  });

  afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
  });

  it("a run that ends inside the wait answers 200 with its result, as before", async () => {
    mocks.runSubscription.mockResolvedValueOnce(RESULT);
    const res = await request(local.via(createApp())).post(`/api/watchtower/subscriptions/${SUB_ID}/runs/manual`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, runId: "run-1", mentionCount: 1, totalPrompts: 3 });
  });

  it("a long run answers 202 running, refuses a retry while it runs, and frees the slot when done", async () => {
    const long = deferred<typeof RESULT>();
    mocks.runSubscription.mockReturnValueOnce(long.promise);
    const app = createApp();

    const first = await request(local.via(app)).post(`/api/watchtower/subscriptions/${SUB_ID}/runs/manual`);
    expect(first.status).toBe(202);
    expect(first.body).toEqual({ ok: true, status: "running" });

    const retry = await request(local.via(app)).post(`/api/watchtower/subscriptions/${SUB_ID}/runs/manual`);
    expect(retry.status).toBe(429);
    expect(retry.body.error).toBe("manual_run_in_progress");
    expect(retry.headers["retry-after"]).toBeDefined();
    expect(mocks.runSubscription).toHaveBeenCalledTimes(1);

    long.resolve(RESULT);
    await long.promise;
    await new Promise((r) => setTimeout(r, 0));

    mocks.runSubscription.mockResolvedValueOnce({ ...RESULT, runId: "run-2" });
    const next = await request(local.via(app)).post(`/api/watchtower/subscriptions/${SUB_ID}/runs/manual`);
    expect(next.status).toBe(200);
    expect(next.body.runId).toBe("run-2");
    expect(mocks.runSubscription).toHaveBeenCalledTimes(2);
  });

  it("a run that fails after the 202 frees the slot too", async () => {
    const long = deferred<typeof RESULT>();
    mocks.runSubscription.mockReturnValueOnce(long.promise);
    const app = createApp();

    const first = await request(local.via(app)).post(`/api/watchtower/subscriptions/${SUB_ID}/runs/manual`);
    expect(first.status).toBe(202);

    long.reject(new Error("engine fan-out failed"));
    await long.promise.catch(() => {});
    await new Promise((r) => setTimeout(r, 0));

    mocks.runSubscription.mockResolvedValueOnce(RESULT);
    const next = await request(local.via(app)).post(`/api/watchtower/subscriptions/${SUB_ID}/runs/manual`);
    expect(next.status).toBe(200);
  });

  it("a run that fails inside the wait still answers 500 run_failed, as before", async () => {
    mocks.runSubscription.mockRejectedValueOnce(new Error("watchtower: subscription not found"));
    const res = await request(local.via(createApp())).post(`/api/watchtower/subscriptions/${SUB_ID}/runs/manual`);
    expect(res.status).toBe(500);
    expect(res.body.error).toBe("run_failed");
  });
});
