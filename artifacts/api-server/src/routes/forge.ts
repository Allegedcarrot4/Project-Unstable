// ─── routes/forge.ts ────────────────────────────────────────────────────────
// Unstable Forge: AI-assisted extension generation.
//
// Forge takes a natural-language prompt and produces Chrome MV3 extension
// source (manifest + files) that the client converts to an Unstable bundle
// locally and installs. It is:
//   * admin-gated (requireAdmin)
//   * rate-limited per IP
//   * powered by Groq with the same model/fallback chain as /api/ai/chat
//   * validated against the extension capability table (validateForgeFiles)
//   * never auto-published: generated files are returned to the caller for
//     review and manual install.
//
// Reuses the Groq model fallback chain and rate-limit patterns from routes/ai.ts.

import type { FastifyPluginAsync } from "fastify";
import { logger } from "../lib/logger";
import {
  getAuthedUser,
  getSupabaseAdmin,
  hasSupabaseAdminConfig,
  requireAdmin,
} from "../lib/supabase-admin";
import {
  describeCapabilitiesForPrompt,
  validateForgeFiles,
} from "@workspace/extension-core";

// ─── Groq configuration (mirrors routes/ai.ts) ──────────────────────────────

const FORGE_DAILY_CREDITS = 5;
const FORGE_PROMPT_CHARS_PER_CREDIT = 512;
const DAY_MS = 24 * 60 * 60 * 1000;

const FORGE_MODELS_FAST = [
  "llama-3.1-8b-instant",
  "openai/gpt-oss-20b",
  "llama-3.3-70b-versatile",
];

// ─── Rate limiter (per IP) ──────────────────────────────────────────────────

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
    return { allowed: false, remaining: 0, resetIn: entry.resetAt - now };
  }
  entry.count++;
  return { allowed: true, remaining: RATE_LIMIT_MAX - entry.count, resetIn: entry.resetAt - now };
}

setInterval(() => {
  const now = Date.now();
  for (const [ip, entry] of rateLimitMap) {
    if (now >= entry.resetAt) rateLimitMap.delete(ip);
  }
}, RATE_LIMIT_WINDOW_MS * 2);

// ─── Helpers ────────────────────────────────────────────────────────────────

function dayStartUtc(now: number = Date.now()): number {
  const date = new Date(now);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
}

function extractJson(text: string): unknown {
  let candidate = text.trim();
  // Strip markdown code fences if present.
  candidate = candidate.replace(/```(?:json)?\s*/gi, "").replace(/```\s*$/gi, "").trim();
  try { return JSON.parse(candidate); } catch { /* fall through */ }
  // Try to locate the outermost JSON object.
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start >= 0 && end > start) {
    try { return JSON.parse(candidate.slice(start, end + 1)); } catch { /* fall through */ }
  }
  throw new Error("Model did not return a JSON object.");
}

// ─── Forge system prompt ────────────────────────────────────────────────────

function buildSystemPrompt(): string {
  const caps = describeCapabilitiesForPrompt();
  return `You are Unstable Forge, a code-generation assistant for the Unstable proxy browser.
You generate Chrome Manifest V3 extensions that run inside Unstable's emulated runtime.

The runtime supports these chrome.* namespaces and methods:
${caps}

STRICT RULES:
1. manifest_version MUST be 3.
2. Only use namespaces/methods listed above as supported or partial. Never use
   an unsupported namespace or an unsupported method within a namespace.
3. Host permissions must be http:// or https:// URL patterns only.
4. No remote scripts, imports, or stylesheets; every referenced file must exist
   in the \`files\` map.
5. The extension must have an executable surface: a content script, background
   script/service worker, popup, options page, or declarativeNetRequest rules.
6. DNR rules, if present, must use only block/allow actions with supported
   conditions (urlFilter/domains/resourceTypes/methods).
7. Output ONLY a single JSON object with this shape, no markdown fences:
   {
     "manifest": { ... full manifest v3 ... },
     "files": { "<path>": "<file content>", ... },
     "name": "...",
     "version": "1.0.0",
     "description": "..."
   }
8. Do not explain, do not add prose. JSON only.`;
}

// ─── Route ──────────────────────────────────────────────────────────────────

