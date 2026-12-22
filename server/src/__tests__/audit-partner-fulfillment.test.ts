// PDS-03: the Premium strategy document asked for a personality and a content
// type that did not exist, so it never ran; Premium's 20 mentions added to 18.

import { companies } from "@paperclipai/db";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { realDbAvailable, startRealTestDb } from "./helpers/real-test-db.js";

type Sent = { to: string; bcc?: string; subject: string; text: string };
const sent: Sent[] = [];
const mocks = vi.hoisted(() => ({
  alert: vi.fn(async () => {}),
  llm: vi.fn(),
  jobs: new Map<string, () => Promise<unknown>>(),
}));

vi.mock("../services/brevo.js", () => ({
  brevoConfigured: () => true,
  sendMailBrevoFirst: vi.fn(async (mail: Sent) => {
    sent.push(mail);
    return true;
  }),
}));
vi.mock("../services/alerting.js", () => ({ sendAlert: mocks.alert, setAlertDb: vi.fn() }));
vi.mock("../services/llm-client.js", () => ({ callLlmGenerate: mocks.llm }));
vi.mock("../services/intel-embeddings.js", () => ({ getEmbedding: vi.fn(async () => null) }));
vi.mock("../services/intel-quality.js", () => ({ fetchQualityContext: vi.fn(async () => []) }));
vi.mock("../services/cron-registry.js", () => ({
  registerCronJob: (job: { jobName: string; handler: () => Promise<unknown> }) => {
    mocks.jobs.set(job.jobName, job.handler);
  },
}));

// eslint-disable-next-line import/first
import { startDirectoryCrons } from "../services/directory-crons.js";
// eslint-disable-next-line import/first
import { contentService } from "../services/content.js";
// eslint-disable-next-line import/first
import { startPartnerFulfillmentCrons, TIER_CONTENT_PLAN, TIER_QUOTA } from "../services/partner-fulfillment-crons.js";

const COMPANY_ID = process.env.TEAM_DASHBOARD_COMPANY_ID || "8365d8c2-ea73-4c04-af78-a7db3ee7ecd4";
const describeDb = realDbAvailable ? describe : describe.skip;
const reply = (text: string) => async () => ({ text, provider: "ollama", model: "stub" });

describe("tier content plans", () => {
  it.each(Object.keys(TIER_QUOTA))("%s: the plan is as long as the quota sold", (tier) => {
    expect(TIER_CONTENT_PLAN[tier]).toHaveLength(TIER_QUOTA[tier]);
  });
  it("sells 2, 8 and 20 mentions", () => {
    expect(TIER_QUOTA).toEqual({ proof: 2, performance: 8, premium: 20 });
  });
});

