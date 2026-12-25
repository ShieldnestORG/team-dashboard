import express from "express";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import { useLocalServer } from "./helpers/supertest-server.js";

// The free check's rate-limit reply may only promise what Watchtower does:
// weekly runs, plus a capped number of manual runs.

vi.mock("../services/answer-check.js", () => ({
  runAnswerCheck: vi.fn(async () => ({})),
  attachEmailToRun: vi.fn(),
  markUpsellClicked: vi.fn(),
}));

// eslint-disable-next-line import/first
import { answerCheckRoutes } from "../routes/answer-check.js";
// eslint-disable-next-line import/first
import { MANUAL_RUN_DAILY_CAP, MANUAL_RUN_MONTHLY_CAP } from "../services/watchtower-monitor.js";

const local = useLocalServer();

describe("POST /answer-check/run rate limit", () => {
  it("states the real Watchtower run limits on the sixth try", async () => {
    const app = express();
    app.use(express.json());
    app.use(answerCheckRoutes({} as never));
    const agent = request(local.via(app));
    const run = () => agent.post("/answer-check/run").send({ brandName: "Acme", prompt: "best crm" });

    for (let i = 0; i < 5; i++) expect((await run()).status).toBe(200);
    const res = await run();

    expect(res.status).toBe(429);
    expect(res.body.error).not.toMatch(/unlimited/i);
    expect(res.body.error).toBe(
      "Rate limit: 5 free checks per day. Watchtower runs your prompts every week, plus manual runs: " +
        `up to ${MANUAL_RUN_DAILY_CAP} a day and ${MANUAL_RUN_MONTHLY_CAP} in 30 days.`,
    );
  });
});
