import type { Context } from "hono";
import type { AuthEnv } from "../../../middleware/auth";
import { getPos } from "../../../middleware/pos-auth";

/** Writes before the migration is applied (the tables are missing). */
export const NOT_READY = 503 as const;
export const notReady = { error: "Cash drawer is not available yet on this server.", code: "not_ready" } as const;

/** The store owner's display name when no staff member is unlocked (as the other POS writes snapshot it). */
export const ownerDisplayName = (u: { first_name?: string | null; last_name?: string | null } | undefined) =>
  [u?.first_name, u?.last_name].filter(Boolean).join(" ").trim() || "Owner";

/** Who is acting: the unlocked staff member, or the replay's author, or the owner. */
export const actorName = (c: Context<AuthEnv>) => {
  const { staff } = getPos(c);
  return staff ? staff.name : ownerDisplayName(c.get("user"));
};
