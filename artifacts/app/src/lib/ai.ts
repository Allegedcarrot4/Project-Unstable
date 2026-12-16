/**
 * Shared AI chat types and helpers.
 *
 * Kept outside App.tsx so the AI page component and the shell agree on the
 * conversation shape and the request helper.
 */

import { supabase } from "../supabase";

export interface AIMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
}

export type AIMode = "fast" | "think";

export interface AIConversationRecord {
  id: string;
  title: string | null;
  created_at: string;
}

/** Allowance snapshot reported by the API after a request. */
export interface AiQuotaSnapshot {
  used: number;
  limit: number;
  remaining: number;
  resetsAt: number;
}

/**
 * A request rejected because the account is out of credits. Carries the fresh
 * snapshot so the UI can show exactly how much is left (the local copy may be
 * stale if another device spent some).
 */
export class AiQuotaError extends Error {
  quota: AiQuotaSnapshot | null;

  constructor(message: string, quota: AiQuotaSnapshot | null = null) {
    super(message);
    this.name = "AiQuotaError";
    this.quota = quota;
  }
}

export const AI_MODES: Record<AIMode, { label: string; model: string; hint: string }> = {
  fast: { label: "Fast", model: "llama-3.1-8b-instant", hint: "lowest latency" },
  think: { label: "Think", model: "openai/gpt-oss-20b", hint: "more reasoning, slower replies" },
};

export function aiMessageId() {
  return Math.random().toString(36).slice(2);
}

// ai_chat_feedback.message_id FKeys to ai_messages(id) (uuid), so only ids that
// came back from the database may be written. Optimistic/local ids are not uuids.
const MESSAGE_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isPersistedMessageId(id: string) {
  return MESSAGE_UUID_RE.test(id);
}

export function buildConversationTitle(text: string) {
  const trimmed = text.trim().replace(/\s+/g, " ");
  return trimmed.length > 48 ? `${trimmed.slice(0, 48)}…` : trimmed;
}

export async function sendAiChat(
  messages: AIMessage[],
  mode: AIMode
): Promise<{ content: string; quota: AiQuotaSnapshot | null }> {
  const headers = await aiRequestHeaders();
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 30000);
  try {
    const res = await fetch("/api/ai/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify({
        mode,
        messages: messages.map(({ role, content }) => ({ role, content })),
      }),
      signal: controller.signal,
    });

    const data = (await res.json().catch(() => null)) as
      | { content?: string; error?: string; quota?: AiQuotaSnapshot | null }
      | null;

    if (!res.ok) {
      const message = data?.error || "The AI request failed.";
      if (data?.quota) throw new AiQuotaError(message, data.quota);
      throw new Error(message);
    }
    if (!data?.content) throw new Error("The AI response was empty.");
    return { content: data.content, quota: data.quota ?? null };
  } finally {
    clearTimeout(timeoutId);
  }
}

/** Today's allowance for the signed-in account, straight from the server. */
export async function fetchAiQuota(): Promise<AiQuotaSnapshot | null> {
  const headers = await aiRequestHeaders();
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 10000);
  try {
    const res = await fetch("/api/ai/quota", { headers, cache: "no-store", signal: controller.signal });
    const data = (await res.json().catch(() => null)) as
      | { quota?: AiQuotaSnapshot | null }
      | null;
    if (!res.ok) return null;
    return data?.quota ?? null;
  } finally {
    clearTimeout(timeoutId);
  }
}

/**
 * The server keeps the counter per account, so it must know who is asking.
 * Sending the Supabase access token also stops anyone from spending someone
 * else's credits or bypassing the limit with a forged user id.
 */
async function aiRequestHeaders(): Promise<Record<string, string>> {
  const { data } = await supabase.auth.getSession();
  const token = data.session?.access_token;
  if (!token) throw new Error("Sign in to use Unstable AI.");
  return { Authorization: `Bearer ${token}` };
}
