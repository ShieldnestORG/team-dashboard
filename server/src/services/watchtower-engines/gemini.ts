// ---------------------------------------------------------------------------
// Watchtower engine adapter — Gemini.
//
// Model: gemini-3.5-flash-lite. Uses the v1beta `generateContent` REST API.
// gemini-2.5-flash (the old default) was shut down on 2026-12-01; Google
// routes requests for it to gemini-3.5-flash-lite, so name that model
// directly (https://aistudio.google.com/docs/deprecations,
// https://aistudio.google.com/docs/models).
// Override with WATCHTOWER_GEMINI_MODEL without a redeploy.
//
// Quota: the key's project has a small per-minute request limit, and the
// weekly run used to fire ~40 Gemini calls inside a minute, so most came back
// 429 RESOURCE_EXHAUSTED and were stored as blank answers (2026-12-13).
// Batch callers (`q.batch`, the weekly/manual run) therefore get:
//   * spacing: calls start at least WATCHTOWER_GEMINI_MIN_INTERVAL_MS apart
//     (default 6500 ms), process-wide;
//   * bounded retries on 429 / 500 / 503 / 504 / network errors: at most
//     MAX_ATTEMPTS, waiting RetryInfo.retryDelay (or Retry-After, or a 2 s/4 s
//     backoff), never more than MAX_RETRY_DELAY_MS per wait; a per-day quota
//     429 is not retried (it resets at midnight Pacific);
//   * a 429 pauses every pending batch call for the delay Google asked for;
//   * after a per-day quota 429 the rest of that run's Gemini cells (`q.run`)
//     are not sent: each fails at once with the reason, so the run still
//     records them as failures (no calls that cannot succeed before midnight).
// The public one-shot (answer-check) leaves `batch` unset: one attempt, no
// waiting, so a visitor is never held behind the weekly queue.
//
// A 200 without answer text (finishReason MAX_TOKENS, a blocked prompt) is
// returned as ok=false with the reason, never as a blank success.
//
// Env: WATCHTOWER_GEMINI_API_KEY OPTIONAL — if missing, the adapter reports
// `enabled() === false` and the watchtower-monitor skips it without
// crashing the run (this is the documented "skip with warning" path).
// WATCHTOWER_GEMINI_MODEL OPTIONAL — overrides the default model.
// WATCHTOWER_GEMINI_MIN_INTERVAL_MS OPTIONAL — batch spacing (0 = none).
// ---------------------------------------------------------------------------

import { logger } from "../../middleware/logger.js";
import { noteProviderFailure } from "../provider-alerts.js";
import { logApiUsage } from "../api-usage.js";
import type { EngineAdapter, EngineQuery, EngineResponse } from "./types.js";

const DEFAULT_MODEL = "gemini-3.5-flash-lite";
const TIMEOUT_MS = 30_000;
const DEFAULT_MIN_INTERVAL_MS = 6_500;
const MAX_ATTEMPTS = 3;
const MAX_RETRY_DELAY_MS = 60_000;
const BACKOFF_BASE_MS = 2_000;
const RETRYABLE_STATUS = new Set([429, 500, 503, 504]);

function resolveModel(): string {
  return process.env.WATCHTOWER_GEMINI_MODEL?.trim() || DEFAULT_MODEL;
}

function minIntervalMs(): number {
  const raw = process.env.WATCHTOWER_GEMINI_MIN_INTERVAL_MS?.trim();
  const n = raw ? Number(raw) : NaN;
  return Number.isFinite(n) && n >= 0 ? n : DEFAULT_MIN_INTERVAL_MS;
}

function endpoint(apiKey: string, model: string): string {
  return `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`;
}

// ---- timing seam + process-wide batch gate --------------------------------

type Timing = { now: () => number; sleep: (ms: number) => Promise<void> };
const REAL_TIMING: Timing = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};
let timing: Timing = REAL_TIMING;
let nextSlotAt = 0; // earliest start of the next batch call
let pausedUntil = 0; // set by a 429: no batch call starts before this

