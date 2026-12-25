import { readFileSync, readdirSync } from "node:fs";
import express from "express";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { pricingRoutes } from "../routes/pricing.js";
import { LISTING_TIERS } from "../services/directory-listings.js";
import { TIER_QUOTA } from "../services/partner-fulfillment-crons.js";
import { formatAmount, getPlan, getProduct, priceCatalog } from "../services/price-catalog.js";
import { VOICE_ADDON_TIER_SECONDS } from "../services/voice-budget.js";
import { useLocalServer } from "./helpers/supertest-server.js";

// Drift test: the catalog must equal the plan seeds and the code constants that
// charge or enforce. Where a constant is not exported, or an amount is written
// only in a doc, the source text is parsed.

const local = useLocalServer();

const ROOT = new URL("../../../", import.meta.url);
const read = (path: string) => readFileSync(new URL(path, ROOT), "utf8");

function one(path: string, pattern: RegExp): number {
  const match = read(path).match(pattern);
  if (!match) throw new Error(`${path}: nothing matches ${pattern}`);
  return Number(match[1].replaceAll(",", "").replaceAll("_", ""));
}

type Row = { slug: string; amount_cents: number; interval: string; limits?: object };
const row = (slug: string, amount_cents: number, interval: string, limits?: object): Row =>
  limits ? { slug, amount_cents, interval, limits } : { slug, amount_cents, interval };

const MIGRATIONS = "packages/db/src/migrations/";

