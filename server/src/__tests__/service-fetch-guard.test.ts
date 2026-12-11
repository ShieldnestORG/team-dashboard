/**
 * Services that fetch a URL they did not choose (crawlee fallback, partner
 * onboarding, partner site health) must refuse internal targets before any
 * network I/O. DNS, fetch and the crawler are mocked.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const dnsTable = vi.hoisted(() => new Map<string, string[]>());
vi.mock("node:dns/promises", () => ({
  lookup: vi.fn(async (host: string) => {
    const addrs = dnsTable.get(host) ?? ["93.184.216.34"];
    return addrs.map((address) => ({ address, family: address.includes(":") ? 6 : 4 }));
  }),
}));

const crawlerRuns = vi.hoisted(() => ({ constructed: 0, hooks: [] as unknown[][] }));
vi.mock("crawlee", () => ({
  PlaywrightCrawler: class {
    constructor(opts: { preNavigationHooks?: unknown[] }) {
      crawlerRuns.constructed++;
      crawlerRuns.hooks.push(opts.preNavigationHooks ?? []);
    }
    async run(): Promise<void> {}
    async teardown(): Promise<void> {}
  },
}));
vi.mock("turndown", () => ({ default: class { turndown(h: string) { return h; } } }));

const sendAlert = vi.hoisted(() => vi.fn(async () => {}));
vi.mock("../services/alerting.ts", () => ({ sendAlert }));

import { crawleeScrape } from "../services/crawlee-fallback.ts";
import { prefillPartnerFromWebsite } from "../services/partner-onboarding.ts";
import { checkPartnerSiteHealth } from "../services/partner-reports.ts";

const INTERNAL = [
  "http://127.0.0.1:3100/",
  "http://100.67.128.51:8080/",
  "http://169.254.169.254/latest/meta-data/",
  "file:///opt/team-dashboard/.env.production",
];

let originalFetch: typeof fetch;
let fetchMock: ReturnType<typeof vi.fn>;
beforeEach(() => {
  originalFetch = globalThis.fetch;
  fetchMock = vi.fn(async () => new Response("SECRET", { status: 200 }));
  globalThis.fetch = fetchMock as unknown as typeof fetch;
  dnsTable.clear();
  crawlerRuns.constructed = 0;
  crawlerRuns.hooks = [];
  sendAlert.mockClear();
  process.env.CRAWLEE_FALLBACK_ENABLED = "true";
});
afterEach(() => {
  globalThis.fetch = originalFetch;
  delete process.env.CRAWLEE_FALLBACK_ENABLED;
});

describe("crawleeScrape", () => {
  it.each(INTERNAL)("refuses %s without starting a browser", async (url) => {
    expect(await crawleeScrape(url)).toBeNull();
    expect(crawlerRuns.constructed).toBe(0);
  });

  it("starts the crawler for a public URL, with the browser guard installed", async () => {
    await crawleeScrape("https://public.test/");
    expect(crawlerRuns.constructed).toBe(1);
    expect(crawlerRuns.hooks[0]!.length).toBe(1);
  });
});

describe("prefillPartnerFromWebsite", () => {
  it.each(INTERNAL)("never sends %s to the scraper", async (url) => {
    await expect(prefillPartnerFromWebsite(url)).rejects.toThrow(/public http\(s\) address/);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(crawlerRuns.constructed).toBe(0);
  });
});

describe("checkPartnerSiteHealth", () => {
  function dbWith(siteUrls: string[]): any {
    const rows = siteUrls.map((siteUrl, i) => ({ name: `P${i}`, slug: `p${i}`, siteUrl }));
    const chain: any = { from: () => chain, where: () => Promise.resolve(rows) };
    return { select: () => chain };
  }

  it("does not request internal site URLs and reports them as down", async () => {
    fetchMock.mockImplementation(async () => new Response(null, { status: 200 }));
    await checkPartnerSiteHealth(dbWith([...INTERNAL, "https://public.test/"]));
    const requested = fetchMock.mock.calls.map((c) => String(c[0]));
    expect(requested).toEqual(["https://public.test/"]);
    expect(sendAlert).toHaveBeenCalledTimes(INTERNAL.length);
  });

  it("does not follow a redirect from a public site to an internal address", async () => {
    fetchMock.mockImplementation(async (url: RequestInfo | URL) =>
      String(url) === "https://public.test/"
        ? new Response(null, { status: 302, headers: { location: "http://127.0.0.1:3100/x" } })
        : new Response("SECRET", { status: 200 }),
    );
    await checkPartnerSiteHealth(dbWith(["https://public.test/"]));
    expect(fetchMock.mock.calls.map((c) => String(c[0]))).toEqual(["https://public.test/"]);
  });
});
