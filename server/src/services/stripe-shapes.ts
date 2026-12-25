// Readers for Stripe fields whose place changed between API versions.
//
// Stripe API 2025-03-31.basil (Stripe changelog, basil/2025-03-31) moved:
//  - a Subscription's billing period: `current_period_start` / `current_period_end`
//    left the subscription and sit on each item, `items.data[].current_period_*`;
//  - an Invoice's subscription id: `invoice.subscription` became
//    `invoice.parent.subscription_details.subscription`;
//  - an invoice line's `type` / `subscription`: now `parent.type =
//    "subscription_item_details"` and `parent.subscription_item_details.subscription`.
//  - a refunded Charge's `invoice`: the link is an InvoicePayment, a call of its own.
// The live webhook endpoints run 2026-06-24.dahlia (docs/deploy/stripe-runbook.md).
// REST calls carry no Stripe-Version header (services/stripe-client.ts), so they
// get the account's default version, which nothing here records. Each reader
// takes the basil shape first and the older shape as a fallback.

type Unix = number | null | undefined;

function fromUnix(secs: Unix): Date | null {
  return typeof secs === "number" && Number.isFinite(secs) ? new Date(secs * 1000) : null;
}

export type StripeSubscriptionPeriodLike = {
  current_period_start?: number | null;
  current_period_end?: number | null;
  items?: {
    data?: Array<{ current_period_start?: number | null; current_period_end?: number | null }> | null;
  } | null;
};

// The subscription's current billing period: the item whose period ends last
// (basil), else the subscription's own fields (before basil). Null, never an
// Invalid Date, when neither shape carries it.
export function subscriptionPeriod(
  sub: StripeSubscriptionPeriodLike | null | undefined,
): { start: Date | null; end: Date | null } {
  let item: { current_period_start?: number | null; current_period_end?: number | null } | null = null;
  for (const it of sub?.items?.data ?? []) {
    const end = it.current_period_end;
    if (typeof end !== "number") continue;
    if (item === null || end > (item.current_period_end as number)) item = it;
  }
  if (item) return { start: fromUnix(item.current_period_start), end: fromUnix(item.current_period_end) };
  return { start: fromUnix(sub?.current_period_start), end: fromUnix(sub?.current_period_end) };
}

export type StripeInvoiceSubscriptionLike = {
  subscription?: string | null;
  parent?: { subscription_details?: { subscription?: string | null } | null } | null;
};

export function invoiceSubscriptionId(inv: StripeInvoiceSubscriptionLike): string | undefined {
  const basil = inv.parent?.subscription_details?.subscription;
  if (typeof basil === "string") return basil;
  return typeof inv.subscription === "string" ? inv.subscription : undefined;
}

export type StripeInvoiceLineLike = {
  type?: string;
  subscription?: string | null;
  period?: { start?: number | null; end?: number | null } | null;
  parent?: {
    type?: string;
    subscription_item_details?: { subscription?: string | null } | null;
  } | null;
};

// The period an invoice paid for, for one subscription. Stripe documents
// `invoice.period_end` as "the latest timestamp at which invoice items can be
// associated with this invoice" and says to "use the line item period to get
// the service period for each price"; a line's `period` is, "for subscription
// line items, ... the subscription period" (docs.stripe.com/api/invoices/object,
// docs.stripe.com/api/invoice-line-item/object). On a renewal, invoice.period_*
// is the month before. So: the subscription line of this subscription whose
// period ends last (a proration line of a mid-period change ends at the old
// period end). Null when the invoice carries no such line.
export function invoiceSubscriptionPeriod(
  inv: { lines?: { data?: StripeInvoiceLineLike[] | null } | null },
  subscriptionId: string,
): { start: Date | null; end: Date } | null {
  let best: StripeInvoiceLineLike | null = null;
  for (const line of inv.lines?.data ?? []) {
    const lineSubscription =
      line.parent?.type === "subscription_item_details"
        ? line.parent.subscription_item_details?.subscription
        : line.type === "subscription"
          ? line.subscription
          : undefined;
    if (lineSubscription === undefined) continue;
    if (lineSubscription != null && lineSubscription !== subscriptionId) continue;
    const end = line.period?.end;
    if (typeof end !== "number") continue;
    if (best === null || end > (best.period?.end as number)) best = line;
  }
  if (!best) return null;
  return { start: fromUnix(best.period?.start), end: fromUnix(best.period?.end) as Date };
}

// The invoice a refunded charge paid. Stripe 2025-03-31.basil removed
// `invoice` from the Charge and the PaymentIntent; the link is an
// InvoicePayment, listed with payment[type]=payment_intent and
// payment[payment_intent]=<id> (changelog basil/2025-03-31, "Adds support for
// multiple (partial) payments on invoices"; docs.stripe.com/api/invoice-payment).
// Before basil the charge, or failing that its PaymentIntent, names it. REST
// calls get the account's default API version, which is not recorded here, so
// both are tried. `get` is the caller's GET, on the caller's Stripe account.
export async function refundedChargeInvoiceId(
  charge: { invoice?: string | null; payment_intent?: string | null },
  get: <T>(path: string) => Promise<T>,
): Promise<string | null> {
  if (typeof charge.invoice === "string") return charge.invoice;
  if (typeof charge.payment_intent !== "string") return null;
  const query = new URLSearchParams({
    "payment[type]": "payment_intent",
    "payment[payment_intent]": charge.payment_intent,
    limit: "1",
  });
  const payments = await get<{ data?: Array<{ invoice?: string | { id?: string } | null }> }>(
    `/invoice_payments?${query.toString()}`,
  );
  const paid = payments.data?.[0]?.invoice;
  if (typeof paid === "string") return paid;
  if (paid?.id) return paid.id;
  const intent = await get<{ invoice?: string | null }>(
    `/payment_intents/${encodeURIComponent(charge.payment_intent)}`,
  );
  return typeof intent.invoice === "string" ? intent.invoice : null;
}
