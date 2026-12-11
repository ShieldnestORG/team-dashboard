import type { Request } from "express";
import { forbidden } from "../errors.js";

/*
 * Fields that decide which commands or binaries run on the host. Board callers may
 * set them; agent keys and agent run tokens may not. Based on upstream Paperclip's
 * workspace-command-authz (#3741), widened for this fork: issue adapter overrides are
 * merged over the assignee's run config (services/heartbeat.ts), and workspace
 * runtime settings start long-running service commands.
 */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Set to a value. `null` (clear) and absent are not mutations that add a command. */
function isSet(value: Record<string, unknown>, key: string) {
  return Object.prototype.hasOwnProperty.call(value, key) && value[key] !== undefined && value[key] !== null;
}

function withPrefix(prefix: string, key: string) {
  return prefix.length > 0 ? `${prefix}.${key}` : key;
}

export function assertNoAgentHostConfigMutation(req: Request, paths: string[]) {
  if (req.actor.type !== "agent" || paths.length === 0) return;
  throw forbidden(`Agent keys cannot set host-executed configuration (${paths.join(", ")}).`);
}

/** Workspace commands and runtime services inside an agent adapterConfig. */
export function collectAdapterConfigHostPaths(adapterConfig: unknown, prefix = "adapterConfig"): string[] {
  if (!isRecord(adapterConfig)) return [];
  const paths: string[] = [];
  const strategy = adapterConfig.workspaceStrategy;
  if (isRecord(strategy)) {
    for (const key of ["provisionCommand", "teardownCommand"]) {
      if (isSet(strategy, key)) paths.push(withPrefix(withPrefix(prefix, "workspaceStrategy"), key));
    }
  }
  if (isSet(adapterConfig, "workspaceRuntime")) paths.push(withPrefix(prefix, "workspaceRuntime"));
  return paths;
}

/** Issue fields that change what the assignee's run executes. */
export function collectIssueHostPaths(body: unknown): string[] {
  if (!isRecord(body)) return [];
  return ["assigneeAdapterOverrides", "executionWorkspaceSettings"].filter((key) => isSet(body, key));
}

/** Project policy: workspace strategy commands and runtime services. */
export function collectProjectHostPaths(body: unknown): string[] {
  if (!isRecord(body)) return [];
  return isSet(body, "executionWorkspacePolicy") ? ["executionWorkspacePolicy"] : [];
}

/** Project workspace setup and cleanup commands. */
export function collectProjectWorkspaceHostPaths(body: unknown, prefix = ""): string[] {
  if (!isRecord(body)) return [];
  return ["setupCommand", "cleanupCommand"].filter((key) => isSet(body, key)).map((key) => withPrefix(prefix, key));
}
