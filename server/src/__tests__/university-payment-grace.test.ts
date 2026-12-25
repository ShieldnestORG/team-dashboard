// ---------------------------------------------------------------------------
// Coherent Ones University — a renewal that fails.
//
// The member area stays open for two weeks after the first failed payment, then
// closes until the card works. Reminders go out on day 3 and day 7, once per
// failure.
//
// Real embedded Postgres and the real portal router: the rule lives in SQL, so a
// stand-in db would prove nothing. Payment messages go through the real webhook
// dispatcher. Stripe and the mailer are stubbed.
// ---------------------------------------------------------------------------

import fs from "node:fs";
import { fileURLToPath } from "node:url";
import express from "express";
import request from "supertest";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const { mail, stripe } = vi.hoisted(() => ({
  mail: vi.fn(
    async (_envelope: { kind: string; to: string; data?: { touch?: number } }) =>
      null as string | null,
  ),
  stripe: vi.fn(async (_method: string, _path: string): Promise<unknown> => ({})),
}));
vi.mock("../services/creditscore-email-callback.js", () => ({
  sendCreditscoreEmail: mail,
}));
vi.mock("../services/brevo.js", () => ({ sendBrevoEmail: vi.fn(async () => undefined) }));
vi.mock("../services/stripe-client.js", () => ({
  stripeRequest: stripe,
  stripeConfigured: () => true,
  universityStripeKey: () => "rk_test_university",
  verifyStripeSignature: () => true,
}));

import {
  createDb,
  customerAccounts,
  universityEmailLog,
  universityMembers,
  universitySubscriptions,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { startNoPgvectorTestDatabase } from "./helpers/embedded-postgres-no-pgvector.js";
import { portalRoutes } from "../routes/portal.js";
import { universityReferralRoutes } from "../routes/university-referrals.js";
import { dispatchUniversityEvent } from "../routes/university-checkout.js";
import { errorHandler } from "../middleware/index.js";
import { issueSession, PORTAL_SESSION_COOKIE } from "../services/customer-portal.js";
import {
  runUniversityDunningD3,
  runUniversityDunningD7,
} from "../services/university-crons.js";
import { useLocalServer } from "./helpers/supertest-server.js";

const TRUSTED_ORIGIN = "https://app.test.local";
const DAY_MS = 24 * 60 * 60 * 1000;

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
    `Skipping university payment grace test (embedded Postgres unavailable): ${
      support.reason ?? "unsupported"
    }`,
  );
}

