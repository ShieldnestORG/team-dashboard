/**
 * Routing of Stripe events on POST /api/stripe/webhook to the Partner Network
 * handler (2026-12-13).
 *
 * The router picks the partner handler from `metadata.source`. Only the
 * Checkout session carried that metadata, so later events never reached the
 * partner handler: an Invoice's own `metadata` is empty, and a Subscription
 * only has metadata when the checkout set `subscription_data[metadata]`.
 *
 * Shapes used below follow Stripe's API docs:
 *  - Invoice since 2025-03-31.basil: `parent.subscription_details.subscription`
 *    and `parent.subscription_details.metadata` (the subscription's metadata
 *    snapshot); the top-level `subscription` / `subscription_details` were
 *    removed. The live webhook endpoints were recreated on 2026-11-13 with API
 *    version 2026-06-24.dahlia (docs/deploy/stripe-runbook.md).
 *  - Invoice before basil: top-level `subscription` and
 *    `subscription_details.metadata`.
 *  - Subscription since basil: `current_period_end` lives on
 *    `items.data[].current_period_end`, not on the subscription.
 */

import express from "express";
import request from "supertest";
import { partnerCompanies } from "@paperclipai/db";
import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useLocalServer } from "./helpers/supertest-server.js";

const mocks = vi.hoisted(() => ({
  stripeRequest: vi.fn(),
  directoryHandle: vi.fn(async () => undefined),
}));

