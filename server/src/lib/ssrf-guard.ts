/**
 * Shared SSRF guard for server-side URL fetches.
 *
 * Any route/service that fetches an operator- or user-supplied URL must run it
 * through `assertPublicHttpUrl` (or use `safeFetch`, which does so on every hop
 * including redirects) before letting Node's fetch touch the network.
 *
 * What it defends against:
 *   - non-http(s) schemes (file:, gopher:, data:, ...)
 *   - fetches to loopback / private / link-local / CGNAT / unique-local ranges,
 *     resolved via DNS so a public hostname that resolves to an internal IP is
 *     still rejected (defeats DNS-rebinding at check time)
 *   - open redirects into any of the above — `safeFetch` uses redirect:"manual"
 *     and re-validates each Location before following.
 *
 * DNS rebinding: `assertPublicHttpUrl` alone re-validates at check time, and a
 * plain `fetch` would resolve the name again at connect time. `safeFetch`
 * therefore also sends every hop through an undici Agent whose `connect.lookup`
 * resolves the host itself, rejects any private/reserved address, and hands the
 * socket ONLY validated addresses - so the address that is connected to is the
 * address that was checked. (IP-literal hosts never reach the lookup; they are
 * classified directly by `assertPublicHttpUrl`.)
 */

import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { Agent } from "undici";

export class SsrfError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SsrfError";
  }
}

// Reject anything that isn't a normal outbound web fetch.
function assertHttpProtocol(parsed: URL): void {
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new SsrfError(`Blocked non-http(s) URL scheme: ${parsed.protocol}`);
  }
}

// --- IP-literal classification ------------------------------------------------
//
// Given a numeric IP string (v4 or v6, as returned by dns.lookup or parsed from
// the hostname), decide whether it is disallowed (loopback / private / link-local
// / CGNAT / unique-local / unspecified / IPv4-mapped-IPv6 wrapping a bad v4).

function ipv4IsBlocked(a: number, b: number, _c: number, _d: number): boolean {
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 10) return true; // 10.0.0.0/8 private
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 private
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 private
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT/tailnet
  if (a === 0) return true; // 0.0.0.0/8 "this" network
  if (a >= 224) return true; // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved/broadcast
  return false;
}

function parseIpv4(ip: string): [number, number, number, number] | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  const nums = parts.map((p) => Number(p));
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return [nums[0]!, nums[1]!, nums[2]!, nums[3]!];
}

// Expand an IPv6 literal (any valid textual form, incl. a dotted-quad tail) into
// its 8 16-bit groups, or null if it cannot be parsed. WHATWG URL normalises
// `[::ffff:127.0.0.1]` to `[::ffff:7f00:1]`, so the hex tail form is the one
// that reaches us from `new URL(...).hostname`.
function parseIpv6Groups(ip: string): number[] | null {
  let text = ip;
  const dotted = text.match(/^(.*:)(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/);
  if (dotted) {
    const v4 = parseIpv4(dotted[2]!);
    if (!v4) return null;
    text = `${dotted[1]!}${((v4[0] << 8) | v4[1]).toString(16)}:${((v4[2] << 8) | v4[3]).toString(16)}`;
  }
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const toGroups = (part: string): number[] | null => {
    if (part === "") return [];
    const out: number[] = [];
    for (const g of part.split(":")) {
      if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
      out.push(parseInt(g, 16));
    }
    return out;
  };
  const head = toGroups(halves[0]!);
  const tail = halves.length === 2 ? toGroups(halves[1]!) : [];
  if (!head || !tail) return null;
  if (halves.length === 1) return head.length === 8 ? head : null;
  const fill = 8 - head.length - tail.length;
  if (fill < 1) return null;
  return [...head, ...new Array<number>(fill).fill(0), ...tail];
}

function isBlockedIp(ip: string): boolean {
  const family = isIP(ip);
  if (family === 4) {
    const v4 = parseIpv4(ip);
    return v4 ? ipv4IsBlocked(...v4) : true; // unparseable → reject
  }
  if (family === 6) {
    const lower = ip.toLowerCase().split("%")[0]!; // strip any zone id
    // Loopback + unspecified.
    if (lower === "::1" || lower === "::") return true;
    // Link-local fe80::/10.
    if (lower.startsWith("fe8") || lower.startsWith("fe9") ||
        lower.startsWith("fea") || lower.startsWith("feb")) return true;
    // Unique-local fc00::/7 (fc.. and fd..).
    if (lower.startsWith("fc") || lower.startsWith("fd")) return true;
    // Multicast ff00::/8.
    if (lower.startsWith("ff")) return true;
    // Anything that embeds an IPv4 address (IPv4-mapped ::ffff:0:0/96,
    // IPv4-compatible ::/96, NAT64 64:ff9b::/96) takes the verdict of that v4
    // address, whatever textual form (dotted or hex tail) it arrived in.
    const g = parseIpv6Groups(lower);
    if (!g) return true; // unparseable → reject
    const zeros5 = g.slice(0, 5).every((x) => x === 0);
    const nat64 = g[0] === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every((x) => x === 0);
    if ((zeros5 && (g[5] === 0xffff || g[5] === 0)) || nat64) {
      return ipv4IsBlocked(g[6]! >> 8, g[6]! & 0xff, g[7]! >> 8, g[7]! & 0xff);
    }
    return false;
  }
  return true; // not a valid IP literal → reject
}

/**
 * Throws `SsrfError` if `url` is not a plain public http(s) URL. Resolves the
 * hostname via DNS and rejects if ANY resolved address is in a disallowed range.
 */
export async function assertPublicHttpUrl(url: string): Promise<void> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new SsrfError("Invalid URL");
  }
  assertHttpProtocol(parsed);

  const hostname = parsed.hostname.replace(/^\[|\]$/g, ""); // strip IPv6 brackets

  // If the hostname is already an IP literal, classify it directly — no DNS.
  if (isIP(hostname)) {
    if (isBlockedIp(hostname)) {
      throw new SsrfError(`Blocked private/reserved IP address: ${hostname}`);
    }
    return;
  }

  // Otherwise resolve via DNS and reject if ANY address is disallowed. `all:true`
  // returns every A/AAAA record so a multi-record rebind can't sneak one past us.
  let addresses: Array<{ address: string }>;
  try {
    addresses = await lookup(hostname, { all: true });
  } catch {
    throw new SsrfError(`DNS resolution failed for host: ${hostname}`);
  }
  if (addresses.length === 0) {
    throw new SsrfError(`No DNS records for host: ${hostname}`);
  }
  for (const { address } of addresses) {
    if (isBlockedIp(address)) {
      throw new SsrfError(
        `Host ${hostname} resolves to a private/reserved address: ${address}`,
      );
    }
  }
}

