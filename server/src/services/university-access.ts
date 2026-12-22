// ---------------------------------------------------------------------------
// Coherent Ones University — which membership statuses grant access.
//
// One rule, shared by the portal entitlement (page gate), the member API gate
// and the checkout's "already a member" refusal: 'active' and 'past_due' have
// access; 'pending' (money not cleared) and 'cancelled' do not.
// ---------------------------------------------------------------------------

import { inArray } from "drizzle-orm";
import { universityMembers } from "@paperclipai/db";

export const UNIVERSITY_ACCESS_STATUSES = ["active", "past_due"];

/** WHERE condition: this university_members row grants access today. */
export function universityHasAccessStatus() {
  return inArray(universityMembers.status, UNIVERSITY_ACCESS_STATUSES);
}