describeDb("partner fulfillment crons (real SQL, stubbed LLM and mailer)", () => {
  let db!: Awaited<ReturnType<typeof startRealTestDb>>["db"];
  let cleanup: (() => Promise<void>) | null = null;
  const savedTo = process.env.ALERT_EMAIL_TO;

  async function partner(slug: string, o: { tier?: string; email?: string | null; status?: string } = {}) {
    const rows = (await db.execute(sql`
      INSERT INTO partner_companies (company_id, slug, name, industry, tier, status, is_paying, contact_email)
      VALUES (${COMPANY_ID}, ${slug}, ${slug.toUpperCase()}, 'gym', ${o.tier ?? "premium"},
              ${o.status ?? "active"}, true, ${o.email === undefined ? `owner@${slug}.test` : o.email})
      RETURNING id`)) as unknown as Array<{ id: string }>;
    return rows[0].id;
  }
  const items = async (partnerId: string) =>
    (await db.execute(sql`
      SELECT content_type, status FROM content_items WHERE partner_id = ${partnerId}::uuid`)) as unknown as Array<{
      content_type: string;
      status: string;
    }>;
  const alerts = () =>
    mocks.alert.mock.calls as unknown as Array<[string, string, string, { cooldownKey: string }]>;
  const run = (job: string) => mocks.jobs.get(job)!();

  beforeAll(async () => {
    process.env.ALERT_EMAIL_TO = "owner@example.test";
    ({ db, cleanup } = await startRealTestDb("audit-partner-fulfillment-"));
    await db.insert(companies).values({ id: COMPANY_ID, name: "CD", issuePrefix: "CDF" });
    startPartnerFulfillmentCrons(db as never);
    startDirectoryCrons(db as never);
  }, 180_000);

  afterAll(async () => {
    await cleanup?.();
    if (savedTo === undefined) delete process.env.ALERT_EMAIL_TO;
    else process.env.ALERT_EMAIL_TO = savedTo;
  });

  beforeEach(async () => {
    vi.clearAllMocks();
    sent.length = 0;
    mocks.llm.mockImplementation(reply("What happened\n- two clicks"));
    await db.execute(sql`DELETE FROM content_items`);
    await db.execute(sql`DELETE FROM partner_companies`);
  });

  it("writes the Premium strategy document from real numbers and emails it", async () => {
    const id = await partner("prime");
    await db.execute(sql`
      INSERT INTO partner_clicks (partner_slug, company_id, source_type, visitor_type)
      VALUES ('prime', ${COMPANY_ID}, 'tweet', 'human')`);
    await run("partner:strategy-doc:premium");
    expect(mocks.llm.mock.calls[0][0]).toContain("tweet 1");
    expect(mocks.llm.mock.calls[0][0]).toContain("Never invent metrics");
    expect(await items(id)).toEqual([{ content_type: "strategy_doc", status: "draft" }]);
    expect(sent.map((m) => [m.to, m.bcc])).toEqual([["owner@prime.test", "owner@example.test"]]);
    expect(sent[0].text).toContain("two clicks");
    expect(alerts()).toHaveLength(0);
  });

  it("alerts, without the error text, when the document cannot be written", async () => {
    const id = await partner("broke");
    mocks.llm.mockRejectedValue(Object.assign(new Error("connect to http://10.0.0.9 key=abc"), { code: "ECONNREFUSED" }));
    await run("partner:strategy-doc:premium");
    expect(sent).toHaveLength(0);
    const [type, , body, opts] = alerts()[0];
    expect(type).toBe("partner_fulfillment_failed");
    expect(body).toContain(id);
    expect(body).toContain("ECONNREFUSED");
    expect(body).not.toMatch(/10\.0\.0\.9|key=abc/);
    expect(opts.cooldownKey).toContain(id);
  });

  it("alerts when a Premium partner has no address to send it to", async () => {
    await partner("mute", { email: null });
    await run("partner:strategy-doc:premium");
    expect(sent).toHaveLength(0);
    expect(alerts()[0][2]).toContain("no contact email");
  });

  it("does not count the strategy document against the 20 mentions", async () => {
    await partner("full");
    await run("partner:strategy-doc:premium");
    await run("partner:mentions:generate");
    const rows = await db.execute(sql`SELECT 1 FROM content_items WHERE content_type <> 'strategy_doc'`);
    expect(rows).toHaveLength(20);
  });

  describe("mentions are written about that business", () => {
    const prompts = () => mocks.llm.mock.calls.map((c) => c[0] as string);
    const contents = async (partnerId: string) =>
      (await db.execute(sql`
        SELECT id, content_type, content, partner_id FROM content_items WHERE partner_id = ${partnerId}::uuid
      `)) as unknown as Array<{ id: string; content_type: string; content: string; partner_id: string }>;
    async function described(slug: string, website: string | null) {
      const id = await partner(slug, { tier: "proof" });
      await db.execute(sql`
        UPDATE partner_companies SET description = 'Sourdough baked daily', location = 'Ashland, Oregon',
          services = '["bread","catering"]'::jsonb, website = ${website} WHERE id = ${id}::uuid`);
      return id;
    }

    it("puts the profile in the prompt and the tracked link in the text, and counts the mention", async () => {
      const id = await described("loaf", "https://loaf.test");
      // The model forgets the link in one piece and mangles it in the other.
      mocks.llm.mockImplementation(async (prompt: string) => ({
        text: prompt.includes("blog post") ? "Visit coherencedaddy.com/go/loaf today." : "Good bread.",
        provider: "ollama",
        model: "stub",
      }));
      await run("partner:mentions:generate");
      for (const prompt of prompts()) {
        for (const fact of ["LOAF", "Sourdough baked daily", "Ashland, Oregon", "bread, catering"]) {
          expect(prompt).toContain(fact);
        }
        expect(prompt).not.toMatch(/txEcosystem|tokns|Topic:/);
      }
      const made = await contents(id);
      const link = (src: string) => `https://coherencedaddy.com/go/loaf?src=${src}`;
      expect(made.find((m) => m.content_type === "blog_post")!.content).toBe(`Visit ${link("blog")} today.`);
      expect(made.find((m) => m.content_type === "discord")!.content).toBe(`Good bread.\n${link("discord")}`);
      const [row] = (await db.execute(
        sql`SELECT content_mentions FROM partner_companies WHERE id = ${id}::uuid`,
      )) as unknown as Array<{ content_mentions: number }>;
      expect(row.content_mentions).toBe(2);

      // Regenerating a draft keeps it about the partner.
      mocks.llm.mockClear();
      await contentService(db as never).regenerateContent(made[0].id);
      expect(prompts()[0]).toContain("Sourdough baked daily");
    });

    it("adds no tracked link for a partner with no website", async () => {
      const id = await described("nosite", null);
      await run("partner:mentions:generate");
      for (const item of await contents(id)) expect(item.content).not.toContain("/go/");
    });

    it("gives a directory mention the company's description and website", async () => {
      await db.execute(sql`
        INSERT INTO intel_companies (slug, name, category, directory, description, website)
        VALUES ('orbit', 'Orbit Labs', 'l1', 'crypto', 'Satellite data feeds', 'https://orbit.test')`);
      await db.execute(sql`
        INSERT INTO directory_listings (company_id, tier, status, monthly_price_cents)
        SELECT id, 'verified', 'active', 49900 FROM intel_companies WHERE slug = 'orbit'`);
      await run("directory:mentions:generate");
      expect(prompts().length).toBeGreaterThan(0);
      for (const prompt of prompts()) {
        expect(prompt).toContain("Satellite data feeds");
        expect(prompt).toContain("https://orbit.test");
      }
    });
  });

  it("counts only published pieces toward the month's quota", async () => {
    const id = await partner("half", { tier: "proof" });
    await run("partner:mentions:generate");
    await db.execute(sql`
      UPDATE content_items SET status = 'published'
      WHERE id = (SELECT id FROM content_items WHERE partner_id = ${id}::uuid LIMIT 1)`);
    await run("partner:mentions:generate");
    // One was published, so one more is owed; the unpublished draft does not count.
    expect(await items(id)).toHaveLength(3);
  });
});
