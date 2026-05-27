import { getSupabase } from "@/lib/db/supabase";
import { Errors } from "@/lib/errors";
import type {
  TransactionRow,
  TransactionMessageRow,
  TransactionPhase,
  TransactionStatus,
} from "@/lib/db/types";
import type { BecknContext } from "@/lib/beckn/types";

export const TransactionsRepo = {
  /**
   * Upsert the transaction umbrella row. Called from every webhook handler so
   * that even if the buyer journey skips phases, our umbrella stays current.
   */
  async upsertFromContext(args: {
    context: BecknContext;
    merchantId?: string | null;
    phase: TransactionPhase;
    status?: TransactionStatus;
    lastCallbackBody?: unknown;
    lastRequestBody?: unknown;
  }): Promise<TransactionRow> {
    const row = {
      transaction_id:     args.context.transaction_id,
      merchant_id:        args.merchantId ?? null,
      bap_id:             args.context.bap_id,
      bap_uri:            args.context.bap_uri,
      domain:             args.context.domain,
      city_code:          args.context.city,
      country_code:       args.context.country,
      current_phase:      args.phase,
      last_message_id:    args.context.message_id,
      status:             args.status ?? "in_progress",
      last_callback_body: args.lastCallbackBody ?? null,
      last_request_body:  args.lastRequestBody ?? null,
    };

    const { data, error } = await getSupabase()
      .from("transactions")
      .upsert(row, { onConflict: "transaction_id" })
      .select("*")
      .single<TransactionRow>();

    if (error || !data) {
      throw Errors.internal("db_transactions_upsert", error?.message ?? "no row returned");
    }
    return data;
  },

  async getById(transactionId: string): Promise<TransactionRow | null> {
    const { data, error } = await getSupabase()
      .from("transactions")
      .select("*")
      .eq("transaction_id", transactionId)
      .maybeSingle<TransactionRow>();
    if (error) throw Errors.internal("db_transactions_get", error.message);
    return data;
  },

  async appendMessage(args: {
    transactionId: string;
    messageId: string;
    action: string;
    direction: "inbound" | "outbound";
    payload: unknown;
    verifiedSender?: string | null;
    httpStatus?: number | null;
    errorText?: string | null;
  }): Promise<TransactionMessageRow> {
    const { data, error } = await getSupabase()
      .from("transaction_messages")
      .insert({
        transaction_id:   args.transactionId,
        message_id:       args.messageId,
        action:           args.action,
        direction:        args.direction,
        verified_sender:  args.verifiedSender ?? null,
        payload:          args.payload,
        http_status:      args.httpStatus ?? null,
        error_text:       args.errorText ?? null,
      })
      .select("*")
      .single<TransactionMessageRow>();

    if (error || !data) {
      // Unique constraint violation = duplicate event we've already logged.
      // Caller should treat this as benign.
      throw Errors.internal("db_txnmsg_insert", error?.message ?? "no row returned");
    }
    return data;
  },
};
