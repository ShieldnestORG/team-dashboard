/**
 * Unit tests for lib/ssrf-guard: IP classification, safeFetch redirect
 * handling, and the headless-browser request guard. DNS and fetch are mocked;
 * nothing here touches the network.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const dnsTable = vi.hoisted(() => new Map<string, string[]>());
// Per-host answer queue: each lookup consumes the next entry (the last one repeats),
// which lets a test model a name that answers differently on its second lookup.
const dnsSequence = vi.hoisted(() => new Map<string, string[][]>());
vi.mock("node:dns/promises", () => ({
  lookup: vi.fn(async (host: string) => {
    const seq = dnsSequence.get(host);
    const addrs = (seq && (seq.length > 1 ? seq.shift()! : seq[0]!)) ?? dnsTable.get(host) ?? ["93.184.216.34"];
    return addrs.map((address) => ({ address, family: address.includes(":") ? 6 : 4 }));
  }),
}));

import http from "node:http";
import {
  GUARDED_BROWSER_CONTEXT_OPTIONS,
  assertBrowserRequestAllowed,
  assertPublicHttpUrl,
  guardedLookup,
  installBrowserSsrfGuard,
  resolvePublicRedirects,
  safeFetch,
  SsrfError,
} from "../lib/ssrf-guard.ts";

beforeEach(() => {
  dnsTable.clear();
  dnsSequence.clear();
});

describe("assertPublicHttpUrl", () => {
  it("allows a public host", async () => {
    await expect(assertPublicHttpUrl("https://example.com/a")).resolves.toBeUndefined();
  });

  it.each([
    "http://127.0.0.1:8080",
    "http://100.100.100.100:8080/docs",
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
    "http://[::ffff:6464:6464]/", // 100.100.100.100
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
        return new Response(null, { status: 302, headers: { location: "http://127.0.0.1:8080/secret" } });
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

describe("connection pinning (DNS rebinding)", () => {
  function lookupOnce(host: string, all = true) {
    return new Promise<{ err: Error | null; address: unknown; family: unknown }>((resolve) =>
      guardedLookup(host, { all }, (err, address, family) => resolve({ err, address, family })),
    );
  }

  it("guardedLookup refuses a host that resolves to a private address", async () => {
    for (const bad of ["127.0.0.1", "100.100.100.100", "169.254.169.254", "10.1.2.3", "::1", "::ffff:7f00:1"]) {
      dnsTable.set("rebind.test", [bad]);
      const { err } = await lookupOnce("rebind.test");
      expect(err).toBeInstanceOf(SsrfError);
    }
  });

  it("guardedLookup refuses when ANY record is private, and returns only validated records", async () => {
    dnsTable.set("mixed.test", ["93.184.216.34", "10.0.0.9"]);
    expect((await lookupOnce("mixed.test")).err).toBeInstanceOf(SsrfError);

    dnsTable.set("ok.test", ["93.184.216.34"]);
    const all = await lookupOnce("ok.test", true);
    expect(all.err).toBeNull();
    expect(all.address).toEqual([{ address: "93.184.216.34", family: 4 }]);
    const one = await lookupOnce("ok.test", false);
    expect(one.address).toBe("93.184.216.34");
    expect(one.family).toBe(4);
  });

  it("safeFetch sends every hop through the pinned dispatcher", async () => {
    const seen: unknown[] = [];
    const original = globalThis.fetch;
    globalThis.fetch = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      seen.push((init as { dispatcher?: unknown } | undefined)?.dispatcher);
      return String(url) === "https://public.test/a"
        ? new Response(null, { status: 302, headers: { location: "https://public.test/b" } })
        : new Response("ok", { status: 200 });
    }) as unknown as typeof fetch;
    try {
      await safeFetch("https://public.test/a");
    } finally {
      globalThis.fetch = original;
    }
    expect(seen.length).toBe(2);
    expect(seen[0]).toBeDefined();
    expect(seen[1]).toBe(seen[0]);
  });

  it("refuses a name that is public at check time but private at connect time (real fetch, local listener)", async () => {
    let hits = 0;
    const server = http.createServer((_q, r) => {
      hits++;
      r.end("SECRET");
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as { port: number }).port;
    // The mocked DNS is what the guard sees: 1st lookup (assertPublicHttpUrl) → public,
    // 2nd lookup (the connect) → loopback. The name is "localhost" so that an UNPINNED
    // fetch, which uses the system resolver, really reaches the listener.
    dnsSequence.set("localhost", [["93.184.216.34"], ["127.0.0.1"]]);
    try {
      await expect(safeFetch(`http://localhost:${port}/`)).rejects.toThrow();
      expect(hits).toBe(0);
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it("resolvePublicRedirects returns the final validated URL and refuses internal hops", async () => {
    const original = globalThis.fetch;
    globalThis.fetch = vi.fn(async (url: RequestInfo | URL) => {
      const u = String(url);
      if (u === "http://public.test/") return new Response(null, { status: 301, headers: { location: "https://www.public.test/home" } });
      if (u === "https://public.test/evil") return new Response(null, { status: 302, headers: { location: "http://127.0.0.1:8080/x" } });
      return new Response("ok", { status: 200 });
    }) as unknown as typeof fetch;
    try {
      expect(await resolvePublicRedirects("http://public.test/")).toBe("https://www.public.test/home");
      await expect(resolvePublicRedirects("https://public.test/evil")).rejects.toBeInstanceOf(SsrfError);
    } finally {
      globalThis.fetch = original;
    }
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

function makeContext(opts: { routeThrows?: boolean; wsThrows?: boolean } = {}) {
  const state = {
    closed: 0,
    routeHandler: undefined as undefined | ((route: unknown) => Promise<void>),
    wsHandler: undefined as undefined | ((ws: { close(): Promise<unknown> }) => Promise<void>),
    routeCalls: 0,
  };
  const context = {
    route: async (_pattern: string, h: unknown) => {
      state.routeCalls++;
      if (opts.routeThrows) throw new Error("route install failed");
      state.routeHandler = h as typeof state.routeHandler;
    },
    routeWebSocket: async (_pattern: RegExp, h: unknown) => {
      if (opts.wsThrows) throw new Error("ws install failed");
      state.wsHandler = h as typeof state.wsHandler;
    },
    close: async () => {
      state.closed++;
    },
  };
  return { state, context, page: { context: () => context } };
}

async function guardedHandler() {
  const { state, page } = makeContext();
  await installBrowserSsrfGuard(page);
  return state.routeHandler!;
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
    const { route, fetched } = makeRoute("http://127.0.0.1:8080/", { "http://127.0.0.1:8080/": { status: 200 } });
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

  it("guards the BrowserContext (so popups are covered), once per context, and closes WebSockets", async () => {
    const { state, context, page } = makeContext();
    await installBrowserSsrfGuard(page);
    await installBrowserSsrfGuard(page); // second request on the same context: no second handler
    // a popup opened by the page shares the context, so it gets the same guard
    await installBrowserSsrfGuard({ context: () => context });
    expect(state.routeCalls).toBe(1);

    const ws = { close: vi.fn(async () => {}) };
    await state.wsHandler!(ws);
    expect(ws.close).toHaveBeenCalledTimes(1);

    const other = makeContext();
    await installBrowserSsrfGuard(other.page);
    expect(other.state.routeCalls).toBe(1);
  });

  it("fails closed: if route() throws, the error surfaces, the context is closed and is NOT remembered as guarded", async () => {
    const { state, page } = makeContext({ routeThrows: true });
    await expect(installBrowserSsrfGuard(page)).rejects.toThrow("route install failed");
    expect(state.closed).toBe(1);
    // A second call must try again (and fail again) rather than return as if guarded.
    await expect(installBrowserSsrfGuard(page)).rejects.toThrow("route install failed");
    expect(state.routeCalls).toBe(2);
    expect(state.closed).toBe(2);
    expect(state.routeHandler).toBeUndefined();
  });

  it("fails closed when routeWebSocket() throws, too", async () => {
    const { state, page } = makeContext({ wsThrows: true });
    await expect(installBrowserSsrfGuard(page)).rejects.toThrow("ws install failed");
    expect(state.closed).toBe(1);
    expect(state.routeCalls).toBe(0); // never got as far as the request route
    await expect(installBrowserSsrfGuard(page)).rejects.toThrow("ws install failed");
  });

  it("concurrent callers share one install and all see its failure", async () => {
    const { state, page } = makeContext({ routeThrows: true });
    const results = await Promise.allSettled([installBrowserSsrfGuard(page), installBrowserSsrfGuard(page)]);
    expect(results.map((r) => r.status)).toEqual(["rejected", "rejected"]);
    expect(state.routeCalls).toBe(1);
  });

  it("launch options block service workers", () => {
    expect(GUARDED_BROWSER_CONTEXT_OPTIONS).toEqual({ serviceWorkers: "block" });
  });

  it("refuses file: URLs", async () => {
    await expect(assertBrowserRequestAllowed("file:///etc/passwd")).rejects.toBeInstanceOf(SsrfError);
  });
});
