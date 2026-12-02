import type { FastifyPluginAsync } from "fastify";
import crypto from "node:crypto";
import {
  getAuthedUser,
  getSupabaseAdmin,
  getSupabaseAnonKey,
  getSupabaseUrl,
  hasDeviceHashSecret,
  hasSupabaseAdminConfig,
  hashDeviceId,
  requireDeviceId,
} from "../lib/supabase-admin";
import { logger } from "../lib/logger";

function isMissingRelationError(error: unknown): boolean {
  const err = error as { code?: string; message?: string } | null;
  const code = err?.code ?? "";
  const message = (err?.message ?? "").toLowerCase();
  return code === "42P01" || code === "PGRST205" || message.includes("does not exist") || message.includes("schema cache");
}

function normalizeUsername(value: unknown): string {
  return typeof value === "string" ? value.trim().toLowerCase().replace(/[^a-z0-9._-]/g, "") : "";
}

const SALT = process.env.AUTH_SALT || (() => {
  const fallback = crypto.randomBytes(16).toString("hex");
  logger.warn({ salt: "random (not persisted)" }, "AUTH_SALT not set; using ephemeral salt — multi-instance auth will break");
  return fallback;
})();
const expectedHash = (() => {
  const raw = process.env.PASSWORD;
  if (!raw) return null;
  const trimmed = raw.trim().replace(/^['"]|['"]$/g, "");
  if (!trimmed) return null;
  return crypto.pbkdf2Sync(trimmed, SALT, 100000, 64, "sha512").toString("hex");
})();

// ─── Auth rate limiter ────────────────────────────────────────────────────────
const AUTH_RATE_WINDOW_MS = 60_000;
const AUTH_RATE_MAX = 5;
const authRateMap = new Map<string, { count: number; resetAt: number }>();

function checkAuthRateLimit(ip: string): { allowed: boolean; remaining: number; resetIn: number } {
  const now = Date.now();
  const entry = authRateMap.get(ip);
  if (!entry || now >= entry.resetAt) {
    authRateMap.set(ip, { count: 1, resetAt: now + AUTH_RATE_WINDOW_MS });
    return { allowed: true, remaining: AUTH_RATE_MAX - 1, resetIn: AUTH_RATE_WINDOW_MS };
  }
  if (entry.count >= AUTH_RATE_MAX) {
    return { allowed: false, remaining: 0, resetIn: entry.resetAt - now };
  }
  entry.count++;
  return { allowed: true, remaining: AUTH_RATE_MAX - entry.count, resetIn: entry.resetAt - now };
}

setInterval(() => {
  const now = Date.now();
  for (const [ip, entry] of authRateMap) {
    if (now >= entry.resetAt) authRateMap.delete(ip);
  }
}, AUTH_RATE_WINDOW_MS * 2);

// ─── Sign-in rate limiter ─────────────────────────────────────────────────────
// Two windows: one per username (stops guessing a single account's password)
// and a looser one per IP (stops spraying many usernames from one host). The
// IP window is deliberately generous because a school or office shares one
// address between every visitor.
const SIGN_IN_WINDOW_MS = 10 * 60_000;
const SIGN_IN_MAX_PER_USERNAME = 8;
const SIGN_IN_MAX_PER_IP = 40;
const signInRateMap = new Map<string, { count: number; resetAt: number }>();

function checkSignInRateLimit(key: string, max: number): { allowed: boolean; resetIn: number } {
  const now = Date.now();
  const entry = signInRateMap.get(key);
  if (!entry || now >= entry.resetAt) {
    signInRateMap.set(key, { count: 1, resetAt: now + SIGN_IN_WINDOW_MS });
    return { allowed: true, resetIn: SIGN_IN_WINDOW_MS };
  }
  if (entry.count >= max) {
    return { allowed: false, resetIn: entry.resetAt - now };
  }
  entry.count++;
  return { allowed: true, resetIn: entry.resetAt - now };
}

setInterval(() => {
  const now = Date.now();
  for (const [key, entry] of signInRateMap) {
    if (now >= entry.resetAt) signInRateMap.delete(key);
  }
}, SIGN_IN_WINDOW_MS * 2);

const authRoute: FastifyPluginAsync = async (app) => {
  app.get("/auth/password-status", async (_req, reply) => {
    reply.header("Cache-Control", "no-store, no-cache, must-revalidate");
    reply.header("Pragma", "no-cache");
    return reply.send({ required: Boolean(expectedHash) });
  });

  app.post("/auth/check", async (req, reply) => {
    const { password } = (req.body as any) ?? {};
    const clientIp = (req.headers["x-forwarded-for"] as string)?.split(",")[0]?.trim() || req.ip || "unknown";

    if (!expectedHash) {
      return reply.send({ ok: true, required: false });
    }

    const rateLimit = checkAuthRateLimit(clientIp);
    if (!rateLimit.allowed) {
      reply.header("Retry-After", Math.ceil(rateLimit.resetIn / 1000));
      return reply.status(429).send({ ok: false, error: `Too many attempts. Try again in ${Math.ceil(rateLimit.resetIn / 1000)} seconds.` });
    }

    const provided = typeof password === "string" ? password.trim() : "";
    if (!provided) {
      return reply.status(401).send({ ok: false });
    }

    const providedHash = crypto.pbkdf2Sync(provided, SALT, 100000, 64, "sha512").toString("hex");
    const valid = crypto.timingSafeEqual(Buffer.from(providedHash), Buffer.from(expectedHash));
    if (!valid) {
      return reply.status(401).send({ ok: false });
    }

    return reply.send({ ok: true });
  });

  app.post("/auth/device-status", async (req, reply) => {
    try {
      if (!hasSupabaseAdminConfig() || !hasDeviceHashSecret()) {
        return reply.send({ banned: false, reason: null, skipped: true });
      }

      const deviceId = requireDeviceId((req.body as any)?.deviceId);
      const deviceHash = hashDeviceId(deviceId);
      const supabase = getSupabaseAdmin();
      const { data, error } = await supabase
        .from("device_bans")
        .select("reason, banned_until")
        .eq("device_hash", deviceHash)
        .maybeSingle() as any;

      if (error) {
        if (isMissingRelationError(error)) {
          return reply.send({ banned: false, reason: null, skipped: true });
        }
        throw error;
      }

      const record = data as { reason?: string; banned_until?: string | null } | null;
      const activeBan = Boolean(record && (!record.banned_until || new Date(record.banned_until).getTime() > Date.now()));
      return reply.send({
        banned: activeBan,
        reason: activeBan ? record?.reason ?? null : null,
      });
    } catch (err) {
      logger.warn({ err }, "Device-ban check unavailable");
      return reply.send({ banned: false, reason: null, skipped: true });
    }
  });

  app.get("/auth/context", async (req, reply) => {
    try {
      if (!hasSupabaseAdminConfig()) {
        return reply.send({ isBanned: false, banReason: null, skipped: true });
      }

      const authed = await getAuthedUser(req.headers.authorization);
      if (!authed) {
        return reply.status(401).send({ error: "Authentication required." });
      }

      const supabase = getSupabaseAdmin();
      const { data: banRow, error: banError } = await supabase
        .from("user_bans")
        .select("reason, banned_until")
        .eq("user_id", authed.user.id)
        .maybeSingle() as any;

      if (banError) {
        if (isMissingRelationError(banError)) {
          return reply.send({ isBanned: false, banReason: null, skipped: true });
        }
        throw banError;
      }

      const banRecord = banRow as { reason?: string; banned_until?: string | null } | null;
      const banned = Boolean(banRecord && (!banRecord.banned_until || new Date(banRecord.banned_until).getTime() > Date.now()));
      return reply.send({
        isBanned: banned,
        banReason: banned ? banRecord?.reason ?? null : null,
      });
    } catch (err) {
      logger.warn({ err }, "Auth context unavailable");
      return reply.send({ isBanned: false, banReason: null, skipped: true });
    }
  });

  /**
   * Username + password sign-in.
   *
   * Accounts are identified by a username, but Supabase Auth stores the real
   * email, so the username -> email mapping has to happen somewhere. It happens
   * here and never leaves the server. The browser only learns whether the
   * credentials were valid, which is all a login form needs. Doing the lookup in
   * the browser (the old `/auth/resolve-username`) handed anyone who guessed a
   * username that account's real email address.
   */
  app.post("/auth/sign-in", async (req, reply) => {
    reply.header("Cache-Control", "no-store");

    const body = (req.body as any) ?? {};
    const username = normalizeUsername(body.username);
    const password = typeof body.password === "string" ? body.password : "";

    // Identical answer for "no such username" and "wrong password", so this
    // cannot be used to find out which accounts exist.
    const rejection = { error: "Incorrect username or password." };

    if (username.length < 3 || !password) {
      return reply.status(401).send(rejection);
    }
    if (!hasSupabaseAdminConfig()) {
      return reply.status(503).send({ error: "Sign-in is not available right now." });
    }

    const supabaseUrl = getSupabaseUrl();
    const anonKey = getSupabaseAnonKey();
    if (!supabaseUrl || !anonKey) {
      return reply.status(503).send({ error: "Sign-in is not available right now." });
    }

    const clientIp = (req.headers["x-forwarded-for"] as string)?.split(",")[0]?.trim() || req.ip || "unknown";
    const perIp = checkSignInRateLimit(`ip:${clientIp}`, SIGN_IN_MAX_PER_IP);
    const perUsername = checkSignInRateLimit(`username:${username}`, SIGN_IN_MAX_PER_USERNAME);
    const blocked = !perIp.allowed ? perIp : !perUsername.allowed ? perUsername : null;
    if (blocked) {
      const retryAfter = Math.ceil(blocked.resetIn / 1000);
      reply.header("Retry-After", retryAfter);
      return reply.status(429).send({
        error: `Too many sign-in attempts. Try again in ${Math.ceil(retryAfter / 60)} minutes.`,
      });
    }

    try {
      const admin = getSupabaseAdmin();
      const { data: profile, error: profileError } = (await admin
        .from("profiles")
        .select("id")
        .eq("username", username)
        .maybeSingle()) as any;

      if (profileError) throw profileError;

      let accountEmail: string | null = null;
      if (profile?.id) {
        const { data: lookedUp } = await admin.auth.admin.getUserById(profile.id);
        accountEmail = lookedUp?.user?.email?.trim() || null;
      }

      // Older accounts were created with `<username>@unstableuser.com` as the
      // auth address, so try that too; a missing profile simply skips it.
      const candidates = [...new Set([accountEmail, `${username}@unstableuser.com`])].filter(
        (email): email is string => Boolean(email)
      );

      for (const email of candidates) {
        const tokenRes = await fetch(`${supabaseUrl}/auth/v1/token?grant_type=password`, {
          method: "POST",
          headers: { apikey: anonKey, "Content-Type": "application/json" },
          body: JSON.stringify({ email, password }),
        });

        const session = (await tokenRes.json().catch(() => null)) as
          | { access_token?: string; refresh_token?: string; expires_in?: number; token_type?: string }
          | null;

        if (!tokenRes.ok || !session?.access_token || !session?.refresh_token) continue;

        // The session, not the email: that is all the client needs, and it is
        // what `supabase.auth.setSession` accepts.
        return reply.send({
          access_token: session.access_token,
          refresh_token: session.refresh_token,
          expires_in: session.expires_in ?? null,
          token_type: session.token_type ?? "bearer",
        });
      }

      return reply.status(401).send(rejection);
    } catch (err) {
      logger.warn({ err }, "Sign-in lookup failed");
      return reply.status(503).send({ error: "Sign-in is not available right now." });
    }
  });

  app.post("/auth/register-device", async (req, reply) => {
    try {
      if (!hasSupabaseAdminConfig() || !hasDeviceHashSecret()) {
        return reply.send({ ok: true, skipped: true });
      }

      const authed = await getAuthedUser(req.headers.authorization);
      if (!authed) {
        return reply.status(401).send({ error: "Authentication required." });
      }

      const deviceId = requireDeviceId((req.body as any)?.deviceId);
      const deviceHash = hashDeviceId(deviceId);
      const supabase = getSupabaseAdmin();

      const { error } = await (supabase.from("user_devices") as any).upsert({
        user_id: authed.user.id,
        device_hash: deviceHash,
        last_seen_at: new Date().toISOString(),
      }, { onConflict: "user_id,device_hash" });

      if (error) throw error;

      return reply.send({ ok: true });
    } catch (err) {
      logger.warn({ err }, "Device registration unavailable; continuing without device registry");
      return reply.send({ ok: true, skipped: true });
    }
  });
};

export default authRoute;
