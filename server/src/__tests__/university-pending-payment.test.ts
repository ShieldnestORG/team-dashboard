// ---------------------------------------------------------------------------
// Coherent Ones University — no access before the money clears.
//
// A delayed method (bank debit) completes checkout with
// payment_status='unpaid'. The membership must wait as 'pending' (no access, no
// receipt) until invoice.paid. Real embedded Postgres, events fed through the
// real webhook dispatcher; mailers and Stripe are stubbed.
// ---------------------------------------------------------------------------

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

const { emailSpy, ownerSpy } = vi.hoisted(() => ({
  emailSpy: vi.fn(async (_envelope: { kind: string; to: string }) => undefined),
  ownerSpy: vi.fn(async (_mail: unknown) => undefined),
}));
vi.mock("../services/creditscore-email-callback.js", () => ({
  sendCreditscoreEmail: emailSpy,
}));
vi.mock("../services/brevo.js", () => ({ sendBrevoEmail: ownerSpy }));
vi.mock("../services/stripe-client.js", () => ({
  stripeRequest: vi.fn(),
  stripeConfigured: () => true,
  universityStripeKey: () => undefined,
  verifyStripeSignature: () => true,
}));

import { sql } from "drizzle-orm";
import {
  createDb,
  universityMembers,
  universitySubscriptions,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { startNoPgvectorTestDatabase } from "./helpers/embedded-postgres-no-pgvector.js";
import { dispatchUniversityEvent } from "../routes/university-checkout.js";
import { customerPortalService } from "../services/customer-portal.js";

const EMAIL = "bank@pending.test";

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
    `Skipping university pending-payment test (embedded Postgres unavailable): ${
      support.reason ?? "unsupported"
    }`,
  );
}

