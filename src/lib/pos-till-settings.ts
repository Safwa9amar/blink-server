// The till keys of stores.pos_settings (contract: VAT, line price edits, shop scale, favourites). Pure.
import { z } from "zod";

const uuid = z.string().uuid();
/** Each key's own check; a stored value that fails it is simply not returned (the POS then uses its default). */
const KEYS = {
  vat_mode: z.enum(["none", "included"]),
  vat_rate: z.number().min(0).max(100),
  till_price_edit: z.enum(["managers", "everyone"]),
  till_max_discount_percent: z.number().int().min(0).max(100),
  scale_enabled: z.boolean(),
  scale_prefixes: z.string().regex(/^2\d(,2\d)*$/),
  scale_value: z.enum(["weight", "price"]),
  till_favorites: z.array(uuid).max(40),
  till_require_session: z.boolean(),
  // Legal invoices (facture): number prefix and the stamp duty (droit de timbre) on cash invoices.
  invoice_prefix: z.string().regex(/^[A-Za-z0-9-]{1,8}$/),
  stamp_mode: z.enum(["none", "cash"]),
  stamp_rate: z.number().min(0).max(100),
  stamp_min: z.number().min(0),
  stamp_max: z.number().min(0),
} as const;

export const TILL_SETTING_KEYS = Object.keys(KEYS) as (keyof typeof KEYS)[];

/** The valid till keys found in a raw pos_settings value; absent or invalid ones are left out. */
export function tillFields(raw: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  const r = raw as Record<string, unknown>;
  for (const k of TILL_SETTING_KEYS) {
    if (!(k in r)) continue;
    const p = KEYS[k].safeParse(r[k]);
    if (p.success) out[k] = p.data;
  }
  return out;
}
