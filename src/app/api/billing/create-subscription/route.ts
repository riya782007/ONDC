/**
 * POST /api/billing/create-subscription
 *
 * Authenticated merchant requests an upgrade to the Pro tier. We create (or
 * reuse) a Razorpay customer, then create a subscription on the configured
 * plan. The subscription is recorded on the merchant row in
 * `subscription_status = inactive` until Razorpay's webhook confirms the
 * first authorized payment, at which point the webhook transitions us to
 * `active`.
 *
 * Request:
 *   Authorization: Bearer <merchant_api_key>
 *   Body: { plan_id?: string, total_count?: number }   (plan_id defaults to env)
 *
 * Response: 200 { ok: true, data: { subscription_id, short_url, status } }
 */

import { NextRequest } from "next/server";
import { z } from "zod";
import { authenticateMerchant } from "@/lib/auth/merchant";
import { createOrFetchCustomer, createSubscription } from "@/lib/billing/razorpay";
import { MerchantsRepo } from "@/lib/db/repositories/merchants";
import { Errors } from "@/lib/errors";
import { handleRouteError, ok } from "@/lib/http/respond";

export const runtime = "nodejs";

const requestSchema = z.object({
  plan_id:     z.string().min(1).optional(),
  total_count: z.number().int().min(1).max(120).optional(),
}).optional();

export async function POST(request: NextRequest): Promise<Response> {
  try {
    const merchant = await authenticateMerchant(request);

    const json = (await request.json().catch(() => ({}))) as unknown;
    const parsed = requestSchema.parse(json) ?? {};

    const planId = parsed.plan_id ?? process.env["RAZORPAY_PRO_PLAN_ID"];
    if (!planId) {
      throw Errors.validation("plan_required", "RAZORPAY_PRO_PLAN_ID is not configured and no plan_id was provided");
    }

    // 1) Customer
    let customerId = merchant.razorpay_customer_id;
    if (!customerId) {
      const customer = await createOrFetchCustomer({
        name:    merchant.owner_name,
        email:   merchant.contact_email,
        contact: merchant.contact_phone,
        notes:   { merchant_id: merchant.id, provider_id: merchant.provider_id },
      });
      customerId = customer.id;
    }

    // 2) Subscription
    const subscription = await createSubscription({
      planId,
      customerId,
      ...(parsed.total_count !== undefined ? { totalCount: parsed.total_count } : {}),
      notes: { merchant_id: merchant.id, provider_id: merchant.provider_id },
    });

    // 3) Persist linkage; status stays "inactive" until webhook activates.
    await MerchantsRepo.updateSubscription(merchant.id, {
      razorpayCustomerId:     customerId,
      razorpaySubscriptionId: subscription.id,
      tier:   "pro",
      status: "inactive",
    });

    return ok({
      subscription_id: subscription.id,
      short_url:       subscription.short_url,
      status:          subscription.status,
    });
  } catch (err) {
    return handleRouteError(err, "billing:create-subscription");
  }
}
