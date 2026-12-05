import type { Context } from "hono";
import { createThrottle } from "../../../lib/invoice-scan/throttle";
import { ScanError } from "../../../lib/invoice-scan/types";
import type { Principal } from "../../../lib/invoice-scan/pipeline";
import { getPos } from "../../../middleware/pos-auth";

/** 60 scans per store per hour — the OCR + AI call is the costly part. */
export const storeScanThrottle = createThrottle(60, 60 * 60 * 1000);
/** Phone page: per link token, not per IP: the POS calls these from its server, so every phone shares Vercel's IP. */
export const phoneThrottle = createThrottle(30, 10 * 60 * 1000);
/** QR links minted per store per hour. */
export const linkThrottle = createThrottle(30, 60 * 60 * 1000);

export function principal(c: Context<any>): Principal {
  return {
    storeId: getPos(c).storeId,
    staffId: getPos(c).staff?.id ?? null,
    actorId: (c.get("userId") as string | undefined) ?? null,
  };
}

/** HTTP body of a ScanError (`scan_id` points at the failed row kept for a 502). */
export function scanErrorBody(e: ScanError) {
  return { error: e.message, code: e.code, ...(e.scanId ? { scan_id: e.scanId } : {}) };
}

export const clientIp = (c: Context<any>) =>
  c.req.header("cf-connecting-ip") ?? c.req.header("x-forwarded-for")?.split(",")[0]?.trim() ?? "unknown";
