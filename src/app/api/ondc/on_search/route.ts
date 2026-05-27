/**
 * BPP /search handler — emits /on_search callback.
 *
 * Convention note: the route is named `on_search` per spec, but it accepts
 * both `context.action="search"` (BAP→BPP request) and `context.action="on_search"`
 * (some gateways forward by callback name). Either way, the handler:
 *
 *   1. Parses the search intent.
 *   2. Resolves matching merchants/products from our catalog.
 *   3. Synchronously ACKs the gateway.
 *   4. Asynchronously dispatches an /on_search envelope to bap_uri.
 */

import { NextRequest } from "next/server";
import { runWebhookPipeline } from "@/lib/webhook/handler";
import { buildCallbackContext } from "@/lib/beckn/context";
import { MerchantsRepo } from "@/lib/db/repositories/merchants";
import { ProductsRepo } from "@/lib/db/repositories/products";
import type {
  BecknCatalog,
  BecknEnvelope,
  BecknSearchIntent,
  BecknProvider,
  BecknItem,
} from "@/lib/beckn/types";
import type { ProductRow } from "@/lib/db/types";

export const runtime = "nodejs"; // crypto + supabase need Node runtime

function priceFromProduct(p: ProductRow): BecknItem["price"] {
  return {
    currency:       p.currency,
    value:          p.price,
    ...(p.maximum_price ? { maximum_value: p.maximum_price } : {}),
  };
}

function productToItem(p: ProductRow): BecknItem {
  return {
    id:          p.sku_id,
    descriptor:  {
      name:       p.name,
      ...(p.short_desc ? { short_desc: p.short_desc } : {}),
      ...(p.long_desc  ? { long_desc:  p.long_desc  } : {}),
      images:     p.image_urls,
    },
    price:       priceFromProduct(p),
    category_id: p.category_id,
    matched:     true,
    quantity:    { available: { count: p.stock_qty } },
  };
}

export async function POST(request: NextRequest): Promise<Response> {
  return runWebhookPipeline<BecknSearchIntent, { catalog: BecknCatalog }>(request, {
    phaseLabel:     "search",
    expectedAction: "on_search",
    handler: async ({ context, parsedBody }) => {
      const intent = parsedBody.intent;
      const queryName = intent?.item?.descriptor?.name?.trim();
      const categoryId = intent?.category?.id?.trim();

      // Pull catalog. For an unscoped intent we'd fan out across active
      // merchants; the storefront app is single-merchant per query, so we
      // shortlist the top N active merchants and let the BAP filter.
      const providers: BecknProvider[] = [];

      // For the MVP we surface ALL active merchants matching the intent.
      // Replace with a geo+ranking query before going to public production.
      const merchantSample = await listActiveMerchants(20);

      for (const merchant of merchantSample) {
        const products = queryName
          ? await ProductsRepo.searchByName(merchant.id, queryName, 50)
          : await ProductsRepo.listAvailableByMerchant(merchant.id, 50);

        const filtered = categoryId
          ? products.filter((p) => p.category_id === categoryId)
          : products;

        if (filtered.length === 0) continue;

        providers.push({
          id:          merchant.provider_id,
          descriptor:  {
            name:    merchant.store_name,
            ...(merchant.short_description ? { short_desc: merchant.short_description } : {}),
            images:  merchant.store_image_url ? [merchant.store_image_url] : [],
          },
          locations:  [{ id: `${merchant.provider_id}#L1` }],
          items:      filtered.map(productToItem),
        });
      }

      const catalog: BecknCatalog = {
        "bpp/descriptor": { name: "ONDC Micro-Storefront Network" },
        "bpp/providers":  providers,
      };

      const callback: BecknEnvelope<{ catalog: BecknCatalog }> = {
        context: buildCallbackContext({ action: "on_search", inboundContext: context }),
        message: { catalog },
      };

      return { asyncCallback: callback };
    },
  });
}

/**
 * Lightweight helper that lives next to the handler — small enough not to
 * deserve its own repo method.
 */
async function listActiveMerchants(limit: number) {
  const { getSupabase } = await import("@/lib/db/supabase");
  const { data, error } = await getSupabase()
    .from("merchants")
    .select("id, provider_id, store_name, short_description, store_image_url")
    .eq("is_active", true)
    .limit(limit);
  if (error) throw error;
  type MerchantSummary = {
    id: string;
    provider_id: string;
    store_name: string;
    short_description: string | null;
    store_image_url: string | null;
  };
  return (data ?? []) as MerchantSummary[];
}

void MerchantsRepo; // ensures the symbol is referenced if tree-shaking is aggressive
