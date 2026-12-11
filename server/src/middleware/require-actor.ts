import type { RequestHandler } from "express";
import { assertCompanyAccess } from "../routes/authz.js";

// ---------------------------------------------------------------------------
// Router-level actor guards. A router with no guard is open to anyone (the
// board-mutation guard lets `type: "none"` actors through), so internal
// routers mount one of these first. Same shape as the inline guards in
// voice-snippets.ts / partner-site.ts / system-crons.ts.
// ---------------------------------------------------------------------------

/** Board session or board API key only. */
export function requireBoardActor(): RequestHandler {
  return (req, res, next) => {
    if (req.actor?.type !== "board") {
      res.status(401).json({ error: "authentication required" });
      return;
    }
    next();
  };
}

/** Board session/key or an agent API key / agent run JWT. */
export function requireBoardOrAgentActor(): RequestHandler {
  return (req, res, next) => {
    if (req.actor?.type !== "board" && req.actor?.type !== "agent") {
      res.status(401).json({ error: "authentication required" });
      return;
    }
    next();
  };
}

/**
 * Board session/key with access to `companyId`, for routers that read or write
 * one company's rows through a fixed company id. Instance admins and the
 * local-trusted board pass; other board users need a membership.
 */
export function requireBoardCompanyActor(companyId: string): RequestHandler {
  return (req, res, next) => {
    if (req.actor?.type !== "board") {
      res.status(401).json({ error: "authentication required" });
      return;
    }
    try {
      assertCompanyAccess(req, companyId);
    } catch (err) {
      next(err);
      return;
    }
    next();
  };
}
