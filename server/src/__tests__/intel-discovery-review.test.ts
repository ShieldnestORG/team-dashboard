// The directory review queue (owner, 2026-12-23: "Build it"). Nothing reaches
// the public directory without an approval by a signed-in dashboard user.

import express from "express";
import request from "supertest";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { useLocalServer } from "./helpers/supertest-server.js";
import { realDbAvailable, startRealTestDb } from "./helpers/real-test-db.js";

// The route file reads the machine key once, when it is first loaded, so the
// key has to be in place before the import below.
const savedKey = vi.hoisted(() => {
  const before = process.env.INTEL_INGEST_KEY;
  process.env.INTEL_INGEST_KEY = "machine-key-for-test";
  return before;
});

// eslint-disable-next-line import/first
import { intelRoutes } from "../routes/intel.js";

const describeDb = realDbAvailable ? describe : describe.skip;
const local = useLocalServer();

describeDb("directory review queue (real SQL)", () => {
  let db!: Awaited<ReturnType<typeof startRealTestDb>>["db"];
  let cleanup: (() => Promise<void>) | null = null;
  let board: express.Express;
  let anon: express.Express;
  let member: express.Express;

  const mk = (actor: unknown) => {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      (req as unknown as { actor: unknown }).actor = actor;
      next();
    });
    app.use("/intel", intelRoutes(db as never));
    return app;
  };

  beforeAll(async () => {
    ({ db, cleanup } = await startRealTestDb("intel-discovery-review-"));
    board = mk({ type: "board", userId: "u1", isInstanceAdmin: true });
    member = mk({ type: "board", userId: "u2", isInstanceAdmin: false, companyIds: [] });
    anon = mk({ type: "none" });
  }, 180_000);

  afterAll(async () => {
    await cleanup?.();
    if (savedKey === undefined) delete process.env.INTEL_INGEST_KEY;
    else process.env.INTEL_INGEST_KEY = savedKey;
  });

  async function queue(slug: string, over: Record<string, unknown> = {}, ago = "1 hour") {
    const body = JSON.stringify({
      name: slug.toUpperCase(),
      slug,
      directory: "devtools",
      category: "devtools-trending",
      description: `About ${slug}`,
      website: `https://github.com/someone/${slug}`,
      score: 3,
      sources: ["github-trending"],
      data_sources: { github_org: "someone" },
      ...over,
    });
    const r = (await db.execute(sql`
      INSERT INTO intel_reports (company_slug, report_type, headline, body, captured_at)
      VALUES ('_discovery', 'discovery', ${slug}, ${body}, now() - ${ago}::interval)
      RETURNING id
    `)) as unknown as Array<{ id: number }>;
    return Number(r[0]!.id);
  }
  const count = async (q: ReturnType<typeof sql>) =>
    Number(((await db.execute(q)) as unknown as Array<{ n: string }>)[0]!.n);

  beforeEach(async () => {
    await db.execute(sql`DELETE FROM intel_reports`);
    await db.execute(sql`DELETE FROM intel_companies_removed`);
    await db.execute(sql`DELETE FROM intel_companies`);
  });

  it("refuses a visitor and the machine ingest key on all four routes", async () => {
    const id = await queue("alpha");
    // Control: the key is real. A route that still takes it answers 200.
    expect((await request(local.via(anon)).get("/intel/nitter/instances").set({ "x-intel-key": "machine-key-for-test" })).status).toBe(200);
    for (const app of [anon]) {
      for (const hdr of [{}, { "x-intel-key": "machine-key-for-test" }, { authorization: "Bearer machine-key-for-test" }]) {
        expect((await request(local.via(app)).get("/intel/discoveries").set(hdr)).status).toBe(401);
        expect((await request(local.via(app)).post(`/intel/discoveries/${id}/approve`).set(hdr)).status).toBe(401);
        expect((await request(local.via(app)).post(`/intel/discoveries/${id}/reject`).set(hdr)).status).toBe(401);
        expect((await request(local.via(app)).post("/intel/discoveries/reject-bulk").set(hdr).send({ ids: [id] })).status).toBe(401);
      }
    }
    expect(await count(sql`SELECT count(*) AS n FROM intel_companies`)).toBe(0);
    expect(await count(sql`SELECT count(*) AS n FROM intel_reports`)).toBe(1);
  });

  it("refuses a signed-in user who is not an instance admin", async () => {
    const id = await queue("alpha");
    expect((await request(local.via(member)).get("/intel/discoveries")).status).toBe(403);
    expect((await request(local.via(member)).post(`/intel/discoveries/${id}/approve`)).status).toBe(403);
    expect((await request(local.via(member)).post(`/intel/discoveries/${id}/reject`)).status).toBe(403);
    expect((await request(local.via(member)).post("/intel/discoveries/reject-bulk").send({ ids: [id] })).status).toBe(403);
    expect(await count(sql`SELECT count(*) AS n FROM intel_companies`)).toBe(0);
    expect(await count(sql`SELECT count(*) AS n FROM intel_companies_removed`)).toBe(0);
    expect(await count(sql`SELECT count(*) AS n FROM intel_reports`)).toBe(1);
  });

  it("rejecting a stale suggestion never hides a company that is listed", async () => {
    const id = await queue("alpha");
    await db.execute(sql`INSERT INTO intel_companies (slug, name, category, directory, description) VALUES ('alpha','A','c','crypto','d')`);
    const res = await request(local.via(board)).post(`/intel/discoveries/${id}/reject`);
    expect(res.body.success).toBe(true);
    expect(await count(sql`SELECT count(*) AS n FROM intel_companies_removed`)).toBe(0);
    expect(await count(sql`SELECT count(*) AS n FROM intel_companies WHERE slug = 'alpha'`)).toBe(1);
    expect(await count(sql`SELECT count(*) AS n FROM intel_reports`)).toBe(0);
  });

  it("lists one row per project, newest first, without listed or removed ones", async () => {
    await queue("alpha", {}, "3 days");
    const newestAlpha = await queue("alpha", { description: "newest alpha text" }, "1 hour");
    await queue("beta", { directory: "crypto" }, "2 hours");
    await queue("listed");
    await queue("gone");
    await db.execute(sql`INSERT INTO intel_companies (slug, name, category, directory, description) VALUES ('listed','L','c','crypto','d')`);
    await db.execute(sql`INSERT INTO intel_companies_removed (slug, name, category, directory, description) VALUES ('gone','G','c','crypto','d')`);

    const res = await request(local.via(board)).get("/intel/discoveries");
    expect(res.status).toBe(200);
    expect(res.body.total).toBe(2);
    expect(res.body.discoveries.map((d: { slug: string }) => d.slug)).toEqual(["alpha", "beta"]);
    const alpha = res.body.discoveries[0];
    expect(alpha).toMatchObject({ id: newestAlpha, timesSeen: 2, description: "newest alpha text", githubOrg: "someone", score: 3 });
    expect(alpha.sources).toEqual(["github-trending"]);

    const crypto = await request(local.via(board)).get("/intel/discoveries?directory=crypto");
    expect(crypto.body.discoveries.map((d: { slug: string }) => d.slug)).toEqual(["beta"]);
    const search = await request(local.via(board)).get("/intel/discoveries?q=newest%20alpha");
    expect(search.body.total).toBe(1);
    // A % typed into the search box is a plain character, not "match anything".
    expect((await request(local.via(board)).get("/intel/discoveries?q=%25")).body.total).toBe(0);
    const page = await request(local.via(board)).get("/intel/discoveries?limit=1&offset=1");
    expect(page.body.total).toBe(2);
    expect(page.body.discoveries.map((d: { slug: string }) => d.slug)).toEqual(["beta"]);
  });

  it("approve lists the project and clears every queued copy of it", async () => {
    await queue("alpha", {}, "3 days");
    const id = await queue("alpha");
    const other = await queue("beta");
    const res = await request(local.via(board)).post(`/intel/discoveries/${id}/approve`);
    expect(res.body).toEqual({ success: true, slug: "alpha" });
    expect(await count(sql`SELECT count(*) AS n FROM intel_companies WHERE slug = 'alpha'`)).toBe(1);
    expect(await count(sql`SELECT count(*) AS n FROM intel_reports WHERE body::jsonb->>'slug' = 'alpha'`)).toBe(0);
    expect(await count(sql`SELECT count(*) AS n FROM intel_reports WHERE id = ${other}`)).toBe(1);
  });

  it("reject remembers the project so it is never suggested or approved again", async () => {
    await queue("alpha", {}, "3 days");
    const id = await queue("alpha");
    const res = await request(local.via(board)).post(`/intel/discoveries/${id}/reject`);
    expect(res.body).toEqual({ success: true, slug: "alpha" });
    expect(await count(sql`SELECT count(*) AS n FROM intel_reports`)).toBe(0);
    expect(await count(sql`SELECT count(*) AS n FROM intel_companies_removed WHERE slug = 'alpha' AND removed_reason LIKE 'rejected%'`)).toBe(1);

    const again = await queue("alpha");
    const approve = await request(local.via(board)).post(`/intel/discoveries/${again}/approve`);
    expect(approve.body.success).toBe(false);
    expect(await count(sql`SELECT count(*) AS n FROM intel_companies`)).toBe(0);
    expect((await request(local.via(board)).get("/intel/discoveries")).body.total).toBe(0);
  });

  it("bulk reject takes 1 to 100 whole numbers and nothing else", async () => {
    const a = await queue("alpha");
    const b = await queue("beta");
    await queue("gamma");
    for (const ids of [undefined, [], "1", [1.5], ["1; DROP TABLE intel_reports"], [-1], Array.from({ length: 101 }, (_, i) => i + 1)]) {
      expect((await request(local.via(board)).post("/intel/discoveries/reject-bulk").send({ ids })).status, JSON.stringify(ids)?.slice(0, 40)).toBe(400);
    }
    expect(await count(sql`SELECT count(*) AS n FROM intel_reports`)).toBe(3);
    const res = await request(local.via(board)).post("/intel/discoveries/reject-bulk").send({ ids: [a, b, 999999] });
    expect(res.body).toEqual({ success: true, rejected: 2 });
    expect((await request(local.via(board)).get("/intel/discoveries")).body.discoveries.map((d: { slug: string }) => d.slug)).toEqual(["gamma"]);
  });

  it("a bad id is refused without touching the table", async () => {
    await queue("alpha");
    for (const bad of ["abc", "1e3", "0", "-4", "12abc"]) {
      expect((await request(local.via(board)).post(`/intel/discoveries/${bad}/approve`)).status, bad).toBe(400);
      expect((await request(local.via(board)).post(`/intel/discoveries/${bad}/reject`)).status, bad).toBe(400);
    }
    expect(await count(sql`SELECT count(*) AS n FROM intel_reports`)).toBe(1);
  });
});
