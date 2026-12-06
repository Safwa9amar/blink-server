import { Hono } from "hono";
import { z } from "zod";
import { supabaseAdmin } from "../../lib/supabase";
import { decideProposal, type ProposalStore } from "../../lib/assistant-actions";
import { ALL_TOOLS } from "../../mcp/tools";
import type { McpContext } from "../../mcp/registry";
import type { AuthEnv } from "../../middleware/auth";
import { ownThread } from "./threads";

// Confirm or cancel a change the assistant proposed (a write tool's dry run).
//   POST /assistant/threads/:id/actions/:callId  { decision: "confirm" | "cancel" }
const app = new Hono<AuthEnv>();

const bodySchema = z.object({ decision: z.enum(["confirm", "cancel"]) });

const dbStore: ProposalStore = {
  async load(threadId, toolCallId) {
    const { data } = await supabaseAdmin
      .from("staff_assistant_messages")
      .select("id, content")
      .eq("thread_id", threadId)
      .eq("role", "tool")
      .eq("tool_call_id", toolCallId)
      .order("id", { ascending: false })
      .limit(1)
      .maybeSingle();
    return data ? { id: data.id as number, content: (data.content as string) ?? "" } : null;
  },
  async swap(id, expected, next) {
    const { data, error } = await supabaseAdmin
      .from("staff_assistant_messages")
      .update({ content: next })
      .eq("id", id)
      .eq("content", expected)
      .select("id");
    return !error && (data?.length ?? 0) === 1;
  },
};

app.post("/threads/:id/actions/:callId", async (c) => {
  const user = c.get("user");
  const thread = await ownThread(c.req.param("id"), user.id);
  if (!thread) return c.json({ error: "Thread not found", code: "not_found" }, 404);
  const parsed = bodySchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ error: "Invalid body" }, 400);
  const callId = c.req.param("callId");
  if (!callId || callId.length > 200) return c.json({ error: "Not found", code: "not_found" }, 404);

  const ctx: McpContext = {
    tokenId: null,
    user: { id: user.id, first_name: user.first_name, last_name: user.last_name, staff_role: user.staff_role! },
    staffRole: user.staff_role!,
  };
  const r = await decideProposal({ ctx, threadId: thread.id, toolCallId: callId, decision: parsed.data.decision, store: dbStore, tools: ALL_TOOLS });
  if (r.ok) {
    await supabaseAdmin.from("staff_assistant_threads").update({ updated_at: new Date().toISOString() }).eq("id", thread.id);
    return c.json({ action: r.action });
  }
  return c.json({ error: r.code, code: r.code, ...("action" in r ? { action: r.action } : {}) }, r.status);
});

export default app;