type LookupCallback = (
  err: Error | null,
  address?: string | Array<{ address: string; family: number }>,
  family?: number,
) => void;

/**
 * `connect.lookup` for the pinned Agent (net.connect lookup signature). Resolves
 * all records, fails if ANY is disallowed, otherwise returns only those
 * addresses. Honours `options.all` (Node's happy-eyeballs connect asks for it).
 */
export function guardedLookup(
  hostname: string,
  options: { all?: boolean } | undefined,
  callback: LookupCallback,
): void {
  lookup(hostname, { all: true }).then(
    (addresses) => {
      if (addresses.length === 0) {
        callback(new SsrfError(`No DNS records for host: ${hostname}`));
        return;
      }
      for (const { address } of addresses) {
        if (isBlockedIp(address)) {
          callback(new SsrfError(`Host ${hostname} resolves to a private/reserved address`));
          return;
        }
      }
      if (options?.all) {
        callback(null, addresses.map((a) => ({ address: a.address, family: a.family })));
      } else {
        callback(null, addresses[0]!.address, addresses[0]!.family);
      }
    },
    (err: unknown) => callback(err instanceof Error ? err : new Error(String(err))),
  );
}

let pinnedAgent: Agent | undefined;
function getPinnedAgent(): Agent {
  pinnedAgent ??= new Agent({ connect: { lookup: guardedLookup as never } });
  return pinnedAgent;
}

async function fetchFollowingRedirects(
  url: string,
  init: RequestInit,
  maxRedirects: number,
): Promise<{ res: Response; finalUrl: string }> {
  let current = url;
  for (let hop = 0; hop <= maxRedirects; hop++) {
    await assertPublicHttpUrl(current);
    // `dispatcher` pins the connection to the validated address (see header note).
    const res = await fetch(current, {
      ...init,
      redirect: "manual",
      dispatcher: getPinnedAgent(),
    } as RequestInit);
    // 3xx with a Location header → validate the target and follow one more hop.
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get("location");
      if (!location) return { res, finalUrl: current }; // no target to follow
      await res.body?.cancel().catch(() => {});
      current = new URL(location, current).toString();
      continue;
    }
    return { res, finalUrl: current };
  }
  throw new SsrfError(`Too many redirects (>${maxRedirects}) for URL: ${url}`);
}

/**
 * SSRF-safe `fetch`. Validates the initial URL, then follows redirects manually,
 * re-validating each `Location` through `assertPublicHttpUrl` before the next hop.
 * Throws `SsrfError` on any violation. Passes `init` through unchanged except that
 * `redirect` is forced to `"manual"` and the connection is pinned (`dispatcher`).
 */
export async function safeFetch(
  url: string,
  init: RequestInit = {},
  maxRedirects = 5,
): Promise<Response> {
  return (await fetchFollowingRedirects(url, init, maxRedirects)).res;
}

/**
 * Resolves the redirect chain of `url` with the guarded fetch and returns the
 * final, validated URL. For handing a URL to a third-party fetcher (e.g. a
 * scraping service) that would otherwise follow redirects on its own host.
 * BEST EFFORT: the third party makes its own request afterwards, so a server
 * that answers differently the second time is not covered.
 */
