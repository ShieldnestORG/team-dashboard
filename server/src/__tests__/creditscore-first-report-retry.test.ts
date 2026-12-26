import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq, sql } from "drizzle-orm";
import {
  alertEvents,
  creditscorePlans,
  creditscoreReports,
  creditscoreSubscriptions,
} from "@paperclipai/db";
import {
  startNoPgvectorTestDatabase,
  type NoPgvectorTestDatabase,
} from "./helpers/embedded-postgres-no-pgvector.js";

// A buyer's first report email survives a restart or a failed send: it goes
// once, from the stored report. Real Postgres; Stripe / crawler / mail stubbed.

const mocks = vi.hoisted(() => ({
  runAudit: vi.fn(),
  sendEmail: vi.fn(async (_args: unknown) => "brevo-1" as string | null),
  stripeRequest: vi.fn(async (_method: string, _path: string) => ({}) as unknown),
  sendAlert: vi.fn(),
}));

vi.mock("../services/stripe-client.js", () => ({
  stripeRequest: mocks.stripeRequest,
  verifyStripeSignature: () => true,
}));
vi.mock("../routes/audit.js", () => ({ runAudit: mocks.runAudit, scoreCompetitors: vi.fn() }));
vi.mock("../services/creditscore-email-callback.js", () => ({ sendCreditscoreEmail: mocks.sendEmail }));
vi.mock("../services/customer-account-linker.js", () => ({ linkStripeCustomerToAccount: vi.fn() }));
vi.mock("../services/alerting.js", () => ({ sendAlert: mocks.sendAlert }));

// eslint-disable-next-line import/first
import { creditscoreService } from "../services/creditscore.js";
// eslint-disable-next-line import/first
import { runScheduledScans, startCreditscoreCrons } from "../services/creditscore-crons.js";

let testDb: NoPgvectorTestDatabase;

beforeAll(async () => {
  testDb = await startNoPgvectorTestDatabase("cs-retry-");
}, 120_000);

afterAll(async () => {
  await testDb?.cleanup();
});

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const ago = (ms: number) => new Date(Date.now() - ms);

const stored = {
  url: "https://acme.test/",
  score: 58,
  breakdown: { technical: { score: 9, max: 15, issues: [] } },
  competitors: [
    { domain: "rival-one.com", score: 72 },
    { domain: "rival-two.io", score: null },
  ],
  recommendations: [{ priority: "high", title: "Add JSON-LD", impact: "x" }],
  pagesScraped: 1,
  rawData: [{ url: "https://acme.test/", markdown: "x".repeat(400), metadata: {} }],
};

beforeEach(async () => {
  vi.clearAllMocks();
  mocks.sendEmail.mockImplementation(async () => "brevo-1");
  mocks.stripeRequest.mockImplementation(async () => ({ latest_charge: { refunded: false, amount_refunded: 0 } }));
  // What the real sendAlert leaves behind, without its mail or cooldown.
  mocks.sendAlert.mockImplementation(async (type: string, subject: string, body: string) => {
    await testDb.db.insert(alertEvents).values({ type, severity: "critical", subject, body });
  });
  mocks.runAudit.mockImplementation(async (url: string, emit: (ev: unknown) => void) => {
    emit({ type: "complete", result: { ...stored, url, competitors: [] } });
  });
  process.env.STRIPE_WEBHOOK_SECRET_CREDITSCORE = "whsec_test";
  await testDb.db.delete(alertEvents);
  await testDb.db.delete(creditscoreReports);
  await testDb.db.delete(creditscoreSubscriptions);
});

interface Purchase {
  plan?: string;
  status?: string;
  email?: string | null;
  emailedAt?: Date | null;
  paymentIntent?: string | null;
  // null = no report was stored at all
  reportAge?: number | null;
  reportStatus?: string;
  updatedAge?: number;
  compReason?: string;
}

