// ---------------------------------------------------------------------------
// Coherent Ones University — checkout refuses a second subscription.
//
// An email that already has an active or past_due membership gets 409
// `already_member` and NO Stripe call is made. Real embedded Postgres (the
// status filter is under test); Stripe is stubbed.
// ---------------------------------------------------------------------------

import express from "express";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const { checkoutSpy, stripeSpy } = vi.hoisted(() => ({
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
    app = express();
    app.use(express.json());
    app.use("/api/university", universityCheckoutRoutes(db));
  }, 60_000);

  beforeEach(() => {
    checkoutSpy.mockClear();
    stripeSpy.mockClear();
  });

  afterAll(async () => {
    await cleanup?.();
  });

  const checkout = (email: string) =>
    request(local.via(app)).post("/api/university/checkout").send({ email });

  it.each(["active@existing.test", "past_due@existing.test", "  Active@Existing.TEST "])(
    "409 already_member for %s, with no Stripe call",
    async (email) => {
      const res = await checkout(email);

      expect(res.status).toBe(409);
      expect(res.body).toEqual({
        error: "already_member",
        message: expect.any(String),
        billingUrl: "https://app.coherencedaddy.com/billing",
      });
      expect(checkoutSpy).not.toHaveBeenCalled();
      expect(stripeSpy).not.toHaveBeenCalled();
    },
  );

  it.each(["cancelled@existing.test", "pending@existing.test", "new@existing.test"])(
    "%s can still buy",
    async (email) => {
      const res = await checkout(email);

      expect(res.status).toBe(200);
      expect(checkoutSpy).toHaveBeenCalledTimes(1);
    },
  );
});
