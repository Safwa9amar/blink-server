// Blink POS API — mounted at /pos (src/app.ts). Helpers + conventions: ./README.md.
import { createMiddleware } from "hono/factory";
import { env } from "../../config/env";
import { posAuth } from "../../middleware/pos-auth";
import { posNotConfiguredBody } from "../../lib/pos-auth";
import type { AuthEnv } from "../../middleware/auth";
import { router } from "../../openapi";
import auth from "./auth";
import backup from "./backup";
import me from "./auth/me";
import nav from "./nav";
import cash from "./cash";
import catalog from "./catalog";
import customers from "./customers";
import finance from "./finance";
import invoiceScans from "./invoice-scans";
import invoices from "./invoices";
import flexy from "./flexy";
import orders from "./orders";
import repairs from "./repairs";
import reports from "./reports";
import sales from "./sales";
import search from "./search";
import sync from "./sync";
import zakat from "./zakat";
import settings from "./settings";
import staff from "./staff";
import suppliers from "./suppliers";
import usage from "./usage";

const app = router();

// Everything needs a POS bearer except the sign-in endpoints.
const PUBLIC = new Set(["/auth/send-otp", "/auth/verify-otp", "/auth/oauth", "/auth/select-store", "/auth/handoff", "/auth/refresh"]);
const relPath = (full: string) => {
  const p = (env.BASE_PATH && full.startsWith(env.BASE_PATH) ? full.slice(env.BASE_PATH.length) : full).replace(/^\/pos/, "");
  return p.length > 1 ? p.replace(/\/+$/, "") : p;
};
app.use(
  "/*",
  createMiddleware<AuthEnv>(async (c, next) => {
    if (c.req.method === "OPTIONS") return next();
    // Refuse before anything runs while the POS isn't configured: otherwise
    // send-otp texts a code and verify-otp burns it at Supabase, only for the
    // token step to fail.
    if (!env.POS_JWT_SECRET || !env.POS_PUBLIC_URL) return c.json(posNotConfiguredBody, 503);
    const rel = relPath(c.req.path);
    // /auth/onboarding* carries its own (pos_onboard) bearer, checked in ./auth/onboarding.ts.
    if (PUBLIC.has(rel) || rel === "/auth/onboarding" || rel.startsWith("/auth/onboarding/")) return next();
    // The phone page of an invoice scan: the single-use link token is the credential (invoice-scans/links.ts).
    if (rel.startsWith("/invoice-scans/phone/")) return next();
    return posAuth(c, next);
  })
);

app.route("/auth", auth);
app.route("/", me);
app.route("/", nav);
app.route("/staff", staff);
app.route("/cash", cash);
app.route("/catalog", catalog);
app.route("/sales", sales);
app.route("/customers", customers);
app.route("/suppliers", suppliers);
app.route("/invoice-scans", invoiceScans);
app.route("/invoices", invoices);
app.route("/repairs", repairs);
app.route("/finance", finance);
app.route("/flexy", flexy);
app.route("/reports", reports);
app.route("/settings", settings);
app.route("/orders", orders);
app.route("/search", search);
app.route("/backup", backup);
app.route("/zakat", zakat);
app.route("/sync", sync);
app.route("/usage", usage);

export default app;
