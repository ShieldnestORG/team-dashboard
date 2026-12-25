// ---------------------------------------------------------------------------
// University voice add-on reconcile.
//
// The add-on is its own Stripe subscription, so cancelling the membership does
// not stop it. Hourly: for every active add-on whose member has a cancelled
// membership and no membership row in any other status, ask Stripe to cancel
// the add-on at period end. Nothing is refunded. The DB row is left for the
// Stripe webhook to flip; repeating the request on the next run is harmless.
// ---------------------------------------------------------------------------

import { eq, or, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { universityMembers, universitySubscriptions, universityVoiceAddons } from "@paperclipai/db";
import { registerCronJob } from "./cron-registry.js";
import { stripeRequest, universityStripeKey } from "./stripe-client.js";
import { sendAlert, type AlertType } from "./alerting.js";
import { safeErrorCode } from "./product-alerts.js";
import { logger } from "../middleware/logger.js";

// Allow-list: act only when EVERY membership row is ended. Any other status,
// including one this file has never heard of (paused, canceling, a grace
// state), leaves the add-on alone.
const ENDED_STATUSES = ["cancelled", "canceled"];

export async function reconcileVoiceAddons(db: Db): Promise<void> {
  const addons = await db
    .select({
      memberId: universityVoiceAddons.memberId,
      stripeSubscriptionId: universityVoiceAddons.stripeSubscriptionId,
      email: universityMembers.email,
    })
    .from(universityVoiceAddons)
    .leftJoin(universityMembers, eq(universityMembers.id, universityVoiceAddons.memberId))
    .where(eq(universityVoiceAddons.status, "active"));

  for (const addon of addons) {
    const subId = addon.stripeSubscriptionId;
    try {
      const rows = await db
        .select({ status: universitySubscriptions.status })
        .from(universitySubscriptions)
        .where(
          or(
            eq(universitySubscriptions.memberId, addon.memberId),
            addon.email
              ? sql`lower(${universitySubscriptions.email}) = ${addon.email.toLowerCase()}`
              : undefined,
          ),
        );
      const statuses = rows.map((r) => r.status ?? "");
      if (statuses.length === 0 || !statuses.every((s) => ENDED_STATUSES.includes(s))) continue;

      await stripeRequest(
        "POST",
        `/subscriptions/${subId}`,
        { cancel_at_period_end: true },
        universityStripeKey(),
      );
    } catch (err) {
      logger.error(
        { err, memberId: addon.memberId, stripeSubscriptionId: subId },
        "university:voice-addon-reconcile — could not cancel add-on",
      );
      await sendAlert(
        "voice_addon_cancel_failed" as AlertType,
        "Voice add-on still billing after membership ended",
        `Member ${addon.memberId}, Stripe subscription ${subId}: ${safeErrorCode(err)} (see server logs)`,
        { cooldownKey: `voice_addon_cancel_failed:${subId}` },
      );
    }
  }
}

export function startVoiceAddonReconcile(db: Db): void {
  registerCronJob({
    jobName: "university:voice-addon-reconcile",
    schedule: "15 * * * *",
    ownerAgent: "core",
    sourceFile: "voice-addon-reconcile.ts",
    handler: () => reconcileVoiceAddons(db),
  });
}
