/**
 * BPP /select handler — emits /on_select callback.
 *
 * Validates the requested cart against live inventory, computes a price
 * breakup, and returns a Beckn quote. If anything is unavailable, we still
 * ACK and return a quote with `quantity.available.count = 0` for the
 * affected items per Beckn convention.
 */

import { NextRequest } from "next/server";
import { runWebhookPipeline } from "@/lib/webhook/handler";
import { buildCallbackContext } from "@/lib/beckn/context";
import { MerchantsRepo } from "@/lib/db/repositories/merchants";
import { ProductsRepo } from "@/lib/db/repositories/products";
import { Errors } from "@/lib/errors";
import type {
  BecknEnvelope,
  BecknOrder,
  BecknQuote,
  BecknQuoteBreakup,
  BecknSelectMessage,
} from "@/lib/beckn/types";

export const runtime = "nodejs";

function rupees(n: number): string {
  return n.toFixed(2);
}

export async function POST(request: NextRequest): Promise<Response> {
  return runWebhookPipeline<BecknSelectMessage, { order: BecknOrder }>(request, {
    phaseLabel:     "select",
    expectedAction: "on_select",
    handler: async ({ context, parsedBody }) => {
      const orderRequest = parsedBody.order;
      const merchant = await MerchantsRepo.getByProviderId(orderRequest.provider.id);
      if (!merchant) {
        throw Errors.notFound("provider_not_found", `Unknown provider ${orderRequest.provider.id}`);
      }

      const breakup: BecknQuoteBreakup[] = [];
      let runningTotal = 0;

      const itemsResolved: BecknOrder["items"] = [];
      for (const requestedItem of orderRequest.items) {
        const product = await ProductsRepo.getBySkuId(merchant.id, requestedItem.id);
        if (!product) {
          throw Errors.notFound("item_not_found", `Unknown item ${requestedItem.id}`);
        }

        const requestedQty = requestedItem.quantity?.count ?? 0;
        const availableQty = Math.min(requestedQty, product.stock_qty);
        const lineTotal    = Number(product.price) * availableQty;
        runningTotal += lineTotal;

        breakup.push({
          "@ondc/org/item_id":       product.sku_id,
          "@ondc/org/item_quantity": { count: availableQty },
          "@ondc/org/title_type":    "item",
          title:                     product.name,
          price: {
            currency: product.currency,
            value:    rupees(lineTotal),
          },
        });

        itemsResolved.push({
          id:       product.sku_id,
          quantity: { count: availableQty },
        });
      }

      // Fixed delivery placeholder — replace with live logistics quote later.
      const deliveryFee = 30.0;
      runningTotal += deliveryFee;
      breakup.push({
        "@ondc/org/title_type": "delivery",
        title:                  "Delivery",
        price: { currency: merchant.country_code === "IND" ? "INR" : "INR", value: rupees(deliveryFee) },
      });

      const quote: BecknQuote = {
        price:   { currency: "INR", value: rupees(runningTotal) },
        breakup,
        ttl:     "PT15M",
      };

      const callback: BecknEnvelope<{ order: BecknOrder }> = {
        context: buildCallbackContext({ action: "on_select", inboundContext: context }),
        message: {
          order: {
            provider: orderRequest.provider,
            items:    itemsResolved,
            quote,
          },
        },
      };

      return { asyncCallback: callback };
    },
  });
}
