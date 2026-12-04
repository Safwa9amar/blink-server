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
  .describe("Omit/false = DRY RUN: nothing changes, returns what would change. true = apply. Dry-run first, then confirm.");

type WriteShape<S extends z.ZodRawShape> = S & { reason: typeof reasonField; confirm: typeof confirmField };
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
  /** Perform the change. Must re-validate (state may have moved since the preview). */
  apply: (args: WriteArgs<S>, ctx: McpContext) => Promise<ToolResult>;
}

const DRY_RUN_SUFFIX = " Dry-run unless confirm=true.";

/** A mutating tool: dry-run by default, applies only with `confirm: true`. */
export function defineWriteTool<S extends z.ZodRawShape>(def: WriteToolDef<S>): ToolDef<WriteShape<S>> {
  const input = { ...def.input, reason: reasonField, confirm: confirmField } as WriteShape<S>;
  return {
    name: def.name,
    title: def.title,
    description: `${def.description}${DRY_RUN_SUFFIX}`,
    input,
    roles: def.roles,
    write: { destructive: def.destructive ?? false, idempotent: def.idempotent ?? false },
    handler: async (args, ctx) => {
      const a = args as WriteArgs<S> & { confirm?: boolean };
      if (a.confirm !== true) {
        const preview = await def.preview(a, ctx);
        return {
          data: { dry_run: true, ...preview, next: "Nothing changed. Show this to the user; call again with confirm: true to apply." },
          rowCount: 0,
        };
      }
      const res = await def.apply(a, ctx);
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
