/**
 * Razorpay client wrapper.
 *
 * We only use a thin slice of the SDK (subscriptions + customers + webhook
 * signature verification). Centralizing here keeps the surface auditable.
 */

import { createHmac, timingSafeEqual } from "crypto";
import Razorpay from "razorpay";
import { Errors } from "@/lib/errors";

let cached: Razorpay | null = null;

export function getRazorpay(): Razorpay {
  if (cached) return cached;
  const keyId     = process.env["RAZORPAY_KEY_ID"];
  const keySecret = process.env["RAZORPAY_KEY_SECRET"];
  if (!keyId || !keySecret) {
    throw Errors.internal(
      "razorpay_misconfigured",
      "RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET must be set",
    );
  }
  cached = new Razorpay({ key_id: keyId, key_secret: keySecret });
  return cached;
}

export interface CreateCustomerInput {
  name: string;
  email: string;
  contact: string;
  notes?: Record<string, string>;
}

export async function createOrFetchCustomer(input: CreateCustomerInput): Promise<{ id: string }> {
  const rp = getRazorpay();
  try {
    const customer = await rp.customers.create({
      name:    input.name,
      email:   input.email,
      contact: input.contact,
      ...(input.notes ? { notes: input.notes } : {}),
      fail_existing: 0, // 0 → if exists, return existing; 1 → fail
    });
    return { id: customer.id };
  } catch (err) {
    throw Errors.upstream(
      "razorpay_customer_create_failed",
      err instanceof Error ? err.message : "Razorpay customer create failed",
    );
  }
}

export interface CreateSubscriptionInput {
  planId: string;
  customerId: string;
  totalCount?: number; // total billing cycles before auto-cancel
  notes?: Record<string, string>;
}

export interface CreatedSubscription {
  id: string;
  short_url: string;
  status: string;
}

export async function createSubscription(input: CreateSubscriptionInput): Promise<CreatedSubscription> {
  const rp = getRazorpay();
  try {
    const sub = await rp.subscriptions.create({
      plan_id:      input.planId,
      customer_notify: 1,
      total_count:  input.totalCount ?? 12,
      notes:        input.notes ?? {},
    });
    return {
      id:        sub.id,
      short_url: sub.short_url,
      status:    sub.status,
    };
  } catch (err) {
    throw Errors.upstream(
      "razorpay_subscription_create_failed",
      err instanceof Error ? err.message : "Razorpay subscription create failed",
    );
  }
}

/**
 * Verify the `X-Razorpay-Signature` HMAC against the raw request body.
 * https://razorpay.com/docs/webhooks/validate-test/
 */
export function verifyWebhookSignature(args: {
  rawBody: string;
  signatureHeader: string | null;
}): boolean {
  const secret = process.env["RAZORPAY_WEBHOOK_SECRET"];
  if (!secret) return false;
  if (!args.signatureHeader) return false;

  const expected = createHmac("sha256", secret).update(args.rawBody).digest("hex");
  const expectedBuf = Buffer.from(expected, "utf8");
  const givenBuf    = Buffer.from(args.signatureHeader, "utf8");

  if (expectedBuf.length !== givenBuf.length) return false;
  return timingSafeEqual(expectedBuf, givenBuf);
}
