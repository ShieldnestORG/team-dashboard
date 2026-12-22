// ---------------------------------------------------------------------------
// Coherent Ones University — which membership statuses grant access.
//
// One rule, shared by the portal entitlement (page gate), the member API gate
// and the checkout's "already a member" refusal: 'active' and 'past_due' have
// access; 'pending' (money not cleared) and 'cancelled' do not.
// ---------------------------------------------------------------------------

import { and, inArray, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { universityMembers } from "@paperclipai/db";

export const UNIVERSITY_ACCESS_STATUSES = ["active", "past_due"];

/** WHERE condition: this university_members row grants access today. */
export function universityHasAccessStatus() {
  return inArray(universityMembers.status, UNIVERSITY_ACCESS_STATUSES);
}

/** Does this (trimmed, lowercased) email already have a membership with access? */
export async function emailHasUniversityAccess(
  db: Db,
  email: string,
): Promise<boolean> {
  const rows = await db
    .select({ id: universityMembers.id })
    .from(universityMembers)
    .where(
      and(
        sql`LOWER(${universityMembers.email}) = ${email}`,
        universityHasAccessStatus(),
      ),
    )
    .limit(1);
  return rows.length > 0;
}
