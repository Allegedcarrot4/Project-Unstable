# Plan — TASK-1 Baseline security review of the repository

**Outcome:** A shallow (STRIDE / OWASP Top 10 / OWASP LLM Top 10 / Supply Chain) security audit of the Unstable codebase on `main`, reported by severity in `BASELINE_SECURITY_REVIEW.md`.

**What was done:**
- Reviewed every source file group: `artifacts/api-server/src` (app, routes auth/ai/health/releases/source, lib logger/supabase-admin), `artifacts/app/src` (App.tsx, supabase.ts, lib/*, components, pages, hooks), `lib/*` (api-zod, api-client-react, api-spec, db), Dockerfiles, CI, config, vendored tooling treated as third-party.
- Checked injection sinks (`innerHTML`/`dangerouslySetInnerHTML`/`eval`/`document.write`), SSRF surface, authN/authZ, rate limits, crypto, error handling, LLM output handling, dependency pinning.
- Reported findings: 1 HIGH (SSRF on `/source/fetch`), 1 MEDIUM (rate-limit keyed on spoofable `X-Forwarded-For`), 2 LOW (AI quota fail-open, ephemeral `AUTH_SALT`), plus 1 defensive note (hardcoded Supabase anon-key fallback).

**Choices made:**
- Shallow audit depth (user selected over deep).
- No CRITICAL findings; did not pad the report.
- Rejected the `document.write`/`eval` matches as intentional, scoped features.

**How it was checked:** Manual code reading + targeted `rg` over the source tree; confirmed AI content flows through React components (no XSS sink), password compare uses `crypto.timingSafeEqual`, SQL goes through the parameterized Supabase client.

**Result:** `BASELINE_SECURITY_REVIEW.md` (repo root). Follow-on remediation tasks created for P1/P2/P3.
