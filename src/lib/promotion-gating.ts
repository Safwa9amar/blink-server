// Private stores: promotions / coupons tied to a store (promotions.store_id)
// are only for viewers who can see that store's catalog.
import { accessMapFor, type StoreViewer } from "./store-access";
import { canSeeStore, type AccessMap } from "./store-gating";
import { supabaseAdmin } from "./supabase";

type WithStore = { store_id?: string | null };

/** Promotions with no store are always visible; others follow the store's access. */
export const canSeePromotion = (p: WithStore, access: AccessMap) => !p.store_id || canSeeStore(access, p.store_id);

export const filterVisiblePromotions = <P extends WithStore>(rows: P[], access: AccessMap) =>
  rows.filter((p) => canSeePromotion(p, access));

/** Access map for the stores the promotions belong to (private ones the viewer doesn't own are resolved). */
export async function promotionAccessMap(rows: WithStore[], viewer: StoreViewer): Promise<AccessMap> {
  const ids = [...new Set(rows.map((p) => p.store_id).filter((id): id is string => !!id))];
  if (!ids.length) return new Map();
  const { data } = await supabaseAdmin.from("stores").select("id, owner_id, visibility").in("id", ids);
  return accessMapFor(data ?? [], viewer);
}
