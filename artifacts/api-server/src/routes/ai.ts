import type { FastifyPluginAsync } from "fastify";
import { logger } from "../lib/logger";
import { getAuthedUser, getSupabaseAdmin, hasSupabaseAdminConfig } from "../lib/supabase-admin";

type ChatMessage = {
  role: "system" | "user" | "assistant";
  content: string;
};

type ChatMode = "fast" | "think";

// ─── AI credits ───────────────────────────────────────────────────────────────
// Same rules as the app (artifacts/app/src/lib/ai-quota.ts): 10 credits per UTC
// day, no carry-over, one credit per 320 characters of the prompt, Think mode
// costs double. The counter lives in Supabase (deploy/supabase/ai-usage.sql) so
// it follows the account across devices instead of a browser's localStorage.
// Keep these two constants in sync with the client.
const AI_DAILY_CREDITS = 10;
const AI_PROMPT_CHARS_PER_CREDIT = 320;
const DAY_MS = 24 * 60 * 60 * 1000;

export type AiQuotaSnapshot = {
  used: number;
  limit: number;
  remaining: number;
  /** Epoch ms of the next 00:00 UTC. */
  resetsAt: number;
};

function dayStartUtc(now: number = Date.now()): number {
  const date = new Date(now);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
}

function toQuota(used: number): AiQuotaSnapshot {
  const limit = AI_DAILY_CREDITS;
  const clamped = Math.max(0, Math.min(limit, Math.floor(used)));
  return {
    used: clamped,
    limit,
    remaining: limit - clamped,
    resetsAt: dayStartUtc() + DAY_MS,
  };
}

/** What the newest user message costs, matching the client's estimate. */
function pricePrompt(messages: ChatMessage[], mode: ChatMode): number {
  const prompt = [...messages].reverse().find((message) => message.role === "user")?.content ?? "";
  const blocks = Math.max(1, Math.ceil(prompt.trim().length / AI_PROMPT_CHARS_PER_CREDIT));
  return Math.min(AI_DAILY_CREDITS, blocks * (mode === "think" ? 2 : 1));
}

/**
 * True when Supabase does not have the quota table/function yet (the SQL in
 * deploy/supabase/ai-usage.sql has not been run). PostgREST reports this as a
 * schema-cache miss rather than a Postgres error code, so check both.
 */
function isMissingQuotaStorage(error: unknown): boolean {
  const err = error as { code?: string; message?: string; details?: string } | null;
  const code = err?.code ?? "";
  const text = `${err?.message ?? ""} ${err?.details ?? ""}`.toLowerCase();
  return (
    code === "42P01" || // undefined_table
    code === "42883" || // undefined_function
    code === "PGRST202" || // function not in schema cache
    code === "PGRST205" || // table not in schema cache
    ((text.includes("ai_usage") || text.includes("ai_consume")) &&
      (text.includes("does not exist") || text.includes("schema cache") || text.includes("not found")))
  );
}

/** Today's counter for an account, read straight from Supabase. */
async function readQuota(userId: string): Promise<AiQuotaSnapshot> {
  const admin = getSupabaseAdmin();
  const day = new Date(dayStartUtc()).toISOString().slice(0, 10);
  // `getSupabaseAdmin` is untyped (the schema lives in Supabase), so cast the
  // result the same way the ban/profile routes do.
  const { data, error } = (await admin
    .from("ai_usage")
    .select("used")
    .eq("user_id", userId)
    .eq("day", day)
    .maybeSingle()) as any;

  if (error) throw error;
  return toQuota(typeof data?.used === "number" ? data.used : 0);
}

/**
 * Spend (or, with a negative cost, refund) credits atomically through the
 * `ai_consume` SQL function, so two parallel requests can never overspend.
 */
async function consumeCredits(
  userId: string,
  cost: number
): Promise<{ allowed: boolean; quota: AiQuotaSnapshot }> {
  const admin = getSupabaseAdmin();
  const { data, error } = (await (admin.rpc as any)("ai_consume", {
    p_user_id: userId,
    p_cost: cost,
    p_limit: AI_DAILY_CREDITS,
  })) as any;

  if (error) throw error;
  const row = (Array.isArray(data) ? data[0] : data) as { allowed?: boolean; used?: number } | null;
  return {
    allowed: row?.allowed !== false,
    quota: toQuota(typeof row?.used === "number" ? row.used : 0),
  };
}

