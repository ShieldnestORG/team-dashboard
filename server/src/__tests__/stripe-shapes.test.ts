// Readers for the Stripe object shapes that API version 2025-03-31.basil moved
// (server/src/services/stripe-shapes.ts). Stripe's changelog, basil/2025-03-31:
//  - a Subscription's `current_period_start` / `current_period_end` moved onto
//    each item, `items.data[].current_period_*`;
//  - an Invoice's `subscription` moved to `parent.subscription_details.subscription`;
//  - an invoice line's `type` / `subscription` moved under `parent`
//    (`parent.type = "subscription_item_details"`).
// The live webhook endpoints run 2026-06-24.dahlia (docs/deploy/stripe-runbook.md),
// so the basil shape is what arrives; the older shape stays readable.

import { describe, expect, it } from "vitest";
import {
  invoiceSubscriptionId,
  invoiceSubscriptionPeriod,
  subscriptionPeriod,
} from "../services/stripe-shapes.js";

const T0 = 1_797_400_000;
const T1 = 1_800_000_000;
const T2 = 1_802_600_000;
const ms = (secs: number) => secs * 1000;

describe("subscriptionPeriod", () => {
  it("reads the basil shape: the period on the item", () => {
    const p = subscriptionPeriod({ items: { data: [{ current_period_start: T0, current_period_end: T1 }] } });
    expect(p.start?.getTime()).toBe(ms(T0));
    expect(p.end?.getTime()).toBe(ms(T1));
  });

  it("falls back to the pre-basil shape: the period on the subscription", () => {
    const p = subscriptionPeriod({ current_period_start: T0, current_period_end: T1, items: { data: [{}] } });
    expect(p.start?.getTime()).toBe(ms(T0));
    expect(p.end?.getTime()).toBe(ms(T1));
  });

  it("takes the item whose period ends last when there are several", () => {
    const p = subscriptionPeriod({
      items: {
        data: [
          { current_period_start: T0, current_period_end: T1 },
          { current_period_start: T1, current_period_end: T2 },
        ],
      },
    });
    expect(p.start?.getTime()).toBe(ms(T1));
    expect(p.end?.getTime()).toBe(ms(T2));
  });

  it("answers null, never an Invalid Date, when neither shape carries a period", () => {
    expect(subscriptionPeriod({})).toEqual({ start: null, end: null });
    expect(subscriptionPeriod(null)).toEqual({ start: null, end: null });
  });
});

describe("invoiceSubscriptionId", () => {
  it("reads the basil shape", () => {
    expect(invoiceSubscriptionId({ parent: { subscription_details: { subscription: "sub_1" } } })).toBe("sub_1");
  });
  it("falls back to the pre-basil top-level subscription", () => {
    expect(invoiceSubscriptionId({ subscription: "sub_2" })).toBe("sub_2");
  });
  it("answers undefined for an invoice with no subscription", () => {
    expect(invoiceSubscriptionId({ parent: { subscription_details: null } })).toBeUndefined();
  });
});

describe("invoiceSubscriptionPeriod", () => {
  const line = (subscription: string, start: number, end: number, proration = false) => ({
    parent: {
      type: "subscription_item_details",
      subscription_item_details: { subscription, subscription_item: "si_1", proration },
    },
    period: { start, end },
  });

  it("takes the period of the subscription's line (basil shape)", () => {
    const p = invoiceSubscriptionPeriod({ lines: { data: [line("sub_1", T1, T2)] } }, "sub_1");
    expect(p?.start?.getTime()).toBe(ms(T1));
    expect(p?.end.getTime()).toBe(ms(T2));
  });

  it("reads the pre-basil line shape (type subscription)", () => {
    const p = invoiceSubscriptionPeriod(
      { lines: { data: [{ type: "subscription", subscription: "sub_1", period: { start: T1, end: T2 } }] } },
      "sub_1",
    );
    expect(p?.end.getTime()).toBe(ms(T2));
  });

  it("answers null when the invoice carries no line of that subscription", () => {
    expect(invoiceSubscriptionPeriod({ lines: { data: [line("sub_9", T1, T2)] } }, "sub_1")).toBeNull();
    expect(invoiceSubscriptionPeriod({}, "sub_1")).toBeNull();
  });
});
