// Owner alerts for paid products: a sale, or something paid for that did not
// arrive. All are critical (immediate email) under docs/operations/alerting-policy.md,
// and each is keyed by its own subject so one cannot mute another.

import { sendAlert, type AlertType } from "./alerting.js";
import { logger } from "../middleware/logger.js";

export type ProductAlertType =
  | "creditscore_sale"
  | "creditscore_fulfilment_failed"
  | "watchtower_run_failed";

/** Fire-and-forget: an alert must never fail or delay the work it reports on. */
export function sendProductAlert(
  type: ProductAlertType,
  subjectKey: string,
  subject: string,
  body: string,
): void {
  // TODO: these three belong in the AlertType union in alerting.ts.
  void sendAlert(type as AlertType, subject, body, { cooldownKey: `${type}:${subjectKey}` }).catch((err) => {
    logger.error({ err, type, subjectKey }, "product-alerts: sendAlert failed");
  });
}
