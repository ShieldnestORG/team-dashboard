// Text typed into a public sign-up form (or into Stripe Checkout) is unverified:
// it ends up in a customer mail and in an owner alert, so it is one line, capped.

const CONTROL = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu;
const EMAIL = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z][A-Za-z0-9-]{0,61}[A-Za-z0-9]$/;

export function cleanLine(value: unknown, max = 120): string {
  if (typeof value !== "string") return "";
  return value.replace(CONTROL, " ").replace(/\s+/g, " ").trim().slice(0, max).trim();
}

/** The address, or "" when it is not a plain `local@domain.tld` of 254 characters or fewer. */
export function cleanEmail(value: unknown): string {
  if (typeof value !== "string") return "";
  const email = value.replace(CONTROL, "").trim();
  return email.length <= 254 && EMAIL.test(email) ? email : "";
}
