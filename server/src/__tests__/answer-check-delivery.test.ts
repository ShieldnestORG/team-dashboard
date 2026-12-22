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
