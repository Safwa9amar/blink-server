import { createHash } from "node:crypto";
import { z } from "zod";
import type { StaffRole } from "../middleware/staff-roles";

export type { StaffRole };

/** Who is calling — resolved by the /mcp auth middleware. */
export interface McpContext {
  tokenId: string | null; // null when authenticated with a Supabase staff JWT
  user: { id: string; first_name: string | null; last_name: string | null; staff_role: StaffRole };
  staffRole: StaffRole;
}

export interface ToolResult {
  /** Serialised as JSON text + structuredContent. Must be a plain object. */
  data: Record<string, unknown>;
  /** For the audit log. */
  rowCount?: number;
}

export interface ToolDef<S extends z.ZodRawShape = z.ZodRawShape> {
  name: string;
  title: string;
  description: string;
  input: S;
  /** Allowlist of staff roles. Omitted = every staff role. super_admin always passes. */
  roles?: StaffRole[];
  handler: (args: z.infer<z.ZodObject<S>>, ctx: McpContext) => Promise<ToolResult>;
  /**
   * Set on mutating tools (built with defineWriteTool). Write tools are dry-run
   * unless `confirm: true`, need a `reason`, have their own rate limit, are
   * hidden when MCP_WRITES=off, and are NEVER given to the dashboard assistant.
   */
  write?: { destructive: boolean; idempotent: boolean };
}

export function defineTool<S extends z.ZodRawShape>(def: ToolDef<S>): ToolDef<S> {
  return def;
}

export const reasonField = z
  .string()
  .trim()
  .min(3)
  .max(240)
  .describe("Why you are doing this (shown in the audit log). Quote the ticket/request when there is one.");
export const confirmField = z
  .boolean()
  .optional()
  .describe("Omit/false = DRY RUN: nothing changes, returns what would change + a confirm_token. true = apply (needs confirm_token).");
export const confirmTokenField = z
  .string()
  .max(64)
  .optional()
  .describe("With confirm=true: the confirm_token from the dry run of this exact call.");

/** Input names the framework owns; a tool may not declare them itself. */
export const RESERVED_WRITE_INPUTS = ["reason", "confirm", "confirm_token"] as const;

type WriteShape<S extends z.ZodRawShape> = S & {
  reason: typeof reasonField;
  confirm: typeof confirmField;
  confirm_token: typeof confirmTokenField;
};
type WriteArgs<S extends z.ZodRawShape> = z.infer<z.ZodObject<S>> & { reason: string };

export interface WriteToolDef<S extends z.ZodRawShape> {
  name: string;
  title: string;
  /** <= 300 chars incl. the dry-run suffix added here; say what changes and who is notified. */
  description: string;
  input: S;
  /** Required for write tools: be explicit about who may act. super_admin always passes. */
  roles: StaffRole[];
  /** Deletes/reverses/rejects or moves money. Default false. */
  destructive?: boolean;
  /** Applying twice == applying once. Default false. */
  idempotent?: boolean;
  /**
   * Validate + load current state WITHOUT changing anything. Throw (short, human
   * message) when the action is not allowed in the current state. Return what
   * would change, e.g. { current: {...}, would: {...}, side_effects: ["notifies the rider"] }.
   */
  preview: (args: WriteArgs<S>, ctx: McpContext) => Promise<Record<string, unknown>>;
  /**
   * Perform the change. The framework has just re-run `preview` and checked it
   * still matches what the caller confirmed; that fresh preview is passed in so
   * apply can use its values (versions, updated_at, paths) as compare-and-set
   * guards. The underlying write must still be conditional where it can be.
   */
  apply: (args: WriteArgs<S>, ctx: McpContext, preview: Record<string, unknown>) => Promise<ToolResult>;
}

const DRY_RUN_SUFFIX = " Dry-run unless confirm=true.";

/** JSON with object keys sorted, so equal values always hash the same. */
export function stableStringify(v: unknown): string {
  if (v === undefined) return "null";
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(",")}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o)
    .filter((k) => o[k] !== undefined)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${stableStringify(o[k])}`)
    .join(",")}}`;
}

/**
 * Binds a confirm to the dry run the caller saw: same tool, same caller, same
 * arguments (minus reason/confirm) and the same preview. If anything moved in
 * between (state or args) the token no longer matches and nothing is applied.
 */
export function confirmTokenFor(tool: string, userId: string, args: Record<string, unknown>, preview: Record<string, unknown>): string {
  const rest = Object.fromEntries(Object.entries(args).filter(([k]) => !(RESERVED_WRITE_INPUTS as readonly string[]).includes(k)));
  return createHash("sha256").update(stableStringify({ tool, userId, args: rest, preview })).digest("hex").slice(0, 24);
}

/** A mutating tool: dry-run by default, applies only with `confirm: true` + the dry run's token. */
export function defineWriteTool<S extends z.ZodRawShape>(def: WriteToolDef<S>): ToolDef<WriteShape<S>> {
  const clash = RESERVED_WRITE_INPUTS.filter((k) => k in def.input);
  if (clash.length) throw new Error(`${def.name}: input name(s) ${clash.join(", ")} are reserved by defineWriteTool; rename them`);
  const input = { ...def.input, reason: reasonField, confirm: confirmField, confirm_token: confirmTokenField } as WriteShape<S>;
  return {
    name: def.name,
    title: def.title,
    description: `${def.description}${DRY_RUN_SUFFIX}`,
    input,
    roles: def.roles,
    write: { destructive: def.destructive ?? false, idempotent: def.idempotent ?? false },
    handler: async (args, ctx) => {
      const a = args as WriteArgs<S> & { confirm?: boolean; confirm_token?: string };
      const preview = await def.preview(a, ctx);
      const token = confirmTokenFor(def.name, ctx.user.id, a as Record<string, unknown>, preview);
      if (a.confirm !== true) {
        return {
          data: {
            dry_run: true,
            ...preview,
            confirm_token: token,
            next: "Nothing changed. Show this to the user; to apply, call again with the same arguments, confirm: true and this confirm_token.",
          },
          rowCount: 0,
        };
      }
      if (!a.confirm_token) {
        throw new Error("confirm=true needs the confirm_token from a dry run of this exact call. Nothing was applied; dry-run first.");
      }
      if (a.confirm_token !== token) {
        throw new Error(
          "Nothing was applied: the data or the arguments changed since that dry run. Dry-run again, show the user the new result, then confirm with the new confirm_token."
        );
      }
      const res = await def.apply(a, ctx, preview);
      return { data: { applied: true, ...res.data }, rowCount: res.rowCount };
    },
  };
}

/** Kill switch: MCP_WRITES=off hides every write tool (reads keep working). */
export function writesEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return (env.MCP_WRITES ?? "on").toLowerCase() !== "off";
}

export const isWriteTool = (t: Pick<ToolDef, "write">) => Boolean(t.write);

export function toolAllowed(tool: Pick<ToolDef, "roles">, role: StaffRole): boolean {
  if (role === "super_admin") return true;
  if (!tool.roles) return true;
  return tool.roles.includes(role);
}

export function toolsForRole<T extends Pick<ToolDef, "roles">>(tools: readonly T[], role: StaffRole): T[] {
  return tools.filter((t) => toolAllowed(t, role));
}
