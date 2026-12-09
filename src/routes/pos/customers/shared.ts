import { phoneKey } from "../../../lib/phone-key";
import { pickBlinkUser, round2 } from "../../../lib/pos-customers";
import { supabaseAdmin } from "../../../lib/supabase";

export const CUSTOMER_COLUMNS =
  "id, name, phone, email, address, nif, nis, rc, ai, balance, credit_limit, last_reminded_at, blink_user_id, created_at, updated_at";

export const ANY_POS_ROLE = ["manager", "cashier", "repair"] as const;

export interface CustomerRow {
  id: string;
  name: string;
  phone: string | null;
  email: string | null;
  address: string | null;
  nif: string | null;
  nis: string | null;
  rc: string | null;
  ai: string | null;
  balance: number;
  credit_limit: number | null;
  last_reminded_at: string | null;
  blink_user_id: string | null;
  created_at: string;
  updated_at: string;
}

export const toCustomer = (r: CustomerRow) => ({ ...r, balance: round2(r.balance) });

export const NOT_FOUND = { error: "Customer not found or access denied." };

/** Read-only: the Blink user holding this phone, when exactly one does. Never creates users. */
export async function findBlinkUserId(phone: string | null): Promise<string | null> {
  if (!phone) return null;
  const key = phoneKey(phone);
  if (key.length < 9) return null;
  const { data } = await supabaseAdmin.from("users").select("id").like("phone_number", `%${key}`).limit(2);
  return pickBlinkUser((data ?? []) as { id: string }[]);
}

/** `in (...)` lists in URLs have a size limit — run big id lists in chunks. */
export async function inChunks<T>(ids: string[], run: (chunk: string[]) => PromiseLike<T[]>, size = 100): Promise<T[]> {
  const out: T[] = [];
  for (let i = 0; i < ids.length; i += size) out.push(...(await run(ids.slice(i, i + size))));
  return out;
}

/** Display names for the people behind payment rows: staff name, else the Blink merchant's name. */
export async function resolveNames(staffIds: (string | null)[], userIds: (string | null)[]) {
  const sIds = [...new Set(staffIds.filter((x): x is string => !!x))];
  const uIds = [...new Set(userIds.filter((x): x is string => !!x))];
  const [staff, users] = await Promise.all([
    sIds.length ? supabaseAdmin.from("pos_staff").select("id, name").in("id", sIds) : { data: [] },
    uIds.length ? supabaseAdmin.from("users").select("id, first_name, last_name").in("id", uIds) : { data: [] },
  ]);
  const staffName = new Map(((staff.data ?? []) as { id: string; name: string }[]).map((s) => [s.id, s.name]));
  const userName = new Map(
    ((users.data ?? []) as { id: string; first_name: string | null; last_name: string | null }[]).map((u) => [
      u.id,
      [u.first_name, u.last_name].filter(Boolean).join(" ") || null,
    ])
  );
  return (staffId: string | null, userId: string | null): string | null =>
    (staffId ? staffName.get(staffId) : null) ?? (userId ? userName.get(userId) ?? null : null);
}

/** SQL-function exceptions ('code[:detail]') → HTTP error bodies. */
export function mapRpcError(message: string): { status: 400 | 404 | 409; body: { error: string; code: string } } {
  const [code, detail] = message.split(":");
  switch (code) {
    case "customer_not_found":
      return { status: 404, body: { error: "Customer not found or access denied.", code } };
    case "payment_not_found":
      return { status: 404, body: { error: "Payment not found or access denied.", code } };
    case "already_voided":
      return { status: 409, body: { error: "This entry has already been voided.", code } };
    case "amount_exceeds_balance":
      return {
        status: 400,
        body: { error: `You cannot write off more than the customer owes (${Number(detail).toFixed(2)}).`, code },
      };
    case "reason_required":
      return { status: 400, body: { error: "A reason is required.", code } };
    case "invalid_amount":
      return { status: 400, body: { error: "The amount must be positive.", code } };
    default:
      return { status: 400, body: { error: message, code: "rpc_failed" } };
  }
}
