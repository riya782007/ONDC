# ONDC Micro-Storefront Enabler

A lightweight Technology Service Provider (TSP) middleware that bridges an
offline-first merchant Android app to the **ONDC** network running the
**Beckn Protocol v1.2.0**.

This repository implements the **BPP (Seller Network Participant)** side: it
receives `search` / `select` / `init` / `confirm` requests from upstream BAPs
through the ONDC gateway, performs catalog and inventory operations against
Supabase, and asynchronously dispatches the corresponding `on_*` callbacks
back to the originating BAP — all signed with **Ed25519** over a
**BLAKE2b-512** body digest as required by the ONDC signature spec.

## Highlights

- **Async request → callback model.** Synchronous ACK to the gateway, then
  fire-and-forget dispatch to `bap_uri/<action>` via a signed POST with
  bounded exponential backoff retry.
- **Cryptographic middleware.** Per-request `Authorization: Signature ...`
  header construction (outbound) and verification (inbound), with a pluggable
  `KeyResolver` (in-memory for dev, ONDC registry-backed for prod).
- **Idempotency by design.** Inbound webhooks are deduped on
  `(message_id, action)` with a body hash; replays return the original
  response, while `same id, different body` is rejected as `409 conflict`.
- **Freemium guardrail.** Free-tier merchants are capped at 20 SKUs. Sync
  attempts that would breach the cap fail with `402` and an
  `upgrade_endpoint` hint. Razorpay subscriptions move them to `pro`.
- **Strict TypeScript.** `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`-
  aware code paths, no `any`. Beckn payloads are statically typed end-to-end.
- **Defensive logging.** Structured JSON logs, sensitive-key redaction, and
  per-attempt metrics on outbound dispatch.

## Architecture at a glance

```
                             ┌────────────────────┐
                             │   ONDC Gateway     │
                             └──────────┬─────────┘
                                        │  POST /search|/select|/init|/confirm
                                        ▼
   ┌──────────────────────────────────────────────────────────────────┐
   │  Next.js Route Handler  (src/app/api/ondc/<phase>/route.ts)      │
   │     ↓                                                            │
   │  webhook/handler.ts pipeline                                     │
   │   1. raw body → 2. verify Ed25519 → 3. parse Beckn ctx →         │
   │   4. idempotency check → 5. handler →                            │
   │      └─ syncResponse (200 ACK)                                   │
   │      └─ asyncCallback ──► webhook/dispatcher.ts ─► bap_uri/on_*  │
   └──────────────────────────────────────────────────────────────────┘
                                        │
                                        ▼
                             ┌────────────────────┐
                             │  Supabase Postgres │
                             │  merchants /       │
                             │  products /        │
                             │  transactions /    │
                             │  transaction_msgs /│
                             │  orders /          │
                             │  processed_msgs /  │
                             │  billing_events    │
                             └────────────────────┘
```

## Repository layout

```
ONDC/
├── db/
│   └── schema.sql                       # Full Supabase schema
├── src/
│   ├── app/api/
│   │   ├── ondc/
│   │   │   ├── on_search/route.ts       # /search → /on_search dispatch
│   │   │   ├── on_select/route.ts       # /select → /on_select dispatch
│   │   │   ├── on_init/route.ts         # /init   → /on_init   dispatch
│   │   │   └── on_confirm/route.ts      # /confirm→ /on_confirm dispatch + order create
│   │   ├── products/sync/route.ts       # AI catalog sync (freemium-gated)
│   │   └── billing/
│   │       ├── create-subscription/route.ts
│   │       └── webhook/route.ts         # Razorpay webhook
│   └── lib/
│       ├── auth/merchant.ts             # Bearer-token merchant auth
│       ├── beckn/
│       │   ├── types.ts                 # Beckn v1.2.0 type system
│       │   └── context.ts               # Context builder + zod validation
│       ├── billing/razorpay.ts          # Razorpay SDK wrapper + HMAC verify
│       ├── crypto/
│       │   ├── signing.ts               # Ed25519 + BLAKE2b-512 signing
│       │   └── verification.ts          # Header parse + verify + key resolver
│       ├── db/
│       │   ├── supabase.ts              # Service-role client (cached)
│       │   ├── types.ts                 # Row-level type definitions
│       │   └── repositories/{merchants,products,transactions,orders}.ts
│       ├── errors.ts                    # AppError hierarchy + factory
│       ├── freemium/guardrail.ts        # 20-product cap evaluator
│       ├── http/respond.ts              # ok / fail / route error mapper
│       ├── idempotency/store.ts         # message_id-based dedup
│       ├── logger.ts                    # Structured JSON logger
│       └── webhook/
│           ├── handler.ts               # 5-step pipeline shared by routes
│           └── dispatcher.ts            # Signed outbound POST with retry
├── .env.example
├── next.config.mjs
├── package.json
└── tsconfig.json
```