async function purchase(p: Purchase = {}) {
  const [plan] = await testDb.db
    .select()
    .from(creditscorePlans)
    .where(eq(creditscorePlans.slug, p.plan ?? "report_onetime"));
  const [sub] = await testDb.db
    .insert(creditscoreSubscriptions)
    .values({
      email: p.email === undefined ? "buyer@acme.test" : p.email,
      domain: "acme.test",
      planId: plan!.id,
      tier: plan!.tier,
      status: p.status ?? "fulfilled",
      stripePaymentIntentId: p.paymentIntent === undefined ? "pi_1" : p.paymentIntent,
      firstReportEmailedAt: p.emailedAt ?? null,
      compReason: p.compReason ?? null,
      ...(p.updatedAge === undefined ? {} : { updatedAt: ago(p.updatedAge) }),
    })
    .returning();
  if (p.reportAge !== null) {
    await testDb.db.insert(creditscoreReports).values({
      subscriptionId: sub!.id,
      domain: "acme.test",
      status: p.reportStatus ?? "complete",
      score: stored.score,
      resultJson: stored,
      createdAt: ago(p.reportAge ?? 20 * MINUTE),
    });
  }
  return sub!.id;
}

const retry = () => creditscoreService(testDb.db).retryFirstReports();

async function emailedAt(subId: string) {
  const [row] = await testDb.db
    .select()
    .from(creditscoreSubscriptions)
    .where(eq(creditscoreSubscriptions.id, subId));
  return row!.firstReportEmailedAt;
}

const sent = () => mocks.sendEmail.mock.calls.map((c) => c[0] as Record<string, any>);
// Alerts are fire-and-forget, so give one time to land before counting.
const alerts = async () => {
  await new Promise((r) => setTimeout(r, 50));
  return testDb.db.select().from(alertEvents).where(eq(alertEvents.type, "creditscore_fulfilment_failed"));
};

describe("retrying a first report that never went out", () => {
  it("sends it once, from the stored report, with no new audit", async () => {
    const id = await purchase();
    await retry();
    await retry();
    expect(sent()).toEqual([
      {
        kind: "one_time_report",
        to: "buyer@acme.test",
        messageId: `first-report:${id}`,
        data: {
          url: stored.url,
          score: stored.score,
          breakdown: stored.breakdown,
          competitors: stored.competitors,
          recommendations: stored.recommendations,
          scanFrequency: "monthly",
        },
      },
    ]);
    expect(await emailedAt(id)).toBeInstanceOf(Date);
    expect(mocks.runAudit).not.toHaveBeenCalled();
  });

  it.each([
    ["is younger than the scoring window", { reportAge: 5 * MINUTE }],
    ["is older than a week", { reportAge: 8 * DAY }],
    ["was already emailed", { emailedAt: new Date() }],
    ["is unpaid", { status: "pending" }],
    ["was cancelled", { status: "canceled" }],
    ["is behind on payment", { status: "past_due" }],
    ["has only a degraded report", { reportStatus: "degraded" }],
    ["has no stored report", { reportAge: null }],
    ["has no address", { email: null }],
  ] satisfies Array<[string, Purchase]>)("sends nothing when the row %s", async (_name, p) => {
    await purchase(p);
    await retry();
    expect(sent()).toEqual([]);
  });

  it("sends nothing for a refunded charge", async () => {
    mocks.stripeRequest.mockImplementation(async () => ({ latest_charge: { refunded: true, amount_refunded: 1900 } }));
    const id = await purchase();
    await retry();
    expect(mocks.stripeRequest).toHaveBeenCalledWith("GET", "/payment_intents/pi_1?expand[]=latest_charge");
    expect(sent()).toEqual([]);
    expect(await emailedAt(id)).toBeNull();
  });

  it("does not guess when the refund check fails: nothing sent, owner told", async () => {
    mocks.stripeRequest.mockRejectedValue(new Error("Stripe GET failed"));
    await purchase();
    await retry();
    expect(sent()).toEqual([]);
    expect(await alerts()).toHaveLength(1);
  });

  it("asks Stripe nothing for a free or comped row", async () => {
    await purchase({ paymentIntent: null });
    await retry();
    expect(mocks.stripeRequest).not.toHaveBeenCalled();
    expect(sent()).toHaveLength(1);
  });

  it("sends one email when two runs overlap", async () => {
    mocks.sendEmail.mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 150));
      return "brevo-1";
    });
    await purchase();
    await Promise.all([retry(), retry()]);
    expect(sent()).toHaveLength(1);
  });

  it("keeps a failed send retryable and alerts once per day", async () => {
    mocks.sendEmail.mockImplementation(async () => null);
    const id = await purchase();
    await retry();
    expect(await alerts()).toHaveLength(1);
    await retry();
    expect(await alerts()).toHaveLength(1);
    expect(await emailedAt(id)).toBeNull();

    await testDb.db.update(alertEvents).set({ createdAt: ago(25 * 60 * MINUTE) });
    await retry();
    expect(await alerts()).toHaveLength(2);

    mocks.sendEmail.mockImplementation(async () => "brevo-2");
    await retry();
    expect(await emailedAt(id)).toBeInstanceOf(Date);
  });

  it("runs once shortly after a restart", async () => {
    await purchase();
    const timers = vi.spyOn(globalThis, "setTimeout");
    startCreditscoreCrons(testDb.db);
    const boot = timers.mock.calls.find((c) => c[1] === 16 * MINUTE);
    timers.mockRestore();
    expect(boot).toBeDefined();
    (boot![0] as () => void)();
    await vi.waitFor(() => expect(sent()).toHaveLength(1), { timeout: 5_000 });
  });
});

