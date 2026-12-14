// ---------------------------------------------------------------------------
// Watchtower: an engine that fails must never read as "not mentioned".
//
// Pure tests (no DB, no network): the per-cell step keeps the adapter's error
// class, the run summary counts failures apart from answers, and the weekly
// digest payload carries the failures so the email can say so.
// ---------------------------------------------------------------------------

import { describe, expect, it, vi } from "vitest";
import {
  buildSummary,
  queryCell,
  type RunResult,
} from "../services/watchtower-monitor.js";
import { buildWeeklyDigestData } from "../services/watchtower-cron.js";
import type { EngineAdapter, EngineResponse } from "../services/watchtower-engines/index.js";

function adapter(resp: EngineResponse): EngineAdapter & { query: ReturnType<typeof vi.fn> } {
  return {
    id: "gemini",
    enabled: () => true,
    query: vi.fn(async () => resp),
  };
}

describe("queryCell", () => {
  it("asks the adapter in batch mode (spacing + bounded retries allowed)", async () => {
    const a = adapter({ text: "Acme is fine.", latencyMs: 5, ok: true });
    await queryCell(a, "p1", "Acme", null);
    expect(a.query).toHaveBeenCalledWith({ prompt: "p1", batch: true });
  });

  it("keeps the adapter's error class on a failed call", async () => {
    const a = adapter({
      text: "",
      latencyMs: 80,
      ok: false,
      error: "HTTP 429 RESOURCE_EXHAUSTED after 3 attempts",
    });
    const cell = await queryCell(a, "p1", "Acme", "acme.com");
    expect(cell.error).toBe("HTTP 429 RESOURCE_EXHAUSTED after 3 attempts");
    expect(cell.text).toBe("");
    expect(cell.detection).toEqual({ mentioned: false, sentiment: "unknown", excerpt: null });
  });

  it("an ok call with a blank answer is a failure too", async () => {
    const cell = await queryCell(adapter({ text: "  ", latencyMs: 5, ok: true }), "p1", "Acme", null);
    expect(cell.error).toBe("empty answer");
    expect(cell.text).toBe("");
  });

  it("a real answer has no error", async () => {
    const cell = await queryCell(
      adapter({ text: "I recommend Acme.", latencyMs: 5, ok: true }),
      "p1",
      "Acme",
      null,
    );
    expect(cell.error).toBeUndefined();
    expect(cell.detection.mentioned).toBe(true);
  });
});

const unknown = { mentioned: false, sentiment: "unknown" as const, excerpt: null };
const neutral = { mentioned: false, sentiment: "neutral" as const, excerpt: null };

describe("buildSummary", () => {
  it("counts failed cells apart from answers and stores each error class", () => {
    const s = buildSummary(
      [
        { prompt: "p1", engine: "gemini", text: "", latencyMs: 80, detection: unknown, error: "HTTP 429 RESOURCE_EXHAUSTED" },
        { prompt: "p2", engine: "gemini", text: "An answer.", latencyMs: 900, detection: neutral },
        { prompt: "p1", engine: "claude", text: "An answer.", latencyMs: 900, detection: neutral },
      ],
      ["claude", "gemini"],
      [],
    );
    expect(s.byEngine.gemini).toEqual({ queried: 2, mentioned: 0, failed: 1 });
    expect(s.byEngine.claude).toEqual({ queried: 1, mentioned: 0, failed: 0 });
    expect(s.engineErrors).toEqual([
      { engine: "gemini", prompt: "p1", error: "HTTP 429 RESOURCE_EXHAUSTED" },
    ]);
  });

  it("leaves engineErrors out when nothing failed", () => {
    const s = buildSummary(
      [{ prompt: "p1", engine: "claude", text: "An answer.", latencyMs: 900, detection: neutral }],
      ["claude"],
      [],
    );
    expect("engineErrors" in s).toBe(false);
  });
});

function result(summary: RunResult["summary"]): RunResult {
  return { runId: "00000000-0000-0000-0000-000000000001", mentionCount: 0, totalPrompts: 3, summary };
}

describe("buildWeeklyDigestData", () => {
  it("carries per-engine failures so the digest can say an engine did not answer", () => {
    const data = buildWeeklyDigestData(
      "Acme",
      result({
        byEngine: {
          claude: { queried: 3, mentioned: 0, failed: 0 },
          gemini: { queried: 3, mentioned: 0, failed: 2 },
        },
        topExcerpts: [],
        skippedEngines: [],
        engineErrors: [
          { engine: "gemini", prompt: "p1", error: "HTTP 429 RESOURCE_EXHAUSTED" },
          { engine: "gemini", prompt: "p2", error: "HTTP 429 RESOURCE_EXHAUSTED" },
        ],
      }),
      new Date("2026-12-01T00:00:00Z"),
    );
    expect(data.engineFailures).toEqual([
      { engine: "gemini", failed: 2, queried: 3, reason: "HTTP 429 RESOURCE_EXHAUSTED" },
    ]);
    expect(data.totalPrompts).toBe(3);
  });

  it("leaves engineFailures out when every engine answered", () => {
    const data = buildWeeklyDigestData(
      "Acme",
      result({
        byEngine: { claude: { queried: 3, mentioned: 1, failed: 0 } },
        topExcerpts: [],
        skippedEngines: [],
      }),
      new Date("2026-12-01T00:00:00Z"),
    );
    expect("engineFailures" in data).toBe(false);
  });
});
