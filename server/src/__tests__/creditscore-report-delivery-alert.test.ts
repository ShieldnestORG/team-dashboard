import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import {
  alertEvents,
  creditscorePlans,
  creditscoreReports,
  creditscoreStrategyDocs,
  creditscoreSubscriptions,
} from "@paperclipai/db";
import {
  startNoPgvectorTestDatabase,
  type NoPgvectorTestDatabase,
} from "./helpers/embedded-postgres-no-pgvector.js";

// A scheduled Site Score email that is not confirmed as sent reaches the owner.
// Real Postgres; crawler / model / mail / alerting stubbed.

const mocks = vi.hoisted(() => ({
  runAudit: vi.fn(),
  sendEmail: vi.fn(async (_args: unknown) => "brevo-1" as string | null),
  sendAlert: vi.fn(async (..._args: unknown[]) => {}),
}));

vi.mock("../services/stripe-client.js", () => ({ stripeRequest: vi.fn(), verifyStripeSignature: () => true }));
vi.mock("../routes/audit.js", () => ({ runAudit: mocks.runAudit, scoreCompetitors: vi.fn() }));
vi.mock("../services/creditscore-email-callback.js", () => ({ sendCreditscoreEmail: mocks.sendEmail }));
vi.mock("../services/customer-account-linker.js", () => ({ linkStripeCustomerToAccount: vi.fn() }));
vi.mock("../services/alerting.js", () => ({ sendAlert: mocks.sendAlert }));
vi.mock("../services/ollama-client.js", () => ({
  OLLAMA_MODEL: "test-model",
  callOllamaChat: vi.fn(async () => ({ content: JSON.stringify({ html: "<p>plan</p>", markdown: "plan" }) })),
}));

// eslint-disable-next-line import/first
import { logger } from "../middleware/logger.js";
// eslint-disable-next-line import/first
import { runScheduledScans } from "../services/creditscore-crons.js";
// eslint-disable-next-line import/first
import { runFixPriorityDigest } from "../services/creditscore-report-agent.js";
// eslint-disable-next-line import/first
import { creditscoreSageStrategist } from "../services/creditscore-sage-strategist.js";

let testDb: NoPgvectorTestDatabase;

beforeAll(async () => {
  testDb = await startNoPgvectorTestDatabase("cs-delivery-alert-");
}, 120_000);

afterAll(async () => {
  await testDb?.cleanup();
});

const DAY = 24 * 60 * 60_000;

const stored = {
  url: "https://acme.test/",
  score: 58,
  breakdown: { technical: { score: 9, max: 15, issues: [] } },
  competitors: [],
  recommendations: [{ priority: "high", title: "Add JSON-LD", impact: "x" }],
  pagesScraped: 1,
  rawData: [{ url: "https://acme.test/", markdown: "x".repeat(400), metadata: {} }],
};

beforeEach(async () => {
  vi.clearAllMocks();
  mocks.sendEmail.mockImplementation(async () => "brevo-1");
  mocks.runAudit.mockImplementation(async (url: string, emit: (ev: unknown) => void) => {
    emit({ type: "complete", result: { ...stored, url } });
  });
  // What the real sendAlert leaves behind, without its mail or cooldown.
  mocks.sendAlert.mockImplementation(async (...args: unknown[]) => {
    const [type, subject, body] = args as [string, string, string];
    await testDb.db.insert(alertEvents).values({ type, severity: "critical", subject, body });
  });
  await testDb.db.delete(alertEvents);
  await testDb.db.delete(creditscoreStrategyDocs);
  await testDb.db.delete(creditscoreReports);
  await testDb.db.delete(creditscoreSubscriptions);
});

// A welcomed monthly (or Pro) customer whose last complete report is due again.
async function subscriber(slug = "starter_monthly", previousScore = stored.score) {
  const [plan] = await testDb.db.select().from(creditscorePlans).where(eq(creditscorePlans.slug, slug));
  const [sub] = await testDb.db
    .insert(creditscoreSubscriptions)
    .values({
      email: "buyer@acme.test",
      domain: "acme.test",
      planId: plan!.id,
      tier: plan!.tier,
      status: "active",
      firstReportEmailedAt: new Date(Date.now() - 31 * DAY),
    })
    .returning();
  await testDb.db.insert(creditscoreReports).values({
    subscriptionId: sub!.id,
    domain: "acme.test",
    status: "complete",
    score: previousScore,
    resultJson: stored,
    createdAt: new Date(Date.now() - 31 * DAY),
  });
  return sub!.id;
}

