// Blink POS global search — request/response schemas (/pos/search*).
import { z } from "../openapi";
import { MAX_QUERY_LENGTH, SEARCH_KINDS } from "../lib/pos-search";

const KindEnum = z.enum(SEARCH_KINDS);

export const posSearchQuery = z.object({
  q: z.string().max(MAX_QUERY_LENGTH * 3).default("").openapi({ description: "Query; capped at 100 characters server-side. Prefix filters: p: k: c: s: o: r: f: e:" }),
  kinds: z.string().optional().openapi({ description: "Optional CSV of kinds to search (product,pack,customer,sale,order,repair,supplier,purchase_order,expense)" }),
});

export const PosSearchHit = z
  .object({
    kind: KindEnum,
    id: z.string(),
    title: z.string(),
    subtitle: z.string(),
    ref: z.string().optional().describe("Barcode / receipt no / order ref / ticket / phone"),
    status: z.string().optional().describe("A code the POS translates under search.status.*"),
    amount: z.number().optional(),
    image: z.string().optional(),
    fuzzy: z.boolean().optional().describe("Typo-tolerant match: show a muted 'close match' hint"),
    href: z.string().describe("POS route to open"),
    actions: z.array(z.enum(["add_to_till", "record_payment", "reprint"])),
  })
  .openapi("PosSearchHit");

export const PosSearchResponse = z
  .object({
    q: z.string(),
    intent: z.enum(["barcode", "phone", "ref", "text"]),
    top: PosSearchHit.nullable().describe("Exact barcode / phone / ref hit; it is not repeated in `groups`"),
    groups: z.array(z.object({ kind: KindEnum, hits: z.array(PosSearchHit) })).describe("Non-empty groups, in the palette order"),
  })
  .openapi("PosSearchResponse");

export const posPeekQuery = z.object({
  kind: KindEnum,
  id: z.string().uuid(),
});

export const PosPeekField = z
  .object({
    label_key: z.string().describe("i18n key in the POS `search` namespace, e.g. search.fields.barcode"),
    value: z.union([z.string(), z.number()]),
    type: z.enum(["text", "money", "date", "status", "phone", "qty"]),
  })
  .openapi("PosPeekField");

export const PosPeekResponse = z
  .object({
    kind: KindEnum,
    id: z.string(),
    title: z.string(),
    image: z.string().optional(),
    fields: z.array(PosPeekField),
    href: z.string(),
    actions: z.array(z.enum(["add_to_till", "record_payment", "reprint"])),
  })
  .openapi("PosPeekResponse");
