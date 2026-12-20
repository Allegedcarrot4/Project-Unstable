# Baseline Security Review — Unstable Node (`main`)

**Workstream:** Vulnerability Discovery & Remediation  
**Task:** [`TASK-1`] Baseline security review of the repository  
**Date:** 2026-12-16  
**Depth:** Shallow — STRIDE / OWASP Top 10:2021 / OWASP LLM Top 10 / Supply Chain  
**Branch audited:** `main` (== `origin/main`, clean working tree)

## Summary

The repo was reviewed end-to-end across the Fastify backend (`artifacts/api-server/src`), the React frontend (`artifacts/app/src`), shared libs (`lib/*`), scripts, Dockerfiles, CI, and config. Reviewed file groups: `artifacts/api-server/src/{app,routes/lib}`, `artifacts/app/src/{lib,components,pages,hooks}`, `lib/{api-zod,api-client-react,api-spec,db}`, `Dockerfile`, `Dockerfile.frontend`, `deploy/frontend/nginx.conf.template`, `.github/workflows`, `.env.example`, and vendored/repo-local tooling (`drift/`, `Ultraviolet/`, `scramjet/` treated as vendored).

**No CRITICAL findings.** One HIGH finding, one MEDIUM finding, two LOW findings, plus several defensive recommendations. Full list below, ordered by severity.

---

## Findings

### [P1] [security] HIGH — Open SSRF proxy on `/source/fetch` (no allow-list)

`artifacts/api-server/src/routes/source.ts`

The `/api/source/fetch` endpoint accepts an arbitrary `url` query parameter, parses it, and server-side-fetches it via `fetch(url.href)` with `rejectUnauthorized: false` (TLS verification disabled) and `redirect: "follow"`. There is **no allow-list or private-network restriction**, so an attacker can use the server as a proxy to reach internal services (metadata endpoints, intranet APIs, other tenants). This is server-side request forgery (OWASP A10: SSRF) and is exploitable without authentication.

**Suggested fix:** Add an allow-list of permitted hosts/schemes (public https only), block private/reserved IP ranges (RFC 1918, link-local, loopback), keep TLS verification enabled, and drop `redirect: "follow"` or bound the redirect count.

---

### [P2] [security] MEDIUM — Auth rate limit keyed on trustable `X-Forwarded-For`

`artifacts/api-server/src/routes/auth.ts:57-61` (clientIp extraction)

`checkAuthRateLimit` and `checkSignInRateLimit` derive the client IP from `X-Forwarded-For` (`split(",")[0].trim()`), falling back to `req.ip`. When the app is deployed behind the Nginx frontend (the documented two-service production setup), Nginx sets `X-Forwarded-For: $proxy_add_x_forwarded_for`, which a client can spoof by sending its own `X-Forwarded-For` header first. An attacker can then prepend an arbitrary IP, causing rate-limit buckets to be attributed to that forged IP and evading the per-IP brute-force protection on `/auth/check` (5 attempts/min) and `/auth/sign-in` (8 per username / 40 per IP per 10 min).

**Suggested fix:** Trust `X-Forwarded-For` only when behind a known proxy, and use the right-most untrusted entry or `req.ip` (the immediate peer) for rate-limiting. Alternatively rate-limit by a device/session fingerprint in addition to IP.

---

### [P3] [security] LOW — AI quota storage missing ⇒ credit limit silently disabled

`artifacts/api-server/src/routes/ai.ts:readQuota` / `consumeCredits`

When the `ai_usage` table / `ai_consume` function is not yet applied in Supabase (the schema lives outside this repo), `readQuota` returns `toQuota(0)` with `enforced: false` and `consumeCredits` falls back to per-IP rate limiting only. The deployment logs a configuration error but **AI remains usable without any credit limit**, so the 10-credit/day allowance is not enforced until the schema is applied. This is an insecure default (missing security control).

**Suggested fix:** Fail closed — return 503 on `/ai/quota` and `/ai/chat` when quota storage is unavailable, or gate the feature behind a startup check. Document that the Supabase AI credit schema must be applied before deploying.

---

### [P3] [security] LOW — Password hash salt not persisted when `AUTH_SALT` unset

`artifacts/api-server/src/routes/auth.ts:22-29`

