// ---------------------------------------------------------------------------
// Coherent Ones University — a failure never echoes raw error text.
//
// Checkout and webhook 500s answer with fixed words, the event id and a short
// classifier. The full error goes to the logger only. Stripe and db are stubbed.
// ---------------------------------------------------------------------------

import express from "express";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
import { useLocalServer } from "./helpers/supertest-server.js";

const DETAIL = "relation university_members, host db.internal, key sk_detail";

vi.mock("../services/stripe-client.js", () => ({
  stripeConfigured: () => true,
  universityStripeKey: () => "rk_test_university",
  stripeRequest: vi.fn(async () => ({
    data: [{ id: "price_uni_test", active: true, lookup_key: "university_monthly" }],
  })),
  verifyStripeSignature: () => true,
}));
vi.mock("../services/stripe-checkout.js", () => ({
  createCheckoutSession: vi.fn(async () => {
    throw new Error(DETAIL);
  }),
}));

import {
  universityCheckoutRoutes,
  universityWebhookRouter,
} from "../routes/university-checkout.js";

const local = useLocalServer();

describe("University 500 responses carry no raw error text", () => {
  it("POST /checkout", async () => {
    const db = {
      select: () => ({
        from: () =>
          Object.assign(Promise.resolve([{ n: 0 }]), {
            where: () => ({ limit: async () => [] }),
          }),
      }),
    } as unknown as Db;
    const app = express();
    app.use(express.json());
    app.use("/api/university", universityCheckoutRoutes(db));

    const res = await request(local.via(app))
      .post("/api/university/checkout")
      .send({ email: "buyer@example.com" });

    expect(res.status).toBe(500);
    expect(res.body).toEqual({
      error: "Could not start checkout. Please try again.",
      code: "Error",
    });
  });

  it("POST /webhook keeps the database code, not the message", async () => {
    process.env.STRIPE_WEBHOOK_SECRET_UNIVERSITY = "whsec_test";
    const db = {
      transaction: async () => {
        throw Object.assign(new Error(DETAIL), { cause: { code: "57P01" } });
      },
      select: () => ({
        from: () => ({ where: () => ({ limit: async () => [] }) }),
      }),
    } as unknown as Db;
    const app = express();
    app.use("/api/university", universityWebhookRouter(db));

    const res = await request(local.via(app))
      .post("/api/university/webhook")
      .set("content-type", "application/json")
      .set("stripe-signature", "t=0,v1=stub")
      .send(
        JSON.stringify({
          id: "evt_1",
          type: "invoice.paid",
          data: { object: { id: "in_1", subscription: "sub_1", lines: { data: [{}] } } },
        }),
      );

    expect(res.status).toBe(500);
    expect(res.body).toEqual({
      error: "webhook handler failed",
      eventId: "evt_1",
      code: "57P01",
    });
  });
});
