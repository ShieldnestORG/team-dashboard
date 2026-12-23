// PDS-02: the public directory enroll wrote the buyer's email onto the public
// intel_companies row (and invented a company for an unknown slug) before any
// payment. The contact now stays on the listing row, and the welcome mail after
// payment goes to that address.

import express from "express";
import request from "supertest";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { useLocalServer } from "./helpers/supertest-server.js";
import { realDbAvailable, startRealTestDb } from "./helpers/real-test-db.js";
import { publicFormRateLimit } from "../middleware/global-rate-limit.js";

const mocks = vi.hoisted(() => ({
  stripeRequest: vi.fn(),
  send: vi.fn(async () => true),
  alert: vi.fn(async () => {}),
}));

vi.mock("../services/stripe-client.js", () => ({
  stripeConfigured: () => true,
  verifyStripeSignature: () => true,
  stripeRequest: mocks.stripeRequest,
}));
vi.mock("../services/email-templates.js", () => ({ sendTransactional: mocks.send }));
vi.mock("../services/alerting.js", () => ({ sendAlert: mocks.alert }));

// eslint-disable-next-line import/first
import { directoryListingsRoutes, directoryListingsWebhookRoutes } from "../routes/directory-listings.js";
// eslint-disable-next-line import/first
import { intelRoutes } from "../routes/intel.js";
// eslint-disable-next-line import/first
import { directoryListingsService } from "../services/directory-listings.js";

const describeDb = realDbAvailable ? describe : describe.skip;
const local = useLocalServer();

