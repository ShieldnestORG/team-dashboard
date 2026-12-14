import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { DirectoryPricing } from "./DirectoryPricing";

// Public pricing route. Owner decision CP7b ("Keep it for businesses with no
// website"): the free partner microsite is only for a partner with no website
// of its own, so the Partner Network card must not offer every business "a
// full partner microsite".
describe("DirectoryPricing: Partner Network card", () => {
  const html = renderToStaticMarkup(<DirectoryPricing />);

  it("does not offer a microsite to every business", () => {
    expect(html).not.toContain("Want a full partner microsite?");
  });

  it("says the microsite is only for a business with no website of its own", () => {
    expect(html).toMatch(/microsite[^<]*no website of (its|their) own|no website of (its|their) own[^<]*microsite/i);
  });

  it("still links to the Partner Network inquiry", () => {
    expect(html).toContain("Inquire about the Partner Network");
  });
});
