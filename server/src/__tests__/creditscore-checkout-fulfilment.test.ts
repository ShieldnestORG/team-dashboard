import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { creditscorePlans, creditscoreReports, creditscoreSubscriptions } from "@paperclipai/db";
import {
  startNoPgvectorTestDatabase,
  type NoPgvectorTestDatabase,
} from "./helpers/embedded-postgres-no-pgvector.js";

// What a paid Site Score checkout does (2026-12-22 audit). Real Postgres,
// Stripe / crawler / mail / alerts stubbed.

const mocks = vi.hoisted(() => ({
  stripeRequest: vi.fn(async () => ({ id: "cs_new", url: "https://checkout.stripe.test/c/cs" })),
  runAudit: vi.fn(),
  sendEmail: vi.fn(async () => "brevo-1" as string | null),
  sendAlert: vi.fn(async () => {}),
}));

vi.mock("../services/stripe-client.js", () => ({
  stripeRequest: mocks.stripeRequest,
  verifyStripeSignature: () => true,
}));
vi.mock("../routes/audit.js", () => ({ runAudit: mocks.runAudit }));
vi.mock("../services/creditscore-email-callback.js", () => ({ sendCreditscoreEmail: mocks.sendEmail }));
vi.mock("../services/customer-account-linker.js", () => ({ linkStripeCustomerToAccount: vi.fn() }));
vi.mock("../services/alerting.js", () => ({ sendAlert: mocks.sendAlert }));

// eslint-disable-next-line import/first
import { creditscoreService } from "../services/creditscore.js";

let testDb: NoPgvectorTestDatabase;

beforeAll(async () => {
  testDb = await startNoPgvectorTestDatabase("cs-fulfil-");
}, 120_000);

afterAll(async () => {
  await testDb?.cleanup();
});

function auditSucceeds(markdown = "x".repeat(400)) {
  mocks.runAudit.mockImplementation(async (url: string, emit: (ev: unknown) => void) => {
    emit({
      type: "complete",
      result: {
        url,
        score: 61,
        breakdown: {},
        competitors: [],
        recommendations: [],
        pagesScraped: 1,
        rawData: [{ url, markdown, metadata: {} }],
      },
    });
  });
}

beforeEach(async () => {
  vi.clearAllMocks();
  process.env.STRIPE_WEBHOOK_SECRET_CREDITSCORE = "whsec_test";
  auditSucceeds();
  await testDb.db.delete(creditscoreReports);
  await testDb.db.delete(creditscoreSubscriptions);
});

async function pendingRow(sessionId: string, email: string | null = null, planSlug = "report_onetime") {
  const [plan] = await testDb.db.select().from(creditscorePlans).where(eq(creditscorePlans.slug, planSlug));
  await testDb.db.insert(creditscoreSubscriptions).values({
    email,
    domain: "acme.test",
    planId: plan!.id,
    tier: plan!.tier,
    stripeCheckoutSessionId: sessionId,
    status: "pending",
  });
}

async function rowFor(sessionId: string) {
  const [row] = await testDb.db
    .select()
    .from(creditscoreSubscriptions)
    .where(eq(creditscoreSubscriptions.stripeCheckoutSessionId, sessionId));
  return row!;
}

function deliver(
  sessionId: string,
  extra: Record<string, unknown> = {},
  type = "checkout.session.completed",
) {
  const event = {
    type,
    data: {
      object: {
        id: sessionId,
        payment_status: "paid",
        payment_intent: "pi_1",
        customer_details: { email: "Buyer@Acme.test" },
        metadata: {
          product: "creditscore",
          billing_interval: "one_time",
          url: "https://acme.test/",
          domain: "acme.test",
          tier: "report",
        },
        ...extra,
      },
    },
  };
  return creditscoreService(testDb.db).handleWebhook(Buffer.from(JSON.stringify(event)), "sig");
}

// Fulfilment is fire-and-forget after the webhook answers.
const settle = () => new Promise((r) => setTimeout(r, 300));

