// A client id the server merged into an existing row (pos_sync_aliases): later operations that still
// name the client id are pointed at the real row.
import { supabaseAdmin } from "./supabase";

export type AliasEntity = "customer" | "expense_category" | "income_category";

export async function resolveAlias(storeId: string, entity: AliasEntity, id: string): Promise<string> {
  const { data, error } = await supabaseAdmin
    .from("pos_sync_aliases")
    .select("server_id")
    .eq("store_id", storeId)
    .eq("entity", entity)
    .eq("client_id", id)
    .maybeSingle();
  if (error) throw new Error(error.message);
  return (data?.server_id as string | undefined) ?? id;
}