const kinds = () => mocks.sendEmail.mock.calls.map((c) => (c[0] as { kind: string }).kind);

// Alerts are fire-and-forget, so give one time to land before counting.
async function alerts() {
  await new Promise((r) => setTimeout(r, 50));
  return mocks.sendAlert.mock.calls as unknown as Array<[string, string, string, { cooldownKey: string }]>;
}

describe.each([
  ["monthly_report", () => subscriber(), () => runScheduledScans(testDb.db)],
  ["score_drop_alert", () => subscriber("starter_monthly", 90), () => runScheduledScans(testDb.db)],
  ["fix_priority_monthly", () => subscriber(), () => runFixPriorityDigest(testDb.db)],
])("%s", (kind, arrange, run) => {
  it("alerts once when the send is not confirmed", async () => {
    mocks.sendEmail.mockImplementation(async () => null);
    const id = await arrange();
    await run();
    expect(kinds()).toEqual([kind]);
    const raised = await alerts();
    expect(raised).toHaveLength(1);
    const [type, subject, body, opts] = raised[0]!;
    expect(type).toBe("creditscore_report_failed");
    expect(subject).toBe("Site Score email not confirmed as sent: acme.test");
    expect(body).toContain(`The ${kind} email was not confirmed as sent`);
    expect(body).toContain(`Subscription: ${id}`);
    expect(body).not.toContain("buyer@acme.test");
    expect(opts.cooldownKey).toBe(`creditscore_report_failed:${kind}:${id}`);
  });

  it("stays quiet when the send is confirmed", async () => {
    await arrange();
    await run();
    expect(kinds()).toEqual([kind]);
    expect(await alerts()).toEqual([]);
  });
});

describe("the fix digest's sent count", () => {
  it.each([
    ["an unconfirmed send", null, 0],
    ["a confirmed send", "brevo-1", 1],
  ])("after %s", async (_name, messageId, sent) => {
    mocks.sendEmail.mockImplementation(async () => messageId);
    await subscriber();
    const info = vi.spyOn(logger, "info");
    await runFixPriorityDigest(testDb.db);
    expect(info).toHaveBeenCalledWith(
      { sent, skipped: 0, considered: 1 },
      "creditscore:fix-priority-digest — cycle complete",
    );
    info.mockRestore();
  });
});

describe("a scheduled scan that fails", () => {
  it("alerts with the error name only", async () => {
    mocks.runAudit.mockRejectedValue(new TypeError("secret detail"));
    const id = await subscriber();
    await runScheduledScans(testDb.db);
    const raised = await alerts();
    expect(raised).toHaveLength(1);
    expect(raised[0]![0]).toBe("creditscore_report_failed");
    expect(raised[0]![2]).toContain("The scheduled scan failed (TypeError; see server logs).");
    expect(raised[0]![2]).toContain(`Subscription: ${id}`);
    expect(raised[0]![2]).not.toContain("secret detail");
  });

  it("alerts once a day, not on every cycle", async () => {
    mocks.runAudit.mockRejectedValue(new TypeError("secret detail"));
    await subscriber();
    await runScheduledScans(testDb.db);
    expect(await alerts()).toHaveLength(1);
    await runScheduledScans(testDb.db);
    expect(await alerts()).toHaveLength(1);
    await testDb.db.update(alertEvents).set({ createdAt: new Date(Date.now() - 25 * 60 * 60_000) });
    await runScheduledScans(testDb.db);
    expect(await alerts()).toHaveLength(2);
  });
});

describe("the Sage weekly digest", () => {
  async function runSage() {
    const id = await subscriber("pro_monthly");
    const outcome = await creditscoreSageStrategist(testDb.db).generateForSubscription(id);
    expect(outcome).toEqual({ generated: true });
    const [doc] = await testDb.db.select().from(creditscoreStrategyDocs);
    return { id, doc: doc! };
  }

  it("stays a draft and alerts when the send is not confirmed", async () => {
    mocks.sendEmail.mockImplementation(async () => null);
    const { id, doc } = await runSage();
    expect(doc.status).toBe("draft");
    expect(doc.deliveredAt).toBeNull();
    const raised = await alerts();
    expect(raised).toHaveLength(1);
    expect(raised[0]![3].cooldownKey).toBe(`creditscore_report_failed:sage_weekly_digest:${id}`);
  });

  it("is delivered once the send is confirmed", async () => {
    const { doc } = await runSage();
    expect(doc.status).toBe("delivered");
    expect(await alerts()).toEqual([]);
  });
});
