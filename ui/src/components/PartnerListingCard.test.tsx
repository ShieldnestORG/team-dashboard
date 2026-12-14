// @vitest-environment node

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ToastProvider } from "../context/ToastContext";
import { PartnerListingCard } from "./PartnerListingCard";

function render(partner: { slug: string; featured: boolean; featuredOrder: number | null; tagline: string | null; logoUrl: string | null }) {
  return renderToStaticMarkup(
    <QueryClientProvider client={new QueryClient()}>
      <ToastProvider>
        <PartnerListingCard partner={partner} />
      </ToastProvider>
    </QueryClientProvider>,
  );
}

describe("PartnerListingCard", () => {
  it("shows the four public-listing fields with labels and the stored values", () => {
    const html = render({ slug: "acme", featured: true, featuredOrder: 11, tagline: "Calm rooms", logoUrl: "https://a.test/l.png" });
    expect(html).toContain("Show on the partners site");
    expect(html).toContain("Featured order");
    expect(html).toContain("Tagline");
    expect(html).toContain("Logo address");
    expect(html).toContain('value="11"');
    expect(html).toContain('value="Calm rooms"');
    expect(html).toContain('value="https://a.test/l.png"');
    // Radix checkbox renders a button with role=checkbox and aria-checked.
    expect(html).toMatch(/role="checkbox"[^>]*aria-checked="true"/);
    expect(html).toContain("Save listing");
  });

  it("is placed on the partner page's CRM tab", () => {
    // Source check (the repo has no lint; see lib/router-imports.test.ts):
    // rendering the whole PartnerDetail page needs its router and data.
    const src = fs.readFileSync(
      path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../pages/PartnerDetail.tsx"),
      "utf8",
    );
    const crmTab = src.slice(src.indexOf("function CrmTab("), src.indexOf("export function PartnerDetail("));
    expect(crmTab).toMatch(/<PartnerListingCard\b[^>]*partner=\{partner\}/);
  });

  it("renders an unlisted partner with empty fields", () => {
    const html = render({ slug: "acme", featured: false, featuredOrder: null, tagline: null, logoUrl: null });
    expect(html).toMatch(/role="checkbox"[^>]*aria-checked="false"/);
    expect(html).not.toContain('value="null"');
  });
});
