import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";

// A paid directory listing whose monthly mentions fail reaches the owner.
// No database: the job is captured from the cron registry and given fakes.

const mocks = vi.hoisted(() => ({
  jobs: new Map<string, () => Promise<void>>(),
  generate: vi.fn(async (_args: unknown) => {}),
  sendAlert: vi.fn(async (..._args: unknown[]) => {}),
}));

vi.mock("../services/cron-registry.js", () => ({
  registerCronJob: (def: { jobName: string; handler: () => Promise<void> }) => {
    mocks.jobs.set(def.jobName, def.handler);
  },
}));
vi.mock("../services/content.js", () => ({ contentService: () => ({ generate: mocks.generate }) }));
vi.mock("../services/alerting.js", () => ({ sendAlert: mocks.sendAlert }));

// eslint-disable-next-line import/first
import { startDirectoryCrons } from "../services/directory-crons.js";

const listing = (listingId: number, companyName: string) => ({
  listingId,
  tier: "featured",
  companyId: listingId,
  companyName,
  description: null,
  website: null,
});

async function run(listings: ReturnType<typeof listing>[]) {
  const db = {
    select: () => ({ from: () => ({ leftJoin: () => ({ where: async () => listings }) }) }),
    execute: async () => [{ cnt: 0 }],
    insert: () => ({ values: async () => {} }),
  } as unknown as Db;
  startDirectoryCrons(db);
  await mocks.jobs.get("directory:mentions:generate")!();
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.generate.mockImplementation(async () => {});
  mocks.sendAlert.mockImplementation(async () => {});
});

describe("directory mention generation", () => {
  it("alerts once per listing when pieces fail, without the error message", async () => {
    mocks.generate.mockRejectedValue(new TypeError("secret detail"));
    await run([listing(7, "Acme")]);
    expect(mocks.sendAlert).toHaveBeenCalledTimes(1);
    const [type, subject, body, opts] = mocks.sendAlert.mock.calls[0] as [string, string, string, unknown];
    expect(type).toBe("directory_fulfillment_failed");
    expect(subject).toBe("Directory listing not served: content mentions for Acme");
    expect(body).toContain("Listing id: 7");
    expect(body).toContain("Tier: featured");
    expect(body).toContain("2 of 2 pieces failed (tweet TypeError, blog_post TypeError)");
    expect(body).not.toContain("secret detail");
    expect(opts).toEqual({ cooldownKey: "directory_fulfillment_failed:7" });
  });

  it("stays quiet when every piece is made", async () => {
    await run([listing(7, "Acme")]);
    expect(mocks.generate).toHaveBeenCalledTimes(2);
    expect(mocks.sendAlert).not.toHaveBeenCalled();
  });

  it("goes on to the next listing when the alert cannot be sent", async () => {
    mocks.generate.mockRejectedValue(new TypeError("x"));
    mocks.sendAlert.mockRejectedValue(new Error("mail down"));
    await run([listing(7, "Acme"), listing(8, "Globex")]);
    expect(mocks.generate).toHaveBeenCalledTimes(4);
    expect(mocks.sendAlert).toHaveBeenCalledTimes(2);
  });
});
