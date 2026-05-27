/**
 * Strict TypeScript shapes for our Supabase tables.
 * Mirrors db/schema.sql 1:1 (column names + nullability).
 */

export type SubscriptionTier   = "free" | "pro" | "enterprise";
export type SubscriptionStatus = "inactive" | "active" | "past_due" | "cancelled";

export interface MerchantRow {
  id: string;
  provider_id: string;
  store_name: string;
  store_image_url: string | null;
  short_description: string | null;
  domain: string;
  city_code: string;
  country_code: string;
  owner_name: string;
  contact_email: string;
  contact_phone: string;
  api_key_hash: string;
  subscription_tier: SubscriptionTier;
  subscription_status: SubscriptionStatus;
  razorpay_customer_id: string | null;
  razorpay_subscription_id: string | null;
  subscription_started_at: string | null;
  subscription_renews_at: string | null;
  is_active: boolean;
  created_at: string;
  updated_at: string;
}

export interface ProductRow {
  id: string;
  merchant_id: string;
  sku_id: string;
  name: string;
  short_desc: string | null;
  long_desc: string | null;
  category_id: string;
  currency: string;
  price: string;             // numeric returns as string from supabase-js
  maximum_price: string | null;
  stock_qty: number;
  is_available: boolean;
  image_urls: string[];
  extracted_via: "manual" | "vision_ai" | "csv_import" | "pos_sync" | null;
  extraction_metadata: Record<string, unknown>;
  created_at: string;
  updated_at: string;
}

export type TransactionPhase =
  | "search" | "select" | "init" | "confirm"
  | "status" | "update" | "cancel"
  | "completed" | "failed";

export type TransactionStatus = "in_progress" | "awaiting_callback" | "completed" | "failed" | "expired";

export interface TransactionRow {
  transaction_id: string;
  merchant_id: string | null;
  bap_id: string;
  bap_uri: string;
  current_phase: TransactionPhase;
  last_message_id: string | null;
  domain: string;
  city_code: string;
  country_code: string;
  last_request_body: unknown;
  last_callback_body: unknown;
  status: TransactionStatus;
  failure_reason: string | null;
  created_at: string;
  updated_at: string;
  expires_at: string | null;
}

export interface TransactionMessageRow {
  id: string;
  transaction_id: string;
  message_id: string;
  action: string;
  direction: "outbound" | "inbound";
  verified_sender: string | null;
  payload: unknown;
  http_status: number | null;
  error_text: string | null;
  created_at: string;
}

export type FulfillmentState =
  | "created" | "accepted" | "packed" | "agent_assigned"
  | "out_for_delivery" | "delivered" | "cancelled" | "returned" | "failed";

export type PaymentStatus = "pending" | "paid" | "failed" | "refunded";

export interface OrderRow {
  id: string;
  order_id: string;
  transaction_id: string;
  merchant_id: string;
  currency: string;
  total_value: string;
  items_snapshot: unknown;
  buyer_name: string | null;
  buyer_phone: string | null;
  delivery_address: unknown;
  fulfillment_state: FulfillmentState;
  fulfillment_history: unknown;
  payment_status: PaymentStatus;
  payment_collected_by: "BAP" | "BPP" | null;
  created_at: string;
  updated_at: string;
  delivered_at: string | null;
  cancelled_at: string | null;
}

export interface ProcessedMessageRow {
  message_id: string;
  action: string;
  body_hash: string;
  http_status: number;
  response: unknown;
  processed_at: string;
}

export interface BillingEventRow {
  id: string;
  merchant_id: string | null;
  event_type: string;
  razorpay_event_id: string | null;
  payload: unknown;
  signature_valid: boolean;
  created_at: string;
}
