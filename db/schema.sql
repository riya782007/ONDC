-- =============================================================================
-- ONDC Micro-Storefront Enabler — PostgreSQL / Supabase schema
-- Beckn Protocol v1.2.0 transactional state model
-- =============================================================================
-- Design principles:
--   * Stateless backend handlers; ALL correlation state lives here.
--   * Asynchronous request -> callback pairs are tracked via (transaction_id,
--     message_id, action) tuples so an /on_<action> webhook can be matched
--     back to its originating request.
--   * Strict idempotency on incoming network callbacks via processed_messages.
--   * No PII in logs — sensitive data lives only in `merchants.contact_*`.
--   * UUIDs everywhere to avoid hot index pages and predictable IDs.
--   * JSONB for raw Beckn payloads → schema evolves with ONDC core_version.
-- =============================================================================

-- Required extensions ---------------------------------------------------------
create extension if not exists "pgcrypto";    -- gen_random_uuid()
create extension if not exists "citext";      -- case-insensitive text (emails)

-- =============================================================================
-- MERCHANTS
-- =============================================================================
-- A merchant is a tenant of our TSP. Each merchant maps 1:1 to a Beckn provider
-- exposed inside our BPP catalog. `subscription_tier` gates the freemium guard.
-- =============================================================================
create table if not exists public.merchants (
  id                       uuid primary key default gen_random_uuid(),
  -- Beckn provider identity (used inside bpp/providers[].id)
  provider_id              text        not null unique,
  store_name               text        not null,
  store_image_url          text,
  short_description        text,
  -- Geo / catalog routing keys
  domain                   text        not null default 'nic2004:52110',
  city_code                text        not null default 'std:011',
  country_code             text        not null default 'IND',
  -- Owner contact
  owner_name               text        not null,
  contact_email            citext      not null,
  contact_phone            text        not null,
  -- Auth: opaque API token for the merchant's mobile app to call our BFF.
  api_key_hash             text        not null,
  -- Freemium / monetization
  subscription_tier        text        not null default 'free'
    check (subscription_tier in ('free', 'pro', 'enterprise')),
  subscription_status      text        not null default 'inactive'
    check (subscription_status in ('inactive', 'active', 'past_due', 'cancelled')),
  razorpay_customer_id     text,
  razorpay_subscription_id text,
  subscription_started_at  timestamptz,
  subscription_renews_at   timestamptz,
  -- Operational flags
  is_active                boolean     not null default true,
  created_at               timestamptz not null default now(),
  updated_at               timestamptz not null default now()
);

create index if not exists idx_merchants_provider_id on public.merchants (provider_id);
create index if not exists idx_merchants_active      on public.merchants (is_active) where is_active;

-- =============================================================================
-- PRODUCTS
-- =============================================================================
-- AI-extracted SKU rows. Each product belongs to exactly one merchant and is
-- materialized into Beckn item descriptors at /on_search time.
-- =============================================================================
create table if not exists public.products (
  id                  uuid primary key default gen_random_uuid(),
  merchant_id         uuid        not null references public.merchants(id) on delete cascade,
  -- Stable Beckn item id (used inside catalog.items[].id)
  sku_id              text        not null,
  name                text        not null,
  short_desc          text,
  long_desc           text,
  category_id         text        not null default 'general',
  -- Pricing — stored as numeric to preserve precision; serialized as fixed-2 string in Beckn
  currency            text        not null default 'INR',
  price               numeric(12,2) not null check (price >= 0),
  maximum_price       numeric(12,2) check (maximum_price is null or maximum_price >= price),
  -- Inventory
  stock_qty           integer     not null default 0 check (stock_qty >= 0),
  is_available        boolean     not null default true,
  -- Media
  image_urls          text[]      not null default '{}',
  -- AI extraction provenance — used for trust/debug, not for serving Beckn payloads.
  extracted_via       text        check (extracted_via in ('manual', 'vision_ai', 'csv_import', 'pos_sync')),
  extraction_metadata jsonb       not null default '{}'::jsonb,
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now(),
  unique (merchant_id, sku_id)
);

