import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import {
  creditscoreCompetitorScans,
  creditscorePlans,
  creditscoreReports,
  creditscoreSubscriptions,
} from "@paperclipai/db";
import {
  startNoPgvectorTestDatabase,
  type NoPgvectorTestDatabase,
} from "./helpers/embedded-postgres-no-pgvector.js";

// Paid Site Score reports carry real competitor scores; the free audit does not.
// Real Postgres; Stripe / crawler / mail / alerts stubbed, no network.

const mocks = vi.hoisted(() => ({
  runAudit: vi.fn(),
  sendEmail: vi.fn(async () => "brevo-1" as string | null),
}));

vi.mock("../services/stripe-client.js", () => ({
  stripeRequest: vi.fn(),
  verifyStripeSignature: () => true,
}));
// The buyer's own audit is faked. scoreCompetitors is the real one, wrapped so a
// test can make the whole of it fail.
vi.mock("../routes/audit.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../routes/audit.js")>();
  return { ...actual, runAudit: mocks.runAudit, scoreCompetitors: vi.fn(actual.scoreCompetitors) };
});
vi.mock("node:dns/promises", () => ({
  lookup: vi.fn(async (host: string) => [
    { address: host === "localhost" ? "127.0.0.1" : "93.184.216.34", family: 4 },
  ]),
}));
vi.mock("../services/creditscore-email-callback.js", () => ({ sendCreditscoreEmail: mocks.sendEmail }));
vi.mock("../services/customer-account-linker.js", () => ({ linkStripeCustomerToAccount: vi.fn() }));
vi.mock("../services/alerting.js", () => ({ sendAlert: vi.fn(async () => {}) }));

// eslint-disable-next-line import/first
import { creditscoreService } from "../services/creditscore.js";
// eslint-disable-next-line import/first
import { runScheduledScans } from "../services/creditscore-crons.js";
// eslint-disable-next-line import/first
import { scoreCompetitors, type AuditResult } from "../routes/audit.js";
// eslint-disable-next-line import/first
import { creditscoreCompetitorAgent } from "../services/creditscore-competitor-agent.js";

let testDb: NoPgvectorTestDatabase;

beforeAll(async () => {
  testDb = await startNoPgvectorTestDatabase("cs-rivals-");
}, 120_000);

afterAll(async () => {
  await testDb?.cleanup();
});

const RIVALS = ["rival-one.com", "rival-two.io"];
const unscored = () => RIVALS.map((domain) => ({ domain, score: null }));
const scored = [
  { domain: "rival-one.com", score: 72 },
  { domain: "rival-two.io", score: 45 },
];

function audit(url: string, score: number, extra: Record<string, unknown> = {}): AuditResult {
  return {
    url,
    score,
    breakdown: {},
    competitors: [],
    recommendations: [],
    pagesScraped: 1,
    rawData: [{ url, markdown: "x".repeat(400), metadata: {} }],
    ...extra,
  } as unknown as AuditResult;
}

function buyerAudit(extra: Record<string, unknown> = {}) {
  mocks.runAudit.mockImplementation(async (url: string, emit: (ev: unknown) => void) => {
    emit({ type: "complete", result: audit(url, 61, { competitors: unscored(), ...extra }) });
  });
}

const goodRivals = () =>
  vi.fn(async (url: string, _isCancelled: () => boolean) =>
    audit(url, url === "https://rival-one.com" ? 72 : 45),
  );

