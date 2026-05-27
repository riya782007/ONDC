/**
 * BPP /init handler — emits /on_init callback.
 *
 * Confirms billing terms, payment collection mode, and returns a frozen quote.
 * No order is created at this stage; we are still pre-commit.
 */

import { NextRequest } from "next/server";
import { runWebhookPipeline } from "@/lib/webhook/handler";
import { buildCallbackContext } from "@/lib/beckn/context";
import { MerchantsRepo } from "@/lib/db/repositories/merchants";
import { ProductsRepo } from "@/lib/db/repositories/products";
import { Errors } from "@/lib/errors";
import type { BecknEnvelope, BecknOrder } from "@/lib/beckn/types";

export const runtime = "nodejs";

function rupees(n: number): string {
  return n.toFixed(2);
}

export async function POST(request: NextRequest): Promise<Response> {
  return runWebhookPipeline<{ order: BecknOrder }, { order: BecknOrder }>(request, {
    phaseLabel:     "init",
    expectedAction: "on_init",
    handler: async ({ context, parsedBody }) => {
      const requested = parsedBody.order;
      const merchant = await MerchantsRepo.getByProviderId(requested.provider.id);
      if (!merchant) {
        throw Errors.notFound("provider_not_found", `Unknown provider ${requested.provider.id}`);
      }

      // Recompute the quote authoritatively — never trust the BAP-supplied total.
      let total = 0;
      for (const item of requested.items) {
        const product = await ProductsRepo.getBySkuId(merchant.id, item.id);
        if (!product) {
          throw Errors.notFound("item_not_found", `Unknown item ${item.id}`);
        }
        total += Number(product.price) * (item.quantity?.count ?? 0);
      }
      const deliveryFee = 30.0;
      total += deliveryFee;

      const order: BecknOrder = {
        provider: requested.provider,
        items:    requested.items,
        ...(requested.billing      ? { billing:      requested.billing      } : {}),
        ...(requested.fulfillments ? { fulfillments: requested.fulfillments } : {}),
        quote: {
          price:   { currency: "INR", value: rupees(total) },
          breakup: [
            { "@ondc/org/title_type": "delivery", title: "Delivery", price: { currency: "INR", value: rupees(deliveryFee) } },
          ],
          ttl: "PT10M",
        },
        payment: {
          ...(requested.payment ?? {}),
          status:                            "NOT-PAID",
          "@ondc/org/buyer_app_finder_fee_type":   "percent",
          "@ondc/org/buyer_app_finder_fee_amount": "3",
          collected_by:                      "BAP",
        },
      };

      const callback: BecknEnvelope<{ order: BecknOrder }> = {
        context: buildCallbackContext({ action: "on_init", inboundContext: context }),
        message: { order },
      };

      return { asyncCallback: callback };
    },
  });
}