/** Test seam: fake clock/sleep (or restore the real ones) and reset the gate. */
export function _setGeminiTimingForTests(t?: Timing): void {
  timing = t ?? REAL_TIMING;
  nextSlotAt = 0;
  pausedUntil = 0;
}

async function takeBatchSlot(): Promise<void> {
  for (;;) {
    const now = timing.now();
    const startAt = Math.max(now, nextSlotAt, pausedUntil);
    nextSlotAt = startAt + minIntervalMs();
    if (startAt > now) await timing.sleep(startAt - now);
    // A 429 seen while we slept moves the pause past our slot: queue again.
    if (timing.now() >= pausedUntil) return;
  }
}

// ---- error body parsing (google.rpc error model) --------------------------

interface GoogleErrorInfo {
  googleStatus?: string;
  quotaId?: string;
  retryDelayMs?: number;
}

function parseDurationMs(v: unknown): number | undefined {
  if (typeof v !== "string") return undefined;
  const m = /^(\d+(?:\.\d+)?)s$/.exec(v.trim());
  return m ? Math.round(Number(m[1]) * 1000) : undefined;
}

function parseGoogleError(bodyText: string): GoogleErrorInfo {
  try {
    const err = (JSON.parse(bodyText) as { error?: Record<string, unknown> }).error;
    if (!err) return {};
    const info: GoogleErrorInfo = {};
    if (typeof err.status === "string") info.googleStatus = err.status;
    const details = Array.isArray(err.details) ? (err.details as Array<Record<string, unknown>>) : [];
    for (const d of details) {
      const delay = parseDurationMs(d.retryDelay);
      if (delay !== undefined) info.retryDelayMs = delay;
      const violations = Array.isArray(d.violations)
        ? (d.violations as Array<Record<string, unknown>>)
        : [];
      for (const v of violations) {
        if (typeof v.quotaId === "string" && !info.quotaId) info.quotaId = v.quotaId;
      }
    }
    return info;
  } catch {
    return {};
  }
}

function retryAfterHeaderMs(res: Response): number | undefined {
  const v = res.headers.get("retry-after");
  if (!v) return undefined;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? Math.round(n * 1000) : undefined;
}

// ---- one HTTP attempt -----------------------------------------------------

type Attempt =
  | { kind: "answer"; resp: EngineResponse }
  | {
      kind: "fail";
      resp: EngineResponse;
      retryable: boolean;
      status?: number;
      delayMs?: number;
      is429?: boolean;
      /** A per-day quota 429: nothing more will succeed today. */
      daily?: boolean;
    };

