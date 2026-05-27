import { getSupabase } from "@/lib/db/supabase";
import { Errors } from "@/lib/errors";
import type {
  MerchantRow,
  SubscriptionStatus,
  SubscriptionTier,
} from "@/lib/db/types";

const TABLE = "merchants";

export const MerchantsRepo = {
  async getById(id: string): Promise<MerchantRow | null> {
    const { data, error } = await getSupabase()
      .from(TABLE)
      .select("*")
      .eq("id", id)
      .maybeSingle<MerchantRow>();
    if (error) throw Errors.internal("db_merchants_get", error.message);
    return data;
  },

  async getByProviderId(providerId: string): Promise<MerchantRow | null> {
    const { data, error } = await getSupabase()
      .from(TABLE)
      .select("*")
      .eq("provider_id", providerId)
      .maybeSingle<MerchantRow>();
    if (error) throw Errors.internal("db_merchants_get_provider", error.message);
    return data;
  },

  async getByApiKeyHash(apiKeyHash: string): Promise<MerchantRow | null> {
    const { data, error } = await getSupabase()
      .from(TABLE)
      .select("*")
      .eq("api_key_hash", apiKeyHash)
      .eq("is_active", true)
      .maybeSingle<MerchantRow>();
    if (error) throw Errors.internal("db_merchants_get_apikey", error.message);
    return data;
  },

  async updateSubscription(
    merchantId: string,
    patch: {
      tier?: SubscriptionTier;
      status?: SubscriptionStatus;
      razorpayCustomerId?: string;
      razorpaySubscriptionId?: string;
      startedAt?: string | null;
      renewsAt?: string | null;
    },
  ): Promise<MerchantRow> {
    const update: Record<string, unknown> = {};
    if (patch.tier   !== undefined) update["subscription_tier"]        = patch.tier;
    if (patch.status !== undefined) update["subscription_status"]      = patch.status;
    if (patch.razorpayCustomerId !== undefined) update["razorpay_customer_id"] = patch.razorpayCustomerId;
    if (patch.razorpaySubscriptionId !== undefined) update["razorpay_subscription_id"] = patch.razorpaySubscriptionId;
    if (patch.startedAt !== undefined) update["subscription_started_at"] = patch.startedAt;
    if (patch.renewsAt  !== undefined) update["subscription_renews_at"]  = patch.renewsAt;

    const { data, error } = await getSupabase()
      .from(TABLE)
      .update(update)
      .eq("id", merchantId)
      .select("*")
      .single<MerchantRow>();

    if (error || !data) {
      throw Errors.internal("db_merchants_update_sub", error?.message ?? "update returned no row");
    }
    return data;
  },

  /** True if the merchant has an active paid tier. */
  isPaid(merchant: MerchantRow): boolean {
    return merchant.subscription_status === "active" && merchant.subscription_tier !== "free";
  },
};
