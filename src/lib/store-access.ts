// Private stores: who may see a store's catalog. Pure resolver + DB loaders.
// Task 2 (customer gating) and Task 3 (merchant endpoints) build on this.
import type { Context } from "hono";
import { supabaseAdmin } from "./supabase";
import { phoneKey } from "./phone-key";

export type StoreVisibility = "public" | "private";
export type StoreCustomerStatus = "member" | "pending" | "declined" | "blocked";
export type StoreAccess = "owner" | "public" | StoreCustomerStatus | "none";
export type StoreAccessAction = "approve" | "decline" | "block" | "unblock";

export type StoreAccessStore = { id: string; owner_id: string | null; visibility?: StoreVisibility | null };
/** The signed-in user as the loaders need them. Build with `viewerFromContext(c)`. */
export type StoreViewer = { id: string; phone: string | null };

export function resolveStoreAccess(
  store: { owner_id: string | null; visibility?: StoreVisibility | null },
  viewerId: string | null,
  status: StoreCustomerStatus | null
): StoreAccess {
  if (viewerId && store.owner_id === viewerId) return "owner";
  if ((store.visibility ?? "public") !== "private") return "public";
  return status ?? "none";
}

export const canSeeCatalog = (a: StoreAccess) => a === "owner" || a === "public" || a === "member";

const RANK: Record<StoreCustomerStatus, number> = { blocked: 4, member: 3, pending: 2, declined: 1 };
export const pickStrongerStatus = (a: StoreCustomerStatus, b: StoreCustomerStatus) =>
  RANK[a] >= RANK[b] ? a : b;

/** Did the lazy phone claim update actually take the row (no error AND a row came back)? */
export const claimOutcome = (error: unknown, updatedRows: number): "claimed" | "reread" =>
  !error && updatedRows > 0 ? "claimed" : "reread";

/** The status an owner action leads to, "delete" to drop the row, null when invalid for `current`. */
export function nextStatusForAction(
  current: StoreCustomerStatus,
  action: StoreAccessAction
): StoreCustomerStatus | "delete" | null {
  switch (action) {
    case "approve":
      return current === "pending" ? "member" : null;
    case "decline":
      return current === "pending" ? "declined" : null;
    case "block":
      return current === "blocked" ? null : "blocked";
    case "unblock":
      return current === "blocked" ? "delete" : null;
  }
}

export function requestTransition(current: StoreCustomerStatus | null): "pending" | "noop" | "blocked" {
  if (current === "blocked") return "blocked";
  if (current === "member" || current === "pending") return "noop";
  return "pending";
}

/** Viewer from an authed Hono context (`auth` middleware sets `user` and `userId`). */
export function viewerFromContext(c: Context): StoreViewer {
  const user = c.get("user") as { id?: string; phone_number?: string | null } | undefined;
  return { id: (c.get("userId") as string) ?? user?.id ?? "", phone: user?.phone_number ?? null };
}

type Row = { id: string; store_id: string; user_id: string | null; status: StoreCustomerStatus };

/**
 * The viewer's status per store. Performs the lazy phone claim: rows a merchant
 * added by phone (user_id null + matching phone_key) become the viewer's. If the
 * viewer already has a row for that store, the stronger status is kept and the
 * other row is deleted.
 */
export async function loadViewerStoreStatuses(
  storeIds: string[],
  viewer: StoreViewer
): Promise<Map<string, StoreCustomerStatus>> {
  const out = new Map<string, StoreCustomerStatus>();
  if (!storeIds.length || !viewer.id) return out;

  const key = viewer.phone ? phoneKey(viewer.phone) : "";
  const [{ data: own }, { data: unclaimed }] = await Promise.all([
    supabaseAdmin
      .from("store_customers")
      .select("id, store_id, user_id, status")
      .eq("user_id", viewer.id)
      .in("store_id", storeIds),
    key.length >= 9
      ? supabaseAdmin
          .from("store_customers")
          .select("id, store_id, user_id, status")
          .is("user_id", null)
          .eq("phone_key", key)
          .in("store_id", storeIds)
      : Promise.resolve({ data: [] as Row[] }),
  ]);

  const mine = new Map<string, Row>();
  for (const r of (own ?? []) as Row[]) mine.set(r.store_id, r);
  for (const r of mine.values()) out.set(r.store_id, r.status);

  for (const r of (unclaimed ?? []) as Row[]) {
    const existing = mine.get(r.store_id);
    if (!existing) {
      const { data: claimed, error } = await supabaseAdmin
        .from("store_customers")
        .update({ user_id: viewer.id })
        .eq("id", r.id)
        .is("user_id", null)
        .select("id");
      if (claimOutcome(error, claimed?.length ?? 0) === "claimed") {
        out.set(r.store_id, r.status);
        continue;
      }
      // Nothing was claimed (lost a race, or the row changed/vanished): never
      // trust the unclaimed row's status. Use the viewer's own row, if any.
      const { data: now } = await supabaseAdmin
        .from("store_customers")
        .select("id, store_id, user_id, status")
        .eq("user_id", viewer.id)
        .eq("store_id", r.store_id)
        .maybeSingle();
      if (!now) continue;
      mine.set(r.store_id, now as Row);
    }
    const keep = mine.get(r.store_id)!;
    const stronger = pickStrongerStatus(keep.status, r.status);
    if (stronger !== keep.status) {
      await supabaseAdmin.from("store_customers").update({ status: stronger }).eq("id", keep.id);
    }
    await supabaseAdmin.from("store_customers").delete().eq("id", r.id).is("user_id", null);
    out.set(r.store_id, stronger);
  }
  return out;
}

export async function accessMapFor<S extends StoreAccessStore>(
  stores: S[],
  viewer: StoreViewer
): Promise<Map<string, StoreAccess>> {
  const privateIds = stores
    .filter((s) => (s.visibility ?? "public") === "private" && s.owner_id !== viewer.id)
    .map((s) => s.id);
  const statuses = privateIds.length ? await loadViewerStoreStatuses(privateIds, viewer) : new Map();
  return new Map(
    stores.map((s) => [s.id, resolveStoreAccess(s, viewer.id || null, statuses.get(s.id) ?? null)] as const)
  );
}

export async function loadStoreAccess(store: StoreAccessStore, viewer: StoreViewer): Promise<StoreAccess> {
  return (await accessMapFor([store], viewer)).get(store.id) ?? "none";
}
