import { readFileSync } from "node:fs";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { universityMembers, universitySubscriptions, universityVoiceAddons } from "@paperclipai/db";
import {
  startNoPgvectorTestDatabase,
  type NoPgvectorTestDatabase,
} from "./helpers/embedded-postgres-no-pgvector.js";

// A voice add-on must stop billing once the membership is cancelled. Real
// Postgres; Stripe, alerting and the cron registry stubbed.

const mocks = vi.hoisted(() => ({
  stripeRequest: vi.fn(async (..._args: unknown[]) => ({}) as unknown),
  universityStripeKey: vi.fn(() => "sk_test_uni"),
  sendAlert: vi.fn(async (..._args: unknown[]) => {}),
  registerCronJob: vi.fn(),
}));

vi.mock("../services/stripe-client.js", () => ({
  stripeRequest: mocks.stripeRequest,
  universityStripeKey: mocks.universityStripeKey,
}));
vi.mock("../services/alerting.js", () => ({ sendAlert: mocks.sendAlert }));
vi.mock("../services/cron-registry.js", () => ({ registerCronJob: mocks.registerCronJob }));

// eslint-disable-next-line import/first
import { reconcileVoiceAddons, startVoiceAddonReconcile } from "../services/voice-addon-reconcile.js";

let testDb: NoPgvectorTestDatabase;

beforeAll(async () => {
  testDb = await startNoPgvectorTestDatabase("voice-reconcile-");
}, 120_000);

afterAll(async () => {
  await testDb?.cleanup();
});

beforeEach(async () => {
  vi.clearAllMocks();
  await testDb.db.delete(universityVoiceAddons);
  await testDb.db.delete(universitySubscriptions);
  await testDb.db.delete(universityMembers);
});

async function member(email: string) {
  const [row] = await testDb.db
    .insert(universityMembers)
    .values({ email, status: "active" })
    .returning({ id: universityMembers.id });
  return row!.id;
}

async function subscription(memberId: string | null, status: string, email: string | null = null) {
  await testDb.db.insert(universitySubscriptions).values({ memberId, email, status });
}

async function addon(memberId: string, subId: string, status = "active") {
  await testDb.db
    .insert(universityVoiceAddons)
    .values({ memberId, stripeSubscriptionId: subId, tier: "1hr", status });
}

const cancelCall = (subId: string) => [
  "POST",
  `/subscriptions/${subId}`,
  { cancel_at_period_end: true },
  "sk_test_uni",
];

describe("reconcileVoiceAddons", () => {
  it("cancels at period end the add-on of a cancelled member", async () => {
    const id = await member("gone@test.dev");
    await subscription(id, "cancelled");
    await addon(id, "sub_gone");

    await reconcileVoiceAddons(testDb.db);

    expect(mocks.stripeRequest.mock.calls).toEqual([cancelCall("sub_gone")]);
    expect(mocks.sendAlert).not.toHaveBeenCalled();
  });

  it("finds a cancelled membership by email, whatever its case", async () => {
    const id = await member("mixed@test.dev");
    await subscription(null, "cancelled", "Mixed@Test.dev");
    await addon(id, "sub_mixed");

    await reconcileVoiceAddons(testDb.db);

    expect(mocks.stripeRequest.mock.calls).toEqual([cancelCall("sub_mixed")]);
  });

  it("leaves alone everyone who may still be a member, and ended add-ons", async () => {
    const active = await member("active@test.dev");
    await subscription(active, "active");
    await addon(active, "sub_active");

    const pastDue = await member("late@test.dev");
    await subscription(pastDue, "cancelled");
    await subscription(pastDue, "past_due");
    await addon(pastDue, "sub_late");

    const pending = await member("pending@test.dev");
    await subscription(pending, "cancelled");
    await subscription(pending, "pending");
    await addon(pending, "sub_pending");

    const rejoined = await member("back@test.dev");
    await subscription(rejoined, "cancelled");
    await subscription(null, "active", "BACK@test.dev");
    await addon(rejoined, "sub_back");

    const noRows = await member("none@test.dev");
    await addon(noRows, "sub_none");

    const ended = await member("ended@test.dev");
    await subscription(ended, "cancelled");
    await addon(ended, "sub_ended", "canceled");

    await reconcileVoiceAddons(testDb.db);

    expect(mocks.stripeRequest).not.toHaveBeenCalled();
    expect(mocks.universityStripeKey).not.toHaveBeenCalled();
  });

  it("alerts on a Stripe error and still processes the next add-on", async () => {
    const a = await member("a@test.dev");
    await subscription(a, "cancelled");
    await addon(a, "sub_a");
    const b = await member("b@test.dev");
    await subscription(b, "cancelled");
    await addon(b, "sub_b");
    mocks.stripeRequest.mockRejectedValueOnce(new Error("Stripe is down for a@test.dev"));

    await reconcileVoiceAddons(testDb.db);

    expect(mocks.stripeRequest).toHaveBeenCalledTimes(2);
    expect(mocks.sendAlert).toHaveBeenCalledTimes(1);
    const failed = (mocks.stripeRequest.mock.calls[0]![1] as string).split("/").pop()!;
    const [type, subject, body, opts] = mocks.sendAlert.mock.calls[0] as [string, string, string, unknown];
    expect(type).toBe("voice_addon_cancel_failed");
    expect(subject).toBe("Voice add-on still billing after membership ended");
    expect(body).toContain(failed);
    expect(body).toContain(failed === "sub_a" ? a : b);
    expect(body).not.toContain("@test.dev");
    expect(body).toContain("see server logs");
    expect(opts).toEqual({ cooldownKey: `voice_addon_cancel_failed:${failed}` });
  });

  it("is started by the server at boot", () => {
    // Booting createApp is too heavy here, so read the call from the source.
    const app = readFileSync(new URL("../app.ts", import.meta.url), "utf8");

    expect(app).toMatch(/^\s*startVoiceAddonReconcile\(db\);$/m);
  });

  it("is registered as an hourly cron job", async () => {
    startVoiceAddonReconcile(testDb.db);

    expect(mocks.registerCronJob).toHaveBeenCalledWith(
      expect.objectContaining({
        jobName: "university:voice-addon-reconcile",
        schedule: "15 * * * *",
        ownerAgent: "core",
        sourceFile: "voice-addon-reconcile.ts",
      }),
    );
  });
});
