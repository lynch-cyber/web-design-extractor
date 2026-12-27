-- Tahap C: crawl page outcomes. Visited pages plus skipped/failed
-- links with reasons (brief §5.5: record pages skipped and reasons).
-- Additive only; existing rows default to visited/depth 0.

ALTER TABLE pages
  ADD COLUMN status TEXT NOT NULL DEFAULT 'visited'
    CHECK (status IN ('visited', 'skipped', 'failed')),
  ADD COLUMN depth INTEGER NOT NULL DEFAULT 0 CHECK (depth >= 0),
  ADD COLUMN skip_reason TEXT;

CREATE INDEX idx_pages_job_status ON pages (job_id, status, created_at);
