import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { RateLimiter } from "../lib/mcp-util";
import { auditToolCall, auditToolCallAwait } from "./audit";
import { toolAllowed, toolsForRole, writesEnabled, type McpContext, type ToolDef } from "./registry";
import { ALL_TOOLS } from "./tools";
import { VERSION } from "./version";

const MCP_INTRO = `Blink is an Algerian delivery super-app (all money is in Algerian dinars, DZD; timezone Africa/Algiers). \
App users have a role: customer, rider, merchant or agent (agents run Blink Cash deposit/withdraw shops); staff have a separate staff_role. \
Orders cover merchant store deliveries, shopper, courier parcels and rides; riders get a trip per accepted job.`;

const MCP_WRITES_TEXT = `Read tools are curated and side-effect free. WRITE tools (readOnlyHint=false) change live data: they need a reason and are a DRY RUN unless confirm=true. \
Always dry-run first, show the user exactly what will change, and only confirm after they explicitly agree. Every call is audited and limited to your staff role.`;

/** How to find things — shared by MCP clients and the dashboard assistant. */
export const MCP_USAGE = `Start with find_users (name, phone, email or BK-xx-###### id) to get uuids, then use the detail tools (get_user, list_orders, get_order, get_wallet, ...). \
Lists return newest first with limit (max 50) and offset/next_offset paging. Use ops_summary for counts instead of paging through lists.`;

export const MCP_INSTRUCTIONS = `${MCP_INTRO}

${MCP_WRITES_TEXT} \
${MCP_USAGE}`;

/** MCP_INSTRUCTIONS without the confirm=true protocol (the dashboard assistant confirms through its own UI). */
export const ASSISTANT_BASE_INSTRUCTIONS = `${MCP_INTRO}

${MCP_USAGE}`;

const MAX_CALLS_PER_MIN = 120;
const limiter = new RateLimiter(MAX_CALLS_PER_MIN, 60_000);
// Applied writes (confirm=true) get their own, much tighter budget.
// Per instance (in-memory); with both Render instances the effective cap is ~2x.
const MAX_WRITES_PER_MIN = 10;
const writeLimiter = new RateLimiter(MAX_WRITES_PER_MIN, 60_000);

function text(obj: unknown, isError = false) {
  return { content: [{ type: "text" as const, text: JSON.stringify(obj) }], ...(isError ? { isError: true } : {}) };
}

function availableTo(roles: readonly string[] | undefined): string {
  if (!roles) return "";
  const rest = roles.filter((r) => r !== "super_admin");
  return rest.length ? ` Available to: super_admin, ${rest.join(", ")}.` : " Available to: super_admin only.";
}

/** Build an McpServer exposing only the tools `ctx.staffRole` may use. */
export function buildMcpServer(ctx: McpContext, tools: readonly ToolDef<any>[] = ALL_TOOLS): McpServer {
  const server = new McpServer({ name: "blink-staff", version: VERSION }, { instructions: MCP_INSTRUCTIONS });

  const visible = toolsForRole(tools, ctx.staffRole).filter((t) => !t.write || writesEnabled());
  for (const tool of visible) {
    server.registerTool(
      tool.name,
      {
        title: tool.title,
        description: `${tool.description}${availableTo(tool.roles)}`,
        inputSchema: tool.input,
        annotations: tool.write
          ? { readOnlyHint: false, destructiveHint: tool.write.destructive, idempotentHint: tool.write.idempotent, openWorldHint: false }
          : { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      },
      async (args: Record<string, unknown>) => {
        const started = performance.now();
        const applying = Boolean(tool.write) && (args as { confirm?: unknown }).confirm === true;
        // Applied writes are audited synchronously; everything else fire-and-forget.
        const done = (ok: boolean, extra: { error?: string; rowCount?: number } = {}) => {
          const e = { tool: tool.name, args, ok, durationMs: performance.now() - started, ...extra };
          return applying ? auditToolCallAwait(ctx, e) : (auditToolCall(ctx, e), Promise.resolve());
        };

        // Re-check (defence in depth — the tool is only registered when allowed).
        if (!toolAllowed(tool, ctx.staffRole)) {
          done(false, { error: "forbidden" });
          return text({ error: `Your staff role (${ctx.staffRole}) cannot use ${tool.name}.` }, true);
        }
        const key = ctx.tokenId ?? `user:${ctx.user.id}`;
        if (!limiter.take(key)) {
          done(false, { error: "rate_limited" });
          return text({ error: `Rate limit: max ${MAX_CALLS_PER_MIN} tool calls per minute. Slow down and retry.` }, true);
        }
        if (applying && !writeLimiter.take(key)) {
          done(false, { error: "write_rate_limited" });
          return text({ error: `Rate limit: max ${MAX_WRITES_PER_MIN} applied writes per minute. Slow down and retry.` }, true);
        }
        try {
          const res = await tool.handler(args, ctx);
          await done(true, { rowCount: res.rowCount });
          return { ...text(res.data), structuredContent: res.data };
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          await done(false, { error: message });
          return text({ error: message }, true);
        }
      }
    );
  }
  return server;
}