function siteScore(): Row[] {
  const pattern =
    /'(\w+)',\s*'[^']*',\s*'\w+',\s*'(one_time|monthly|annual)',\s*(\d+),\s*'price_\w+',\s*'(\{[^']*\})'::jsonb/g;
  const intervals: Record<string, string> = { one_time: "one_time", monthly: "month", annual: "year" };
  const names: Record<string, string> = {
    domains: "domains",
    aiPagesPerMonth: "page_drafts_per_month",
    schemaImplsPerMonth: "schema_drafts_per_month",
    competitorDomains: "competitor_domains",
  };
  return [...read(`${MIGRATIONS}0088_creditscore.sql`).matchAll(pattern)].map(
    ([, slug, interval, cents, json]) => {
      const limits = Object.fromEntries(
        Object.entries(JSON.parse(json) as Record<string, unknown>)
          .filter(([key]) => key in names)
          .map(([key, value]) => [names[key], value]),
      );
      return row(slug, Number(cents), intervals[interval], Object.keys(limits).length ? limits : undefined);
    },
  );
}

function bundles(): Row[] {
  const pattern = /\(\s*'(\w+)',\s*'[^']+',\s*(\d+),\s*(\d+),/g;
  return [...read(`${MIGRATIONS}0087_bundle_entitlements.sql`).matchAll(pattern)].flatMap(
    ([, slug, monthly, annual]) => [
      row(slug, Number(monthly), "month"),
      row(`${slug}_annual`, Number(annual), "month", { billed: "annually" }),
    ],
  );
}

function intel(): Row[] {
  const pattern = /\('(\w+)',\s*'\w+',\s*(\d+),\s*(\d+),\s*(\d+),\s*(\d+)\)/g;
  return [...read(`${MIGRATIONS}0067_intel_billing.sql`).matchAll(pattern)].map(
    ([, slug, quota, rate, overage, cents]) =>
      row(slug, Number(cents), "month", {
        requests_per_month: Number(quota),
        rate_limit_per_min: Number(rate),
        overage_cents_per_1k: Number(overage),
      }),
  );
}

function education(config: "PLAN_PRICE_CONFIG" | "STANDARD_PRICE_CONFIG"): Row[] {
  const cents = (plan: string) =>
    one(
      "server/src/routes/university-checkout.ts",
      new RegExp(`const ${config}\\b[\\s\\S]*?\\[${plan}\\]: \\{[\\s\\S]*?defaultCents: (\\d+)`),
    );
  return [
    row("monthly", cents("PLAN_MONTHLY"), "month"),
    row("annual", cents("PLAN_ANNUAL"), "year"),
  ];
}

function expected(): Record<string, Row[]> {
  const voice = (slug: string, envName: string) =>
    row(slug, 100 * one("docs/deploy/env-vars.md", new RegExp(`\`${envName}\`.*\\(\\$(\\d+)\\)`)), "month", {
      voice_seconds_per_month: VOICE_ADDON_TIER_SECONDS[slug],
    });
  const partner = (slug: string, label: string) =>
    row(slug, 100 * one("docs/products/partner-network-prd.md", new RegExp(`\\*\\*${label}\\*\\* \\| \\$([\\d,]+)/mo`)), "month", {
      mentions_per_month: TIER_QUOTA[slug],
    });
  const agent = (label: string) =>
    row(label.toLowerCase(), 100 * one("docs/products/agents-product-prd.md", new RegExp(`\\*\\*${label}\\*\\* \\| \\$([\\d,]+)/mo`)), "month");

  return {
    "site-score": siteScore(),
    bundles: bundles(),
    "intel-api": intel(),
    "coherent-education": education("STANDARD_PRICE_CONFIG"),
    "coherent-education-founding": education("PLAN_PRICE_CONFIG"),
    "voice-addon": [voice("1hr", "VOICE_ADDON_PRICE_1HR"), voice("2p5hr", "VOICE_ADDON_PRICE_2P5HR")],
    watchtower: [
      row(
        "monthly",
        one("server/src/routes/watchtower-admin.ts", /WATCHTOWER_MONTHLY_PRICE_CENTS = (\d+)/),
        "month",
        { prompts: one("server/src/routes/watchtower-checkout.ts", /ROUTE_PROMPT_CAP = (\d+)/) },
      ),
    ],
    "directory-listings": Object.values(LISTING_TIERS).map((t) => row(t.slug, t.monthlyPriceCents, "month")),
    "partner-network": [
      partner("proof", "Proof"),
      partner("performance", "Performance"),
      partner("premium", "Premium"),
    ],
    // No source in this repo (the storefront holds it); pinned here by hand.
    "aeo-pack": [row("aeo_pack", 4900, "one_time")],
    "llms-txt-generator": [
      row(
        "llms_txt_generator_one_time",
        100 * one("docs/products/llms-txt-generator.md", /Standalone one-time \| \*\*\$(\d+)\*\*/),
        "one_time",
      ),
    ],
    agents: ["Starter", "Growth", "Pro", "Command"].map(agent),
  };
}

describe("price catalog drift", () => {
  it("equals the plan seeds and the code constants", () => {
    const actual = Object.fromEntries(
      priceCatalog.products.map((p) => [
        p.id,
        p.plans.map((plan) => row(plan.slug, plan.amount_cents, plan.interval, plan.limits)),
      ]),
    );
    expect(actual).toEqual(expected());
  });

  it("matches the other copies of an amount or limit in the code", () => {
    const amount = (product: string, plan: string) => getPlan(product, plan)!.amount_cents;
    const limit = (plan: string, key: string) => getPlan("site-score", plan)!.limits![key];
    const founding = "coherent-education-founding";

    expect(one("server/src/services/university-referrals.ts", /const DUES_CENTS = (\d+)/)).toBe(
      amount(founding, "monthly"),
    );
    expect(
      one("server/src/services/university-referrals.ts", /"university_annual" \? (\d+) : DUES_CENTS/),
    ).toBe(amount(founding, "annual"));
    expect(one("scripts/setup-watchtower-stripe-product.ts", /const AMOUNT_CENTS = (\d+)/)).toBe(
      amount("watchtower", "monthly"),
    );
    for (const [file, name, key] of [
      ["creditscore-content-agent.ts", "DRAFTS_PER_TIER", "page_drafts_per_month"],
      ["creditscore-schema-agent.ts", "IMPLS_PER_TIER", "schema_drafts_per_month"],
    ]) {
      for (const [tier, plan] of [["growth", "growth_monthly"], ["pro", "pro_monthly"]]) {
        const quota = one(`server/src/services/${file}`, new RegExp(`${name}[^{]*\\{[^}]*?\\b${tier}: (\\d+)`));
        expect(limit(plan, key)).toBe(quota);
      }
    }
  });

  it("knows of every migration that writes a plan table", () => {
    const writers = readdirSync(new URL(MIGRATIONS, ROOT))
      .filter((f) => f.endsWith(".sql"))
      .filter((f) => /(insert into|update)\s+"?(creditscore|bundle|intel)_plans\b/i.test(read(MIGRATIONS + f)))
      .sort();
    // A new one changes a price the seeds above no longer show: parse it too.
    expect(writers).toEqual([
      "0067_intel_billing.sql",
      "0087_bundle_entitlements.sql",
      "0088_creditscore.sql",
    ]);
  });
});

describe("price catalog helpers and route", () => {
  it("looks up products and plans and formats amounts", () => {
    expect(getProduct("watchtower")?.name).toBe("Watchtower");
    expect(getProduct("nope")).toBeUndefined();
    expect(getPlan("site-score", "nope")).toBeUndefined();
    expect([0, 4900, 118800, 1950].map(formatAmount)).toEqual(["$0", "$49", "$1,188", "$19.50"]);
  });

  it("serves the committed public cut, cacheable, without sign-in", async () => {
    const app = express();
    app.use("/api/pricing", pricingRoutes());
    const res = await request(local.via(app)).get("/api/pricing/catalog");
    expect(res.status).toBe(200);
    expect(res.headers["cache-control"]).toBe("public, max-age=300");
    expect(res.text).toBe(read("packages/shared/src/pricing-catalog.public.json"));
    expect(res.headers["content-type"]).toMatch(/^application\/json/);
    expect(res.text).not.toMatch(/"(charged_from|verified)":/);
    const ids = (c: { products: { id: string }[] }) => c.products.map((p) => p.id);
    expect(ids(res.body)).toEqual(ids(priceCatalog));
    expect(read("server/src/app.ts")).toContain('api.use("/pricing", pricingRoutes());');
  });

  it("holds no Stripe price id", () => {
    expect(read("packages/shared/src/pricing-catalog.json")).not.toMatch(/price_1/);
  });
});
