// ---------------------------------------------------------------------------
// Coherent Ones University — Stripe webhook handlers.
//
// A University member is its OWN member class (see schema/university.ts), so
// every Stripe event touches TWO rows: the member entity (university_members)
// and its billing record (university_subscriptions).
//
// Three handlers (one per Stripe event we care about for University):
//
//   handleUniversityCheckout(db, session)
//     - Fired on `checkout.session.completed` when the session metadata carries
//       `product = "university"`. Chains `linkStripeCustomerToAccount` so
//       portal-auth can later resolve the customer, upserts the
//       `university_subscriptions` row idempotently on stripe_subscription_id,
//       and upserts the `university_members` row (status active, account_id
//       linked, joined_at set).
//       payment_status 'unpaid' (a delayed method such as a bank debit) is
//       recorded 'pending' instead: no access and no emails until invoice.paid.
//
//   activatePendingUniversityMembership(db, stripeSubscriptionId)
//     - Fired on `invoice.paid`. Flips a 'pending' membership to 'active' and
//       sends the emails that checkout held back. No-op for any other status.
//
//   handleUniversitySubscriptionUpdated(db, sub)
//     - Fired on `customer.subscription.updated`. Mirrors Stripe status onto
//       BOTH rows via mapStripeStatus:
//         active | trialing            → active
//         past_due | unpaid            → past_due
//         canceled | incomplete_expired → cancelled
//         (anything else, incl. paused) → leaves both rows untouched (no-op)
//       A 'pending' row can only be cancelled here, never activated or marked
//       past_due, and a 'cancelled' row stays cancelled.
//       The first past_due message stamps the member's past_due_since and sends
//       the card-bounce email; university-access.ts closes the member area two
//       weeks later. 'active' clears the date.
//
//   refreshOverdueUniversitySubscriptions(db)
//     - Daily, from the day-3 reminder job: asks Stripe how each past_due
//       subscription stands and passes the answer to the handler above.
//       Note: unlike Watchtower, the University status CHECK is
//       (pending|active|past_due|cancelled) — there is no 'paused' member
//       state, so a Stripe `paused` is a deliberate no-op here.
//
//   handleUniversitySubscriptionDeleted(db, sub)
//     - Fired on `customer.subscription.deleted`. Sets status='cancelled' on
//       that subscription row, and on the member only when no other of their
//       subscriptions is active or past_due. Rows are kept for history.
//
//   handleUniversityRefund(db, charge)
//     - Fired on `charge.refunded`. All of a payment given back takes back the
//       referral credit it earned; when it was the newest payment, the
//       subscription is ended at Stripe too, and the event above does the rest.
//
// All handlers are idempotent. Replaying the same Stripe event must not
// create duplicate rows or corrupt state — `handleUniversityCheckout` looks up
// an existing subscription by `stripe_subscription_id` first and an existing
// member by `email`; the two subscription handlers are pure UPDATEs.
//
// Wiring: `universityWebhookRouter` (see routes/university-checkout.ts) owns
// the actual /api/university/webhook route. Each product mounts its own
// raw-body router before express.json — see app.ts. Mirrors the single-tier
// $X/mo Watchtower template (services/watchtower-stripe-handler.ts).
// ---------------------------------------------------------------------------

