// ---------------------------------------------------------------------------
// Coherent Ones University — checkout refuses a second subscription.
//
// An email that already has an active or past_due membership creates NO Stripe
// session. The answer is neutral (`check_email`) so it does not say whether an
// address is a member; the sign-in link goes to the address itself. Real
// embedded Postgres (the status filter is under test); Stripe and the mailer are
// stubbed.
// ---------------------------------------------------------------------------

import express from "express";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const { checkoutSpy, stripeSpy, mailSpy } = vi.hoisted(() => ({
  mailSpy: vi.fn(async (_envelope: { kind: string; to: string }) => undefined),
  checkoutSpy: vi.fn(async () => ({
    checkoutUrl: "https://checkout.stripe.test/session",
    sessionId: "cs_test_123",
  })),
  stripeSpy: vi.fn(async () => ({
    data: [{ id: "price_uni_test", active: true, lookup_key: "university_monthly" }],
  })),
}));
vi.mock("../services/stripe-client.js", () => ({
  stripeConfigured: () => true,
  universityStripeKey: () => "rk_test_university",
  stripeRequest: stripeSpy,
  verifyStripeSignature: () => true,
}));
vi.mock("../services/creditscore-email-callback.js", () => ({
  sendCreditscoreEmail: mailSpy,
}));
vi.mock("../services/stripe-checkout.js", () => ({
  createCheckoutSession: checkoutSpy,
}));

import { createDb, universityMembers } from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { startNoPgvectorTestDatabase } from "./helpers/embedded-postgres-no-pgvector.js";
import { universityCheckoutRoutes } from "../routes/university-checkout.js";
import { useLocalServer } from "./helpers/supertest-server.js";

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
    `Skipping university existing-member checkout test (embedded Postgres unavailable): ${
      support.reason ?? "unsupported"
    }`,
  );
}

describeDb("POST /api/university/checkout — existing member (integration)", () => {
  let db!: ReturnType<typeof createDb>;
  let cleanup: (() => Promise<void>) | null = null;
  let app!: express.Express;
  const local = useLocalServer();

  beforeAll(async () => {
    const tempDb =
      dbMode === "fullChain"
        ? await startEmbeddedPostgresTestDatabase("university-existing-")
        : await startNoPgvectorTestDatabase("university-existing-novec-");
    db = "db" in tempDb ? tempDb.db : createDb(tempDb.connectionString);
    cleanup = tempDb.cleanup;
    for (const status of ["active", "past_due", "cancelled", "pending"]) {
      await db
        .insert(universityMembers)
        .values({ email: `${status}@existing.test`, status });
    }
    // Payment failed 15 days ago: the member area is closed, but Stripe still
    // bills this membership.
    await db.insert(universityMembers).values({
      email: "closed@existing.test",
      status: "past_due",
      pastDueSince: new Date(Date.now() - 15 * 24 * 60 * 60 * 1000),
    });
    app = express();
    app.use(express.json());
    app.use("/api/university", universityCheckoutRoutes(db));
  }, 60_000);

  beforeEach(() => {
    checkoutSpy.mockClear();
    stripeSpy.mockClear();
    mailSpy.mockClear();
  });

  afterAll(async () => {
    await cleanup?.();
  });

  const checkout = (email: string) =>
    request(local.via(app)).post("/api/university/checkout").send({ email });

  it.each([
    ["active@existing.test", "active@existing.test"],
    ["past_due@existing.test", "past_due@existing.test"],
    ["closed@existing.test", "closed@existing.test"],
  ])(
    "%s gets the neutral answer, no Stripe session, and one sign-in mail",
    async (email, to) => {
      const res = await checkout(email);

      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        status: "check_email",
        message: "Check your email to continue.",
      });
      expect(checkoutSpy).not.toHaveBeenCalled();
      await vi.waitFor(() => expect(mailSpy).toHaveBeenCalledTimes(1));
      expect(mailSpy).toHaveBeenCalledWith(
        expect.objectContaining({ kind: "portal_magic_link", to }),
      );

      // Asking again (any letter case) answers the same and mails no more.
      const again = await checkout(`  ${email.toUpperCase()} `);
      expect(again.body).toEqual(res.body);
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(mailSpy).toHaveBeenCalledTimes(1);
    },
  );

  it.each(["cancelled@existing.test", "pending@existing.test", "new@existing.test"])(
    "%s can still buy",
    async (email) => {
      const res = await checkout(email);

      expect(res.status).toBe(200);
      expect(res.body.url).toBe("https://checkout.stripe.test/session");
      expect(checkoutSpy).toHaveBeenCalledTimes(1);
      expect(mailSpy).not.toHaveBeenCalled();
    },
  );
});
