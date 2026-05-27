/**
 * Outbound callback dispatcher.
 *
 * Given a fully-formed Beckn envelope, signs it with our Ed25519 key and
 * POSTs it to the BAP's callback URI. Used by webhook handlers to fire the
 * asynchronous on_<action> reply after they've ACK'd the inbound request.
 *
 * Responsibilities:
 *   - Stable JSON serialization (the same string used to compute the digest
 *     MUST be the body sent on the wire).
 *   - Authorization header construction (delegated to crypto/signing).
 *   - Bounded retry with exponential backoff for transient errors.
 *   - Structured logging on each attempt.
 *
 * In a hardened deployment, the actual fetch would be enqueued to a durable
 * queue (BullMQ, SQS, etc.) so callbacks survive process crashes. The
 * `dispatchCallback` API is shaped to be queue-agnostic.
 */

import { buildAuthorizationHeader } from "@/lib/crypto/signing";
import { Errors } from "@/lib/errors";
import { createLogger } from "@/lib/logger";
import type { BecknAction, BecknContext, BecknEnvelope } from "@/lib/beckn/types";

const logger = createLogger("webhook:dispatcher");

interface BppKeys {
  bpp_id: string;
  unique_key_id: string;
  private_key_b64: string;
  ttl_seconds: number;
}

function loadBppKeys(): BppKeys {
  const subscriberId = process.env["ONDC_SUBSCRIBER_ID"];
  const uniqueKeyId  = process.env["ONDC_UNIQUE_KEY_ID"];
  const privateKey   = process.env["ONDC_ED25519_PRIVATE_KEY_B64"];
  const ttl          = Number.parseInt(process.env["ONDC_SIGNATURE_TTL_SECONDS"] ?? "300", 10);

  if (!subscriberId || !uniqueKeyId || !privateKey) {
    throw Errors.internal(
      "ondc_keys_missing",
      "ONDC_SUBSCRIBER_ID, ONDC_UNIQUE_KEY_ID, and ONDC_ED25519_PRIVATE_KEY_B64 must be set",
    );
  }

  return {
    bpp_id: subscriberId,
    unique_key_id: uniqueKeyId,
    private_key_b64: privateKey,
    ttl_seconds: Number.isFinite(ttl) && ttl > 0 ? ttl : 300,
  };
}

export interface DispatchInput<TMessage> {
  /** The full Beckn envelope, with context already populated. */
  envelope: BecknEnvelope<TMessage>;
  /** Override the URL to POST to. Defaults to `${context.bap_uri}/${context.action}`. */
  targetUrlOverride?: string;
  /** Per-attempt timeout in milliseconds. Default 8s. */
  timeoutMs?: number;
  /** Max retry attempts (including the first). Default 3. */
  maxAttempts?: number;
}

export interface DispatchResult {
  ok: boolean;
  attempts: number;
  finalStatus?: number;
  finalError?: string;
}

const RETRYABLE_STATUSES = new Set([408, 425, 429, 500, 502, 503, 504]);

function buildTargetUrl<T>(envelope: BecknEnvelope<T>, override?: string): string {
  if (override) return override;
  const base = envelope.context.bap_uri.replace(/\/$/, "");
  // Outbound action is always an on_<x> action.
  return `${base}/${envelope.context.action}`;
}

export async function dispatchCallback<TMessage>(input: DispatchInput<TMessage>): Promise<DispatchResult> {
  const keys = loadBppKeys();
  const url = buildTargetUrl(input.envelope, input.targetUrlOverride);
  const rawBody = JSON.stringify(input.envelope);

  const authHeader = buildAuthorizationHeader({
    rawBody,
    privateKeyBase64: keys.private_key_b64,
    subscriberId:     keys.bpp_id,
    uniqueKeyId:      keys.unique_key_id,
    ttlSeconds:       keys.ttl_seconds,
  });

  const maxAttempts = input.maxAttempts ?? 3;
  const timeoutMs   = input.timeoutMs ?? 8_000;

  let lastError: string | undefined;
  let lastStatus: number | undefined;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    const startedAt = Date.now();

    try {
      const res = await fetch(url, {
        method: "POST",
        signal: ac.signal,
        headers: {
          "Content-Type":  "application/json",
          "Accept":        "application/json",
          "Authorization": authHeader,
          "X-Gateway-Authorization": authHeader, // some BAPs require both
        },
        body: rawBody,
      });

      lastStatus = res.status;

      if (res.ok) {
        logger.info("callback_dispatched", {
          url,
          action: input.envelope.context.action,
          transaction_id: input.envelope.context.transaction_id,
          message_id: input.envelope.context.message_id,
          attempt,
          status: res.status,
          duration_ms: Date.now() - startedAt,
        });
        return { ok: true, attempts: attempt, finalStatus: res.status };
      }

      // Non-2xx
      const body = await res.text().catch(() => "");
      lastError = `status=${res.status} body=${body.slice(0, 256)}`;
      logger.warn("callback_non_2xx", {
        url,
        action: input.envelope.context.action,
        attempt,
        status: res.status,
        body_preview: body.slice(0, 256),
      });

      if (!RETRYABLE_STATUSES.has(res.status)) {
        return { ok: false, attempts: attempt, finalStatus: res.status, finalError: lastError };
      }
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      lastError = reason;
      logger.warn("callback_network_error", {
        url,
        action: input.envelope.context.action,
        attempt,
        error: reason,
      });
    } finally {
      clearTimeout(timer);
    }

    // Backoff before retrying
    if (attempt < maxAttempts) {
      const backoffMs = Math.min(2_000 * 2 ** (attempt - 1), 8_000);
      await new Promise((resolve) => setTimeout(resolve, backoffMs));
    }
  }

  return {
    ok: false,
    attempts: maxAttempts,
    ...(lastStatus !== undefined ? { finalStatus: lastStatus } : {}),
    ...(lastError  !== undefined ? { finalError:  lastError  } : {}),
  };
}

/**
 * Fire-and-forget convenience wrapper. Returns immediately; the actual
 * dispatch happens in the background. Errors are logged but never thrown.
 *
 * Use only inside a request handler that has already responded synchronously,
 * AND only on platforms where the runtime keeps the function alive long
 * enough (Node.js, fly.io, long-lived containers). On Vercel serverless,
 * prefer enqueuing to a durable queue instead.
 */
export function dispatchCallbackAsync<TMessage>(
  input: DispatchInput<TMessage>,
  context: { transaction_id: string; action: BecknAction },
): void {
  void dispatchCallback(input)
    .then((result) => {
      if (!result.ok) {
        logger.error("callback_failed_after_retries", {
          transaction_id: context.transaction_id,
          action: context.action,
          attempts: result.attempts,
          ...(result.finalStatus !== undefined ? { final_status: result.finalStatus } : {}),
          ...(result.finalError  !== undefined ? { final_error:  result.finalError  } : {}),
        });
      }
    })
    .catch((err) => {
      logger.error("callback_dispatch_threw", {
        transaction_id: context.transaction_id,
        action: context.action,
        error: err instanceof Error ? err.message : String(err),
      });
    });
}

/** Re-exported for use in tests. */
export function _dispatcherTestUtils(): { _loadBppKeys: () => BppKeys } {
  return { _loadBppKeys: loadBppKeys };
}

/** Stable export for reading a pre-built outbound context. */
export type { BecknContext };
