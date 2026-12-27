-- 0001_initial_schema.sql
-- Adapted from db/schema.sql (kept as reference) for Milestone 1 Tahap A.
--
-- Owner model: `owner_id` (TEXT) is the tenant principal resolved from an
-- API key; it is denormalized onto every tenant-owned table so every
-- repository query can filter on it directly. `project_id` is an
-- optional grouping under an owner, never a substitute for owner checks.
-- API keys store only a SHA-256 hash plus a non-secret lookup prefix.

CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE OR REPLACE FUNCTION set_updated_at() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at = now();
  RETURN NEW;
END;
$$;

CREATE TABLE projects (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id TEXT NOT NULL,
  name TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_projects_owner_created ON projects (owner_id, created_at DESC);
CREATE TRIGGER trg_projects_updated_at BEFORE UPDATE ON projects
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE api_keys (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id TEXT NOT NULL,
  project_id UUID REFERENCES projects (id) ON DELETE CASCADE,
  label TEXT NOT NULL,
  -- Non-secret lookup prefix, e.g. 'wde_ab12cd34'. Not unique on its own;
  -- authentication compares the full hash in constant time.
  key_prefix TEXT NOT NULL,
  key_hash TEXT NOT NULL UNIQUE,
  scopes TEXT[] NOT NULL DEFAULT ARRAY['extract:read', 'extract:write'],
  last_used_at TIMESTAMPTZ,
  expires_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_api_keys_prefix ON api_keys (key_prefix);
CREATE INDEX idx_api_keys_owner_created ON api_keys (owner_id, created_at DESC);
CREATE TRIGGER trg_api_keys_updated_at BEFORE UPDATE ON api_keys
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE extraction_jobs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id TEXT NOT NULL,
  project_id UUID REFERENCES projects (id) ON DELETE CASCADE,
  target_url TEXT NOT NULL,
  normalized_origin TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'running', 'completed', 'failed', 'cancelled')),
  options JSONB NOT NULL DEFAULT '{}'::jsonb,
  progress JSONB NOT NULL DEFAULT '{}'::jsonb,
  warnings JSONB NOT NULL DEFAULT '[]'::jsonb,
  result JSONB,
  -- Sanitized error only: stable code + safe message. Never stack/path.
  error_code TEXT,
  error_message TEXT,
  cancel_requested_at TIMESTAMPTZ,
  attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  started_at TIMESTAMPTZ,
  completed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_jobs_owner_created ON extraction_jobs (owner_id, created_at DESC);
CREATE INDEX idx_jobs_owner_status_created
  ON extraction_jobs (owner_id, status, created_at DESC);
CREATE INDEX idx_jobs_status_created ON extraction_jobs (status, created_at);
CREATE INDEX idx_jobs_project_created ON extraction_jobs (project_id, created_at DESC);
CREATE TRIGGER trg_jobs_updated_at BEFORE UPDATE ON extraction_jobs
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE pages (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id TEXT NOT NULL,
  job_id UUID NOT NULL REFERENCES extraction_jobs (id) ON DELETE CASCADE,
  url TEXT NOT NULL,
  title TEXT,
  status_code INTEGER,
  viewport JSONB,
  -- FK added after assets exists (circular with assets.page_id).
  screenshot_asset_id UUID,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_pages_job ON pages (job_id, created_at);
CREATE INDEX idx_pages_owner_job ON pages (owner_id, job_id);

CREATE TABLE assets (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id TEXT NOT NULL,
  job_id UUID NOT NULL REFERENCES extraction_jobs (id) ON DELETE CASCADE,
  page_id UUID REFERENCES pages (id) ON DELETE SET NULL,
  source_url TEXT NOT NULL,
  final_url TEXT,
  asset_type TEXT NOT NULL CHECK (asset_type IN (
    'image', 'svg', 'font', 'stylesheet', 'script',
    'video', 'audio', 'screenshot', 'other'
  )),
  mime_type TEXT,
  extension TEXT,
  byte_size BIGINT CHECK (byte_size IS NULL OR byte_size >= 0),
  sha256 TEXT,
  -- Generated key relative to STORAGE_ROOT; never a remote filename.
  storage_key TEXT,
  width INTEGER,
  height INTEGER,
  alt_text TEXT,
  source_context JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_assets_job_type ON assets (job_id, asset_type, created_at);
CREATE INDEX idx_assets_owner_job ON assets (owner_id, job_id, created_at);
CREATE INDEX idx_assets_hash ON assets (sha256);
-- One stored copy per content hash per job (dedupe at the DB level too).
CREATE UNIQUE INDEX uq_assets_job_sha256
  ON assets (job_id, sha256) WHERE sha256 IS NOT NULL;

ALTER TABLE pages
  ADD CONSTRAINT fk_pages_screenshot_asset
  FOREIGN KEY (screenshot_asset_id) REFERENCES assets (id) ON DELETE SET NULL;

CREATE TABLE design_tokens (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id TEXT NOT NULL,
  job_id UUID NOT NULL REFERENCES extraction_jobs (id) ON DELETE CASCADE,
  category TEXT NOT NULL,
  token_name TEXT NOT NULL,
  token_value JSONB NOT NULL,
  confidence NUMERIC(4, 3) CHECK (confidence IS NULL OR (confidence >= 0 AND confidence <= 1)),
  evidence JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_tokens_job_category ON design_tokens (job_id, category);
CREATE INDEX idx_tokens_owner_job ON design_tokens (owner_id, job_id);

CREATE TABLE components (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id TEXT NOT NULL,
  job_id UUID NOT NULL REFERENCES extraction_jobs (id) ON DELETE CASCADE,
  page_id UUID REFERENCES pages (id) ON DELETE CASCADE,
  component_type TEXT NOT NULL,
  selector TEXT,
  name TEXT,
  bounding_box JSONB,
  computed_styles JSONB NOT NULL DEFAULT '{}'::jsonb,
  screenshot_asset_id UUID REFERENCES assets (id) ON DELETE SET NULL,
  confidence NUMERIC(4, 3) CHECK (confidence IS NULL OR (confidence >= 0 AND confidence <= 1)),
  evidence JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_components_job ON components (job_id, created_at);
CREATE INDEX idx_components_owner_job ON components (owner_id, job_id);

CREATE TABLE exports (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id TEXT NOT NULL,
  job_id UUID NOT NULL REFERENCES extraction_jobs (id) ON DELETE CASCADE,
  format TEXT NOT NULL CHECK (format IN ('zip', 'json')),
  status TEXT NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'running', 'completed', 'failed', 'cancelled')),
  storage_key TEXT,
  byte_size BIGINT CHECK (byte_size IS NULL OR byte_size >= 0),
  sha256 TEXT,
  error_code TEXT,
  error_message TEXT,
  expires_at TIMESTAMPTZ,
  completed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_exports_owner_created ON exports (owner_id, created_at DESC);
CREATE INDEX idx_exports_job ON exports (job_id, created_at DESC);
CREATE TRIGGER trg_exports_updated_at BEFORE UPDATE ON exports
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();
