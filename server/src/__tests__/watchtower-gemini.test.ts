// ---------------------------------------------------------------------------
// Watchtower Gemini adapter: model, quota (429) handling, empty answers.
//
// Mocked global fetch and an injected clock/sleep: no live Google calls and no
// real waiting. The 429 body follows the google.rpc error model the Gemini API
// returns (QuotaFailure.violations[].quotaId, RetryInfo.retryDelay as "Ns").
// ---------------------------------------------------------------------------

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  _setGeminiTimingForTests,
  geminiAdapter,
} from "../services/watchtower-engines/gemini.js";
import type { EngineRunState } from "../services/watchtower-engines/types.js";

const ORIGINAL_FETCH = global.fetch;
const ORIGINAL_ENV = { ...process.env };

let fakeNow = 0;
let waits: number[] = [];

beforeEach(() => {
  process.env.WATCHTOWER_GEMINI_API_KEY = "gem-test";
  delete process.env.WATCHTOWER_GEMINI_MODEL;
  process.env.WATCHTOWER_GEMINI_MIN_INTERVAL_MS = "0";
  fakeNow = 1_000_000;
  waits = [];
  _setGeminiTimingForTests({
    now: () => fakeNow,
    sleep: async (ms: number) => {
      waits.push(ms);
      fakeNow += ms;
    },
  });
});

afterEach(() => {
  global.fetch = ORIGINAL_FETCH;
  process.env = { ...ORIGINAL_ENV };
  _setGeminiTimingForTests();
  vi.restoreAllMocks();
});

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

const OK = (text: string) =>
  json({
    candidates: [{ content: { parts: [{ text }] }, finishReason: "STOP" }],
    usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 20 },
  });

function quota429(quotaId: string, retryDelay?: string): Response {
  const details: unknown[] = [
    {
      "@type": "type.googleapis.com/google.rpc.QuotaFailure",
      violations: [
        {
          quotaMetric: "generativelanguage.googleapis.com/generate_content_free_tier_requests",
          quotaId,
          quotaValue: "5",
        },
      ],
    },
  ];
  if (retryDelay) {
    details.push({ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay });
  }
  return json(
    {
      error: {
        code: 429,
        message:
          "You exceeded your current quota, please check your plan and billing details.",
        status: "RESOURCE_EXHAUSTED",
        details,
      },
    },
    429,
  );
}

const PER_MINUTE = "GenerateRequestsPerMinutePerProjectPerModel-FreeTier";
const PER_DAY = "GenerateRequestsPerDayPerProjectPerModel-FreeTier";

const unavailable503 = () =>
  json(
    {
      error: {
        code: 503,
        message: "This model is currently experiencing high demand.",
        status: "UNAVAILABLE",
      },
    },
    503,
  );

function mockFetchSequence(responses: Array<() => Response>) {
  const fn = vi.fn();
  for (const r of responses) fn.mockImplementationOnce(async () => r());
  global.fetch = fn as unknown as typeof fetch;
  return fn;
}

describe("gemini adapter — model", () => {
  it("defaults to gemini-3.5-flash-lite (gemini-2.5-flash shut down 2026-12-01)", async () => {
    const fetchFn = mockFetchSequence([() => OK("answer")]);
    await geminiAdapter.query({ prompt: "hi" });
    const url = String(fetchFn.mock.calls[0]![0]);
    expect(url).toContain("/v1beta/models/gemini-3.5-flash-lite:generateContent");
  });

  it("WATCHTOWER_GEMINI_MODEL still overrides the default", async () => {
    process.env.WATCHTOWER_GEMINI_MODEL = "gemini-3.6-flash";
    const fetchFn = mockFetchSequence([() => OK("answer")]);
    await geminiAdapter.query({ prompt: "hi" });
    expect(String(fetchFn.mock.calls[0]![0])).toContain("/models/gemini-3.6-flash:generateContent");
  });
});

describe("gemini adapter — a blank is never a success", () => {
  it("200 with no text (finishReason MAX_TOKENS) is ok=false with the reason", async () => {
    mockFetchSequence([
      () =>
        json({
          candidates: [{ content: { parts: [] }, finishReason: "MAX_TOKENS" }],
          usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 0, thoughtsTokenCount: 600 },
        }),
    ]);
    const r = await geminiAdapter.query({ prompt: "hi" });
    expect(r.ok).toBe(false);
    expect(r.text).toBe("");
    expect(r.error).toContain("empty answer");
    expect(r.error).toContain("MAX_TOKENS");
  });

  it("a blocked prompt (no candidates) is ok=false with the block reason", async () => {
    mockFetchSequence([() => json({ promptFeedback: { blockReason: "SAFETY" } })]);
    const r = await geminiAdapter.query({ prompt: "hi" });
    expect(r.ok).toBe(false);
    expect(r.error).toContain("blocked");
    expect(r.error).toContain("SAFETY");
  });
});

