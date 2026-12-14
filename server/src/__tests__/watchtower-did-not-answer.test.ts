// ---------------------------------------------------------------------------
// Watchtower: a cell the engine did not answer is never shown as "not
// mentioned" (follow-up to the 2026-12-13 Gemini fix).
//
// A failed cell is stored with raw_response = "" (watchtower-monitor.ts
// queryCell; the admin board counts the same marker). The run API now says so
// per result (`answered`), and the CSV export gives it a `status` of
// "did not answer" with the mentioned and sentiment cells left empty, instead
// of mentioned=false.
//
// The pure parts run everywhere; the route parts need Postgres with pgvector
// (skipped where the embedded Postgres lacks it, as in CI).
// ---------------------------------------------------------------------------

import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  createDb,
  watchtowerResults,
  watchtowerRuns,
  watchtowerSubscriptions,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { useLocalServer } from "./helpers/supertest-server.js";
import { cellAnswered } from "../services/watchtower-monitor.js";
import { watchtowerRoutes } from "../routes/watchtower.js";
import {
  buildResultsCsv,
  watchtowerExportRoutes,
} from "../routes/watchtower-export.js";

const support = await getEmbeddedPostgresTestSupport();
const describeDb = support.supported ? describe : describe.skip;

describe("cellAnswered", () => {
  it("an empty or blank raw_response is a cell the engine did not answer", () => {
    expect(cellAnswered("")).toBe(false);
    expect(cellAnswered("   ")).toBe(false);
    expect(cellAnswered(null)).toBe(false);
    expect(cellAnswered(undefined)).toBe(false);
  });

  it("any answer text is an answered cell, mentioned or not", () => {
    expect(cellAnswered("I would pick another tool.")).toBe(true);
  });
});

describe("buildResultsCsv", () => {
  const base = {
    runAt: new Date("2026-12-07T09:02:00.000Z"),
    runId: "run-1",
    trigger: "cron",
    prompt: "best brand monitor?",
    latencyMs: 120,
  };

  it("has a status column next to mentioned", () => {
    const [header] = buildResultsCsv([]).split("\r\n");
    expect(header).toBe(
      "run_at,run_id,trigger,prompt,engine,status,mentioned,sentiment,excerpt,latency_ms",
    );
  });

  it("exports a failed cell as 'did not answer' with mentioned and sentiment left empty", () => {
    const body = buildResultsCsv([
      { ...base, engine: "gemini", answered: false, mentioned: false, sentiment: "unknown", excerpt: null },
    ]);
    const row = body.split("\r\n")[1]!;
    expect(row).toBe("2026-12-07T09:02:00.000Z,run-1,cron,best brand monitor?,gemini,did not answer,,,,120");
    expect(row).not.toContain("false");
  });

  it("exports answered cells as before, with status 'answered'", () => {
    const body = buildResultsCsv([
      { ...base, engine: "claude", answered: true, mentioned: true, sentiment: "positive", excerpt: "Acme, the pick" },
      { ...base, engine: "chatgpt", answered: true, mentioned: false, sentiment: "unknown", excerpt: null },
    ]);
    const rows = body.split("\r\n");
    expect(rows[1]).toBe('2026-12-07T09:02:00.000Z,run-1,cron,best brand monitor?,claude,answered,true,positive,"Acme, the pick",120');
    expect(rows[2]).toBe("2026-12-07T09:02:00.000Z,run-1,cron,best brand monitor?,chatgpt,answered,false,unknown,,120");
    expect(body.endsWith("\r\n")).toBe(true);
  });
});

describeDb("run API and CSV export on stored rows", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  const local = useLocalServer();

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("watchtower-did-not-answer-");
    db = createDb(tempDb.connectionString);
  }, 30_000);

  afterEach(async () => {
    await db.delete(watchtowerResults);
    await db.delete(watchtowerRuns);
    await db.delete(watchtowerSubscriptions);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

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
    app.use("/api/watchtower", watchtowerRoutes(db));
    app.use("/api/watchtower", watchtowerExportRoutes(db));
    return app;
  }

  async function seedRun(): Promise<{ subId: string; runId: string }> {
    const subId = randomUUID();
    await db.insert(watchtowerSubscriptions).values({
      id: subId,
      brandName: "Acme",
      prompts: ["best brand monitor?"],
      status: "active",
      frequency: "weekly",
      promptCap: 25,
    });
    const [run] = await db
      .insert(watchtowerRuns)
      .values({ subscriptionId: subId, engines: ["claude", "gemini"], totalPrompts: 1, mentionCount: 0 })
      .returning({ id: watchtowerRuns.id });
    await db.insert(watchtowerResults).values([
      {
        runId: run!.id,
        prompt: "best brand monitor?",
        engine: "claude",
        mentioned: false,
        sentiment: "unknown",
        excerpt: null,
        rawResponse: "I would pick another tool.",
        latencyMs: 900,
      },
      {
        runId: run!.id,
        prompt: "best brand monitor?",
        engine: "gemini",
        mentioned: false,
        sentiment: "unknown",
        excerpt: null,
        rawResponse: "",
        latencyMs: 80,
      },
    ]);
    return { subId, runId: run!.id };
  }

  it("GET /runs/:id marks each result answered or not", async () => {
    const { runId } = await seedRun();
    const res = await request(local.via(createApp())).get(`/api/watchtower/runs/${runId}`);
    expect(res.status).toBe(200);
    const byEngine = Object.fromEntries(
      (res.body.results as Array<{ engine: string; answered: boolean }>).map((r) => [r.engine, r.answered]),
    );
    expect(byEngine).toEqual({ claude: true, gemini: false });
  });

  it("results.csv exports the failed cell as 'did not answer', not mentioned=false", async () => {
    const { subId } = await seedRun();
    const res = await request(local.via(createApp())).get(
      `/api/watchtower/subscriptions/${subId}/results.csv`,
    );
    expect(res.status).toBe(200);
    const rows = res.text.split("\r\n");
    expect(rows[0]).toContain(",status,mentioned,");
    const gemini = rows.find((r) => r.includes(",gemini,"));
    const claude = rows.find((r) => r.includes(",claude,"));
    expect(gemini).toContain(",gemini,did not answer,,,,80");
    expect(claude).toContain(",claude,answered,false,unknown,,900");
  });
});
