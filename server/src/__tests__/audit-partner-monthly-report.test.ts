// PDS-04: every partner tier sells a monthly report; the only monthly job mailed
// one combined report to the owner, under the 'service_down' alert type.

import { companies } from "@paperclipai/db";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { realDbAvailable, startRealTestDb } from "./helpers/real-test-db.js";

type Sent = { to: string; bcc?: string; subject: string; html: string; text: string };
const sent: Sent[] = [];
const mocks = vi.hoisted(() => ({
  alert: vi.fn(async () => {}),
  jobs: new Map<string, () => Promise<unknown>>(),
}));

vi.mock("../services/brevo.js", () => ({
  brevoConfigured: () => true,
  sendMailBrevoFirst: vi.fn(async (mail: Sent) => {
    sent.push(mail);
    return true;
  }),
}));
vi.mock("../services/alerting.js", () => ({ sendAlert: mocks.alert, setAlertDb: vi.fn() }));
vi.mock("../services/cron-registry.js", () => ({
  registerCronJob: (job: { jobName: string; handler: () => Promise<unknown> }) => {
    mocks.jobs.set(job.jobName, job.handler);
  },
}));

// eslint-disable-next-line import/first
import { startAlertCrons } from "../services/alert-crons.js";

const COMPANY_ID = process.env.TEAM_DASHBOARD_COMPANY_ID || "8365d8c2-ea73-4c04-af78-a7db3ee7ecd4";
const describeDb = realDbAvailable ? describe : describe.skip;
const saved = { to: process.env.ALERT_EMAIL_TO, url: process.env.PAPERCLIP_PUBLIC_URL };

describeDb("reports:partner-metrics (real SQL, stubbed mailer)", () => {
  let db!: Awaited<ReturnType<typeof startRealTestDb>>["db"];
  let cleanup: (() => Promise<void>) | null = null;

  async function partner(
    slug: string,
    o: { email?: string | null; status?: string; paying?: boolean; convertedAt?: string } = {},
  ) {
    const rows = (await db.execute(sql`
      INSERT INTO partner_companies (company_id, slug, name, industry, tier, status, is_paying, contact_email,
                                     dashboard_token, converted_at)
      VALUES (${COMPANY_ID}, ${slug}, ${slug.toUpperCase()}, 'gym', 'proof', ${o.status ?? "active"},
              ${o.paying ?? true}, ${o.email === undefined ? `owner@${slug}.test` : o.email}, ${`tok-${slug}`},
              ${o.convertedAt ?? "2026-09-01T00:00:00Z"}::timestamptz)
      RETURNING id`)) as unknown as Array<{ id: string }>;
    return rows[0].id;
  }
  const click = (slug: string, source: string, at: string, visitor = "human") =>
    db.execute(sql`
      INSERT INTO partner_clicks (partner_slug, company_id, source_type, clicked_at, visitor_type)
      VALUES (${slug}, ${COMPANY_ID}, ${source}, ${at}::timestamptz, ${visitor})`);
  const content = (partnerId: string, status: string, publishedAt: string | null, text: string) =>
    db.execute(sql`
      INSERT INTO content_items (company_id, personality_id, content_type, platform, status, content, topic,
                                 partner_id, published_at)
      VALUES (${COMPANY_ID}, 'blaze', 'tweet', 'twitter', ${status}, ${text}, 't', ${partnerId}::uuid,
              ${publishedAt}::timestamptz)`);

  beforeAll(async () => {
    process.env.ALERT_EMAIL_TO = "owner@example.test";
    process.env.PAPERCLIP_PUBLIC_URL = "https://api.example.test";
    ({ db, cleanup } = await startRealTestDb("audit-partner-report-"));
    await db.insert(companies).values({ id: COMPANY_ID, name: "CD", issuePrefix: "CDR" });

    const paying = await partner("gymco");
    await click("gymco", "tweet", "2026-11-03T10:00:00Z");
    await click("gymco", "tweet", "2026-11-30T23:00:00Z");
    await click("gymco", "blog", "2026-11-15T10:00:00Z");
    await click("gymco", "blog", "2026-11-15T10:00:00Z", "agent"); // a bot
    await click("gymco", "linkedin", "2026-10-31T23:00:00Z"); // the month before
    await click("gymco", "discord", "2026-12-01T01:00:00Z"); // the month after
    await content(paying, "published", "2026-11-10T00:00:00Z", "Published in November");
    await content(paying, "draft", null, "Still a draft");
    await content(paying, "published", "2026-10-10T00:00:00Z", "Published in October");

    await partner("noemail", { email: null });
    await partner("trialco", { status: "trial", paying: false });
    await partner("goneco", { status: "churned" });
    await partner("lateco", { convertedAt: "2026-12-01T02:00:00Z" });

    startAlertCrons(db as never);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-01T08:00:00Z"));
    await mocks.jobs.get("reports:partner-metrics")!();
    vi.useRealTimers();
  }, 180_000);

  afterAll(async () => {
    vi.useRealTimers();
    await cleanup?.();
    if (saved.to === undefined) delete process.env.ALERT_EMAIL_TO;
    else process.env.ALERT_EMAIL_TO = saved.to;
    if (saved.url === undefined) delete process.env.PAPERCLIP_PUBLIC_URL;
    else process.env.PAPERCLIP_PUBLIC_URL = saved.url;
  });

  const alerts = () => mocks.alert.mock.calls as unknown as Array<[string, string, string]>;

  it("mails each active paying partner, and only them, with no owner BCC", () => {
    expect(sent.map((m) => m.to)).toEqual(["owner@gymco.test"]);
    expect(sent[0].bcc).toBeUndefined();
    // The only alert is the owner's summary: no per-mail "email sent" notices.
    expect(mocks.alert.mock.calls.map((c) => (c as unknown as string[])[0])).not.toContain("customer_email_sent");
  });

  it("gives that partner's own month: human clicks by source, published content, dashboard link", () => {
    const { subject, text } = sent[0];
    expect(subject).toContain("November 2026");
    expect(text).toMatch(/Clicks to your website: 3\b/);
    expect(text).toMatch(/tweet\W+2\b/);
    expect(text).toMatch(/blog\W+1\b/);
    expect(text).not.toMatch(/linkedin\W+1|discord\W+1/);
    expect(text).toContain("Published in November");
    expect(text).not.toContain("Still a draft");
    expect(text).not.toContain("Published in October");
    expect(text).toContain("https://api.example.test/partner-dashboard/gymco?token=tok-gymco");
  });

  it("keeps the owner's combined report under its own alert type, naming the skipped partner", () => {
    expect(alerts()).toHaveLength(1);
    const [type, subject, body] = alerts()[0];
    expect(type).toBe("partner_metrics_report");
    expect(subject).toBe("AEO Partner Network — Monthly Report");
    expect(body).toContain("GYMCO");
    expect(body).toContain("TRIALCO");
    expect(body).toMatch(/Skipped, no contact email: NOEMAIL/);
    expect(body).not.toContain("tok-");
    // The alert frame escapes its body, so HTML would arrive as source code.
    expect(body).not.toMatch(/<\w/);
  });
});
