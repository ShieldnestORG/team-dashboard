// Owner alerts for paid products: a sale, or something paid for that did not
// arrive. All are critical (immediate email) under docs/operations/alerting-policy.md,
// and each is keyed by its own subject so one cannot mute another.

import { sendAlert, type AlertType } from "./alerting.js";
import { logger } from "../middleware/logger.js";

export type ProductAlertType =
  | "creditscore_sale"
  | "creditscore_fulfilment_failed"
  | "creditscore_report_failed"
  | "watchtower_run_failed"
  | "watchtower_engine_skipped";

/**
 * The only part of an error an alert may carry: the database code, else the
 * error's name. A message can hold query values (addresses, keys); it goes to
 * the log, never into mail.
 */
export function safeErrorCode(err: unknown): string {
  const e = err as { name?: unknown; code?: unknown; cause?: { code?: unknown } } | null | undefined;
  for (const value of [e?.cause?.code, e?.code, e?.name]) {
    if (typeof value === "string" && /^[A-Za-z0-9_]{1,40}$/.test(value)) return value;
  }
  return "Error";
}

/** Fire-and-forget: an alert must never fail or delay the work it reports on. */
export function sendProductAlert(
  type: ProductAlertType,
  subjectKey: string,
  subject: string,
  body: string,
): void {
  // TODO: these belong in the AlertType union in alerting.ts.
  void sendAlert(type as AlertType, subject, body, { cooldownKey: `${type}:${subjectKey}` }).catch((err) => {
    logger.error({ err, type, subjectKey }, "product-alerts: sendAlert failed");
  });
}

/** A scheduled Site Score email the storefront did not confirm. Nothing resends it. */
export function alertReportEmailNotConfirmed(kind: string, sub: { id: string; domain: string | null }): void {
  sendProductAlert(
    "creditscore_report_failed",
    `${kind}:${sub.id}`,
    `Site Score email not confirmed as sent: ${sub.domain}`,
    `The ${kind} email was not confirmed as sent by the storefront (see server logs). It is not retried.\n\nSubscription: ${sub.id}\nDomain: ${sub.domain}`,
  );
}