describe("the first delivery sets the marker", () => {
  async function buy() {
    const id = await purchase({ status: "pending", reportAge: null });
    await testDb.db
      .update(creditscoreSubscriptions)
      .set({ stripeCheckoutSessionId: "cs_1" })
      .where(eq(creditscoreSubscriptions.id, id));
    const event = {
      type: "checkout.session.completed",
      data: {
        object: {
          id: "cs_1",
          payment_status: "paid",
          metadata: { product: "creditscore", billing_interval: "one_time", url: "https://acme.test/" },
        },
      },
    };
    await creditscoreService(testDb.db).handleWebhook(Buffer.from(JSON.stringify(event)), "sig");
    await vi.waitFor(() => expect(sent()).toHaveLength(1), { timeout: 5_000 });
    return id;
  }

  it("after the storefront confirms the email", async () => {
    const id = await buy();
    await vi.waitFor(async () => expect(await emailedAt(id)).toBeInstanceOf(Date));
  });

  it("not when the send fails, and that alert counts toward the day's one", async () => {
    mocks.sendEmail.mockImplementation(async () => null);
    const id = await buy();
    await vi.waitFor(async () => expect(await alerts()).toHaveLength(1));
    expect(await emailedAt(id)).toBeNull();
    await testDb.db.update(creditscoreReports).set({ createdAt: ago(20 * MINUTE) });
    await retry();
    expect(sent()).toHaveLength(2);
    expect(await alerts()).toHaveLength(1);
  });

  it("for a comped plan too", async () => {
    const { subscriptionId } = await creditscoreService(testDb.db).compGrant({
      tier: "starter_monthly",
      url: "https://acme.test",
      email: "friend@acme.test",
      compReason: "test",
    });
    await vi.waitFor(async () => expect(await emailedAt(subscriptionId)).toBeInstanceOf(Date), { timeout: 5_000 });
  });
});

describe("the 6-hour scan", () => {
  it("delivers a stored report that was never emailed", async () => {
    const id = await purchase({ plan: "starter_monthly", status: "active", paymentIntent: null });
    await runScheduledScans(testDb.db);
    expect(sent().map((s) => s.kind)).toEqual(["welcome_starter"]);
    expect(await emailedAt(id)).toBeInstanceOf(Date);
    expect(mocks.runAudit).not.toHaveBeenCalled();
  });

  it("sends a welcome, not a monthly report, when the first audit was lost", async () => {
    const id = await purchase({ plan: "starter_monthly", status: "active", paymentIntent: null, reportAge: null });
    await runScheduledScans(testDb.db);
    await vi.waitFor(async () => expect(await emailedAt(id)).toBeInstanceOf(Date), { timeout: 5_000 });
    await testDb.db.update(creditscoreReports).set({ createdAt: ago(20 * MINUTE) });
    await retry();
    expect(sent().map((s) => s.kind)).toEqual(["welcome_starter"]);
  });

  it("keeps sending monthly reports to a customer already welcomed", async () => {
    await purchase({
      plan: "starter_monthly",
      status: "active",
      paymentIntent: null,
      emailedAt: ago(31 * DAY),
      reportAge: 31 * DAY,
    });
    await runScheduledScans(testDb.db);
    await vi.waitFor(() => expect(sent().map((s) => s.kind)).toEqual(["monthly_report"]));
  });
});

