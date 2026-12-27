-- OAuth 2.0 Device Authorization Grant (RFC 8628) for coding-agent
-- CLI clients in headless/SSH settings (v1.0.0).
--
-- Security model: device codes, user codes and access/refresh tokens
-- are high-entropy opaque values; only SHA-256 hashes are stored,
-- exactly like API keys. A device code becomes usable only after an
-- owner approves it with their existing API key on the verification
-- page; the issued tokens inherit that owner (and optional project)
-- and can never exceed the approving key's scopes. Access tokens are
-- short-lived and audience-bound to the MCP resource; refresh tokens
-- rotate within a family so reuse of an old refresh token revokes
-- the whole family.

CREATE TABLE oauth_device_codes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id TEXT NOT NULL,
  device_code_hash TEXT NOT NULL UNIQUE,
  user_code_hash TEXT NOT NULL UNIQUE,
  -- Scopes the client asked for; granted_scopes is what the owner
  -- actually approved (capped by the approving API key's scopes).
  requested_scopes TEXT[] NOT NULL,
  granted_scopes TEXT[],
  audience TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'approved', 'denied', 'consumed')),
  owner_id TEXT,
  project_id UUID REFERENCES projects (id) ON DELETE CASCADE,
  approved_by_api_key_id UUID REFERENCES api_keys (id) ON DELETE SET NULL,
  interval_seconds INTEGER NOT NULL DEFAULT 5 CHECK (interval_seconds >= 1),
  last_polled_at TIMESTAMPTZ,
  expires_at TIMESTAMPTZ NOT NULL,
  approved_at TIMESTAMPTZ,
  consumed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_oauth_device_user_code ON oauth_device_codes (user_code_hash);
CREATE INDEX idx_oauth_device_status_expiry
  ON oauth_device_codes (status, expires_at);
CREATE INDEX idx_oauth_device_owner
  ON oauth_device_codes (owner_id, created_at DESC);
CREATE TRIGGER trg_oauth_device_updated_at BEFORE UPDATE ON oauth_device_codes
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE oauth_tokens (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  kind TEXT NOT NULL CHECK (kind IN ('access', 'refresh')),
  token_hash TEXT NOT NULL UNIQUE,
  -- Refresh-token rotation family: every token minted from one device
  -- approval (and its refreshes) shares a family_id. Reuse of a
  -- rotated-out refresh token revokes the entire family.
  family_id UUID NOT NULL,
  owner_id TEXT NOT NULL,
  project_id UUID REFERENCES projects (id) ON DELETE CASCADE,
  client_id TEXT NOT NULL,
  scopes TEXT[] NOT NULL,
  audience TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  revoked_at TIMESTAMPTZ,
  replaced_by_id UUID REFERENCES oauth_tokens (id) ON DELETE SET NULL,
  last_used_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_oauth_tokens_hash ON oauth_tokens (token_hash);
CREATE INDEX idx_oauth_tokens_family ON oauth_tokens (family_id);
CREATE INDEX idx_oauth_tokens_owner_created
  ON oauth_tokens (owner_id, created_at DESC);
CREATE INDEX idx_oauth_tokens_expiry ON oauth_tokens (expires_at);
CREATE TRIGGER trg_oauth_tokens_updated_at BEFORE UPDATE ON oauth_tokens
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();
