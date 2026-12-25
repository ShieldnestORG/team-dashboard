import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { watchtowerResults, watchtowerRuns, watchtowerSubscriptions } from "@paperclipai/db";
import {
  startNoPgvectorTestDatabase,
  type NoPgvectorTestDatabase,
} from "./helpers/embedded-postgres-no-pgvector.js";

// What a paying Watchtower customer actually receives (2026-12-22 audit).
// Real Postgres, run, payload and callback code; only the engines, the network
// and the owner alerts are stubbed.

const mocks = vi.hoisted(() => ({
  answer: "Acme is great.",
  sendAlert: vi.fn(async () => {}),
  engines: [] as unknown[],
}));

vi.mock("../services/alerting.js", () => ({ sendAlert: mocks.sendAlert }));
vi.mock("../services/watchtower-engines/index.js", () => ({ ALL_ENGINES: mocks.engines }));

const engine = (id: string, on = true) => ({
  id,
  enabled: () => on,
  query: async () => ({ ok: true, text: mocks.answer, latencyMs: 1 }),
});

// eslint-disable-next-line import/first
import { runWeeklyWatchtowerJobs } from "../services/watchtower-cron.js";
// eslint-disable-next-line import/first
import { handleWatchtowerCheckout } from "../services/watchtower-stripe-handler.js";

let testDb: NoPgvectorTestDatabase;
let fetchMock: ReturnType<typeof vi.fn>;

beforeAll(async () => {
  testDb = await startNoPgvectorTestDatabase("wt-delivery-");
}, 120_000);

afterAll(async () => {
  await testDb?.cleanup();
});

