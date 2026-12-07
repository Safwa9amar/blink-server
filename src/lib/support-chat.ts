import * as cheerio from "cheerio";
import { supabaseAdmin } from "./supabase";
import type { ChatMessage } from "./ai";
import { getAiConfig, buildProvider } from "./ai-settings";
import { buildSupportSystemPrompt, parseEscalation } from "./ai/support-prompt";
import { ROLE_LABEL } from "./support-kb-text";
import { retrieveKb, buildRetrievalQuery } from "./support-kb-retrieval";
import { ensureKbIndexFresh } from "./support-kb-index";
import { tokensForUser, sendPushToTokens } from "./push";
import type { SupportConversationRow, SupportMessageRow, SupportMessageSender } from "../db";

const PREVIEW_LEN = 120;


/** Build the bot's KB text from all PUBLISHED articles+FAQs for this role+locale. */
export async function fetchKbForRole(role: string, locale: string): Promise<string> {
  const label = ROLE_LABEL[role] ?? "Customer";
  const { data, error } = await supabaseAdmin
    .from("support_articles")
    .select("content_eng, content_fr, content_ar, target_roles, type")
    .eq("status", "published")
    .overlaps("target_roles", ["All", label])
    .order("sort", { ascending: true });
  if (error || !data?.length) return "";
  const pickKey = locale === "fr" ? "content_fr" : locale === "ar" ? "content_ar" : "content_eng";
  const entries = data
    .map((r: any) => {
      const c = r[pickKey] ?? r.content_eng;
      if (!c?.title) return null;
      const bodyText = cheerio
        .load(String(c.body ?? ""))
        .root()
        .text()
        .replace(/\s+/g, " ")
        .trim();
      return `Q: ${c.title}\nA: ${bodyText}`;
    })
    .filter(Boolean);
  return entries.join("\n\n");
}

// Columns the clients need (snake_case — supabase-js returns DB casing).
export const CONVERSATION_COLUMNS =
  "id, user_id, user_role, status, assigned_agent_id, subject, locale, last_message_at, last_message_preview, unread_for_staff, priority, csat_rating, csat_comment, csat_at, created_at, updated_at";
export const MESSAGE_COLUMNS = "id, conversation_id, sender, sender_id, body, meta, created_at";

/** Insert a message and bump the conversation's preview / timestamp. */
export async function insertMessage(
  conversationId: string,
  sender: SupportMessageSender,
  senderId: string | null,
  body: string,
  meta?: Record<string, unknown>
): Promise<SupportMessageRow | null> {
  const { data, error } = await supabaseAdmin
    .from("support_messages")
    .insert({
      conversation_id: conversationId,
      sender,
      sender_id: senderId,
      body,
      meta: meta ?? null,
    })
    .select(MESSAGE_COLUMNS)
    .single();
  if (error || !data) {
    console.error("[support-chat] message insert failed", error?.message);
    return null;
  }
  await supabaseAdmin
    .from("support_conversations")
    .update({
      last_message_at: (data as any).created_at,
      last_message_preview: body.slice(0, PREVIEW_LEN),
    })
    .eq("id", conversationId);
  return data as unknown as SupportMessageRow;
}

/** Move a conversation into the human queue and add a system event line. */
export async function escalateConversation(
  conversation: SupportConversationRow,
  reason: string
): Promise<void> {
  await supabaseAdmin
    .from("support_conversations")
    .update({ status: "waiting" })
    .eq("id", conversation.id);
  await insertMessage(conversation.id, "system", null, "escalated", { type: "escalated", reason });
}

/** Map stored messages to the AI chat history (skip system event lines). */
export function toChatMessages(rows: Pick<SupportMessageRow, "sender" | "body">[]): ChatMessage[] {
  return rows
    .filter((r) => r.sender === "user" || r.sender === "bot" || r.sender === "agent")
    .map((r) => ({
      role: r.sender === "user" ? ("user" as const) : ("assistant" as const),
      content: r.body,
    }));
}

/**
 * Generate the bot's reply for a conversation in `bot` mode. `history` is the
 * full ordered message list INCLUDING the just-inserted user message. On an AI
 * error or an <<ESCALATE>> token, the conversation is escalated instead.
 */
