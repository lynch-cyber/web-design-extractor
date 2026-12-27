-- Milestone 2: visual intelligence persistence (brief §6).
-- design_tokens/components existed since 0001 but were never populated.
-- Additive only: occurrence counts, pattern examples, explicit
-- inferred flag, plus layout_regions and responsive_analyses tables.
-- Components are inferred visual patterns, never source components;
-- the inferred flag is stored so API consumers cannot miss it.

ALTER TABLE design_tokens
  ADD COLUMN occurrence_count INTEGER NOT NULL DEFAULT 1
    CHECK (occurrence_count >= 1),
  ADD COLUMN metadata JSONB NOT NULL DEFAULT '{}'::jsonb;

CREATE INDEX idx_tokens_owner_job_category
  ON design_tokens (owner_id, job_id, category, created_at);

ALTER TABLE components
  ADD COLUMN occurrence_count INTEGER NOT NULL DEFAULT 1
    CHECK (occurrence_count >= 1),
  ADD COLUMN examples JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN inferred BOOLEAN NOT NULL DEFAULT TRUE,
  ADD COLUMN viewport TEXT;

CREATE INDEX idx_components_owner_job_type
  ON components (owner_id, job_id, component_type, created_at);

CREATE TABLE layout_regions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id TEXT NOT NULL,
  job_id UUID NOT NULL REFERENCES extraction_jobs (id) ON DELETE CASCADE,
  page_id UUID REFERENCES pages (id) ON DELETE SET NULL,
  page_url TEXT NOT NULL,
  region_type TEXT NOT NULL,
  viewport TEXT NOT NULL,
  selector TEXT NOT NULL,
  bounding_box JSONB NOT NULL,
  layout JSONB NOT NULL DEFAULT '{}'::jsonb,
  confidence NUMERIC(4, 3)
    CHECK (confidence IS NULL OR (confidence >= 0 AND confidence <= 1)),
  evidence JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_regions_owner_job
  ON layout_regions (owner_id, job_id, created_at);
CREATE INDEX idx_regions_job_type
  ON layout_regions (job_id, region_type, viewport);

CREATE TABLE responsive_analyses (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id TEXT NOT NULL,
  job_id UUID NOT NULL REFERENCES extraction_jobs (id) ON DELETE CASCADE,
  page_url TEXT NOT NULL,
  changes JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_responsive_owner_job
  ON responsive_analyses (owner_id, job_id, created_at);