describe("gemini adapter — batch runs honour 429 and 503", () => {
  it("waits the RetryInfo delay after a per-minute 429, then answers", async () => {
    const fetchFn = mockFetchSequence([() => quota429(PER_MINUTE, "7s"), () => OK("second try")]);
    const r = await geminiAdapter.query({ prompt: "hi", batch: true });
    expect(r.ok).toBe(true);
    expect(r.text).toBe("second try");
    expect(fetchFn).toHaveBeenCalledTimes(2);
    expect(waits.reduce((a, b) => a + b, 0)).toBeGreaterThanOrEqual(7_000);
  });

  it("gives up after 3 attempts and returns the error class, not a blank success", async () => {
    const fetchFn = mockFetchSequence([
      () => quota429(PER_MINUTE, "1s"),
      () => quota429(PER_MINUTE, "1s"),
      () => quota429(PER_MINUTE, "1s"),
      () => OK("never reached"),
    ]);
    const r = await geminiAdapter.query({ prompt: "hi", batch: true });
    expect(fetchFn).toHaveBeenCalledTimes(3);
    expect(r.ok).toBe(false);
    expect(r.text).toBe("");
    expect(r.error).toContain("HTTP 429");
    expect(r.error).toContain("RESOURCE_EXHAUSTED");
    expect(r.error).toContain("3 attempts");
  });

  it("does not retry a per-day quota 429 (it resets at midnight Pacific)", async () => {
    const fetchFn = mockFetchSequence([() => quota429(PER_DAY, "30s"), () => OK("never reached")]);
    const r = await geminiAdapter.query({ prompt: "hi", batch: true });
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(r.ok).toBe(false);
    expect(r.error).toContain("daily quota");
  });

  it("does not wait longer than the cap when Google asks for minutes", async () => {
    const fetchFn = mockFetchSequence([() => quota429(PER_MINUTE, "600s"), () => OK("never reached")]);
    const r = await geminiAdapter.query({ prompt: "hi", batch: true });
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(r.ok).toBe(false);
    expect(waits.every((w) => w <= 60_000)).toBe(true);
  });

  it("retries a 503 UNAVAILABLE with backoff", async () => {
    const fetchFn = mockFetchSequence([unavailable503, () => OK("after overload")]);
    const r = await geminiAdapter.query({ prompt: "hi", batch: true });
    expect(fetchFn).toHaveBeenCalledTimes(2);
    expect(r.ok).toBe(true);
    expect(waits.some((w) => w >= 1_000)).toBe(true);
  });

  it("a 429 pauses the next batch call for the delay Google asked for", async () => {
    mockFetchSequence([
      () => quota429(PER_MINUTE, "20s"),
      () => quota429(PER_MINUTE, "20s"),
      () => quota429(PER_MINUTE, "20s"),
    ]);
    await geminiAdapter.query({ prompt: "first", batch: true });
    waits = [];
    const fetchFn = mockFetchSequence([() => OK("second call")]);
    const r = await geminiAdapter.query({ prompt: "second", batch: true });
    expect(r.ok).toBe(true);
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(waits.reduce((a, b) => a + b, 0)).toBeGreaterThanOrEqual(20_000);
  });

  it("spaces batch calls by WATCHTOWER_GEMINI_MIN_INTERVAL_MS", async () => {
    process.env.WATCHTOWER_GEMINI_MIN_INTERVAL_MS = "5000";
    mockFetchSequence([() => OK("one"), () => OK("two")]);
    await geminiAdapter.query({ prompt: "one", batch: true });
    await geminiAdapter.query({ prompt: "two", batch: true });
    expect(waits.reduce((a, b) => a + b, 0)).toBeGreaterThanOrEqual(5_000);
  });

  it("logs the quota id and retry delay (non-secret) for the next diagnosis", async () => {
    const { logger } = await import("../middleware/logger.js");
    const warn = vi.spyOn(logger, "warn");
    mockFetchSequence([() => quota429(PER_DAY, "30s")]);
    await geminiAdapter.query({ prompt: "hi", batch: true });
    const call = warn.mock.calls.find((c) => String(c[1] ?? "").includes("watchtower:gemini non-2xx"));
    expect(call).toBeDefined();
    expect(call![0]).toMatchObject({ status: 429, quotaId: PER_DAY, retryDelayMs: 30_000 });
  });
});

