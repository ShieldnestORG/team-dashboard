// ---------------------------------------------------------------------------
// Watchtower engine adapter contract — every adapter returns this shape.
//
// `text` is the raw model response (what gets persisted to
// watchtower_results.raw_response). The watchtower-monitor service does
// detection and sentiment classification on top — adapters are pure
// transport.
// ---------------------------------------------------------------------------

export type EngineId = "chatgpt" | "claude" | "perplexity" | "gemini" | "grok";

export interface EngineQuery {
  prompt: string;
  /** True for the weekly/manual run fan-out (runSubscription): nobody waits
   *  on a single cell, so an adapter may space its calls and retry 429/5xx
   *  with a bounded backoff. Unset for the public one-shot (answer-check):
   *  one fast attempt. Adapters without quota trouble may ignore it. */
  batch?: boolean;
  /** Batch runs only: state shared by every cell of ONE engine in ONE run
   *  (runSubscription makes one per engine per run). An adapter that hits a
   *  limit that will not lift during the run (Gemini's per-day quota) sets
   *  `exhausted`; the run's later cells of that engine read it and fail at
   *  once, without calling the API. Unset for the public one-shot. */
  run?: EngineRunState;
}

export interface EngineRunState {
  /** Set by the adapter when it must not be called again in this run: why. */
  exhausted?: string;
}

export interface EngineResponse {
  /** Raw response text from the model. Empty string if the call failed in
   *  a way the adapter wants to surface as a non-fatal "no result". */
  text: string;
  /** Wall-clock latency of the model call in milliseconds. */
  latencyMs: number;
  /** True iff the underlying API call succeeded and returned text. */
  ok: boolean;
  /** Optional human-readable error class when ok=false. No secrets, no raw
   *  provider bodies: runSubscription stores it in the run summary
   *  (`engineErrors`) and the digest payload (`engineFailures`). */
  error?: string;
}

export interface EngineAdapter {
  id: EngineId;
  /** Returns true iff the adapter is configured (env vars present). The
   *  watchtower-monitor will skip adapters that report enabled=false and
   *  emit a single warning log per run. */
  enabled(): boolean;
  query(q: EngineQuery): Promise<EngineResponse>;
}
