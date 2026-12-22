// PDS-01: the public intel company list and detail returned every column,
// including contact_email / contact_name / contact_notes.

import express from "express";
import request from "supertest";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { intelRoutes } from "../routes/intel.js";
import { useLocalServer } from "./helpers/supertest-server.js";
import { realDbAvailable, startRealTestDb } from "./helpers/real-test-db.js";

const describeDb = realDbAvailable ? describe : describe.skip;
const local = useLocalServer();

describeDb("public intel company endpoints (real SQL)", () => {
  let db!: Awaited<ReturnType<typeof startRealTestDb>>["db"];
  let cleanup: (() => Promise<void>) | null = null;
  let app: express.Express;

  beforeAll(async () => {
    ({ db, cleanup } = await startRealTestDb("audit-intel-public-"));
    await db.execute(sql`
      INSERT INTO intel_companies (slug, name, category, directory, description, website, twitter_handle,
                                   contact_email, contact_name, contact_notes, contact_source, contact_verified_at)
      VALUES ('zz-acme', 'Acme', 'l1', 'crypto', 'd', 'https://acme.test', 'acme',
              'buyer@acme.test', 'Buyer Person', 'private note', 'self_serve', now())`);
    app = express();
    app.use(express.json());
    app.use("/api/intel", intelRoutes(db as never));
  }, 180_000);

  afterAll(async () => {
    await cleanup?.();
  });

  const PUBLIC_KEYS = [
    "id", "slug", "name", "category", "directory", "description", "website",
    "coingecko_id", "github_org", "subreddit", "twitter_handle", "rss_feeds", "created_at",
  ];

  async function columnNames() {
    const rows = (await db.execute(sql`
      SELECT column_name FROM information_schema.columns WHERE table_name = 'intel_companies'
    `)) as unknown as Array<{ column_name: string }>;
    return rows.map((r) => r.column_name);
  }

  it.each(["", "?directory=crypto"])("GET /companies%s returns no contact_* key and keeps the rest", async (qs) => {
    const res = await request(local.via(app)).get(`/api/intel/companies${qs}`);
    expect(res.status).toBe(200);
    const row = res.body.companies.find((c: { slug: string }) => c.slug === "zz-acme");
    expect(Object.keys(row).filter((k) => k.startsWith("contact"))).toEqual([]);
    expect(JSON.stringify(res.body)).not.toContain("buyer@acme.test");
    expect(Object.keys(row).sort()).toEqual([...PUBLIC_KEYS, "featured", "listing_tier"].sort());
  });

  it("the public list is every table column except the contact_* ones", async () => {
    const expected = (await columnNames()).filter((c) => !c.startsWith("contact_"));
    expect([...PUBLIC_KEYS].sort()).toEqual(expected.sort());
  });

  it("GET /company/:slug returns no contact* key (camelCase kept)", async () => {
    const res = await request(local.via(app)).get("/api/intel/company/zz-acme");
    expect(res.status).toBe(200);
    expect(Object.keys(res.body.company).filter((k) => k.startsWith("contact"))).toEqual([]);
    expect(JSON.stringify(res.body)).not.toContain("buyer@acme.test");
    expect(Object.keys(res.body.company).sort()).toEqual(
      [
        "id", "slug", "name", "category", "directory", "description", "website",
        "coingeckoId", "githubOrg", "subreddit", "twitterHandle", "rssFeeds", "createdAt",
      ].sort(),
    );
  });

  it.each(["", "?directory=crypto&"])("orders boosted, then other paid listings, then the rest (%s)", async (qs) => {
    await db.execute(sql`
      INSERT INTO intel_companies (slug, name, category, directory, description) VALUES
        ('o-free', 'A Free', 'l1', 'crypto', 'd'), ('o-featured', 'B Featured', 'l1', 'crypto', 'd'),
        ('o-verified', 'C Verified', 'l1', 'crypto', 'd'), ('o-boosted', 'D Boosted', 'l1', 'crypto', 'd')
      ON CONFLICT (slug) DO NOTHING`);
    await db.execute(sql`
      INSERT INTO directory_listings (company_id, tier, status, monthly_price_cents)
      SELECT c.id, t.tier, 'active', 100 FROM intel_companies c
      JOIN (VALUES ('o-featured', 'featured'), ('o-verified', 'verified'), ('o-boosted', 'boosted')) AS t(slug, tier)
        ON t.slug = c.slug
      WHERE NOT EXISTS (SELECT 1 FROM directory_listings l WHERE l.company_id = c.id)`);
    const res = await request(local.via(app)).get(`/api/intel/companies${qs || "?"}limit=50`);
    const order = res.body.companies.map((c: { slug: string }) => c.slug).filter((s: string) => s.startsWith("o-"));
    expect(order).toEqual(["o-boosted", "o-featured", "o-verified", "o-free"]);
  });
});