When `AUTH_SALT` is not set, `SALT` is `crypto.randomBytes(16)` generated fresh at every process start and never persisted. `expectedHash` (the stored password hash) is therefore computed with an ephemeral salt; on any restart the hash no longer matches, so the login password (set via `PASSWORD`) stops working until the env is re-read. Combined with the comment "There is no fallback password," this can lock out an operator after a restart/deploy.

**Suggested fix:** Require `AUTH_SALT` in production (startup error if missing), or derive/persist a stable salt so the password hash survives restarts.

---

### [P3] [security] LOW (defensive) — Hardcoded Supabase anon key in frontend fallback

`artifacts/app/src/supabase.ts:6-8`

`SUPABASE_ANON_KEY` has a long hardcoded fallback string used when `VITE_SUPABASE_ANON_KEY` is unset. Anon keys are meant to be public, so this is not a secret leak, but baking a project-specific anon key into the bundle couples every self-hosted deployment to that project and makes key rotation/repointing impossible without a rebuild.

**Suggested fix:** Remove the fallback or make it clearly opt-in; require `VITE_SUPABASE_ANON_KEY` at build time.

---

### Not findings (reviewed and rejected)

- `document.write` in `openCloakPopup` (`App.tsx:754`) — static, fully HTML-escaped decoy page; intended tab-cloaking feature, not user-controlled.
- `eval(code)` in devtools injection (`App.tsx:6786`) — same-origin eruda console injection, gated behind a user action; not reachable from untrusted input.
- `setTimeout`/`setInterval` matches — all benign timers; no `eval(setTimeout(string))` pattern.
- LLM output (`ai.ts`, `AIChat.tsx`, `ChatHub.tsx`) — rendered through React components/text nodes, no `innerHTML`/`dangerouslySetInnerHTML` on model content; no LLM05 issue.
- `drizzle-orm/node-postgres` usage — parameterized queries via Supabase client; no string-concatenation SQL injection.
- `crypto.timingSafeEqual` for password comparison — constant-time, good.
- `pbkdf2Sync` with 100000 iterations — appropriate work factor.
- `rejectUnauthorized: false` only on the SSRF endpoint (covered by P1).

---

## Supply chain

Dependencies are pinned via `pnpm-workspace.yaml` catalog + `pnpm-lock.yaml`, `esbuild` overridden to `0.28.1`, non-platform packages stripped. `minimumReleaseAge: 1440` is enabled with `minimumReleaseAgeExclude` for trusted scopes only. `dependabot.yml` runs weekly for npm and GitHub Actions. No dependency manifest was modified as part of this baseline (no new-dependency age check needed).

---

## Next steps for the continuous pipeline

1. **Fix P1 (SSRF)** — add allow-list + private-network block on `/source/fetch`, with a test proving internal hosts are rejected.
2. **Fix P2 (rate-limit spoofing)** — rate-limit on unspoofable peer identity.
3. **Address P3 quota + salt** — fail closed on missing quota storage; require/persist `AUTH_SALT`.
4. **Create the remediation backlog** — track every finding to closure in `tasks/`.
5. **Set up always-on scanning** — scheduled security audit + `Factory Security Review` on each PR (see pipeline proposal below).

---

## Files reviewed (coverage)

- `artifacts/api-server/src/` — app.ts, index.ts, routes/{auth,ai,health,releases,source,index}.ts, lib/{logger,supabase-admin}.ts, middlewares/
- `artifacts/app/src/` — App.tsx, main.tsx, index.css, supabase.ts, lib/{ai-quota,ai,bookmarks,codec,deployment,downloads,e2ee,errorContext,errorHandler,extensions,gamePersonalization,gameStore,history,proxy,securly,ssh-transport,utils,widgets,wisp-relay}.ts, components/, pages/, hooks/
- `lib/` — api-zod/src/{generated,index}.ts, api-client-react/src/index.ts, api-spec/openapi.yaml, db/src/{schema,index}.ts
- Config/infra — Dockerfile, Dockerfile.frontend, Dockerfile.sandbox, deploy/{frontend,sandbox}/nginx.conf.template, .env.example, .github/workflows/{drift-wasm,opencode}.yml, dependabot.yml, pnpm-workspace.yaml, package.json, tsconfig.base.json
- Vendored (not edited) — Ultraviolet/, scramjet/, drift/, Project-Unstable/ (gitignored clone)
