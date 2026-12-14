// @vitest-environment node

import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { EMPTY_FORM, PartnerForm, TIERS } from "./PartnerForm";

// The admin tier dropdown must offer the tiers that are sold and billed:
// the pricing page, the checkout price map (server/src/routes/partner.ts) and
// the monthly mention quotas (server/src/services/partner-fulfillment-crons.ts)
// all use proof / performance / premium. "partner" billed Proof and got 0
// mentions (2026-12-13).

function render(tier: string) {
  return renderToStaticMarkup(
    <PartnerForm initial={{ ...EMPTY_FORM, tier }} onSave={() => {}} onCancel={() => {}} saving={false} />,
  );
}

describe("PartnerForm tier dropdown", () => {
  it("offers exactly the sold tiers", () => {
    expect([...TIERS]).toEqual(["proof", "performance", "premium"]);
  });

  it("renders a Performance option and no 'partner' option for a normal row", () => {
    const html = render("performance");
    expect(html).toContain('<option value="performance" selected="">');
    expect(html).not.toContain('value="partner"');
  });

  it("shows an old stored tier as itself, marked as not sold, instead of silently showing Proof", () => {
    const html = render("partner");
    expect(html).toMatch(/<option value="partner" selected="">partner \(not sold[^<]*\)<\/option>/);
    expect(html).toContain('<option value="performance">');
  });
});