## Setup

### 1. Prerequisites

- Node.js 20.x or 22.x
- A Supabase project (free tier is fine for development)
- A Razorpay test account with at least one Subscription Plan
- ONDC registry credentials (Subscriber ID, Unique Key ID, raw Ed25519 keypair)

### 2. Install dependencies

```bash
npm install
```

### 3. Configure environment

```bash
cp .env.example .env.local
# fill in the values; see comments inside .env.example for each variable
```

Critical variables:

| Variable                            | Required for           | Notes                                                |
| ----------------------------------- | ---------------------- | ---------------------------------------------------- |
| `SUPABASE_URL`                      | All endpoints          | From Supabase project dashboard                      |
| `SUPABASE_SERVICE_ROLE_KEY`         | All endpoints          | Service role key — server only, never client side    |
| `ONDC_SUBSCRIBER_ID`                | Outbound callbacks     | Same as `ONDC_BPP_ID` for direct seller participants |
| `ONDC_UNIQUE_KEY_ID`                | Outbound callbacks     | Identifies the active key in the registry           |
| `ONDC_ED25519_PRIVATE_KEY_B64`      | Outbound callbacks     | Raw 32-byte private key, base64-encoded              |
| `ONDC_REGISTRY_LOOKUP_URL`          | Inbound verification   | Production registry lookup endpoint                  |
| `RAZORPAY_KEY_ID` / `_SECRET`       | Billing routes         | From Razorpay dashboard                              |
| `RAZORPAY_PRO_PLAN_ID`              | Subscription creation  | A pre-created plan in Razorpay                       |
| `RAZORPAY_WEBHOOK_SECRET`           | Webhook verification   | Set when configuring the webhook endpoint            |
| `FREEMIUM_PRODUCT_LIMIT`            | Guardrail              | Default `20`                                         |

For local development you may set `NODE_ENV=development` and
`ONDC_SKIP_SIGNATURE_VERIFICATION=true` to bypass inbound signature checks.
This combination is **ignored in production** as a safety measure.

### 4. Apply the database schema

```bash
psql "$DATABASE_URL" -f db/schema.sql
# or paste the file into the Supabase SQL editor
```

### 5. Run

```bash
npm run dev      # http://localhost:3000
npm run typecheck
npm run build
```

## Endpoint reference

### ONDC network endpoints

All four require a valid `Authorization: Signature ...` header (parsed by
`src/lib/crypto/verification.ts`) and respond synchronously with a Beckn
ACK/NACK envelope. The corresponding `on_*` callback is fired asynchronously.

| Endpoint                        | Inbound `context.action` | Outbound callback action |
| ------------------------------- | ------------------------ | ------------------------ |
| `POST /api/ondc/on_search`      | `search` or `on_search`  | `on_search`              |
| `POST /api/ondc/on_select`      | `select` or `on_select`  | `on_select`              |
| `POST /api/ondc/on_init`        | `init` or `on_init`      | `on_init`                |
| `POST /api/ondc/on_confirm`     | `confirm` or `on_confirm`| `on_confirm`             |

> The dual-action acceptance is a leniency measure for upstream gateways that
> mislabel forwarded requests; the canonical inbound action remains the
> request action (e.g., `search`).

### Merchant BFF endpoints

Used by the merchant Android app. Authenticated via
`Authorization: Bearer <merchant_api_key>`.

#### `POST /api/products/sync`

Bulk-upserts an AI-extracted product list. Fails with `402` if the merchant
is on the free tier and the projected total exceeds `FREEMIUM_PRODUCT_LIMIT`.