beforeEach(async () => {
  vi.clearAllMocks();
  process.env.STRIPE_WEBHOOK_SECRET_CREDITSCORE = "whsec_test";
  buyerAudit();
  await testDb.db.delete(creditscoreCompetitorScans);
  await testDb.db.delete(creditscoreReports);
  await testDb.db.delete(creditscoreSubscriptions);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

async function subscriptionRow(planSlug: string, extra: Record<string, unknown>) {
  const [plan] = await testDb.db.select().from(creditscorePlans).where(eq(creditscorePlans.slug, planSlug));
  await testDb.db.insert(creditscoreSubscriptions).values({
    email: "buyer@acme.test",
    domain: "acme.test",
    planId: plan!.id,
    tier: plan!.tier,
    ...extra,
  });
}

type Deps = Parameters<typeof creditscoreService>[1];

async function buy(planSlug: string, deps: Deps) {
  await subscriptionRow(planSlug, { stripeCheckoutSessionId: "cs_1", status: "pending" });
  const event = {
    type: "checkout.session.completed",
    data: {
      object: {
        id: "cs_1",
        payment_status: "paid",
        metadata: { product: "creditscore", url: "https://acme.test/", domain: "acme.test" },
      },
    },
  };
  await creditscoreService(testDb.db, deps).handleWebhook(Buffer.from(JSON.stringify(event)), "sig");
}

async function emailed() {
  await vi.waitFor(() => expect(mocks.sendEmail).toHaveBeenCalledTimes(1), { timeout: 5_000 });
  const [sent] = mocks.sendEmail.mock.calls[0] as unknown as [
    { kind: string; data: { score: number; competitors: unknown } },
  ];
  return sent;
}

async function storedCompetitors() {
  const [report] = await testDb.db.select().from(creditscoreReports);
  return (report!.resultJson as { competitors: unknown }).competitors;
}

describe("paid reports carry real competitor scores", () => {
  it.each([
    ["report_onetime", "one_time_report"],
    ["starter_monthly", "welcome_starter"],
    ["growth_monthly", "welcome_growth"],
    ["growth_annual", "welcome_growth"],
    ["pro_monthly", "welcome_pro"],
  ])("%s purchase stores and emails them", async (slug, kind) => {
    const competitorAudit = goodRivals();
    await buy(slug, { competitorAudit });
    const sent = await emailed();
    expect(sent.kind).toBe(kind);
    expect(sent.data.competitors).toEqual(scored);
    expect(await storedCompetitors()).toEqual(scored);
    expect(competitorAudit.mock.calls.map((c) => c[0])).toEqual([
      "https://rival-one.com",
      "https://rival-two.io",
    ]);
  });

  it("a scheduled rescan stores and emails them", async () => {
    await subscriptionRow("starter_monthly", { status: "active", firstReportEmailedAt: new Date() });
    await runScheduledScans(testDb.db, { competitorAudit: goodRivals() });
    const sent = await emailed();
    expect(sent.kind).toBe("monthly_report");
    expect(sent.data.competitors).toEqual(scored);
    expect(await storedCompetitors()).toEqual(scored);
  });

  it("a comped plan gets the same report as a bought one", async () => {
    await creditscoreService(testDb.db, { competitorAudit: goodRivals() }).compGrant({
      tier: "starter_monthly",
      url: "https://acme.test",
      email: "friend@acme.test",
      compReason: "test",
    });
    expect((await emailed()).data.competitors).toEqual(scored);
  });

  it.each([
    ["throws", async () => Promise.reject(new Error("crawler down"))],
    ["returns nothing", async () => null],
    ["comes back with empty pages", async (url: string) =>
      audit(url, 30, { rawData: [{ url, markdown: "", metadata: {} }] })],
  ])("a competitor whose audit %s stays null and the report still goes out", async (_name, bad) => {
    const competitorAudit = vi.fn(async (url: string) =>
      url === "https://rival-one.com" ? bad(url) : audit(url, 45),
    );
    await buy("report_onetime", { competitorAudit });
    const sent = await emailed();
    expect(sent.data.score).toBe(61);
    expect(sent.data.competitors).toEqual([{ domain: "rival-one.com", score: null }, scored[1]]);
    expect(await storedCompetitors()).toEqual(sent.data.competitors);
  });

  it("a hanging competitor is cut off, told to stop, and the report still goes out", async () => {
    let firstCancelled: () => boolean = () => false;
    const competitorAudit = vi.fn((url: string, isCancelled: () => boolean) => {
      if (url !== "https://rival-one.com") return Promise.resolve(audit(url, 45));
      firstCancelled = isCancelled;
      return new Promise<AuditResult | null>(() => {});
    });
    await buy("report_onetime", { competitorAudit, competitorTimeoutMs: 50 });
    expect((await emailed()).data.competitors).toEqual([
      { domain: "rival-one.com", score: null },
      scored[1],
    ]);
    expect(firstCancelled()).toBe(true);
  });

  it("audits competitors one at a time", async () => {
    let running = 0;
    let most = 0;
    const competitorAudit = vi.fn(async (url: string) => {
      most = Math.max(most, ++running);
      await new Promise((r) => setTimeout(r, 20));
      running -= 1;
      return audit(url, 50);
    });
    await buy("report_onetime", { competitorAudit });
    await emailed();
    expect(competitorAudit).toHaveBeenCalledTimes(2);
    expect(most).toBe(1);
  });

  it("spends nothing on competitors when the buyer's own report is degraded", async () => {
    buyerAudit({ rawData: [] });
    const competitorAudit = goodRivals();
    await buy("report_onetime", { competitorAudit });
    await vi.waitFor(async () => {
      const [report] = await testDb.db.select().from(creditscoreReports);
      expect(report?.status).toBe("degraded");
    });
    expect(competitorAudit).not.toHaveBeenCalled();
  });

  it("the real competitor audit refuses a private address before any request", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    expect(await scoreCompetitors(["127.0.0.1", "localhost"])).toEqual([
      { domain: "127.0.0.1", score: null },
      { domain: "localhost", score: null },
    ]);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe("the buyer's report does not wait on the competitors", () => {
  async function storedReport() {
    const rows = await testDb.db.select().from(creditscoreReports);
    expect(rows).toHaveLength(1);
    return rows[0]!;
  }

  it("is stored, unscored, before the first competitor is audited", async () => {
    let atFirstAudit: Awaited<ReturnType<typeof storedReport>> | undefined;
    const competitorAudit = vi.fn(async (url: string) => {
      atFirstAudit ??= await storedReport();
      return audit(url, 50);
    });
    await buy("report_onetime", { competitorAudit });
    await emailed();
    expect(atFirstAudit).toMatchObject({ status: "complete", score: 61 });
    expect((atFirstAudit!.resultJson as { competitors: unknown }).competitors).toEqual(unscored());
  });

  it.each([
    ["throws", () => Promise.reject(new Error("scoring broke"))],
    ["hangs", () => new Promise<never>(() => {})],
  ])("is kept and mailed with nulls when scoring as a whole %s", async (_name, scoring) => {
    vi.mocked(scoreCompetitors).mockImplementationOnce(scoring);
    await buy("report_onetime", { competitorScoringTimeoutMs: 50 });
    expect((await emailed()).data.competitors).toEqual(unscored());
    expect(await storedReport()).toMatchObject({ status: "complete", score: 61 });
    expect(await storedCompetitors()).toEqual(unscored());
  });
});

describe("monthly competitor scans", () => {
  it("record no score for a crawl that came back empty", async () => {
    await subscriptionRow("growth_monthly", { status: "active" });
    const [sub] = await testDb.db.select().from(creditscoreSubscriptions);
    await testDb.db.insert(creditscoreReports).values({
      subscriptionId: sub!.id,
      domain: "acme.test",
      status: "complete",
      score: 61,
      resultJson: { competitors: unscored() },
    });
    mocks.runAudit.mockImplementation(async (url: string, emit: (ev: unknown) => void) => {
      const rawData = [{ url, markdown: url.includes("rival-one") ? "" : "x".repeat(400), metadata: {} }];
      emit({ type: "complete", result: audit(url, 30, { rawData }) });
    });

    expect(await creditscoreCompetitorAgent(testDb.db).scanForSubscription(sub!.id)).toEqual({
      scanned: 1,
      skipped: 1,
    });
    const scans = await testDb.db.select().from(creditscoreCompetitorScans);
    expect(
      Object.fromEntries(scans.map((r) => [r.competitorDomain, [r.status, r.competitorScore]])),
    ).toEqual({ "rival-one.com": ["failed", null], "rival-two.io": ["complete", 30] });
  });
});

describe("the free audit stays unscored", () => {
  it("returns competitors with null scores and never crawls them; storing it adds none", async () => {
    const crawled: string[] = [];
    vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
      const path = new URL(String(input)).pathname;
      const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
      if (path === "/v1/map") {
        crawled.push(JSON.parse(String(init?.body)).url);
        return json({ success: true, links: [] });
      }
      if (path === "/v1/scrape") {
        crawled.push(JSON.parse(String(init?.body)).url);
        return json({ success: true, data: { markdown: "x".repeat(400) } });
      }
      if (path === "/v1/search") {
        return json({ success: true, data: RIVALS.map((d) => ({ url: `https://${d}/` })) });
      }
      return new Response("", { status: 200 });
    });
    const { runAudit } = await vi.importActual<typeof import("../routes/audit.js")>("../routes/audit.js");

    let result: AuditResult | undefined;
    await runAudit(
      "https://acme.test/",
      (ev) => {
        if (ev.type === "complete") result = ev.result;
      },
      () => false,
    );
    expect(result!.competitors).toEqual(unscored());
    expect(crawled.length).toBeGreaterThan(0);
    expect(crawled.filter((u) => !u.startsWith("https://acme.test"))).toEqual([]);

    crawled.length = 0;
    await creditscoreService(testDb.db).storeAuditResult({ url: "https://acme.test/", result: result! });
    expect(await storedCompetitors()).toEqual(unscored());
    expect(crawled).toEqual([]);
  });
});
