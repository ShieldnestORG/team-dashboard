// Request bodies are logged on 4xx/5xx responses (logger.ts customProps and
// the error-handler's error context). Some routes accept credentials in the
// body, so values under these keys are replaced before anything is logged.
// Keys match by exact name, case-insensitively, at any depth.
const SENSITIVE_KEYS = new Set([
  "password",
  "newpassword",
  "currentpassword",
  "token",
  "secret",
  "apikey",
  "authorization",
  "code",
  "otp",
]);

export const REDACTED_VALUE = "[redacted]";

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
    copy[key] = SENSITIVE_KEYS.has(key.toLowerCase())
      ? REDACTED_VALUE
      : redactSensitiveFields(entry);
  }
  return copy;
}