import { and, eq, isNull, ne, or, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import {
  universityMembers,
  universitySubscriptions,
  universityVoiceAddons,
} from "@paperclipai/db";
import { linkStripeCustomerToAccount } from "./customer-account-linker.js";
import { logActivity } from "./activity-log.js";
import { issueService } from "./issues.js";
import { sendCreditscoreEmail } from "./creditscore-email-callback.js";
import { sendBrevoEmail } from "./brevo.js";
import { stripeRequest, universityStripeKey } from "./stripe-client.js";
import {
  invoiceSubscriptionId,
  refundedChargeInvoiceId,
  subscriptionPeriod,
  type StripeInvoiceSubscriptionLike,
  type StripeSubscriptionPeriodLike,
} from "./stripe-shapes.js";
import { handleReferralRefund } from "./university-referrals.js";
import {
  UNIVERSITY_LOGIN_URL,
  UNIVERSITY_LESSON_URL,
  UNIVERSITY_MANAGE_BILLING_URL,
  UNIVERSITY_REJOIN_URL,
  planLabel,
  priceDisplay,
  amountDisplay,
  firstNameFromDisplayName,
  buildNewMemberOwnerEmail,
} from "./university-email.js";
import {
  resolvePlanKey,
  countUniversityMembers,
  foundingCap,
  isFoundingEligible,
} from "./university-founding.js";
import { UNIVERSITY_LIVE_STATUSES } from "./university-access.js";
import { logger } from "../middleware/logger.js";

const COMPANY_ID =
  process.env.TEAM_DASHBOARD_COMPANY_ID || "8365d8c2-ea73-4c04-af78-a7db3ee7ecd4";

async function logUniversityActivity(
  db: Db,
  action: string,
  subscriptionId: string,
  details: Record<string, unknown>,
): Promise<void> {
  try {
    await logActivity(db, {
      companyId: COMPANY_ID,
      actorType: "system",
      actorId: "university_stripe_webhook",
      action,
      entityType: "university_subscription",
      entityId: subscriptionId,
      details,
    });
  } catch (err) {
    logger.error(
      { err, action, subscriptionId },
      "university-stripe-handler: activity log failed (non-fatal)",
    );
  }
}

// ---------------------------------------------------------------------------
// Type shapes — narrow Stripe event objects to just what we touch.
// We intentionally avoid pulling in the full Stripe SDK types because the
// REST client in services/stripe-client.ts is fetch-based.
// ---------------------------------------------------------------------------

export interface UniversityCheckoutSession {
  id: string;
  customer?: string | null;
  customer_email?: string | null;
  customer_details?: { email?: string | null } | null;
  subscription?: string | null;
  metadata?: Record<string, string> | null;
  /** 'paid' | 'no_payment_required' | 'unpaid' (money not cleared yet). */
  payment_status?: string | null;
}

export interface UniversityStripeSubscription {
  id: string;
  status: string;
}

// Welcome + receipt to the member, then the owner alerts. Every send is
// non-fatal: a mail failure must never break the webhook (mirrors the
// linkStripeCustomerToAccount try/catch in the checkout handler). Templates +
// FROM/voice live storefront-side; we only post the envelope. The receipt
// amount/plan label are plan-aware (monthly vs annual) via
// priceDisplay/planLabel. The CALLER guarantees this runs once per membership.
async function sendNewMemberNotices(
  db: Db,
  member: {
    email: string;
    displayName: string | null;
    plan: string;
    unitAmountCents: number | null;
    founding: boolean;
    memberId: string;
    subscriptionId: string;
  },
): Promise<void> {
  const {
    email,
    displayName,
    plan,
    unitAmountCents,
    founding,
    memberId,
    subscriptionId,
  } = member;
  const now = new Date();
  const firstName = firstNameFromDisplayName(displayName);
  // The member's REAL charged amount (founding $50 vs standard $79) — from
  // the recorded price when the checkout stamped it, else the plan default.
  // Receipts and owner alerts must never claim "$50" for a $79 member.
  const chargedDisplay =
    unitAmountCents != null ? amountDisplay(unitAmountCents) : priceDisplay(plan);
  try {
    await sendCreditscoreEmail({
      kind: "university_welcome",
      to: email,
      data: {
        firstName,
        loginUrl: UNIVERSITY_LOGIN_URL,
        lessonUrl: UNIVERSITY_LESSON_URL,
      },
    });
  } catch (err) {
    logger.error(
      { err, email, kind: "university_welcome" },
      "university-stripe-handler: welcome email failed (non-fatal)",
    );
  }
  try {
    await sendCreditscoreEmail({
      kind: "university_receipt",
      to: email,
      data: {
        amount: chargedDisplay,
        dateISO: now.toISOString(),
        plan: planLabel(plan),
        manageBillingUrl: UNIVERSITY_MANAGE_BILLING_URL,
      },
    });
  } catch (err) {
    logger.error(
      { err, email, kind: "university_receipt" },
      "university-stripe-handler: receipt email failed (non-fatal)",
    );
  }

  // Owner alert — notify the business inbox of every NEW paying member (Brevo).
  // Non-fatal: a mail failure must never break the webhook.
  try {
    const ownerTo = process.env.OWNER_ALERT_EMAIL || "info@coherencedaddy.com";
    const fromAddr = process.env.ALERT_EMAIL_FROM || "info@coherencedaddy.com";
    const mail = buildNewMemberOwnerEmail({
      email,
      displayName,
      plan: planLabel(plan),
      chargedDisplay,
      whenIso: now.toISOString(),
    });
    await sendBrevoEmail({
      from: `Coherence Daddy <${fromAddr}>`,
      to: ownerTo,
      subject: mail.subject,
      html: mail.html,
      text: mail.text,
    });
  } catch (err) {
    logger.error({ err, email }, "university-stripe-handler: owner alert failed (non-fatal)");
  }

  // Owner-legible dashboard feed line (separate from the audit log below, which
  // also covers the replay path). logUniversityActivity is itself non-fatal.
  await logUniversityActivity(db, "university.member.joined", subscriptionId, {
    email,
    displayName,
    plan,
    founding,
    memberId,
  });

  // Owner Inbox alert — surface every NEW paying member as a low-priority
  // issue in the cockpit Inbox. originKind/originId dedupe per member: the
  // issues table has no UNIQUE on (companyId, signup_alert, originId), so we
  // check for an existing row first (idempotent across webhook replays).
  // Non-fatal: an Inbox failure must never break the webhook.
  try {
    const originId = `member:${memberId}`;
    const existingAlerts = await issueService(db).list(COMPANY_ID, {
      originKind: "signup_alert",
      originId,
    });
    if (existingAlerts.length === 0) {
      await issueService(db).create(COMPANY_ID, {
        title: `New ${chargedDisplay} member: ${email}`,
        priority: "low",
        originKind: "signup_alert",
        originId,
      });
    }
  } catch (err) {
    logger.error(
      { err, email, memberId },
      "university-stripe-handler: inbox signup alert failed (non-fatal)",
    );
  }
}

// ---------------------------------------------------------------------------
// checkout.session.completed
// ---------------------------------------------------------------------------

export interface UniversityCheckoutResult {
  subscriptionId: string;
  memberId: string;
  created: boolean;
  plan: string;
  founding: boolean;
}

export async function handleUniversityCheckout(
  db: Db,
  session: UniversityCheckoutSession,
): Promise<UniversityCheckoutResult | null> {
  const metadata = session.metadata ?? {};
  if (metadata.product !== "university") {
    // Defensive: caller should already have routed by metadata.product, but
    // guard so a misrouted event doesn't insert a junk row.
    return null;
  }

  const displayName = metadata.displayName?.trim() || null;
  // Plan key set at checkout ('university_monthly' | 'university_annual').
  // Normalize defensively; unknown/missing → monthly.
  const plan = resolvePlanKey(metadata.plan);
  // Founding-100 pricing (routes/university-checkout.ts): the checkout route
  // stamps which price tier actually billed. founding_price present → exact
  // truth (founder = paid the founding rate); absent (in-flight sessions from
  // before the price switch deployed — they all billed founding-era prices) →
  // the count-recheck below decides, as it always did.
  const foundingPaid =
    metadata.founding_price === "true"
      ? true
      : metadata.founding_price === "false"
        ? false
        : null;
  const stripePriceId = metadata.stripe_price_id?.trim() || null;
  const parsedCents = Number.parseInt(metadata.unit_amount_cents ?? "", 10);
  const unitAmountCents =
    Number.isFinite(parsedCents) && parsedCents > 0 ? parsedCents : null;
  const stripeCustomerId =
    typeof session.customer === "string" ? session.customer : null;
  const stripeSubscriptionId =
    typeof session.subscription === "string" ? session.subscription : null;
  const sessionEmail =
    metadata.customerEmail
    || session.customer_details?.email
    || session.customer_email
    || null;
  const email = sessionEmail ? sessionEmail.trim().toLowerCase() : null;

  if (!email) {
    logger.warn(
      { sessionId: session.id, metadata },
      "university-stripe-handler: missing email in checkout metadata — skipping insert",
    );
    return null;
  }
  if (!stripeSubscriptionId) {
    logger.warn(
      { sessionId: session.id },
      "university-stripe-handler: checkout has no subscription id — skipping insert",
    );
    return null;
  }

  // Resolve account_id BEFORE the upserts so both the member and the
  // subscription point at the customer_accounts row from creation — this is
  // the shared magic-link login identity. Non-fatal on failure: rows are still
  // written with account_id=NULL and the email join still resolves the member.
  let accountId: string | null = null;
  if (stripeCustomerId) {
    try {
      const linked = await linkStripeCustomerToAccount(db, {
        email,
        stripeCustomerId,
      });
      accountId = linked?.accountId ?? null;
    } catch (err) {
      logger.error(
        { err, sessionId: session.id, email, stripeCustomerId },
        "university-stripe-handler: customer-account-linker failed (non-fatal) — rows inserted with account_id=NULL until manually relinked",
      );
    }
  }

  const now = new Date();
  const awaitingPayment = session.payment_status === "unpaid";
  const status = awaitingPayment ? "pending" : "active";

  // --- Subscription row (idempotent on stripe_subscription_id) ---
  const existingSub = await db
    .select({
      id: universitySubscriptions.id,
      status: universitySubscriptions.status,
    })
    .from(universitySubscriptions)
    .where(
      eq(universitySubscriptions.stripeSubscriptionId, stripeSubscriptionId),
    )
    .limit(1);
  // A redelivery of a checkout whose subscription has since failed or ended says
  // nothing about today: it must not reopen the membership.
  const outdated =
    existingSub[0]?.status === "past_due" || existingSub[0]?.status === "cancelled";

  let subscriptionId: string;
  let created: boolean;
  if (existingSub[0]) {
    await db
      .update(universitySubscriptions)
      .set({
        // An 'unpaid' redelivery must not undo a later invoice.paid.
        ...(awaitingPayment || outdated ? {} : { status }),
        plan,
        stripePriceId,
        unitAmountCents,
        stripeCustomerId,
        stripeCheckoutSessionId: session.id,
        email,
        accountId,
        updatedAt: now,
      })
      .where(eq(universitySubscriptions.id, existingSub[0].id))
      .returning({ id: universitySubscriptions.id });
    subscriptionId = existingSub[0].id;
    created = false;
  } else {
    const [row] = await db
      .insert(universitySubscriptions)
      .values({
        status,
        plan,
        stripePriceId,
        unitAmountCents,
        stripeCustomerId,
        stripeSubscriptionId,
        stripeCheckoutSessionId: session.id,
        email,
        accountId,
      })
      .returning({ id: universitySubscriptions.id });
    subscriptionId = row!.id;
    created = true;
  }

  // --- Member entity (idempotent on email) ---
  const existingMember = await db
    .select({
      id: universityMembers.id,
      status: universityMembers.status,
      founding: universityMembers.founding,
    })
    .from(universityMembers)
    .where(sql`LOWER(${universityMembers.email}) = ${email}`)
    .limit(1);

  let memberId: string;
  let founding: boolean;
  if (
    existingMember[0]
    && (outdated
      || (awaitingPayment
        && UNIVERSITY_LIVE_STATUSES.includes(existingMember[0].status)))
  ) {
    // Already a member: money that has not arrived takes nothing away.
    memberId = existingMember[0].id;
    founding = existingMember[0].founding;
  } else if (existingMember[0]) {
    // Re-activation / replay: NEVER recompute founding. A founder stays a
    // founder for life, and a late-comer must not be retro-promoted just
    // because they re-subscribed. We deliberately omit `founding` from the SET
    // so the stamped value is preserved, and read it back for the result/logs.
    const updated = await db
      .update(universityMembers)
      .set({
        status,
        plan,
        accountId,
        displayName,
        ...(awaitingPayment ? {} : { joinedAt: now }),
        updatedAt: now,
      })
      .where(eq(universityMembers.id, existingMember[0].id))
      .returning({
        id: universityMembers.id,
        founding: universityMembers.founding,
      });
    memberId = existingMember[0].id;
    founding = updated[0]?.founding ?? false;
  } else {
    // First activation: founding is decided ONCE, here, and stamped permanently
    // (see schema/university.ts). Preferred source: the price tier the checkout
    // actually billed (metadata.founding_price) — "founder" and "pays the
    // founding rate" can then never disagree. Fallback for sessions created
    // before the price switch deployed: the live count-vs-cap recheck (those
    // sessions all billed founding-era prices, and the count decides exactly as
    // it did pre-switch). The count is best-effort; a failure defaults to
    // non-founding so we never over-grant the price-locked rate by accident.
    if (foundingPaid !== null) {
      founding = foundingPaid;
    } else {
      let existingCount = Number.POSITIVE_INFINITY;
      try {
        existingCount = await countUniversityMembers(db);
      } catch (err) {
        logger.error(
          { err, sessionId: session.id, email },
          "university-stripe-handler: member count failed (non-fatal) — defaulting founding=false",
        );
      }
      founding = isFoundingEligible(existingCount, foundingCap());
    }
    const [row] = await db
      .insert(universityMembers)
      .values({
        email,
        displayName,
        status,
        plan,
        founding,
        accountId,
        joinedAt: awaitingPayment ? null : now,
      })
      .returning({ id: universityMembers.id });
    memberId = row!.id;
  }

  // Backfill the subscription's member_id now that the member row exists.
  await db
    .update(universitySubscriptions)
    .set({ memberId, updatedAt: now })
    .where(eq(universitySubscriptions.id, subscriptionId))
    .returning({ id: universitySubscriptions.id });

  // Activation emails (welcome + receipt) — ONLY on a genuinely new member.
  // `created` is true exactly when the subscription row was INSERTed (the
  // UNIQUE stripe_subscription_id idempotency key found no existing row); a
  // Stripe webhook RETRY of the same checkout.session.completed takes the
  // UPDATE path (created=false), so gating here is what stops the welcome +
  // receipt from being double-sent on every replay. An unpaid checkout sends
  // nothing here; activatePendingUniversityMembership does on invoice.paid.
  if (created && !awaitingPayment) {
    await sendNewMemberNotices(db, {
      email,
      displayName,
      plan,
      unitAmountCents,
      founding,
      memberId,
      subscriptionId,
    });
  }

  logger.info(
    {
      sessionId: session.id,
      subscriptionId,
      memberId,
      stripeSubscriptionId,
      created,
      plan,
      founding,
      email,
    },
    "university-stripe-handler: checkout processed",
  );

  await logUniversityActivity(
    db,
    created
      ? "university.subscription.created"
      : "university.subscription.checkout_replayed",
    subscriptionId,
    {
      stripeSessionId: session.id,
      stripeSubscriptionId,
      stripeCustomerId,
      memberId,
      email,
      accountId,
      plan,
      founding,
    },
  );

  return { subscriptionId, memberId, created, plan, founding };
}

// ---------------------------------------------------------------------------
// invoice.paid — the money for a 'pending' membership has arrived
// ---------------------------------------------------------------------------

/**
 * No-op unless this subscription is 'pending'. In one transaction: claim the
 * subscription (pending → active), then activate the member only if the claim
 * won. Mail goes out after the commit, so a redelivered or concurrent event
 * activates and emails once, and a failure leaves both rows 'pending'.
 */
export async function activatePendingUniversityMembership(
  db: Db,
  stripeSubscriptionId: string,
): Promise<boolean> {
  const now = new Date();
  const activated = await db.transaction(async (tx) => {
    const [sub] = await tx
      .update(universitySubscriptions)
      .set({ status: "active", updatedAt: now })
      .where(
        and(
          eq(universitySubscriptions.stripeSubscriptionId, stripeSubscriptionId),
          eq(universitySubscriptions.status, "pending"),
        ),
      )
      .returning({
        id: universitySubscriptions.id,
        memberId: universitySubscriptions.memberId,
        email: universitySubscriptions.email,
        plan: universitySubscriptions.plan,
        unitAmountCents: universitySubscriptions.unitAmountCents,
      });
    if (!sub) return null;

    const plan = resolvePlanKey(sub.plan);
    const [member] = await tx
      .update(universityMembers)
      .set({ status: "active", plan, joinedAt: now, updatedAt: now })
      .where(
        sub.memberId
          ? eq(universityMembers.id, sub.memberId)
          : sql`LOWER(${universityMembers.email}) = ${sub.email?.toLowerCase() ?? ""}`,
      )
      .returning({
        id: universityMembers.id,
        email: universityMembers.email,
        displayName: universityMembers.displayName,
        founding: universityMembers.founding,
      });
    // Paid but no member row yet: roll the claim back so Stripe redelivers.
    if (!member) {
      throw new Error(
        `university: invoice.paid for ${stripeSubscriptionId} found no member row`,
      );
    }
    return { sub, member, plan };
  });
  if (!activated) return false;
  const { sub, member, plan } = activated;

  await sendNewMemberNotices(db, {
    email: member.email,
    displayName: member.displayName,
    plan,
    unitAmountCents: sub.unitAmountCents,
    founding: member.founding,
    memberId: member.id,
    subscriptionId: sub.id,
  });
  await logUniversityActivity(db, "university.subscription.status.active", sub.id, {
    stripeSubscriptionId,
    memberId: member.id,
    source: "invoice.paid",
  });
  return true;
}

// A cancel/delete touches its own subscription row. The member loses access
// only when NO subscription of theirs is still active or past_due, so ending a
// second or never-paid one cannot revoke a paying member. Returns true when this
// call cancelled the member, so the goodbye mail goes out once.
async function cancelMemberIfNothingLive(
  db: Db,
  row: { memberId: string | null; email: string | null },
  now: Date,
): Promise<boolean> {
  if (!row.memberId && !row.email) return false;
  const cancelled = await db
    .update(universityMembers)
    .set({ status: "cancelled", updatedAt: now })
    .where(
      and(
        row.memberId
          ? eq(universityMembers.id, row.memberId)
          : sql`LOWER(${universityMembers.email}) = ${row.email!.toLowerCase()}`,
        ne(universityMembers.status, "cancelled"),
        sql`NOT EXISTS (
          SELECT 1 FROM ${universitySubscriptions}
          WHERE ${universitySubscriptions.status} IN ('active', 'past_due')
            AND (${universitySubscriptions.memberId} = ${universityMembers.id}
              OR LOWER(${universitySubscriptions.email}) = LOWER(${universityMembers.email}))
        )`,
      ),
    )
    .returning({ id: universityMembers.id });
  return cancelled.length > 0;
}

// The renewal payment failed. Starts the two weeks (university-access.ts) if this
// is news; later messages about the same failure keep the first date. A member
// with another subscription that is paid is left alone. Returns true when it
// started.
async function markMemberOverdue(
  db: Db,
  row: { memberId: string | null; email: string | null },
  now: Date,
): Promise<boolean> {
  if (!row.memberId && !row.email) return false;
  const marked = await db
    .update(universityMembers)
    .set({ status: "past_due", pastDueSince: now, updatedAt: now })
    .where(
      and(
        row.memberId
          ? eq(universityMembers.id, row.memberId)
          : sql`LOWER(${universityMembers.email}) = ${row.email!.toLowerCase()}`,
        or(
          ne(universityMembers.status, "past_due"),
          isNull(universityMembers.pastDueSince),
        ),
        sql`NOT EXISTS (
          SELECT 1 FROM ${universitySubscriptions}
          WHERE ${universitySubscriptions.status} = 'active'
            AND (${universitySubscriptions.memberId} = ${universityMembers.id}
              OR LOWER(${universitySubscriptions.email}) = LOWER(${universityMembers.email}))
        )`,
      ),
    )
    .returning({ id: universityMembers.id });
  return marked.length > 0;
}

// ---------------------------------------------------------------------------
// customer.subscription.updated
// ---------------------------------------------------------------------------

export type UniversityStatus = "active" | "past_due" | "cancelled";

export function mapStripeStatus(stripeStatus: string): UniversityStatus | null {
  switch (stripeStatus) {
    case "active":
    case "trialing":
      return "active";
    case "past_due":
    case "unpaid":
      return "past_due";
    case "canceled":
    case "incomplete_expired":
      return "cancelled";
    case "incomplete":
      // Pre-payment state; leave the rows untouched.
      return null;
    default:
      // Unmapped (incl. Stripe 'paused' — University has no paused member
      // state). Leave both rows untouched.
      return null;
  }
}

export async function handleUniversitySubscriptionUpdated(
  db: Db,
  sub: UniversityStripeSubscription,
): Promise<{ matched: number; status: UniversityStatus | null }> {
  const status = mapStripeStatus(sub.status);
  if (!status) {
    logger.info(
      { stripeSubscriptionId: sub.id, stripeStatus: sub.status },
      "university-stripe-handler: subscription.updated → unmapped status, no-op",
    );
    return { matched: 0, status: null };
  }
  // Ended: the same as Stripe's "deleted" message, goodbye mail included. The
  // daily check can hear of it first, and that message then changes nothing.
  if (sub.status === "canceled") {
    return { ...(await handleUniversitySubscriptionDeleted(db, sub)), status };
  }

  const now = new Date();

  // A 'pending' row has not been paid for, so only invoice.paid may activate
  // it: Stripe's subscription status can run ahead of a bank debit, and
  // 'past_due' would grant access too. 'cancelled' is final at Stripe, so a
  // message that arrives late must not bring it back. Cancelling still applies.
  const bySubscription = eq(universitySubscriptions.stripeSubscriptionId, sub.id);
  const updatedSubs = await db
    .update(universitySubscriptions)
    .set({ status, updatedAt: now })
    .where(
      status === "cancelled"
        ? bySubscription
        : and(
            bySubscription,
            sql`COALESCE(${universitySubscriptions.status}, '') NOT IN ('pending', 'cancelled')`,
          ),
    )
    .returning({
      id: universitySubscriptions.id,
      memberId: universitySubscriptions.memberId,
      email: universitySubscriptions.email,
    });

  // Mirror onto the member entity. We match members through the subscription's
  // member_id when present, else fall back to the subscription email.
  const newlyOverdue: typeof updatedSubs = [];
  for (const row of updatedSubs) {
    if (status === "cancelled") {
      await cancelMemberIfNothingLive(db, row, now);
    } else if (status === "past_due") {
      if (await markMemberOverdue(db, row, now)) newlyOverdue.push(row);
    } else if (row.memberId) {
      await db
        .update(universityMembers)
        .set({ status, pastDueSince: null, updatedAt: now })
        .where(eq(universityMembers.id, row.memberId));
    } else if (row.email) {
      await db
        .update(universityMembers)
        .set({ status, pastDueSince: null, updatedAt: now })
        .where(sql`LOWER(${universityMembers.email}) = ${row.email.toLowerCase()}`);
    }
  }

  if (updatedSubs.length === 0) {
    logger.warn(
      { stripeSubscriptionId: sub.id, status },
      "university-stripe-handler: subscription.updated received but no matching row it may change",
    );
  } else {
    logger.info(
      { stripeSubscriptionId: sub.id, status, matched: updatedSubs.length },
      "university-stripe-handler: subscription.updated → status mirrored",
    );
    for (const row of updatedSubs) {
      await logUniversityActivity(
        db,
        `university.subscription.status.${status}`,
        row.id,
        {
          stripeSubscriptionId: sub.id,
          stripeStatus: sub.status,
          mappedStatus: status,
        },
      );
    }

    // Card-bounce email (touch 1), once per failure. Non-fatal: a mail failure
    // must never break the webhook. Templates live storefront-side.
    for (const row of newlyOverdue) {
      if (!row.email) continue;
      try {
        await sendCreditscoreEmail({
          kind: "university_past_due",
          to: row.email,
          data: {
            manageBillingUrl: UNIVERSITY_MANAGE_BILLING_URL,
            touch: 1,
          },
        });
      } catch (err) {
        logger.error(
          { err, email: row.email, kind: "university_past_due" },
          "university-stripe-handler: past_due email failed (non-fatal)",
        );
      }
    }
  }
  return { matched: updatedSubs.length, status };
}

/**
 * Ask Stripe how each overdue subscription stands and mirror the answer. Without
 * this, a 'paid' message that got lost or came out of order would leave a paying
 * member locked out. The day-3 reminder job runs it daily, before any reminder.
 */
export async function refreshOverdueUniversitySubscriptions(db: Db): Promise<void> {
  const overdue = await db
    .select({ id: universitySubscriptions.stripeSubscriptionId })
    .from(universitySubscriptions)
    .where(eq(universitySubscriptions.status, "past_due"));
  for (const { id } of overdue) {
    if (!id) continue;
    try {
      const { status } = await stripeRequest<{ status: string }>(
        "GET",
        `/subscriptions/${id}`,
        undefined,
        universityStripeKey(),
      );
      // Also when it is still past_due: a member whose other, paid subscription
      // has ended since then gets their two weeks from here on.
      await handleUniversitySubscriptionUpdated(db, { id, status });
    } catch (err) {
      logger.error(
        { err, stripeSubscriptionId: id },
        "university-stripe-handler: could not check an overdue subscription with Stripe (non-fatal)",
      );
    }
  }
}

// ---------------------------------------------------------------------------
// customer.subscription.deleted
// ---------------------------------------------------------------------------

export async function handleUniversitySubscriptionDeleted(
  db: Db,
  sub: UniversityStripeSubscription,
): Promise<{ matched: number }> {
  const now = new Date();

  const updatedSubs = await db
    .update(universitySubscriptions)
    .set({ status: "cancelled", canceledAt: now, updatedAt: now })
    .where(eq(universitySubscriptions.stripeSubscriptionId, sub.id))
    .returning({
      id: universitySubscriptions.id,
      memberId: universitySubscriptions.memberId,
      email: universitySubscriptions.email,
    });

  const lostAccess: typeof updatedSubs = [];
  for (const row of updatedSubs) {
    if (await cancelMemberIfNothingLive(db, row, now)) lostAccess.push(row);
  }

  if (updatedSubs.length === 0) {
    logger.warn(
      { stripeSubscriptionId: sub.id },
      "university-stripe-handler: subscription.deleted received but no matching row",
    );
  } else {
    logger.info(
      { stripeSubscriptionId: sub.id, matched: updatedSubs.length },
      "university-stripe-handler: subscription.deleted → status=cancelled",
    );
    for (const row of updatedSubs) {
      await logUniversityActivity(
        db,
        "university.subscription.cancelled",
        row.id,
        { stripeSubscriptionId: sub.id, stripeStatus: sub.status },
      );
    }

    // "Here's the door back" email. Non-fatal: a mail failure must never break
    // the webhook. accessEndDateISO is omitted — the narrow deleted-event shape
    // doesn't carry a reliable period end, and the contract marks it optional.
    // Not sent to someone another subscription keeps in.
    for (const row of lostAccess) {
      if (!row.email) continue;
      try {
        await sendCreditscoreEmail({
          kind: "university_canceled",
          to: row.email,
          data: {
            rejoinUrl: UNIVERSITY_REJOIN_URL,
          },
        });
      } catch (err) {
        logger.error(
          { err, email: row.email, kind: "university_canceled" },
          "university-stripe-handler: canceled email failed (non-fatal)",
        );
      }
    }
  }
  return { matched: updatedSubs.length };
}

// ---------------------------------------------------------------------------
// charge.refunded
// ---------------------------------------------------------------------------

export type UniversityRefundedCharge = {
  id: string;
  customer?: string | null;
  /** True only when all of the payment was given back, not a part of it. */
  refunded?: boolean;
  invoice?: string | null;
  payment_intent?: string | null;
};

/**
 * All of a membership payment was given back (owner, 2026-12-24): the referral
 * credit that payment earned is taken back, and when it was the newest payment
 * the membership ends at once. Part of a payment given back changes nothing.
 *
 * Throws when Stripe cannot be asked, so that Stripe delivers the event again;
 * every step can run twice.
 */
export async function handleUniversityRefund(
  db: Db,
  charge: UniversityRefundedCharge,
): Promise<void> {
  if (!charge.refunded || !charge.customer) return;

  // All products bill on one Stripe account, so this endpoint hears of every
  // refund. Ask Stripe only about our members' ones.
  const subs = await db
    .select({
      id: universitySubscriptions.stripeSubscriptionId,
      status: universitySubscriptions.status,
    })
    .from(universitySubscriptions)
    .where(eq(universitySubscriptions.stripeCustomerId, charge.customer));
  if (subs.length === 0) return;

  const key = universityStripeKey();
  const get = <T>(path: string) => stripeRequest<T>("GET", path, undefined, key);

  const invoiceId = await refundedChargeInvoiceId(charge, get);
  if (!invoiceId) return;
  const invoice = await get<StripeInvoiceSubscriptionLike & { created: number }>(
    `/invoices/${encodeURIComponent(invoiceId)}`,
  );
  const subscriptionId = invoiceSubscriptionId(invoice);
  const sub = subs.find((s) => s.id === subscriptionId);
  if (!subscriptionId || !sub) return; // something else this member bought

  await handleReferralRefund(db, { ...charge, invoice: invoiceId });
  if (sub.status === "cancelled") return;

  const newer = await get<{ data?: Array<{ amount_paid?: number }> }>(
    `/invoices?${new URLSearchParams({
      subscription: subscriptionId,
      status: "paid",
      "created[gt]": String(invoice.created),
      limit: "100",
    })}`,
  );
  if (newer.data?.some((i) => (i.amount_paid ?? 0) > 0)) {
    logger.info(
      { chargeId: charge.id, stripeSubscriptionId: subscriptionId },
      "university-stripe-handler: refund of an older payment, membership unchanged",
    );
    return;
  }

  // Refunded and ended in one step at Stripe: our row may not know yet.
  const live = await get<{ status?: string }>(`/subscriptions/${subscriptionId}`);
  if (live.status === "canceled") return;
  await stripeRequest("DELETE", `/subscriptions/${subscriptionId}`, undefined, key);
  logger.info(
    { chargeId: charge.id, stripeSubscriptionId: subscriptionId },
    "university-stripe-handler: newest payment refunded in full → subscription ended",
  );
}

// ---------------------------------------------------------------------------
// Rex VOICE ADD-ONS (Phase 2) — paid monthly voice-minute upgrades.
//
// A separate Stripe subscription (Starwise account) layered on top of the $50
// membership. One row per subscription in `university_voice_addons`, keyed by
// `stripe_subscription_id` (UNIQUE). The member's monthly voice cap is the free
// 3600 s plus the active add-on's seconds (services/voice-budget.ts addonSeconds).
//
//   handleVoiceAddonCheckout           — checkout.session.completed w/ metadata
//                                        product='university_voice_addon'.
//                                        INSERT ... ON CONFLICT idempotent upsert
//                                        (member_id + tier from metadata; the
//                                        subscription is the idempotency key).
//   handleVoiceAddonSubscriptionUpdated — customer.subscription.updated: mirror
//                                        status + current_period_end onto the row.
//                                        UPDATE-only (keyed by sub id); a sub with
//                                        no add-on row is not ours → no-op.
//   handleVoiceAddonSubscriptionDeleted — customer.subscription.deleted: flip the
//                                        row to canceled. UPDATE-only, no-op if
//                                        no row.
//
// All idempotent. Tier→price mapping (checkout) and price→tier (webhook) share
// VOICE_ADDON_TIERS below — one source of truth. The tier→seconds duplicate
// (services/voice-budget.ts VOICE_ADDON_TIER_SECONDS) is the cap authority; kept
// separate so the meter never imports Stripe price ids.
// ---------------------------------------------------------------------------

export type VoiceAddonTier = "1hr" | "2p5hr";

// The metadata.product marker that routes a checkout to the add-on handler.
export const VOICE_ADDON_PRODUCT = "university_voice_addon";

// tier → { Stripe price, seconds granted }. Price ids come from
// VOICE_ADDON_PRICE_1HR / VOICE_ADDON_PRICE_2P5HR so a Stripe account move is an
// env change, not a code change (owner 2026-11-12: CD revenue → the Exegesis
// account). Defaults are the add-on prices on acct_1TsdfKI4ork6rI44 (the
// 2026-07-13 cutover account); seconds mirror VOICE_ADDON_TIER_SECONDS.
export const VOICE_ADDON_TIERS: Record<
  VoiceAddonTier,
  { priceId: string; seconds: number }
> = {
  "1hr": {
    priceId:
      process.env.VOICE_ADDON_PRICE_1HR?.trim() || "price_1TseAAI4ork6rI44c6yhHEkn",
    seconds: 3600,
  },
  "2p5hr": {
    priceId:
      process.env.VOICE_ADDON_PRICE_2P5HR?.trim() || "price_1TseAAI4ork6rI44sBsZgLJf",
    seconds: 9000,
  },
};

// Reverse lookup: Stripe price id → tier, or null when it isn't an add-on price.
export function voiceAddonTierByPriceId(
  priceId: string,
): VoiceAddonTier | null {
  for (const tier of Object.keys(VOICE_ADDON_TIERS) as VoiceAddonTier[]) {
    if (VOICE_ADDON_TIERS[tier].priceId === priceId) return tier;
  }
  return null;
}

// A minimal, API-version-tolerant shape for an invoice line item's price ref:
// classic `price.id`, legacy `plan.id`, and the newer string id at
// `pricing.price_details.price`. Only the price id matters for the add-on check.
export interface InvoiceLineForAddonCheck {
  price?: { id?: string | null } | null;
  plan?: { id?: string | null } | null;
  pricing?: { price_details?: { price?: string | null } | null } | null;
}

// Order-independent add-on detection: does this invoice bill a voice add-on
// price? Reads the invoice's OWN line items — which Stripe embeds inline in the
// invoice.paid webhook payload — so an add-on invoice is identified even before
// checkout.session.completed has written the university_voice_addons row (Stripe
// events can arrive out of order). Meant to be OR'd with isVoiceAddonSubscription:
// it's an add-on iff EITHER the line items OR the DB row say so.
export function invoiceLinesAreVoiceAddon(
  lines: InvoiceLineForAddonCheck[] | null | undefined,
): boolean {
  if (!Array.isArray(lines)) return false;
  for (const line of lines) {
    const priceId =
      line?.price?.id ??
      line?.plan?.id ??
      line?.pricing?.price_details?.price ??
      null;
    if (priceId && voiceAddonTierByPriceId(priceId)) return true;
  }
  return false;
}

// Map Stripe's subscription status to the add-on's two-state column, with a
// THREE-way outcome that mirrors the membership mapStripeStatus above:
//   active | trialing              → 'active'
//   canceled | incomplete_expired  → 'canceled'
//   incomplete | past_due | unpaid → null  (leave the row untouched — no-op)
//   (anything else, incl. paused)  → null
// Returning null NO-OPS the row so an out-of-order pre-payment 'incomplete'
// (or a transient dunning past_due) can't flip a just-activated paying member's
// add-on to 'canceled' and zero their paid cap. This matches the membership
// convention (Rule 9): mapStripeStatus never cancels on past_due/unpaid — it
// keeps the member in a still-entitled retained state (voice-budget's member
// lookup counts past_due as valid). The add-on column has no 'past_due' value,
// so the faithful analog is to leave the row as-is rather than cancel it. Only
// 'active' rows count toward the voice cap.
function mapAddonStatus(stripeStatus: string): "active" | "canceled" | null {
  switch (stripeStatus) {
    case "active":
    case "trialing":
      return "active";
    case "canceled":
    case "incomplete_expired":
      return "canceled";
    default:
      // incomplete (pre-payment), past_due, unpaid, paused, and anything
      // unmapped — leave the row untouched.
      return null;
  }
}

export interface VoiceAddonCheckoutSession {
  id: string;
  subscription?: string | null;
  metadata?: Record<string, string> | null;
  client_reference_id?: string | null;
}

// The period sits on the items since Stripe 2025-03-31.basil
// (`items.data[].current_period_end`); before, on the subscription.
export interface VoiceAddonSubscription extends StripeSubscriptionPeriodLike {
  id: string;
  status: string;
}

// True when this Stripe subscription id belongs to a voice add-on row. The
// invoice.paid dispatch uses this to SKIP the membership referral engine for
// add-on invoices: applyCreditForPayer keys off the payer and assumes a flat
// $50/mo membership bill, so a $10/$20 add-on invoice would drain the member's
// standing referral credit against the wrong headroom. Mirrors the addon-first
// fall-through already used for subscription.updated/.deleted.
export async function isVoiceAddonSubscription(
  db: Db,
  stripeSubscriptionId: string,
): Promise<boolean> {
  const rows = await db
    .select({ id: universityVoiceAddons.id })
    .from(universityVoiceAddons)
    .where(eq(universityVoiceAddons.stripeSubscriptionId, stripeSubscriptionId))
    .limit(1);
  return rows.length > 0;
}

// checkout.session.completed → upsert the add-on row. Idempotent on
// stripe_subscription_id: a Stripe webhook retry updates the existing row.
export async function handleVoiceAddonCheckout(
  db: Db,
  session: VoiceAddonCheckoutSession,
): Promise<{ addonId: string; memberId: string; tier: VoiceAddonTier } | null> {
  const metadata = session.metadata ?? {};
  if (metadata.product !== VOICE_ADDON_PRODUCT) return null;

  const memberId = metadata.memberId || session.client_reference_id || null;
  const tier =
    metadata.tier === "1hr" || metadata.tier === "2p5hr"
      ? (metadata.tier as VoiceAddonTier)
      : null;
  const stripeSubscriptionId =
    typeof session.subscription === "string" ? session.subscription : null;

  if (!memberId || !tier || !stripeSubscriptionId) {
    logger.warn(
      { sessionId: session.id, memberId, tier, stripeSubscriptionId },
      "voice-addon: checkout missing memberId/tier/subscription — skipping upsert",
    );
    return null;
  }

  const priceId = VOICE_ADDON_TIERS[tier].priceId;
  const now = new Date();
  const upserted = await db
    .insert(universityVoiceAddons)
    .values({
      memberId,
      stripeSubscriptionId,
      stripePriceId: priceId,
      tier,
      status: "active",
    })
    .onConflictDoUpdate({
      target: universityVoiceAddons.stripeSubscriptionId,
      set: {
        memberId,
        stripePriceId: priceId,
        tier,
        status: "active",
        updatedAt: now,
      },
    })
    .returning({ id: universityVoiceAddons.id });
  const addonId = upserted[0]?.id ?? "";

  logger.info(
    { sessionId: session.id, addonId, memberId, tier, stripeSubscriptionId },
    "voice-addon: checkout processed",
  );
  await logUniversityActivity(db, "university.voice_addon.activated", addonId, {
    stripeSessionId: session.id,
    stripeSubscriptionId,
    memberId,
    tier,
  });
  return { addonId, memberId, tier };
}

// customer.subscription.updated → mirror status + period end onto the add-on
// row. UPDATE-only: a subscription with no add-on row is a membership (or
// unrelated) sub, so matched=0 tells the dispatcher to fall through.
export async function handleVoiceAddonSubscriptionUpdated(
  db: Db,
  sub: VoiceAddonSubscription,
): Promise<{ matched: number }> {
  const status = mapAddonStatus(sub.status);

  // No-op status (incomplete / past_due / unpaid / paused): leave the row
  // untouched so an out-of-order event can't zero a just-activated paid cap. We
  // still probe whether this sub is an add-on so the dispatcher's addon-first
  // fall-through works: matched>0 means "this is ours, don't fall through to the
  // membership handler" even though we wrote nothing.
  if (!status) {
    const existing = await db
      .select({ id: universityVoiceAddons.id })
      .from(universityVoiceAddons)
      .where(eq(universityVoiceAddons.stripeSubscriptionId, sub.id))
      .limit(1);
    if (existing.length > 0) {
      logger.info(
        { stripeSubscriptionId: sub.id, stripeStatus: sub.status },
        "voice-addon: subscription.updated → unmapped status, row left untouched (no-op)",
      );
    }
    return { matched: existing.length };
  }

  const currentPeriodEnd = subscriptionPeriod(sub).end;
  const updated = await db
    .update(universityVoiceAddons)
    .set({ status, currentPeriodEnd, updatedAt: new Date() })
    .where(eq(universityVoiceAddons.stripeSubscriptionId, sub.id))
    .returning({ id: universityVoiceAddons.id });

  if (updated.length > 0) {
    logger.info(
      { stripeSubscriptionId: sub.id, status, matched: updated.length },
      "voice-addon: subscription.updated → status mirrored",
    );
  }
  return { matched: updated.length };
}

// customer.subscription.deleted → flip the add-on row to canceled. UPDATE-only;
// matched=0 means it wasn't an add-on sub (dispatcher falls through).
export async function handleVoiceAddonSubscriptionDeleted(
  db: Db,
  sub: VoiceAddonSubscription,
): Promise<{ matched: number }> {
  const currentPeriodEnd = subscriptionPeriod(sub).end;
  const updated = await db
    .update(universityVoiceAddons)
    .set({ status: "canceled", currentPeriodEnd, updatedAt: new Date() })
    .where(eq(universityVoiceAddons.stripeSubscriptionId, sub.id))
    .returning({ id: universityVoiceAddons.id });

  if (updated.length > 0) {
    logger.info(
      { stripeSubscriptionId: sub.id, matched: updated.length },
      "voice-addon: subscription.deleted → status=canceled",
    );
    for (const row of updated) {
      await logUniversityActivity(
        db,
        "university.voice_addon.canceled",
        row.id,
        { stripeSubscriptionId: sub.id },
      );
    }
  }
  return { matched: updated.length };
}