export async function runBotTurn(
  conversation: SupportConversationRow,
  history: Pick<SupportMessageRow, "sender" | "body">[]
): Promise<void> {
  const cfg = await getAiConfig();
  if (!cfg.botEnabled) {
    await escalateConversation(conversation, "bot disabled");
    return;
  }
  const role = (conversation as any).user_role as string;
  const messages = toChatMessages(history);
  let kbText = "";
  let kbMode = "full-kb";
  let kbChunks: number | null = null;
  if (cfg.ragEnabled) {
    try {
      ensureKbIndexFresh(cfg); // background; never awaited
      const r = await retrieveKb({
        role,
        locale: conversation.locale,
        query: buildRetrievalQuery(messages),
        cfg,
      });
      // Keyword-only means the embedding call failed; its OR-of-words matches are
      // too thin to answer from, so the bot falls back to the full KB instead.
      if (r.mode === "hybrid" && r.results.length) {
        kbText = r.text;
        kbMode = "rag-hybrid";
        kbChunks = r.results.length;
      } else {
        kbMode = "full-kb-fallback";
      }
    } catch (e) {
      console.error("[support-chat] RAG failed, using full KB", (e as Error).message);
      kbMode = "full-kb-fallback";
    }
  }
  if (!kbText) kbText = await fetchKbForRole(role, conversation.locale);
  const base = buildSupportSystemPrompt(
    (conversation as any).user_role,
    conversation.locale,
    kbText,
    cfg.systemPrompt
  );
  const systemPrompt = base + (cfg.systemPromptExtra ? "\n\n" + cfg.systemPromptExtra : "");
  let replyText: string;
  try {
    const ask = (maxTokens: number) =>
      buildProvider(cfg).chat(messages, {
        systemPrompt,
        model: cfg.model ?? undefined,
        temperature: cfg.temperature,
        maxTokens,
        reasoning: cfg.reasoning,
        // Enrich the AI-log entry (instrumentProvider) with who/what triggered it.
        logContext: {
          source: "support-bot",
          conversationId: conversation.id,
          userId: (conversation as any).user_id ?? null,
          userRole: (conversation as any).user_role ?? null,
          locale: conversation.locale,
          kbMode,
          kbChunks,
        },
      });
    let res = await ask(cfg.maxTokens);
    // A reasoning model can spend the whole budget thinking and give no answer: the provider then hands back its
    // REASONING as the content (`reasoningOnly`). That text (it quotes the bot's own rules) must never reach a user:
    // ask once more with room to finish, and if there is still no real answer, hand the chat to a person.
    if (res.reasoningOnly) res = await ask(Math.max(cfg.maxTokens * 3, 2000));
    if (res.reasoningOnly) {
      await escalateConversation(conversation, "no answer");
      return;
    }
    replyText = res.content;
  } catch (e) {
    console.error("[support-chat] AI error", (e as Error).message);
    await escalateConversation(conversation, "assistant unavailable");
    return;
  }
  const { escalate, reason, clean } = parseEscalation(replyText);
  if (escalate || !clean) {
    await escalateConversation(conversation, escalate ? reason : "no answer");
    return;
  }
  await insertMessage(conversation.id, "bot", null, clean);
}

/** A staff member claims the thread: status `assigned`, unread cleared, a "joined" event line. Errors with the DB message. */
export async function assignConversation(
  conversationId: string,
  staff: { id: string; name?: string | null }
): Promise<{ error: string | null }> {
  const { error } = await supabaseAdmin
    .from("support_conversations")
    .update({ status: "assigned", assigned_agent_id: staff.id, unread_for_staff: 0 })
    .eq("id", conversationId);
  if (error) return { error: error.message };
  await insertMessage(conversationId, "system", staff.id, "joined", { type: "assigned", agentName: staff.name ?? "Support" });
  return { error: null };
}

/** A staff member closes the thread: status `resolved`, a "resolved" event line. */
export async function resolveConversation(conversationId: string, staffId: string): Promise<{ error: string | null }> {
  const { error } = await supabaseAdmin.from("support_conversations").update({ status: "resolved" }).eq("id", conversationId);
  if (error) return { error: error.message };
  await insertMessage(conversationId, "system", staffId, "resolved", { type: "resolved" });
  return { error: null };
}

/**
 * A staff reply, posted as the staff member (sender `agent`), plus a best-effort
 * push to the conversation owner. Null when the insert failed.
 */
export async function postStaffReply(
  conversation: SupportConversationRow,
  staffId: string,
  text: string,
  meta?: Record<string, unknown>
): Promise<SupportMessageRow | null> {
  const message = await insertMessage(conversation.id, "agent", staffId, text, meta);
  if (!message) return null;
  await pushAgentReplyToUser(conversation, text);
  return message;
}

/** Best-effort push to the conversation owner when an agent replies. */
export async function pushAgentReplyToUser(
  conversation: SupportConversationRow,
  body: string
): Promise<void> {
  const tokens = await tokensForUser((conversation as any).user_id);
  await sendPushToTokens(tokens, {
    title: "Support replied",
    body: body.slice(0, PREVIEW_LEN),
    data: { type: "support", href: "/live-chat" },
  });
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** `after` cursor of the messages list: a message id, or an ISO timestamp (normalised). Null when neither. */
export function parseMessageCursor(raw: string): { time: string; id: null } | { time: null; id: string } | null {
  if (UUID_RE.test(raw)) return { time: null, id: raw };
  if (!/^\d{4}-\d{2}-\d{2}T/.test(raw)) return null;
  const t = new Date(raw);
  return Number.isNaN(t.getTime()) ? null : { time: t.toISOString(), id: null };
}
