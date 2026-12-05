// A client id the server merged into an existing row (pos_sync_aliases): later operations that still
// name the client id are pointed at the real row. Shared by every stage that creates rows on a till.
import { supabaseAdmin } from "./supabase";

export type AliasEntity = "customer" | "expense_category" | "income_category" | "product" | "supplier" | (string & {});

/** The real id: the alias target when the till's id was merged into an existing row, else the id itself. */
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

/** Records (idempotently) that `clientId` was merged into `serverId`. */
export async function recordAlias(storeId: string, entity: AliasEntity, clientId: string, serverId: string): Promise<void> {
  const { error } = await supabaseAdmin
    .from("pos_sync_aliases")
    .upsert({ store_id: storeId, entity, client_id: clientId, server_id: serverId }, { onConflict: "store_id,entity,client_id" });
  if (error) throw new Error(error.message);
}
