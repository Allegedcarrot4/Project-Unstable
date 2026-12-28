-- ════════════════════════════════════════════════════════════════════════════
-- UNSTABLE NODE - FORGE / EXTENSIONS SUPABASE SCHEMA
-- Apply each section in your Supabase SQL Editor:
--   https://app.supabase.com/project/[YOUR_PROJECT_ID]/sql
-- ════════════════════════════════════════════════════════════════════════════

-- ─── Forge-generated extension history ─────────────────────────────────────
-- Records extensions produced by Unstable Forge (admin-gated AI generation).
-- The actual file bytes live client-side; this table keeps metadata so the
-- Forge UI can list regenerate/re-install candidates across devices.

CREATE TABLE IF NOT EXISTS forge_generated (
  id UUID DEFAULT GEN_RANDOM_UUID() PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  version TEXT NOT NULL DEFAULT '1.0.0',
  description TEXT,
  store_id TEXT,            -- if derived from a Chrome Web Store extension
  source TEXT NOT NULL DEFAULT 'forge', -- 'forge' | 'store' | 'file'
  manifest JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_forge_generated_user_id ON forge_generated(user_id);
CREATE INDEX IF NOT EXISTS idx_forge_generated_created_at ON forge_generated(created_at DESC);

-- ─── Extension catalog (published/seed extensions) ─────────────────────────
-- Curated store extensions surfaced in the Unstable extensions store.

CREATE TABLE IF NOT EXISTS extension_catalog (
  id UUID DEFAULT GEN_RANDOM_UUID() PRIMARY KEY,
  store_id TEXT UNIQUE NOT NULL,          -- Chrome Web Store a-p id
  name TEXT NOT NULL,
  description TEXT,
  icon_url TEXT,
  category TEXT,
  is_featured BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_extension_catalog_featured ON extension_catalog(is_featured);

-- Row-level security: users can only read their own forge history.
ALTER TABLE forge_generated ENABLE ROW LEVEL SECURITY;
CREATE POLICY IF NOT EXISTS forge_generated_own ON forge_generated
  FOR ALL USING (auth.uid() = user_id);

-- extension_catalog is publicly readable.
ALTER TABLE extension_catalog ENABLE ROW LEVEL SECURITY;
CREATE POLICY IF NOT EXISTS extension_catalog_public ON extension_catalog
  FOR SELECT USING (true);