```jsonc
// Request
{
  "extracted_via": "vision_ai",
  "products": [
    { "sku_id": "crocin-650", "name": "Crocin Advance 650mg",
      "price": 30.00, "maximum_price": 34.00, "stock_qty": 50,
      "image_urls": ["https://img.cdn/crocin.jpg"] }
  ]
}

// Success
{ "ok": true,
  "data": { "synced": 1,
            "decision": { "current_count": 17, "projected_count": 18,
                          "limit": 20, "is_paid": false } } }

// Freemium block (HTTP 402)
{ "ok": false,
  "error": {
    "type": "freemium_limit",
    "code": "freemium_product_limit_reached",
    "message": "Free tier is capped at 20 products. Projected total 22 would exceed the cap.",
    "details": { "current_count": 19, "projected_count": 22, "limit": 20,
                 "upgrade_endpoint": "/api/billing/create-subscription" }
  } }
```

#### `POST /api/billing/create-subscription`

Initiates a Razorpay subscription for the merchant. Subscription stays
`inactive` until Razorpay's webhook confirms activation.

```jsonc
// Request
{ "plan_id": "plan_xxxxxxxxxx", "total_count": 12 }

// Success
{ "ok": true,
  "data": { "subscription_id": "sub_xxxxxxxx",
            "short_url": "https://rzp.io/i/xxxxxx",
            "status": "created" } }
```

#### `POST /api/billing/webhook`

Razorpay-facing. Verifies `X-Razorpay-Signature` with HMAC-SHA256 against the
raw body. **Every** event is recorded to `billing_events`, even invalid ones.

| Event                             | Action                                                              |
| --------------------------------- | ------------------------------------------------------------------- |
| `subscription.activated`          | tier=`pro`, status=`active`, sets `subscription_started_at` / `_renews_at` |
| `subscription.charged`            | status=`active`, refreshes `subscription_renews_at`                |
| `subscription.halted` / `pending` | status=`past_due`                                                  |
| `subscription.cancelled`          | tier=`free`, status=`cancelled`                                    |
| `subscription.completed`          | tier=`free`, status=`cancelled`                                    |

## Self-verification — what we traced before declaring done

The following edge cases were walked end-to-end during construction:

1. **Replay attack with identical body.** `IdempotencyStore.check` returns
   `duplicate`, the pipeline replays the recorded `200 ACK` byte-for-byte.
2. **Replay with different body, same `message_id`.** Returns `409 conflict`
   instead of silently corrupting state.
3. **Stale signature (`expires` in the past).** `verifyAuthHeader` rejects
   with `expired_signature`. Same for `created` in the future.
4. **Unknown signer.** Registry lookup returns `null` ⇒ `unknown_signer`.
   Network errors during lookup are also treated as failure (never a success
   fallback).
5. **Out-of-stock during `/confirm`.** Optimistic decrement returns `false`,
   the handler unwinds previously decremented items and NACKs with
   `insufficient_stock`. Stock rollback failures are logged but never crash
   the request.
6. **Freemium cap reached mid-batch.** Projected count includes only *novel*
   SKUs; updates to existing SKUs are not counted, so a free-tier merchant
   can keep refining their first 20 products forever.
7. **Razorpay webhook signature missing or invalid.** Event still recorded
   to `billing_events` with `signature_valid = false`; merchant state is
   untouched; response is `401`.
8. **Process restarts mid-callback.** The dispatcher is fire-and-forget by
   design; on a serverless platform, replace `dispatchCallbackAsync` with a
   durable queue handoff. The transaction state is recoverable from
   `transaction_messages`.

## Production readiness checklist

| Concern                         | Status   | Notes                                                                                                       |
| ------------------------------- | -------- | ----------------------------------------------------------------------------------------------------------- |
| Schema + migrations             | ✅       | `db/schema.sql` is idempotent; replace with a migration tool (Prisma / Drizzle / Atlas) before scaling      |
| Async dispatch durability       | ⚠️       | Uses fire-and-forget `dispatchCallbackAsync`; swap for BullMQ / SQS in production                           |
| Stock decrement                 | ⚠️       | Optimistic concurrency works under low contention; migrate to a `decrement_stock` SQL RPC for high traffic |
| Multi-region BPP                | ⚠️       | Geo + ranking logic in `/on_search` is a placeholder; integrate a search service (Meilisearch / OpenSearch) |
| Observability                   | ⚠️       | Structured logs via stdout; ship to Datadog / Logflare / Better Stack with the existing JSON shape          |
| Tests                           | ❌       | Not in this MVP scope; high-priority next steps are unit tests for crypto, idempotency, and freemium logic |

## License

Proprietary — internal repository for the Micro-Storefront Enabler. All
rights reserved.
