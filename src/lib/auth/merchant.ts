/**
 * Merchant API-key authentication for the merchant-facing BFF endpoints.
 *
 * The mobile app sends `Authorization: Bearer <api_key>`. We compute SHA-256
 * of the raw key and look it up by `api_key_hash`. Hash comparison is constant-
 * time at the DB layer (column equality on a hashed value), and we never log
 * the raw key.
 */

import { createHash, timingSafeEqual } from "crypto";
import type { NextRequest } from "next/server";
import { Errors } from "@/lib/errors";
import { MerchantsRepo } from "@/lib/db/repositories/merchants";
import type { MerchantRow } from "@/lib/db/types";

export function hashApiKey(rawKey: string): string {
  return createHash("sha256").update(rawKey, "utf8").digest("hex");
}

function extractBearer(req: NextRequest): string {
  const header = req.headers.get("authorization") ?? "";
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  if (!match || !match[1]) {
    throw Errors.auth("missing_bearer", "Authorization: Bearer <api_key> required");
  }
  return match[1];
}

export async function authenticateMerchant(req: NextRequest): Promise<MerchantRow> {
  const rawKey = extractBearer(req);
  const hash = hashApiKey(rawKey);
  const merchant = await MerchantsRepo.getByApiKeyHash(hash);
  if (!merchant) {
    throw Errors.auth("invalid_api_key", "Unknown or inactive merchant API key");
  }
  // Defensive: paranoid timing-safe re-check vs. a placeholder. Doesn't add
  // crypto strength here (lookup is by hash) but keeps code shape consistent
  // with future migrations to per-merchant secret rotation.
  const expected = Buffer.from(merchant.api_key_hash);
  const got      = Buffer.from(hash);
  if (expected.length !== got.length || !timingSafeEqual(expected, got)) {
    throw Errors.auth("invalid_api_key", "API key mismatch");
  }
  return merchant;
}
