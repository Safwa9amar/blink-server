// Pure post-processing of what the LLM read: boxes from word ids, OCR-vs-AI digit cross-check,
// qty x price vs line total, sum of lines vs invoice totals, pack sizes ("PK x6", "CRT 12", "x24",
// "علبة 6" -> unit_quantity / unit_cost). No I/O: unit-tested.
import { normalizeSearch } from "../search-normalize";
import type { AiInvoice, AiLine, Box, LineFlag, OcrWord, ReconciledHeader, ReconciledLine } from "./types";

const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;
const round3 = (n: number) => Math.round((n + Number.EPSILON) * 1000) / 1000;

/** A line total may differ from qty x price by this much (DA) before it is flagged. */
export const TOTAL_TOLERANCE = 1;
/** Two OCR/AI readings of a number agree within this. */
const DIGIT_TOLERANCE = 0.005;

// ─── Boxes ──────────────────────────────────────────────────────────

/** Union box of the words with these ids, on the page holding most of them; null when none is known. */
export function boxFromWordIds(ids: readonly number[] | undefined, byId: ReadonlyMap<number, OcrWord>): Box | null {
  const words = (ids ?? []).map((id) => byId.get(id)).filter((w): w is OcrWord => !!w);
  if (!words.length) return null;
  const perPage = new Map<number, OcrWord[]>();
  for (const w of words) perPage.set(w.page, [...(perPage.get(w.page) ?? []), w]);
  const [page, ws] = [...perPage.entries()].sort((a, b) => b[1].length - a[1].length || a[0] - b[0])[0];
  const x0 = Math.min(...ws.map((w) => w.box.x));
  const y0 = Math.min(...ws.map((w) => w.box.y));
  const x1 = Math.max(...ws.map((w) => w.box.x + w.box.w));
  const y1 = Math.max(...ws.map((w) => w.box.y + w.box.h));
  const r = (n: number) => Math.round(n * 10000) / 10000;
  return { page, x: r(x0), y: r(y0), w: r(x1 - x0), h: r(y1 - y0) };
}

// ─── Numbers ────────────────────────────────────────────────────────

const foldDigits = (s: string) =>
  s.replace(/[٠-٩]/g, (c) => String(c.charCodeAt(0) - 0x0660)).replace(/[۰-۹]/g, (c) => String(c.charCodeAt(0) - 0x06f0));

/**
 * "1 500,00" / "1.500,00" / "1,500.00" / "1500" / "٣٥٠" -> number. Currency words and spaces are
 * ignored. A lone "." or "," followed by exactly 3 digits (and 1-3 before) is a thousands mark.
 */
export function parseAmount(raw: string | null | undefined): number | null {
  if (!raw) return null;
  let s = foldDigits(raw).replace(/٫/g, ",").replace(/٬/g, ",");
  s = s.replace(/(da|dzd|dinars?|دج|د\.ج)/gi, "").replace(/[\s  ]/g, "");
  s = s.replace(/[^0-9.,-]/g, "");
  if (!/\d/.test(s)) return null;
  const neg = s.startsWith("-");
  s = s.replace(/-/g, "");
  const lastDot = s.lastIndexOf(".");
  const lastComma = s.lastIndexOf(",");
  let decimalAt = -1;
  if (lastDot >= 0 && lastComma >= 0) decimalAt = Math.max(lastDot, lastComma);
  else if (lastDot >= 0 || lastComma >= 0) {
    const sep = lastDot >= 0 ? "." : ",";
    const count = s.split(sep).length - 1;
    const at = s.lastIndexOf(sep);
    const after = s.length - at - 1;
    // "1,500" / "12.345" (single mark, 3 digits after, short head) = thousands; "1.234.567" too.
    const thousands = count > 1 || (after === 3 && at > 0 && at <= 3);
    decimalAt = thousands ? -1 : at;
  }
  const intPart = (decimalAt >= 0 ? s.slice(0, decimalAt) : s).replace(/[.,]/g, "");
  const frac = decimalAt >= 0 ? s.slice(decimalAt + 1).replace(/[.,]/g, "") : "";
  if (!intPart && !frac) return null;
  const n = Number(`${intPart || "0"}${frac ? "." + frac : ""}`);
  return Number.isFinite(n) ? (neg ? -n : n) : null;
}

