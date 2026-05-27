/**
 * Beckn context builders + validators.
 *
 * The context block is the lineage envelope for every message. We construct
 * outbound contexts for our BPP responses, and we validate inbound contexts
 * to fail fast on malformed callbacks.
 */

import { v4 as uuidv4 } from "uuid";
import { z } from "zod";
import type { BecknAction, BecknContext } from "./types";
import { BECKN_ACTIONS } from "./types";

// -----------------------------------------------------------------------------
// Environment-derived BPP identity
// -----------------------------------------------------------------------------
function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value || value.length === 0) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value;
}

export interface BppIdentity {
  bpp_id: string;
  bpp_uri: string;
  core_version: string;
  country: string;
  default_city: string;
  default_domain: string;
}

export function loadBppIdentity(): BppIdentity {
  return {
    bpp_id:         requireEnv("ONDC_BPP_ID"),
    bpp_uri:        requireEnv("ONDC_BPP_URI"),
    core_version:   process.env["ONDC_CORE_VERSION"] ?? "1.2.0",
    country:        process.env["ONDC_COUNTRY"] ?? "IND",
    default_city:   process.env["ONDC_DEFAULT_CITY"] ?? "std:011",
    default_domain: process.env["ONDC_DEFAULT_DOMAIN"] ?? "nic2004:52110",
  };
}

// -----------------------------------------------------------------------------
// Outbound context builder
// -----------------------------------------------------------------------------
export interface BuildContextInput {
  action: BecknAction;
  /** Inherited from the inbound request being responded to. */
  inboundContext: BecknContext;
  /** Optional override for message_id. Default: fresh uuidv4 (callback responses MUST have a unique message_id). */
  messageId?: string;
  /** Default ttl for callbacks: 30 seconds. */
  ttl?: string;
}

/**
 * Build an outbound context that mirrors the inbound transaction lineage.
 * Per Beckn spec: for an `on_<x>` callback, transaction_id is preserved,
 * message_id is a NEW uuid, and bpp_id/bpp_uri must point to us.
 */
export function buildCallbackContext(input: BuildContextInput): BecknContext {
  const bpp = loadBppIdentity();
  const { inboundContext, action } = input;

  return {
    domain:         inboundContext.domain ?? bpp.default_domain,
    country:        inboundContext.country ?? bpp.country,
    city:           inboundContext.city ?? bpp.default_city,
    action,
    core_version:   inboundContext.core_version ?? bpp.core_version,
    bap_id:         inboundContext.bap_id,
    bap_uri:        inboundContext.bap_uri,
    bpp_id:         bpp.bpp_id,
    bpp_uri:        bpp.bpp_uri,
    transaction_id: inboundContext.transaction_id,
    message_id:     input.messageId ?? uuidv4(),
    timestamp:      new Date().toISOString(),
    ttl:            input.ttl ?? "PT30S",
  };
}

// -----------------------------------------------------------------------------
// Inbound context validator
// -----------------------------------------------------------------------------
const becknActionSchema = z.enum(BECKN_ACTIONS);

export const becknContextSchema = z.object({
  domain:         z.string().min(1),
  country:        z.string().min(2).max(3),
  city:           z.string().min(1),
  action:         becknActionSchema,
  core_version:   z.string().min(1),
  bap_id:         z.string().min(1),
  bap_uri:        z.string().url(),
  bpp_id:         z.string().min(1).optional(),
  bpp_uri:        z.string().url().optional(),
  transaction_id: z.string().uuid(),
  message_id:     z.string().uuid(),
  timestamp:      z.string().datetime({ offset: true }),
  ttl:            z.string().optional(),
  key:            z.string().optional(),
});

export function parseInboundContext(raw: unknown): BecknContext {
  const result = becknContextSchema.safeParse(raw);
  if (!result.success) {
    throw new Error(`Invalid Beckn context: ${result.error.message}`);
  }
  return result.data as BecknContext;
}
