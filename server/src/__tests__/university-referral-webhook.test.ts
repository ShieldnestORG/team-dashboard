// ---------------------------------------------------------------------------
// Coherent Ones University — referral WEBHOOK wiring integration test.
//
// Proves the dispatch wiring in routes/university-checkout.ts end-to-end through
// the REAL signed webhook on a REAL embedded Postgres:
//   - checkout.session.completed runs attribution BEFORE the member upsert, so a
//     legitimate new referred member is attributed (NOT blocked as an existing
//     member) and the member/subscription rows are still created.
//   - invoice.paid (the new handler) accrues the referrer's $10 credit.
//   - charge.refunded: all of the newest payment given back takes the credit
//     back and ends the membership; an older payment takes only its own credit
//     back; part of a payment changes nothing.
//   - signature verification is REAL (a tampered signature is rejected 400).
//   - a replayed invoice.paid does not double-credit.
//
// The outbound Stripe calls are mocked.
// Skips cleanly (NO fake pass) if embedded Postgres is unavailable.
// ---------------------------------------------------------------------------

import { createHmac } from "node:crypto";
import express from "express";
import request from "supertest";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { sql } from "drizzle-orm";

const stripeRequestMock = vi.hoisted(() =>
  vi.fn(async (_method: string, _path: string, ..._rest: unknown[]): Promise<unknown> => ({
    id: "cbtxn_test",
  })),
);
vi.mock("../services/stripe-client.js", async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    stripeRequest: stripeRequestMock,
    universityStripeKey: () => "sk_test_university",
  };
});
vi.mock("../services/creditscore-email-callback.js", () => ({
  sendCreditscoreEmail: vi.fn(async () => undefined),
}));

