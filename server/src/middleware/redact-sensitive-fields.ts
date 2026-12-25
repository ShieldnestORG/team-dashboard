// Request data is logged: the body, query and route params on 4xx/5xx
// responses (logger.ts customProps and the error-handler's error context), and
// the URL and headers of every request (logger.ts serializers). Some of it
// carries credentials, so values under credential-like keys are replaced
// before anything is logged. Headers go the other way: only the names in
// LOGGED_HEADERS keep their value, every other header is logged as redacted.
//
// A key is compared lowercased, with "-" and "_" removed. It is sensitive if
// it is one of SENSITIVE_KEYS, ends with one of SENSITIVE_SUFFIXES (so
// access_token, refreshToken, client_secret and x-api-key count, maxTokens
// does not), or starts with "password".
const SENSITIVE_KEYS = new Set([
  "authorization",
  "proxyauthorization",
  "cookie",
  "setcookie",
  "code",
  "otp",
]);
const SENSITIVE_SUFFIXES = ["password", "token", "secret", "apikey"];

export const REDACTED_VALUE = "[redacted]";

export function isSensitiveKey(key: string): boolean {
  const name = key.toLowerCase().replace(/[-_]/g, "");
  return (
    SENSITIVE_KEYS.has(name) ||
    name.startsWith("password") ||
    SENSITIVE_SUFFIXES.some((suffix) => name.endsWith(suffix))
  );
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Return a copy of `value` with the value of every sensitive key replaced by
 * "[redacted]". The input is never modified; anything that is not a plain
 * object or array is returned as is.
 */
export function redactSensitiveFields(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactSensitiveFields);
  if (!isPlainObject(value)) return value;
  const copy: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    copy[key] = isSensitiveKey(key) ? REDACTED_VALUE : redactSensitiveFields(entry);
  }
  return copy;
}

/**
 * Return `url` with the value of every sensitive query-string key replaced by
 * "[redacted]". When the matched route's `params` are given, a path segment
 * holding the value of a sensitive param (for example `/invites/:token`) is
 * replaced too. Everything else is kept as sent.
 */
export function redactUrl<T extends string | undefined>(url: T, params?: unknown): T {
  if (!url) return url;
  const start = url.indexOf("?");
  const path = redactPathParams(start === -1 ? url : url.slice(0, start), params);
  if (start === -1) return path as T;
  const pairs = url
    .slice(start + 1)
    .split("&")
    .map((pair) => {
      const eq = pair.indexOf("=");
      const rawKey = eq === -1 ? pair : pair.slice(0, eq);
      let key = rawKey;
      try {
        key = decodeURIComponent(rawKey.replace(/\+/g, " "));
      } catch {
        // Malformed escape: match on the raw key.
      }
      // token[]=x and token[a]=x are parsed into req.query.token too.
      key = key.replace(/\[.*$/, "");
      return isSensitiveKey(key) ? `${rawKey}=${REDACTED_VALUE}` : pair;
    });
  return `${path}?${pairs.join("&")}` as T;
}

function redactPathParams(path: string, params: unknown): string {
  if (!isPlainObject(params)) return path;
  // Route params hold the decoded value, so each segment is decoded before
  // comparing: the same secret sent with different escapes still matches.
  const secrets = new Set<string>();
  for (const [name, value] of Object.entries(params)) {
    if (typeof value === "string" && value !== "" && isSensitiveKey(name)) {
      secrets.add(value);
    }
  }
  if (secrets.size === 0) return path;
  return path
    .split("/")
    .map((segment) => (secrets.has(decodeSegment(segment)) ? REDACTED_VALUE : segment))
    .join("/");
}

function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

// Request and response headers whose values are logged as sent.
const LOGGED_HEADERS = new Set([
  "accept",
  "accept-encoding",
  "accept-language",
  "cache-control",
  "connection",
  "content-encoding",
  "content-length",
  "content-type",
  "date",
  "etag",
  "host",
  "origin",
  "referer",
  "transfer-encoding",
  "user-agent",
  "vary",
  "x-forwarded-for",
  "x-forwarded-host",
  "x-forwarded-proto",
  "x-real-ip",
  "x-request-id",
]);

/** Return a copy of `headers` with every value outside LOGGED_HEADERS redacted. */
export function redactHeaders(headers: unknown): unknown {
  if (!isPlainObject(headers)) return headers;
  const copy: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(headers)) {
    copy[name] = LOGGED_HEADERS.has(name.toLowerCase()) ? value : REDACTED_VALUE;
  }
  return copy;
}