create index if not exists idx_products_merchant     on public.products (merchant_id);
create index if not exists idx_products_category     on public.products (category_id);
create index if not exists idx_products_available    on public.products (merchant_id, is_available);
create index if not exists idx_products_name_trgm    on public.products using gin (name gin_trgm_ops);
-- enable pg_trgm only if available (Supabase has it pre-installed)
create extension if not exists pg_trgm;

-- =============================================================================
-- TRANSACTIONS
-- =============================================================================
-- A Beckn transaction is the umbrella of a single buyer journey
-- (search -> select -> init -> confirm). transaction_id is preserved across all
-- request/callback pairs. Each row tracks the latest known phase.
-- =============================================================================
create table if not exists public.transactions (
  -- Beckn transaction_id (UUIDv4 generated by the BAP). Primary key.
  transaction_id     uuid        primary key,
  merchant_id        uuid        references public.merchants(id) on delete set null,
  -- Counterparty BAP identity
  bap_id             text        not null,
  bap_uri            text        not null,
  -- Latest phase + per-phase last message_id for fast correlation
  current_phase      text        not null default 'search'
    check (current_phase in ('search', 'select', 'init', 'confirm', 'status', 'update', 'cancel', 'completed', 'failed')),
  last_message_id    uuid,
  -- Beckn context lineage
  domain             text        not null,
  city_code          text        not null,
  country_code       text        not null default 'IND',
  -- Raw payload snapshots (last seen) — JSONB to evolve with core_version
  last_request_body  jsonb,
  last_callback_body jsonb,
  -- Lifecycle
  status             text        not null default 'in_progress'
    check (status in ('in_progress', 'awaiting_callback', 'completed', 'failed', 'expired')),
  failure_reason     text,
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now(),
  expires_at         timestamptz
);

create index if not exists idx_transactions_merchant on public.transactions (merchant_id);
create index if not exists idx_transactions_status   on public.transactions (status);
create index if not exists idx_transactions_phase    on public.transactions (current_phase);

-- -----------------------------------------------------------------------------
-- TRANSACTION_MESSAGES
-- -----------------------------------------------------------------------------
-- Append-only log of every (transaction_id, message_id, action) we observe,
-- whether outbound (request) or inbound (callback). This is the audit trail
-- and the source-of-truth for matching async pairs.
-- -----------------------------------------------------------------------------
create table if not exists public.transaction_messages (
  id              uuid        primary key default gen_random_uuid(),
  transaction_id  uuid        not null references public.transactions(transaction_id) on delete cascade,
  message_id      uuid        not null,
  action          text        not null,
  direction       text        not null check (direction in ('outbound', 'inbound')),
  -- For inbound webhooks: the verified subscriber id of the sender (after sig check).
  verified_sender text,
  payload         jsonb       not null,
  http_status     integer,
  error_text      text,
  created_at      timestamptz not null default now(),
  unique (transaction_id, message_id, action, direction)
);

create index if not exists idx_txnmsg_transaction on public.transaction_messages (transaction_id);
create index if not exists idx_txnmsg_message_id  on public.transaction_messages (message_id);

