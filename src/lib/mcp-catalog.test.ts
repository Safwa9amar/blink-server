import assert from "node:assert/strict";
import { test } from "node:test";
import { z } from "zod";
import { toolCatalog, toolParams } from "../mcp/catalog";
import { defineWriteTool, toolsForRole } from "../mcp/registry";
import { ALL_TOOLS, TOOL_GROUPS, TOOL_GROUP_OF } from "../mcp/tools";

test("catalog: lists every tool once, each in a known group", () => {
  const cat = toolCatalog("super_admin");
  assert.equal(cat.tools.length, ALL_TOOLS.length);
  assert.equal(new Set(cat.tools.map((t) => t.name)).size, ALL_TOOLS.length);
  assert.equal(TOOL_GROUP_OF.size, ALL_TOOLS.length);
  for (const t of cat.tools) assert.ok((TOOL_GROUPS as readonly string[]).includes(t.group), `${t.name}: ${t.group}`);
  assert.ok(cat.tools.every((t) => t.allowed), "super_admin can use everything");
  assert.equal(
    cat.tools.filter((t) => t.write).length,
    ALL_TOOLS.filter((t) => t.write).length
  );
});

test("catalog: allowed mirrors the role filter the MCP server uses", () => {
  for (const role of ["ops_admin", "finance_admin", "support_admin", "commerce_admin", "hr_admin"] as const) {
    const allowed = toolCatalog(role).tools.filter((t) => t.allowed).map((t) => t.name);
    assert.deepEqual(allowed, toolsForRole(ALL_TOOLS, role).map((t) => t.name), role);
  }
});

test("catalog: writes_enabled follows the MCP_WRITES kill switch", () => {
  assert.equal(toolCatalog("super_admin", {}).writes_enabled, true);
  assert.equal(toolCatalog("super_admin", { MCP_WRITES: "off" }).writes_enabled, false);
});

test("catalog: params come from the zod input; write tools hide reason/confirm/confirm_token", () => {
  const w = defineWriteTool({
    name: "fake_catalog_write",
    title: "Fake",
    description: "Sets a thing.",
    roles: ["ops_admin"],
    input: {
      thing_id: z.string().uuid().describe("The thing"),
      mode: z.enum(["a", "b"]).optional(),
      limit: z.coerce.number().int().default(10),
    },
    preview: async () => ({}),
    apply: async () => ({ data: {} }),
  });
  const params = toolParams(w);
  assert.deepEqual(
    params.map((p) => p.name),
    ["thing_id", "mode", "limit"]
  );
  const byName = Object.fromEntries(params.map((p) => [p.name, p]));
  assert.equal(byName.thing_id.required, true);
  assert.equal(byName.thing_id.type, "string");
  assert.equal(byName.thing_id.description, "The thing");
  assert.equal(byName.mode.required, false);
  assert.equal(byName.mode.type, "enum");
  assert.deepEqual(byName.mode.enum, ["a", "b"]);
  assert.equal(byName.limit.required, false, "defaulted input is optional for the caller");
});

test("catalog: every real tool's inputs convert (no fallback 'any' for whole tools)", () => {
  for (const t of toolCatalog("super_admin").tools) {
    const keys = Object.keys(ALL_TOOLS.find((d) => d.name === t.name)!.input).filter(
      (k) => !(t.write && ["reason", "confirm", "confirm_token"].includes(k))
    );
    assert.deepEqual(t.params.map((p) => p.name).sort(), keys.sort(), t.name);
  }
});
