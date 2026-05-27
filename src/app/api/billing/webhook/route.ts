/**
 * POST /api/billing/webhook
 *
 * Razorpay webhook receiver. Verifies the X-Razorpay-Signature HMAC against
 * the raw request body, then acts on the event:
 *
 *   subscription.activated   →  merchant.subscription_status = "active"
 *   subscription.charged     →  bump renews_at
 *   subscription.halted      →  status = "past_due"
 *   subscription.cancelled   →  status = "cancelled", tier = "free"
 *   subscription.completed   →  status = "cancelled", tier = "free"
 *
 * All events are logged to `billing_events` regardless of dispatch outcome,
 * so the audit trail is complete.
 */

import { NextRequest, NextResponse } from "next/server";
import { verifyWebhookSignature } from "@/lib/billing/razorpay";
import { MerchantsRepo } from "@/lib/db/repositories/merchants";
import { getSupabase } from "@/lib/db/supabase";
import { createLogger } from "@/lib/logger";

const logger = createLogger("billing:webhook");

export const runtime = "nodejs";

interface RazorpayWebhookEnvelope {
  event: string;
  payload?: {
    subscription?: {
      entity?: {
        id?: string;
        status?: string;
        notes?: Record<string, string>;
        current_start?: number;
        current_end?: number;
        charge_at?: number;
      };
    };
  };
  created_at?: number;
  account_id?: string;
}

function epochToIso(seconds: number | undefined | null): string | null {
  if (!seconds || !Number.isFinite(seconds)) return null;
  return new Date(seconds * 1000).toISOString();
}

async function recordEvent(args: {
  merchantId: string | null;
  eventType: string;
  razorpayEventId: string | null;
  payload: unknown;
  signatureValid: boolean;
}): Promise<void> {
  const { error } = await getSupabase()
    .from("billing_events")
    .insert({
      merchant_id:        args.merchantId,
      event_type:         args.eventType,
      razorpay_event_id:  args.razorpayEventId,
      payload:            args.payload,
      signature_valid:    args.signatureValid,
    });
  if (error && error.code !== "23505") {
    logger.error("billing_event_insert_failed", { code: error.code, message: error.message });
  }
}

export async function POST(request: NextRequest): Promise<NextResponse> {
  const rawBody = await request.text();
  const signatureHeader = request.headers.get("x-razorpay-signature");
  const signatureValid = verifyWebhookSignature({ rawBody, signatureHeader });

  // Always log first; act second.
  let envelope: RazorpayWebhookEnvelope = { event: "unknown" };
  try {
    envelope = JSON.parse(rawBody) as RazorpayWebhookEnvelope;
  } catch {
    logger.warn("webhook_body_not_json");
  }

  // Razorpay sets X-Razorpay-Event-Id for idempotent identification.
  const eventId = request.headers.get("x-razorpay-event-id");
  const subEntity = envelope.payload?.subscription?.entity;
  const subId = subEntity?.id ?? null;
  const merchantIdFromNotes = subEntity?.notes?.["merchant_id"] ?? null;

  await recordEvent({
    merchantId:       merchantIdFromNotes,
    eventType:        envelope.event,
    razorpayEventId:  eventId,
    payload:          envelope,
    signatureValid,
  });

  if (!signatureValid) {
    logger.warn("webhook_signature_invalid", { event: envelope.event });
    // Do NOT echo internal info to a potentially hostile sender.
    return NextResponse.json({ ok: false }, { status: 401 });
  }

  if (!subEntity || !subId) {
    return NextResponse.json({ ok: true, ignored: true });
  }

  // Resolve merchant: prefer notes; fall back to subscription_id lookup.
  let merchantRow = merchantIdFromNotes
    ? await MerchantsRepo.getById(merchantIdFromNotes)
    : null;

  if (!merchantRow) {
    const { data, error } = await getSupabase()
      .from("merchants")
      .select("*")
      .eq("razorpay_subscription_id", subId)
      .maybeSingle();
    if (error) {
      logger.error("merchant_lookup_by_sub_id_failed", { code: error.code });
    } else {
      merchantRow = data;
    }
  }

  if (!merchantRow) {
    logger.warn("webhook_unknown_merchant", { event: envelope.event, subscription_id: subId });
    return NextResponse.json({ ok: true, ignored: true });
  }

  switch (envelope.event) {
    case "subscription.activated":
    case "subscription.authenticated":
      await MerchantsRepo.updateSubscription(merchantRow.id, {
        tier:     "pro",
        status:   "active",
        startedAt: epochToIso(subEntity.current_start) ?? new Date().toISOString(),
        renewsAt:  epochToIso(subEntity.current_end),
      });
      logger.info("subscription_activated", { merchant_id: merchantRow.id, subscription_id: subId });
      break;

    case "subscription.charged":
      await MerchantsRepo.updateSubscription(merchantRow.id, {
        status:   "active",
        renewsAt: epochToIso(subEntity.charge_at) ?? epochToIso(subEntity.current_end),
      });
      logger.info("subscription_charged", { merchant_id: merchantRow.id });
      break;

    case "subscription.halted":
    case "subscription.pending":
      await MerchantsRepo.updateSubscription(merchantRow.id, { status: "past_due" });
      logger.warn("subscription_past_due", { merchant_id: merchantRow.id });
      break;

    case "subscription.cancelled":
    case "subscription.completed":
      await MerchantsRepo.updateSubscription(merchantRow.id, {
        tier:     "free",
        status:   "cancelled",
        renewsAt: null,
      });
      logger.info("subscription_terminated", { merchant_id: merchantRow.id, event: envelope.event });
      break;

    default:
      logger.debug("webhook_event_unhandled", { event: envelope.event });
  }

  return NextResponse.json({ ok: true });
}
