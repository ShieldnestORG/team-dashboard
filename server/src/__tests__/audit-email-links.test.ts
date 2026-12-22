// PDS-09: the paid welcome emails linked to pages that do not exist
// (coherencedaddy.com/intel, /intel/billing, /partner-network) and listed two
// API endpoints the Intel API does not have. PDS-05: the directory welcome
// promised monthly analytics reports that no code sends.
//
// A test cannot fetch the live sites, so the dead addresses are pinned here and
// every listed API path is checked against the real intel router.

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

type Sent = { html: string; text?: string };
const sent: Sent[] = [];

vi.mock("../services/brevo.js", () => ({
  brevoConfigured: () => true,
  sendMailBrevoFirst: vi.fn(async (mail: Sent) => {
    sent.push(mail);
    return true;
  }),
}));
vi.mock("../services/alerting.js", () => ({ sendAlert: vi.fn(async () => {}) }));

// eslint-disable-next-line import/first
import { sendTransactional, type EmailTemplate } from "../services/email-templates.js";
// eslint-disable-next-line import/first
import { intelRoutes } from "../routes/intel.js";

const DEAD = [
  /https:\/\/coherencedaddy\.com\/intel(?![-\w])/,
  /coherencedaddy\.com\/partner-network/,
  /coherencedaddy\.com\/partner-dashboard/,
  /api\.coherencedaddy\.com\/docs/,
  /\/\/dashboard\.coherencedaddy\.com/,
  /\/api\/intel\/prices/,
  /\/api\/intel\/news/,
];

// Templates sent with no link variables, so their built-in defaults render.
const TEMPLATES: EmailTemplate[] = [
  "directory-welcome", "partner-welcome", "intel-welcome", "renewal-reminder", "affiliate-violation-warning",
];

const saved = process.env.ALERT_EMAIL_FROM;
beforeAll(() => {
  process.env.ALERT_EMAIL_FROM = "noreply@example.test";
});
afterAll(() => {
  if (saved === undefined) delete process.env.ALERT_EMAIL_FROM;
  else process.env.ALERT_EMAIL_FROM = saved;
});
beforeEach(() => {
  sent.length = 0;
});

async function render(template: EmailTemplate) {
  await sendTransactional(template, "a@example.com", { recipientEmail: "a@example.com" });
  return `${sent[0].html}\n${sent[0].text}`;
}

describe("links in transactional mail", () => {
  it.each(TEMPLATES)("%s has no dead link", async (template) => {
    const mail = await render(template);
    for (const dead of DEAD) expect(mail).not.toMatch(dead);
  });

  it("the welcome mails point at the pages that exist", async () => {
    expect(await render("directory-welcome")).toContain("https://coherencedaddy.com/directory-pricing");
    expect(sent[0].html).toContain("https://coherencedaddy.com/partners-pricing");
    sent.length = 0;
    expect(await render("intel-welcome")).toContain("https://api.coherencedaddy.com/intel/pricing");
  });

  it("the key email lists only endpoints the intel router serves", async () => {
    await render("intel-welcome");
    const listed = [...sent[0].text!.matchAll(/\/api\/intel(\/[a-z:/-]*[a-z])/g)].map((m) => m[1]);
    expect(listed.length).toBeGreaterThan(2);
    const served = (intelRoutes({} as never) as unknown as { stack: Array<{ route?: { path: string } }> }).stack
      .map((layer) => layer.route?.path)
      .filter(Boolean);
    for (const path of listed) expect(served).toContain(path);
  });

  it("the directory welcome promises no analytics report", async () => {
    expect(await render("directory-welcome")).not.toMatch(/analytics report/i);
  });
});
