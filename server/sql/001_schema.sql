-- MindPilot AI Zero-SaaS Multi-Tenant Schema (Control Plane + Agents + Vector RAG + Memory + Approvals + Traces)
CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- D10a: Plans
CREATE TABLE IF NOT EXISTS plans (
  code                TEXT PRIMARY KEY CHECK (code IN ('free', 'pro', 'team', 'enterprise')),
  name                TEXT NOT NULL,
  price_cents         INTEGER NOT NULL DEFAULT 0,
  max_agents          INTEGER NOT NULL DEFAULT 2,
  max_docs            INTEGER NOT NULL DEFAULT 10,
  max_chunks          INTEGER NOT NULL DEFAULT 250,
  monthly_runs        INTEGER NOT NULL DEFAULT 250,
  monthly_tokens      INTEGER NOT NULL DEFAULT 250000,
  max_steps_per_run   INTEGER NOT NULL DEFAULT 4,
  max_seats           INTEGER NOT NULL DEFAULT 1,
  log_days            INTEGER NOT NULL DEFAULT 7
);

-- D1: Users & Sessions
CREATE TABLE IF NOT EXISTS users (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  display_name        TEXT NOT NULL,
  email               TEXT NOT NULL UNIQUE,
  password_hash       TEXT NOT NULL,
  platform_role       TEXT NOT NULL DEFAULT 'user' CHECK (platform_role IN ('user', 'support', 'platform_admin')),
  email_verified      BOOLEAN NOT NULL DEFAULT false,
  verify_token        TEXT,
  reset_token         TEXT,
  reset_expires_at    TIMESTAMPTZ,
  status              TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended')),
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS app_sessions (
  token_hash          TEXT PRIMARY KEY,
  user_id             UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  active_tenant_id    UUID,
  expires_at          TIMESTAMPTZ NOT NULL,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- D2: Tenants, RBAC & Scoped API Keys
CREATE TABLE IF NOT EXISTS tenants (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name                TEXT NOT NULL,
  slug                TEXT NOT NULL UNIQUE,
  plan_code           TEXT NOT NULL DEFAULT 'free' REFERENCES plans(code),
  subscription_status TEXT NOT NULL DEFAULT 'active' CHECK (subscription_status IN ('active', 'past_due', 'cancelled')),
  owner_user_id       UUID REFERENCES users(id) ON DELETE SET NULL,
  runs_used_month     INTEGER NOT NULL DEFAULT 0 CHECK (runs_used_month >= 0),
  tokens_used_month   INTEGER NOT NULL DEFAULT 0 CHECK (tokens_used_month >= 0),
  billing_period      TEXT NOT NULL DEFAULT to_char(now(), 'YYYY-MM'),
  status              TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended')),
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS memberships (
  tenant_id           UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id             UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role                TEXT NOT NULL DEFAULT 'builder' CHECK (role IN ('owner', 'builder', 'reviewer', 'user')),
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, user_id)
);

CREATE TABLE IF NOT EXISTS tenant_invites (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  email               TEXT NOT NULL,
  role                TEXT NOT NULL DEFAULT 'builder' CHECK (role IN ('builder', 'reviewer', 'user')),
  invite_token        TEXT NOT NULL UNIQUE,
  status              TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'accepted', 'revoked')),
  invited_by          UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS api_keys (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name                TEXT NOT NULL,
  key_prefix          TEXT NOT NULL,
  key_hash            TEXT NOT NULL UNIQUE,
  scope               TEXT NOT NULL DEFAULT 'run' CHECK (scope IN ('read', 'run', 'admin')),
  revoked             BOOLEAN NOT NULL DEFAULT false,
  last_used_at        TIMESTAMPTZ,
  created_by          UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- D3 / D4: Agents & Immutable Prompt Versions
CREATE TABLE IF NOT EXISTS agents (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name                TEXT NOT NULL,
  description         TEXT NOT NULL DEFAULT '',
  active_version      INTEGER NOT NULL DEFAULT 1,
  model_name          TEXT NOT NULL DEFAULT 'local-mindpilot-v2',
  temperature         REAL NOT NULL DEFAULT 0.2,
  max_steps           INTEGER NOT NULL DEFAULT 4,
  token_ceiling       INTEGER NOT NULL DEFAULT 2500,
  allowed_tools       JSONB NOT NULL DEFAULT '["knowledge_search","calculator","policy_lookup"]'::jsonb,
  memory_enabled      BOOLEAN NOT NULL DEFAULT true,
  status              TEXT NOT NULL DEFAULT 'published' CHECK (status IN ('draft', 'published', 'paused')),
  created_by          UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS prompt_versions (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  agent_id            UUID NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  version_num         INTEGER NOT NULL,
  system_prompt       TEXT NOT NULL,
  change_note         TEXT NOT NULL DEFAULT '',
  created_by          UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (agent_id, version_num)
);

-- D5 / D6: Knowledge Base Sources & Local TF-IDF Vector Chunks
CREATE TABLE IF NOT EXISTS knowledge_sources (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  title               TEXT NOT NULL,
  doc_type            TEXT NOT NULL DEFAULT 'text',
  content_hash        TEXT NOT NULL,
  size_bytes          INTEGER NOT NULL DEFAULT 0,
  chunk_count         INTEGER NOT NULL DEFAULT 0,
  injection_flagged   BOOLEAN NOT NULL DEFAULT false,
  created_by          UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS knowledge_chunks (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  source_id           UUID NOT NULL REFERENCES knowledge_sources(id) ON DELETE CASCADE,
  chunk_index         INTEGER NOT NULL,
  content             TEXT NOT NULL,
  tfidf_vec           JSONB NOT NULL DEFAULT '{}'::jsonb,
  injection_flagged   BOOLEAN NOT NULL DEFAULT false,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- D7 / D8: Conversations, Messages & Opt-In Memory
CREATE TABLE IF NOT EXISTS conversations (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  agent_id            UUID NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  user_id             UUID REFERENCES users(id) ON DELETE SET NULL,
  title               TEXT NOT NULL DEFAULT 'New Conversation',
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS messages (
  id                  BIGSERIAL PRIMARY KEY,
  tenant_id           UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  conversation_id     UUID NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  role                TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'tool')),
  content             TEXT NOT NULL,
  citations           JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS memory_items (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id             UUID REFERENCES users(id) ON DELETE SET NULL,
  agent_id            UUID REFERENCES agents(id) ON DELETE CASCADE,
  fact_key            TEXT NOT NULL,
  fact_value          TEXT NOT NULL,
  provenance          TEXT NOT NULL DEFAULT 'user_opt_in',
  expires_at          TIMESTAMPTZ,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- D9: Human-in-the-Loop Approvals & Run Traces
CREATE TABLE IF NOT EXISTS approvals (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  agent_id            UUID NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  conversation_id     UUID REFERENCES conversations(id) ON DELETE SET NULL,
  requested_by        UUID REFERENCES users(id) ON DELETE SET NULL,
  tool_name           TEXT NOT NULL,
  tool_input          JSONB NOT NULL DEFAULT '{}'::jsonb,
  status              TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
  decision_reason     TEXT NOT NULL DEFAULT '',
  tool_output         JSONB,
  decided_by          UUID REFERENCES users(id) ON DELETE SET NULL,
  decided_at          TIMESTAMPTZ,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS run_traces (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  request_id          TEXT NOT NULL,
  tenant_id           UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  agent_id            UUID REFERENCES agents(id) ON DELETE SET NULL,
  conversation_id     UUID REFERENCES conversations(id) ON DELETE SET NULL,
  provider_used       TEXT NOT NULL DEFAULT 'local-mindpilot-v2',
  status              TEXT NOT NULL CHECK (status IN ('completed', 'pending_approval', 'blocked', 'error')),
  user_prompt         TEXT NOT NULL,
  steps_json          JSONB NOT NULL DEFAULT '[]'::jsonb,
  citations_json      JSONB NOT NULL DEFAULT '[]'::jsonb,
  injection_flagged   BOOLEAN NOT NULL DEFAULT false,
  tokens_used         INTEGER NOT NULL DEFAULT 0,
  cost_usd_micros     INTEGER NOT NULL DEFAULT 0,
  latency_ms          INTEGER NOT NULL DEFAULT 0,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- D10b: Invoices & Webhook Idempotency
CREATE TABLE IF NOT EXISTS billing_invoices (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  plan_code           TEXT NOT NULL REFERENCES plans(code),
  amount_cents        INTEGER NOT NULL,
  status              TEXT NOT NULL CHECK (status IN ('paid', 'open', 'void')),
  provider_ref        TEXT,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS webhook_events (
  event_id            TEXT PRIMARY KEY,
  provider            TEXT NOT NULL,
  event_type          TEXT NOT NULL,
  payload_json        JSONB NOT NULL,
  processed_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- D11: Abuse Reports, Audit Events & Platform Settings
CREATE TABLE IF NOT EXISTS abuse_reports (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           UUID REFERENCES tenants(id) ON DELETE SET NULL,
  reporter_id         UUID REFERENCES users(id) ON DELETE SET NULL,
  category            TEXT NOT NULL DEFAULT 'support' CHECK (category IN ('abuse', 'safety', 'bug', 'billing', 'support')),
  subject             TEXT NOT NULL,
  details             TEXT NOT NULL,
  status              TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'reviewed', 'actioned', 'dismissed')),
  reviewed_by         UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS audit_events (
  id                  BIGSERIAL PRIMARY KEY,
  tenant_id           UUID,
  actor_user_id       UUID REFERENCES users(id) ON DELETE SET NULL,
  action              TEXT NOT NULL,
  entity_type         TEXT NOT NULL,
  entity_id           TEXT,
  request_id          TEXT,
  meta                JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS platform_settings (
  key                 TEXT PRIMARY KEY,
  value_json          JSONB NOT NULL,
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_mp_agents_tenant ON agents(tenant_id);
CREATE INDEX IF NOT EXISTS idx_mp_chunks_tenant ON knowledge_chunks(tenant_id, source_id);
CREATE INDEX IF NOT EXISTS idx_mp_traces_tenant ON run_traces(tenant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_mp_approvals_tenant ON approvals(tenant_id, status);
CREATE INDEX IF NOT EXISTS idx_mp_audit_tenant ON audit_events(tenant_id, id DESC);
