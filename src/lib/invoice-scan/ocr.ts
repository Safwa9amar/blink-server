// Google Cloud Vision DOCUMENT_TEXT_DETECTION over plain fetch (API key, no SDK).
// Words come back numbered across all pages, with boxes normalised to 0..1, so the LLM can
// point at them by id and the review screen can highlight them.
import { ScanError, type Box, type OcrWord } from "./types";

const ENDPOINT = "https://vision.googleapis.com/v1/images:annotate";

interface Vertex {
  x?: number;
  y?: number;
}
interface VisionWord {
  boundingBox?: { vertices?: Vertex[] };
  symbols?: { text?: string }[];
}
export interface VisionPageResponse {
  error?: { code?: number; message?: string };
  fullTextAnnotation?: {
    pages?: {
      width?: number;
      height?: number;
      blocks?: { paragraphs?: { words?: VisionWord[] }[] }[];
    }[];
  };
}

const clamp01 = (n: number) => Math.min(1, Math.max(0, n));
const r4 = (n: number) => Math.round(n * 10000) / 10000;

/** Bounding rectangle of a Vision polygon, normalised by the page size. */
export function normalizeBox(vertices: Vertex[] | undefined, width: number, height: number, page: number): Box | null {
  if (!vertices?.length || !(width > 0) || !(height > 0)) return null;
  const xs = vertices.map((v) => v.x ?? 0);
  const ys = vertices.map((v) => v.y ?? 0);
  const x0 = clamp01(Math.min(...xs) / width);
  const y0 = clamp01(Math.min(...ys) / height);
  const x1 = clamp01(Math.max(...xs) / width);
  const y1 = clamp01(Math.max(...ys) / height);
  return { page, x: r4(x0), y: r4(y0), w: r4(x1 - x0), h: r4(y1 - y0) };
}

/** One page of a Vision response -> numbered words (ids start at `firstId`) + the page size in px. */
export function mapVisionPage(
  res: VisionPageResponse,
  page: number,
  firstId: number
): { words: OcrWord[]; width: number; height: number } {
  const p = res.fullTextAnnotation?.pages?.[0];
  const width = p?.width ?? 0;
  const height = p?.height ?? 0;
  const words: OcrWord[] = [];
  let id = firstId;
  for (const block of p?.blocks ?? [])
    for (const para of block.paragraphs ?? [])
      for (const w of para.words ?? []) {
        const text = (w.symbols ?? []).map((s) => s.text ?? "").join("").trim();
        const box = normalizeBox(w.boundingBox?.vertices, width, height, page);
        if (!text || !box) continue;
        words.push({ id: id++, page, text, box });
      }
  return { words, width, height };
}

export interface OcrResult {
  words: OcrWord[];
  /** Page sizes in px as Vision saw them (0 when a page had no text). */
  sizes: { width: number; height: number }[];
}

/** OCR every page in one request. Throws ScanError(502, "ocr_failed"). */
export async function runOcr(images: { base64: string }[], apiKey: string, fetchImpl: typeof fetch = fetch): Promise<OcrResult> {
  let res: Response;
  try {
    res = await fetchImpl(`${ENDPOINT}?key=${encodeURIComponent(apiKey)}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        requests: images.map((i) => ({
          image: { content: i.base64 },
          features: [{ type: "DOCUMENT_TEXT_DETECTION" }],
          imageContext: { languageHints: ["fr", "ar"] },
        })),
      }),
      signal: AbortSignal.timeout(40_000),
    });
  } catch (e: any) {
    console.error("[invoice-scan] vision fetch:", e?.message);
    throw new ScanError("The invoice could not be read (OCR unavailable). Try again.", 502, "ocr_failed");
  }
  if (!res.ok) {
    console.error("[invoice-scan] vision http", res.status);
    throw new ScanError("The invoice could not be read (OCR unavailable). Try again.", 502, "ocr_failed");
  }
  const body = (await res.json().catch(() => null)) as { responses?: VisionPageResponse[] } | null;
  const responses = body?.responses;
  if (!responses || responses.length !== images.length) {
    throw new ScanError("The invoice could not be read (OCR unavailable). Try again.", 502, "ocr_failed");
  }
  const words: OcrWord[] = [];
  const sizes: OcrResult["sizes"] = [];
  responses.forEach((r, page) => {
    if (r.error) {
      console.error("[invoice-scan] vision page error:", r.error.message);
      throw new ScanError("The invoice could not be read (OCR unavailable). Try again.", 502, "ocr_failed");
    }
    const m = mapVisionPage(r, page, words.length + 1);
    words.push(...m.words);
    sizes.push({ width: m.width, height: m.height });
  });
  return { words, sizes };
}

/** Max words per page given to the LLM (a dense A4 invoice is well under this). */
const MAX_WORDS_PER_PAGE = 1200;

/**
 * Compact reading-order text for the prompt: per page, one row of `[id]word` per text line
 * (words whose vertical centres are close share a row).
 */
export function formatWordsForPrompt(words: OcrWord[]): string {
  const out: string[] = [];
  const pages = [...new Set(words.map((w) => w.page))].sort((a, b) => a - b);
  for (const page of pages) {
    out.push(`--- page ${page + 1} ---`);
    const ws = words.filter((w) => w.page === page).slice(0, MAX_WORDS_PER_PAGE);
    const sorted = [...ws].sort((a, b) => a.box.y + a.box.h / 2 - (b.box.y + b.box.h / 2));
    const rows: OcrWord[][] = [];
    for (const w of sorted) {
      const cy = w.box.y + w.box.h / 2;
      const row = rows[rows.length - 1];
      if (row) {
        const last = row[row.length - 1];
        const lastCy = last.box.y + last.box.h / 2;
        const tol = Math.max(w.box.h, last.box.h) * 0.6;
        if (Math.abs(cy - lastCy) <= tol) {
          row.push(w);
          continue;
        }
      }
      rows.push([w]);
    }
    for (const row of rows) out.push(row.sort((a, b) => a.box.x - b.box.x).map((w) => `[${w.id}]${w.text}`).join(" "));
  }
  return out.join("\n");
}