describeDb("public directory enroll (real SQL)", () => {
  let db!: Awaited<ReturnType<typeof startRealTestDb>>["db"];
  let cleanup: (() => Promise<void>) | null = null;
  let app: express.Express;
  let session = 0;
  const savedPrice = process.env.STRIPE_PRICE_VERIFIED;
  const savedSecret = process.env.STRIPE_WEBHOOK_SECRET_DIRECTORY;

  beforeAll(async () => {
    process.env.STRIPE_PRICE_VERIFIED = "price_verified_test";
    process.env.STRIPE_WEBHOOK_SECRET_DIRECTORY = "whsec_test";
    ({ db, cleanup } = await startRealTestDb("audit-directory-enroll-"));
    app = express();
    app.use(
      express.json({
        verify: (req, _res, buf) => {
          (req as unknown as { rawBody: Buffer }).rawBody = buf;
        },
      }),
    );
    app.use("/dir", directoryListingsRoutes(db as never));
    app.use("/intel", intelRoutes(db as never));
    app.use("/stripe", directoryListingsWebhookRoutes(db as never));
  }, 180_000);

  afterAll(async () => {
    await cleanup?.();
    if (savedPrice === undefined) delete process.env.STRIPE_PRICE_VERIFIED;
    else process.env.STRIPE_PRICE_VERIFIED = savedPrice;
    if (savedSecret === undefined) delete process.env.STRIPE_WEBHOOK_SECRET_DIRECTORY;
    else process.env.STRIPE_WEBHOOK_SECRET_DIRECTORY = savedSecret;
  });

  beforeEach(async () => {
    vi.clearAllMocks();
    publicFormRateLimit.resetKey("127.0.0.1");
    mocks.stripeRequest.mockImplementation(async (method: string) => {
      if (method === "POST") return { id: `cs_test_${++session}`, url: `https://checkout.stripe.test/${session}` };
      return { id: "sub_x" };
    });
  });

  async function company(slug: string, contactEmail: string | null = null) {
    await db.execute(sql`
      INSERT INTO intel_companies (slug, name, category, directory, description, contact_email)
      VALUES (${slug}, ${slug.toUpperCase()}, 'l1', 'crypto', 'd', ${contactEmail})`);
  }
  async function rows<T>(query: ReturnType<typeof sql>): Promise<T[]> {
    return (await db.execute(query)) as unknown as T[];
  }
  const enroll = (body: Record<string, unknown>) =>
    request(local.via(app)).post("/dir/public/enroll").send({ tier: "verified", ...body });
  const paid = (sessionId: string, extra: Record<string, unknown> = {}) =>
    request(local.via(app))
      .post("/stripe/webhook")
      .send({
        type: "checkout.session.completed",
        data: {
          object: {
            id: sessionId,
            customer: "cus_1",
            subscription: `sub_${sessionId}`,
            metadata: { source: "directory_listings" },
            ...extra,
          },
        },
      });
  const companyContact = async (slug: string) =>
    (await rows<{ contact_email: string | null; contact_name: string | null }>(
      sql`SELECT contact_email, contact_name FROM intel_companies WHERE slug = ${slug}`,
    ))[0];

  it("writes nothing to the public company row, and keeps the buyer on the listing", async () => {
    await company("acme");
    const res = await enroll({ companySlug: "acme", email: "buyer@acme.test", contactName: "Bea Buyer" });
    expect(res.status).toBe(200);
    expect(res.body.checkoutUrl).toMatch(/^https:\/\/checkout\.stripe\.test\//);
    expect(await companyContact("acme")).toEqual({ contact_email: null, contact_name: null });
    const [listing] = await rows<Record<string, unknown>>(
      sql`SELECT contact_email, contact_name, status FROM directory_listings WHERE id = ${res.body.sessionId}`,
    );
    expect(listing).toEqual({ contact_email: "buyer@acme.test", contact_name: "Bea Buyer", status: "checkout_sent" });
    const [, , form] = mocks.stripeRequest.mock.calls[0] as [string, string, Record<string, unknown>];
    expect(form.customer_email).toBe("buyer@acme.test");
  });

  it("answers 404 for an unknown slug: no company row, no Stripe session", async () => {
    const res = await enroll({ companySlug: "nobody-knows", email: "x@y.test", contactName: "Some Person" });
    expect(res.status).toBe(404);
    expect(res.body.error).toContain("info@coherencedaddy.com");
    expect(mocks.stripeRequest).not.toHaveBeenCalled();
    expect(await rows(sql`SELECT 1 FROM intel_companies WHERE slug = 'nobody-knows'`)).toHaveLength(0);
  });

  it("after payment, welcomes the listing's address (not the company's) and alerts the owner", async () => {
    await company("globex", "real-owner@globex.test");
    const res = await enroll({ companySlug: "globex", email: "buyer@globex.test" });
    expect(res.status).toBe(200);
    expect(await companyContact("globex")).toEqual({ contact_email: "real-owner@globex.test", contact_name: null });

    expect((await paid(`cs_test_${session}`)).status).toBe(200);
    expect(mocks.send).toHaveBeenCalledTimes(1);
    expect((mocks.send.mock.calls[0] as unknown[])[1]).toBe("buyer@globex.test");
    expect((mocks.send.mock.calls[0] as unknown[])[2]).toMatchObject({
      dashboardUrl: "https://coherencedaddy.com/directory-pricing",
    });
    expect(await companyContact("globex")).toEqual({ contact_email: "real-owner@globex.test", contact_name: null });

    expect(mocks.alert).toHaveBeenCalledTimes(1);
    const [type, subject, body, opts] = mocks.alert.mock.calls[0] as unknown as [
      string, string, string, { cooldownKey: string },
    ];
    expect(type).toBe("directory_listing_sale");
    expect(subject).toContain("GLOBEX");
    expect(body).toContain("buyer@globex.test");
    expect(body).toMatch(/owns this company/i);
    expect(opts.cooldownKey).toBe(`directory_listing_sale:${res.body.sessionId}`);
  });

  it("a listing with no stored contact takes the address Stripe collected", async () => {
    await company("initech", "company-row@initech.test");
    await db.execute(sql`
      INSERT INTO directory_listings (company_id, tier, status, monthly_price_cents, stripe_checkout_session_id)
      SELECT id, 'verified', 'checkout_sent', 49900, 'cs_old' FROM intel_companies WHERE slug = 'initech'`);
    await paid("cs_old", { customer_details: { email: "paid@initech.test", name: "Pat Payer" } });
    expect((mocks.send.mock.calls[0] as unknown[])[1]).toBe("paid@initech.test");
    const [listing] = await rows<Record<string, unknown>>(
      sql`SELECT contact_email, contact_name FROM directory_listings WHERE stripe_checkout_session_id = 'cs_old'`,
    );
    expect(listing).toEqual({ contact_email: "paid@initech.test", contact_name: "Pat Payer" });
  });

  it("never puts the buyer's name on a public company page", async () => {
    await company("vandelay");
    for (const companySlug of ["vandelay", "zed-unknown"]) {
      await enroll({ companySlug, email: "z@y.test", contactName: "Zed Buyername" });
    }
    const list = await request(local.via(app)).get("/intel/companies?limit=500");
    expect(list.status).toBe(200);
    expect(JSON.stringify(list.body)).toContain("VANDELAY");
    expect(JSON.stringify(list.body)).not.toContain("Zed Buyername");
    for (const slug of ["vandelay", "zed-unknown"]) {
      const detail = await request(local.via(app)).get(`/intel/company/${slug}`);
      expect(JSON.stringify(detail.body)).not.toContain("Zed Buyername");
    }
  });

  it("cleans the typed name and refuses an address that is not one", async () => {
    await company("umbrella");
    for (const email of ["a@b.test\r\nBcc: x@evil.test", "a b@c.test", "<a@b.test>", "a@b", `${"a".repeat(64)}@${"b.".repeat(100)}test`]) {
      expect((await enroll({ companySlug: "umbrella", email })).status).toBe(400);
    }
    const res = await enroll({
      companySlug: "umbrella",
      email: "  ok@umbrella.test \n",
      contactName: `Eve\r\nTier: Boosted\u0007 ${"x".repeat(300)}`,
    });
    expect(res.status).toBe(200);
    const [row] = await rows<{ contact_email: string; contact_name: string }>(
      sql`SELECT contact_email, contact_name FROM directory_listings WHERE id = ${res.body.sessionId}`,
    );
    expect(row.contact_email).toBe("ok@umbrella.test");
    expect(row.contact_name.startsWith("Eve Tier: Boosted x")).toBe(true);
    expect(row.contact_name.length).toBeLessThanOrEqual(120);
  });

  it("names the listing and labels typed details apart from Stripe's in the owner alert", async () => {
    await company("hooli");
    const res = await enroll({ companySlug: "hooli", email: "typed@hooli.test", contactName: "Typed Name" });
    await paid(`cs_test_${session}`, { customer_details: { name: "Card\nHolder", email: "typed@hooli.test" } });
    const [, subject, body] = mocks.alert.mock.calls[0] as unknown as [string, string, string];
    expect(subject).toContain(`#${res.body.sessionId}`);
    expect(body).toContain("Buyer (self-reported, unverified): Typed Name <typed@hooli.test>");
    expect(body).toContain("Stripe customer name: Card Holder");
    expect(body).toContain("Stripe customer id: cus_1");
  });

  it("refuses a second sign-up for a company with a paid listing, and admin still shows the paid row", async () => {
    await company("pied");
    const first = await enroll({ companySlug: "pied", email: "one@pied.test" });
    // An unpaid checkout opened before the first one was paid.
    await enroll({ companySlug: "pied", email: "two@pied.test" });
    await paid(`cs_test_${session - 1}`);

    const svc = directoryListingsService(db as never);
    const { items } = await svc.listCompaniesWithListings({ search: "pied" });
    expect(items[0].listing).toMatchObject({ id: first.body.sessionId, status: "active" });
    expect((await svc.getStats()).active).toBeGreaterThanOrEqual(1);

    for (const status of ["active", "past_due"]) {
      await db.execute(sql`UPDATE directory_listings SET status = ${status} WHERE id = ${first.body.sessionId}`);
      mocks.stripeRequest.mockClear();
      const again = await enroll({ companySlug: "pied", email: "three@pied.test" });
      expect(again.status).toBe(409);
      expect(again.body.error).toContain("info@coherencedaddy.com");
      expect(mocks.stripeRequest).not.toHaveBeenCalled();
    }
  });
});
