/**
 * Freemium guardrail for merchant product sync.
 *
 * Free tier: capped at FREEMIUM_PRODUCT_LIMIT (default 20) total products.
 * Paid tiers (`pro`, `enterprise` with `subscription_status = active`):
 * unlimited.
 *
 * The check considers the *resulting* product count after the proposed sync,
 * counting only NEW SKUs (existing SKUs being updated don't count toward the
 * cap, since upserts replace rather than add).
 */

import { Errors } from "@/lib/errors";
import { MerchantsRepo } from "@/lib/db/repositories/merchants";
import { ProductsRepo } from "@/lib/db/repositories/products";
import type { MerchantRow } from "@/lib/db/types";

export const DEFAULT_LIMIT = 20;

function configuredLimit(): number {
  const raw = Number.parseInt(process.env["FREEMIUM_PRODUCT_LIMIT"] ?? "", 10);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_LIMIT;
}

export interface GuardrailDecision {
  allowed: boolean;
  reason?: string;
  current_count: number;
  projected_count: number;
  limit: number;
  is_paid: boolean;
}

/**
 * Evaluate whether a sync of `incomingSkus` would breach the cap. Returns a
 * structured decision; throws only on infrastructure errors.
 */
export async function evaluateSyncGuardrail(args: {
  merchant: MerchantRow;
  incomingSkus: string[];
}): Promise<GuardrailDecision> {
  const isPaid = MerchantsRepo.isPaid(args.merchant);
  const limit  = configuredLimit();
  const currentCount = await ProductsRepo.countByMerchant(args.merchant.id);

  // For paid merchants we still report numbers so dashboards can show usage.
  if (isPaid) {
    return {
      allowed:        true,
      current_count:  currentCount,
      projected_count: Math.max(currentCount, args.incomingSkus.length),
      limit,
      is_paid:        true,
    };
  }

  // Free tier: count distinct SKUs that would result.
  const incomingDistinct = new Set(args.incomingSkus);
  let novelSkus = 0;
  for (const sku of incomingDistinct) {
    // eslint-disable-next-line no-await-in-loop
    const existing = await ProductsRepo.getBySkuId(args.merchant.id, sku);
    if (!existing) novelSkus += 1;
  }

  const projectedCount = currentCount + novelSkus;

  if (projectedCount > limit) {
    return {
      allowed:         false,
      reason:          `Free tier is capped at ${limit} products. Projected total ${projectedCount} would exceed the cap.`,
      current_count:   currentCount,
      projected_count: projectedCount,
      limit,
      is_paid:         false,
    };
  }

  return {
    allowed:         true,
    current_count:   currentCount,
    projected_count: projectedCount,
    limit,
    is_paid:         false,
  };
}

/**
 * Throw a 402 AppError when the guardrail rejects the sync. Use this as the
 * common entry point inside route handlers.
 */
export async function enforceSyncGuardrail(args: {
  merchant: MerchantRow;
  incomingSkus: string[];
}): Promise<GuardrailDecision> {
  const decision = await evaluateSyncGuardrail(args);
  if (!decision.allowed) {
    throw Errors.freemiumLimit(decision.reason ?? "Free tier limit reached", {
      current_count:   decision.current_count,
      projected_count: decision.projected_count,
      limit:           decision.limit,
      upgrade_endpoint: "/api/billing/create-subscription",
    });
  }
  return decision;
}
