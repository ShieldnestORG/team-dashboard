import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";
import { IntelBillingSuccess } from "./IntelBillingSuccess";
import { IntelPricing } from "./IntelPricing";

// The public Intel API pages may only say what is true: no plan includes a
// directory listing, a lost key cannot be shown, and opening /billing/success
// proves no payment.

vi.mock("@tanstack/react-query", () => ({
  useQuery: () => ({ data: { plans: [] }, isLoading: false }),
}));
vi.mock("@/components/CalendlyWidget", () => ({ CalendlyWidget: () => null }));

const render = (page: React.ReactElement, url: string) =>
  renderToStaticMarkup(<MemoryRouter initialEntries={[url]}>{page}</MemoryRouter>);

describe("IntelPricing", () => {
  const html = render(<IntelPricing />, "/intel/pricing");

  it("does not say a directory placement comes with a plan", () => {
    expect(html).not.toContain("Directory placement bundled");
  });

  it("does not offer to show a subscriber their key", () => {
    expect(html).toContain("Check your usage");
    expect(html).not.toContain("View your key");
  });
});

describe("IntelBillingSuccess", () => {
  it("claims no payment to a visitor without a checkout session", () => {
    const html = render(<IntelBillingSuccess />, "/billing/success");
    expect(html).not.toContain("Subscription confirmed");
    expect(html).not.toContain("has been sent");
    expect(html).toContain("Check your usage</h1>");
    expect(html).toContain("Paste your API key");
    expect(html).toContain("hello@coherencedaddy.com");
  });

  it("says the key follows a confirmed payment when returning from checkout", () => {
    const html = render(<IntelBillingSuccess />, "/billing/success?session_id=cs_test_x");
    expect(html).not.toContain("Subscription confirmed");
    expect(html).not.toContain("has been sent");
    expect(html).toContain("Thank you</h1>");
    expect(html).toContain("Once your payment is confirmed");
    expect(html).toContain("hello@coherencedaddy.com");
  });
});
