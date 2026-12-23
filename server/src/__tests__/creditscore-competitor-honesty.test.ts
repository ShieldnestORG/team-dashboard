import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { pickCompetitorDomains, scoreCompetitors, type AuditResult } from "../routes/audit.ts";

// Audit finding SS-2 (2026-12-22): competitor scores were Math.random() between
// 55 and 84, shown on the free audit page and sold in the $19 report.

const auditSource = readFileSync(
  fileURLToPath(new URL("../routes/audit.ts", import.meta.url)),
  "utf8",
);

function result(score: number, pagesScraped: number): AuditResult {
  const rawData = Array.from({ length: pagesScraped }, () => ({ markdown: "x".repeat(400) }));
  return { score, pagesScraped, rawData } as unknown as AuditResult;
}

describe("competitor scores are never invented", () => {
  it("the audit route contains no random number source", () => {
    expect(auditSource).not.toMatch(/Math\.random\s*\(/);
  });

  it("a competitor gets the score of its own real audit", async () => {
    const scores = await scoreCompetitors(["a.com", "b.com"], async (url) =>
      url === "https://a.com" ? result(61, 4) : result(88, 2),
    );
    expect(scores).toEqual([
      { domain: "a.com", score: 61 },
      { domain: "b.com", score: 88 },
    ]);
  });

  it("a failed or empty competitor audit leaves the score null", async () => {
    const scores = await scoreCompetitors(["down.com", "empty.com"], async (url) =>
      url === "https://down.com" ? null : result(30, 0),
    );
    expect(scores).toEqual([
      { domain: "down.com", score: null },
      { domain: "empty.com", score: null },
    ]);
  });

  it("audits at most five competitors", async () => {
    const seen: string[] = [];
    await scoreCompetitors(["1.com", "2.com", "3.com", "4.com", "5.com", "6.com"], async (url) => {
      seen.push(url);
      return result(50, 1);
    });
    expect(seen).toHaveLength(5);
  });
});

describe("pickCompetitorDomains", () => {
  const results = [
    { url: "https://www.example.com/pricing" },
    { url: "https://blog.example.com/vs" },
    { url: "https://www.reddit.com/r/saas/comments/1" },
    { url: "https://www.g2.com/products/example/competitors" },
    { url: "not a url" },
    { url: "https://www.rival-one.com/" },
    { url: "https://rival-one.com/features" },
    { url: "https://app.rival-two.io/x" },
  ];

  it("keeps real competitor hosts only: not the site itself, not review or social sites, no duplicates", () => {
    expect(pickCompetitorDomains(results, "example.com")).toEqual([
      "rival-one.com",
      "app.rival-two.io",
    ]);
  });

  it("treats the audited site's www form as the same site", () => {
    expect(pickCompetitorDomains([{ url: "https://example.com/" }], "www.example.com")).toEqual([]);
  });

  it("drops bare IP addresses (never audited, never listed)", () => {
    expect(
      pickCompetitorDomains(
        [
          { url: "http://169.254.169.254/latest/meta-data" },
          { url: "https://10.0.0.5/admin" },
          { url: "http://[::1]:8080/" },
          { url: "https://rival.com/" },
        ],
        "example.com",
      ),
    ).toEqual(["rival.com"]);
  });

  it("respects the cap", () => {
    const many = Array.from({ length: 9 }, (_, i) => ({ url: `https://c${i}.com/` }));
    expect(pickCompetitorDomains(many, "example.com")).toHaveLength(5);
  });
});
