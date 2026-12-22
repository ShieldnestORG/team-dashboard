// PDS-07: a partner who paid was set active but not featured, and the partners
// site lists only featured partners.

import express from "express";
import request from "supertest";
import { companies } from "@paperclipai/db";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { useLocalServer } from "./helpers/supertest-server.js";
import { realDbAvailable, startRealTestDb } from "./helpers/real-test-db.js";

const mocks = vi.hoisted(() => ({
  send: vi.fn(async () => true),
  alert: vi.fn(async () => {}),
  llm: vi.fn(),
}));

vi.mock("../services/stripe-client.js", () => ({
  stripeConfigured: () => true,
  verifyStripeSignature: () => true,
  stripeRequest: vi.fn(async () => ({ id: "sub_x" })),
}));
vi.mock("../services/email-templates.js", () => ({ sendTransactional: mocks.send }));
vi.mock("../services/alerting.js", () => ({ sendAlert: mocks.alert }));
vi.mock("../services/llm-client.js", () => ({ callLlmGenerate: mocks.llm }));
vi.mock("../services/intel-embeddings.js", () => ({ getEmbedding: vi.fn(async () => null) }));

// eslint-disable-next-line import/first
import { directoryListingsWebhookRoutes } from "../routes/directory-listings.js";

const COMPANY_ID = process.env.TEAM_DASHBOARD_COMPANY_ID || "8365d8c2-ea73-4c04-af78-a7db3ee7ecd4";
const describeDb = realDbAvailable ? describe : describe.skip;
const local = useLocalServer();

describeDb("partner activation on checkout.session.completed (real SQL)", () => {
  let db!: Awaited<ReturnType<typeof startRealTestDb>>["db"];
  let cleanup: (() => Promise<void>) | null = null;
  let app: express.Express;
  const savedSecret = process.env.STRIPE_WEBHOOK_SECRET_DIRECTORY;

  beforeAll(async () => {
    process.env.STRIPE_WEBHOOK_SECRET_DIRECTORY = "whsec_test";
    ({ db, cleanup } = await startRealTestDb("audit-partner-activation-"));
    await db.insert(companies).values({ id: COMPANY_ID, name: "CD", issuePrefix: "CDT" });
    app = express();
    app.use(
      express.json({
        verify: (req, _res, buf) => {
          (req as unknown as { rawBody: Buffer }).rawBody = buf;
        },
      }),
    );
    app.use("/stripe", directoryListingsWebhookRoutes(db as never));
  }, 180_000);

  afterAll(async () => {
    await cleanup?.();
    if (savedSecret === undefined) delete process.env.STRIPE_WEBHOOK_SECRET_DIRECTORY;
    else process.env.STRIPE_WEBHOOK_SECRET_DIRECTORY = savedSecret;
  });

  const written = async () => ({ text: "Good bread.", provider: "ollama", model: "stub" });
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.llm.mockImplementation(written);
  });

  async function partner(slug: string, over: { featured?: boolean; order?: number; website?: string | null } = {}) {
    await db.execute(sql`
      INSERT INTO partner_companies (company_id, slug, name, industry, website, contact_email, tier, status,
                                     featured, featured_order)
      VALUES (${COMPANY_ID}, ${slug}, ${slug.toUpperCase()}, 'Unknown', ${over.website ?? `https://${slug}.test`},
              ${`owner@${slug}.test`}, 'proof', 'pending_payment', ${over.featured ?? false}, ${over.order ?? null})`);
  }
  async function listing(slug: string) {
    const rows = (await db.execute(sql`
      SELECT featured, featured_order, status FROM partner_companies WHERE slug = ${slug}
    `)) as unknown as Array<{ featured: boolean; featured_order: number | null; status: string }>;
    return rows[0];
  }
  async function pay(slug: string, subscription = `sub_${slug}`) {
    const res = await request(local.via(app))
      .post("/stripe/webhook")
      .send({
        type: "checkout.session.completed",
        data: {
          object: {
            id: `cs_${slug}`,
            customer: `cus_${slug}`,
            subscription,
            metadata: { source: "partner_network", partner_slug: slug },
          },
        },
      });
    expect(res.status).toBe(200);
  }
  const alerts = (type: string) =>
    (mocks.alert.mock.calls as unknown as Array<[string, string, string, { cooldownKey: string }]>).filter(
      (c) => c[0] === type,
    );

  it("lists a new paying partner after the highest featured order, and tells the owner", async () => {
    await partner("first", { featured: true, order: 7 });
    await partner("newco");
    await pay("newco");
    expect(await listing("newco")).toEqual({ featured: true, featured_order: 8, status: "active" });
    expect(await listing("first")).toMatchObject({ featured: true, featured_order: 7 });
    const [sale] = alerts("partner_sale");
    expect(sale[1]).toContain("NEWCO");
    expect(sale[2]).toMatch(/review the listing/i);
    expect(sale[3].cooldownKey).toBe("partner_sale:newco");
  });

  it("keeps the order of a partner that was already featured", async () => {
    await partner("kept", { featured: true, order: 2 });
    await pay("kept");
    expect(await listing("kept")).toMatchObject({ featured: true, featured_order: 2 });
  });

  it("does not re-list on a redelivered event after the owner took the partner off", async () => {
    await partner("redo");
    await pay("redo");
    await db.execute(sql`UPDATE partner_companies SET featured = false, featured_order = NULL WHERE slug = 'redo'`);
    await pay("redo");
    expect(await listing("redo")).toMatchObject({ featured: false, featured_order: null });
  });

  it("alerts when a payment names a partner that does not exist", async () => {
    await pay("ghost");
    expect(alerts("partner_fulfillment_failed")).toHaveLength(1);
    expect(alerts("partner_sale")).toHaveLength(0);
  });

  const pieces = async (slug: string) =>
    (await db.execute(sql`
      SELECT c.id FROM content_items c JOIN partner_companies p ON p.id = c.partner_id WHERE p.slug = ${slug}
    `)) as unknown as unknown[];
  const settle = () => new Promise((resolve) => setTimeout(resolve, 400));

  it("writes the first month's mentions on activation, once", async () => {
    await partner("early");
    await pay("early");
    await vi.waitFor(async () => expect(await pieces("early")).toHaveLength(2), { timeout: 5000 });
    await pay("early"); // Stripe redelivers
    await settle();
    expect(await pieces("early")).toHaveLength(2);
    expect(alerts("partner_fulfillment_failed")).toHaveLength(0);
  });

  it("answers Stripe without waiting for the writing", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    mocks.llm.mockImplementation(async () => {
      await gate;
      return written();
    });
    await partner("slow");
    await pay("slow"); // returns 200 while the model is still "thinking"
    expect(await pieces("slow")).toHaveLength(0);
    release();
    await vi.waitFor(async () => expect(await pieces("slow")).toHaveLength(2), { timeout: 5000 });
  });

  it("alerts when a paying partner's pieces cannot be written", async () => {
    mocks.llm.mockRejectedValue(new Error("secret-host refused"));
    await partner("unlucky");
    await pay("unlucky");
    await vi.waitFor(() => expect(alerts("partner_fulfillment_failed")).toHaveLength(1), { timeout: 5000 });
    const [, , body] = alerts("partner_fulfillment_failed")[0];
    expect(body).toContain("2 of 2 pieces failed (Error)");
    expect(body).not.toContain("secret-host");
  });
});
