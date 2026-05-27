/**
 * Standardized JSON response shape for the merchant-facing BFF endpoints.
 *
 * Distinct from the Beckn ACK/NACK shape because these endpoints are NOT on
 * the ONDC network — they speak to our own mobile app over plain HTTPS.
 */

import { NextResponse } from "next/server";
import { ZodError } from "zod";
import { isAppError } from "@/lib/errors";
import { createLogger } from "@/lib/logger";

const logger = createLogger("http");

export function ok<T>(data: T, status = 200): NextResponse {
  return NextResponse.json({ ok: true, data }, { status });
}

export function fail(args: {
  type: string;
  code: string;
  message: string;
  status: number;
  details?: unknown;
}): NextResponse {
  const body: Record<string, unknown> = {
    ok: false,
    error: {
      type:    args.type,
      code:    args.code,
      message: args.message,
    },
  };
  if (args.details !== undefined) {
    (body["error"] as Record<string, unknown>)["details"] = args.details;
  }
  return NextResponse.json(body, { status: args.status });
}

export function handleRouteError(err: unknown, scope: string): NextResponse {
  if (err instanceof ZodError) {
    logger.warn("zod_validation_failed", { scope, issues: err.issues });
    return fail({
      type:    "validation",
      code:    "schema_invalid",
      message: "Request body failed schema validation",
      status:  400,
      details: err.issues,
    });
  }

  if (isAppError(err)) {
    logger.warn("app_error", {
      scope,
      code:    err.code,
      message: err.message,
      status:  err.httpStatus,
    });
    return fail({
      type:    err.category,
      code:    err.code,
      message: err.message,
      status:  err.httpStatus,
      details: err.details,
    });
  }

  logger.error("unhandled_exception", {
    scope,
    error: err instanceof Error ? err.message : String(err),
  });
  return fail({
    type:    "internal",
    code:    "internal_error",
    message: "Unexpected server error",
    status:  500,
  });
}
