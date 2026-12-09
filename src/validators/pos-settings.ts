import { z } from "../openapi";

const text = (max: number) => z.string().trim().max(max);


/** Till behaviour keys (VAT, line price edits, shop scale, favourites, require an open cash drawer). All optional and independent. */
const tillShape = {
  vat_mode: z.enum(["none", "included"]),
  vat_rate: z.number().min(0).max(100).refine((n) => Math.abs(n * 100 - Math.round(n * 100)) < 1e-6, "at most 2 decimals"),
  till_price_edit: z.enum(["managers", "everyone"]),
  till_max_discount_percent: z.number().int().min(0).max(100),
  scale_enabled: z.boolean(),
  scale_prefixes: z.string().trim().regex(/^2\d(,2\d)*$/, "comma-separated 2-digit prefixes between 20 and 29"),
  scale_value: z.enum(["weight", "price"]),
  till_favorites: z.array(z.string().uuid()).max(40),
  till_require_session: z.boolean(),
  /** Legal invoices (facture): prefix of the invoice number ("" clears it). */
  invoice_prefix: z.union([z.literal(""), z.string().trim().regex(/^[A-Za-z0-9-]{1,8}$/, "1 to 8 letters, digits or dashes")]),
  /** Stamp duty (droit de timbre): "none", or "cash" = on cash invoices at stamp_rate %, between stamp_min and stamp_max. */
  stamp_mode: z.enum(["none", "cash"]),
  stamp_rate: z.number().min(0).max(100),
  stamp_min: z.number().min(0),
  stamp_max: z.number().min(0).nullable().describe("null clears the cap"),
};
const TillFields = z.object(tillShape).partial();

/** `stores.pos_settings` — the invoice header/footer printed on receipts and invoices. */
export const PosSettingsFields = z
  .object({
    invoice_title: z.string().optional(),
    invoice_footer: z.string().optional(),
    tax_id1_label: z.string().optional(),
    tax_id1_value: z.string().optional(),
    tax_id2_label: z.string().optional(),
    tax_id2_value: z.string().optional(),
    tax_id3_label: z.string().optional(),
    tax_id3_value: z.string().optional(),
    tax_id4_label: z.string().optional(),
    tax_id4_value: z.string().optional(),
    address: z.string().optional(),
    email: z.string().optional(),
    website: z.string().optional(),
  })
  .extend(TillFields.shape)
  .openapi("PosSettingsFields");

export const PosSettingsResponse = z
  .object({
    store: z.object({ id: z.string(), name: z.string(), logo: z.string().nullable(), phone: z.string().nullable() }),
    settings: PosSettingsFields,
  })
  .openapi("PosSettingsResponse");

export const posSettingsBody = z
  .object({
    invoice_title: text(120),
    invoice_footer: text(500),
    tax_id1_label: text(60),
    tax_id1_value: text(80),
    tax_id2_label: text(60),
    tax_id2_value: text(80),
    tax_id3_label: text(60),
    tax_id3_value: text(80),
    tax_id4_label: text(60),
    tax_id4_value: text(80),
    address: text(300),
    email: z.union([z.literal(""), z.string().trim().email().max(120)]),
    website: z.union([z.literal(""), z.string().trim().url().max(200)]),
  })
  .partial()
  .extend(TillFields.shape)
  .openapi("PosSettingsBody");

const OfflinePair = z.object({ warn_h: z.number(), block_h: z.number() });

/** GET/PUT /pos/settings/offline — the hours a till of this store may stay offline. */
export const PosOfflineSettingsResponse = z
  .object({
    warn_h: z.number().int(),
    block_h: z.number().int(),
    custom: z.boolean(),
    defaults: OfflinePair,
    bounds: z.object({ warn_min: z.number().int(), block_max: z.number().int() }),
  })
  .openapi("PosOfflineSettingsResponse");

/** Either the two limits, or `{ reset: true }` to go back to the defaults. Range checks answer 400 `invalid_offline_limits`. */
export const posOfflineSettingsBody = z
  .union([z.object({ warn_h: z.number(), block_h: z.number() }), z.object({ reset: z.literal(true) })])
  .openapi("PosOfflineSettingsBody");