const forgeRoute: FastifyPluginAsync = async (app) => {
  app.get("/forge/quota", async (req, reply) => {
    if (!hasSupabaseAdminConfig()) {
      return reply.status(503).send({ error: "Forge is not configured on this server." });
    }
    const auth = await getAuthedUser(req.headers.authorization).catch(() => null);
    if (!auth) return reply.status(401).send({ error: "Sign in to use Unstable Forge." });
    const admin = requireAdmin(auth.user);
    if (!admin.ok) return reply.status(403).send({ error: admin.reason });

    return reply.send({
      dailyCredits: FORGE_DAILY_CREDITS,
      note: "Forge generation is admin-gated and billed per generation.",
    });
  });

  app.post("/forge/generate", async (req, reply) => {
    const apiKey = process.env.GROQ_API_KEY?.trim();
    if (!apiKey) {
      return reply.status(503).send({ error: "Forge is not configured on this server." });
    }
    if (!hasSupabaseAdminConfig()) {
      return reply.status(503).send({ error: "Forge is not configured on this server." });
    }

    const auth = await getAuthedUser(req.headers.authorization).catch(() => null);
    if (!auth) {
      return reply.status(401).send({ error: "Sign in to use Unstable Forge." });
    }
    const admin = requireAdmin(auth.user);
    if (!admin.ok) {
      return reply.status(403).send({ error: admin.reason });
    }

    const body = req.body as { prompt?: string; manifest?: unknown };
    const prompt: string = typeof body?.prompt === "string" ? body.prompt.trim() : "";
    if (!prompt) {
      return reply.status(400).send({ error: "A prompt is required." });
    }
    if (prompt.length > 8000) {
      return reply.status(400).send({ error: "Prompt too long (max 8000 characters)." });
    }

    const forwarded = (req.headers as any)["x-forwarded-for"];
    const ip = (Array.isArray(forwarded) ? forwarded[0] : forwarded)
      ?.split(",")[0]?.trim() || req.ip || "unknown";
    const limit = checkRateLimit(ip);
    reply.header("X-RateLimit-Limit", RATE_LIMIT_MAX);
    reply.header("X-RateLimit-Remaining", limit.remaining);
    reply.header("X-RateLimit-Reset", Math.ceil(limit.resetIn / 1000));
    if (!limit.allowed) {
      return reply.status(429).send({
        error: `Rate limit exceeded. Try again in ${Math.ceil(limit.resetIn / 1000)} seconds.`,
        retryAfter: Math.ceil(limit.resetIn / 1000),
      });
    }

    const systemPrompt = buildSystemPrompt();
    const messages = [
      { role: "system" as const, content: systemPrompt },
      { role: "user" as const, content: prompt },
    ];

    let lastError: { status: number; message: string } | null = null;
    for (const model of FORGE_MODELS_FAST) {
      try {
        const upstream = await fetch("https://api.groq.com/openai/v1/chat/completions", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${apiKey}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            model,
            temperature: 0.4,
            max_tokens: 1500,
            messages,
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
            return reply.status(upstream.status).send({ error: message });
          }
          logger.warn({ model, status: upstream.status, message }, "Forge model unavailable; trying next");
          lastError = { status: upstream.status, message };
          continue;
        }

        const content = data?.choices?.[0]?.message?.content?.trim();
        if (!content) {
          lastError = { status: 502, message: "Groq returned an empty response." };
          continue;
        }

        let generated: { manifest?: unknown; files?: unknown; name?: unknown; version?: unknown; description?: unknown };
        try {
          generated = extractJson(content) as { manifest?: unknown; files?: unknown; name?: unknown; version?: unknown; description?: unknown };
        } catch {
          lastError = { status: 502, message: "Forge returned invalid JSON." };
          continue;
        }

        // Validate the generated extension against the capability table.
        // validateForgeFiles expects a files map that includes manifest.json.
        const forgeFiles: Record<string, string> = {};
        if (generated.manifest && typeof generated.manifest === "object" && !Array.isArray(generated.manifest)) {
          forgeFiles["manifest.json"] = JSON.stringify(generated.manifest);
        }
        if (generated.files && typeof generated.files === "object" && !Array.isArray(generated.files)) {
          for (const [path, content] of Object.entries(generated.files as Record<string, unknown>)) {
            if (typeof content === "string") forgeFiles[path] = content;
          }
        }
        const validation = validateForgeFiles(forgeFiles);
        if (!validation.ok) {
          const errors = validation.issues
            .filter((i) => i.severity === "error")
            .map((i) => `${i.path ? i.path + ": " : ""}${i.message}`);
          logger.warn({ errors }, "Forge output failed validation");
          lastError = {
            status: 400,
            message: `Generated extension failed safety validation: ${errors.join(" ")}`,
          };
          continue;
        }

        const name = typeof generated.name === "string" && generated.name ? generated.name : "Forge Extension";
        const version = typeof generated.version === "string" && generated.version ? generated.version : "1.0.0";
        const description = typeof generated.description === "string" ? generated.description : "";

        return reply.send({
          name,
          version,
          description,
          manifest: generated.manifest,
          files: generated.files,
          note: "Generated by Unstable Forge. Review before installing; Forge never auto-publishes.",
        });
      } catch (err) {
        logger.error({ err, model }, "Forge generation request failed");
        lastError = { status: 502, message: "Unable to reach Groq." };
        continue;
      }
    }

    return reply
      .status(lastError?.status ?? 502)
      .send({ error: lastError?.message ?? "No AI model is available for Forge right now." });
  });
};

export default forgeRoute;