-- =============================================================================
-- ORDERS
-- =============================================================================
-- Created upon successful /on_confirm. Tracks fulfillment lifecycle through
-- /on_status and /on_update callbacks.
-- =============================================================================
create table if not exists public.orders (
  id                  uuid        primary key default gen_random_uuid(),
  -- Beckn order_id assigned by us (the BPP) inside on_confirm
  order_id            text        not null unique,
  transaction_id      uuid        not null references public.transactions(transaction_id),
  merchant_id         uuid        not null references public.merchants(id),
  -- Order economics
  currency            text        not null default 'INR',
  total_value         numeric(12,2) not null check (total_value >= 0),
  -- Items frozen at confirm-time (catalog can mutate; orders cannot)
  items_snapshot      jsonb       not null,
  -- Buyer info (minimal — full PII stays inside encrypted Beckn payload archive)
  buyer_name          text,
  buyer_phone         text,
  delivery_address    jsonb,
  -- Fulfillment loop
  fulfillment_state   text        not null default 'created'
    check (fulfillment_state in (
      'created', 'accepted', 'packed', 'agent_assigned', 'out_for_delivery',
      'delivered', 'cancelled', 'returned', 'failed'
    )),
  fulfillment_history jsonb       not null default '[]'::jsonb,
  -- Payment
  payment_status      text        not null default 'pending'
    check (payment_status in ('pending', 'paid', 'failed', 'refunded')),
  payment_collected_by text       check (payment_collected_by in ('BAP', 'BPP')),
  -- Lifecycle
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now(),
  delivered_at        timestamptz,
  cancelled_at        timestamptz
);

create index if not exists idx_orders_merchant      on public.orders (merchant_id);
create index if not exists idx_orders_transaction   on public.orders (transaction_id);
create index if not exists idx_orders_state         on public.orders (fulfillment_state);
create index if not exists idx_orders_payment       on public.orders (payment_status);

-- =============================================================================
-- PROCESSED_MESSAGES — idempotency guard for inbound webhooks
-- =============================================================================
-- ONDC gateways may retry callbacks. We dedupe on (message_id, action) and
-- store a hash of the body to detect "same id, different content" anomalies.
-- =============================================================================
create table if not exists public.processed_messages (
  message_id   uuid        not null,
  action       text        not null,
  body_hash    text        not null,           -- hex of blake2b-256 of raw body
  http_status  integer     not null,
  response    jsonb,
  processed_at timestamptz not null default now(),
  primary key (message_id, action)
);

create index if not exists idx_processed_messages_at on public.processed_messages (processed_at desc);

-- =============================================================================
-- BILLING_EVENTS — audit log of Razorpay webhook deliveries
-- =============================================================================
create table if not exists public.billing_events (
  id              uuid        primary key default gen_random_uuid(),
  merchant_id     uuid        references public.merchants(id) on delete set null,
  event_type      text        not null,
  razorpay_event_id text      unique,
  payload         jsonb       not null,
  signature_valid boolean     not null default false,
  created_at      timestamptz not null default now()
);

create index if not exists idx_billing_events_merchant on public.billing_events (merchant_id);

-- =============================================================================
-- updated_at trigger
-- =============================================================================
create or replace function public.touch_updated_at()
returns trigger
language plpgsql
as $$
begin
  new.updated_at := now();
  return new;
end;
$$;

drop trigger if exists trg_merchants_touch on public.merchants;
create trigger trg_merchants_touch
  before update on public.merchants
  for each row execute function public.touch_updated_at();

drop trigger if exists trg_products_touch on public.products;
create trigger trg_products_touch
  before update on public.products
  for each row execute function public.touch_updated_at();

drop trigger if exists trg_transactions_touch on public.transactions;
create trigger trg_transactions_touch
  before update on public.transactions
  for each row execute function public.touch_updated_at();

drop trigger if exists trg_orders_touch on public.orders;
create trigger trg_orders_touch
  before update on public.orders
  for each row execute function public.touch_updated_at();

-- =============================================================================
-- Row-Level Security
-- =============================================================================
-- We use the service-role key from the backend, which BYPASSES RLS. Policies
-- below exist so that if someone ever exposes anon/authenticated access, the
-- default is deny. Merchant scoping happens in the app layer via api_key_hash.
-- =============================================================================
alter table public.merchants            enable row level security;
alter table public.products             enable row level security;
alter table public.transactions         enable row level security;
alter table public.transaction_messages enable row level security;
alter table public.orders               enable row level security;
alter table public.processed_messages   enable row level security;
alter table public.billing_events       enable row level security;

-- (No permissive policies. Service-role key bypasses RLS by design.)
