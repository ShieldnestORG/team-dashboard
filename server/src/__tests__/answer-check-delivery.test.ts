import express from "express";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { answerCheckRuns } from "@paperclipai/db";
import { useLocalServer } from "./helpers/supertest-server.js";
import {
  startNoPgvectorTestDatabase,
  type NoPgvectorTestDatabase,
} from "./helpers/embedded-postgres-no-pgvector.js";

// The free answer check: where its upgrade link goes (AC-1) and when a report
// counts as emailed. Real Postgres, mail stubbed.

const mocks = vi.hoisted(() => ({
  send: vi.fn(async (_args: unknown) => true as boolean),
}));

vi.mock("../services/watchtower-email-callback.js", () => ({ sendAnswerCheckReport: mocks.send }));
// No engine is ever called; a run fails the way an internal fault would.
vi.mock("../services/watchtower-monitor.js", () => ({
  runPromptOneShot: vi.fn(async () => {
    throw new Error('relation "answer_check_runs" does not exist');
  }),
}));

// eslint-disable-next-line import/first
import { answerCheckRoutes } from "../routes/answer-check.js";

const local = useLocalServer();
let testDb: NoPgvectorTestDatabase;

beforeAll(async () => {
  testDb = await startNoPgvectorTestDatabase("answer-check-");
}, 120_000);

afterAll(async () => {
  await testDb?.cleanup();
});

beforeEach(() => {
  vi.clearAllMocks();
  delete process.env.WATCHTOWER_CHECKOUT_PUBLIC_URL;
});

function agent() {
  const app = express();
  app.use(express.json());
  app.use("/api/public", answerCheckRoutes(testDb.db));
  return request(local.via(app));
}

async function newRun() {
  const [row] = await testDb.db
    .insert(answerCheckRuns)
    .values({ brandName: "Acme", prompt: "best crm", perEngine: [], mentionCount: 0, enginesUsed: ["claude"] })
    .returning({ id: answerCheckRuns.id });
  return row!.id;
}

describe("upgrade link (AC-1)", () => {
  const PAGE = "https://coherencedaddy.com/watchtower";

  it("puts the Watchtower page in the report email", async () => {
    const runId = await newRun();
    await agent().post("/api/public/answer-check/email").send({ runId, email: "a@acme.test" });
    expect((mocks.send.mock.calls[0]![0] as { data: { upgradeUrl: string } }).data.upgradeUrl).toBe(PAGE);
  });

  it("puts the Watchtower page on the rate-limit reply", async () => {
    const a = agent();
    for (let i = 0; i < 5; i++) await a.post("/api/public/answer-check/run").send({});
    const res = await a.post("/api/public/answer-check/run").send({});
    expect(res.status).toBe(429);
    expect(res.body.upgradeUrl).toBe(PAGE);
  });
});

describe("a report counts as emailed only when it was sent", () => {
  const post = (runId: string) =>
    agent().post("/api/public/answer-check/email").send({ runId, email: "a@acme.test" });
  const rowOf = async (runId: string) =>
    (await testDb.db.select().from(answerCheckRuns).where(eq(answerCheckRuns.id, runId)))[0]!;

  it("says so and lets the visitor retry after a failed send", async () => {
    const runId = await newRun();
    mocks.send.mockResolvedValueOnce(false);
    const failed = await post(runId);
    expect(failed.status).toBe(502);
    expect(failed.body.error).toMatch(/try again/i);
    expect(await rowOf(runId)).toMatchObject({ email: "a@acme.test", emailedAt: null });

    expect((await post(runId)).status).toBe(200);
    expect(mocks.send).toHaveBeenCalledTimes(2);
    expect((await rowOf(runId)).emailedAt).toBeInstanceOf(Date);
  });

  it("does not send twice once it has gone", async () => {
    const runId = await newRun();
    await post(runId);
    expect((await post(runId)).status).toBe(200);
    expect(mocks.send).toHaveBeenCalledTimes(1);
  });

  it("sends once when the same run is submitted again while the send is in flight", async () => {
    const runId = await newRun();
    let release!: (sent: boolean) => void;
    mocks.send.mockImplementationOnce(() => new Promise<boolean>((r) => (release = r)));
    const first = post(runId).then((r) => r.status);
    await vi.waitFor(() => expect(mocks.send).toHaveBeenCalledTimes(1));
    expect((await post(runId)).status).toBe(200);
    release(true);
    expect(await first).toBe(200);
    expect(mocks.send).toHaveBeenCalledTimes(1);
  });
});

describe("errors", () => {
  it("does not show a visitor the internal message when a check fails", async () => {
    const app = express();
    app.set("trust proxy", true); // a client address the rate-limit test has not used up
    app.use(express.json());
    app.use("/api/public", answerCheckRoutes(testDb.db));
    const res = await request(local.via(app))
      .post("/api/public/answer-check/run")
      .set("X-Forwarded-For", "203.0.113.7")
      .send({ brandName: "Acme", prompt: "best crm" });
    expect(res.status).toBe(500);
    expect(res.body.error).toBe("Could not run the check. Please try again.");
  });
});