describe("a one-time report whose first audit was lost", () => {
  const scan = () => runScheduledScans(testDb.db);

  it.each([
    ["no report row", { reportAge: null }],
    ["only a pending report row", { reportStatus: "pending" }],
  ] satisfies Array<[string, Purchase]>)("alerts once, without a new audit, for %s", async (_name, p) => {
    const id = await purchase({ updatedAge: 20 * MINUTE, ...p });
    await scan();
    const raised = await alerts();
    expect(raised).toHaveLength(1);
    expect(raised[0]!.body).toContain("no report was made for this one-time purchase");
    expect(raised[0]!.body).toContain(`Subscription: ${id}`);
    await scan();
    expect(await alerts()).toHaveLength(1);
    expect(mocks.runAudit).not.toHaveBeenCalled();
    expect(sent()).toEqual([]);
  });

  it.each([
    ["younger than the scoring window", { reportAge: null, updatedAge: 5 * MINUTE }],
    ["older than a week", { reportAge: null, updatedAge: 8 * DAY }],
    ["already emailed", { reportAge: null, emailedAt: new Date() }],
    ["unpaid", { reportAge: null, status: "pending" }],
    ["comped, so nothing was paid", { reportAge: null, compReason: "test", paymentIntent: null }],
    ["holding a complete report", { emailedAt: new Date() }],
    ["holding a complete report still unmailed", {}],
    ["holding a degraded report", { reportStatus: "degraded" }],
  ] satisfies Array<[string, Purchase]>)("raises nothing for a row %s", async (_name, p) => {
    await purchase({ updatedAge: 20 * MINUTE, ...p });
    await scan();
    expect(await alerts()).toEqual([]);
  });

  it("raises nothing for a refunded charge", async () => {
    mocks.stripeRequest.mockImplementation(async () => ({ latest_charge: { refunded: true, amount_refunded: 1900 } }));
    await purchase({ reportAge: null, updatedAge: 20 * MINUTE });
    await scan();
    expect(mocks.stripeRequest).toHaveBeenCalledWith("GET", "/payment_intents/pi_1?expand[]=latest_charge");
    expect(await alerts()).toEqual([]);
  });

  it("still tells the owner when the refund check fails", async () => {
    mocks.stripeRequest.mockRejectedValue(new Error("Stripe GET failed"));
    await purchase({ reportAge: null, updatedAge: 20 * MINUTE });
    await scan();
    expect(await alerts()).toHaveLength(1);
  });

  it("raises nothing from this check for a monthly plan", async () => {
    // Its lost first audit is rescanned by the same cycle instead.
    await purchase({ plan: "starter_monthly", status: "fulfilled", reportAge: null, updatedAge: 20 * MINUTE });
    await scan();
    expect(await alerts()).toEqual([]);
  });

  it("is also checked once shortly after a restart", async () => {
    await purchase({ reportAge: null, updatedAge: 20 * MINUTE });
    const timers = vi.spyOn(globalThis, "setTimeout");
    startCreditscoreCrons(testDb.db);
    const boot = timers.mock.calls.find((c) => c[1] === 16 * MINUTE);
    timers.mockRestore();
    (boot![0] as () => void)();
    await vi.waitFor(async () => expect(await alerts()).toHaveLength(1), { timeout: 5_000 });
  });
});

describe("migration 0162", () => {
  const migration = fs.readFileSync(
    fileURLToPath(
      new URL(
        "../../../packages/db/src/migrations/0162_creditscore_first_report_emailed.sql",
        import.meta.url,
      ),
    ),
    "utf8",
  );

  it("marks existing purchases as emailed and leaves a pending one owed", async () => {
    const paid = await purchase({ status: "fulfilled" });
    const gone = await purchase({ status: "canceled" });
    const unpaid = await purchase({ status: "pending" });
    for (const statement of migration.split("--> statement-breakpoint")) {
      await testDb.db.execute(sql.raw(statement));
    }
    expect(await emailedAt(paid)).toBeInstanceOf(Date);
    expect(await emailedAt(gone)).toBeInstanceOf(Date);
    expect(await emailedAt(unpaid)).toBeNull();
  });
});
