/**
 * POST /api/products/sync
 *
 * Merchant-app endpoint that ingests an AI-extracted product list (typically
 * the output of a vision model run on a shelf photo) and upserts it into our
 * catalog. Subject to the freemium guardrail: free-tier merchants are blocked
 * once their cumulative product count would exceed FREEMIUM_PRODUCT_LIMIT.
 *
 * Request:
 *   Authorization: Bearer <merchant_api_key>
 *   Content-Type:  application/json
 *   Body: { products: ProductInput[], extracted_via?: string }
 *
 * Response (success):  200 { ok: true, data: { synced, decision } }
 * Response (gated):    402 { ok: false, error: { code: "freemium_product_limit_reached", details: {...} } }
 */

import { NextRequest } from "next/server";
import { z } from "zod";
import { authenticateMerchant } from "@/lib/auth/merchant";
import { enforceSyncGuardrail } from "@/lib/freemium/guardrail";
import { ProductsRepo, type ProductInput } from "@/lib/db/repositories/products";
import { handleRouteError, ok } from "@/lib/http/respond";

export const runtime = "nodejs";

const productInputSchema = z.object({
  sku_id:        z.string().min(1).max(128),
  name:          z.string().min(1).max(256),
  short_desc:    z.string().max(512).optional(),
  long_desc:     z.string().max(4096).optional(),
  category_id:   z.string().min(1).max(128).optional(),
  currency:      z.string().min(3).max(8).optional(),
  price:         z.number().nonnegative().finite(),
  maximum_price: z.number().nonnegative().finite().optional(),
  stock_qty:     z.number().int().min(0).optional(),
  is_available:  z.boolean().optional(),
  image_urls:    z.array(z.string().url()).max(8).optional(),
  extraction_metadata: z.record(z.unknown()).optional(),
});

const requestSchema = z.object({
  products:      z.array(productInputSchema).min(1).max(500),
  extracted_via: z.enum(["manual", "vision_ai", "csv_import", "pos_sync"]).optional(),
});

export async function POST(request: NextRequest): Promise<Response> {
  try {
    const merchant = await authenticateMerchant(request);

    const json = (await request.json()) as unknown;
    const parsed = requestSchema.parse(json);

    const decision = await enforceSyncGuardrail({
      merchant,
      incomingSkus: parsed.products.map((p) => p.sku_id),
    });

    const inputs: ProductInput[] = parsed.products.map((p) => ({
      sku_id:        p.sku_id,
      name:          p.name,
      ...(p.short_desc    !== undefined ? { short_desc:    p.short_desc    } : {}),
      ...(p.long_desc     !== undefined ? { long_desc:     p.long_desc     } : {}),
      ...(p.category_id   !== undefined ? { category_id:   p.category_id   } : {}),
      ...(p.currency      !== undefined ? { currency:      p.currency      } : {}),
      price:         p.price,
      ...(p.maximum_price !== undefined ? { maximum_price: p.maximum_price } : {}),
      ...(p.stock_qty     !== undefined ? { stock_qty:     p.stock_qty     } : {}),
      ...(p.is_available  !== undefined ? { is_available:  p.is_available  } : {}),
      ...(p.image_urls    !== undefined ? { image_urls:    p.image_urls    } : {}),
      extracted_via:       parsed.extracted_via ?? "manual",
      ...(p.extraction_metadata !== undefined ? { extraction_metadata: p.extraction_metadata } : {}),
    }));

    const upserted = await ProductsRepo.upsertMany(merchant.id, inputs);

    return ok({
      synced:   upserted.length,
      decision: {
        current_count:   decision.current_count,
        projected_count: decision.projected_count,
        limit:           decision.limit,
        is_paid:         decision.is_paid,
      },
    });
  } catch (err) {
    return handleRouteError(err, "products:sync");
  }
}
