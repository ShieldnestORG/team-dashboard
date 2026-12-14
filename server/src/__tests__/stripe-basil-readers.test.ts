// Every Stripe reader that Stripe API 2025-03-31.basil broke, on the shapes the
// live account sends (follow-up 6, 13 Dec). Stripe's changelog, basil/2025-03-31:
//  - a Subscription's `current_period_start` / `current_period_end` moved onto
//    each item, `items.data[].current_period_*`;
//  - an Invoice's `subscription` moved to `parent.subscription_details.subscription`.
// The live webhook endpoints run 2026-06-24.dahlia (docs/deploy/stripe-runbook.md),
// and REST calls carry no Stripe-Version header (services/stripe-client.ts), so
// they get the account's default version, which nothing in the repo records.
// Before this fix these readers saw `undefined`: invoices matched no row (no
// renewal date, no past-due mark) and subscription periods came out null or,
// for the University cancel, an Invalid Date that turned a cancel Stripe had
// already applied into a 500.
//
// Also, `invoice.period_*` is not the paid period: Stripe documents
// `invoice.period_end` as "the latest timestamp at which invoice items can be
// associated with this invoice" and the line's `period` as the subscription
// period (docs.stripe.com/api/invoices/object, /api/invoice-line-item/object).
// On a renewal it is the month BEFORE. Readers take the subscription line.
//
// Nothing here calls Stripe: stripe-client is mocked, and intel-billing's own
// fetch-based client gets a stubbed global fetch.

import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import {
  bundleSubscriptions,
  creditscoreSubscriptions,
  directoryListings,
  intelCustomers,
  universityCreditLedger,
  universityReferrals,
  universityVoiceAddons,
} from "@paperclipai/db";

const mocks = vi.hoisted(() => ({ stripeRequest: vi.fn() }));

