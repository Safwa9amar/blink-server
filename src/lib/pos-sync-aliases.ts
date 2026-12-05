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

const IN_CHUNK = 200;

/** Many ids at once: ONE query per 200 distinct ids (never one per line). Ids without an alias are absent from the map. */
export async function resolveAliases(storeId: string, entity: AliasEntity, ids: string[]): Promise<Map<string, string>> {
  const distinct = [...new Set(ids)];
  const out = new Map<string, string>();
  for (let i = 0; i < distinct.length; i += IN_CHUNK) {
    const { data, error } = await supabaseAdmin
      .from("pos_sync_aliases")
      .select("client_id, server_id")
      .eq("store_id", storeId)
      .eq("entity", entity)
      .in("client_id", distinct.slice(i, i + IN_CHUNK));
    if (error) throw new Error(error.message);
    for (const r of data ?? []) out.set(r.client_id as string, r.server_id as string);
  }
  return out;
}

export type AliasLookup = (ids: string[]) => Promise<Map<string, string>>;

/** Looks the distinct ids up once through `lookup` (skipped when empty). */
export async function mapIdsThroughAliases(ids: string[], lookup: AliasLookup): Promise<Map<string, string>> {
  const distinct = [...new Set(ids)];
  return distinct.length ? lookup(distinct) : new Map();
}

type WithProduct = { product_id: string };
/** A sale / order line list: product lines and pack lines (whose contents name products). Returns copies. */
export async function mapSaleProductIds<T extends Record<string, any>>(items: T[], lookup: AliasLookup): Promise<T[]> {
  const ids: string[] = [];
  for (const it of items) {
    if (typeof it.product_id === "string") ids.push(it.product_id);
    if (Array.isArray(it.items)) for (const c of it.items as WithProduct[]) if (typeof c.product_id === "string") ids.push(c.product_id);
  }
  const map = await mapIdsThroughAliases(ids, lookup);
  if (!map.size) return items;
  const to = (id: string) => map.get(id) ?? id;
  return items.map((it) => ({
    ...it,
    ...(typeof it.product_id === "string" ? { product_id: to(it.product_id) } : {}),
    ...(Array.isArray(it.items) ? { items: (it.items as WithProduct[]).map((c) => ({ ...c, product_id: to(c.product_id) })) } : {}),
  }));
}

/** The same, for a line list whose every line names a product (purchase orders, receipts). */
export async function mapLineProductIds<T extends WithProduct>(storeId: string, lines: T[]): Promise<T[]> {
  const map = await mapIdsThroughAliases(lines.map((l) => l.product_id), (ids) => resolveAliases(storeId, "product", ids));
  return map.size ? lines.map((l) => ({ ...l, product_id: map.get(l.product_id) ?? l.product_id })) : lines;
}
