// The vision LLM step: the invoice photos + the numbered OCR words in, structured JSON out.
// The model reads handwriting from the image; the word ids it cites give exact boxes and a digit cross-check.
import { env } from "../../config/env";
import { extractJsonObject, getVisionClient } from "../ai-vision";
import { buildPrompt, parseAiInvoice } from "./extract-core";
import { ScanError, type AiInvoice, type OcrWord } from "./types";

export { buildPrompt, parseAiInvoice } from "./extract-core";

const unavailable = () =>
  new ScanError("Invoice scanning is unavailable: the configured AI model cannot read images.", 501, "ai_unavailable");

/** Is an AI provider that can read images configured? (checked before a scan row is created) */
export async function assertAiAvailable() {
  if (!(await getVisionClient(env.POS_INVOICE_SCAN_MODEL))) throw unavailable();
}

/** Run the model over the page images (data URLs) + OCR words. Throws ScanError 501 / 502. */
export async function extractInvoice(
  pageDataUrls: string[],
  words: OcrWord[]
): Promise<{ invoice: AiInvoice; model: string }> {
  const vc = await getVisionClient(env.POS_INVOICE_SCAN_MODEL);
  if (!vc) throw unavailable();
  const content: any[] = [
    ...pageDataUrls.map((url) => ({ type: "image_url", image_url: { url } })),
    { type: "text", text: buildPrompt(words) },
  ];
  let text = "";
  for (let attempt = 0; ; attempt++) {
    try {
      const res = await vc.client.chat.completions.create(
        { model: vc.model, temperature: 0, max_tokens: 8000, messages: [{ role: "user", content }] },
        { timeout: 90_000, maxRetries: 0 }
      );
      text = res.choices[0]?.message?.content ?? "";
      break;
    } catch (e: any) {
      const status = Number(e?.status);
      if ((status === 429 || status === 503 || !status) && attempt < 1) {
        await new Promise((r) => setTimeout(r, 1500));
        continue;
      }
      console.error("[invoice-scan] ai:", e?.message);
      if ([400, 401, 403, 404, 415, 422].includes(status)) throw unavailable();
      throw new ScanError("The invoice could not be read. Try again or enter it by hand.", 502, "ai_failed");
    }
  }
  const invoice = parseAiInvoice(extractJsonObject(text));
  if (!invoice) throw new ScanError("The invoice could not be read. Try again or enter it by hand.", 502, "ai_failed");
  if (!invoice.is_invoice) throw new ScanError("This does not look like an invoice.", 400, "not_an_invoice");
  return { invoice, model: vc.model };
}
