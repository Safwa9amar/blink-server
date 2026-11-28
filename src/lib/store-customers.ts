// Pure helpers for the merchant's private-store customer list.
import { randomBytes } from "node:crypto";
import { maskPhone } from "./phone-key";
import type { StoreCustomerStatus } from "./store-access";

type UserLite = {
  first_name?: string | null;
  last_name?: string | null;
  phone_number?: string | null;
  profile_picture?: string | null;
};

export type CustomerRow = {
  id: string;
  user_id: string | null;
  phone_key: string | null;
  status: StoreCustomerStatus;
  source: "phone" | "request" | "link";
  created_at: string;
  updated_at: string;
};

export function toCustomerEntry(row: CustomerRow, user: UserLite | undefined | null, ordersCount: number) {
  const name = user ? [user.first_name, user.last_name].filter(Boolean).join(" ").trim() || null : null;
  const phone = user?.phone_number ?? row.phone_key ?? "";
  return {
    id: row.id,
    user_id: row.user_id,
    name,
    avatar: user?.profile_picture ?? null,
    phone_masked: maskPhone(phone),
    status: row.status,
    source: row.source,
    orders_count: ordersCount,
    on_blink: row.user_id != null,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

/** What adding a phone does given the row that already exists for it (if any). */
export function decideAddByPhone(
  existing: { id: string; status: StoreCustomerStatus } | null
): { kind: "insert" } | { kind: "already_member" } | { kind: "update"; id: string } {
  if (!existing) return { kind: "insert" };
  if (existing.status === "member") return { kind: "already_member" };
  return { kind: "update", id: existing.id };
}

/** Search box → name text and phone digits (null when empty). */
export function searchTerms(q: string | undefined | null): { text: string; digits: string } | null {
  const text = (q ?? "").trim();
  if (!text) return null;
  return { text, digits: text.replace(/\D/g, "") };
}

export const validPhone = (phone: string) => phone.replace(/\D/g, "").length >= 9;

export const newInviteCode = () => randomBytes(9).toString("base64url");
export const inviteUrl = (code: string) => `blink://customer/marketplace/store-invite/${code}`;
