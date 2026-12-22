// PDS-13: Intel checkout returned buyers to a host that does not exist, and a
// failed key email was swallowed: the raw key is not stored, so a paying buyer
// was left with nothing and nobody knew.

import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { realDbAvailable, startRealTestDb } from "./helpers/real-test-db.js";

const mocks = vi.hoisted(() => ({
  send: vi.fn(async (): Promise<boolean> => true),
  alert: vi.fn(async () => {}),
}));
vi.mock("../services/email-templates.js", () => ({ sendTransactional: mocks.send }));
vi.mock("../services/alerting.js", () => ({ sendAlert: mocks.alert }));

// eslint-disable-next-line import/first
import { intelBillingService } from "../services/intel-billing.js";

const describeDb = realDbAvailable ? describe : describe.skip;
const ENV = ["STRIPE_SECRET_KEY", "INTEL_BILLING_SUCCESS_URL", "INTEL_BILLING_CANCEL_URL"] as const;
const saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));

describeDb("intel billing (real SQL, stubbed Stripe)", () => {
  let db!: Awaited<ReturnType<typeof startRealTestDb>>["db"];
  let cleanup: (() => Promise<void>) | null = null;
  const stripeBodies: URLSearchParams[] = [];

  beforeAll(async () => {
    for (const k of ENV) delete process.env[k];
    process.env.STRIPE_SECRET_KEY = "sk_test_not_a_real_key";
    ({ db, cleanup } = await startRealTestDb("audit-intel-billing-"));
    await db.execute(sql`
      INSERT INTO intel_plans (slug, name, stripe_price_id, price_cents)
      VALUES ('audit-plan', 'Audit Plan', 'price_audit', 1900)`);
  }, 180_000);

  afterAll(async () => {
    vi.unstubAllGlobals();
    await cleanup?.();
    for (const k of ENV) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.send.mockImplementation(async () => true);
    stripeBodies.length = 0;
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: { body?: string }) => {
      stripeBodies.push(new URLSearchParams(init?.body ?? ""));
      return new Response(JSON.stringify({ id: "cs_x", url: "https://checkout.stripe.test/x" }), { status: 200 });
    }));
  });

  it("returns the buyer to pages this server serves", async () => {
    await intelBillingService(db as never).createCheckoutSession({ planSlug: "audit-plan", email: "a@b.test" });
    expect(stripeBodies[0].get("success_url")).toBe(
      "https://api.coherencedaddy.com/billing/success?session_id={CHECKOUT_SESSION_ID}",
    );
    expect(stripeBodies[0].get("cancel_url")).toBe("https://api.coherencedaddy.com/intel/pricing");
  });

  const provision = (id: string, email: string) =>
    intelBillingService(db as never).provisionFromCheckout({
      id,
      customer: `cus_${id}`,
      customer_email: email,
      metadata: { plan_slug: "audit-plan" },
    });

  it.each([
    ["is not delivered", async () => false],
    ["throws", async () => { throw new Error("boom"); }],
  ])("alerts the owner, without the key, when the key email %s", async (label, impl) => {
    mocks.send.mockImplementation(impl as () => Promise<boolean>);
    const id = `cs_${label.replace(/\W/g, "_")}`;
    const result = await provision(id, `${id}@buyer.test`);
    expect(result?.rawKey).toBeTruthy();
    expect(mocks.alert).toHaveBeenCalledTimes(1);
    const [type, subject, body, opts] = mocks.alert.mock.calls[0] as unknown as [
      string, string, string, { cooldownKey: string },
    ];
    expect(type).toBe("intel_key_email_failed");
    expect(body).toContain(`${id}@buyer.test`);
    expect(body).toContain(id);
    expect(`${subject}\n${body}`).not.toContain(result!.rawKey!);
    expect(`${subject}\n${body}`).not.toContain("cd_intel_");
    expect(opts.cooldownKey).toBe(`intel_key_email_failed:${id}`);
  });

  it("stays quiet when the key email goes out", async () => {
    await provision("cs_ok", "ok@buyer.test");
    expect(mocks.send).toHaveBeenCalledTimes(1);
    expect(mocks.alert).not.toHaveBeenCalled();
  });
});
