// Shapes shared by the invoice-scan pipeline (the HTTP payload is validated in validators/pos-invoice-scans.ts).

/** Normalised 0..1 box; `page` is 0-based. */
export type Box = { page: number; x: number; y: number; w: number; h: number };

/** One OCR word. `id` is 1-based and unique across all pages of a scan. */
export interface OcrWord {
  id: number;
  page: number;
  text: string;
  box: Box;
}

export type LineFlag = "qty_unsure" | "price_unsure" | "total_mismatch" | "unreadable";

/** What the vision LLM returns (after validation); every `*_ids` lists OCR word ids. */
export interface AiInvoice {
  is_invoice: boolean;
  supplier: { name: string | null; tax_id: string | null; rc: string | null; phone: string | null; word_ids: number[] };
  invoice_number: { value: string | null; word_ids: number[] };
  invoice_date: { value: string | null; word_ids: number[] };
  totals: {
    total_ht: number | null;
    total_tva: number | null;
    total_ttc: number | null;
    tva_rate: number | null;
    amount_paid: number | null;
    word_ids: number[];
  };
  lines: AiLine[];
}

export interface AiLine {
  raw_name: string;
  barcode: string | null;
  quantity: number | null;
  unit_price: number | null;
  line_total: number | null;
  word_ids: number[];
  quantity_ids: number[];
  unit_price_ids: number[];
  line_total_ids: number[];
}

/** A line after reconciliation (no product match yet). */
export interface ReconciledLine {
  id: string;
  raw_name: string;
  barcode: string | null;
  quantity: number | null;
  unit_price: number | null;
  line_total: number | null;
  pack_size: number;
  unit_quantity: number | null;
  unit_cost: number | null;
  box: Box | null;
  flags: LineFlag[];
}

export interface ReconciledHeader {
  supplier_name: string | null;
  supplier_tax_id: string | null;
  supplier_rc: string | null;
  supplier_phone: string | null;
  invoice_number: string | null;
  invoice_date: string | null;
  total_ht: number | null;
  total_tva: number | null;
  total_ttc: number | null;
  tva_rate: number | null;
  amount_paid: number | null;
  boxes: Partial<Record<"supplier" | "invoice_number" | "invoice_date" | "totals", Box>>;
}

export type ScanStatus = "ready" | "failed" | "saved" | "discarded";
export type ScanSource = "upload" | "camera" | "phone";

/** The scan payload of the API (see the spec). `result` in the DB is this minus id/status/error/source/created_at and page urls. */
export interface InvoiceScan {
  id: string;
  status: ScanStatus;
  error: string | null;
  source: ScanSource;
  created_at: string;
  pages: { url: string; width: number; height: number }[];
  ocr_used: boolean;
  kind_suggestion: "supplier" | "direct";
  header: ReconciledHeader;
  supplier_match: {
    supplier_id: string;
    name: string;
    phone: string | null;
    balance: number;
    by: "tax_id" | "phone" | "name";
  } | null;
  checks: {
    lines_total: number;
    lines_match_total: boolean | null;
    duplicate: { kind: "supplier" | "direct"; id: string; invoice_number: string; date: string } | null;
  };
  lines: (Omit<ReconciledLine, "barcode"> & { match: import("./match").LineMatch })[];
}

export class ScanError extends Error {
  /** The failed scan row kept for the user (502s), if one exists. */
  scanId?: string;
  constructor(
    message: string,
    readonly status: 400 | 404 | 409 | 410 | 429 | 501 | 502,
    readonly code: string
  ) {
    super(message);
    this.name = "ScanError";
  }
}
