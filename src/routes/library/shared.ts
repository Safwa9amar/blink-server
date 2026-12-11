// Shared helpers/constants for the library scraper endpoints.

import { timingSafeEqual } from "crypto";
import { join } from "path";
import type { Context, Next } from "hono";
import { env } from "../../config/env";

export const OUTPUT_DIR = join(process.cwd(), "data", "library");

/** Constant-time string compare (a length mismatch is rejected up front: timingSafeEqual needs equal lengths). */
export function secretsMatch(given: string | undefined, expected: string): boolean {
  if (!given) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

// Guards the (expensive) scrape / cron endpoints. Callers — e.g. the cPanel Cron Job — must send a
// matching `x-cron-secret` header. With CRON_SECRET unset the guard is open only outside production
// (dev convenience); in production it refuses with 503, like /cron/pos-offline-check.
export async function requireCronSecret(c: Context, next: Next) {
  if (!env.CRON_SECRET) {
    if (env.NODE_ENV === "production") {
      return c.json({ error: "CRON_SECRET is not configured on this server.", code: "cron_secret_not_configured" }, 503);
    }
    return next();
  }
  if (!secretsMatch(c.req.header("x-cron-secret"), env.CRON_SECRET)) {
    return c.json({ error: "Unauthorized" }, 401);
  }
  await next();
}
