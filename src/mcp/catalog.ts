import { z } from "zod";
import { RESERVED_WRITE_INPUTS, toolAllowed, writesEnabled, type StaffRole, type ToolDef } from "./registry";
import { ALL_TOOLS, TOOL_GROUP_OF, TOOL_GROUPS, type ToolGroup } from "./tools";

// Read-only description of the staff MCP tools for the dashboard's catalog
// (Blink Server → MCP). Metadata only: names, descriptions, roles, inputs.

export interface CatalogParam {
  name: string;
  required: boolean;
  /** JSON-schema type ("string", "integer", "array", …), "enum", or "any". */
  type: string;
  description: string | null;
  enum?: (string | number)[];
}

export interface CatalogTool {
  name: string;
  title: string;
  description: string;
  group: ToolGroup;
  /** null = every staff role. super_admin can always use every tool. */
  roles: StaffRole[] | null;
  write: { destructive: boolean; idempotent: boolean } | null;
  /** Tool-specific inputs; write tools' reason/confirm/confirm_token are implied by `write`. */
  params: CatalogParam[];
  /** Whether the caller's role may call it. */
  allowed: boolean;
}

export interface ToolCatalog {
  groups: readonly ToolGroup[];
  writes_enabled: boolean;
  tools: CatalogTool[];
}

type JsonSchema = {
  type?: string | string[];
  enum?: unknown[];
  description?: string;
  anyOf?: JsonSchema[];
  oneOf?: JsonSchema[];
  properties?: Record<string, JsonSchema>;
  required?: string[];
};

function paramType(s: JsonSchema): { type: string; enum?: (string | number)[] } {
  if (Array.isArray(s.enum)) {
    return { type: "enum", enum: s.enum.filter((v): v is string | number => typeof v === "string" || typeof v === "number") };
  }
  if (typeof s.type === "string") return { type: s.type };
  if (Array.isArray(s.type)) return { type: s.type.filter((t) => t !== "null").join(" | ") || "any" };
  const alts = (s.anyOf ?? s.oneOf ?? []).filter((a) => a.type !== "null");
  if (alts.length === 1) return paramType(alts[0]);
  if (alts.length > 1) return { type: alts.map((a) => paramType(a).type).join(" | ") };
  return { type: "any" };
}

const RESERVED = new Set<string>(RESERVED_WRITE_INPUTS);

export function toolParams(def: Pick<ToolDef, "input" | "write">): CatalogParam[] {
  let schema: JsonSchema;
  try {
    schema = z.toJSONSchema(z.object(def.input), { io: "input", unrepresentable: "any" }) as JsonSchema;
  } catch {
    return Object.keys(def.input)
      .filter((k) => !(def.write && RESERVED.has(k)))
      .map((name) => ({ name, required: false, type: "any", description: null }));
  }
  const required = new Set(schema.required ?? []);
  return Object.entries(schema.properties ?? {})
    .filter(([name]) => !(def.write && RESERVED.has(name)))
    .map(([name, p]) => ({
      name,
      required: required.has(name),
      ...paramType(p),
      description: p.description ?? null,
    }));
}

// Tool metadata is static per process: build the role-independent part once.
let cached: Omit<CatalogTool, "allowed">[] | null = null;

function staticCatalog(): Omit<CatalogTool, "allowed">[] {
  cached ??= ALL_TOOLS.map((t) => ({
    name: t.name,
    title: t.title,
    description: t.description,
    group: TOOL_GROUP_OF.get(t.name) ?? "core",
    roles: t.roles ? [...t.roles] : null,
    write: t.write ? { ...t.write } : null,
    params: toolParams(t),
  }));
  return cached;
}

export function toolCatalog(role: StaffRole, env: Record<string, string | undefined> = process.env): ToolCatalog {
  return {
    groups: TOOL_GROUPS,
    writes_enabled: writesEnabled(env),
    tools: staticCatalog().map((t) => ({ ...t, allowed: toolAllowed({ roles: t.roles ?? undefined }, role) })),
  };
}
