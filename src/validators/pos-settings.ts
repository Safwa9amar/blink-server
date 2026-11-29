import { z } from "../openapi";

const text = (max: number) => z.string().trim().max(max);

/** `stores.pos_settings` — the invoice header/footer printed on receipts and invoices. */
export const PosSettingsFields = z
  .object({
    invoice_title: z.string().optional(),
    invoice_footer: z.string().optional(),
    tax_id1_label: z.string().optional(),
    tax_id1_value: z.string().optional(),
    tax_id2_label: z.string().optional(),
    tax_id2_value: z.string().optional(),
    address: z.string().optional(),
    email: z.string().optional(),
    website: z.string().optional(),
  })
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
    address: text(300),
    email: z.union([z.literal(""), z.string().trim().email().max(120)]),
    website: z.union([z.literal(""), z.string().trim().url().max(200)]),
  })
  .partial()
  .openapi("PosSettingsBody");
