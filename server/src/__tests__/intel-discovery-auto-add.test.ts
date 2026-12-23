import { describe, expect, it } from "vitest";
import { shouldAutoAdd } from "../services/intel-discovery.js";

// Audit finding directory-2 (2026-12-22): one GitHub repo tagged with two of
// the searched topics reached the auto-add score by itself and went straight
// onto the public directory.
describe("directory discovery: what may add itself", () => {
  it("a repo found twice by the same source is queued for review, whatever its score", () => {
    expect(shouldAutoAdd({ score: 3, sources: ["github-trending", "github-trending"] })).toBe(false);
    expect(shouldAutoAdd({ score: 9, sources: ["github-trending", "github-trending", "github-trending"] })).toBe(false);
  });

  it("a project found by two different sources is added", () => {
    expect(shouldAutoAdd({ score: 4, sources: ["coingecko-trending", "github-trending"] })).toBe(true);
  });

  it("two sources with a score under the threshold is still queued", () => {
    expect(shouldAutoAdd({ score: 2, sources: ["coingecko-trending", "github-trending"] })).toBe(false);
  });
});
