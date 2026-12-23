import { afterEach, describe, expect, it, vi } from "vitest";

// What an audit may hand to the crawler: Firecrawl follows redirects on its own
// host, so every start URL and mapped page is walked and checked here first.
// DNS and fetch are faked; nothing touches the network.

vi.mock("node:dns/promises", () => ({
  lookup: vi.fn(async (host: string) => [
    { address: host === "www.rebound.test" ? "10.0.0.5" : "93.184.216.34", family: 4 },
  ]),
}));

import { SsrfError } from "../lib/ssrf-guard.js";
import { runAudit, scoreCompetitors, type SSEEvent } from "../routes/audit.js";

const METADATA = "http://169.254.169.254/latest/meta-data";

interface Web {
  redirects?: Record<string, string>;
  links?: string[];
  unreachable?: string[];
  refusedAtConnect?: string[];
}

// Fakes the audited sites and Firecrawl; records every URL Firecrawl was given.
function fakeWeb({ redirects = {}, links = [], unreachable = [], refusedAtConnect = [] }: Web) {
  const sent: Record<"map" | "scrape", string[]> = { map: [], scrape: [] };
  vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
    if (url.pathname === "/v1/map") {
      sent.map.push(JSON.parse(String(init?.body)).url);
      return json({ success: true, links });
    }
    if (url.pathname === "/v1/scrape") {
      sent.scrape.push(JSON.parse(String(init?.body)).url);
      return json({ success: true, data: { markdown: "x".repeat(400) } });
    }
    if (url.pathname === "/v1/search") return json({ success: true, data: [] });
    if (unreachable.includes(url.hostname)) throw new TypeError("fetch failed");
    // What fetch throws when the pinned lookup refuses the address it resolved.
    if (refusedAtConnect.includes(url.hostname)) {
      throw new TypeError("fetch failed", { cause: new SsrfError("private address") });
    }
    const location = redirects[url.href];
    return location
      ? new Response(null, { status: 302, headers: { location } })
      : new Response("", { status: 200 });
  });
  return sent;
}

async function audit(url: string) {
  const events: SSEEvent[] = [];
  await runAudit(url, (ev) => events.push(ev), () => false);
  return {
    completed: events.some((e) => e.type === "complete"),
    failed: events.some((e) => e.type === "error"),
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("the start URL", () => {
  it("is refused when it redirects to a private address, and the crawler gets nothing", async () => {
    const sent = fakeWeb({ redirects: { "https://hop.test/": METADATA } });
    expect(await audit("https://hop.test/")).toEqual({ completed: false, failed: true });
    expect(sent).toEqual({ map: [], scrape: [] });
  });

  it("is refused when its name turns private between the check and the connection", async () => {
    const sent = fakeWeb({ refusedAtConnect: ["flip.test"] });
    expect(await audit("https://flip.test/")).toEqual({ completed: false, failed: true });
    expect(sent).toEqual({ map: [], scrape: [] });
  });

  it("reaches the crawler only as the end of its redirect chain", async () => {
    const sent = fakeWeb({ redirects: { "https://acme.test/": "https://www.acme.test/home" } });
    expect((await audit("https://acme.test/")).completed).toBe(true);
    expect(sent).toEqual({
      map: ["https://www.acme.test/home"],
      scrape: ["https://www.acme.test/home"],
    });
  });

  it("still goes to the crawler for a buyer when our own request cannot reach the site", async () => {
    const sent = fakeWeb({ unreachable: ["shy.test"] });
    expect((await audit("https://shy.test/")).completed).toBe(true);
    expect(sent.scrape).toEqual(["https://shy.test/"]);
  });
});

describe("mapped pages", () => {
  async function scraped(links: string[], redirects: Record<string, string> = {}, start = "https://acme.test/") {
    const sent = fakeWeb({ links, redirects });
    expect((await audit(start)).completed).toBe(true);
    return sent.scrape.filter((u) => u !== start);
  }

  it("scrapes only pages of the audited site, www variant included", async () => {
    expect(
      await scraped([
        "https://evil.test/about",
        "http://127.0.0.1/services",
        METADATA,
        "not a url",
        "https://acme.test.evil.test/pricing",
        "https://blog.acme.test/about",
        "https://www.acme.test/services",
        "https://acme.test/pricing",
      ]),
    ).toEqual(["https://www.acme.test/services", "https://acme.test/pricing"]);
  });

  it("drops a page that redirects to a private address or off the site", async () => {
    expect(
      await scraped(
        ["https://acme.test/about", "https://acme.test/services", "https://acme.test/pricing"],
        {
          "https://acme.test/about": METADATA,
          "https://acme.test/services": "https://elsewhere.test/services",
        },
      ),
    ).toEqual(["https://acme.test/pricing"]);
  });

  it("drops a page of the site whose name resolves to a private address", async () => {
    expect(await scraped(["https://www.rebound.test/about"], {}, "https://rebound.test/")).toEqual([]);
  });
});

describe("competitor audits", () => {
  it("refuses a competitor that redirects to a private address", async () => {
    const sent = fakeWeb({ redirects: { "https://rival.test/": "http://10.0.0.5/admin" } });
    expect(await scoreCompetitors(["rival.test"])).toEqual([{ domain: "rival.test", score: null }]);
    expect(sent).toEqual({ map: [], scrape: [] });
  });

  it("does not crawl a competitor whose redirects it cannot check", async () => {
    const sent = fakeWeb({ unreachable: ["shy.test"] });
    expect(await scoreCompetitors(["shy.test"])).toEqual([{ domain: "shy.test", score: null }]);
    expect(sent).toEqual({ map: [], scrape: [] });
  });
});
