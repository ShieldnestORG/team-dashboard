import { createTransport, type Transporter } from "nodemailer";
import { logger } from "../middleware/logger.js";
import { sendMailBrevoFirst, brevoConfigured } from "./brevo.js";
import { h, meta, monoBox, renderOwnerEmail } from "./email-theme.js";
import { alertEvents, type Db } from "@paperclipai/db";

// Alert types
export type AlertType =
  | "health_down" | "eval_failed" | "agent_error" | "budget_breach" | "backup_failed"
  | "service_down" | "service_recovered" | "disk_warning" | "memory_warning" | "cron_stale"
  | "cron_breaker" | "weekly_recap"
  // AI provider failures (provider-alerts.ts). All critical (not routine) →
  // immediate owner email + alert_events. Deduped per provider/class/day by the
  // caller, so these never spam even during a sustained outage.
  | "provider_capped" | "provider_unauthorized" | "provider_error"
  // A blog publish target (cd / sn / tokns-app) keeps failing
  // (blog-publish-health.ts). Critical; one per target per outage.
  | "blog_publish_failing"
  // Paid products (product audit 2026-12-22). A sale, a paid fulfilment that
  // failed and a key email that never left are critical: a person must act.
  // Callers pass a per-subject cooldownKey so one customer cannot mute another.
  | "partner_sale" | "directory_listing_sale" | "partner_fulfillment_failed"
  | "intel_key_email_failed" | "partner_metrics_report"
  // Stands in for the old owner BCC on mail that carries a key, token or
  // private link: recipient and template name only. Routine (Sunday recap).
  | "customer_email_sent";

// Severity routing: "critical" types email immediately; "routine" types are
// only persisted to alert_events and surfaced by the Sunday alert:weekly-recap
// cron. Keep the routine set small — it exists to stop inbox noise, not to
// hide outages.
export type AlertSeverity = "critical" | "routine";

const ROUTINE_TYPES: ReadonlySet<AlertType> = new Set([
  "cron_stale",
  "eval_failed",
  "customer_email_sent",
]);

export function alertSeverity(type: AlertType): AlertSeverity {
  return ROUTINE_TYPES.has(type) ? "routine" : "critical";
}

export interface AlertRecord {
  id: string;
  type: AlertType;
  severity: AlertSeverity;
  subject: string;
  body: string;
  sentAt: string;
  emailSent: boolean;
  error?: string;
}

// In-memory ring buffer of recent alerts (last 50)
const recentAlerts: AlertRecord[] = [];
const MAX_ALERTS = 50;

// Dedup cooldown: don't re-send same alert type within this window
const COOLDOWN_MS = 60 * 60 * 1000; // 1 hour
const lastSentByType = new Map<string, number>();

// Optional DB handle so alerts persist to alert_events (set at boot via
// startAlertCrons; alerting still works in-memory without it).
let alertDb: Db | null = null;

export function setAlertDb(db: Db): void {
  alertDb = db;
}

// Lazy SMTP transporter
let transporter: Transporter | null = null;

function getTransporter(): Transporter | null {
  if (transporter) return transporter;

  const host = process.env.SMTP_HOST;
  const port = Number(process.env.SMTP_PORT) || 587;
  const user = process.env.SMTP_USER;
  const pass = process.env.SMTP_PASS;

  if (!host || !user || !pass) return null;

  transporter = createTransport({
    host,
    port,
    secure: port === 465,
    auth: { user, pass },
  });

  return transporter;
}

export function getRecentAlerts(): AlertRecord[] {
  return [...recentAlerts].reverse(); // newest first
}

// opts.cooldownKey: a caller that sends one type for several subjects (e.g. one
// alert per blog target) passes its own key, so one subject's cooldown cannot
// swallow another's alert. Defaults to the type.
export async function sendAlert(
  type: AlertType,
  subject: string,
  body: string,
  opts: { cooldownKey?: string } = {},
): Promise<void> {
  const cooldownKey = opts.cooldownKey ?? type;
  // Check cooldown
  const lastSent = lastSentByType.get(cooldownKey);
  if (lastSent && Date.now() - lastSent < COOLDOWN_MS) {
    logger.debug({ type, cooldownKey }, "Alert suppressed (cooldown)");
    return;
  }

  const severity = alertSeverity(type);
  const record: AlertRecord = {
    id: `alert-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    type,
    severity,
    subject,
    body,
    sentAt: new Date().toISOString(),
    emailSent: false,
  };

  if (severity === "routine") {
    logger.info({ type, subject }, "Routine alert recorded (weekly recap will summarize)");
  } else {
    const to = process.env.ALERT_EMAIL_TO;
    const from = process.env.ALERT_EMAIL_FROM || process.env.SMTP_USER;
    // Light branded frame (email-theme.ts). Alert text can carry remote error
    // strings: the frame escapes every value it is given. The plain-text part
    // keeps the body exactly as sent.
    const stamp = new Date().toISOString();
    const metaLine = `Alert type: ${type} | ${stamp}`;
    const { html, text } = renderOwnerEmail({
      title: subject,
      label: "Alert",
      body: h`${meta(h`Alert type: ${type} | <span style="white-space:nowrap;">${stamp}</span>`)}${monoBox(body, { pre: true })}`,
      text: `${subject}\n\n${metaLine}\n\n${body}\n\nOwner-only message from Team Dashboard.`,
    });

    if (to && from && (brevoConfigured() || getTransporter())) {
      try {
        // Brevo-first; falls back to Proton SMTP if Brevo is unconfigured or fails.
        const sent = await sendMailBrevoFirst(
          { from, to, subject: `[Team Dashboard] ${subject}`, html, text },
          getTransporter(),
        );
        if (sent) {
          record.emailSent = true;
          lastSentByType.set(cooldownKey, Date.now());
          logger.info({ type, subject }, "Alert email sent (Brevo-first)");
        } else {
          record.error = "no transport (Brevo + SMTP both unavailable)";
        }
      } catch (err) {
        record.error = `send error: ${err instanceof Error ? err.message : String(err)}`;
        logger.warn({ err, type }, "Alert email send error");
      }
    } else {
      record.error = "no email transport (set BREVO_API_KEY, or SMTP_HOST/USER/PASS + ALERT_EMAIL_TO)";
      logger.debug({ type, subject }, "Alert recorded (no transport)");
    }
  }

  // Persist for history + the weekly recap (best-effort; never blocks alerting)
  if (alertDb) {
    try {
      await alertDb.insert(alertEvents).values({
        type,
        severity,
        subject,
        body,
        emailSent: record.emailSent,
        emailError: record.error ?? null,
      });
    } catch (err) {
      logger.warn({ err, type }, "Alert DB persist failed");
    }
  }

  // Always store in memory regardless of email success
  recentAlerts.push(record);
  if (recentAlerts.length > MAX_ALERTS) recentAlerts.shift();
  lastSentByType.set(cooldownKey, Date.now());
}
