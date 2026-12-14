import { describe, expect, it } from "vitest";
import { PRODUCT_GUIDES } from "./products";

// Partner Network tier cards in the affiliate guide must match the public
// pricing page (coherencedaddy.com/partners-pricing, read 2026-12-14:
// Proof 2, Performance 8, Premium 20 content mentions a month) and must not
// promise a microsite to every partner: owner decision CP7b, "Keep it for
// businesses with no website".
function partnerTiers() {
  const guide = PRODUCT_GUIDES.find((g) => g.slug === "partner-network");
  if (!guide) throw new Error("partner-network guide missing");
  for (const step of guide.steps) {
    if (step.visual?.kind === "tier-cards") return step.visual.tiers;
  }
  throw new Error("partner-network tier cards missing");
}

describe("affiliate guide: Partner Network tiers", () => {
  it("states the mention counts of the public pricing page", () => {
    const blurbs = Object.fromEntries(partnerTiers().map((t) => [t.name, t.blurb ?? ""]));
    expect(blurbs.Proof).toMatch(/\b2 mentions\/mo\b/);
    expect(blurbs.Performance).toMatch(/\b8 mentions\/mo\b/);
    expect(blurbs.Premium).toMatch(/\b20 mentions\/mo\b/);
  });

  it("keeps the prices", () => {
    expect(partnerTiers().map((t) => `${t.name} ${t.price}`)).toEqual([
      "Proof $49/mo",
      "Performance $149/mo",
      "Premium $499/mo",
    ]);
  });

  it("offers a microsite only to a business with no website of its own", () => {
    const text = partnerTiers()
      .map((t) => t.blurb ?? "")
      .join(" ");
    expect(text).not.toMatch(/own microsite page/i);
    for (const blurb of text.split(/(?<=\.)\s+/)) {
      if (/microsite/i.test(blurb)) expect(blurb).toMatch(/no website/i);
    }
    expect(text).toMatch(/microsite/i);
  });
});
