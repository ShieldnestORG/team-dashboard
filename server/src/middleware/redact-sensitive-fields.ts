// Request data is logged: the body, query and route params on 4xx/5xx
// responses (logger.ts customProps and the error-handler's error context), and
// the URL and headers of every request (logger.ts serializers). Some of it
// carries credentials, so values under credential-like keys are replaced
// before anything is logged.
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
 * "[redacted]". The path and all other parameters are kept as sent.
 */
export function redactUrl<T extends string | undefined>(url: T): T {
  if (!url) return url;
  const start = url.indexOf("?");
  if (start === -1) return url;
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
  return `${url.slice(0, start)}?${pairs.join("&")}` as T;
}
