import assert from "node:assert/strict";
import { test } from "node:test";
import { z } from "zod";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { defineTool, defineWriteTool, writesEnabled, type McpContext, type StaffRole } from "../mcp/registry";
import { buildMcpServer } from "../mcp/server";
import { ALL_TOOLS, READ_TOOLS } from "../mcp/tools";
import { buildAssistantTools } from "./assistant";

function ctx(role: StaffRole): McpContext {
  return { tokenId: null, user: { id: "00000000-0000-0000-0000-000000000000", first_name: "T", last_name: "T", staff_role: role }, staffRole: role };
}

function fakeWrite() {
  const calls = { preview: 0, apply: 0 };
  const tool = defineWriteTool({
    name: "fake_write",
    title: "Fake write",
    description: "Sets a thing.",
    roles: ["ops_admin"],
    destructive: true,
    input: { thing_id: z.string().uuid() },
    preview: async (a) => {
      calls.preview++;
      return { current: { thing_id: a.thing_id, value: 1 }, would: { value: 2 } };
    },
    apply: async (a) => {
      calls.apply++;
      return { data: { thing_id: a.thing_id, value: 2, reason: a.reason }, rowCount: 1 };
    },
  });
  const read = defineTool({ name: "fake_read", title: "Fake read", description: "Reads.", input: {}, handler: async () => ({ data: { ok: true } }) });
  return { tool, read, calls };
}

async function connect(role: StaffRole, tools: any[]) {
  const server = buildMcpServer(ctx(role), tools);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  return client;
}

const ID = "11111111-1111-4111-8111-111111111111";

test("write tool: dry-run by default, applies only with confirm=true", async () => {
  const { tool, read, calls } = fakeWrite();
  const c = await connect("ops_admin", [tool, read]);
  const dry: any = await c.callTool({ name: "fake_write", arguments: { thing_id: ID, reason: "ticket 42" } });
  assert.ok(!dry.isError);
  assert.equal(dry.structuredContent.dry_run, true);
  assert.deepEqual(dry.structuredContent.would, { value: 2 });
  assert.deepEqual(calls, { preview: 1, apply: 0 });

  const done: any = await c.callTool({ name: "fake_write", arguments: { thing_id: ID, reason: "ticket 42", confirm: true } });
  assert.equal(done.structuredContent.applied, true);
  assert.equal(done.structuredContent.reason, "ticket 42");
  assert.deepEqual(calls, { preview: 1, apply: 1 });
  await c.close();
});

test("write tool: reason is required", async () => {
  const { tool, calls } = fakeWrite();
  const c = await connect("ops_admin", [tool]);
  const res: any = await c.callTool({ name: "fake_write", arguments: { thing_id: ID, confirm: true } }).catch((e) => ({ isError: true, e }));
  assert.ok(res.isError);
  assert.equal(calls.apply, 0);
  await c.close();
});

test("write tool: annotations, role gate, description suffix", async () => {
  const { tool, read } = fakeWrite();
  const ops = await connect("ops_admin", [tool, read]);
  const listed = (await ops.listTools()).tools;
  const w = listed.find((t) => t.name === "fake_write")!;
  assert.equal(w.annotations?.readOnlyHint, false);
  assert.equal(w.annotations?.destructiveHint, true);
  assert.match(w.description ?? "", /Dry-run unless confirm=true/);
  assert.deepEqual(Object.keys((w.inputSchema as any).properties).sort(), ["confirm", "reason", "thing_id"]);
  await ops.close();
  const hr = await connect("hr_admin", [tool, read]);
  assert.deepEqual((await hr.listTools()).tools.map((t) => t.name), ["fake_read"]);
  await hr.close();
});

test("MCP_WRITES=off hides write tools, keeps reads", async () => {
  assert.equal(writesEnabled({}), true);
  assert.equal(writesEnabled({ MCP_WRITES: "OFF" }), false);
  const { tool, read } = fakeWrite();
  const prev = process.env.MCP_WRITES;
  process.env.MCP_WRITES = "off";
  try {
    const c = await connect("super_admin", [tool, read]);
    assert.deepEqual((await c.listTools()).tools.map((t) => t.name), ["fake_read"]);
    await c.close();
  } finally {
    if (prev === undefined) delete process.env.MCP_WRITES;
    else process.env.MCP_WRITES = prev;
  }
});

test("assistant never gets write tools", () => {
  const { tool, read } = fakeWrite();
  const names = buildAssistantTools("super_admin", [tool, read]).map((t) => (t.type === "function" ? t.function.name : ""));
  assert.deepEqual(names, ["fake_read"]);
  assert.ok(READ_TOOLS.every((t) => !t.write));
});

test("every real write tool: explicit roles, reason + confirm inputs, short description", () => {
  for (const t of ALL_TOOLS.filter((x) => x.write)) {
    assert.ok(t.roles && t.roles.length > 0, `${t.name}: write tools must list roles`);
    assert.ok("reason" in t.input && "confirm" in t.input, `${t.name}: build it with defineWriteTool`);
    assert.ok(t.description.length <= 300, `${t.name}: description is ${t.description.length} chars`);
  }
});
