import express from "express";
import request from "supertest";
import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { errorHandler } from "../middleware/index.js";
import { partnerDirectoryRoutes, partnerRoutes } from "../routes/partner.js";
import { useLocalServer } from "./helpers/supertest-server.js";

// Follow-up 7 (CD site review, 13 Dec):
//  - GET /api/partner-directory/featured stopped at 20 partners, so a partner
//    past the 20th got no profile page or sitemap entry on the partners site,
//    which builds both from this list. It now returns up to 200, the same cap
//    as the full directory list.
//  - The public list gives `updatedAt`, for the sitemap's lastModified.
//  - A partner's click counts (board metrics and the partner's own dashboard)
//    leave out clicks whose visitor_type is 'agent' (AI crawlers and bots, as
//    routes/partner-go.ts detects them). NULL and 'unknown' rows still count.

vi.mock("../services/partner-onboarding.js", () => ({
  runPartnerOnboarding: vi.fn(),
  prefillPartnerFromWebsite: vi.fn(),
}));
vi.mock("../services/stripe-checkout.js", () => ({ createCheckoutSession: vi.fn() }));
vi.mock("../services/stripe-client.js", () => ({ stripeConfigured: () => true }));
vi.mock("../services/email-templates.js", () => ({ sendTransactional: vi.fn() }));

// Chainable stand-in for the drizzle db (same helper as partner-update-listing).
function fakeDb(rows: unknown[] = []) {
  const calls: Array<{ method: string; args: unknown[] }> = [];
  const chain: any = new Proxy(function () {}, {
    get(_target, prop) {
      if (prop === "then") return (resolve: (v: unknown) => void) => resolve(rows);
      return (...args: unknown[]) => {
        calls.push({ method: String(prop), args });
        return chain;
      };
    },
  });
  return { db: chain, calls };
}

function createApp(db: unknown, isInstanceAdmin = false) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as any).actor = { type: "board", userId: "user-1", companyIds: [], source: "session", isInstanceAdmin };
    next();
  });
  app.use("/api/partners", partnerRoutes(db as any));
  app.use("/api/partner-directory", partnerDirectoryRoutes(db as any));
  app.use(errorHandler);
  return app;
}

const local = useLocalServer();
const dialect = new PgDialect();
const ROW = { id: "p-1", slug: "acme", name: "Acme", industry: "design", website: "https://acme.test", contentMentions: 0 };

// The WHERE of every query that reads partner_clicks, rendered to SQL.
function clickWheres(calls: Array<{ method: string; args: unknown[] }>) {
  return calls
    .filter((c) => c.method === "where" && c.args[0])
    .map((c) => dialect.sqlToQuery(c.args[0] as SQL))
    .filter((q) => q.sql.includes('"partner_clicks"'));
}

describe("public partner directory", () => {
  beforeEach(() => vi.clearAllMocks());

  it("GET /featured returns up to 200 partners, not 20", async () => {
    const { db, calls } = fakeDb([]);
    const res = await request(local.via(createApp(db))).get("/api/partner-directory/featured");
    expect(res.status).toBe(200);
    const limits = calls.filter((c) => c.method === "limit").map((c) => c.args[0]);
    expect(limits).toEqual([200]);
  });

  it("GET / gives each partner's updatedAt for the sitemap", async () => {
    const { db, calls } = fakeDb([]);
    const res = await request(local.via(createApp(db))).get("/api/partner-directory?featured=true");
    expect(res.status).toBe(200);
    const fields = calls.find((c) => c.method === "select")?.args[0] as Record<string, unknown>;
    expect(fields).toHaveProperty("updatedAt");
  });
});

// "Personally visited and verified" is printed by the storefront only when
// handVetted is true. Both public lists carry it; only an admin can set it.
describe("the hand-vetted mark", () => {
  beforeEach(() => vi.clearAllMocks());

  for (const path of ["/api/partner-directory/featured", "/api/partner-directory?featured=true"]) {
    it(`GET ${path} returns handVetted for each partner`, async () => {
      const { db, calls } = fakeDb([]);
      const res = await request(local.via(createApp(db))).get(path);
      expect(res.status).toBe(200);
      const fields = calls.find((c) => c.method === "select")?.args[0] as Record<string, unknown>;
      expect(fields).toHaveProperty("handVetted");
    });
  }

  it("PUT /:slug refuses a handVetted that is not true or false", async () => {
    const { db, calls } = fakeDb([ROW]);
    const res = await request(local.via(createApp(db, true))).put("/api/partners/acme").send({ handVetted: "yes" });
    expect(res.status).toBe(400);
    expect(calls.some((c) => c.method === "update")).toBe(false);
  });

  it("PUT /:slug with handVetted needs an instance admin", async () => {
    const { db, calls } = fakeDb([ROW]);
    const res = await request(local.via(createApp(db))).put("/api/partners/acme").send({ handVetted: true });
    expect(res.status).toBe(403);
    expect(calls.some((c) => c.method === "update")).toBe(false);
  });

  it("a non-admin renaming a partner drops the mark; an instance admin keeps it", async () => {
    for (const [admin, expected] of [[false, false], [true, undefined]] as const) {
      const { db, calls } = fakeDb([ROW]);
      const res = await request(local.via(createApp(db, admin))).put("/api/partners/acme").send({ name: "New Name" });
      expect(res.status).toBe(200);
      const set = calls.find((c) => c.method === "set")?.args[0] as Record<string, unknown>;
      expect(set.handVetted).toBe(expected);
    }
  });

  it("a public sign-up never sets handVetted", async () => {
    const { db, calls } = fakeDb([]);
    await request(local.via(createApp(db)))
      .post("/api/partners/public/enroll")
      .send({ name: "Acme", email: "a@acme.test", website: "https://acme.test", tier: "proof", handVetted: true });
    for (const c of calls.filter((c) => c.method === "values" || c.method === "set")) {
      expect(c.args[0]).not.toHaveProperty("handVetted");
    }
  });
});

describe("a partner's click counts leave out agent clicks", () => {
  beforeEach(() => vi.clearAllMocks());

  for (const [label, path] of [
    ["board metrics", "/api/partners/acme/metrics"],
    ["the partner's own dashboard", "/api/partners/acme/dashboard?token=t-1"],
  ] as const) {
    it(label, async () => {
      const { db, calls } = fakeDb([ROW]);
      const res = await request(local.via(createApp(db))).get(path);
      expect(res.status).toBe(200);
      const wheres = clickWheres(calls);
      expect(wheres).toHaveLength(3); // total, by day, by source
      for (const q of wheres) {
        expect(q.sql).toContain(`"partner_clicks"."visitor_type" is distinct from 'agent'`);
      }
    });
  }
});