// ─── Rate limiter ─────────────────────────────────────────────────────────────
// A second, coarser guard in front of the credit system: credits are per
// account, this is per IP, so one account cannot flood the upstream provider.
const RATE_LIMIT_WINDOW_MS = 60_000;
const RATE_LIMIT_MAX = 10;
const rateLimitMap = new Map<string, { count: number; resetAt: number }>();

function checkRateLimit(ip: string): { allowed: boolean; remaining: number; resetIn: number } {
  const now = Date.now();
  const entry = rateLimitMap.get(ip);

  if (!entry || now >= entry.resetAt) {
    rateLimitMap.set(ip, { count: 1, resetAt: now + RATE_LIMIT_WINDOW_MS });
    return { allowed: true, remaining: RATE_LIMIT_MAX - 1, resetIn: RATE_LIMIT_WINDOW_MS };
  }

  if (entry.count >= RATE_LIMIT_MAX) {
    const resetIn = entry.resetAt - now;
    return { allowed: false, remaining: 0, resetIn };
  }

  entry.count++;
  return { allowed: true, remaining: RATE_LIMIT_MAX - entry.count, resetIn: entry.resetAt - now };
}

// Periodically clean up stale entries
setInterval(() => {
  const now = Date.now();
  for (const [ip, entry] of rateLimitMap) {
    if (now >= entry.resetAt) rateLimitMap.delete(ip);
  }
}, RATE_LIMIT_WINDOW_MS * 2);

