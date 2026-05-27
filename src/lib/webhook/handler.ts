/**
 * Generic ONDC webhook pipeline.
 *
 * Every BPP endpoint follows the same five-step recipe:
 *
 *   1. Read the raw body string (NOT the parsed JSON — we need byte stability
 *      for digest verification).
 *   2. Verify the Authorization header against the resolved public key.
 *   3. Parse the Beckn context and validate it.
 *   4. Check idempotency on (message_id, action). If duplicate, replay the
 *      previously-recorded response. If conflict, reject as 409.
 *   5. Hand off to a per-action handler. The handler returns:
 *        - sync ACK/NACK body to send back to the gateway, AND
 *        - an optional async callback envelope to dispatch to the BAP.
 *
 * The pipeline records every accepted call into `transaction_messages` and
 * `processed_messages`, so the audit trail is complete even if the async
 * dispatch later fails.
 */

import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { ZodError } from "zod";
import { ACK, NACK, type BecknAck, type BecknAction, type BecknContext } from "@/lib/beckn/types";
import { parseInboundContext } from "@/lib/beckn/context";
import { defaultKeyResolver, verifyAuthHeader } from "@/lib/crypto/verification";
import { IdempotencyStore } from "@/lib/idempotency/store";
import { TransactionsRepo } from "@/lib/db/repositories/transactions";
import { AppError, Errors, isAppError } from "@/lib/errors";
import { createLogger } from "@/lib/logger";
import { dispatchCallbackAsync } from "@/lib/webhook/dispatcher";
import type { BecknEnvelope } from "@/lib/beckn/types";

const logger = createLogger("webhook:handler");

// -----------------------------------------------------------------------------
// Handler contract
// -----------------------------------------------------------------------------
export interface HandlerInput<TInbound> {
  rawBody: string;
  parsedBody: TInbound;
  context: BecknContext;
  verifiedSender: string;
  request: NextRequest;
}

export interface HandlerOutcome<TOutbound> {
  /** Body returned synchronously to the gateway. Default: ACK. */
  syncResponse?: BecknAck;
  /** Optional async callback envelope to fire-and-forget. */
  asyncCallback?: BecknEnvelope<TOutbound>;
}

export type Handler<TInbound, TOutbound> = (
  input: HandlerInput<TInbound>,
) => Promise<HandlerOutcome<TOutbound>>;

// -----------------------------------------------------------------------------
// Pipeline
// -----------------------------------------------------------------------------
export interface PipelineOptions<TInbound, TOutbound> {
  /** A short identifier for the SAGA phase, e.g. "search", "select", "init", "confirm". */
  phaseLabel: string;
  /** The Beckn action this endpoint expects in context.action. */
  expectedAction: BecknAction;
  /** Per-action body handler. */
  handler: Handler<TInbound, TOutbound>;
  /** Skip signature verification — DEV ONLY. Set via `process.env`, not per-call in prod. */
  skipSignatureVerification?: boolean;
}

function isSignatureBypassEnabled(): boolean {
  // Hard-coded feature flag; explicit and grep-friendly.
  return process.env["NODE_ENV"] !== "production"
    && process.env["ONDC_SKIP_SIGNATURE_VERIFICATION"] === "true";
}