// A per-day quota does not come back before midnight Pacific, so once one cell
// of a run hits it, the rest of that run's Gemini cells are not sent: each
// fails at once with the reason and is still counted as a failure.
describe("gemini adapter — a per-day quota ends the run's Gemini calls", () => {
  it("after a per-day 429, later cells of the same run are not sent", async () => {
    const run: EngineRunState = {};
    const fetchFn = mockFetchSequence([() => quota429(PER_DAY, "30s"), () => OK("never reached")]);
    const first = await geminiAdapter.query({ prompt: "a", batch: true, run });
    const second = await geminiAdapter.query({ prompt: "b", batch: true, run });
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(first.ok).toBe(false);
    expect(second.ok).toBe(false);
    expect(second.text).toBe("");
    expect(second.error).toContain("daily quota");
    expect(second.error).toContain("not sent");
  });

  it("a cell already waiting for its slot is not sent once the quota is used up", async () => {
    process.env.WATCHTOWER_GEMINI_MIN_INTERVAL_MS = "5000";
    // A sleep that really yields, so the first call's 429 lands while the
    // second cell waits for its slot.
    _setGeminiTimingForTests({
      now: () => fakeNow,
      sleep: async (ms: number) => {
        waits.push(ms);
        await new Promise((resolve) => setTimeout(resolve, 20));
        fakeNow += ms;
      },
    });
    const run: EngineRunState = {};
    const fetchFn = mockFetchSequence([() => quota429(PER_DAY), () => OK("never reached")]);
    const [first, second] = await Promise.all([
      geminiAdapter.query({ prompt: "a", batch: true, run }),
      geminiAdapter.query({ prompt: "b", batch: true, run }),
    ]);
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(first.error).toContain("daily quota");
    expect(second.ok).toBe(false);
    expect(second.error).toContain("not sent");
  });

  it("a cell of a run whose quota is used up does not wait for a slot either", async () => {
    process.env.WATCHTOWER_GEMINI_MIN_INTERVAL_MS = "5000";
    const run: EngineRunState = {};
    mockFetchSequence([() => quota429(PER_DAY)]);
    await geminiAdapter.query({ prompt: "a", batch: true, run });
    waits = [];
    const second = await geminiAdapter.query({ prompt: "b", batch: true, run });
    expect(second.error).toContain("not sent");
    expect(waits).toEqual([]);
  });

  it("another run still asks: the stop is per run", async () => {
    const fetchFn = mockFetchSequence([() => quota429(PER_DAY), () => OK("other run answer")]);
    await geminiAdapter.query({ prompt: "a", batch: true, run: {} });
    const other = await geminiAdapter.query({ prompt: "a", batch: true, run: {} });
    expect(fetchFn).toHaveBeenCalledTimes(2);
    expect(other.ok).toBe(true);
  });

  it("a per-minute 429 does not end the run (it is retried as before)", async () => {
    const run: EngineRunState = {};
    const fetchFn = mockFetchSequence([
      () => quota429(PER_MINUTE, "1s"),
      () => quota429(PER_MINUTE, "1s"),
      () => quota429(PER_MINUTE, "1s"),
      () => OK("later cell answer"),
    ]);
    await geminiAdapter.query({ prompt: "a", batch: true, run });
    const later = await geminiAdapter.query({ prompt: "b", batch: true, run });
    expect(fetchFn).toHaveBeenCalledTimes(4);
    expect(later.ok).toBe(true);
  });
});

describe("gemini adapter — public one-shot (answer-check) stays fast", () => {
  it("makes one attempt and never waits", async () => {
    process.env.WATCHTOWER_GEMINI_MIN_INTERVAL_MS = "5000";
    const fetchFn = mockFetchSequence([() => quota429(PER_MINUTE, "7s"), () => OK("never reached")]);
    const r = await geminiAdapter.query({ prompt: "hi" });
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(r.ok).toBe(false);
    expect(r.error).toContain("HTTP 429");
    expect(waits).toEqual([]);
  });

  it("does not put the API key into a returned error", async () => {
    global.fetch = vi.fn().mockRejectedValue(
      new TypeError("fetch failed for https://x/?key=gem-test"),
    ) as unknown as typeof fetch;
    const r = await geminiAdapter.query({ prompt: "hi" });
    expect(r.ok).toBe(false);
    expect(r.error).not.toContain("gem-test");
  });
});
