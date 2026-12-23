import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { creditscorePlans, creditscoreReports, creditscoreSubscriptions } from "@paperclipai/db";
import {
  startNoPgvectorTestDatabase,
  type NoPgvectorTestDatabase,
} from "./helpers/embedded-postgres-no-pgvector.js";

// Paid Site Score reports carry real competitor scores; the free audit does not.
// Real Postgres; Stripe / crawler / mail / alerts stubbed, no network.

const mocks = vi.hoisted(() => ({
  runAudit: vi.fn(),
  sendEmail: vi.fn(async () => "brevo-1" as string | null),
  allowAnyHost: false,
}));

vi.mock("../services/stripe-client.js", () => ({
  stripeRequest: vi.fn(),
  verifyStripeSignature: () => true,
}));
// Only the buyer's own audit is faked; scoreCompetitors is the real one.
vi.mock("../routes/audit.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../routes/audit.js")>()),
  runAudit: mocks.runAudit,
}));
vi.mock("../lib/ssrf-guard.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/ssrf-guard.js")>();
  return {
    ...actual,
    assertPublicHttpUrl: async (url: string) =>
      mocks.allowAnyHost ? undefined : actual.assertPublicHttpUrl(url),
    safeFetch: async (url: string, init?: RequestInit) =>
      mocks.allowAnyHost ? fetch(url, init) : actual.safeFetch(url, init),
  };
});
vi.mock("../services/creditscore-email-callback.js", () => ({ sendCreditscoreEmail: mocks.sendEmail }));
vi.mock("../services/customer-account-linker.js", () => ({ linkStripeCustomerToAccount: vi.fn() }));
vi.mock("../services/alerting.js", () => ({ sendAlert: vi.fn(async () => {}) }));

// eslint-disable-next-line import/first
import { creditscoreService } from "../services/creditscore.js";
// eslint-disable-next-line import/first
import { runScheduledScans } from "../services/creditscore-crons.js";
// eslint-disable-next-line import/first
import { scoreCompetitors, type AuditResult } from "../routes/audit.js";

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
  mocks.allowAnyHost = false;
  process.env.STRIPE_WEBHOOK_SECRET_CREDITSCORE = "whsec_test";
  buyerAudit();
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
    await subscriptionRow("starter_monthly", { status: "active" });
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

describe("the free audit stays unscored", () => {
  it("returns competitors with null scores and never crawls them; storing it adds none", async () => {
    mocks.allowAnyHost = true;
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