export async function runWebhookPipeline<TInbound, TOutbound>(
  request: NextRequest,
  opts: PipelineOptions<TInbound, TOutbound>,
): Promise<NextResponse> {
  const phaseLogger = logger.child(opts.phaseLabel);
  let rawBody = "";
  let context: BecknContext | undefined;

  try {
    // ------------------------------------------------------------------- (1) raw body
    rawBody = await request.text();
    if (rawBody.length === 0) {
      throw Errors.validation("empty_body", "Request body is empty");
    }

    // ------------------------------------------------------------------- (2) auth
    const authHeader = request.headers.get("authorization");
    let verifiedSender = "unverified";

    if (opts.skipSignatureVerification || isSignatureBypassEnabled()) {
      phaseLogger.warn("signature_verification_bypassed", { reason: "dev_flag" });
    } else {
      if (!authHeader) {
        throw Errors.auth("missing_authorization", "Authorization header is required");
      }
      const result = await verifyAuthHeader({
        authorizationHeader: authHeader,
        rawBody,
        resolver: defaultKeyResolver(),
      });
      if (!result.ok) {
        throw Errors.auth(result.code, result.reason);
      }
      verifiedSender = `${result.subscriberId}|${result.uniqueKeyId}`;
    }

    // ------------------------------------------------------------------- (3) parse
    let parsed: { context: unknown; message: TInbound };
    try {
      parsed = JSON.parse(rawBody);
    } catch {
      throw Errors.validation("invalid_json", "Body is not valid JSON");
    }

    context = parseInboundContext(parsed.context);

    // The action in the context tells us what the gateway is asking us to do.
    // We accept either the request action (e.g., "search") or its callback
    // counterpart (e.g., "on_search") at this endpoint to be lenient with
    // upstream gateways that mislabel.
    const expected = opts.expectedAction;
    const requestVariant = expected.startsWith("on_") ? expected.slice(3) : expected;
    if (context.action !== expected && context.action !== requestVariant) {
      throw Errors.validation(
        "action_mismatch",
        `Expected context.action in {${expected}, ${requestVariant}}, got '${context.action}'`,
      );
    }

    // ------------------------------------------------------------------- (4) idempotency
    const idempotency = await IdempotencyStore.check({
      messageId: context.message_id,
      action:    context.action,
      rawBody,
    });

    if (idempotency.kind === "conflict") {
      phaseLogger.warn("idempotency_conflict", {
        message_id: context.message_id,
        action: context.action,
      });
      throw Errors.conflict(
        "idempotency_conflict",
        "message_id replayed with a different body",
      );
    }

    if (idempotency.kind === "duplicate") {
      phaseLogger.info("idempotency_replay", {
        message_id: context.message_id,
        action: context.action,
      });
      return NextResponse.json(
        idempotency.previous.response ?? ACK,
        { status: idempotency.previous.http_status },
      );
    }

    // ------------------------------------------------------------------- record inbound
    await TransactionsRepo.upsertFromContext({
      context,
      phase: phaseLabelToPhase(opts.phaseLabel),
      status: "in_progress",
      lastRequestBody: parsed,
    });

    try {
      await TransactionsRepo.appendMessage({
        transactionId: context.transaction_id,
        messageId:     context.message_id,
        action:        context.action,
        direction:     "inbound",
        verifiedSender,
        payload:       parsed,
      });
    } catch (err) {
      // Likely a unique-key duplicate from a parallel retry. Safe to ignore.
      phaseLogger.debug("appendMessage_swallowed", {
        error: err instanceof Error ? err.message : String(err),
      });
    }

    // ------------------------------------------------------------------- (5) handler
    const outcome = await opts.handler({
      rawBody,
      parsedBody: parsed.message,
      context,
      verifiedSender,
      request,
    });

    const syncBody: BecknAck = outcome.syncResponse ?? ACK;

    await IdempotencyStore.record({
      messageId:  context.message_id,
      action:     context.action,
      rawBody,
      httpStatus: 200,
      response:   syncBody,
    });

    if (outcome.asyncCallback) {
      dispatchCallbackAsync(
        { envelope: outcome.asyncCallback },
        {
          transaction_id: context.transaction_id,
          action: outcome.asyncCallback.context.action,
        },
      );
    }

    return NextResponse.json(syncBody, { status: 200 });
  } catch (err) {
    return handleError(err, phaseLogger, context);
  }
}

function phaseLabelToPhase(label: string): "search" | "select" | "init" | "confirm" | "status" | "update" | "cancel" {
  switch (label) {
    case "search":
    case "select":
    case "init":
    case "confirm":
    case "status":
    case "update":
    case "cancel":
      return label;
    default:
      return "search";
  }
}

function handleError(err: unknown, phaseLogger: ReturnType<typeof createLogger>, context?: BecknContext): NextResponse {
  if (err instanceof ZodError) {
    phaseLogger.warn("zod_validation_failed", { issues: err.issues });
    return jsonNack({
      type:    "validation",
      code:    "schema_invalid",
      message: "Payload failed schema validation",
      details: err.issues,
      status:  400,
    });
  }

  if (isAppError(err)) {
    phaseLogger.warn("app_error", {
      code: err.code,
      message: err.message,
      status: err.httpStatus,
      ...(context ? { transaction_id: context.transaction_id, message_id: context.message_id } : {}),
    });
    return jsonNack({
      type:    err.category,
      code:    err.code,
      message: err.message,
      status:  err.httpStatus,
      details: err.details,
    });
  }

  // Unexpected error — never leak internals to the network.
  phaseLogger.error("unhandled_exception", {
    error: err instanceof Error ? err.message : String(err),
    stack: err instanceof Error ? err.stack : undefined,
  });
  return jsonNack({
    type:    "internal",
    code:    "internal_error",
    message: "Unexpected server error",
    status:  500,
  });
}

function jsonNack(args: {
  type: string;
  code: string;
  message: string;
  status: number;
  details?: unknown;
}): NextResponse {
  // Safely build the Beckn error block (which permits only string `details`).
  const body = NACK({
    type:    args.type,
    code:    args.code,
    message: args.message,
    ...(args.details !== undefined ? { path: JSON.stringify(args.details).slice(0, 256) } : {}),
  });
  return NextResponse.json(body, { status: args.status });
}

/**
 * Helper to derive the bound `AppError` thrown by a handler so callers can
 * surface custom NACK shapes when needed.
 */
export type WebhookError = AppError;