describe("fulfil only once, and only when the money is there (SS-11)", () => {
  it("does not fulfil a checkout that is still unpaid", async () => {
    await pendingRow("cs_unpaid", "buyer@acme.test");
    await deliver("cs_unpaid", { payment_status: "unpaid" });
    await settle();
    expect((await rowFor("cs_unpaid")).status).toBe("pending");
    expect(mocks.runAudit).not.toHaveBeenCalled();
    expect(mocks.sendEmail).not.toHaveBeenCalled();
  });

  it("fulfils it when the bank payment later succeeds", async () => {
    await pendingRow("cs_ach", "buyer@acme.test");
    await deliver("cs_ach", { payment_status: "unpaid" });
    await deliver("cs_ach", {}, "checkout.session.async_payment_succeeded");
    await vi.waitFor(() => expect(mocks.sendEmail).toHaveBeenCalledTimes(1), { timeout: 5_000 });
    expect((await rowFor("cs_ach")).status).toBe("fulfilled");
  });

  it("fulfils a checkout a 100% promo code made free", async () => {
    await pendingRow("cs_free", "buyer@acme.test");
    await deliver("cs_free", { payment_status: "no_payment_required" });
    await vi.waitFor(() => expect(mocks.sendEmail).toHaveBeenCalledTimes(1), { timeout: 5_000 });
  });

  it("does not regenerate or resend when Stripe redelivers the event", async () => {
    await pendingRow("cs_twice", "buyer@acme.test");
    await deliver("cs_twice");
    await vi.waitFor(() => expect(mocks.sendEmail).toHaveBeenCalledTimes(1), { timeout: 5_000 });
    await deliver("cs_twice");
    await settle();
    expect(mocks.runAudit).toHaveBeenCalledTimes(1);
    expect(mocks.sendEmail).toHaveBeenCalledTimes(1);
  });
});

describe("the buyer's address reaches the row and the report (SS-1)", () => {
  async function sentTo() {
    await vi.waitFor(() => expect(mocks.sendEmail).toHaveBeenCalledTimes(1), { timeout: 5_000 });
    return (mocks.sendEmail.mock.calls[0] as unknown as [{ to: string; kind: string }])[0];
  }

  it("saves the address Stripe collected and sends the report to it", async () => {
    await pendingRow("cs_noemail");
    await deliver("cs_noemail");
    expect(await sentTo()).toMatchObject({ to: "buyer@acme.test", kind: "one_time_report" });
    expect((await rowFor("cs_noemail")).email).toBe("buyer@acme.test");
    const reports = await testDb.db.select().from(creditscoreReports);
    expect(reports.map((r) => r.email)).toEqual(["buyer@acme.test"]);
  });

  it("falls back to customer_email", async () => {
    await pendingRow("cs_ce");
    await deliver("cs_ce", { customer_details: null, customer_email: "Second@Acme.test" });
    expect((await sentTo()).to).toBe("second@acme.test");
    expect((await rowFor("cs_ce")).email).toBe("second@acme.test");
  });

  it("keeps the address already on the row", async () => {
    await pendingRow("cs_keep", "typed@acme.test");
    await deliver("cs_keep");
    expect((await sentTo()).to).toBe("typed@acme.test");
    expect((await rowFor("cs_keep")).email).toBe("typed@acme.test");
  });

  it("keeps the address of a not-yet-paid buyer too", async () => {
    await pendingRow("cs_wait");
    await deliver("cs_wait", { payment_status: "unpaid" });
    expect(await rowFor("cs_wait")).toMatchObject({ email: "buyer@acme.test", status: "pending" });
  });

  it("stores no address, not an empty one, when checkout is sent a blank email", async () => {
    await creditscoreService(testDb.db).createCheckout({
      tier: "report_onetime",
      url: "https://acme.test",
      email: "",
    });
    expect((await rowFor("cs_new")).email).toBeNull();
    await deliver("cs_new");
    expect((await sentTo()).to).toBe("buyer@acme.test");
  });
});
