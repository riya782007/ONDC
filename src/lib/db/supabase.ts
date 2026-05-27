/**
 * Supabase client factory.
 *
 * We use the *service-role* key on the server. This bypasses RLS — the schema
 * is designed assuming this. Never import this module from client components.
 */

import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { Errors } from "@/lib/errors";

let cached: SupabaseClient | null = null;

export function getSupabase(): SupabaseClient {
  if (cached) return cached;

  const url = process.env["SUPABASE_URL"];
  const serviceKey = process.env["SUPABASE_SERVICE_ROLE_KEY"];

  if (!url || !serviceKey) {
    throw Errors.internal(
      "supabase_misconfigured",
      "SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY must be set",
    );
  }

  cached = createClient(url, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { headers: { "X-Client-Info": "ondc-storefront-enabler" } },
  });

  return cached;
}
