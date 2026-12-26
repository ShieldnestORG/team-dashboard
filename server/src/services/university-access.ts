// ---------------------------------------------------------------------------
// Coherent Ones University — who is let in, and whose membership still runs.
//
// LIVE: 'active' or 'past_due'. Stripe still bills it, so nobody may buy a second
// one. 'pending' (money not cleared) and 'cancelled' are not live.
//
// ACCESS, one rule for the portal entitlement (page gate) and the member API
// gate: a live membership, unless its payment failed PAYMENT_GRACE_DAYS ago or
// longer and none has come in since. The first good payment opens it again.
// ---------------------------------------------------------------------------

import { and, eq, gt, inArray, isNull, or, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { universityMembers } from "@paperclipai/db";

export const UNIVERSITY_LIVE_STATUSES = ["active", "past_due"];

/** Two weeks: one week after the last reminder (see the dunning jobs). */
export const PAYMENT_GRACE_DAYS = 14;

/** WHERE condition: this university_members row grants access today. */
export function universityHasAccess() {
  return or(
    eq(universityMembers.status, "active"),
    and(
      eq(universityMembers.status, "past_due"),
      or(
        // No date recorded: never lock someone out on missing data.
        isNull(universityMembers.pastDueSince),
        gt(
          universityMembers.pastDueSince,
          sql`now() - make_interval(days => ${PAYMENT_GRACE_DAYS})`,
        ),
      ),
    ),
  );
}

/** Does this (trimmed, lowercased) email have a live membership, open or not? */
export async function emailHasLiveUniversityMembership(
  db: Db,
  email: string,
): Promise<boolean> {
  const rows = await db
    .select({ id: universityMembers.id })
    .from(universityMembers)
    .where(
      and(
        sql`LOWER(${universityMembers.email}) = ${email}`,
        inArray(universityMembers.status, UNIVERSITY_LIVE_STATUSES),
      ),
    )
    .limit(1);
  return rows.length > 0;
}
