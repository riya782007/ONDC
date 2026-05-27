/**
 * Beckn Protocol v1.2.0 — TypeScript contract definitions.
 *
 * These types codify the wire-level shape of every payload exchanged with the
 * ONDC network. We deliberately use `unknown`/discriminated unions instead of
 * `any` so that callers must narrow values explicitly — this is the contract
 * boundary between our domain and the network.
 *
 * Reference: https://github.com/beckn/protocol-specifications (core v1.2.0)
 */

// -----------------------------------------------------------------------------
// Action set (subset relevant to the Micro-Storefront Enabler)
// -----------------------------------------------------------------------------
export const BECKN_ACTIONS = [
  "search",
  "select",
  "init",
  "confirm",
  "status",
  "update",
  "cancel",
  "track",
  "rating",
  "support",
  "on_search",
  "on_select",
  "on_init",
  "on_confirm",
  "on_status",
  "on_update",
  "on_cancel",
  "on_track",
  "on_rating",
  "on_support",
] as const;

export type BecknAction = (typeof BECKN_ACTIONS)[number];

export type BecknCallbackAction = Extract<BecknAction, `on_${string}`>;
export type BecknRequestAction = Exclude<BecknAction, BecknCallbackAction>;

// -----------------------------------------------------------------------------
// Context — present on EVERY Beckn message
// -----------------------------------------------------------------------------
export interface BecknContext {
  domain: string;
  country: string;
  city: string;
  action: BecknAction;
  core_version: string;
  bap_id: string;
  bap_uri: string;
  bpp_id?: string;
  bpp_uri?: string;
  transaction_id: string;
  message_id: string;
  timestamp: string; // ISO-8601, UTC
  ttl?: string;      // ISO-8601 duration, e.g. "PT30S"
  key?: string;
}

// -----------------------------------------------------------------------------
// Common building blocks
// -----------------------------------------------------------------------------
export interface BecknPrice {
  currency: string;
  value: string;            // fixed-2 string, never a number
  maximum_value?: string;
  estimated_value?: string;
  computed_value?: string;
  listed_value?: string;
  offered_value?: string;
}

export interface BecknDescriptor {
  name: string;
  short_desc?: string;
  long_desc?: string;
  images?: string[];
  symbol?: string;
  code?: string;
}

export interface BecknItem {
  id: string;
  parent_item_id?: string;
  descriptor: BecknDescriptor;
  price: BecknPrice;
  category_id?: string;
  fulfillment_id?: string;
  location_id?: string;
  matched?: boolean;
  recommended?: boolean;
  tags?: Array<{ code?: string; name?: string; value?: string; list?: Array<{ code: string; value: string }> }>;
  quantity?: { available?: { count?: number }; maximum?: { count?: number }; selected?: { count?: number } };
}

export interface BecknProvider {
  id: string;
  descriptor: BecknDescriptor;
  category_id?: string;
  locations?: Array<{ id: string; gps?: string; address?: Record<string, string> }>;
  items?: BecknItem[];
  fulfillments?: Array<{ id: string; type?: string; tracking?: boolean }>;
}

export interface BecknCatalog {
  "bpp/descriptor"?: BecknDescriptor;
  "bpp/providers": BecknProvider[];
  "bpp/categories"?: Array<{ id: string; descriptor: BecknDescriptor }>;
  "bpp/fulfillments"?: Array<{ id: string; type?: string }>;
}

// -----------------------------------------------------------------------------
// Message envelopes per action
// -----------------------------------------------------------------------------
export interface BecknSearchIntent {
  intent: {
    item?: { descriptor?: { name?: string } };
    category?: { id?: string };
    fulfillment?: { type?: string; end?: { location?: { gps?: string; address?: { area_code?: string } } } };
    payment?: { "@ondc/org/buyer_app_finder_fee_type"?: string; "@ondc/org/buyer_app_finder_fee_amount"?: string };
  };
}

export interface BecknSelectMessage {
  order: {
    provider: { id: string; locations?: Array<{ id: string }> };
    items: Array<{ id: string; quantity: { count: number }; location_id?: string }>;
    fulfillments?: Array<{ id?: string; type?: string; end?: { location?: { gps?: string; address?: { area_code?: string } } } }>;
  };
}

export interface BecknQuoteBreakup {
  "@ondc/org/item_id"?: string;
  "@ondc/org/item_quantity"?: { count: number };
  title: string;
  "@ondc/org/title_type": "item" | "delivery" | "packing" | "tax" | "discount" | "misc";
  price: BecknPrice;
}

export interface BecknQuote {
  price: BecknPrice;
  breakup: BecknQuoteBreakup[];
  ttl?: string;
}

export interface BecknOrder {
  id?: string;
  state?: string;
  provider: { id: string; locations?: Array<{ id: string }> };
  items: Array<{ id: string; quantity: { count: number }; fulfillment_id?: string }>;
  billing?: Record<string, unknown>;
  fulfillments?: Array<Record<string, unknown>>;
  quote?: BecknQuote;
  payment?: Record<string, unknown>;
  created_at?: string;
  updated_at?: string;
}

// -----------------------------------------------------------------------------
// Fully-typed envelopes
// -----------------------------------------------------------------------------
export interface BecknEnvelope<TMessage> {
  context: BecknContext;
  message: TMessage;
  error?: BecknError;
}

export interface BecknError {
  type: string;
  code: string;
  path?: string;
  message?: string;
}

export type SearchEnvelope    = BecknEnvelope<BecknSearchIntent>;
export type OnSearchEnvelope  = BecknEnvelope<{ catalog: BecknCatalog }>;
export type SelectEnvelope    = BecknEnvelope<BecknSelectMessage>;
export type OnSelectEnvelope  = BecknEnvelope<{ order: BecknOrder }>;
export type InitEnvelope      = BecknEnvelope<{ order: BecknOrder }>;
export type OnInitEnvelope    = BecknEnvelope<{ order: BecknOrder }>;
export type ConfirmEnvelope   = BecknEnvelope<{ order: BecknOrder }>;
export type OnConfirmEnvelope = BecknEnvelope<{ order: BecknOrder }>;

// -----------------------------------------------------------------------------
// Standard ACK/NACK response that every Beckn endpoint returns synchronously
// to acknowledge receipt before processing asynchronously.
// -----------------------------------------------------------------------------
export interface BecknAck {
  message: { ack: { status: "ACK" | "NACK" } };
  error?: BecknError;
}

export const ACK: BecknAck = { message: { ack: { status: "ACK" } } };

export function NACK(error: BecknError): BecknAck {
  return { message: { ack: { status: "NACK" } }, error };
}
