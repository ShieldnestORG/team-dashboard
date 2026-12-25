// ---------------------------------------------------------------------------
// Coherent Ones University — member API gate by membership status.
//
// The portal's University endpoints must follow the same rule as the page
// entitlement: only an 'active' or 'past_due' membership has access (how long a
// 'past_due' one keeps it: university-payment-grace.test.ts). Billing management
// must stay reachable for a cancelled member.
//
// Real embedded Postgres (the status filter is the thing under test, so a
// stand-in db that ignores WHERE would prove nothing), real portal router,
// real session cookie. Stripe is stubbed. Skips with a printed reason when
// embedded Postgres is unavailable, like university-community.test.ts.
// ---------------------------------------------------------------------------

import express from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("../services/creditscore-email-callback.js", () => ({
  sendCreditscoreEmail: vi.fn(async () => undefined),
}));

const { mockStripeRequest } = vi.hoisted(() => ({
  mockStripeRequest: vi.fn(async () => ({ url: "https://billing.stripe.test/p" })),
}));
vi.mock("../services/stripe-client.js", () => ({
  stripeRequest: mockStripeRequest,
  stripeConfigured: () => true,
  universityStripeKey: () => "rk_test_university",
  verifyStripeSignature: () => true,
}));

import {
  createDb,
  customerAccounts,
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
import { errorHandler } from "../middleware/index.js";
import {
  issueSession,
  PORTAL_SESSION_COOKIE,
} from "../services/customer-portal.js";
import { useLocalServer } from "./helpers/supertest-server.js";

const TRUSTED_ORIGIN = "https://app.test.local";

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
    `Skipping university member gate test (embedded Postgres unavailable): ${
      support.reason ?? "unsupported"
    }`,
  );
}

describeDb("university member API gate (integration)", () => {
  let db!: ReturnType<typeof createDb>;
  let cleanup: (() => Promise<void>) | null = null;
  let app!: express.Express;
  const local = useLocalServer();
  const accounts: Record<string, string> = {};

  beforeAll(async () => {
    process.env.PORTAL_SESSION_SECRET =
      "test-test-test-test-test-test-test-test-secret";
    process.env.PORTAL_BASE_URL = TRUSTED_ORIGIN;
    process.env.NODE_ENV = "development";
    process.env.PORTAL_COOKIE_DOMAIN = "";

    const tempDb =
      dbMode === "fullChain"
        ? await startEmbeddedPostgresTestDatabase("university-member-gate-")
        : await startNoPgvectorTestDatabase("university-member-gate-novec-");
    db = "db" in tempDb ? tempDb.db : createDb(tempDb.connectionString);
    cleanup = tempDb.cleanup;

    for (const status of ["active", "past_due", "cancelled", "pending"]) {
      const email = `${status}@gate.test`;
      const [account] = await db
        .insert(customerAccounts)
        .values({ email })
        .returning();
      accounts[status] = account!.id;
      await db.insert(universityMembers).values({
        accountId: account!.id,
        email,
        status,
        joinedAt: new Date(),
      });
      await db.insert(universitySubscriptions).values({
        accountId: account!.id,
        email,
        status,
        stripeCustomerId: `cus_${status}`,
        stripeSubscriptionId: `sub_${status}`,
      });
    }

    app = express();
    app.use(express.json());
    app.use("/api/portal", portalRoutes(db));
    app.use("/api/portal", universityReferralRoutes(db));
    app.use(errorHandler);
  }, 60_000);

  afterAll(async () => {
    await cleanup?.();
  });

  function cookie(status: string): string {
    return `${PORTAL_SESSION_COOKIE}=${issueSession(accounts[status]!)}`;
  }

  const MEMBER_GETS = [
    "/api/portal/university/community/feed",
    "/api/portal/university/sessions",
    "/api/portal/university/progress",
    "/api/portal/university/referral",
  ];

  for (const status of ["cancelled", "pending"]) {
    it(`403 for a ${status} member on community, sessions, progress and referral`, async () => {
      for (const path of MEMBER_GETS) {
        const res = await request(local.via(app))
          .get(path)
          .set("Cookie", cookie(status));
        expect([path, res.status]).toEqual([path, 403]);
      }
      const write = await request(local.via(app))
        .post("/api/portal/university/progress")
        .set("Origin", TRUSTED_ORIGIN)
        .set("Cookie", cookie(status))
        .send({ lessonSlug: "presence/the-leak" });
      expect(write.status).toBe(403);
    });
  }

  for (const status of ["active", "past_due"]) {
    it(`200 for an ${status} member on community, sessions and progress`, async () => {
      for (const path of MEMBER_GETS.slice(0, 3)) {
        const res = await request(local.via(app))
          .get(path)
          .set("Cookie", cookie(status));
        expect([path, res.status]).toEqual([path, 200]);
      }
    });
  }

  it("a cancelled member still opens billing, on the University Stripe customer and key", async () => {
    mockStripeRequest.mockClear();
    const res = await request(local.via(app))
      .post("/api/portal/stripe-portal")
      .set("Origin", TRUSTED_ORIGIN)
      .set("Cookie", cookie("cancelled"));

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ url: "https://billing.stripe.test/p" });
    expect(mockStripeRequest).toHaveBeenCalledWith(
      "POST",
      "/billing_portal/sessions",
      expect.objectContaining({ customer: "cus_cancelled" }),
      "rk_test_university",
    );
  });
});
