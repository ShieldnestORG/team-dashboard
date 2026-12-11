import type { RequestHandler } from "express";

/*
 * Browser origins the API trusts. Every pattern is anchored on scheme and host, so a
 * look-alike host (one that merely contains "localhost", or ends in
 * "coherencedaddy.com" without a dot before it) does not match.
 */

/** Deployed front ends: our Vercel deployments and coherencedaddy.com hosts. */
const DEPLOYED_ORIGINS: Array<string | RegExp> = [
  // Our own Vercel deployments only: the production alias and the team's preview URLs.
  "https://team-dashboard-cyan.vercel.app",
  /^https:\/\/[a-z0-9-]+-shieldnestorg\.vercel\.app$/,
  /^https:\/\/([a-z0-9-]+\.)+coherencedaddy\.com$/,
  "https://coherencedaddy.com",
];

/** CORS with credentials: the deployed front ends plus local development. */
export const CORS_ALLOWED_ORIGINS: Array<string | RegExp> = [
  ...DEPLOYED_ORIGINS,
  /^http:\/\/localhost(:\d+)?$/,
];

/** Used by better-auth to accept redirect targets on the requesting deployed front end. */
export function isDeployedFrontEndOrigin(origin: string): boolean {
  return DEPLOYED_ORIGINS.some((allowed) =>
    typeof allowed === "string" ? allowed === origin : allowed.test(origin),
  );
}

/** No other site may frame the app. Plugin UIs are framed from the same origin. */
export const frameGuard: RequestHandler = (_req, res, next) => {
  res.setHeader("X-Frame-Options", "SAMEORIGIN");
  res.setHeader("Content-Security-Policy", "frame-ancestors 'self'");
  next();
};
