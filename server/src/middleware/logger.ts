import path from "node:path";
import fs from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import pino from "pino";
import { pinoHttp, type Options } from "pino-http";
import { readConfigFile } from "../config-file.js";
import { resolveDefaultLogsDir, resolveHomeAwarePath } from "../home-paths.js";
import { redactHeaders, redactSensitiveFields, redactUrl } from "./redact-sensitive-fields.js";

function resolveServerLogDir(): string {
  const envOverride = process.env.PAPERCLIP_LOG_DIR?.trim();
  if (envOverride) return resolveHomeAwarePath(envOverride);

  const fileLogDir = readConfigFile()?.logging.logDir?.trim();
  if (fileLogDir) return resolveHomeAwarePath(fileLogDir);

  return resolveDefaultLogsDir();
}

const logDir = resolveServerLogDir();
fs.mkdirSync(logDir, { recursive: true });

const logFile = path.join(logDir, "server.log");

const sharedOpts = {
  translateTime: "HH:MM:ss",
  ignore: "pid,hostname",
  singleLine: true,
};

export const logger = pino({
  level: "debug",
}, pino.transport({
  targets: [
    {
      target: "pino-pretty",
      options: { ...sharedOpts, ignore: "pid,hostname,req,res,responseTime", colorize: true, destination: 1 },
      level: "info",
    },
    {
      target: "pino-pretty",
      options: { ...sharedOpts, colorize: false, destination: logFile, mkdir: true },
      level: "debug",
    },
  ],
}));

// Forward warn/error/fatal logs to the in-memory log store
import { appendLog } from "../services/log-store.js";

const _origWarn = logger.warn.bind(logger);
const _origError = logger.error.bind(logger);
const _origFatal = logger.fatal.bind(logger);

logger.warn = function (...args: Parameters<typeof logger.warn>) {
  _origWarn(...args);
  const msg = typeof args[0] === "string" ? args[0] : typeof args[1] === "string" ? args[1] : "";
  const meta = typeof args[0] === "object" ? (args[0] as Record<string, unknown>) : undefined;
  appendLog({ level: "warn", message: msg, timestamp: new Date().toISOString(), metadata: meta });
} as typeof logger.warn;

logger.error = function (...args: Parameters<typeof logger.error>) {
  _origError(...args);
  const msg = typeof args[0] === "string" ? args[0] : typeof args[1] === "string" ? args[1] : "";
  const meta = typeof args[0] === "object" ? (args[0] as Record<string, unknown>) : undefined;
  appendLog({ level: "error", message: msg, timestamp: new Date().toISOString(), metadata: meta });
} as typeof logger.error;

logger.fatal = function (...args: Parameters<typeof logger.fatal>) {
  _origFatal(...args);
  const msg = typeof args[0] === "string" ? args[0] : typeof args[1] === "string" ? args[1] : "";
  const meta = typeof args[0] === "object" ? (args[0] as Record<string, unknown>) : undefined;
  appendLog({ level: "fatal", message: msg, timestamp: new Date().toISOString(), metadata: meta });
} as typeof logger.fatal;

/** Extra fields pino-http adds to each 4xx/5xx request log line. */
export function httpLogCustomProps(
  req: IncomingMessage,
  res: ServerResponse,
): Record<string, unknown> {
  if (res.statusCode >= 400) {
    const ctx = (res as any).__errorContext;
    if (ctx) {
      return {
        errorContext: ctx.error,
        reqBody: redactSensitiveFields(ctx.reqBody),
        reqParams: redactSensitiveFields(ctx.reqParams),
        reqQuery: redactSensitiveFields(ctx.reqQuery),
      };
    }
    const props: Record<string, unknown> = {};
    const { body, params, query } = req as any;
    if (body && typeof body === "object" && Object.keys(body).length > 0) {
      props.reqBody = redactSensitiveFields(body);
    }
    if (params && typeof params === "object" && Object.keys(params).length > 0) {
      props.reqParams = redactSensitiveFields(params);
    }
    if (query && typeof query === "object" && Object.keys(query).length > 0) {
      props.reqQuery = redactSensitiveFields(query);
    }
    if ((req as any).route?.path) {
      props.routePath = (req as any).route.path;
    }
    return props;
  }
  return {};
}

/** pino-http options other than the logger itself, exported for tests. */
export const httpLogOptions = {
  customLogLevel(_req, res, err) {
    if (err || res.statusCode >= 500) return "error";
    if (res.statusCode >= 400) return "warn";
    return "info";
  },
  customSuccessMessage(req, res) {
    return `${req.method} ${redactUrl(req.url, (req as any).params)} ${res.statusCode}`;
  },
  customErrorMessage(req, res, err) {
    const ctx = (res as any).__errorContext;
    const errMsg = ctx?.error?.message || err?.message || (res as any).err?.message || "unknown error";
    return `${req.method} ${redactUrl(req.url, (req as any).params)} ${res.statusCode} — ${errMsg}`;
  },
  customProps: httpLogCustomProps,
  // pino-http hands these the standard serialized req/res objects. The req is
  // serialized when the request arrives, before routing, so its route params
  // are not known yet and a secret in the path (/invites/:token) could not be
  // found. Its url is therefore left out; the log message carries the URL,
  // redacted once the route is known.
  serializers: {
    req: ({ url: _url, ...req }) => ({
      ...req,
      query: redactSensitiveFields(req.query),
      params: redactSensitiveFields(req.params),
      headers: redactHeaders(req.headers),
    }),
    res: (res) => ({ ...res, headers: redactHeaders(res.headers) }),
  },
} satisfies Options;

export const httpLogger = pinoHttp({ logger, ...httpLogOptions });