vi.mock("../services/stripe-client.js", () => ({
  verifyStripeSignature: vi.fn(() => true),
  stripeRequest: mocks.stripeRequest,
}));
vi.mock("../services/email-templates.js", () => ({
  sendTransactional: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("../services/directory-listings.js", () => ({
  LISTING_TIERS: {},
  directoryListingsService: () => ({ handleStripeEvent: mocks.directoryHandle }),
}));

// eslint-disable-next-line import/first
import { directoryListingsWebhookRoutes } from "../routes/directory-listings.js";

type Update = { table: unknown; set: Record<string, unknown>; where: unknown };

// Minimal drizzle stand-in: selects resolve to `selectRows()` (by call
// order), updates are recorded with their table and .set() values.
function dbStub(selectRows: (i: number) => unknown[] = () => []) {
  const updates: Update[] = [];
  let selectIdx = 0;
  const selectChain = () => {
    const rows = selectRows(selectIdx++);
    const chain: any = {
      from: () => chain,
      innerJoin: () => chain,
      where: () => chain,
      limit: async () => rows,
      then: (ok: (v: unknown) => unknown) => Promise.resolve(rows).then(ok),
    };
    return chain;
  };
  const db = {
    select: () => selectChain(),
    update: (table: unknown) => ({
      set: (set: Record<string, unknown>) => ({
        where: (where: unknown) => {
          updates.push({ table, set, where });
          return Promise.resolve([]);
        },
      }),
    }),
    insert: () => ({
      values: () => ({ onConflictDoNothing: () => Promise.resolve([]) }),
    }),
    transaction: async (cb: (tx: unknown) => Promise<unknown>) => cb(db),
  };
  return { db: db as unknown as import("@paperclipai/db").Db, updates };
}

function makeApp(db: import("@paperclipai/db").Db) {
  const app = express();
  app.use(
    express.json({
      verify: (req, _res, buf) => {
        (req as unknown as { rawBody: Buffer }).rawBody = buf;
      },
    }),
  );
  app.use("/stripe", directoryListingsWebhookRoutes(db));
  return app;
}

const PARTNER_META = { source: "partner_network", partner_slug: "acme", partner_id: "p-1", tier: "performance" };

const local = useLocalServer();

async function send(db: import("@paperclipai/db").Db, type: string, object: Record<string, unknown>) {
  return request(local.via(makeApp(db)))
    .post("/stripe/webhook")
    .set("stripe-signature", "t=0,v1=stub")
    .send({ id: "evt_1", type, data: { object } });
}

function partnerUpdates(updates: Update[]) {
  return updates.filter((u) => u.table === partnerCompanies);
}

describe("partner webhook routing", () => {
  beforeEach(() => {
    process.env.STRIPE_WEBHOOK_SECRET_DIRECTORY = "whsec_test";
    vi.clearAllMocks();
  });

  it("routes a failed renewal payment (dahlia invoice shape) to the partner handler", async () => {
    const { db, updates } = dbStub();
    const res = await send(db, "invoice.payment_failed", {
      object: "invoice",
      id: "in_1",
      metadata: {},
      parent: {
        type: "subscription_details",
        subscription_details: { subscription: "sub_1", metadata: PARTNER_META },
      },
    });
    expect(res.status).toBe(200);
    expect(mocks.directoryHandle).not.toHaveBeenCalled();
    const pu = partnerUpdates(updates);
    expect(pu).toHaveLength(1);
    expect(pu[0].set.subscriptionStatus).toBe("past_due");
  });

  // The paid period end comes from the invoice line of the subscription item:
  // Stripe documents `invoice.period_end` as "the latest timestamp at which
  // invoice items can be associated with this invoice" and says to "use the
  // line item period to get the service period for each price"; the line's
  // `period` is, "for subscription line items, ... the subscription period"
  // (docs.stripe.com/api/invoices/object, /api/invoice-line-item/object).
  // On a first invoice `period_end` is the payment day, so the old code made
  // the admin "Period ends" line show today (review of 2026-12-13).
  const PAID_AT = 1_797_400_000;
  const PERIOD_END = 1_800_000_000;
  const subscriptionLine = (subscription: string, end: number) => ({
    object: "line_item",
    parent: {
      type: "subscription_item_details",
      subscription_item_details: { subscription, subscription_item: "si_1", proration: false },
    },
    period: { start: PAID_AT, end },
  });

  it("routes a paid renewal (dahlia invoice shape) to the partner handler; period end from the subscription line", async () => {
    const { db, updates } = dbStub((i) =>
      i === 0 ? [{ id: "p-1", currentPeriodEnd: null, convertedAt: null }] : [],
    );
    const res = await send(db, "invoice.paid", {
      object: "invoice",
      id: "in_2",
      metadata: {},
      billing_reason: "subscription_cycle",
      amount_paid: 14900,
      period_start: PAID_AT - 2_592_000,
      period_end: PAID_AT,
      lines: { object: "list", data: [subscriptionLine("sub_1", PERIOD_END)], has_more: false },
      parent: {
        type: "subscription_details",
        subscription_details: { subscription: "sub_1", metadata: PARTNER_META },
      },
    });
    expect(res.status).toBe(200);
    expect(mocks.directoryHandle).not.toHaveBeenCalled();
    const pu = partnerUpdates(updates);
    expect(pu).toHaveLength(1);
    expect(pu[0].set.subscriptionStatus).toBe("active");
    expect((pu[0].set.currentPeriodEnd as Date).getTime()).toBe(PERIOD_END * 1000);
  });

  it("does not set the period end to the payment day on the first invoice (subscription_create)", async () => {
    const { db, updates } = dbStub((i) =>
      i === 0 ? [{ id: "p-1", currentPeriodEnd: new Date(PERIOD_END * 1000), convertedAt: null }] : [],
    );
    await send(db, "invoice.paid", {
      object: "invoice",
      id: "in_5",
      metadata: {},
      billing_reason: "subscription_create",
      amount_paid: 14900,
      period_start: PAID_AT,
      period_end: PAID_AT,
      lines: { object: "list", data: [subscriptionLine("sub_1", PERIOD_END)], has_more: false },
      parent: {
        type: "subscription_details",
        subscription_details: { subscription: "sub_1", metadata: PARTNER_META },
      },
    });
    const end = partnerUpdates(updates)[0].set.currentPeriodEnd as Date;
    expect(end.getTime()).toBe(PERIOD_END * 1000);
    expect(end.getTime()).not.toBe(PAID_AT * 1000);
  });

  it("reads the line period in the pre-basil line shape (type subscription)", async () => {
    const { db, updates } = dbStub((i) =>
      i === 0 ? [{ id: "p-1", currentPeriodEnd: null, convertedAt: null }] : [],
    );
    await send(db, "invoice.paid", {
      object: "invoice",
      id: "in_6",
      metadata: {},
      billing_reason: "subscription_cycle",
      subscription: "sub_1",
      subscription_details: { metadata: PARTNER_META },
      period_end: PAID_AT,
      lines: {
        object: "list",
        data: [{ object: "line_item", type: "subscription", subscription: "sub_1", subscription_item: "si_1", period: { start: PAID_AT, end: PERIOD_END } }],
        has_more: false,
      },
    });
    expect((partnerUpdates(updates)[0].set.currentPeriodEnd as Date).getTime()).toBe(PERIOD_END * 1000);
  });

  it("ignores one-off invoice-item lines and lines of another subscription", async () => {
    const { db, updates } = dbStub((i) =>
      i === 0 ? [{ id: "p-1", currentPeriodEnd: null, convertedAt: null }] : [],
    );
    await send(db, "invoice.paid", {
      object: "invoice",
      id: "in_7",
      metadata: {},
      billing_reason: "subscription_cycle",
      period_end: PAID_AT,
      lines: {
        object: "list",
        data: [
          {
            object: "line_item",
            parent: { type: "invoice_item_details", invoice_item_details: { invoice_item: "ii_1", subscription: null } },
            period: { start: PAID_AT, end: PERIOD_END + 9_000_000 },
          },
          subscriptionLine("sub_9", PERIOD_END + 5_000_000),
          subscriptionLine("sub_1", PERIOD_END),
        ],
        has_more: false,
      },
      parent: {
        type: "subscription_details",
        subscription_details: { subscription: "sub_1", metadata: PARTNER_META },
      },
    });
    expect((partnerUpdates(updates)[0].set.currentPeriodEnd as Date).getTime()).toBe(PERIOD_END * 1000);
  });

  // Review of 2026-12-13 (R3): "latest end wins" had no test. A renewal after a
  // mid-period tier change carries a proration line of the SAME subscription
  // that ends at the old period end (the renewal day), beside the new period's
  // line; Stripe documents a line's `period` as the subscription period. In
  // either order, the paid period ends at the new period's end.
  for (const prorationFirst of [true, false]) {
    it(`takes the latest line end when a proration line of the same subscription is listed ${prorationFirst ? "first" : "last"}`, async () => {
      const { db, updates } = dbStub((i) =>
        i === 0 ? [{ id: "p-1", currentPeriodEnd: null, convertedAt: null }] : [],
      );
      const proration = {
        object: "line_item",
        parent: {
          type: "subscription_item_details",
          subscription_item_details: { subscription: "sub_1", subscription_item: "si_1", proration: true },
        },
        period: { start: PAID_AT - 1_000_000, end: PAID_AT },
      };
      const newPeriod = subscriptionLine("sub_1", PERIOD_END);
      await send(db, "invoice.paid", {
        object: "invoice",
        id: "in_9",
        metadata: {},
        billing_reason: "subscription_cycle",
        period_end: PAID_AT,
        lines: { object: "list", data: prorationFirst ? [proration, newPeriod] : [newPeriod, proration], has_more: false },
        parent: {
          type: "subscription_details",
          subscription_details: { subscription: "sub_1", metadata: PARTNER_META },
        },
      });
      expect((partnerUpdates(updates)[0].set.currentPeriodEnd as Date).getTime()).toBe(PERIOD_END * 1000);
    });
  }

  it("keeps the stored period end, not invoice.period_end, when the invoice carries no subscription line", async () => {
    const stored = new Date(1_790_000_000 * 1000);
    const { db, updates } = dbStub((i) =>
      i === 0 ? [{ id: "p-1", currentPeriodEnd: stored, convertedAt: null }] : [],
    );
    await send(db, "invoice.paid", {
      object: "invoice",
      id: "in_8",
      metadata: {},
      billing_reason: "subscription_cycle",
      period_end: PAID_AT,
      lines: { object: "list", data: [], has_more: false },
      parent: {
        type: "subscription_details",
        subscription_details: { subscription: "sub_1", metadata: PARTNER_META },
      },
    });
    expect((partnerUpdates(updates)[0].set.currentPeriodEnd as Date).getTime()).toBe(stored.getTime());
  });

  it("routes a failed payment in the pre-basil invoice shape (subscription_details.metadata)", async () => {
    const { db, updates } = dbStub();
    const res = await send(db, "invoice.payment_failed", {
      object: "invoice",
      id: "in_3",
      metadata: {},
      subscription: "sub_1",
      subscription_details: { metadata: PARTNER_META },
    });
    expect(res.status).toBe(200);
    expect(mocks.directoryHandle).not.toHaveBeenCalled();
    expect(partnerUpdates(updates)[0]?.set.subscriptionStatus).toBe("past_due");
  });

  it("routes a cancel to the partner handler once the Subscription carries the metadata", async () => {
    const { db, updates } = dbStub();
    const res = await send(db, "customer.subscription.deleted", {
      object: "subscription",
      id: "sub_1",
      metadata: PARTNER_META,
    });
    expect(res.status).toBe(200);
    expect(mocks.directoryHandle).not.toHaveBeenCalled();
    expect(partnerUpdates(updates)[0]?.set.subscriptionStatus).toBe("canceled");
  });

  // Orchestrator's call, 13 Dec (follow-up 6): a partner whose listing came
  // from a paid subscription stops being listed when that subscription is
  // deleted. Every public list, the /go redirect and the content crons show
  // only status active or trial; `churned` ("No longer active",
  // docs/api/partners.md) is outside them. The update matches only the row
  // holding THIS subscription id, so a partner the owner listed by hand with
  // no subscription is never touched.
  it("stops listing the partner whose subscription was deleted, and touches only that subscription's row", async () => {
    const { db, updates } = dbStub();
    await send(db, "customer.subscription.deleted", { object: "subscription", id: "sub_1", metadata: PARTNER_META });
    const pu = partnerUpdates(updates);
    expect(pu).toHaveLength(1);
    expect(pu[0].set.status).toBe("churned");
    expect(["active", "trial"]).not.toContain(pu[0].set.status);
    expect(pu[0].set).not.toHaveProperty("featured");
    const where = new PgDialect().sqlToQuery(pu[0].where as SQL);
    expect(where.sql).toBe('"partner_companies"."stripe_subscription_id" = $1');
    expect(where.params).toEqual(["sub_1"]);
  });

  it("still sends invoices of other products (no partner metadata) to the directory handler", async () => {
    const { db, updates } = dbStub();
    const res = await send(db, "invoice.payment_failed", {
      object: "invoice",
      id: "in_4",
      metadata: {},
      parent: {
        type: "subscription_details",
        subscription_details: { subscription: "sub_9", metadata: { product: "watchtower" } },
      },
    });
    expect(res.status).toBe(200);
    expect(mocks.directoryHandle).toHaveBeenCalledTimes(1);
    expect(partnerUpdates(updates)).toHaveLength(0);
  });

  it("activates the partner when the subscription has no top-level current_period_end (dahlia shape)", async () => {
    const periodEnd = 1_800_000_000;
    mocks.stripeRequest.mockResolvedValueOnce({
      id: "sub_1",
      object: "subscription",
      items: { data: [{ id: "si_1", current_period_end: periodEnd }] },
    });
    const { db, updates } = dbStub();
    const res = await send(db, "checkout.session.completed", {
      object: "checkout.session",
      id: "cs_1",
      customer: "cus_1",
      subscription: "sub_1",
      amount_total: 14900,
      metadata: PARTNER_META,
    });
    expect(res.status).toBe(200);
    const pu = partnerUpdates(updates);
    expect(pu).toHaveLength(1);
    expect(pu[0].set.status).toBe("active");
    const end = pu[0].set.currentPeriodEnd as Date;
    expect(end).toBeInstanceOf(Date);
    expect(end.getTime()).toBe(periodEnd * 1000);
  });

  it("still reads a top-level current_period_end (pre-basil subscription shape)", async () => {
    const periodEnd = 1_800_000_000;
    mocks.stripeRequest.mockResolvedValueOnce({ id: "sub_1", current_period_end: periodEnd });
    const { db, updates } = dbStub();
    await send(db, "checkout.session.completed", {
      object: "checkout.session",
      id: "cs_2",
      customer: "cus_1",
      subscription: "sub_1",
      metadata: PARTNER_META,
    });
    expect((partnerUpdates(updates)[0].set.currentPeriodEnd as Date).getTime()).toBe(periodEnd * 1000);
  });
});
