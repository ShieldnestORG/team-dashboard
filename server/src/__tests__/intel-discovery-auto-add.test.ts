import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { shouldAutoAdd } from "../services/intel-discovery.js";

// Audit findings directory-1 and directory-2 (2026-12-22): one GitHub repo
// tagged with two of the searched topics reached the auto-add score by itself
// and went straight onto the public directory.
describe("directory discovery: nothing adds itself", () => {
  it.each([
    [{ score: 3, sources: ["github-trending", "github-trending"] }],
    [{ score: 4, sources: ["coingecko-trending", "github-trending"] }],
    [{ score: 99, sources: ["coingecko-trending", "github-trending", "github-trending"] }],
  ])("%j goes to the review queue", (candidate) => {
    expect(shouldAutoAdd(candidate)).toBe(false);
  });
});

describe("a removed entry stays off the public surfaces", () => {
  const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), "utf8");

  it("the public feed leaves out pending discoveries and removed entries", () => {
    const feed = read("../routes/intel.ts");
    const query = feed.slice(feed.indexOf('router.get("/feed"'), feed.indexOf("Intel feed error"));
    expect(query).toContain("r.report_type <> 'discovery'");
    expect(query).toContain("intel_companies_removed");
  });

  it("price, news and social for a slug check the removed table", () => {
    const svc = read("../services/intel.ts");
    for (const fn of ["getPriceHistory", "getCompanyNews", "getCompanySocial"]) {
      const body = svc.slice(svc.indexOf(`async function ${fn}`), svc.indexOf(`async function ${fn}`) + 1200);
      expect(body, fn).toContain("intel_companies_removed");
    }
  });

  it("the job does not queue a project that is already waiting for review", () => {
    const disc = read("../services/intel-discovery.ts");
    const known = disc.slice(disc.indexOf("SELECT slug FROM intel_companies\n"), disc.indexOf("SELECT slug FROM intel_companies\n") + 400);
    expect(known).toContain("report_type = 'discovery'");
  });

  it("approve and seed both look at the removed table", () => {
    const disc = read("../services/intel-discovery.ts");
    expect(disc.slice(disc.indexOf("async function approveDiscovery"))).toContain("intel_companies_removed");
    const svc = read("../services/intel.ts");
    expect(svc.slice(svc.indexOf("async function seedCompanies"), svc.indexOf("async function seedCompanies") + 600)).toContain("intel_companies_removed");
  });
});
