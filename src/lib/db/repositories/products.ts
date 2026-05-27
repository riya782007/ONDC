import { getSupabase } from "@/lib/db/supabase";
import { Errors } from "@/lib/errors";
import type { ProductRow } from "@/lib/db/types";

const TABLE = "products";

export interface ProductInput {
  sku_id: string;
  name: string;
  short_desc?: string | null;
  long_desc?: string | null;
  category_id?: string;
  currency?: string;
  price: number;
  maximum_price?: number | null;
  stock_qty?: number;
  is_available?: boolean;
  image_urls?: string[];
  extracted_via?: "manual" | "vision_ai" | "csv_import" | "pos_sync";
  extraction_metadata?: Record<string, unknown>;
}

export const ProductsRepo = {
  async countByMerchant(merchantId: string): Promise<number> {
    const { count, error } = await getSupabase()
      .from(TABLE)
      .select("id", { count: "exact", head: true })
      .eq("merchant_id", merchantId);
    if (error) throw Errors.internal("db_products_count", error.message);
    return count ?? 0;
  },

  async listAvailableByMerchant(merchantId: string, limit = 200): Promise<ProductRow[]> {
    const { data, error } = await getSupabase()
      .from(TABLE)
      .select("*")
      .eq("merchant_id", merchantId)
      .eq("is_available", true)
      .order("created_at", { ascending: false })
      .limit(limit);
    if (error) throw Errors.internal("db_products_list", error.message);
    return (data ?? []) as ProductRow[];
  },

  async searchByName(merchantId: string, query: string, limit = 50): Promise<ProductRow[]> {
    // ilike + trigram index gives reasonable fuzzy matching on small catalogs.
    const { data, error } = await getSupabase()
      .from(TABLE)
      .select("*")
      .eq("merchant_id", merchantId)
      .eq("is_available", true)
      .ilike("name", `%${query}%`)
      .limit(limit);
    if (error) throw Errors.internal("db_products_search", error.message);
    return (data ?? []) as ProductRow[];
  },

  async getById(id: string): Promise<ProductRow | null> {
    const { data, error } = await getSupabase()
      .from(TABLE)
      .select("*")
      .eq("id", id)
      .maybeSingle<ProductRow>();
    if (error) throw Errors.internal("db_products_get", error.message);
    return data;
  },

  async getBySkuId(merchantId: string, skuId: string): Promise<ProductRow | null> {
    const { data, error } = await getSupabase()
      .from(TABLE)
      .select("*")
      .eq("merchant_id", merchantId)
      .eq("sku_id", skuId)
      .maybeSingle<ProductRow>();
    if (error) throw Errors.internal("db_products_get_sku", error.message);
    return data;
  },

  /**
   * Bulk upsert. Returns the number of rows actually inserted (vs updated) is
   * not surfaced by Supabase JS — we return the full inserted list for the
   * caller to compare against pre-count.
   */
  async upsertMany(merchantId: string, items: ProductInput[]): Promise<ProductRow[]> {
    if (items.length === 0) return [];
    const rows = items.map((p) => ({
      merchant_id:         merchantId,
      sku_id:              p.sku_id,
      name:                p.name,
      short_desc:          p.short_desc ?? null,
      long_desc:           p.long_desc ?? null,
      category_id:         p.category_id ?? "general",
      currency:            p.currency ?? "INR",
      price:               p.price,
      maximum_price:       p.maximum_price ?? null,
      stock_qty:           p.stock_qty ?? 0,
      is_available:        p.is_available ?? true,
      image_urls:          p.image_urls ?? [],
      extracted_via:       p.extracted_via ?? "manual",
      extraction_metadata: p.extraction_metadata ?? {},
    }));

    const { data, error } = await getSupabase()
      .from(TABLE)
      .upsert(rows, { onConflict: "merchant_id,sku_id" })
      .select("*");

    if (error) throw Errors.internal("db_products_upsert", error.message);
    return (data ?? []) as ProductRow[];
  },

  /**
   * Optimistic-concurrency stock decrement.
   *
   * Reads current stock, then conditionally updates only if the row hasn't
   * changed since (matched by both id AND prior stock_qty). Caller should
   * retry on returned `false`. For high contention, replace with a
   * `decrement_stock(p_id, n)` SQL RPC and call via `supabase.rpc()`.
   */
  async tryDecrementStock(productId: string, qty: number): Promise<boolean> {
    if (qty <= 0) return true;
    const current = await this.getById(productId);
    if (!current) return false;
    if (current.stock_qty < qty) return false;

    const { data, error } = await getSupabase()
      .from(TABLE)
      .update({ stock_qty: current.stock_qty - qty })
      .eq("id", productId)
      .eq("stock_qty", current.stock_qty)
      .select("id")
      .maybeSingle();

    if (error) throw Errors.internal("db_products_decrement", error.message);
    return data !== null;
  },
};
