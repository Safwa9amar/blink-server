import assert from "node:assert/strict";
import { test } from "node:test";
import { z } from "zod";
import { decideProposal, parseProposal, type ProposalStore } from "./assistant-actions";
import { runAssistantTurn, type AssistantEvent } from "./assistant";
import { defineTool, defineWriteTool, type McpContext, type StaffRole } from "../mcp/registry";
import { foldMessages } from "../routes/assistant/threads";

const ctxFor = (role: StaffRole): McpContext => ({
  tokenId: null,
  user: { id: "00000000-0000-0000-0000-0000000000aa", first_name: "Sara", last_name: "B", staff_role: role },
  staffRole: role,
});

const ITEM = "11111111-1111-4111-8111-111111111111";

function fakeWorld() {
  const state = { status: "pending", applies: 0 };
  const tool = defineWriteTool({
    name: "approve_thing",
    title: "Approve thing",
    description: "Approves a pending thing.",
    roles: ["ops_admin"],
    destructive: false,
    input: { thing_id: z.string().uuid() },
    preview: async (a) => {
      if (state.status !== "pending") throw new Error(`Thing is ${state.status}, not pending.`);
      return { current: { thing_id: a.thing_id, status: state.status }, would: { status: "approved" }, side_effects: ["notifies the owner"] };
    },
    apply: async () => {
      state.applies++;
      state.status = "approved";
      return { data: { status: "approved" }, rowCount: 1 };
    },
  });
  const read = defineTool({ name: "read_thing", title: "Read", description: "r", input: {}, handler: async () => ({ data: { ok: 1 } }) });
  return { state, tool, read };
}

type Chunk = Record<string, unknown>;
function fakeProvider(rounds: Chunk[][]) {
  let n = 0;
  const create = async () => {
    const chunks = rounds[n++] ?? [];
    return (async function* () {
      for (const c of chunks) yield c;
    })();
  };
  return { getClient: () => ({ chat: { completions: { create } } }) as never };
}
const toolCall = (index: number, id: string, name: string, args: unknown) => ({
  choices: [{ delta: { tool_calls: [{ index, id, function: { name, arguments: JSON.stringify(args) } }] } }],
});

/** Run one turn where the model calls approve_thing (even trying to confirm it), return the stored tool row. */
async function proposeOnce(world: ReturnType<typeof fakeWorld>, env: Record<string, string | undefined> = {}) {
  const events: AssistantEvent[] = [];
  const res = await runAssistantTurn({
    ctx: ctxFor("ops_admin"),
    provider: fakeProvider([
      [toolCall(0, "call_1", "approve_thing", { thing_id: ITEM, reason: "owner asked", confirm: true, confirm_token: "guess" })],
      [{ choices: [{ delta: { content: "Proposed. Press Confirm." } }] }],
    ]),
    model: "m",
    history: [],
    userMessage: "approve it",
    emit: (e) => events.push(e),
    tools: [world.tool, world.read],
    env,
    audit: () => {},
  });
  return { res, events, row: res.messages.find((m) => m.role === "tool")! };
}

function memoryStore(content: string): ProposalStore & { content: () => string } {
  let cur = content;
  return {
    content: () => cur,
    load: async (threadId, callId) => (threadId === "t1" && callId === "call_1" ? { id: 7, content: cur } : null),
    swap: async (_id, expected, next) => {
      await Promise.resolve(); // let a concurrent caller interleave
      if (cur !== expected) return false;
      cur = next;
      return true;
    },
  };
}

const noLimit = { take: () => true };

test("assistant turn: a write tool call is always a dry run → stored proposal + action event", async () => {
  const world = fakeWorld();
  const { row, events } = await proposeOnce(world);
  assert.equal(world.state.applies, 0, "the model's confirm:true is ignored");
  assert.equal(world.state.status, "pending");
  const sp = parseProposal(row.content);
  assert.ok(sp, "tool row holds a proposal");
  assert.equal(sp.proposal.status, "pending");
  assert.deepEqual(sp.proposal.args, { thing_id: ITEM });
  assert.equal(sp.proposal.reason, "owner asked");
  assert.deepEqual(sp.proposal.preview.would, { status: "approved" });
  assert.ok(!("confirm_token" in sp.proposal.preview) && !("dry_run" in sp.proposal.preview));
  assert.match(sp.note, /Nothing has changed/);
  const action = events.find((e) => e.type === "action");
  assert.ok(action && action.type === "action");
  assert.equal(action.action.id, "call_1");
  assert.equal(action.action.status, "pending");
  assert.ok(!("confirm_token" in action.action), "the client never gets the token");
});

test("assistant turn: MCP_WRITES=off → write tools are not offered or run", async () => {
  const world = fakeWorld();
  const { row, events } = await proposeOnce(world, { MCP_WRITES: "off" });
  assert.equal(parseProposal(row.content), null);
  assert.equal(row.tool_ok, false);
  assert.ok(!events.some((e) => e.type === "action"));
});

test("assistant turn: at most 10 proposals per answer", async () => {
  const world = fakeWorld();
  const calls = Array.from({ length: 11 }, (_, i) => toolCall(i, `c${i}`, "approve_thing", { thing_id: ITEM, reason: "bulk ok" }));
  const res = await runAssistantTurn({
    ctx: ctxFor("ops_admin"),
    provider: fakeProvider([calls, [{ choices: [{ delta: { content: "done" } }] }]]),
    model: "m",
    history: [],
    userMessage: "approve all",
    emit: () => {},
    tools: [world.tool],
    env: {},
    audit: () => {},
  });
  const rows = res.messages.filter((m) => m.role === "tool");
  assert.equal(rows.filter((r) => parseProposal(r.content)).length, 10);
  assert.match(rows[10].content, /Too many changes/);
});