const aiRoute: FastifyPluginAsync = async (app) => {
  // The client reads its allowance here instead of keeping a local copy, so the
  // bar matches what the server will actually enforce.
  app.get("/ai/quota", async (req, reply) => {
    reply.header("Cache-Control", "no-store");

    if (!hasSupabaseAdminConfig()) {
      return reply.status(503).send({ error: "AI is not configured on this server." });
    }

    const auth = await getAuthedUser(req.headers.authorization).catch(() => null);
    if (!auth) {
      return reply.status(401).send({ error: "Sign in to use Unstable AI." });
    }

    try {
      return reply.send({ quota: await readQuota(auth.user.id) });
    } catch (err) {
      if (isMissingQuotaStorage(err)) {
        logger.error({ err }, "AI quota storage is missing; run deploy/supabase/ai-usage.sql");
        return reply.send({ quota: null, enforced: false });
      }
      logger.error({ err }, "Failed to read AI quota");
      return reply.status(502).send({ error: "Unable to read AI credits right now." });
    }
  });

  app.post("/ai/chat", async (req, reply) => {
    const apiKey = process.env.GROQ_API_KEY?.trim();
    const messages = Array.isArray((req.body as any)?.messages) ? (req.body as any).messages : [];
    const mode: ChatMode = (req.body as any)?.mode === "think" ? "think" : "fast";

    if (!apiKey) {
      return reply.status(503).send({ error: "AI is not configured on this server." });
    }
    if (!hasSupabaseAdminConfig()) {
      return reply.status(503).send({ error: "AI is not configured on this server." });
    }

    // Credits belong to an account, so the caller must prove who they are. The
    // token is a Supabase access token; `getAuthedUser` verifies it against the
    // auth server (a user id sent in the body would be trivially forgeable).
    const auth = await getAuthedUser(req.headers.authorization).catch(() => null);
    if (!auth) {
      return reply.status(401).send({ error: "Sign in to use Unstable AI." });
    }

    const clientIp = (req.headers["x-forwarded-for"] as string)?.split(",")[0]?.trim() || req.ip || "unknown";
    const rateLimit = checkRateLimit(clientIp);

    reply.header("X-RateLimit-Limit", RATE_LIMIT_MAX);
    reply.header("X-RateLimit-Remaining", rateLimit.remaining);
    reply.header("X-RateLimit-Reset", Math.ceil(rateLimit.resetIn / 1000));

    if (!rateLimit.allowed) {
      return reply.status(429).send({
        error: `Rate limit exceeded. Try again in ${Math.ceil(rateLimit.resetIn / 1000)} seconds.`,
        retryAfter: Math.ceil(rateLimit.resetIn / 1000),
      });
    }

    const sanitizedMessages = messages
      .map((message: unknown) => {
        const role = typeof (message as ChatMessage)?.role === "string" ? (message as ChatMessage).role : "user";
        const content = typeof (message as ChatMessage)?.content === "string" ? (message as ChatMessage).content.trim().slice(0, 4000) : "";
        if (!content) return null;
        if (!["system", "user", "assistant"].includes(role)) return null;
        return { role, content };
      })
      .filter((message: ChatMessage | null): message is ChatMessage => Boolean(message))
      .slice(-16);

    const totalChars = sanitizedMessages.reduce((sum: number, m: ChatMessage) => sum + m.content.length, 0);
    if (totalChars > 64000) {
      return reply.status(400).send({ error: "Message history too long. Please start a new conversation." });
    }

    if (!sanitizedMessages.length) {
      return reply.status(400).send({ error: "At least one message is required." });
    }

    const cost = pricePrompt(sanitizedMessages, mode);
    let quota: AiQuotaSnapshot | null = null;
    let charged = false;

    try {
      const spent = await consumeCredits(auth.user.id, cost);
      quota = spent.quota;
      if (!spent.allowed) {
        reply.header("Retry-After", Math.ceil((spent.quota.resetsAt - Date.now()) / 1000));
        return reply.status(429).send({
          error: `Not enough credits. This prompt costs ${cost}, you have ${spent.quota.remaining} left. Resets at 00:00 UTC.`,
          quota: spent.quota,
          cost,
        });
      }
      charged = true;
    } catch (err) {
      if (isMissingQuotaStorage(err)) {
        // Deploying before the SQL has been run must not take AI offline; log it
        // loudly and fall back to the per-IP rate limit only.
        logger.error({ err }, "AI quota storage is missing; AI is running without a credit limit. Run deploy/supabase/ai-usage.sql");
      } else {
        logger.error({ err }, "Failed to spend AI credits");
        return reply.status(502).send({ error: "Unable to check AI credits right now." });
      }
    }

    // A failed model call must not cost the user anything.
    const refund = (): AiQuotaSnapshot | null => {
      if (!charged) return quota;
      charged = false;
      void consumeCredits(auth.user.id, -cost).catch((err) =>
        logger.warn({ err }, "Failed to refund AI credits")
      );
      return quota ? toQuota(Math.max(0, quota.used - cost)) : null;
    };

    try {
      const modelChain = mode === "think"
        ? ["openai/gpt-oss-20b", "llama-3.3-70b-versatile"]
        : ["llama-3.1-8b-instant", "openai/gpt-oss-20b", "llama-3.3-70b-versatile"];
      const temperature = mode === "think" ? 0.3 : 0.6;
      const maxTokens = mode === "think" ? 1100 : 700;

      let lastError: { status: number; message: string } | null = null;

      // Groq retires models without warning: the fast model started answering
      // `The model \`llama-3.1-8b-instant\` does not exist or you do not have
      // access to it`, which surfaced to users as a broken chat. Walk a short
      // fallback chain, but only for model-availability errors - a rate limit or
      // a malformed request must be reported as-is.
      for (const model of modelChain) {
        const upstream = await fetch("https://api.groq.com/openai/v1/chat/completions", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${apiKey}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            model,
            temperature,
            max_tokens: maxTokens,
            messages: [
              {
                role: "system",
                content:
                  mode === "think"
                    ? "You are Unstable AI in think mode. Spend more effort on reasoning, stay concise where possible, and use plain text only."
                    : "You are Unstable AI in fast mode. Be concise, helpful, and confident. Use plain text only.",
              },
              ...sanitizedMessages,
            ],
          }),
        });

        const data = (await upstream.json().catch(() => null)) as
          | { error?: { message?: string }; choices?: Array<{ message?: { content?: string } }> }
          | null;

        if (!upstream.ok) {
          const message = data?.error?.message || "Groq request failed.";
          const modelUnavailable =
            upstream.status === 404 ||
            /does not exist|decommissioned|not found|do not have access/i.test(message);
          if (!modelUnavailable) {
            return reply.status(upstream.status).send({ error: message, quota: refund() });
          }
          logger.warn({ model, status: upstream.status, message }, "Groq model unavailable; trying the next one");
          lastError = { status: upstream.status, message };
          continue;
        }

        const content = data?.choices?.[0]?.message?.content?.trim();
        if (!content) {
          lastError = { status: 502, message: "Groq returned an empty response." };
          continue;
        }

        return reply.send({ content, model, mode, quota, cost });
      }

      return reply
        .status(lastError?.status ?? 502)
        .send({ error: lastError?.message ?? "No AI model is available right now.", quota: refund() });
    } catch (err) {
      logger.error({ err }, "Groq chat request failed");
      return reply.status(502).send({ error: "Unable to reach Groq right now.", quota: refund() });
    }
  });
};

export default aiRoute;
