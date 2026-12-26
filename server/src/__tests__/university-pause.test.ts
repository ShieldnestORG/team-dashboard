// ---------------------------------------------------------------------------
// University membership — POST /university/pause, the rules of the free month.
//
// Runs against a REAL embedded Postgres through the REAL mounted portal route
// (two presses at the same moment can only be tested on a real database).
// Stripe is a stand-in. Proves:
//   - exactly one renewal is skipped, whatever the request asks for and on
//     whatever day of the month the membership renews
//   - at most one free month in twelve months; the refusal names the next date
//   - two presses at the same moment give one free month
//   - a free month Stripe refused is not used up
//   - refused for a yearly membership, a failing payment and a set end, all
//     three read from Stripe, not from our own row
//   - the membership stays open during the free month
//
// Skips cleanly (NO fake pass) if embedded Postgres is unavailable, matching
// university-notes.test.ts. The skip prints its reason.
// ---------------------------------------------------------------------------

import { eq } from "drizzle-orm";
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

/** The subscription as Stripe answers it, renewing at `renewal`. */
function liveSubscription(renewal: string, extra: Record<string, unknown> = {}) {
  return {
    id: SUB_ID,
    status: "active",
    cancel_at: null,
    cancel_at_period_end: false,
    items: {
      data: [
        {
          current_period_end: Date.parse(renewal) / 1000,
          price: { recurring: { interval: "month" } },
        },
      ],
    },
    ...extra,
  };
}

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
  let live!: Record<string, unknown>;
  const local = useLocalServer();

  /** What was sent to Stripe to change something (the lookup is left out). */
  const changes = () => mockStripeRequest.mock.calls.filter(([method]) => method !== "GET");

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
    live = liveSubscription("2027-01-20T10:00:00Z");
    mockStripeRequest.mockReset();
    mockStripeRequest.mockImplementation(async (method: string) => (method === "GET" ? live : {}));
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

  // [next renewal, the renewal after it as Stripe dates it, collection resumes]
  it.each([
    ["2027-01-20T10:00:00Z", "2027-02-20T10:00:00Z", "2027-02-19T10:00:00.000Z"],
    ["2027-01-31T10:00:00Z", "2027-02-28T10:00:00Z", "2027-02-27T10:00:00.000Z"],
    ["2027-02-28T10:00:00Z", "2027-03-31T10:00:00Z", "2027-03-27T10:00:00.000Z"],
    ["2027-04-30T10:00:00Z", "2027-05-31T10:00:00Z", "2027-05-29T10:00:00.000Z"],
    ["2027-12-01T10:00:00Z", "2028-01-01T10:00:00Z", "2027-12-31T10:00:00.000Z"],
  ])("skips the renewal of %s and not the one of %s", async (renewal, after, resumes) => {
    live = liveSubscription(renewal);
    const res = await pause({ months: 1200 });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: "paused", resumesAt: resumes });

    expect(changes()).toHaveLength(1);
    const [, path, body] = changes()[0];
    expect(path).toBe(`/subscriptions/${SUB_ID}`);
    expect(body.pause_collection.behavior).toBe("void");
    const resumesAt = body.pause_collection.resumes_at * 1000;
    expect(resumesAt).toBe(Date.parse(resumes));
    expect(resumesAt).toBeGreaterThan(Date.parse(renewal));
    expect(resumesAt).toBeLessThan(Date.parse(after));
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
    expect(changes()).toHaveLength(1);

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
    // Without the lock both presses can read "no free month yet" and both win.
    // The test holds the account row itself, so the order never depends on luck.
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    let holding!: () => void;
    const held = new Promise<void>((resolve) => (holding = resolve));
    const holder = db.transaction(async (tx) => {
      await tx
        .select({ id: customerAccounts.id })
        .from(customerAccounts)
        .where(eq(customerAccounts.id, accountId))
        .for("update");
      holding();
      await released;
    });
    await held;

    const presses = Promise.all([pause(), pause(), pause()]);
    await new Promise((resolve) => setTimeout(resolve, 500));
    const early = await db.select().from(customerActionLog);
    release();
    await holder;
    const answers = await presses;

    expect(early).toHaveLength(0); // all of them waited
    expect(answers.map((a) => a.status).sort()).toEqual([200, 409, 409]);
    expect(changes()).toHaveLength(1);
    expect(await db.select().from(customerActionLog)).toHaveLength(1);
  });

  it("does not use up the free month when Stripe refuses", async () => {
    mockStripeRequest
      .mockResolvedValueOnce(live)
      .mockRejectedValueOnce(new Error("Stripe is down"));
    expect((await pause()).status).toBe(500);
    expect(changes()).toHaveLength(1);
    expect(await db.select().from(customerActionLog)).toHaveLength(0);
    expect((await pause()).status).toBe(200);
  });

  // Our own row says "monthly, active" in every one of these: Stripe decides.
  it.each([
    ["a yearly membership", { items: { data: [{ current_period_end: 1800000000, price: { recurring: { interval: "year" } } }] } }, /by the year/],
    ["a failing payment", { status: "past_due" }, /update your card/],
    ["an unpaid membership", { status: "unpaid" }, /update your card/],
    ["a membership that ends with the period", { cancel_at_period_end: true }, /already set to end/],
    ["a membership with an end date", { cancel_at: 1800000000 }, /already set to end/],
    ["a membership that just ended", { status: "canceled" }, /already set to end/],
    ["a membership that is paused already", { pause_collection: { resumes_at: 1803902400 } }, /already paused until March 1, 2027\.$/],
    ["a membership paused by hand, with no end", { pause_collection: { resumes_at: null } }, /already paused\.$/],
  ])("is refused for %s", async (_what, extra, sentence) => {
    live = liveSubscription("2027-01-20T10:00:00Z", extra);
    const res = await pause();
    expect(res.status).toBe(409);
    expect(res.body.error).toMatch(sentence);
    expect(changes()).toHaveLength(0);
    expect(await db.select().from(customerActionLog)).toHaveLength(0);
  });
});
