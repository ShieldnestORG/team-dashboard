// ---------------------------------------------------------------------------
// University membership — POST /university/pause, the rules of the free month.
//
// Runs against a REAL embedded Postgres through the REAL mounted portal route
// (two presses at the same moment can only be tested on a real database).
// Stripe is a stand-in. Proves:
//   - always exactly one month, whatever the request asks for
//   - at most one free month in twelve months; the refusal names the next date
//   - two presses at the same moment give one free month
//   - a free month Stripe refused is not used up
//   - refused for a yearly membership and while a payment is failing
//   - the membership stays open during the free month
//
// Skips cleanly (NO fake pass) if embedded Postgres is unavailable, matching
// university-notes.test.ts. The skip prints its reason.
// ---------------------------------------------------------------------------

import express from "express";
import request from "supertest";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

vi.mock("../services/creditscore-email-callback.js", () => ({
  sendCreditscoreEmail: vi.fn(async () => undefined),
}));

const mockStripeRequest = vi.hoisted(() => vi.fn());
vi.mock("../services/stripe-client.js", () => ({
  stripeRequest: mockStripeRequest,
  stripeConfigured: () => true,
  universityStripeKey: () => "rk_test_university",
}));

import {
  createDb,
  customerAccounts,
  customerActionLog,
  universityMembers,
  universitySubscriptions,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { startNoPgvectorTestDatabase } from "./helpers/embedded-postgres-no-pgvector.js";
import { portalRoutes } from "../routes/portal.js";
import { errorHandler } from "../middleware/index.js";
import { issueSession, PORTAL_SESSION_COOKIE } from "../services/customer-portal.js";
import { useLocalServer } from "./helpers/supertest-server.js";

const TRUSTED_ORIGIN = "https://app.test.local";
const EMAIL = "member@pause.test";
const SUB_ID = "sub_pause_1";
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
    `Skipping university pause integration test (embedded Postgres unavailable): ${
      support.reason ?? "unsupported"
    }`,
  );
}

describeDb("POST /university/pause (integration)", () => {
  let db!: ReturnType<typeof createDb>;
  let cleanup: (() => Promise<void>) | null = null;
  let app!: express.Express;
  let accountId!: string;
  const local = useLocalServer();

  beforeAll(async () => {
    process.env.PORTAL_SESSION_SECRET =
      "test-test-test-test-test-test-test-test-secret";
    process.env.PORTAL_BASE_URL = TRUSTED_ORIGIN;
    process.env.NODE_ENV = "development"; // skip Secure cookie attribute
    process.env.PORTAL_COOKIE_DOMAIN = "";

    if (dbMode === "fullChain") {
      const tempDb = await startEmbeddedPostgresTestDatabase("university-pause-");
      db = createDb(tempDb.connectionString);
      cleanup = tempDb.cleanup;
    } else {
      const tempDb = await startNoPgvectorTestDatabase("university-pause-novec-");
      db = tempDb.db;
      cleanup = tempDb.cleanup;
    }

    const [account] = await db
      .insert(customerAccounts)
      .values({ email: EMAIL })
      .returning();
    accountId = account.id;
    await db
      .insert(universityMembers)
      .values({ accountId, email: EMAIL, status: "active", joinedAt: new Date() });

    app = express();
    app.use(express.json());
    app.use("/api/portal", portalRoutes(db));
    app.use(errorHandler);
  }, 60_000);

  afterAll(async () => {
    await cleanup?.();
  });

  beforeEach(async () => {
    mockStripeRequest.mockReset();
    mockStripeRequest.mockResolvedValue({});
    await db.delete(customerActionLog);
    await db.delete(universitySubscriptions);
    await db.insert(universitySubscriptions).values({
      accountId,
      email: EMAIL,
      plan: "university_monthly",
      status: "active",
      stripeSubscriptionId: SUB_ID,
    });
  });

  const cookie = () => `${PORTAL_SESSION_COOKIE}=${issueSession(accountId)}`;

  function pause(body: Record<string, unknown> = { months: 1 }) {
    return request(local.via(app))
      .post("/api/portal/university/pause")
      .set("Origin", TRUSTED_ORIGIN)
      .set("Cookie", cookie())
      .send(body);
  }

  it("is always exactly one month, whatever the request asks for", async () => {
    const res = await pause({ months: 1200 });
    expect(res.status).toBe(200);
    const [, path, body] = mockStripeRequest.mock.calls[0];
    expect(path).toBe(`/subscriptions/${SUB_ID}`);
    expect(body.pause_collection.behavior).toBe("void");
    const days = (body.pause_collection.resumes_at * 1000 - Date.now()) / DAY_MS;
    expect(days).toBeGreaterThan(27);
    expect(days).toBeLessThan(32);
  });

  it("gives one free month in twelve months, and names the next date", async () => {
    expect((await pause()).status).toBe(200);

    const again = await pause();
    expect(again.status).toBe(409);
    const next = new Date();
    next.setUTCFullYear(next.getUTCFullYear() + 1);
    expect(again.body.error).toContain(
      next.toLocaleDateString("en-US", {
        month: "long",
        day: "numeric",
        year: "numeric",
        timeZone: "UTC",
      }),
    );
    expect(mockStripeRequest).toHaveBeenCalledTimes(1);

    // The membership stays open during the free month.
    const page = await request(local.via(app))
      .get("/api/portal/university/notes")
      .set("Cookie", cookie());
    expect(page.status).toBe(200);
  });

  it("gives a new free month once twelve months have passed", async () => {
    const almost = new Date();
    almost.setUTCFullYear(almost.getUTCFullYear() - 1);
    almost.setTime(almost.getTime() + DAY_MS);
    await db
      .insert(customerActionLog)
      .values({ accountId, kind: "university_paused", createdAt: almost });
    expect((await pause()).status).toBe(409);

    await db
      .update(customerActionLog)
      .set({ createdAt: new Date(almost.getTime() - 2 * DAY_MS) });
    expect((await pause()).status).toBe(200);
  });

  it("two presses at the same moment give one free month", async () => {
    mockStripeRequest.mockImplementation(
      () => new Promise((resolve) => setTimeout(() => resolve({}), 50)),
    );
    const answers = await Promise.all([pause(), pause(), pause(), pause()]);
    expect(answers.map((a) => a.status).sort()).toEqual([200, 409, 409, 409]);
    expect(mockStripeRequest).toHaveBeenCalledTimes(1);
    expect(await db.select().from(customerActionLog)).toHaveLength(1);
  });

  it("does not use up the free month when Stripe refuses", async () => {
    mockStripeRequest.mockRejectedValueOnce(new Error("Stripe is down"));
    expect((await pause()).status).toBe(500);
    expect(await db.select().from(customerActionLog)).toHaveLength(0);
    expect((await pause()).status).toBe(200);
  });

  it("is refused for a yearly membership", async () => {
    await db
      .update(universitySubscriptions)
      .set({ plan: "university_annual" });
    const res = await pause();
    expect(res.status).toBe(409);
    expect(res.body.error).toMatch(/by the year/);
    expect(mockStripeRequest).not.toHaveBeenCalled();
  });

  it("is refused while a payment is failing", async () => {
    await db.update(universitySubscriptions).set({ status: "past_due" });
    const res = await pause();
    expect(res.status).toBe(409);
    expect(res.body.error).toMatch(/update your card/i);
    expect(mockStripeRequest).not.toHaveBeenCalled();
  });
});
