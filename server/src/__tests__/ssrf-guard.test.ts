/**
 * Unit tests for lib/ssrf-guard: IP classification, safeFetch redirect
 * handling, and the headless-browser request guard. DNS and fetch are mocked;
 * nothing here touches the network.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const dnsTable = vi.hoisted(() => new Map<string, string[]>());
vi.mock("node:dns/promises", () => ({
  lookup: vi.fn(async (host: string) => {
    const addrs = dnsTable.get(host) ?? ["93.184.216.34"];
    return addrs.map((address) => ({ address, family: address.includes(":") ? 6 : 4 }));
  }),
}));

import {
  assertBrowserRequestAllowed,
  assertPublicHttpUrl,
  installBrowserSsrfGuard,
  safeFetch,
  SsrfError,
} from "../lib/ssrf-guard.ts";

beforeEach(() => dnsTable.clear());

describe("assertPublicHttpUrl", () => {
  it("allows a public host", async () => {
    await expect(assertPublicHttpUrl("https://example.com/a")).resolves.toBeUndefined();
  });

  it.each([
    "http://127.0.0.1:3100",
    "http://100.67.128.51:8080/docs",
    "http://169.254.169.254/latest/meta-data/",
    "http://10.0.0.5/",
    "http://192.168.1.1/",
    "http://172.16.0.1/",
    "http://[::1]/",
    "http://[fd00::1]/",
    "http://224.0.0.1/",
    "http://2130706433/", // decimal form of 127.0.0.1
  ])("refuses %s", async (url) => {
    await expect(assertPublicHttpUrl(url)).rejects.toBeInstanceOf(SsrfError);
  });

  it.each([
    "http://[::ffff:127.0.0.1]/",
    "http://[::ffff:7f00:1]/",
    "http://[::ffff:a9fe:a9fe]/", // 169.254.169.254
    "http://[::ffff:6443:8033]/", // 100.67.128.51
    "http://[::127.0.0.1]/",
    "http://[64:ff9b::7f00:1]/",
    "http://[ff02::1]/",
  ])("refuses IPv6 forms that embed or equal a blocked address: %s", async (url) => {
    await expect(assertPublicHttpUrl(url)).rejects.toBeInstanceOf(SsrfError);
  });

  it("still allows an IPv4-mapped public address", async () => {
    await expect(assertPublicHttpUrl("http://[::ffff:5db8:d822]/")).resolves.toBeUndefined(); // 93.184.216.34
  });

  it.each(["file:///opt/app/.env", "data:text/plain,hi", "gopher://example.com/", "ftp://example.com/"])(
    "refuses non-http(s) scheme: %s",
    async (url) => {
      await expect(assertPublicHttpUrl(url)).rejects.toBeInstanceOf(SsrfError);
    },
  );

  it("refuses a public name that resolves to an internal address", async () => {
    dnsTable.set("rebind.test", ["127.0.0.1"]);
    await expect(assertPublicHttpUrl("https://rebind.test/")).rejects.toBeInstanceOf(SsrfError);
  });

  it("refuses when ANY resolved address is internal", async () => {
    dnsTable.set("mixed.test", ["93.184.216.34", "10.0.0.9"]);
    await expect(assertPublicHttpUrl("https://mixed.test/")).rejects.toBeInstanceOf(SsrfError);
  });
});

describe("safeFetch", () => {
  let originalFetch: typeof fetch;
  beforeEach(() => {
    originalFetch = globalThis.fetch;
  });
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("refuses a public URL that redirects to loopback, without fetching the target", async () => {
    const fetchMock = vi.fn(async (url: RequestInfo | URL) => {
      if (String(url) === "https://public.test/start") {
        return new Response(null, { status: 302, headers: { location: "http://127.0.0.1:3100/secret" } });
      }
      return new Response("SECRET", { status: 200 });
    });
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    await expect(safeFetch("https://public.test/start")).rejects.toBeInstanceOf(SsrfError);
    expect(fetchMock.mock.calls.map((c) => String(c[0]))).toEqual(["https://public.test/start"]);
  });

  it("follows a redirect between public hosts", async () => {
    globalThis.fetch = vi.fn(async (url: RequestInfo | URL) => {
      if (String(url) === "http://public.test/") {
        return new Response(null, { status: 301, headers: { location: "https://public.test/" } });
      }
      return new Response("ok", { status: 200 });
    }) as unknown as typeof fetch;
    const res = await safeFetch("http://public.test/");
    expect(await res.text()).toBe("ok");
  });
});

// --- browser guard -----------------------------------------------------------

type Reply = { status: number; headers?: Record<string, string> };

function makeRoute(requestUrl: string, replies: Record<string, Reply>) {
  const fetched: string[] = [];
  const route = {
    request: () => ({ url: () => requestUrl }),
    fetch: vi.fn(async (opts?: { url?: string; maxRedirects?: number }) => {
      const u = opts?.url ?? requestUrl;
      fetched.push(u);
      const r = replies[u] ?? { status: 404 };
      return { status: () => r.status, headers: () => r.headers ?? {} };
    }),
    fulfill: vi.fn(async () => {}),
    continue: vi.fn(async () => {}),
    abort: vi.fn(async () => {}),
  };
  return { route, fetched };
}

async function guardedHandler() {
  let handler!: (route: unknown) => Promise<void>;
  await installBrowserSsrfGuard({
    route: async (_pattern, h) => {
      handler = h as typeof handler;
    },
  });
  return handler;
}

describe("installBrowserSsrfGuard", () => {
  it("fulfils a normal public request", async () => {
    const h = await guardedHandler();
    const { route, fetched } = makeRoute("https://public.test/", { "https://public.test/": { status: 200 } });
    await h(route);
    expect(route.fulfill).toHaveBeenCalledTimes(1);
    expect(route.abort).not.toHaveBeenCalled();
    expect(fetched).toEqual(["https://public.test/"]);
  });

  it("aborts a direct request to an internal address without fetching it", async () => {
    const h = await guardedHandler();
    const { route, fetched } = makeRoute("http://127.0.0.1:3100/", { "http://127.0.0.1:3100/": { status: 200 } });
    await h(route);
    expect(route.abort).toHaveBeenCalledTimes(1);
    expect(fetched).toEqual([]);
  });

  it("aborts when a public URL redirects (even via a second public hop) to an internal address", async () => {
    const h = await guardedHandler();
    const { route, fetched } = makeRoute("https://public.test/a", {
      "https://public.test/a": { status: 302, headers: { location: "/b" } },
      "https://public.test/b": { status: 302, headers: { location: "http://169.254.169.254/latest/meta-data/" } },
    });
    await h(route);
    expect(route.abort).toHaveBeenCalledTimes(1);
    expect(route.fulfill).not.toHaveBeenCalled();
    expect(fetched).toEqual(["https://public.test/a", "https://public.test/b"]);
  });

  it("follows a public redirect and fulfils with the final response", async () => {
    const h = await guardedHandler();
    const { route } = makeRoute("https://public.test/a", {
      "https://public.test/a": { status: 301, headers: { location: "https://public.test/b" } },
      "https://public.test/b": { status: 200 },
    });
    await h(route);
    expect(route.fulfill).toHaveBeenCalledTimes(1);
    expect(route.abort).not.toHaveBeenCalled();
  });

  it("lets data: URLs through without a network fetch", async () => {
    await expect(assertBrowserRequestAllowed("data:text/html,hi")).resolves.toBeUndefined();
    const h = await guardedHandler();
    const { route, fetched } = makeRoute("data:text/html,hi", {});
    await h(route);
    expect(route.continue).toHaveBeenCalledTimes(1);
    expect(fetched).toEqual([]);
  });

  it("refuses file: URLs", async () => {
    await expect(assertBrowserRequestAllowed("file:///etc/passwd")).rejects.toBeInstanceOf(SsrfError);
  });
});
