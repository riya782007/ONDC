/**
 * Idempotency store for inbound ONDC callbacks.
 *
 * Strategy:
 *   - PK on (message_id, action). First successful insert wins.
 *   - We hash the raw body (blake2b-256) to detect "same id, different bytes"
 *     replay anomalies, which we treat as a hard failure (NOT a benign retry).
 *   - On a duplicate, we return the previously-recorded HTTP status + response
 *     so the gateway sees byte-identical replies for retries (true idempotency).
 */

import { blake2b } from "@noble/hashes/blake2b";
import { getSupabase } from "@/lib/db/supabase";
import { Errors } from "@/lib/errors";
import type { ProcessedMessageRow } from "@/lib/db/types";

const textEncoder = new TextEncoder();

function bodyHash(rawBody: string): string {
  return Buffer.from(blake2b(textEncoder.encode(rawBody), { dkLen: 32 })).toString("hex");
}

export type IdempotencyResult =
  | { kind: "fresh" }
  | { kind: "duplicate"; previous: ProcessedMessageRow }
  | { kind: "conflict"; previous: ProcessedMessageRow };

export const IdempotencyStore = {
  /**
   * Check whether (message_id, action) has been processed before.
   * Returns:
   *   - "fresh"      => caller should process now
   *   - "duplicate"  => caller should replay the previous response (same body)
   *   - "conflict"   => same id, DIFFERENT body → reject as 409
   */
  async check(args: { messageId: string; action: string; rawBody: string }): Promise<IdempotencyResult> {
    const { data, error } = await getSupabase()
      .from("processed_messages")
      .select("*")
      .eq("message_id", args.messageId)
      .eq("action", args.action)
      .maybeSingle<ProcessedMessageRow>();

    if (error) throw Errors.internal("idempotency_check", error.message);
    if (!data) return { kind: "fresh" };

    const incomingHash = bodyHash(args.rawBody);
    if (incomingHash === data.body_hash) {
      return { kind: "duplicate", previous: data };
    }
    return { kind: "conflict", previous: data };
  },

  /**
   * Record a completed processing result. Safe to call exactly once per
   * (message_id, action) pair; conflicts are swallowed (treated as a benign
   * race where another worker already recorded the same result).
   */
  async record(args: {
    messageId: string;
    action: string;
    rawBody: string;
    httpStatus: number;
    response: unknown;
  }): Promise<void> {
    const { error } = await getSupabase()
      .from("processed_messages")
      .insert({
        message_id:  args.messageId,
        action:      args.action,
        body_hash:   bodyHash(args.rawBody),
        http_status: args.httpStatus,
        response:    args.response,
      });

    // 23505 = unique_violation. Treat as benign — another concurrent worker
    // reached the same conclusion. Anything else is a real failure.
    if (error && error.code !== "23505") {
      throw Errors.internal("idempotency_record", error.message);
    }
  },
};

export function _testHashOnly(rawBody: string): string {
  return bodyHash(rawBody);
}
