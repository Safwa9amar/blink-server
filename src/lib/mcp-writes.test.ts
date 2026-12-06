import assert from "node:assert/strict";
import { test } from "node:test";
import { z } from "zod";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { confirmTokenFor, defineTool, defineWriteTool, stableStringify, writesEnabled, type McpContext, type StaffRole } from "../mcp/registry";
import { buildMcpServer } from "../mcp/server";
import { ALL_TOOLS, READ_TOOLS } from "../mcp/tools";
import { buildAssistantTools } from "./assistant";

function ctx(role: StaffRole): McpContext {
  return { tokenId: null, user: { id: "00000000-0000-0000-0000-000000000000", first_name: "T", last_name: "T", staff_role: role }, staffRole: role };
}

function fakeWrite() {
  const calls = { preview: 0, apply: 0, value: 1 };
  const tool = defineWriteTool({
    name: "fake_write",
    title: "Fake write",
    description: "Sets a thing.",
    roles: ["ops_admin"],
    destructive: true,
    input: { thing_id: z.string().uuid() },
    preview: async (a) => {
      calls.preview++;
      return { current: { thing_id: a.thing_id, value: calls.value }, would: { value: 2 } };
    },
    apply: async (a, _ctx, preview) => {
      calls.apply++;
      assert.deepEqual((preview as any).current.value, calls.value, "apply gets the fresh preview");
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

test("write tool: dry-run by default, applies only with confirm=true + the dry run's token", async () => {
  const { tool, read, calls } = fakeWrite();
  const c = await connect("ops_admin", [tool, read]);
  const dry: any = await c.callTool({ name: "fake_write", arguments: { thing_id: ID, reason: "ticket 42" } });
  assert.ok(!dry.isError);
  assert.equal(dry.structuredContent.dry_run, true);
  assert.deepEqual(dry.structuredContent.would, { value: 2 });
  const token = dry.structuredContent.confirm_token;
  assert.match(token, /^[0-9a-f]{24}$/);
  assert.equal(calls.apply, 0);

  // confirm without a token: refused, nothing applied
  const noTok: any = await c.callTool({ name: "fake_write", arguments: { thing_id: ID, reason: "ticket 42", confirm: true } });
  assert.ok(noTok.isError);
  assert.equal(calls.apply, 0);

  // a different reason is fine (not part of the binding)
  const done: any = await c.callTool({ name: "fake_write", arguments: { thing_id: ID, reason: "ticket 42 (ok'd)", confirm: true, confirm_token: token } });
  assert.ok(!done.isError, JSON.stringify(done.content));
  assert.equal(done.structuredContent.applied, true);
  assert.equal(calls.apply, 1);
  await c.close();
});

test("write tool: token refuses changed state, other args, other callers", async () => {
  const { tool, calls } = fakeWrite();
  const c = await connect("ops_admin", [tool]);
  const dry: any = await c.callTool({ name: "fake_write", arguments: { thing_id: ID, reason: "ticket 42" } });
  const token = dry.structuredContent.confirm_token;

  const otherArgs: any = await c.callTool({
    name: "fake_write",
    arguments: { thing_id: "22222222-2222-4222-8222-222222222222", reason: "ticket 42", confirm: true, confirm_token: token },
  });
  assert.ok(otherArgs.isError);

  calls.value = 5; // someone changed the thing since the dry run
  const stale: any = await c.callTool({ name: "fake_write", arguments: { thing_id: ID, reason: "ticket 42", confirm: true, confirm_token: token } });
  assert.ok(stale.isError);
  assert.match(stale.content[0].text, /changed since that dry run/);
  assert.equal(calls.apply, 0);
  await c.close();

  const p = { current: { a: 1 } };
  assert.notEqual(confirmTokenFor("t", "u1", { x: 1 }, p), confirmTokenFor("t", "u2", { x: 1 }, p));
  assert.equal(confirmTokenFor("t", "u1", { x: 1, reason: "a", confirm: true }, p), confirmTokenFor("t", "u1", { x: 1, reason: "b" }, p));
});

test("stableStringify sorts keys and drops undefined", () => {
  assert.equal(stableStringify({ b: 1, a: [{ d: 2, c: undefined }] }), '{"a":[{"d":2}],"b":1}');
  assert.equal(stableStringify({ a: 1, b: 2 }), stableStringify({ b: 2, a: 1 }));
});

test("defineWriteTool refuses tool inputs named reason/confirm/confirm_token", () => {
  assert.throws(
    () =>
      defineWriteTool({
        name: "bad",
        title: "Bad",
        description: "x",
        roles: ["ops_admin"],
        input: { reason: z.string() },
        preview: async () => ({}),
        apply: async () => ({ data: {} }),
      }),
    /reserved/
  );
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
  assert.deepEqual(Object.keys((w.inputSchema as any).properties).sort(), ["confirm", "confirm_token", "reason", "thing_id"]);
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

test("assistant gets write tools only when MCP writes are on, and only as proposals", async () => {
  const { assistantToolSet } = await import("./assistant");
  assert.equal(assistantToolSet({ MCP_WRITES: "off" }), READ_TOOLS);
  assert.equal(assistantToolSet({}), ALL_TOOLS);
  const { tool, read } = fakeWrite();
  const tools = buildAssistantTools("super_admin", [tool, read]);
  const w = tools.find((t) => t.type === "function" && t.function.name === "fake_write");
  assert.ok(w && w.type === "function");
  const props = (w.function.parameters as { properties: Record<string, unknown> }).properties;
  assert.deepEqual(Object.keys(props).sort(), ["reason", "thing_id"]);
  assert.ok(READ_TOOLS.every((t) => !t.write));
});

test("every real write tool: explicit roles, reason + confirm inputs, short description", () => {
  for (const t of ALL_TOOLS.filter((x) => x.write)) {
    assert.ok(t.roles && t.roles.length > 0, `${t.name}: write tools must list roles`);
    assert.ok("reason" in t.input && "confirm" in t.input && "confirm_token" in t.input, `${t.name}: build it with defineWriteTool`);
    assert.ok(t.description.length <= 300, `${t.name}: description is ${t.description.length} chars`);
  }
});