async function attemptOnce(apiKey: string, model: string, prompt: string): Promise<Attempt> {
  const start = timing.now();
  try {
    const res = await fetch(endpoint(apiKey, model), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        contents: [{ role: "user", parts: [{ text: prompt }] }],
        generationConfig: { maxOutputTokens: 600, temperature: 0.2 },
      }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });

    const latencyMs = timing.now() - start;

    if (!res.ok) {
      const errText = await res.text().catch(() => "");
      const g = parseGoogleError(errText);
      const delayMs = g.retryDelayMs ?? retryAfterHeaderMs(res);
      const daily = res.status === 429 && /PerDay/i.test(g.quotaId ?? "");
      logger.warn(
        {
          status: res.status,
          googleStatus: g.googleStatus,
          quotaId: g.quotaId,
          retryDelayMs: delayMs,
          err: errText.slice(0, 200),
        },
        "watchtower:gemini non-2xx",
      );
      const error =
        `HTTP ${res.status}` +
        (g.googleStatus ? ` ${g.googleStatus}` : "") +
        (daily ? " (daily quota)" : "");
      return {
        kind: "fail",
        resp: { text: "", latencyMs, ok: false, error },
        retryable: RETRYABLE_STATUS.has(res.status) && !daily,
        status: res.status,
        delayMs,
        is429: res.status === 429,
        daily,
      };
    }

    const data = (await res.json()) as {
      candidates?: Array<{
        content?: { parts?: Array<{ text?: string }> };
        finishReason?: string;
      }>;
      promptFeedback?: { blockReason?: string };
      usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number };
    };
    void logApiUsage({
      provider: "gemini",
      service: "watchtower:gemini",
      model,
      inputTokens: data.usageMetadata?.promptTokenCount || 0,
      outputTokens: data.usageMetadata?.candidatesTokenCount || 0,
    });
    const candidate = data.candidates?.[0];
    const text =
      candidate?.content?.parts
        ?.map((p) => p.text ?? "")
        .join("")
        .trim() ?? "";
    if (!text) {
      const blockReason = data.promptFeedback?.blockReason;
      const error = blockReason
        ? `prompt blocked (${blockReason})`
        : `empty answer (finishReason ${candidate?.finishReason ?? "none"})`;
      logger.warn({ error }, "watchtower:gemini 200 without answer text");
      return { kind: "fail", resp: { text: "", latencyMs, ok: false, error }, retryable: false };
    }
    return { kind: "answer", resp: { text, latencyMs, ok: true } };
  } catch (err) {
    const latencyMs = timing.now() - start;
    const name = err instanceof Error ? err.name : "";
    // Never return the raw message: a fetch error may echo the URL, and the
    // URL carries the key. Store a class only.
    const error =
      name === "TimeoutError" || name === "AbortError"
        ? `timeout after ${TIMEOUT_MS} ms`
        : "network error";
    logger.warn({ err: error, errName: name }, "watchtower:gemini threw");
    return { kind: "fail", resp: { text: "", latencyMs, ok: false, error }, retryable: true };
  }
}

export const geminiAdapter: EngineAdapter = {
  id: "gemini",

  enabled(): boolean {
    return !!process.env.WATCHTOWER_GEMINI_API_KEY?.trim();
  },

  async query(q: EngineQuery): Promise<EngineResponse> {
    const apiKey = process.env.WATCHTOWER_GEMINI_API_KEY?.trim();
    const model = resolveModel();

    if (!apiKey) {
      return {
        text: "",
        latencyMs: 0,
        ok: false,
        error: "WATCHTOWER_GEMINI_API_KEY missing",
      };
    }

    // The run's per-day quota is used up: fail at once, before waiting for a
    // slot and again after it (a cell may have been queued when it ran out).
    const notSent = (): EngineResponse | null =>
      q.run?.exhausted
        ? { text: "", latencyMs: 0, ok: false, error: `${q.run.exhausted} used up earlier in this run (not sent)` }
        : null;

    let attempts = 0;
    for (;;) {
      attempts += 1;
      if (q.batch) {
        const before = notSent();
        if (before) return before;
        await takeBatchSlot();
        const after = notSent();
        if (after) return after;
      }
      const a = await attemptOnce(apiKey, model, q.prompt);
      if (a.kind === "answer") return a.resp;
      if (a.daily && q.run) q.run.exhausted = "daily quota";

      const delayMs = a.delayMs ?? BACKOFF_BASE_MS * 2 ** (attempts - 1);
      const waitable = delayMs <= MAX_RETRY_DELAY_MS;
      // Google said "wait": hold every pending batch call, not just this one.
      if (q.batch && a.is429 && a.retryable && waitable) {
        pausedUntil = Math.max(pausedUntil, timing.now() + delayMs);
      }
      if (q.batch && a.retryable && waitable && attempts < MAX_ATTEMPTS) {
        // A 429 waits out the pause inside takeBatchSlot; others back off here.
        if (!a.is429) await timing.sleep(delayMs);
        continue;
      }

      if (a.status !== undefined || a.retryable) {
        noteProviderFailure({
          provider: "gemini",
          service: "watchtower:gemini",
          status: a.status ?? null,
          bodyText: a.resp.error,
        });
      }
      const suffix = q.batch ? ` after ${attempts} attempt${attempts === 1 ? "" : "s"}` : "";
      return { ...a.resp, error: `${a.resp.error}${suffix}` };
    }
  },
};
