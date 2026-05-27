/**
 * BPP /confirm handler — emits /on_confirm callback.
 *
 * The pivotal SAGA step: this is where we DO commit. Steps:
 *   1. Validate provider + items.
 *   2. Decrement stock (optimistic concurrency; if any item is out, NACK).
 *   3. Persist `orders` row with frozen items_snapshot.
 *   4. Mark transaction phase = confirm.
 *   5. Build /on_confirm envelope with order_id + state="Created".
 */

import { NextRequest } from "next/server";
import { v4 as uuidv4 } from "uuid";
import { runWebhookPipeline } from "@/lib/webhook/handler";
import { buildCallbackContext } from "@/lib/beckn/context";
import { MerchantsRepo } from "@/lib/db/repositories/merchants";
import { ProductsRepo } from "@/lib/db/repositories/products";
import { OrdersRepo } from "@/lib/db/repositories/orders";
import { TransactionsRepo } from "@/lib/db/repositories/transactions";
import { Errors } from "@/lib/errors";
import { createLogger } from "@/lib/logger";
import type { BecknEnvelope, BecknOrder } from "@/lib/beckn/types";

const logger = createLogger("route:on_confirm");

export const runtime = "nodejs";

function rupees(n: number): string {
  return n.toFixed(2);
}

export async function POST(request: NextRequest): Promise<Response> {
  return runWebhookPipeline<{ order: BecknOrder }, { order: BecknOrder }>(request, {
    phaseLabel:     "confirm",
    expectedAction: "on_confirm",
    handler: async ({ context, parsedBody }) => {
      const requested = parsedBody.order;
      const merchant = await MerchantsRepo.getByProviderId(requested.provider.id);
      if (!merchant) {
        throw Errors.notFound("provider_not_found", `Unknown provider ${requested.provider.id}`);
      }

      // Resolve items + tentatively decrement stock with optimistic concurrency.
      // If ANY decrement fails, we abort and unwind the successful ones.
      const decrementedItems: Array<{ productId: string; qty: number }> = [];
      const itemsSnapshot: Array<{
        sku_id: string; name: string; quantity: number; unit_price: string;
      }> = [];
      let total = 0;

      try {
        for (const item of requested.items) {
          const product = await ProductsRepo.getBySkuId(merchant.id, item.id);
          if (!product) throw Errors.notFound("item_not_found", `Unknown item ${item.id}`);

          const qty = item.quantity?.count ?? 0;
          if (qty <= 0) {
            throw Errors.validation("invalid_quantity", `Item ${item.id} has non-positive quantity`);
          }

          const ok = await ProductsRepo.tryDecrementStock(product.id, qty);
          if (!ok) {
            throw Errors.conflict(
              "insufficient_stock",
              `Item ${product.sku_id} has insufficient stock`,
            );
          }
          decrementedItems.push({ productId: product.id, qty });

          const lineTotal = Number(product.price) * qty;
          total += lineTotal;
          itemsSnapshot.push({
            sku_id:     product.sku_id,
            name:       product.name,
            quantity:   qty,
            unit_price: rupees(Number(product.price)),
          });
        }
      } catch (err) {
        // Best-effort rollback of any decrements already applied.
        // (Stock restores are idempotent; if a restore fails we just log it.)
        for (const dec of decrementedItems) {
          try {
            // Increment by reading and bumping stock.
            const p = await ProductsRepo.getById(dec.productId);
            if (!p) continue;
            const { getSupabase } = await import("@/lib/db/supabase");
            await getSupabase()
              .from("products")
              .update({ stock_qty: p.stock_qty + dec.qty })
              .eq("id", dec.productId);
          } catch (rollbackErr) {
            logger.error("stock_rollback_failed", {
              product_id: dec.productId,
              qty: dec.qty,
              error: rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr),
            });
          }
        }
        throw err;
      }

      const deliveryFee = 30.0;
      total += deliveryFee;

      const orderId = `ORD-${uuidv4()}`;
      const buyerName  = (requested.billing as { name?: string } | undefined)?.name ?? null;
      const buyerPhone = (requested.billing as { phone?: string } | undefined)?.phone ?? null;
      const deliveryAddress = (requested.fulfillments?.[0] as { end?: { location?: unknown } } | undefined)?.end?.location ?? null;

      await OrdersRepo.create({
        order_id:             orderId,
        transaction_id:       context.transaction_id,
        merchant_id:          merchant.id,
        currency:             "INR",
        total_value:          total,
        items_snapshot:       itemsSnapshot,
        buyer_name:           buyerName,
        buyer_phone:          buyerPhone,
        delivery_address:     deliveryAddress,
        payment_collected_by: "BAP",
      });

      await TransactionsRepo.upsertFromContext({
        context,
        merchantId: merchant.id,
        phase:      "confirm",
        status:     "completed",
      });

      const order: BecknOrder = {
        id:       orderId,
        state:    "Created",
        provider: requested.provider,
        items:    requested.items,
        ...(requested.billing      ? { billing:      requested.billing      } : {}),
        ...(requested.fulfillments ? { fulfillments: requested.fulfillments } : {}),
        quote: {
          price: { currency: "INR", value: rupees(total) },
          breakup: [
            { "@ondc/org/title_type": "delivery", title: "Delivery", price: { currency: "INR", value: rupees(deliveryFee) } },
          ],
        },
        payment:    requested.payment ?? {},
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      };

      const callback: BecknEnvelope<{ order: BecknOrder }> = {
        context: buildCallbackContext({ action: "on_confirm", inboundContext: context }),
        message: { order },
      };

      return { asyncCallback: callback };
    },
  });
}