test("decideProposal: confirm applies once, audits, then refuses a second confirm", async () => {
  const world = fakeWorld();
  const { row } = await proposeOnce(world);
  const store = memoryStore(row.content);
  const audits: { ok: boolean; args: unknown; source?: string }[] = [];
  const base = { ctx: ctxFor("ops_admin"), threadId: "t1", toolCallId: "call_1", store, tools: [world.tool], env: {}, limiter: noLimit };
  const r = await decideProposal({ ...base, decision: "confirm", audit: async (_c, e) => void audits.push(e) });
  assert.ok(r.ok);
  assert.equal(r.action.status, "applied");
  assert.deepEqual(r.action.result, { applied: true, status: "approved" });
  assert.equal(world.state.applies, 1);
  assert.equal(audits.length, 1);
  assert.equal(audits[0].ok, true);
  assert.equal(audits[0].source, "assistant");
  assert.equal((audits[0].args as { confirm: boolean }).confirm, true);
  assert.match(parseProposal(store.content())!.note, /WAS applied/);

  const again = await decideProposal({ ...base, decision: "confirm", audit: async () => {} });
  assert.ok(!again.ok && again.code === "already_decided");
  assert.equal(world.state.applies, 1);
});

test("decideProposal: two concurrent confirms apply once", async () => {
  const world = fakeWorld();
  const { row } = await proposeOnce(world);
  const store = memoryStore(row.content);
  const base = { ctx: ctxFor("ops_admin"), threadId: "t1", toolCallId: "call_1", decision: "confirm" as const, store, tools: [world.tool], env: {}, limiter: noLimit, audit: async () => {} };
  const [a, b] = await Promise.all([decideProposal(base), decideProposal(base)]);
  assert.equal(world.state.applies, 1);
  assert.equal([a, b].filter((x) => x.ok).length, 1);
  assert.ok([a, b].some((x) => !x.ok && x.code === "already_decided"));
});

test("decideProposal: data changed since the preview → failed, nothing applied", async () => {
  const world = fakeWorld();
  const { row } = await proposeOnce(world);
  world.state.status = "rejected"; // someone else acted in the dashboard
  const store = memoryStore(row.content);
  const r = await decideProposal({ ctx: ctxFor("ops_admin"), threadId: "t1", toolCallId: "call_1", decision: "confirm", store, tools: [world.tool], env: {}, limiter: noLimit, audit: async () => {} });
  assert.ok(r.ok);
  assert.equal(r.action.status, "failed");
  assert.match(r.action.error ?? "", /not pending/);
  assert.equal(world.state.applies, 0);
});

test("decideProposal: cancel, unknown call, writes off, lost role, rate limit", async () => {
  const world = fakeWorld();
  const { row } = await proposeOnce(world);
  const base = { threadId: "t1", toolCallId: "call_1", tools: [world.tool], env: {}, limiter: noLimit, audit: async () => {} };

  const off = await decideProposal({ ...base, ctx: ctxFor("ops_admin"), decision: "confirm", store: memoryStore(row.content), env: { MCP_WRITES: "off" } });
  assert.ok(!off.ok && off.code === "writes_disabled");
  const lostRole = await decideProposal({ ...base, ctx: ctxFor("hr_admin"), decision: "confirm", store: memoryStore(row.content) });
  assert.ok(!lostRole.ok && lostRole.code === "forbidden");
  const limited = await decideProposal({ ...base, ctx: ctxFor("ops_admin"), decision: "confirm", store: memoryStore(row.content), limiter: { take: () => false } });
  assert.ok(!limited.ok && limited.code === "rate_limited");
  const missing = await decideProposal({ ...base, toolCallId: "nope", ctx: ctxFor("ops_admin"), decision: "confirm", store: memoryStore(row.content) });
  assert.ok(!missing.ok && missing.code === "not_found");
  const plain = await decideProposal({ ...base, ctx: ctxFor("ops_admin"), decision: "confirm", store: memoryStore('{"ok":1}') });
  assert.ok(!plain.ok && plain.code === "not_found", "an ordinary tool result is not an action");

  const store = memoryStore(row.content);
  const cancelled = await decideProposal({ ...base, ctx: ctxFor("hr_admin"), decision: "cancel", store });
  assert.ok(cancelled.ok && cancelled.action.status === "cancelled", "anyone who owns the thread can cancel");
  assert.equal(world.state.applies, 0);
  assert.match(parseProposal(store.content())!.note, /cancelled/);
});

test("foldMessages: proposals become the answer's actions, not tool lines", async () => {
  const world = fakeWorld();
  const { row } = await proposeOnce(world);
  const at = "2026-12-06T10:00:00Z";
  const out = foldMessages([
    { id: 1, role: "user", content: "approve it", created_at: at },
    { id: 2, role: "assistant", content: "", tool_calls: [{ id: "call_1", name: "approve_thing", arguments: "{}" }], created_at: at },
    { id: 3, role: "tool", content: row.content, tool_call_id: "call_1", tool_name: "approve_thing", tool_ok: true, row_count: 0, created_at: at },
    { id: 4, role: "assistant", content: "Proposed.", created_at: at },
  ]);
  assert.equal(out.length, 2);
  assert.equal(out[1].tools, null);
  assert.equal(out[1].actions?.length, 1);
  assert.equal(out[1].actions?.[0].id, "call_1");
  assert.equal(out[1].actions?.[0].status, "pending");
});