/** Plain-text value of the OCR words with these ids, left to right. */
function wordsText(ids: readonly number[], byId: ReadonlyMap<number, OcrWord>): string {
  return ids
    .map((id) => byId.get(id))
    .filter((w): w is OcrWord => !!w)
    .sort((a, b) => a.page - b.page || a.box.x - b.box.x)
    .map((w) => w.text)
    .join(" ");
}

/** false = OCR read a different number than the AI; true = same or nothing to compare. */
export function digitsAgree(
  aiValue: number | null,
  ids: readonly number[] | undefined,
  byId: ReadonlyMap<number, OcrWord>
): boolean {
  if (aiValue == null || !ids?.length || !byId.size) return true;
  const ocr = parseAmount(wordsText(ids, byId));
  if (ocr == null) return true;
  return Math.abs(ocr - aiValue) <= DIGIT_TOLERANCE;
}

// ─── Pack sizes ─────────────────────────────────────────────────────

const PACK_WORDS = "pk|pck|pcks|pack|packs|pqt|paquet|crt|crtn|ctn|carton|cartons|colis|bte|boite|boîte|box|علبة|كرتون|كارتون|باكيت|حزمة|رزمة|صندوق";
const PACK_AFTER_WORD = new RegExp(`(?:^|[\\s(\\[/-])(?:${PACK_WORDS})\\s*[x×*:/]?\\s*(\\d{1,4})(?!\\d)(?![\\d.,]*\\s*(?:ml|cl|l|g|gr|kg|mg|cm|mm|m)\\b)`, "iu");
const X_NUMBER = /(?:^|[\s(\[/-])[x×*]\s*(\d{1,4})(?!\d)(?![\d.,]*\s*(?:ml|cl|l|g|gr|kg|mg|cm|mm|m)\b)(?=$|[\s)\]/,.-])/iu;
const NUMBER_X = /(?:^|[\s(\[/-])(\d{1,4})\s*[x×*]\s*(?:pk|pck|pcs|pc|pi[èe]ces?|bt|btl|bouteilles?|u|units?|قطعة)\b/iu;

/** Units per pack named in a line ("COCA PK×6", "Lait CRT 12", "eau x24", "علبة 6"); 1 when none. */
export function parsePackSize(name: string | null | undefined): number {
  if (!name) return 1;
  const s = foldDigits(name);
  for (const re of [PACK_AFTER_WORD, NUMBER_X, X_NUMBER]) {
    const m = re.exec(s);
    if (m) {
      const n = Number(m[1]);
      if (Number.isInteger(n) && n >= 2 && n <= 1000) return n;
    }
  }
  return 1;
}

/** quantity (packs) x pack -> sale units; price per pack / pack -> cost per unit. */
export function applyPack(
  quantity: number | null,
  unitPrice: number | null,
  pack: number
): { unit_quantity: number | null; unit_cost: number | null } {
  const p = pack > 0 ? pack : 1;
  return {
    unit_quantity: quantity == null ? null : round3(quantity * p),
    unit_cost: unitPrice == null ? null : round2(unitPrice / p),
  };
}

// ─── Lines ──────────────────────────────────────────────────────────

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

export function reconcileLine(ai: AiLine, index: number, byId: ReadonlyMap<number, OcrWord>): ReconciledLine {
  const flags: LineFlag[] = [];
  let quantity = num(ai.quantity);
  let unit_price = num(ai.unit_price);
  const line_total = num(ai.line_total);

  // Only a line total shown: derive the missing side when it divides cleanly.
  if (unit_price == null && line_total != null && quantity != null && quantity > 0) unit_price = round2(line_total / quantity);
  if (quantity == null && line_total != null && unit_price != null && unit_price > 0) {
    const q = line_total / unit_price;
    if (Math.abs(q - Math.round(q)) < 0.01 && q > 0) quantity = Math.round(q);
    flags.push("qty_unsure");
  }

  if (!digitsAgree(num(ai.quantity), ai.quantity_ids, byId)) flags.push("qty_unsure");
  if (!digitsAgree(num(ai.unit_price), ai.unit_price_ids, byId)) flags.push("price_unsure");
  if (!digitsAgree(line_total, ai.line_total_ids, byId) && !flags.includes("price_unsure")) flags.push("price_unsure");

  if (quantity != null && unit_price != null && line_total != null && Math.abs(quantity * unit_price - line_total) > TOTAL_TOLERANCE) {
    flags.push("total_mismatch");
  }
  if (!ai.raw_name?.trim() || (quantity == null && unit_price == null && line_total == null)) flags.push("unreadable");
  if (quantity != null && quantity <= 0) flags.push("qty_unsure");
  if (unit_price == null && line_total == null && !flags.includes("unreadable")) flags.push("price_unsure");

  const pack_size = parsePackSize(ai.raw_name);
  const { unit_quantity, unit_cost } = applyPack(quantity, unit_price, pack_size);
  return {
    id: `l${index + 1}`,
    raw_name: (ai.raw_name ?? "").trim(),
    barcode: ai.barcode?.trim() || null,
    quantity,
    unit_price,
    line_total,
    pack_size,
    unit_quantity,
    unit_cost,
    box: boxFromWordIds(ai.word_ids, byId),
    flags: [...new Set(flags)],
  };
}

// ─── Totals ─────────────────────────────────────────────────────────

/** Sum of the lines (line total, else qty x price), and whether it equals the invoice's HT or TTC. */
export function checkLinesTotal(
  lines: Pick<ReconciledLine, "quantity" | "unit_price" | "line_total">[],
  totals: { total_ht: number | null; total_ttc: number | null }
): { lines_total: number; lines_match_total: boolean | null } {
  const sum = round2(
    lines.reduce((t, l) => t + (l.line_total ?? (l.quantity != null && l.unit_price != null ? l.quantity * l.unit_price : 0)), 0)
  );
  const targets = [totals.total_ht, totals.total_ttc].filter((v): v is number => v != null);
  if (!targets.length) return { lines_total: sum, lines_match_total: null };
  return { lines_total: sum, lines_match_total: targets.some((t) => Math.abs(t - sum) <= TOTAL_TOLERANCE) };
}

const cleanText = (v: string | null | undefined) => (v && v.trim() ? v.trim() : null);

/** A valid YYYY-MM-DD, else null (also accepts DD/MM/YYYY the model may leave as read). */
export function normalizeDate(v: string | null | undefined): string | null {
  const s = cleanText(v);
  if (!s) return null;
  let y: number, m: number, d: number;
  let r = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(s);
  if (r) [y, m, d] = [+r[1], +r[2], +r[3]];
  else if ((r = /^(\d{1,2})[/.\-](\d{1,2})[/.\-](\d{2}|\d{4})$/.exec(foldDigits(s)))) {
    [d, m, y] = [+r[1], +r[2], +r[3] < 100 ? 2000 + +r[3] : +r[3]];
  } else return null;
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return null;
  return `${String(y).padStart(4, "0")}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

export function reconcileHeader(ai: AiInvoice, byId: ReadonlyMap<number, OcrWord>): ReconciledHeader {
  const boxes: ReconciledHeader["boxes"] = {};
  const put = (k: keyof ReconciledHeader["boxes"], ids: number[]) => {
    const b = boxFromWordIds(ids, byId);
    if (b) boxes[k] = b;
  };
  put("supplier", ai.supplier.word_ids);
  put("invoice_number", ai.invoice_number.word_ids);
  put("invoice_date", ai.invoice_date.word_ids);
  put("totals", ai.totals.word_ids);
  const money = (v: number | null) => (v == null ? null : round2(v));
  return {
    supplier_name: cleanText(ai.supplier.name),
    supplier_tax_id: cleanText(ai.supplier.tax_id),
    supplier_rc: cleanText(ai.supplier.rc),
    supplier_phone: cleanText(ai.supplier.phone),
    invoice_number: cleanText(ai.invoice_number.value),
    invoice_date: normalizeDate(ai.invoice_date.value),
    total_ht: money(ai.totals.total_ht),
    total_tva: money(ai.totals.total_tva),
    total_ttc: money(ai.totals.total_ttc),
    tva_rate: ai.totals.tva_rate,
    amount_paid: money(ai.totals.amount_paid),
    boxes,
  };
}

/** Normalised key of a raw line name for the alias memory. */
export const rawKey = (name: string) => normalizeSearch(name).replace(/[^\p{L}\p{N} ]/gu, " ").replace(/\s+/g, " ").trim();

export function reconcile(ai: AiInvoice, words: OcrWord[]) {
  const byId = new Map(words.map((w) => [w.id, w]));
  const header = reconcileHeader(ai, byId);
  const lines = ai.lines.map((l, i) => reconcileLine(l, i, byId));
  return { header, lines, ...checkLinesTotal(lines, header) };
}
