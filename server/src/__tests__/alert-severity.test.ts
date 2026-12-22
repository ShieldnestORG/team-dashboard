import { describe, it, expect } from "vitest";

import { alertSeverity } from "../services/alerting.js";

// Severity routing is the contract that keeps the ops inbox quiet: routine
// types must never email immediately (they surface in the Sunday weekly
// recap), and outage-class types must always email.
describe("alertSeverity routing", () => {
  it("routes noisy watchdog/eval types to routine (weekly recap only)", () => {
    expect(alertSeverity("cron_stale")).toBe("routine");
    expect(alertSeverity("eval_failed")).toBe("routine");
  });

  it("keeps outage, breaker, and recap types critical (immediate email)", () => {
    for (const type of [
      "service_down",
      "service_recovered",
      "health_down",
      "disk_warning",
      "memory_warning",
      "cron_breaker",
      "weekly_recap",
      "blog_publish_failing",
    ] as const) {
      expect(alertSeverity(type)).toBe("critical");
    }
  });

  it("a sale or a failed paid fulfilment emails at once; the stand-in for the old owner BCC waits for the recap", () => {
    for (const type of [
      "partner_sale",
      "directory_listing_sale",
      "partner_fulfillment_failed",
      "intel_key_email_failed",
      "partner_metrics_report",
    ] as const) {
      expect(alertSeverity(type)).toBe("critical");
    }
    expect(alertSeverity("customer_email_sent")).toBe("routine");
  });
});
