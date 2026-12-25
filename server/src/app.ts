import cors from "cors";
import express, { Router, type Request as ExpressRequest } from "express";
import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import type { Db } from "@paperclipai/db";
import type { DeploymentExposure, DeploymentMode } from "@paperclipai/shared";
import type { StorageService } from "./storage/types.js";
import { httpLogger, errorHandler } from "./middleware/index.js";
import { authRateLimit, globalRateLimit } from "./middleware/global-rate-limit.js";
import { actorMiddleware } from "./middleware/auth.js";
import { boardMutationGuard } from "./middleware/board-mutation-guard.js";
import { marketingRoleGate } from "./middleware/marketing-role-gate.js";
import {
  privateHostnameGuard,
  resolvePrivateHostnameAllowSet,
  shouldEnablePrivateHostnameGuard,
} from "./middleware/private-hostname-guard.js";
import { CORS_ALLOWED_ORIGINS, frameGuard } from "./middleware/browser-boundary.js";
import { healthRoutes } from "./routes/health.js";
import { companyRoutes } from "./routes/companies.js";
import { companySkillRoutes } from "./routes/company-skills.js";
import { agentRoutes } from "./routes/agents.js";
import { projectRoutes } from "./routes/projects.js";
import { issueRoutes } from "./routes/issues.js";
import { routineRoutes } from "./routes/routines.js";
import { executionWorkspaceRoutes } from "./routes/execution-workspaces.js";
import { goalRoutes } from "./routes/goals.js";
import { approvalRoutes } from "./routes/approvals.js";
import { secretRoutes } from "./routes/secrets.js";
import { costRoutes } from "./routes/costs.js";
import { activityRoutes } from "./routes/activity.js";
import { cockpitRoutes } from "./routes/cockpit.js";
import { dashboardRoutes } from "./routes/dashboard.js";
import { sidebarBadgeRoutes } from "./routes/sidebar-badges.js";
import { instanceSettingsRoutes } from "./routes/instance-settings.js";
import { llmRoutes } from "./routes/llms.js";
import { assetRoutes } from "./routes/assets.js";
import { accessRoutes } from "./routes/access.js";
import { siteMetricsRoutes } from "./routes/site-metrics.js";
import { intelRoutes } from "./routes/intel.js";
import { intelBillingRoutes, intelBillingWebhookRouter } from "./routes/intel-billing.js";
import {
  directoryListingsRoutes,
  directoryListingsWebhookRoutes,
} from "./routes/directory-listings.js";
import { bundleRoutes, bundleWebhookRouter } from "./routes/bundles.js";
import { creditscoreRoutes, creditscoreWebhookRouter } from "./routes/creditscore.js";
import { llmsTxtRoutes } from "./routes/llms-txt.js";
import { houseAdsRoutes } from "./routes/house-ads.js";
import { shopSharersRoutes } from "./routes/shop-sharers.js";
import { contentRoutes } from "./routes/content.js";
import { visualContentRoutes } from "./routes/visual-content.js";
import { systemHealthRoutes } from "./routes/system-health.js";
import { systemCronRoutes } from "./routes/system-crons.js";
import { structureRoutes } from "./routes/structure.js";
import { mediaDropRoutes } from "./routes/media-drop.js";
import { startIntelCrons } from "./services/intel-crons.js";
import { startEvalCrons } from "./services/eval-crons.js";
import { startAlertCrons } from "./services/alert-crons.js";
import { setApiUsageDb } from "./services/api-usage.js";
import { startContentCrons } from "./services/content-crons.js";
import { startSocialCrons } from "./services/social-crons.js";
import { startTrendCrons } from "./services/trend-crons.js";
import { initFeedbackDb } from "./services/intel-quality.js";
import { configureLlmSettingsProvider } from "./services/llm-client.js";
import { instanceSettingsService } from "./services/instance-settings.js";
import { startMaintenanceCrons } from "./services/maintenance-crons.js";
import { startRetentionCron } from "./services/maintenance-retention-cron.js";
import { startAdminAccessLogRetentionCron } from "./services/admin-access-log-retention-cron.js";
import { maintenanceRoutes } from "./routes/maintenance.js";
import { startMoltbookCrons } from "./services/moltbook-crons.js";
import { startAffiliateCrons } from "./services/affiliate-crons.js";
import { trendRoutes } from "./routes/trends.js";
import { logAvailableBackends } from "./services/visual-backends/index.js";
import { pluginRoutes } from "./routes/plugins.js";
import { pluginUiStaticRoutes } from "./routes/plugin-ui-static.js";
import { applyUiBranding } from "./ui-branding.js";
import { logger } from "./middleware/logger.js";
import { DEFAULT_LOCAL_PLUGIN_DIR, pluginLoader } from "./services/plugin-loader.js";
import { createPluginWorkerManager } from "./services/plugin-worker-manager.js";
import { createPluginJobScheduler } from "./services/plugin-job-scheduler.js";
import { pluginJobStore } from "./services/plugin-job-store.js";
import { createPluginToolDispatcher } from "./services/plugin-tool-dispatcher.js";
import { pluginLifecycleManager } from "./services/plugin-lifecycle.js";
import { createPluginJobCoordinator } from "./services/plugin-job-coordinator.js";
import { buildHostServices, flushPluginLogBuffer } from "./services/plugin-host-services.js";
import { createPluginEventBus } from "./services/plugin-event-bus.js";
import { setPluginEventBus } from "./services/activity-log.js";
import { createPluginDevWatcher } from "./services/plugin-dev-watcher.js";
import { createPluginHostServiceCleanup } from "./services/plugin-host-service-cleanup.js";
import { pluginRegistryService } from "./services/plugin-registry.js";
import { publicReelsRoutes } from "./routes/public-reels.js";
import { sitemapRoutes } from "./routes/sitemap.js";
import { xOauthRoutes } from "./routes/x-oauth.js";
import { canvaOauthRoutes } from "./routes/canva-oauth.js";
import { socialsRoutes } from "./routes/socials.js";
import { voiceSnippetsRouter } from "./routes/voice-snippets.js";
import { launchMonitorRoutes } from "./routes/launch-monitor.js";
import { watchtowerRoutes } from "./routes/watchtower.js";
import { watchtowerExportRoutes } from "./routes/watchtower-export.js";
import {
  watchtowerCheckoutRoutes,
  watchtowerWebhookRouter,
} from "./routes/watchtower-checkout.js";
import { watchtowerAdminRoutes } from "./routes/watchtower-admin.js";
import { universityAgentsAdminRoutes } from "./routes/university-agents-admin.js";
import { apiUsageRoutes } from "./routes/api-usage.js";
import {
  universityCheckoutRoutes,
  universityWebhookRouter,
} from "./routes/university-checkout.js";
import {
  universityEmailEventsRouter,
  universityEmailStatsAdminRoutes,
} from "./routes/university-email-events.js";
import { zernioWebhookRouter } from "./routes/zernio-webhook.js";
import { universityAdminRoutes } from "./routes/university-admin.js";
// Canva media cron — ready but paused until Canva folder API is sorted:
// import { startCanvaMediaCrons } from "./services/canva-media-cron.js";
import { xAnalyticsRoutes } from "./routes/x-analytics.js";
import { logConfiguredPublishers } from "./services/platform-publishers/index.js";
import { autoReplyRoutes } from "./routes/auto-reply.js";
import { moltbookRoutes } from "./routes/moltbook.js";
import { partnerRoutes, partnerDirectoryRoutes } from "./routes/partner.js";
import { affiliateRoutes, affiliateAdminRoutes } from "./routes/affiliates.js";
import { affiliateComplianceRoutes } from "./routes/affiliate-compliance.js";
import {
  affiliateEngagementRoutes,
  affiliateEngagementAdminRoutes,
} from "./routes/affiliate-engagement.js";
import { startComplianceScanCron } from "./services/compliance-scanner.js";
import { auditRoutes } from "./routes/audit.js";
import { auditDeepRoutes } from "./routes/audit-deep.js";
import { answerCheckRoutes } from "./routes/answer-check.js";
import { partnerGoRoutes } from "./routes/partner-go.js";
import { partnerSiteRoutes, partnerSiteFeedRoutes } from "./routes/partner-site.js";
import { agentOpsRoutes } from "./routes/agent-ops.js";
import { youtubeRoutes } from "./routes/youtube.js";
import { videoEditRoutes } from "./routes/video-edit.js";
import { initAutoReplyService, startAutoReplyCron } from "./services/auto-reply.js";
import { syncCronRegistry, startCronScheduler } from "./services/cron-registry.js";
import { syncSocialAutomations } from "./services/socials/cron-introspect.js";
import { startYouTubeCrons } from "./services/youtube/yt-crons.js";
import { startVideoEditCrons } from "./services/video-edit/ve-crons.js";
import { initVpsMonitor } from "./services/vps-monitor.js";
import { startSyntheticMonitorCron } from "./services/synthetic-monitor-cron.js";
import { knowledgeGraphRoutes } from "./routes/knowledge-graph.js";
import { agentMemoryRoutes } from "./routes/agent-memory.js";
import { startKnowledgeGraphCrons } from "./services/knowledge-graph-crons.js";
import { repoUpdateRoutes } from "./routes/repo-updates.js";
import { automationHealthRoutes } from "./routes/automation-health.js";
import { firecrawlAdminRoutes } from "./routes/firecrawl-admin.js";
import { citiesRoutes } from "./routes/cities.js";
import { startCityCollectorCrons } from "./services/city-collector-crons.js";
import { startSeoAuditCron } from "./services/seo-audit-cron.js";
import { startPluginLogRetention } from "./services/plugin-log-retention.js";
import { startFirecrawlCrons } from "./services/firecrawl-crons.js";
import { startDirectoryCrons } from "./services/directory-crons.js";
import { startPartnerFulfillmentCrons } from "./services/partner-fulfillment-crons.js";
import { startCreditscoreCrons } from "./services/creditscore-crons.js";
import { reconcileCreditscorePlans } from "./services/creditscore-stripe-reconcile.js";
import { startCreditscoreReportAgent } from "./services/creditscore-report-agent.js";
import { startCreditscoreContentAgent } from "./services/creditscore-content-agent-cron.js";
import { startTutorialsMarketingAgent } from "./services/tutorials-marketing-agent-cron.js";
import { startLaunchCommentMonitor } from "./services/launch-comment-monitor-cron.js";
import { startWatchtowerCron } from "./services/watchtower-cron.js";
import { startRizzCommentMonitorCron } from "./services/rizz-comment-monitor-cron.js";
import { startRizzExtractorCron } from "./services/rizz-tiktok-extractor-cron.js";
import { startCreditscoreFulfillmentCrons } from "./services/creditscore-fulfillment-crons.js";
import { startUniversityCrons } from "./services/university-crons.js";
import { startVoiceAddonReconcile } from "./services/voice-addon-reconcile.js";
import { startAgentRunner, agentRunnerEnabled } from "./services/agent-runner/index.js";
import { customerPortalService } from "./services/customer-portal.js";
import { startOwnedSitesCrons } from "./services/hostinger-crons.js";
import { ownedSitesRoutes } from "./routes/owned-sites.js";
import { campaignRoutes } from "./routes/campaigns.js";
import { portalRoutes } from "./routes/portal.js";
import { portalAgentsRoutes } from "./routes/portal-agents.js";
import { portalUpsellRoutes } from "./routes/portal-upsell.js";
import { universityReferralRoutes } from "./routes/university-referrals.js";
import { portalCsrfGuard } from "./middleware/portal-csrf.js";
import { createHostClientHandlers } from "@paperclipai/plugin-sdk";
import type { BetterAuthSessionResult } from "./auth/better-auth.js";