beforeEach(async () => {
  vi.clearAllMocks();
  mocks.answer = "Acme is great.";
  mocks.engines.splice(0, mocks.engines.length, engine("claude"));
  process.env.WATCHTOWER_CALLBACK_KEY = "test-wt-key";
  process.env.WATCHTOWER_EMAIL_CALLBACK_URL = "https://storefront.test/api/email/watchtower";
  fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
  vi.stubGlobal("fetch", fetchMock);
  await testDb.db.delete(watchtowerResults);
  await testDb.db.delete(watchtowerRuns);
  await testDb.db.delete(watchtowerSubscriptions);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

async function subscriber(values: Partial<typeof watchtowerSubscriptions.$inferInsert> = {}) {
  const [row] = await testDb.db
    .insert(watchtowerSubscriptions)
    .values({ brandName: "Acme", prompts: ["best crm"], email: "owner@acme.test", ...values })
    .returning();
  return row!;
}

function sentEnvelopes() {
  return (fetchMock.mock.calls as unknown as Array<[string, { body: string }]>).map(
    ([, init]) => JSON.parse(init.body) as { kind: string; to: string; data: Record<string, unknown> },
  );
}

type AlertCall = [string, string, string, { cooldownKey: string }];
const alerts = () => mocks.sendAlert.mock.calls as unknown as AlertCall[];

describe("the owner hears about a digest that did not arrive (WT-2)", () => {
  it("stays quiet when the digest is accepted", async () => {
    await subscriber();
    await runWeeklyWatchtowerJobs(testDb.db);
    expect(sentEnvelopes().map((e) => e.kind)).toEqual(["watchtower_weekly_digest"]);
    expect(alerts()).toEqual([]);
  });

  it.each([
    ["the storefront refuses it", () => new Response("Send failed", { status: 502 })],
    ["the storefront cannot be reached", () => Promise.reject(new Error("ECONNREFUSED"))],
  ])("alerts when %s", async (_label, respond) => {
    const sub = await subscriber();
    fetchMock.mockImplementation(async () => respond());
    await runWeeklyWatchtowerJobs(testDb.db);
    expect(alerts()).toHaveLength(1);
    const [type, subject, , opts] = alerts()[0]!;
    expect(type).toBe("watchtower_run_failed");
    expect(subject).toContain("Acme");
    expect(opts.cooldownKey).toBe(`watchtower_run_failed:${sub.id}`);
  });

  it("alerts when the run itself fails", async () => {
    // promptCap is irrelevant here; a missing results table is a real run failure.
    await subscriber({ prompts: ["best crm"] });
    await testDb.db.execute("ALTER TABLE watchtower_results RENAME TO watchtower_results_away");
    try {
      const summary = await runWeeklyWatchtowerJobs(testDb.db);
      expect(summary.errors).toBe(1);
    } finally {
      await testDb.db.execute("ALTER TABLE watchtower_results_away RENAME TO watchtower_results");
    }
    expect(alerts()).toHaveLength(1);
    // The database's code, never its message or the query values.
    expect(alerts()[0]![2]).toContain("42P01");
    expect(alerts()[0]![2]).not.toContain("watchtower_results");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("alerts when a paying subscriber has no address to send to", async () => {
    await subscriber({ email: null });
    const summary = await runWeeklyWatchtowerJobs(testDb.db);
    expect(summary.skippedNoRecipient).toBe(1);
    expect(alerts()).toHaveLength(1);
  });
});

describe("the owner hears about an engine that was not asked", () => {
  const skippedAlerts = () => alerts().filter(([type]) => type === "watchtower_engine_skipped");

  it("raises one alert per cycle, naming it", async () => {
    mocks.engines.push(engine("grok", false));
    await subscriber();
    await subscriber({ brandName: "Globex" });
    await runWeeklyWatchtowerJobs(testDb.db);
    expect(skippedAlerts()).toHaveLength(1);
    const [, subject, body, opts] = skippedAlerts()[0]!;
    expect(subject).toBe("Watchtower: 1 engine(s) not asked this week");
    expect(body).toBe("No API key is set for: grok. Weekly digests for this cycle do not include them.");
    expect(opts.cooldownKey).toBe("watchtower_engine_skipped:weekly");
  });

  it("stays quiet when every engine is enabled", async () => {
    await subscriber();
    await runWeeklyWatchtowerJobs(testDb.db);
    expect(skippedAlerts()).toEqual([]);
  });

  it("stays quiet when there is nobody to run for", async () => {
    mocks.engines.push(engine("grok", false));
    await runWeeklyWatchtowerJobs(testDb.db);
    expect(alerts()).toEqual([]);
  });
});

function checkoutSession(metadata: Record<string, string> = {}) {
  return {
    id: "cs_wt",
    customer: "cus_wt",
    subscription: "sub_wt",
    customer_details: { email: "Owner@Acme.test" },
    metadata: {
      product: "watchtower",
      brandName: "Acme",
      domain: "acme.test",
      prompts: JSON.stringify(["best crm"]),
      ...metadata,
    },
  };
}

describe("competitors named at checkout reach the digest (WT-1)", () => {
  async function digestData() {
    await runWeeklyWatchtowerJobs(testDb.db);
    const digests = sentEnvelopes().filter((e) => e.kind === "watchtower_weekly_digest");
    expect(digests).toHaveLength(1);
    return digests[0]!.data;
  }

  it("stores them and counts the answers that name each one", async () => {
    await handleWatchtowerCheckout(testDb.db, checkoutSession({ competitors: JSON.stringify(["Globex", "Initech"]) }));
    mocks.answer = "Try Acme or globex.";
    const [row] = await testDb.db.select().from(watchtowerSubscriptions);
    expect(row!.competitors).toEqual(["Globex", "Initech"]);
    expect((await digestData()).competitors).toEqual([
      { name: "Globex", mentions: 1 },
      { name: "Initech", mentions: 0 },
    ]);
  });

  it("leaves the digest as it was for a subscriber who named none", async () => {
    await handleWatchtowerCheckout(testDb.db, checkoutSession());
    expect(await digestData()).not.toHaveProperty("competitors");
  });
});

describe("a new buyer hears from us the same day (WT-4)", () => {
  const welcomes = () => sentEnvelopes().filter((e) => e.kind === "watchtower_welcome");

  afterEach(() => {
    vi.useRealTimers();
  });

  it("sends one welcome with the first digest date, and none on a replayed event", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-22T15:00:00Z")); // a Tuesday
    const session = checkoutSession({ competitors: JSON.stringify(["Globex"]) });
    await handleWatchtowerCheckout(testDb.db, session);
    await vi.waitFor(() => expect(welcomes()).toHaveLength(1));
    await handleWatchtowerCheckout(testDb.db, session);
    await new Promise((r) => setTimeout(r, 100));
    expect(welcomes()).toHaveLength(1);
    expect(welcomes()[0]).toMatchObject({
      to: "owner@acme.test",
      data: {
        brand: "Acme",
        domain: "acme.test",
        promptCount: 1,
        competitors: ["Globex"],
        firstDigestISO: "2026-12-28T09:00:00.000Z",
        dashboardUrl: expect.stringContaining("/watchtower?utm_source=watchtower-welcome"),
        manageSubscriptionUrl: expect.stringContaining("/billing?"),
      },
    });
  });

  it.each([
    ["Monday before the run", "2026-12-28T08:59:00Z", "2026-12-28T09:00:00.000Z"],
    ["Monday after the run", "2026-12-28T09:01:00Z", "2027-01-04T09:00:00.000Z"],
    ["Sunday", "2026-12-27T23:00:00Z", "2026-12-28T09:00:00.000Z"],
  ])("dates the first digest correctly on a %s", async (_label, now, expected) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(now));
    await handleWatchtowerCheckout(testDb.db, checkoutSession());
    await vi.waitFor(() => expect(welcomes()).toHaveLength(1));
    expect(welcomes()[0]!.data.firstDigestISO).toBe(expected);
  });
});

describe("the digest is dated by the week it reports, not the signup (WT-2nd-1)", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("says the Monday of the run's week", async () => {
    await subscriber({ createdAt: new Date("2026-10-02T12:00:00Z") });
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-28T09:00:05Z")); // the weekly run
    await runWeeklyWatchtowerJobs(testDb.db);
    expect(sentEnvelopes()[0]!.data.weekStartISO).toBe("2026-12-28T00:00:00.000Z");
  });

  it("still says that Monday for a run later in the week", async () => {
    await subscriber();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2027-01-03T23:00:00Z")); // Sunday
    await runWeeklyWatchtowerJobs(testDb.db);
    expect(sentEnvelopes()[0]!.data.weekStartISO).toBe("2026-12-28T00:00:00.000Z");
  });
});