export async function resolvePublicRedirects(
  url: string,
  init: RequestInit = {},
  maxRedirects = 5,
): Promise<string> {
  const { res, finalUrl } = await fetchFollowingRedirects(url, init, maxRedirects);
  await res.body?.cancel().catch(() => {});
  return finalUrl;
}

// --- Headless-browser requests --------------------------------------------------
//
// A Playwright/Crawlee page follows redirects, sub-resources and links on its
// own, so checking only the start URL is not enough. Measured on Playwright
// 1.59 / headless Chromium: a `route.continue()` handler is NOT called for the
// hops of a redirect, so a public URL that 302s to an internal one would slip
// through a continue-only guard. `installBrowserSsrfGuard` therefore fetches
// each intercepted request itself (`route.fetch` with `maxRedirects: 0`),
// validates every redirect hop through `assertPublicHttpUrl`, and fulfils the
// page with the final response. Requests that fail the check are aborted.
//
// WebSockets are not seen by `route`, so `routeWebSocket` closes every one.

const MAX_BROWSER_REDIRECTS = 5;

/** Like `assertPublicHttpUrl`, but lets through schemes that never hit the network. */
export async function assertBrowserRequestAllowed(url: string): Promise<void> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new SsrfError("Invalid URL");
  }
  if (
    parsed.protocol === "data:" ||
    parsed.protocol === "blob:" ||
    parsed.protocol === "about:"
  ) {
    return;
  }
  await assertPublicHttpUrl(url);
}

interface BrowserResponse {
  status(): number;
  headers(): { [key: string]: string };
}

interface BrowserRoute {
  request(): { url(): string };
  fetch(options?: { url?: string; maxRedirects?: number }): Promise<BrowserResponse>;
  // `any`: Playwright's own `Route.fulfill` wants its concrete APIResponse type here.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  fulfill(options: { response: any }): Promise<unknown>;
  continue(): Promise<unknown>;
  abort(errorCode?: string): Promise<unknown>;
}

/** The slice of a Playwright `BrowserContext` that the guard needs. */
interface RoutableContext {
  route(url: string, handler: (route: BrowserRoute) => unknown): Promise<unknown>;
  routeWebSocket(
    url: RegExp,
    handler: (ws: { close(): Promise<unknown> | void }) => unknown,
  ): Promise<unknown>;
  close(): Promise<unknown>;
}

/** The slice of a Playwright `Page` that the guard needs. */
export interface RoutablePage {
  context(): RoutableContext;
}

/**
 * Context options every guarded crawler must launch with: service workers would
 * answer requests from inside the page and bypass `context.route`.
 */
export const GUARDED_BROWSER_CONTEXT_OPTIONS = { serviceWorkers: "block" as const };

// One install promise per context. An entry exists only while the install is in
// flight or has SUCCEEDED; a failed install is removed so it is retried (never
// silently treated as guarded).
const guardedContexts = new WeakMap<object, Promise<void>>();

/**
 * Guards the page's whole BrowserContext (so popups and new tabs it opens are
 * covered too): every request goes through the redirect-validating route below
 * and every WebSocket is closed. Idempotent per context, so it is safe to call
 * from a crawler's per-request pre-navigation hook.
 *
 * Fails CLOSED: a context counts as guarded only after both installs succeeded.
 * If either throws, the context is closed (nothing may navigate unguarded) and
 * the error is rethrown to the caller, which must not proceed to navigate.
 */
export async function installBrowserSsrfGuard(page: RoutablePage): Promise<void> {
  const context = page.context();
  let installing = guardedContexts.get(context);
  if (!installing) {
    installing = installOnContext(context);
    guardedContexts.set(context, installing);
    installing.catch(() => guardedContexts.delete(context));
  }
  try {
    await installing;
  } catch (err) {
    await context.close().catch(() => {});
    throw err;
  }
}

async function installOnContext(context: RoutableContext): Promise<void> {
  await context.routeWebSocket(/.*/, async (ws) => {
    await ws.close();
  });
  await context.route("**/*", async (route) => {
    try {
      let url = route.request().url();
      await assertBrowserRequestAllowed(url);
      if (!/^https?:/i.test(url)) {
        await route.continue(); // data:/blob:/about: - no network involved
        return;
      }
      let response = await route.fetch({ maxRedirects: 0 });
      for (let hop = 0; response.status() >= 300 && response.status() < 400; hop++) {
        const location = response.headers()["location"];
        if (!location) break;
        if (hop >= MAX_BROWSER_REDIRECTS) throw new SsrfError("Too many redirects");
        url = new URL(location, url).toString();
        await assertBrowserRequestAllowed(url);
        response = await route.fetch({ url, maxRedirects: 0 });
      }
      await route.fulfill({ response });
    } catch {
      await route.abort("blockedbyclient").catch(() => {});
    }
  });
}
