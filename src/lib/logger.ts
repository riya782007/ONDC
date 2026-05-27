/**
 * Minimal structured JSON logger.
 *
 * In production this can be swapped for pino/winston. We keep it dependency-free
 * here so it works in Vercel Edge / Lambda runtimes without bundle bloat.
 */

export type LogLevel = "debug" | "info" | "warn" | "error";

const LEVELS: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

function envLevel(): LogLevel {
  const raw = (process.env["LOG_LEVEL"] ?? "info").toLowerCase();
  if (raw === "debug" || raw === "info" || raw === "warn" || raw === "error") return raw;
  return "info";
}

const minLevelNumeric = LEVELS[envLevel()];

interface LogPayload {
  level: LogLevel;
  msg: string;
  ts: string;
  scope?: string;
  [key: string]: unknown;
}

function emit(level: LogLevel, scope: string | undefined, msg: string, fields?: Record<string, unknown>): void {
  if (LEVELS[level] < minLevelNumeric) return;
  const payload: LogPayload = {
    level,
    ts: new Date().toISOString(),
    scope,
    msg,
    ...redact(fields ?? {}),
  };
  // Use console.log for stdout — preserves ordering across runtimes.
  // eslint-disable-next-line no-console
  console.log(JSON.stringify(payload));
}

/**
 * Redact common secret-looking fields. Cheap defensive layer; never the only one.
 */
const SENSITIVE_KEYS = new Set([
  "authorization",
  "cookie",
  "razorpay_key_secret",
  "supabase_service_role_key",
  "private_key",
  "ondc_ed25519_private_key_b64",
  "api_key",
]);

function redact(obj: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(obj)) {
    if (SENSITIVE_KEYS.has(key.toLowerCase())) {
      out[key] = "[redacted]";
    } else {
      out[key] = value;
    }
  }
  return out;
}

export interface Logger {
  debug(msg: string, fields?: Record<string, unknown>): void;
  info(msg: string, fields?: Record<string, unknown>): void;
  warn(msg: string, fields?: Record<string, unknown>): void;
  error(msg: string, fields?: Record<string, unknown>): void;
  child(scope: string): Logger;
}

export function createLogger(scope?: string): Logger {
  return {
    debug: (msg, fields) => emit("debug", scope, msg, fields),
    info:  (msg, fields) => emit("info",  scope, msg, fields),
    warn:  (msg, fields) => emit("warn",  scope, msg, fields),
    error: (msg, fields) => emit("error", scope, msg, fields),
    child: (sub: string) => createLogger(scope ? `${scope}:${sub}` : sub),
  };
}

export const log = createLogger("app");