import {
  createDb,
  customerAccounts,
  universityMembers,
  universitySubscriptions,
  universityReferralCodes,
  universityReferrals,
  universityCreditLedger,
  companies,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { startNoPgvectorTestDatabase } from "./helpers/embedded-postgres-no-pgvector.js";
import { universityWebhookRouter } from "../routes/university-checkout.js";
import { getOrCreateReferralCode, REFERRAL_REWARD_CENTS } from "../services/university-referrals.js";
import { useLocalServer } from "./helpers/supertest-server.js";

const COMPANY_ID = "8365d8c2-ea73-4c04-af78-a7db3ee7ecd4";
const WEBHOOK_SECRET = "whsec_test_university";

const REFERRER_EMAIL = "ref-owner@test.dev";
const REFERRED_EMAIL = "ref-friend@test.dev";
const REFERRED_SUB = "sub_referred_wh";
const REFERRED_CUSTOMER = "cus_referred_wh";

function signStripePayload(rawBody: string, secret: string): string {
  const t = Math.floor(Date.now() / 1000);
  const v1 = createHmac("sha256", secret).update(`${t}.${rawBody}`).digest("hex");
  return `t=${t},v1=${v1}`;
}

async function postSignedWebhook(
  app: express.Express,
  event: unknown,
  { secret = WEBHOOK_SECRET }: { secret?: string } = {},
) {
  const rawBody = JSON.stringify(event);
  return request(local.via(app))
    .post("/api/university/webhook")
    .set("Content-Type", "application/json")
    .set("stripe-signature", signStripePayload(rawBody, secret))
    .send(rawBody);
}

function checkoutEvent(code: string): unknown {
  return {
    id: "evt_checkout_referred",
    type: "checkout.session.completed",
    data: {
      object: {
        id: "cs_referred_wh",
        object: "checkout_session",
        customer: REFERRED_CUSTOMER,
        customer_email: REFERRED_EMAIL,
        customer_details: { email: REFERRED_EMAIL },
        subscription: REFERRED_SUB,
        client_reference_id: code,
        metadata: {
          product: "university",
          plan: "university_monthly",
          customerEmail: REFERRED_EMAIL,
          displayName: "Ref Friend",
          referral_code: code,
        },
      },
    },
  };
}

function invoicePaidEvent(): unknown {
  return {
    id: "evt_invoice_paid",
    type: "invoice.paid",
    data: {
      object: {
        id: "in_wh_1",
        object: "invoice",
        subscription: REFERRED_SUB,
        customer: REFERRED_CUSTOMER,
        customer_email: REFERRED_EMAIL,
        amount_paid: 5000,
        billing_reason: "subscription_cycle",
      },
    },
  };
}

// An out-of-order voice add-on invoice.paid: it carries the SAME subscription id
// as the referred membership (so a pending referral exists for it) and NO
// university_voice_addons row has been written yet — but its LINE ITEMS bill the
// $10 "1hr" add-on price. The line-item check must identify it as an add-on and
// skip the referral engine regardless of the (missing) DB row. The price id
// mirrors VOICE_ADDON_TIERS["1hr"] in services/university-stripe-handler.ts.
const VOICE_ADDON_1HR_PRICE_ID = "price_1TseAAI4ork6rI44c6yhHEkn";

function addonInvoicePaidEvent(): unknown {
  return {
    id: "evt_invoice_paid_addon",
    type: "invoice.paid",
    data: {
      object: {
        id: "in_wh_addon_1",
        object: "invoice",
        subscription: REFERRED_SUB,
        customer: REFERRED_CUSTOMER,
        customer_email: REFERRED_EMAIL,
        amount_paid: 1000,
        billing_reason: "subscription_cycle",
        lines: {
          data: [{ price: { id: VOICE_ADDON_1HR_PRICE_ID } }],
        },
      },
    },
  };
}

// The shape Stripe sends today: a charge no longer names its invoice.
function chargeRefundedEvent(overrides: Record<string, unknown> = {}): unknown {
  return {
    id: "evt_charge_refunded",
    type: "charge.refunded",
    data: {
      object: {
        id: "ch_wh_refund",
        object: "charge",
        customer: REFERRED_CUSTOMER,
        payment_intent: "pi_wh_1",
        amount: 5000,
        amount_refunded: 5000,
        refunded: true,
        ...overrides,
      },
    },
  };
}

function subscriptionDeletedEvent(): unknown {
  return {
    id: "evt_sub_deleted",
    type: "customer.subscription.deleted",
    data: { object: { id: REFERRED_SUB, object: "subscription", status: "canceled" } },
  };
}

/** Stripe's side of a refund. Ending the subscription changes its live status. */
function stripeForRefund({
  subscription = REFERRED_SUB,
  status = "active",
  newerPaid = [] as Array<{ id: string; amount_paid: number }>,
} = {}) {
  stripeRequestMock.mockImplementation(async (method: string, path: string) => {
    if (method === "DELETE") {
      if (status === "canceled") throw new Error(`Stripe DELETE ${path} failed: No such subscription`);
      status = "canceled";
      return { id: subscription, status };
    }
    if (path.startsWith("/invoice_payments?")) return { data: [{ invoice: "in_wh_1" }] };
    if (path === "/invoices/in_wh_1") {
      return {
        id: "in_wh_1",
        created: 1_800_000_000,
        parent: { subscription_details: { subscription } },
      };
    }
    if (path.startsWith("/invoices?")) return { data: newerPaid };
    if (path === `/subscriptions/${subscription}`) return { id: subscription, status };
    return { id: "cbtxn_test" };
  });
}

/** The subscriptions we asked Stripe to end. */
const ended = () =>
  stripeRequestMock.mock.calls
    .filter(([method]) => method === "DELETE")
    .map(([, path, , key]) => [path, key]);

const support = await getEmbeddedPostgresTestSupport();
const pgvectorOnlyBlocker =
  !support.supported && /pgvector|vector/i.test(support.reason ?? "");
const dbMode: "fullChain" | "noPgvector" | "skip" = support.supported
  ? "fullChain"
  : pgvectorOnlyBlocker
    ? "noPgvector"
    : "skip";
const describeDb = dbMode === "skip" ? describe.skip : describe;

if (dbMode === "skip") {
  console.warn(
    `Skipping university referral webhook test (embedded Postgres unavailable): ${
      support.reason ?? "unsupported"
    }`,
  );
}

const local = useLocalServer();

describeDb("university referral webhook wiring (integration)", () => {
  let db!: ReturnType<typeof createDb>;
  let cleanup: (() => Promise<void>) | null = null;
  let app!: express.Express;

  beforeAll(async () => {
    process.env.STRIPE_WEBHOOK_SECRET_UNIVERSITY = WEBHOOK_SECRET;
    process.env.TEAM_DASHBOARD_COMPANY_ID = COMPANY_ID;

    if (dbMode === "fullChain") {
      const tempDb = await startEmbeddedPostgresTestDatabase(
        "university-referral-webhook-",
      );
      db = createDb(tempDb.connectionString);
      cleanup = tempDb.cleanup;
    } else {
      const tempDb = await startNoPgvectorTestDatabase(
        "university-referral-webhook-novec-",
      );
      db = tempDb.db;
      cleanup = tempDb.cleanup;
    }

    await db
      .insert(companies)
      .values({ id: COMPANY_ID, name: "Coherence Daddy" })
      .onConflictDoNothing();

    app = express();
    app.use("/api/university", universityWebhookRouter(db));
    app.use(express.json());
  }, 60_000);

  afterEach(async () => {
    stripeRequestMock.mockReset();
    stripeRequestMock.mockImplementation(async () => ({ id: "cbtxn_test" }));
    await db.delete(universityCreditLedger);
    await db.delete(universityReferrals);
    await db.delete(universityReferralCodes);
    await db.delete(universitySubscriptions);
    await db.delete(universityMembers);
    await db.delete(customerAccounts);
  });

  afterAll(async () => {
    await cleanup?.();
  });

  async function seedActiveReferrer(): Promise<string> {
    await db.insert(universityMembers).values({
      email: REFERRER_EMAIL,
      status: "active",
      plan: "university_monthly",
      joinedAt: new Date(),
    });
    await db.insert(universitySubscriptions).values({
      email: REFERRER_EMAIL,
      status: "active",
      plan: "university_monthly",
      stripeCustomerId: "cus_ref_owner",
      stripeSubscriptionId: "sub_ref_owner",
    });
    const { code } = await getOrCreateReferralCode(db, {
      email: REFERRER_EMAIL,
      accountId: null,
    });
    return code;
  }

  async function balanceFor(email: string): Promise<number> {
    const rows = await db
      .select({ amount: universityCreditLedger.amountCents })
      .from(universityCreditLedger)
      .where(sql`LOWER(email) = ${email}`);
    return rows.reduce((s, r) => s + r.amount, 0);
  }

  it("signed checkout attributes a NEW referred member (not blocked) AND still creates the member", async () => {
    const code = await seedActiveReferrer();

    const res = await postSignedWebhook(app, checkoutEvent(code));
    expect(res.status).toBe(200);

    // Attribution recorded as pending (NOT self_referral_blocked) — proves
    // attribution ran before the member upsert.
    const refs = await db
      .select()
      .from(universityReferrals)
      .where(sql`LOWER(referred_email) = ${REFERRED_EMAIL}`);
    expect(refs).toHaveLength(1);
    expect(refs[0].status).toBe("pending");
    expect(refs[0].referrerEmail).toBe(REFERRER_EMAIL);

    // The referred member row was still created by handleUniversityCheckout.
    const members = await db
      .select()
      .from(universityMembers)
      .where(sql`LOWER(email) = ${REFERRED_EMAIL}`);
    expect(members).toHaveLength(1);
    expect(members[0].status).toBe("active");

    // No credit at signup.
    expect(await balanceFor(REFERRER_EMAIL)).toBe(0);
  });

  it("signed invoice.paid accrues the referrer credit; replay does not double-credit", async () => {
    const code = await seedActiveReferrer();
    await postSignedWebhook(app, checkoutEvent(code));

    const paid = await postSignedWebhook(app, invoicePaidEvent());
    expect(paid.status).toBe(200);
    expect(paid.body).toEqual({ received: true, type: "invoice.paid" });
    expect(await balanceFor(REFERRER_EMAIL)).toBe(REFERRAL_REWARD_CENTS);

    // Replay — Stripe re-delivers. No double credit.
    await postSignedWebhook(app, invoicePaidEvent());
    expect(await balanceFor(REFERRER_EMAIL)).toBe(REFERRAL_REWARD_CENTS);
  });

  it("out-of-order add-on invoice.paid (line items say add-on, no add-on row yet) does NOT accrue referral credit", async () => {
    const code = await seedActiveReferrer();
    // Membership checkout creates a PENDING referral on REFERRED_SUB — so a plain
    // membership invoice.paid on that sub WOULD earn the referrer (see the test
    // above). No university_voice_addons row exists yet: the add-on's
    // checkout.session.completed hasn't been processed (events raced).
    await postSignedWebhook(app, checkoutEvent(code));

    // The ONLY add-on signal is the invoice's own line items.
    const paid = await postSignedWebhook(app, addonInvoicePaidEvent());
    expect(paid.status).toBe(200);

    // Referral engine skipped → the referrer earned nothing, and the referral
    // stays pending (never converted against the add-on invoice).
    expect(await balanceFor(REFERRER_EMAIL)).toBe(0);
    const refs = await db
      .select()
      .from(universityReferrals)
      .where(sql`LOWER(referred_email) = ${REFERRED_EMAIL}`);
    expect(refs).toHaveLength(1);
    expect(refs[0].status).toBe("pending");
  });

  describe("charge.refunded", () => {
    /** A friend who joined through a referral and has paid once. */
    async function seedPaidFriend() {
      const code = await seedActiveReferrer();
      await postSignedWebhook(app, checkoutEvent(code));
      await postSignedWebhook(app, invoicePaidEvent());
      expect(await balanceFor(REFERRER_EMAIL)).toBe(REFERRAL_REWARD_CENTS);
      stripeRequestMock.mockClear();
    }

    async function friendStatus() {
      const [member] = await db
        .select({ status: universityMembers.status })
        .from(universityMembers)
        .where(sql`LOWER(email) = ${REFERRED_EMAIL}`);
      return member.status;
    }

    it("all of the newest payment given back: the credit goes back and the membership ends", async () => {
      await seedPaidFriend();
      // A newer invoice that took no money is not a payment.
      stripeForRefund({ newerPaid: [{ id: "in_wh_zero", amount_paid: 0 }] });

      const refunded = await postSignedWebhook(app, chargeRefundedEvent());
      expect(refunded.status).toBe(200);
      expect(refunded.body).toEqual({ received: true, type: "charge.refunded" });
      expect(await balanceFor(REFERRER_EMAIL)).toBe(0);
      expect(ended()).toEqual([[`/subscriptions/${REFERRED_SUB}`, "sk_test_university"]]);

      // Stripe reports the end, and that closes the membership.
      await postSignedWebhook(app, subscriptionDeletedEvent());
      expect(await friendStatus()).toBe("cancelled");
    });

    it("the same refund delivered twice acts once", async () => {
      await seedPaidFriend();
      stripeForRefund();
      await postSignedWebhook(app, chargeRefundedEvent());
      const again = await postSignedWebhook(app, chargeRefundedEvent());
      expect(again.status).toBe(200);
      expect(await balanceFor(REFERRER_EMAIL)).toBe(0);
      expect(ended()).toHaveLength(1);
    });

    it("part of the payment given back changes nothing", async () => {
      await seedPaidFriend();
      stripeForRefund();
      const res = await postSignedWebhook(
        app,
        chargeRefundedEvent({ amount_refunded: 2000, refunded: false }),
      );
      expect(res.status).toBe(200);
      expect(await balanceFor(REFERRER_EMAIL)).toBe(REFERRAL_REWARD_CENTS);
      expect(stripeRequestMock).not.toHaveBeenCalled();
      expect(await friendStatus()).toBe("active");
    });

    it("an older payment given back takes its own credit back and ends nothing", async () => {
      await seedPaidFriend();
      stripeForRefund({ newerPaid: [{ id: "in_wh_2", amount_paid: 5000 }] });
      const res = await postSignedWebhook(app, chargeRefundedEvent());
      expect(res.status).toBe(200);
      expect(await balanceFor(REFERRER_EMAIL)).toBe(0);
      expect(ended()).toHaveLength(0);
      expect(await friendStatus()).toBe("active");
    });

    it("a refund of something else the member bought leaves the membership alone", async () => {
      await seedPaidFriend();
      stripeForRefund({ subscription: "sub_voice_addon" });
      const res = await postSignedWebhook(app, chargeRefundedEvent());
      expect(res.status).toBe(200);
      expect(await balanceFor(REFERRER_EMAIL)).toBe(REFERRAL_REWARD_CENTS);
      expect(ended()).toHaveLength(0);
    });

    it("a refund for somebody who is no member asks Stripe nothing", async () => {
      await seedPaidFriend();
      stripeForRefund();
      const res = await postSignedWebhook(app, chargeRefundedEvent({ customer: "cus_other_product" }));
      expect(res.status).toBe(200);
      expect(stripeRequestMock).not.toHaveBeenCalled();
    });

    it("refunded and ended in one step at Stripe: the credit still goes back", async () => {
      await seedPaidFriend();
      stripeForRefund({ status: "canceled" });
      // Either message can arrive first.
      const before = await postSignedWebhook(app, chargeRefundedEvent());
      expect(before.status).toBe(200);
      expect(await balanceFor(REFERRER_EMAIL)).toBe(0);
      expect(ended()).toHaveLength(0);

      await db.delete(universityCreditLedger).where(sql`kind = 'referral_reversed'`);
      await postSignedWebhook(app, subscriptionDeletedEvent());
      const after = await postSignedWebhook(app, chargeRefundedEvent());
      expect(after.status).toBe(200);
      expect(await balanceFor(REFERRER_EMAIL)).toBe(0);
      expect(ended()).toHaveLength(0);
    });

    it("when Stripe cannot be asked it answers 500, so that Stripe delivers the refund again", async () => {
      await seedPaidFriend();
      stripeRequestMock.mockRejectedValue(new Error("Stripe is down"));
      const res = await postSignedWebhook(app, chargeRefundedEvent());
      expect(res.status).toBe(500);

      stripeForRefund();
      const again = await postSignedWebhook(app, chargeRefundedEvent());
      expect(again.status).toBe(200);
      expect(await balanceFor(REFERRER_EMAIL)).toBe(0);
      expect(ended()).toHaveLength(1);
    });
  });

  it("rejects a tampered signature with 400 (real verification, nothing written)", async () => {
    const code = await seedActiveReferrer();
    const rawBody = JSON.stringify(checkoutEvent(code));
    const res = await request(local.via(app))
      .post("/api/university/webhook")
      .set("Content-Type", "application/json")
      .set("stripe-signature", signStripePayload(rawBody, "whsec_wrong"))
      .send(rawBody);
    expect(res.status).toBe(400);
    const refs = await db.select().from(universityReferrals);
    expect(refs).toHaveLength(0);
  });
});
