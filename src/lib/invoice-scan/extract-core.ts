// Pure half of the extraction step: the prompt and the validation of the model's JSON.
import { z } from "zod";
import { formatWordsForPrompt } from "./ocr";
import type { AiInvoice, OcrWord } from "./types";

const ids = z.array(z.number().int()).catch([]);
const str = z.string().nullable().catch(null);
const nnum = z.number().nullable().catch(null);

const AiSchema = z.object({
  is_invoice: z.boolean().catch(true),
  supplier: z
    .object({ name: str, tax_id: str, rc: str, phone: str, word_ids: ids })
    .catch({ name: null, tax_id: null, rc: null, phone: null, word_ids: [] }),
  invoice_number: z.object({ value: str, word_ids: ids }).catch({ value: null, word_ids: [] }),
  invoice_date: z.object({ value: str, word_ids: ids }).catch({ value: null, word_ids: [] }),
  totals: z
    .object({ total_ht: nnum, total_tva: nnum, total_ttc: nnum, tva_rate: nnum, amount_paid: nnum, word_ids: ids })
    .catch({ total_ht: null, total_tva: null, total_ttc: null, tva_rate: null, amount_paid: null, word_ids: [] }),
  lines: z
    .array(
      z.object({
        raw_name: z.string().catch(""),
        barcode: str,
        quantity: nnum,
        unit_price: nnum,
        line_total: nnum,
        word_ids: ids,
        quantity_ids: ids,
        unit_price_ids: ids,
        line_total_ids: ids,
      })
    )
    .catch([]),
});

/** Validate + coerce the model's JSON (never throws; unreadable fields become null/empty). */
export function parseAiInvoice(raw: unknown): AiInvoice | null {
  if (!raw || typeof raw !== "object") return null;
  const r = AiSchema.safeParse(raw);
  return r.success ? (r.data as AiInvoice) : null;
}

export function buildPrompt(words: OcrWord[]): string {
  const ocr = words.length
    ? `OCR WORDS (read by a text-recognition engine; each word is written [id]text, grouped by line, in reading order. OCR is unreliable on handwriting: trust the image first and use the words to point at what you read):\n${formatWordsForPrompt(words)}\n`
    : "No OCR words are available: leave every word_ids / *_ids list empty.\n";
  return `You are reading photos of a supplier invoice (facture / bon de livraison / bon de commande) from a shop supplier in Algeria.
It may be printed or HANDWRITTEN, in French, Arabic or a mix, with amounts in Algerian dinars (DA / DZD). Several photos are consecutive pages of ONE invoice.
Extract the supplier (name, NIF/tax id, RC, phone), the invoice number, the invoice date, every product line and the totals.

Rules:
- Amounts and quantities are plain numbers, no currency or thousands separators ("1 500,00 DA" is 1500, "12,5" is 12.5).
- Dates are day-first (18/09/2026 is 2026-09-18); answer YYYY-MM-DD.
- A product line's raw_name is the designation exactly as written, including any pack hint (PK×6, CRT 12, x24, علبة 6).
- quantity is the number of units/packs ordered on that line; unit_price the price of ONE of them; line_total the amount for the line. Read each from its own column; do not compute them yourself.
- If the invoice shows a barcode / reference code on a line put it in "barcode", else null.
- total_ht = total before tax, total_tva = tax amount, total_ttc = total with tax (net à payer). amount_paid = amount marked paid (versement / payé / مدفوع) or null.
- Do not invent values: use null for anything you cannot read. Skip lines that are not products (headers, subtotals, notes).
- If the images are not an invoice at all, set is_invoice to false and leave the rest empty.
- word_ids: the ids of the OCR words that show that value (the words of the whole row for a line; of the whole number for quantity_ids / unit_price_ids / line_total_ids). Use [] when unsure or when there are no OCR words. Never put ids that are not in the list.

${ocr}
Answer with ONE JSON object and nothing else, exactly this shape:
{"is_invoice": boolean,
 "supplier": {"name": string|null, "tax_id": string|null, "rc": string|null, "phone": string|null, "word_ids": number[]},
 "invoice_number": {"value": string|null, "word_ids": number[]},
 "invoice_date": {"value": "YYYY-MM-DD"|null, "word_ids": number[]},
 "totals": {"total_ht": number|null, "total_tva": number|null, "total_ttc": number|null, "tva_rate": number|null, "amount_paid": number|null, "word_ids": number[]},
 "lines": [{"raw_name": string, "barcode": string|null, "quantity": number|null, "unit_price": number|null, "line_total": number|null,
            "word_ids": number[], "quantity_ids": number[], "unit_price_ids": number[], "line_total_ids": number[]}]}`;
}
