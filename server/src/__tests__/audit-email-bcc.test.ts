// Audit 2026-12-22: sendTransactional BCC'd ALERT_EMAIL_TO on every template,
// including the raw Intel API key, the affiliate reset link and the partner
// dashboard token. A mail with a credential now goes to its recipient only; the
// owner gets an alert naming the template and the recipient.

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

type Sent = { to: unknown; bcc?: unknown; subject: string; html: string };
const sent: Sent[] = [];
const mocks = vi.hoisted(() => ({ delivered: true, alert: vi.fn(async () => {}) }));

vi.mock("../services/brevo.js", () => ({
  brevoConfigured: () => true,
  sendMailBrevoFirst: vi.fn(async (mail: Sent) => {
    sent.push(mail);
    return mocks.delivered;
  }),
}));
vi.mock("../services/alerting.js", () => ({ sendAlert: mocks.alert }));

// eslint-disable-next-line import/first
import { sendTransactional, type EmailTemplate, type EmailVars } from "../services/email-templates.js";

const SECRETS = ["cd_intel_0123456789abcdef", "ptok-9f8e7d6c", "reset-aa11bb22"];
const VARS: EmailVars = {
  recipientEmail: "alex@example.com",
  recipientName: "Alex",
  apiKey: SECRETS[0],
  partnerToken: SECRETS[1],
  resetToken: SECRETS[2],
  checkoutUrl: "https://checkout.stripe.test/c/1",
  manageUrl: "https://billing.stripe.test/p/1",
};

// Every template, and what the owner gets for it.
const COPY = [
  "directory-welcome", "affiliate-application", "affiliate-approved", "affiliate-pending-digest",
  "affiliate-commission-created", "affiliate-commission-approved", "affiliate-payout-sent",
  "affiliate-payout-held", "affiliate-lock-expired", "affiliate-lead-status-change",
  "affiliate-tier-upgraded", "affiliate-violation-warning", "affiliate-suspended",
  "affiliate-giveaway-winner", "affiliate-reengagement", "affiliate-merch-shipped",
] as EmailTemplate[];
const NOTICE = [
  "intel-welcome", "partner-welcome", "affiliate-reset-password", "checkout-reminder", "renewal-reminder",
] as EmailTemplate[];

const saved = { to: process.env.ALERT_EMAIL_TO, from: process.env.ALERT_EMAIL_FROM };
beforeAll(() => {
  process.env.ALERT_EMAIL_TO = "owner@example.test";
  process.env.ALERT_EMAIL_FROM = "noreply@example.test";
});
afterAll(() => {
  if (saved.to === undefined) delete process.env.ALERT_EMAIL_TO;
  else process.env.ALERT_EMAIL_TO = saved.to;
  if (saved.from === undefined) delete process.env.ALERT_EMAIL_FROM;
  else process.env.ALERT_EMAIL_FROM = saved.from;
});
beforeEach(() => {
  sent.length = 0;
  mocks.delivered = true;
  mocks.alert.mockClear();
});

describe("sendTransactional: the owner never receives a credential", () => {
  it.each(NOTICE)("%s: no BCC, an alert with template and recipient only", async (template) => {
    const delivered = await sendTransactional(template, "alex@example.com", VARS);
    expect(sent).toHaveLength(1);
    expect(sent[0].bcc).toBeUndefined();
    expect(delivered).toBe(true);
    expect(mocks.alert).toHaveBeenCalledTimes(1);
    const [type, subject, body, opts] = mocks.alert.mock.calls[0] as unknown as [
      string, string, string, { cooldownKey: string },
    ];
    expect(type).toBe("customer_email_sent");
    expect(body).toContain(template);
    expect(body).toContain("alex@example.com");
    for (const secret of [...SECRETS, VARS.checkoutUrl!, VARS.manageUrl!]) {
      expect(`${subject}\n${body}`).not.toContain(secret);
    }
    expect(opts.cooldownKey).toBe(`customer_email_sent:${template}:alex@example.com`);
  });

  it.each(COPY)("%s: BCC'd to the owner, no extra alert", async (template) => {
    await sendTransactional(template, "alex@example.com", VARS);
    expect(sent[0].bcc).toBe("owner@example.test");
    expect(mocks.alert).not.toHaveBeenCalled();
    for (const secret of SECRETS) expect(sent[0].html).not.toContain(secret);
  });

  it("answers false and sends no 'it went out' alert when delivery fails", async () => {
    mocks.delivered = false;
    await expect(sendTransactional("intel-welcome", "alex@example.com", VARS)).resolves.toBe(false);
    expect(mocks.alert).not.toHaveBeenCalled();
  });
});