describeDb("university membership with a failed renewal (integration)", () => {
  let db!: ReturnType<typeof createDb>;
  let cleanup: (() => Promise<void>) | null = null;
  let app!: express.Express;
  const local = useLocalServer();
  let count = 0;

  beforeAll(async () => {
    process.env.PORTAL_SESSION_SECRET =
      "test-test-test-test-test-test-test-test-secret";
    process.env.PORTAL_BASE_URL = TRUSTED_ORIGIN;
    process.env.NODE_ENV = "development";
    process.env.PORTAL_COOKIE_DOMAIN = "";

    const tempDb =
      dbMode === "fullChain"
        ? await startEmbeddedPostgresTestDatabase("university-grace-")
        : await startNoPgvectorTestDatabase("university-grace-novec-");
    db = "db" in tempDb ? tempDb.db : createDb(tempDb.connectionString);
    cleanup = tempDb.cleanup;

    app = express();
    app.use(express.json());
    app.use("/api/portal", portalRoutes(db));
    app.use("/api/portal", universityReferralRoutes(db));
    app.use(errorHandler);
  }, 60_000);

  beforeEach(async () => {
    await db.delete(universityEmailLog);
    await db.delete(universitySubscriptions);
    await db.delete(universityMembers);
    mail.mockClear();
    stripe.mockReset();
    stripe.mockResolvedValue({});
  });

  afterAll(async () => {
    await cleanup?.();
  });

  const daysAgo = (days: number) => new Date(Date.now() - days * DAY_MS);

  /** A member with one subscription. `failedDaysAgo`: when the payment first failed. */
  async function member(
    status: "active" | "past_due" | "cancelled",
    failedDaysAgo?: number,
  ) {
    count += 1;
    const email = `m${count}@grace.test`;
    const subId = `sub_${count}`;
    const [account] = await db.insert(customerAccounts).values({ email }).returning();
    const [row] = await db
      .insert(universityMembers)
      .values({
        accountId: account!.id,
        email,
        status,
        joinedAt: daysAgo(100),
        pastDueSince: failedDaysAgo === undefined ? null : daysAgo(failedDaysAgo),
      })
      .returning();
    await db.insert(universitySubscriptions).values({
      memberId: row!.id,
      accountId: account!.id,
      email,
      status,
      stripeCustomerId: `cus_${count}`,
      stripeSubscriptionId: subId,
    });
    return { id: row!.id, accountId: account!.id, email, subId, customerId: `cus_${count}` };
  }
  type Member = Awaited<ReturnType<typeof member>>;

  /** A newer subscription of the same person, with its own Stripe customer. */
  const secondSubscription = async (
    m: Member,
    status: "active" | "past_due" | "cancelled",
  ) => {
    const subId = `${m.subId}_second`;
    await db.insert(universitySubscriptions).values({
      memberId: m.id,
      email: m.email,
      status,
      stripeCustomerId: `${m.customerId}_second`,
      stripeSubscriptionId: subId,
    });
    return subId;
  };

  const row = async (m: Member) =>
    (await db.select().from(universityMembers).where(eq(universityMembers.id, m.id)))[0]!;
  const setFailedDaysAgo = (m: Member, days: number) =>
    db
      .update(universityMembers)
      .set({ pastDueSince: daysAgo(days) })
      .where(eq(universityMembers.id, m.id));

  const as = (m: Member) => `${PORTAL_SESSION_COOKIE}=${issueSession(m.accountId)}`;
  const get = (m: Member, path: string) =>
    request(local.via(app)).get(`/api/portal${path}`).set("Cookie", as(m));
  const post = (m: Member, path: string, body: object = {}) =>
    request(local.via(app))
      .post(`/api/portal${path}`)
      .set("Origin", TRUSTED_ORIGIN)
      .set("Cookie", as(m))
      .send(body);

  const message = (type: string, object: Record<string, unknown>) =>
    dispatchUniversityEvent(db, { id: `evt_${type}`, type, data: { object } });
  const subscriptionIs = (subId: string, status: string) =>
    message("customer.subscription.updated", { id: subId, status });

  const stripeCalls = () => stripe.mock.calls.map(([method, path]) => `${method} ${path}`);

  const mails = () =>
    mail.mock.calls.map(([m]) =>
      m.data?.touch === undefined ? m.kind : `${m.kind}:${m.data.touch}`,
    );

  const MEMBER_PAGES = [
    "/university/community/feed",
    "/university/sessions",
    "/university/progress",
    "/university/referral",
  ];

  describe("the door", () => {
    it.each([
      [13, 200],
      [15, 403],
    ])("%i days after the payment failed, the member pages answer %i", async (days, expected) => {
      const m = await member("past_due", days);
      for (const path of MEMBER_PAGES) {
        expect([path, (await get(m, path)).status]).toEqual([path, expected]);
      }
      const write = await post(m, "/university/progress", { lessonSlug: "presence/the-leak" });
      expect(write.status).toBe(expected);
    });

    it("opens again as soon as the payment goes through", async () => {
      const m = await member("past_due", 30);
      expect((await get(m, "/university/progress")).status).toBe(403);

      await subscriptionIs(m.subId, "active");

      expect((await get(m, "/university/progress")).status).toBe(200);
      expect((await get(m, "/me")).body.entitlements).toMatchObject({
        university: { status: "active" },
        universityPaymentHold: null,
      });
      expect((await row(m)).pastDueSince).toBeNull();
    });

    it("stays open when nobody recorded when the payment failed", async () => {
      const m = await member("past_due");
      expect((await get(m, "/university/progress")).status).toBe(200);
    });

    it("/me tells the portal why the door is closed, and only then", async () => {
      const inTime = (await get(await member("past_due", 13), "/me")).body.entitlements;
      expect(inTime.university).toMatchObject({ status: "past_due" });
      expect(inTime.universityPaymentHold).toBeNull();

      const late = await member("past_due", 15);
      const closed = (await get(late, "/me")).body.entitlements;
      expect(closed.university).toBeNull();
      expect(closed.universityPaymentHold).toEqual({
        since: (await row(late)).pastDueSince!.toISOString(),
      });

      const ended = (await get(await member("cancelled", 15), "/me")).body.entitlements;
      expect(ended.university).toBeNull();
      expect(ended.universityPaymentHold).toBeNull();
    });
  });

  describe("what stays possible behind a closed door", () => {
    it("opening the card page", async () => {
      const m = await member("past_due", 15);
      stripe.mockResolvedValue({ url: "https://billing.stripe.test/p" });

      const res = await post(m, "/stripe-portal");

      expect(res.status).toBe(200);
      expect(res.body).toEqual({ url: "https://billing.stripe.test/p" });
      expect(stripe).toHaveBeenCalledWith(
        "POST",
        "/billing_portal/sessions",
        expect.objectContaining({ customer: m.customerId }),
        "rk_test_university",
      );
    });

    it.each([3, 15])(
      "cancelling %i days after the failure ends it now and stops the retries",
      async (days) => {
        const m = await member("past_due", days);
        stripe.mockResolvedValue({
          status: "past_due",
          items: { data: [{ current_period_end: 1_900_000_000 }] },
        });

        const res = await post(m, "/university/cancel", { reason: "too_expensive" });

        expect(res.status).toBe(200);
        expect(res.body.status).toBe("canceled");
        // Not the end of a period that was never paid for.
        expect(Math.abs(Date.parse(res.body.accessUntil) - Date.now())).toBeLessThan(60_000);
        expect(stripe).toHaveBeenCalledWith(
          "DELETE",
          `/subscriptions/${m.subId}`,
          undefined,
          "rk_test_university",
        );
      },
    );

    it("cancelling closes our side at once, and says goodbye once", async () => {
      const m = await member("past_due", 15);
      stripe.mockResolvedValue({ status: "past_due" });

      await post(m, "/university/cancel");

      expect((await get(m, "/me")).body.entitlements).toMatchObject({
        university: null,
        universityPaymentHold: null,
      });
      await message("customer.subscription.deleted", { id: m.subId, status: "canceled" });
      expect((await row(m)).status).toBe("cancelled");
      expect(mails()).toEqual(["university_canceled"]);
    });

    it("the card page and cancelling use the unpaid subscription, not a newer one that ended", async () => {
      const m = await member("past_due", 15);
      await secondSubscription(m, "cancelled");
      stripe.mockResolvedValue({ status: "past_due", url: "https://billing.stripe.test/p" });

      await post(m, "/stripe-portal");
      expect(stripe).toHaveBeenLastCalledWith(
        "POST",
        "/billing_portal/sessions",
        expect.objectContaining({ customer: m.customerId }),
        "rk_test_university",
      );

      stripe.mockClear();
      expect((await post(m, "/university/cancel")).body.status).toBe("canceled");
      expect(stripeCalls()).toEqual([
        `GET /subscriptions/${m.subId}`,
        `DELETE /subscriptions/${m.subId}`,
      ]);
    });

    it("cancelling ends both subscriptions of a member who has two", async () => {
      const m = await member("active");
      const failing = await secondSubscription(m, "past_due");
      stripe.mockImplementation(async (_method, path) => ({
        status: path.endsWith(failing) ? "past_due" : "active",
        items: { data: [{ current_period_end: 1_900_000_000 }] },
      }));

      const res = await post(m, "/university/cancel");

      expect(res.body).toEqual({
        status: "canceling",
        accessUntil: new Date(1_900_000_000 * 1000).toISOString(),
      });
      expect(stripeCalls()).toEqual([
        `GET /subscriptions/${failing}`,
        `DELETE /subscriptions/${failing}`,
        `GET /subscriptions/${m.subId}`,
        `POST /subscriptions/${m.subId}`,
      ]);
      // The other one is paid for, so the member stays until its end.
      expect((await row(m)).status).toBe("active");
      expect(mails()).toEqual([]);
    });

    it("cancelling a membership Stripe has already ended just closes it", async () => {
      const m = await member("past_due", 15);
      stripe.mockResolvedValue({ status: "canceled" });

      expect((await post(m, "/university/cancel")).body.status).toBe("canceled");

      expect(stripeCalls()).toEqual([`GET /subscriptions/${m.subId}`]);
      expect((await row(m)).status).toBe("cancelled");
    });

    it("cancelling with a paid-up card keeps the paid period", async () => {
      const m = await member("active");
      stripe.mockResolvedValue({
        status: "active",
        items: { data: [{ current_period_end: 1_900_000_000 }] },
      });

      const res = await post(m, "/university/cancel");

      expect(res.body).toEqual({
        status: "canceling",
        accessUntil: new Date(1_900_000_000 * 1000).toISOString(),
      });
      expect(stripeCalls()).toEqual([
        `GET /subscriptions/${m.subId}`,
        `POST /subscriptions/${m.subId}`,
      ]);
      expect((await row(m)).status).toBe("active");
    });

    it("but not pausing or reactivating, and nothing for a membership that ended", async () => {
      const closed = await member("past_due", 15);
      expect((await post(closed, "/university/pause")).status).toBe(403);
      expect((await post(closed, "/university/reactivate")).status).toBe(403);
      const ended = await member("cancelled", 15);
      expect((await post(ended, "/university/cancel")).status).toBe(403);
      expect(stripe).not.toHaveBeenCalled();
    });
  });

  describe("payment messages", () => {
    it("the first failure starts the two weeks and sends one mail; later ones change neither", async () => {
      const m = await member("active");

      await subscriptionIs(m.subId, "past_due");
      const { status, pastDueSince } = await row(m);
      expect(status).toBe("past_due");
      expect(Math.abs(pastDueSince!.getTime() - Date.now())).toBeLessThan(60_000);
      expect(mails()).toEqual(["university_past_due:1"]);

      await setFailedDaysAgo(m, 10);
      await subscriptionIs(m.subId, "past_due");
      await subscriptionIs(m.subId, "unpaid");
      expect((await row(m)).pastDueSince!.getTime()).toBeLessThan(daysAgo(9).getTime());
      expect(mails()).toEqual(["university_past_due:1"]);
    });

    it("a new failure after a good payment starts again at zero", async () => {
      const m = await member("past_due", 10);
      await subscriptionIs(m.subId, "active");
      await subscriptionIs(m.subId, "past_due");

      expect((await row(m)).pastDueSince!.getTime()).toBeGreaterThan(daysAgo(1).getTime());
      expect(mails()).toEqual(["university_past_due:1"]);
    });

    it("a member without a date gets one, and the mail, at the next failure message", async () => {
      const m = await member("past_due");
      await subscriptionIs(m.subId, "past_due");

      expect((await row(m)).pastDueSince).toBeInstanceOf(Date);
      expect(mails()).toEqual(["university_past_due:1"]);
    });

    it.each(["past_due", "active"])(
      "a late '%s' message cannot bring back a membership that ended",
      async (status) => {
        const m = await member("active");
        await message("customer.subscription.deleted", { id: m.subId, status: "canceled" });
        mail.mockClear();

        await subscriptionIs(m.subId, status);

        expect((await row(m)).status).toBe("cancelled");
        const [sub] = await db.select().from(universitySubscriptions);
        expect(sub!.status).toBe("cancelled");
        expect(mails()).toEqual([]);
      },
    );

    it.each(["past_due", "cancelled"] as const)(
      "the first purchase message, sent again, does not reopen a '%s' membership",
      async (status) => {
        const m = await member(status, 15);

        await message("checkout.session.completed", {
          id: "cs_again",
          customer: m.customerId,
          subscription: m.subId,
          payment_status: "paid",
          metadata: { product: "university", plan: "university_monthly", customerEmail: m.email },
        });

        expect((await row(m)).status).toBe(status);
        const [sub] = await db.select().from(universitySubscriptions);
        expect(sub!.status).toBe(status);
      },
    );

    it("a second subscription that is paid keeps the member in", async () => {
      const m = await member("active");
      await secondSubscription(m, "active");

      await subscriptionIs(m.subId, "past_due");

      expect(await row(m)).toMatchObject({ status: "active", pastDueSince: null });
      expect(mails()).toEqual([]);
    });
  });

  describe("reminders", () => {
    // The day-3 job first asks Stripe how each overdue subscription stands.
    beforeEach(() => stripe.mockResolvedValue({ status: "past_due" }));

    it("go out on day 3 and day 7, once each, however long the bill stays open", async () => {
      const m = await member("past_due", 2);
      expect(await runUniversityDunningD3(db)).toBe(0);

      await setFailedDaysAgo(m, 3);
      expect(await runUniversityDunningD3(db)).toBe(1);
      expect(await runUniversityDunningD3(db)).toBe(0);
      expect(await runUniversityDunningD7(db)).toBe(0);

      await setFailedDaysAgo(m, 7);
      expect(await runUniversityDunningD7(db)).toBe(1);
      expect(await runUniversityDunningD7(db)).toBe(0);

      expect(mail.mock.calls.every(([sent]) => sent.to === m.email)).toBe(true);
      expect(mails()).toEqual([
        "university_past_due:2",
        "university_past_due:3",
        "university_payment_failed_final",
      ]);

      // Five weeks later, still unpaid: nothing more.
      await db.update(universityEmailLog).set({ sentAt: daysAgo(35) });
      await setFailedDaysAgo(m, 42);
      expect(await runUniversityDunningD3(db)).toBe(0);
      expect(await runUniversityDunningD7(db)).toBe(0);
    });

    it("start over for a new failure, also within the same month", async () => {
      const m = await member("past_due", 3);
      await db.insert(universityEmailLog).values({
        email: m.email,
        kind: "university_past_due_d3",
        sentAt: daysAgo(20),
      });
      expect(await runUniversityDunningD3(db)).toBe(1);
    });

    it("are counted for each member alone", async () => {
      const reminded = await member("past_due", 4);
      await db.insert(universityEmailLog).values({
        email: reminded.email,
        kind: "university_past_due_d3",
        sentAt: daysAgo(1),
      });
      const next = await member("past_due", 3);
      const also = await member("past_due", 3);

      expect(await runUniversityDunningD3(db)).toBe(2);
      expect(mail.mock.calls.map(([sent]) => sent.to).sort()).toEqual(
        [next.email, also.email].sort(),
      );
    });

    it("count from the first failure, not from Stripe's latest message", async () => {
      const m = await member("active");
      await subscriptionIs(m.subId, "past_due");
      await setFailedDaysAgo(m, 3);
      await subscriptionIs(m.subId, "past_due");
      expect(await runUniversityDunningD3(db)).toBe(1);
    });

    it("go only to members whose payment is still missing", async () => {
      await member("active", 8);
      await member("cancelled", 8);
      expect(await runUniversityDunningD3(db)).toBe(0);
      expect(await runUniversityDunningD7(db)).toBe(0);
      expect(mails()).toEqual([]);
    });
  });

  describe("the daily check with Stripe", () => {
    it("lets a member back in whose 'paid' message never arrived, and sends no reminder", async () => {
      const m = await member("past_due", 15);
      stripe.mockResolvedValue({ status: "active" });

      expect(await runUniversityDunningD3(db)).toBe(0);

      expect(stripe).toHaveBeenCalledWith(
        "GET",
        `/subscriptions/${m.subId}`,
        undefined,
        "rk_test_university",
      );
      expect((await get(m, "/university/progress")).status).toBe(200);
      expect(mails()).toEqual([]);
    });

    it("ends a membership Stripe has ended, and says goodbye once", async () => {
      const m = await member("past_due", 15);
      stripe.mockResolvedValue({ status: "canceled" });
      await runUniversityDunningD3(db);
      expect((await row(m)).status).toBe("cancelled");

      // Stripe's own message can come after the daily check.
      await message("customer.subscription.deleted", { id: m.subId, status: "canceled" });
      expect(mails()).toEqual(["university_canceled"]);
    });

    it("starts the two weeks once the failing subscription is the only one left", async () => {
      const m = await member("active");
      const second = await secondSubscription(m, "active");
      await subscriptionIs(m.subId, "past_due");
      await subscriptionIs(second, "canceled");
      stripe.mockResolvedValue({ status: "past_due" });

      await runUniversityDunningD3(db);

      expect(await row(m)).toMatchObject({
        status: "past_due",
        pastDueSince: expect.any(Date),
      });
      expect(mails()).toEqual(["university_past_due:1"]);
    });

    it("changes nothing when Stripe cannot be asked, and the reminder still goes out", async () => {
      const m = await member("past_due", 3);
      stripe.mockRejectedValue(new Error("Stripe GET failed"));

      expect(await runUniversityDunningD3(db)).toBe(1);
      expect((await row(m)).status).toBe("past_due");
    });
  });

  it("migration 0164 gives members who are already overdue the full two weeks", async () => {
    const overdue = await member("past_due");
    const known = await member("past_due", 5);
    const paid = await member("active");
    const migration = fs.readFileSync(
      fileURLToPath(
        new URL(
          "../../../packages/db/src/migrations/0164_university_past_due_since.sql",
          import.meta.url,
        ),
      ),
      "utf8",
    );
    for (const statement of migration.split("--> statement-breakpoint")) {
      await db.execute(sql.raw(statement));
    }

    expect((await row(overdue)).pastDueSince!.getTime()).toBeGreaterThan(daysAgo(1).getTime());
    expect((await row(known)).pastDueSince!.getTime()).toBeLessThan(daysAgo(4).getTime());
    expect((await row(paid)).pastDueSince).toBeNull();
  });
});
