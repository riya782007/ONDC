import { getSupabase } from "@/lib/db/supabase";
import { Errors } from "@/lib/errors";
import type { FulfillmentState, OrderRow, PaymentStatus } from "@/lib/db/types";

export interface CreateOrderInput {
  order_id: string;
  transaction_id: string;
  merchant_id: string;
  currency: string;
  total_value: number;
  items_snapshot: unknown;
  buyer_name?: string | null;
  buyer_phone?: string | null;
  delivery_address?: unknown;
  payment_collected_by?: "BAP" | "BPP" | null;
}

export const OrdersRepo = {
  async create(input: CreateOrderInput): Promise<OrderRow> {
    const { data, error } = await getSupabase()
      .from("orders")
      .insert({
        order_id:             input.order_id,
        transaction_id:       input.transaction_id,
        merchant_id:          input.merchant_id,
        currency:             input.currency,
        total_value:          input.total_value,
        items_snapshot:       input.items_snapshot,
        buyer_name:           input.buyer_name ?? null,
        buyer_phone:          input.buyer_phone ?? null,
        delivery_address:     input.delivery_address ?? null,
        payment_collected_by: input.payment_collected_by ?? "BAP",
        fulfillment_state:    "created",
        payment_status:       "pending",
        fulfillment_history:  [],
      })
      .select("*")
      .single<OrderRow>();

    if (error || !data) {
      throw Errors.internal("db_orders_create", error?.message ?? "no row returned");
    }
    return data;
  },

  async getByOrderId(orderId: string): Promise<OrderRow | null> {
    const { data, error } = await getSupabase()
      .from("orders")
      .select("*")
      .eq("order_id", orderId)
      .maybeSingle<OrderRow>();
    if (error) throw Errors.internal("db_orders_get", error.message);
    return data;
  },

  async updateFulfillmentState(orderId: string, state: FulfillmentState, note?: string): Promise<OrderRow> {
    const existing = await this.getByOrderId(orderId);
    if (!existing) throw Errors.notFound("order_not_found", `Unknown order ${orderId}`);

    const history = Array.isArray(existing.fulfillment_history) ? existing.fulfillment_history : [];
    const nextHistory = [
      ...history,
      { state, note: note ?? null, at: new Date().toISOString() },
    ];

    const update: Record<string, unknown> = {
      fulfillment_state:   state,
      fulfillment_history: nextHistory,
    };
    if (state === "delivered") update["delivered_at"] = new Date().toISOString();
    if (state === "cancelled") update["cancelled_at"] = new Date().toISOString();

    const { data, error } = await getSupabase()
      .from("orders")
      .update(update)
      .eq("order_id", orderId)
      .select("*")
      .single<OrderRow>();

    if (error || !data) {
      throw Errors.internal("db_orders_update_state", error?.message ?? "no row returned");
    }
    return data;
  },

  async updatePaymentStatus(orderId: string, status: PaymentStatus): Promise<OrderRow> {
    const { data, error } = await getSupabase()
      .from("orders")
      .update({ payment_status: status })
      .eq("order_id", orderId)
      .select("*")
      .single<OrderRow>();

    if (error || !data) {
      throw Errors.internal("db_orders_update_payment", error?.message ?? "no row returned");
    }
    return data;
  },
};