type UiMode = "none" | "static" | "vite-dev";

export function resolveViteHmrPort(serverPort: number): number {
  if (serverPort <= 55_535) {
    return serverPort + 10_000;
  }
  return Math.max(1_024, serverPort - 10_000);
}

export async function createApp(
  db: Db,
  opts: {
    uiMode: UiMode;
    serverPort: number;
    storageService: StorageService;
    deploymentMode: DeploymentMode;
    deploymentExposure: DeploymentExposure;
    allowedHostnames: string[];
    bindHost: string;
    authReady: boolean;
    companyDeletionEnabled: boolean;
    instanceId?: string;
    hostVersion?: string;
    localPluginDir?: string;
    betterAuthHandler?: express.RequestHandler;
    resolveSession?: (req: ExpressRequest) => Promise<BetterAuthSessionResult | null>;
  },
) {
  const app = express();

  // Content-generation LLM router reads its provider (ollama vs claude) from
  // instance settings — register the reader once, here, where db exists.
  configureLlmSettingsProvider(() => instanceSettingsService(db).getGeneral());

  // Behind a reverse proxy (nginx), Express must trust the proxy hop(s) so
  // req.ip reflects the real client — otherwise the auth/global rate limiters
  // key every client to the single proxy IP. Off by default (direct/local);
  // set PAPERCLIP_TRUST_PROXY to the hop count (e.g. 1 for one nginx in front)
  // in proxied deployments. Do not over-set it: too many trusted hops lets a
  // client spoof X-Forwarded-For to evade rate limits.
  const trustProxyHops = Number(process.env.PAPERCLIP_TRUST_PROXY);
  if (Number.isFinite(trustProxyHops) && trustProxyHops > 0) {
    app.set("trust proxy", trustProxyHops);
  }

  app.use(cors({
    origin: CORS_ALLOWED_ORIGINS,
    credentials: true,
  }));
  app.use(frameGuard);
  // Stripe webhooks need raw body for signature verification — mount before JSON parser.
  app.use("/api/intel-billing", intelBillingWebhookRouter(db));
  app.use("/api/bundles", bundleWebhookRouter(db));
  app.use("/api/creditscore", creditscoreWebhookRouter(db));
  app.use("/api/watchtower", watchtowerWebhookRouter(db));
  app.use("/api/university", universityWebhookRouter(db));
  // Brevo engagement events forwarded by the storefront — HMAC over the raw
  // body, so this router (express.raw) also mounts before the JSON parser.
  app.use("/api/university", universityEmailEventsRouter(db));
  // Zernio engagement webhooks (comment/message/lead/post/account events) —
  // HMAC-SHA256 over the raw body, so it also mounts before the JSON parser.
  app.use("/api/zernio", zernioWebhookRouter(db));
  app.use(express.json({
    // Company import/export payloads can inline full portable packages.
    limit: "10mb",
    verify: (req, _res, buf) => {
      (req as unknown as { rawBody: Buffer }).rawBody = buf;
    },
  }));
  app.use(httpLogger);
  app.use(globalRateLimit);
  const privateHostnameGateEnabled = shouldEnablePrivateHostnameGuard({
    deploymentMode: opts.deploymentMode,
    deploymentExposure: opts.deploymentExposure,
  });
  const privateHostnameAllowSet = resolvePrivateHostnameAllowSet({
    allowedHostnames: opts.allowedHostnames,
    bindHost: opts.bindHost,
  });
  app.use(
    privateHostnameGuard({
      enabled: privateHostnameGateEnabled,
      allowedHostnames: opts.allowedHostnames,
      bindHost: opts.bindHost,
    }),
  );
  app.use(
    actorMiddleware(db, {
      deploymentMode: opts.deploymentMode,
      resolveSession: opts.resolveSession,
    }),
  );
  // Fail-closed path allowlist for marketing-role board users. Mounted right
  // after the actor resolves and BEFORE any /api route mounts so it covers the
  // whole board API surface; non-/api paths and non-board actors pass through.
  app.use(marketingRoleGate(db));
  app.get("/api/auth/get-session", (req, res) => {
    if (req.actor.type !== "board" || !req.actor.userId) {
      res.status(401).json({ error: "Unauthorized" });
      return;
    }
    res.json({
      session: {
        id: `paperclip:${req.actor.source}:${req.actor.userId}`,
        userId: req.actor.userId,
      },
      user: {
        id: req.actor.userId,
        email: null,
        name: req.actor.source === "local_implicit" ? "Local Board" : null,
      },
    });
  });
  if (opts.betterAuthHandler) {
    // Stricter limit on auth endpoints (login/signup/reset) to blunt
    // brute-force / credential-stuffing; the general limiter (300/min) is too
    // loose for credential checks.
    app.all("/api/auth/*authPath", authRateLimit, opts.betterAuthHandler);
  }
  app.use(llmRoutes(db));

  // Plugin infrastructure (must be created before routes that need toolDispatcher)
  const hostServicesDisposers = new Map<string, () => void>();
  const workerManager = createPluginWorkerManager();
  const pluginRegistry = pluginRegistryService(db);
  const eventBus = createPluginEventBus();
  setPluginEventBus(eventBus);
  const jobStore = pluginJobStore(db);
  const lifecycle = pluginLifecycleManager(db, { workerManager });
  const scheduler = createPluginJobScheduler({
    db,
    jobStore,
    workerManager,
  });
  const toolDispatcher = createPluginToolDispatcher({
    workerManager,
    lifecycleManager: lifecycle,
    db,
  });

  // Mount API routes
  const api = Router();
  api.use(boardMutationGuard());
  // Board-only (guarded inside the router); mounted after the board mutation
  // guard so session-cookie writes get the trusted-origin check.
  api.use("/cities", citiesRoutes(db));
  api.use(
    "/health",
    healthRoutes(db, {
      deploymentMode: opts.deploymentMode,
      deploymentExposure: opts.deploymentExposure,
      authReady: opts.authReady,
      companyDeletionEnabled: opts.companyDeletionEnabled,
    }),
  );
  api.use("/companies", companyRoutes(db, opts.storageService));
  api.use(companySkillRoutes(db));
  api.use(agentRoutes(db));
  api.use(assetRoutes(db, opts.storageService));
  api.use(projectRoutes(db));
  api.use(issueRoutes(db, opts.storageService));
  api.use(routineRoutes(db));
  api.use(executionWorkspaceRoutes(db));
  api.use(goalRoutes(db));
  api.use(approvalRoutes(db));
  api.use(secretRoutes(db));
  api.use(costRoutes(db));
  api.use(activityRoutes(db));
  api.use(cockpitRoutes(db));
  api.use(dashboardRoutes(db));
  api.use(agentOpsRoutes(db));
  api.use(sidebarBadgeRoutes(db));
  api.use(instanceSettingsRoutes(db));
  api.use(siteMetricsRoutes(db));
  api.use("/intel", intelRoutes(db));
  api.use("/intel-billing", intelBillingRoutes(db));
  api.use("/directory-listings", directoryListingsRoutes(db));
  api.use("/bundles", bundleRoutes(db));
  api.use("/creditscore", creditscoreRoutes(db));
  api.use("/llms-txt", llmsTxtRoutes(db));
  api.use("/house-ads", houseAdsRoutes(db, opts.storageService));
  api.use("/shop", shopSharersRoutes(db));
  api.use("/owned-sites", ownedSitesRoutes(db));
  api.use("/stripe", directoryListingsWebhookRoutes(db));
  api.use("/content", contentRoutes(db));
  api.use(trendRoutes(db));
  const visualRoutes = visualContentRoutes(db, opts.storageService, "default");
  api.use("/visual", visualRoutes.router);
  api.use("/media", mediaDropRoutes(db, opts.storageService));
  api.use("/system-health", systemHealthRoutes(db));
  api.use("/system-crons", systemCronRoutes(db));
  api.use("/maintenance", maintenanceRoutes(db));
  api.use(structureRoutes(db));
  api.use("/x/oauth", xOauthRoutes(db));
  api.use("/x/analytics", xAnalyticsRoutes(db));
  api.use("/canva/oauth", canvaOauthRoutes(db));
  api.use("/socials", socialsRoutes(db, opts.storageService));
  // ElevenLabs voice-snippet factory (CONTRACT-1: router lives in
  // routes/voice-snippets.ts; this is the only mount).
  api.use("/voice-snippets", voiceSnippetsRouter(db, opts.storageService));
  api.use("/launch-monitor", launchMonitorRoutes(db));
  api.use("/watchtower", watchtowerRoutes(db));
  api.use("/watchtower", watchtowerExportRoutes(db));
  api.use("/watchtower", watchtowerCheckoutRoutes(db));
  api.use("/watchtower-admin", watchtowerAdminRoutes(db));
  api.use("/university-agents-admin", universityAgentsAdminRoutes(db));
  // Success-path API usage/cost meter rollup (board-only, gated in-route).
  api.use("/api-usage", apiUsageRoutes(db));
  // Email-campaign analytics rollup — GET /api/admin/university/email-stats.
  api.use("/admin/university", universityEmailStatsAdminRoutes(db));
  api.use("/university", universityCheckoutRoutes(db));
  api.use("/university-admin", universityAdminRoutes(db));
  api.use("/auto-reply", autoReplyRoutes(db));
  api.use("/moltbook", moltbookRoutes(db));
  api.use("/youtube", youtubeRoutes(db));
  api.use("/video-edit", videoEditRoutes(db));
  api.use("/partners", partnerRoutes(db));
  api.use("/partners/:slug/site", partnerSiteRoutes(db));
  api.use("/knowledge-graph", knowledgeGraphRoutes(db));
  api.use("/agent-memory", agentMemoryRoutes(db));
  api.use("/repo-updates", repoUpdateRoutes(db));
  api.use("/automation-health", automationHealthRoutes(db));
  api.use("/firecrawl/admin", firecrawlAdminRoutes(db));
  api.use("/campaigns", campaignRoutes(db));
  api.use("/affiliates/admin", affiliateAdminRoutes(db));
  // Phase 4 — compliance (admin) + engagement (affiliate + admin) routes
  api.use("/affiliates/admin", affiliateComplianceRoutes(db));
  api.use("/affiliates/admin", affiliateEngagementAdminRoutes(db));
  api.use("/affiliates", affiliateEngagementRoutes(db));
  const jobCoordinator = createPluginJobCoordinator({
    db,
    lifecycle,
    scheduler,
    jobStore,
  });
  const hostServiceCleanup = createPluginHostServiceCleanup(lifecycle, hostServicesDisposers);
  const loader = pluginLoader(
    db,
    { localPluginDir: opts.localPluginDir ?? DEFAULT_LOCAL_PLUGIN_DIR },
    {
      workerManager,
      eventBus,
      jobScheduler: scheduler,
      jobStore,
      toolDispatcher,
      lifecycleManager: lifecycle,
      instanceInfo: {
        instanceId: opts.instanceId ?? "default",
        hostVersion: opts.hostVersion ?? "0.0.0",
      },
      buildHostHandlers: (pluginId, manifest) => {
        const notifyWorker = (method: string, params: unknown) => {
          const handle = workerManager.getWorker(pluginId);
          if (handle) handle.notify(method, params);
        };
        const services = buildHostServices(db, pluginId, manifest.id, eventBus, notifyWorker);
        hostServicesDisposers.set(pluginId, () => services.dispose());
        return createHostClientHandlers({
          pluginId,
          capabilities: manifest.capabilities,
          services,
        });
      },
    },
  );
  api.use(
    pluginRoutes(
      db,
      loader,
      { scheduler, jobStore },
      { workerManager },
      { toolDispatcher },
      { workerManager },
    ),
  );
  api.use(
    accessRoutes(db, {
      deploymentMode: opts.deploymentMode,
      deploymentExposure: opts.deploymentExposure,
      bindHost: opts.bindHost,
      allowedHostnames: opts.allowedHostnames,
    }),
  );
  // Public reels API — unauthenticated, serves approved/published visual content
  app.use("/api/reels", publicReelsRoutes(db, opts.storageService, "default"));
  // Public partner redirect — unauthenticated, tracks clicks and redirects to partner website
  app.use("/api/go", partnerGoRoutes(db));
  // Public partner site content feed — unauthenticated, for partner microsites to fetch at build time
  app.use("/api/partner-sites", partnerSiteFeedRoutes(db));
  // Public partner directory — unauthenticated, for coherencedaddy.com "Trusted Partners" section
  app.use("/api/partner-directory", partnerDirectoryRoutes(db));
  // Public + JWT-auth affiliate routes — register, login, prospects
  app.use("/api/affiliates", affiliateRoutes(db));
  // Customer Portal MVP — magic-link auth + per-account credentials.
  // Mounted at the app level (not behind /api/{boardMutationGuard}) so the
  // public storefront can hit /api/portal/auth and /api/portal/login without
  // tripping the board-CSRF origin check.
  // Anti-CSRF Origin/Referer guard for ALL cookie-authed /api/portal* routers
  // (portal, portal/agents, portal-upsell, university-referrals). Mounted on the
  // shared prefix so every state-changing portal endpoint is covered in one place;
  // skips safe methods so the public storefront's GET /api/portal/auth still works.
  app.use("/api/portal", portalCsrfGuard());
  app.use("/api/portal", portalRoutes(db));
  // 100 Agents customer feed + approval queue — mounted under /api/portal/agents.
  app.use("/api/portal/agents", portalAgentsRoutes(db));
  // Contextual upsell cards for logged-in portal users — mounted under /api/portal.
  app.use("/api/portal", portalUpsellRoutes(db));
  // University refer-a-friend — GET /api/portal/university/referral. Inherits
  // the cd_portal_session cookie; gated to University members (Phase 2).
  app.use("/api/portal", universityReferralRoutes(db));
  // Public AEO audit — no auth required. `db` is passed so every audit
  // attempt gets a row in creditscore_audit_runs for post-hoc debugging.
  app.use("/api/public", auditRoutes(db));
  app.use("/api/public", answerCheckRoutes(db));
  // Deep audit (premium tier) — env-gated (AUDIT_DEEP_ENABLED), uses Playwright
  // to capture runtime errors. Mounted on /api (not /api/public) so it sits
  // alongside other paid surfaces; the route itself returns 503 when the flag
  // is off, so accidental exposure without browsers installed is harmless.
  app.use("/api", auditDeepRoutes());
  // Sitemap + robots — unauthenticated, for search engine crawlers
  app.use("/", sitemapRoutes(db));

  app.use("/api", api);
  app.use("/api", (_req, res) => {
    res.status(404).json({ error: "API route not found" });
  });
  app.use(pluginUiStaticRoutes(db, {
    localPluginDir: opts.localPluginDir ?? DEFAULT_LOCAL_PLUGIN_DIR,
  }));

  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  if (opts.uiMode === "static") {
    // Try published location first (server/ui-dist/), then monorepo dev location (../../ui/dist)
    const candidates = [
      path.resolve(__dirname, "../ui-dist"),
      path.resolve(__dirname, "../../ui/dist"),
    ];
    const uiDist = candidates.find((p) => fs.existsSync(path.join(p, "index.html")));
    if (uiDist) {
      const indexHtml = applyUiBranding(fs.readFileSync(path.join(uiDist, "index.html"), "utf-8"));
      app.use(express.static(uiDist, {
        // Vite content-hashes every file under /assets/ (index-<hash>.js,
        // index-<hash>.css, plus one chunk per lazy-loaded route) — safe to
        // cache forever since a content change always produces a new hash.
        // index.html is excluded (served separately below, unhashed).
        setHeaders: (res, filePath) => {
          if (path.dirname(filePath) === path.join(uiDist, "assets")) {
            res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
          }
        },
      }));
      app.get(/.*/, (_req, res) => {
        res.status(200).set("Content-Type", "text/html").end(indexHtml);
      });
    } else {
      // Fail loud: uiMode="static" means we are expected to serve a built UI.
      // (An intentional API-only deployment uses uiMode="none" via SERVE_UI=false
      // and never reaches this branch.) Silently dropping to API-only here would
      // ship a backend with no admin UI and only a console.warn — so throw and
      // let the boot crash visibly (container goes unhealthy) instead.
      throw new Error(
        `[paperclip] uiMode="static" but no UI build was found (looked in: ${candidates.join(", ")}). ` +
          `Build the UI before starting in static mode ("cd ui && npm run build"), or set SERVE_UI=false ` +
          `for an intentional API-only deployment (uiMode="none").`,
      );
    }
  }

  if (opts.uiMode === "vite-dev") {
    const uiRoot = path.resolve(__dirname, "../../ui");
    const hmrPort = resolveViteHmrPort(opts.serverPort);
    const { createServer: createViteServer } = await import("vite");
    const vite = await createViteServer({
      root: uiRoot,
      appType: "custom",
      server: {
        middlewareMode: true,
        hmr: {
          host: opts.bindHost,
          port: hmrPort,
          clientPort: hmrPort,
        },
        allowedHosts: privateHostnameGateEnabled ? Array.from(privateHostnameAllowSet) : undefined,
      },
    });

    app.use(vite.middlewares);
    app.get(/.*/, async (req, res, next) => {
      try {
        const templatePath = path.resolve(uiRoot, "index.html");
        const template = fs.readFileSync(templatePath, "utf-8");
        const html = applyUiBranding(await vite.transformIndexHtml(req.originalUrl, template));
        res.status(200).set({ "Content-Type": "text/html" }).end(html);
      } catch (err) {
        next(err);
      }
    });
  }

  app.use(errorHandler);

  jobCoordinator.start();
  scheduler.start();
  // Register all cron jobs with the central registry (no timers started yet)
  // Initialize feedback persistence (loads penalties from DB)
  initFeedbackDb(db);
  startIntelCrons(db);
  startEvalCrons();
  startAlertCrons(db);
  setApiUsageDb(db); // persist success-path API usage to api_usage_events (Phase 2 of provider observability)
  startContentCrons(db);
  startSocialCrons(db, opts.storageService);
  startTrendCrons(db);
  startMaintenanceCrons(db);
  startRetentionCron(db);
  startAdminAccessLogRetentionCron(db);
  startMoltbookCrons(db);
  startAffiliateCrons(db);
  startComplianceScanCron(db);
  startYouTubeCrons(db);
  startVideoEditCrons(db);
  startKnowledgeGraphCrons(db);
  startSeoAuditCron(db);
  startPluginLogRetention(db);
  startFirecrawlCrons(db);
  startDirectoryCrons(db);
  startPartnerFulfillmentCrons(db);
  startCreditscoreCrons(db);
  void reconcileCreditscorePlans(db).catch((err) => {
    logger.error({ err }, "creditscore-stripe-reconcile failed");
  });
  startCreditscoreReportAgent(db);
  startCreditscoreContentAgent(db);
  // Scribe (Tutorials) marketing agent — registered but inert until
  // SCRIBE_PILOT_ENABLED is set and fetchTasks is wired to a real tutorial
  // source. Agent row is seeded in prod Neon (id below). When you flip the
  // flag, replace the empty fetchTasks with one that returns drafts to enqueue.
  if (process.env.SCRIBE_PILOT_ENABLED === "true") {
    const SCRIBE_COMPANY_ID = "8365d8c2-ea73-4c04-af78-a7db3ee7ecd4";
    const SCRIBE_AGENT_ID = "82e50bc4-5fb6-4489-9077-d32b1c6e09c6";
    startTutorialsMarketingAgent(db, {
      companyId: SCRIBE_COMPANY_ID,
      ownerAgentId: SCRIBE_AGENT_ID,
      fetchTasks: async () => [],
    });
  }
  // Launch Comment Monitor — HN/Reddit/dev.to comment poller. Disabled by
  // default. When LAUNCH_MONITOR_ENABLED=true, the */3 cron runs against
  // every active row in launch_tracked_items for the Coherence Daddy
  // company id.
  if (process.env.LAUNCH_MONITOR_ENABLED === "true") {
    const LAUNCH_MONITOR_COMPANY_ID = "8365d8c2-ea73-4c04-af78-a7db3ee7ecd4";
    startLaunchCommentMonitor(db, { companyId: LAUNCH_MONITOR_COMPANY_ID });
  }
  // Watchtower brand-mention monitor (v1) — Monday 09:00 UTC fan-out
  // across active+weekly subscriptions. Gated OFF by default per CEO
  // directive (2026-05-09 handoff): no live customer emails until the
  // Stripe→customer_accounts linker ships AND the proper portal_magic_link
  // Resend template is in place. Flip WATCHTOWER_ENABLED=true to start.
  if (process.env.WATCHTOWER_ENABLED === "true") {
    startWatchtowerCron(db);
  }
  // Rizz comment monitor (V1.1) — polls @coherencedaddy TikTok comments for
  // @-mentions and inserts 'mentioned' rows into tiktok_review_submissions.
  // Default off (week-1 manual mode); flip the env to true OR toggle the
  // job via the dashboard cron registry to enable.
  if (process.env.RIZZ_COMMENT_MONITOR_ENABLED === "true") {
    const RIZZ_COMPANY_ID =
      process.env.TEAM_DASHBOARD_COMPANY_ID || "8365d8c2-ea73-4c04-af78-a7db3ee7ecd4";
    const RIZZ_OWN_HANDLE = process.env.RIZZ_TIKTOK_HANDLE || "coherencedaddy";
    startRizzCommentMonitorCron(db, {
      companyId: RIZZ_COMPANY_ID,
      ownHandle: RIZZ_OWN_HANDLE,
    });
  }
  // Rizz TikTok extractor (V1.2) — picks up countersigned submissions in
  // pipeline_status='queued', scrapes the @-handle's profile, derives
  // ProfileSnapshot + video URL list + bio specificity score, inserts a
  // tiktok_audits row, and advances the submission to 'drafting' for
  // V1.3's draft router. Default off; flip env to true OR enable via the
  // dashboard cron registry to start the 15-min cron.
  if (process.env.RIZZ_EXTRACTOR_ENABLED === "true") {
    const RIZZ_COMPANY_ID =
      process.env.TEAM_DASHBOARD_COMPANY_ID || "8365d8c2-ea73-4c04-af78-a7db3ee7ecd4";
    startRizzExtractorCron(db, { companyId: RIZZ_COMPANY_ID });
  }
  startCreditscoreFulfillmentCrons(db);
  startUniversityCrons(db);
  startVoiceAddonReconcile(db);
  // Community helper agents (invisible AI members). OFF by default — only starts
  // when AGENTS_RUNNER_ENABLED=true (or AGENT_DAILY_TOKEN_BUDGET is set) AND an
  // ANTHROPIC_API_KEY is present. Inert otherwise; never crashes boot.
  if (agentRunnerEnabled()) {
    const portalSvc = customerPortalService(db);
    startAgentRunner({
      db,
      community: {
        createCommunityPost: portalSvc.createCommunityPost,
        createCommunityComment: portalSvc.createCommunityComment,
      },
    });
  }
  startOwnedSitesCrons(db);
  startCityCollectorCrons(db);
  // startCanvaMediaCrons(db); // paused until Canva folder API is sorted
  initVpsMonitor(db);
  // Synthetic uptime canary (Playwright) — NO-OP unless SYNTHETIC_MONITOR_ENABLED=true.
  // Registers no cron and changes nothing when the flag is unset.
  startSyntheticMonitorCron(db);
  // Sync registry to DB + start the single cron scheduler
  void syncCronRegistry(db)
    .then(() => {
      // After cron rows exist in system_crons, refresh social_automations
      // so any drift from before the live-sync side-effect landed is corrected.
      const SOCIALS_COMPANY_ID =
        process.env.TEAM_DASHBOARD_COMPANY_ID || "8365d8c2-ea73-4c04-af78-a7db3ee7ecd4";
      return syncSocialAutomations(db, SOCIALS_COMPANY_ID);
    })
    .catch((err) => {
      logger.error({ err }, "Failed to sync cron registry / social_automations on startup");
    });
  const stopCronScheduler = startCronScheduler(db);
  // Initialize auto-reply service + its own dynamic-interval poll cron
  void initAutoReplyService(db);
  const stopAutoReplyCron = startAutoReplyCron();
  logAvailableBackends();
  logConfiguredPublishers();
  void toolDispatcher.initialize().catch((err) => {
    logger.error({ err }, "Failed to initialize plugin tool dispatcher");
  });
  const devWatcher = opts.uiMode === "vite-dev"
    ? createPluginDevWatcher(
      lifecycle,
      async (pluginId) => (await pluginRegistry.getById(pluginId))?.packagePath ?? null,
    )
    : null;
  void loader.loadAll().then((result) => {
    if (!result) return;
    for (const loaded of result.results) {
      if (devWatcher && loaded.success && loaded.plugin.packagePath) {
        devWatcher.watch(loaded.plugin.id, loaded.plugin.packagePath);
      }
    }
  }).catch((err) => {
    logger.error({ err }, "Failed to load ready plugins on startup");
  });
  process.once("exit", () => {
    devWatcher?.close();
    stopCronScheduler();
    stopAutoReplyCron();
    visualRoutes.stopPolling();
    hostServiceCleanup.disposeAll();
    hostServiceCleanup.teardown();
  });
  process.once("beforeExit", () => {
    void flushPluginLogBuffer();
  });

  return app;
}
