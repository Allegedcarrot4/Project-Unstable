/**
 * AI credits.
 *
 * The allowance is 10 credits per UTC day with no carry-over, and a prompt is
 * priced by how much you send: one credit per 320 characters, doubled in Think
 * mode. All of that is enforced by the API server and stored per account in
 * Supabase (`deploy/supabase/ai-usage.sql`), so clearing browser storage or
 * switching devices does not reset it.
 *
 * This module only holds the shared rules and the shapes the UI renders; the
 * server's copy in `artifacts/api-server/src/routes/ai.ts` must match.
 */

export const AI_DAILY_CREDITS = 10;

/** Characters that buy one credit. Larger prompts spend more. */
export const AI_PROMPT_CHARS_PER_CREDIT = 320;

const DAY_MS = 24 * 60 * 60 * 1000;

export type AiEffort = "fast" | "think";

/** What the server reports for an account. */
export interface AiQuotaSnapshot {
  used: number;
  limit: number;
  remaining: number;
  /** Epoch ms of the next 00:00 UTC. */
  resetsAt: number;
}

/** The same snapshot plus the 0..1 share the progress bar animates to. */
export interface AiQuota extends AiQuotaSnapshot {
  fraction: number;
}

/** 00:00 UTC of the day containing `now`. */
export function dayStartUtc(now: number = Date.now()): number {
  const date = new Date(now);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
}

export function nextDailyResetUtc(now: number = Date.now()): number {
  return dayStartUtc(now) + DAY_MS;
}

/**
 * What a prompt costs. Short prompts cost 1; every extra block of characters
 * costs another credit, and Think mode doubles the price. The cost never
 * exceeds the whole daily allowance.
 */
export function estimateCreditCost(prompt: string, effort: AiEffort = "fast"): number {
  const chars = prompt.trim().length;
  const blocks = Math.max(1, Math.ceil(chars / AI_PROMPT_CHARS_PER_CREDIT));
  const multiplier = effort === "think" ? 2 : 1;
  return Math.min(AI_DAILY_CREDITS, blocks * multiplier);
}

/** Renders a snapshot, tolerating a missing/partial server value. */
export function quotaFromSnapshot(snapshot: Partial<AiQuotaSnapshot> | null | undefined): AiQuota {
  const limit = typeof snapshot?.limit === "number" && snapshot.limit > 0 ? snapshot.limit : AI_DAILY_CREDITS;
  const rawUsed = typeof snapshot?.used === "number" && Number.isFinite(snapshot.used) ? snapshot.used : 0;
  const used = Math.max(0, Math.min(limit, Math.floor(rawUsed)));
  const resetsAt = typeof snapshot?.resetsAt === "number" ? snapshot.resetsAt : nextDailyResetUtc();
  return {
    used,
    limit,
    remaining: limit - used,
    resetsAt,
    fraction: (limit - used) / limit,
  };
}

/** A full allowance, used before the first server read lands. */
export function quotaFromUsed(used: number): AiQuota {
  return quotaFromSnapshot({ used, limit: AI_DAILY_CREDITS, resetsAt: nextDailyResetUtc() });
}

export function formatQuotaReset(resetsAt: number, now: number = Date.now()): string {
  const ms = Math.max(0, resetsAt - now);
  const hours = Math.floor(ms / (60 * 60 * 1000));
  if (hours >= 48) return `${Math.round(hours / 24)}d`;
  if (hours >= 1) return `${hours}h`;
  return `${Math.max(1, Math.round(ms / (60 * 1000)))}m`;
}