describeDb("university checkout before the money clears (integration)", () => {
  let db!: ReturnType<typeof createDb>;
  let cleanup: (() => Promise<void>) | null = null;

  beforeAll(async () => {
    const tempDb =
      dbMode === "fullChain"
        ? await startEmbeddedPostgresTestDatabase("university-pending-")
        : await startNoPgvectorTestDatabase("university-pending-novec-");
    db = "db" in tempDb ? tempDb.db : createDb(tempDb.connectionString);
    cleanup = tempDb.cleanup;
  }, 60_000);

  afterEach(async () => {
    await db.delete(universitySubscriptions);
    await db.delete(universityMembers);
    emailSpy.mockClear();
    ownerSpy.mockClear();
  });

  afterAll(async () => {
    await cleanup?.();
  });

  const send = (type: string, object: Record<string, unknown>) =>
    dispatchUniversityEvent(db, { id: `evt_${type}`, type, data: { object } });

  const checkout = (paymentStatus: string, n = 1) =>
    send("checkout.session.completed", {
      id: `cs_${n}`,
      customer: `cus_${n}`,
      subscription: `sub_${n}`,
      payment_status: paymentStatus,
      metadata: {
        product: "university",
        plan: "university_monthly",
        customerEmail: EMAIL,
        founding_price: "true",
        unit_amount_cents: "5000",
      },
    });

  const invoicePaid = (type = "invoice.paid", n = 1) =>
    send(type, {
      id: `in_${n}`,
      customer: `cus_${n}`,
      customer_email: EMAIL,
      subscription: `sub_${n}`,
      lines: { data: [{ price: { id: "price_membership" } }] },
    });

  const subscriptionUpdated = (status: string, n = 1) =>
    send("customer.subscription.updated", { id: `sub_${n}`, status });

  async function state() {
    const [member] = await db.select().from(universityMembers);
    const subs = await db.select().from(universitySubscriptions);
    return {
      member: member?.status,
      joinedAt: member?.joinedAt ?? null,
      subs: subs.map((s) => `${s.stripeSubscriptionId}:${s.status}`).sort(),
    };
  }

  const sentKinds = () => emailSpy.mock.calls.map((c) => c[0].kind).sort();

  it("'unpaid' is recorded pending with no welcome, receipt or owner alert", async () => {
    await checkout("unpaid");

    expect(await state()).toEqual({ member: "pending", joinedAt: null, subs: ["sub_1:pending"] });
    expect(sentKinds()).toEqual([]);
    expect(ownerSpy).not.toHaveBeenCalled();
  });

  it("subscription.updated cannot grant access to a pending membership", async () => {
    await checkout("unpaid");
    await subscriptionUpdated("active");
    await subscriptionUpdated("past_due");

    expect(await state()).toEqual({ member: "pending", joinedAt: null, subs: ["sub_1:pending"] });
    expect(sentKinds()).toEqual([]);
  });

  it("invoice.paid activates once, and the duplicate paid event sends nothing", async () => {
    await checkout("unpaid");
    await invoicePaid();
    await invoicePaid("invoice.payment_succeeded");

    const after = await state();
    expect(after.member).toBe("active");
    expect(after.joinedAt).toBeInstanceOf(Date);
    expect(after.subs).toEqual(["sub_1:active"]);
    expect(sentKinds()).toEqual(["university_receipt", "university_welcome"]);
    expect(ownerSpy).toHaveBeenCalledTimes(1);

    // A late redelivery of the original 'unpaid' checkout must not undo it.
    await checkout("unpaid");
    expect((await state()).member).toBe("active");
    expect((await state()).subs).toEqual(["sub_1:active"]);
  });

  it.each(["paid", "no_payment_required"])(
    "'%s' activates at checkout and sends the welcome and receipt",
    async (paymentStatus) => {
      await checkout(paymentStatus);

      expect((await state()).member).toBe("active");
      expect((await state()).subs).toEqual(["sub_1:active"]);
      expect(sentKinds()).toEqual(["university_receipt", "university_welcome"]);
    },
  );

  it("a bank payment that fails ends cancelled, never active", async () => {
    await checkout("unpaid");
    await subscriptionUpdated("incomplete_expired");

    expect(await state()).toEqual({ member: "cancelled", joinedAt: null, subs: ["sub_1:cancelled"] });
  });

  it("an unpaid second checkout does not take access from an active member", async () => {
    await checkout("paid", 1);
    await checkout("unpaid", 2);

    expect((await state()).member).toBe("active");
    expect((await state()).subs).toEqual(["sub_1:active", "sub_2:pending"]);
  });

  it("a cancelled member rejoining by bank stays without access until paid", async () => {
    await checkout("paid", 1);
    await send("customer.subscription.deleted", { id: "sub_1", status: "canceled" });
    await checkout("unpaid", 2);
    expect((await state()).member).toBe("pending");

    await invoicePaid("invoice.paid", 2);
    expect((await state()).member).toBe("active");
  });

  it("cancelling a second, never-paid subscription leaves the paying member alone", async () => {
    await checkout("paid", 1);
    await checkout("unpaid", 2);
    emailSpy.mockClear();

    await subscriptionUpdated("incomplete_expired", 2);
    await send("customer.subscription.deleted", { id: "sub_2", status: "canceled" });

    expect((await state()).member).toBe("active");
    expect((await state()).subs).toEqual(["sub_1:active", "sub_2:cancelled"]);
    const [member] = await db.select().from(universityMembers);
    expect(await customerPortalService(db).isUniversityAccount(member!.accountId!)).toBe(true);
    // No "your membership ended" mail to someone who is still a member.
    expect(sentKinds()).toEqual([]);

    // Cancelling the last live one still ends access.
    await send("customer.subscription.deleted", { id: "sub_1", status: "canceled" });
    expect((await state()).member).toBe("cancelled");
    expect(sentKinds()).toEqual(["university_canceled"]);
  });

  it("concurrent paid events activate and email exactly once", async () => {
    await checkout("unpaid");
    await Promise.all([
      invoicePaid(),
      invoicePaid("invoice.payment_succeeded"),
      invoicePaid(),
    ]);
    await invoicePaid();

    expect((await state()).member).toBe("active");
    expect(sentKinds()).toEqual(["university_receipt", "university_welcome"]);
    expect(ownerSpy).toHaveBeenCalledTimes(1);
  });

  it("no access when the subscription cannot be claimed; the redelivery activates once", async () => {
    await checkout("unpaid");
    await db.execute(sql.raw(`
      CREATE FUNCTION refuse_claim() RETURNS trigger AS $$
      BEGIN RAISE EXCEPTION 'claim refused'; END $$ LANGUAGE plpgsql`));
    await db.execute(sql.raw(`
      CREATE TRIGGER refuse_claim BEFORE UPDATE ON university_subscriptions
      FOR EACH ROW WHEN (NEW.status = 'active') EXECUTE FUNCTION refuse_claim()`));
    try {
      await expect(invoicePaid()).rejects.toThrow();
      expect(await state()).toEqual({ member: "pending", joinedAt: null, subs: ["sub_1:pending"] });
      expect(sentKinds()).toEqual([]);
    } finally {
      await db.execute(sql.raw("DROP TRIGGER refuse_claim ON university_subscriptions"));
      await db.execute(sql.raw("DROP FUNCTION refuse_claim"));
    }

    await invoicePaid();
    expect((await state()).member).toBe("active");
    expect(sentKinds()).toEqual(["university_receipt", "university_welcome"]);
  });
});