vi.mock("../services/stripe-client.js", () => ({
  stripeRequest: mocks.stripeRequest,
  stripeConfigured: () => true,
  verifyStripeSignature: () => true,
  universityStripeKey: () => "test-university-key",
}));
vi.mock("../services/email-templates.js", () => ({ sendTransactional: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../services/customer-account-linker.js", () => ({ linkStripeCustomerToAccount: vi.fn() }));
vi.mock("../services/creditscore-email-callback.js", () => ({ sendCreditscoreEmail: vi.fn() }));
vi.mock("../routes/audit.js", () => ({ runAudit: vi.fn() }));

// eslint-disable-next-line import/first
import { directoryListingsService } from "../services/directory-listings.js";
// eslint-disable-next-line import/first
import { intelBillingService } from "../services/intel-billing.js";
// eslint-disable-next-line import/first
import { creditscoreService } from "../services/creditscore.js";
// eslint-disable-next-line import/first
import { bundleEntitlementsService } from "../services/bundle-entitlements.js";
// eslint-disable-next-line import/first
import {
  handleVoiceAddonSubscriptionDeleted,
  handleVoiceAddonSubscriptionUpdated,
} from "../services/university-stripe-handler.js";
// eslint-disable-next-line import/first
import { handleReferralInvoicePaid } from "../services/university-referrals.js";
// eslint-disable-next-line import/first
import { dispatchUniversityEvent } from "../routes/university-checkout.js";

type Db = import("@paperclipai/db").Db;

// Recording drizzle stand-in: selects answer `selectRows(i)` by call order;
// inserts and updates are recorded with their table and values.
function dbStub(selectRows: (i: number) => unknown[] = () => []) {
  const inserts: Array<{ table: unknown; values: Record<string, unknown> }> = [];
  const updates: Array<{ table: unknown; set: Record<string, unknown> }> = [];
  const selects: unknown[] = [];
  let selectIdx = 0;
  const thenable = (value: unknown) => ({
    returning: async () => value,
    then: (ok: (v: unknown) => unknown, bad?: (e: unknown) => unknown) => Promise.resolve(value).then(ok, bad),
  });
  const db = {
    select: () => {
      const rows = selectRows(selectIdx++);
      const chain: any = {
        from: (table: unknown) => {
          selects.push(table);
          return chain;
        },
        innerJoin: () => chain,
        where: () => chain,
        orderBy: () => chain,
        limit: async () => rows,
        then: (ok: (v: unknown) => unknown) => Promise.resolve(rows).then(ok),
      };
      return chain;
    },
    insert: (table: unknown) => ({
      values: (values: Record<string, unknown>) => {
        inserts.push({ table, values });
        const out = [{ id: `row-${inserts.length}` }];
        return {
          ...thenable(out),
          onConflictDoNothing: () => thenable(out),
          onConflictDoUpdate: () => thenable(out),
        };
      },
    }),
    update: (table: unknown) => ({
      set: (set: Record<string, unknown>) => ({
        where: () => {
          updates.push({ table, set });
          return thenable([{ id: "row-u" }]);
        },
      }),
    }),
  };
  return { db: db as unknown as Db, inserts, updates, selects };
}

const T0 = 1_797_400_000; // the renewal day = the end of the previous period
const T1 = 1_800_000_000; // the end of the period just paid for
const ms = (secs: number) => secs * 1000;

// A subscription as basil and later send it: no top-level period.
const BASIL_SUB = {
  id: "sub_1",
  object: "subscription",
  status: "active",
  items: { object: "list", data: [{ id: "si_1", current_period_start: T0, current_period_end: T1, price: { id: "price_base" } }] },
};

// A renewal invoice as dahlia sends it.
function dahliaInvoice(extra: Record<string, unknown> = {}) {
  return {
    object: "invoice",
    id: "in_1",
    customer: "cus_1",
    billing_reason: "subscription_cycle",
    period_start: T0 - 2_592_000,
    period_end: T0,
    metadata: {},
    parent: { type: "subscription_details", subscription_details: { subscription: "sub_1", metadata: {} } },
    lines: {
      object: "list",
      has_more: false,
      data: [
        {
          object: "line_item",
          parent: {
            type: "subscription_item_details",
            subscription_item_details: { subscription: "sub_1", subscription_item: "si_1", proration: false },
          },
          period: { start: T0, end: T1 },
        },
      ],
    },
    ...extra,
  };
}

const event = (type: string, object: unknown) => ({ type, data: { object: object as Record<string, unknown> } });
const raw = (type: string, object: unknown) => Buffer.from(JSON.stringify(event(type, object)));

beforeEach(() => {
  vi.clearAllMocks();
  mocks.stripeRequest.mockReset();
});

describe("directory listings (services/directory-listings.ts)", () => {
  const LISTING = { id: "dl-1", status: "checkout_sent", companyId: "c-1", tier: "featured", stripeCustomerId: null, stripeSubscriptionId: null, currentPeriodEnd: null };

  it("checkout: reads the period end from the subscription item", async () => {
    mocks.stripeRequest.mockResolvedValueOnce(BASIL_SUB);
    const { db, updates } = dbStub((i) => (i === 0 ? [LISTING] : []));
    await directoryListingsService(db).handleStripeEvent(
      event("checkout.session.completed", { id: "cs_1", customer: "cus_1", subscription: "sub_1", metadata: { source: "directory_listings" } }),
    );
    const u = updates.find((x) => x.table === directoryListings)!;
    expect((u.set.currentPeriodEnd as Date).getTime()).toBe(ms(T1));
  });

  it("invoice.paid (dahlia): finds the listing and takes the period end from the subscription line", async () => {
    const { db, updates } = dbStub((i) => (i === 0 ? [{ ...LISTING, status: "active" }] : []));
    await directoryListingsService(db).handleStripeEvent(event("invoice.paid", dahliaInvoice()));
    const u = updates.find((x) => x.table === directoryListings)!;
    expect(u).toBeDefined();
    expect((u.set.currentPeriodEnd as Date).getTime()).toBe(ms(T1));
  });

  it("invoice.payment_failed (dahlia): marks the listing past due", async () => {
    const { db, updates } = dbStub((i) => (i === 0 ? [{ ...LISTING, status: "active" }] : []));
    await directoryListingsService(db).handleStripeEvent(event("invoice.payment_failed", dahliaInvoice()));
    expect(updates.find((x) => x.table === directoryListings)?.set.status).toBe("past_due");
  });
});

describe("Intel API billing (services/intel-billing.ts)", () => {
  const fetchMock = vi.fn();
  beforeEach(() => {
    process.env.STRIPE_SECRET_KEY = "test-key-not-real";
    fetchMock.mockReset();
    vi.stubGlobal("fetch", fetchMock);
  });
  afterEach(() => vi.unstubAllGlobals());

  it("checkout: reads the period from the subscription item", async () => {
    fetchMock.mockResolvedValueOnce({ ok: true, text: async () => JSON.stringify(BASIL_SUB) });
    const plan = { id: "plan-1", slug: "starter", name: "Starter", stripeMeteredPriceId: null };
    const { db, inserts } = dbStub((i) => (i === 0 ? [plan] : []));
    await intelBillingService(db).handleWebhookEvent(
      event("checkout.session.completed", { id: "cs_1", customer: "cus_1", customer_email: "buyer@test.dev", subscription: "sub_1", metadata: { plan_slug: "starter" } }),
    );
    expect(String(fetchMock.mock.calls[0][0])).toBe("https://api.stripe.com/v1/subscriptions/sub_1");
    const row = inserts.find((x) => x.table === intelCustomers)!.values;
    expect((row.currentPeriodStart as Date).getTime()).toBe(ms(T0));
    expect((row.currentPeriodEnd as Date).getTime()).toBe(ms(T1));
  });

  it("invoice.payment_succeeded (dahlia): extends the key's period to the end of the period just paid", async () => {
    const { db, updates } = dbStub();
    await intelBillingService(db).handleWebhookEvent(event("invoice.payment_succeeded", dahliaInvoice()));
    const u = updates.find((x) => x.table === intelCustomers)!;
    expect(u).toBeDefined();
    expect((u.set.currentPeriodEnd as Date).getTime()).toBe(ms(T1));
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("CreditScore (services/creditscore.ts)", () => {
  beforeEach(() => {
    process.env.STRIPE_WEBHOOK_SECRET_CREDITSCORE = "whsec_test";
  });

  it("invoice.paid (dahlia): updates the subscription with the line's period", async () => {
    const { db, updates } = dbStub();
    await creditscoreService(db).handleWebhook(raw("invoice.paid", dahliaInvoice()), "t=0,v1=stub");
    const u = updates.find((x) => x.table === creditscoreSubscriptions)!;
    expect(u).toBeDefined();
    expect((u.set.currentPeriodStart as Date).getTime()).toBe(ms(T0));
    expect((u.set.currentPeriodEnd as Date).getTime()).toBe(ms(T1));
  });

  it("customer.subscription.updated (basil): reads the period from the item", async () => {
    const { db, updates } = dbStub();
    await creditscoreService(db).handleWebhook(raw("customer.subscription.updated", BASIL_SUB), "t=0,v1=stub");
    const u = updates.find((x) => x.table === creditscoreSubscriptions)!;
    expect((u.set.currentPeriodStart as Date).getTime()).toBe(ms(T0));
    expect((u.set.currentPeriodEnd as Date).getTime()).toBe(ms(T1));
  });
});

describe("bundles (services/bundle-entitlements.ts)", () => {
  it("customer.subscription.updated (basil): reads the period from the item", async () => {
    process.env.STRIPE_WEBHOOK_SECRET_BUNDLES = "whsec_test";
    const { db, updates } = dbStub();
    await bundleEntitlementsService(db).handleWebhook(raw("customer.subscription.updated", BASIL_SUB), "t=0,v1=stub");
    const u = updates.find((x) => x.table === bundleSubscriptions)!;
    expect((u.set.currentPeriodStart as Date).getTime()).toBe(ms(T0));
    expect((u.set.currentPeriodEnd as Date).getTime()).toBe(ms(T1));
  });
});

describe("University voice add-on (services/university-stripe-handler.ts)", () => {
  it("subscription.updated (basil): mirrors the period end from the item", async () => {
    const { db, updates } = dbStub();
    await handleVoiceAddonSubscriptionUpdated(db, BASIL_SUB);
    const u = updates.find((x) => x.table === universityVoiceAddons)!;
    expect((u.set.currentPeriodEnd as Date).getTime()).toBe(ms(T1));
  });

  it("subscription.deleted (basil): keeps the period end from the item", async () => {
    const { db, updates } = dbStub();
    await handleVoiceAddonSubscriptionDeleted(db, { ...BASIL_SUB, status: "canceled" });
    const u = updates.find((x) => x.table === universityVoiceAddons)!;
    expect(u.set.status).toBe("canceled");
    expect((u.set.currentPeriodEnd as Date).getTime()).toBe(ms(T1));
  });
});

// University referral path (follow-up of 13 Dec): the invoice.paid webhook read
// `invoice.subscription`, which basil moved to
// `parent.subscription_details.subscription`, so on the live (dahlia) shape a
// referred member's renewal earned the referrer nothing, and a voice add-on
// invoice whose lines name no add-on price skipped the add-on database check.
describe("University referrals (routes/university-checkout.ts, services/university-referrals.ts)", () => {
  it("invoice.paid (dahlia): the referrer of the paying subscription earns the monthly credit", async () => {
    const { db, inserts, selects } = dbStub((i) =>
      i === 0
        ? [{ id: "ref_1", referrerEmail: "referrer@example.test", referrerAccountId: null, status: "active" }]
        : [{ status: "active" }],
    );
    const out = await handleReferralInvoicePaid(db, dahliaInvoice());
    expect(selects[0]).toBe(universityReferrals);
    expect(out.earned).toBe(true);
    const earned = inserts.find((x) => x.table === universityCreditLedger)!;
    expect(earned.values).toMatchObject({ kind: "referral_earned", stripeInvoiceId: "in_1" });
  });

  it("invoice.paid (dahlia): a voice add-on subscription is found by its id and kept out of the referral engine", async () => {
    // The add-on row exists; the invoice's own lines name no add-on price.
    const { db, inserts, selects } = dbStub(() => [{ id: 7 }]);
    await dispatchUniversityEvent(
      db,
      event("invoice.paid", dahliaInvoice({ customer_email: "payer@example.test" })) as never,
    );
    expect(selects).toEqual([universityVoiceAddons]);
    expect(inserts).toEqual([]);
  });
});
