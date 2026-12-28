-- MindPilot AI Defense-in-Depth PostgreSQL Row-Level Security (RLS)
ALTER TABLE agents             ENABLE ROW LEVEL SECURITY;
ALTER TABLE prompt_versions    ENABLE ROW LEVEL SECURITY;
ALTER TABLE knowledge_sources  ENABLE ROW LEVEL SECURITY;
ALTER TABLE knowledge_chunks   ENABLE ROW LEVEL SECURITY;
ALTER TABLE conversations      ENABLE ROW LEVEL SECURITY;
ALTER TABLE messages           ENABLE ROW LEVEL SECURITY;
ALTER TABLE memory_items       ENABLE ROW LEVEL SECURITY;
ALTER TABLE approvals          ENABLE ROW LEVEL SECURITY;
ALTER TABLE run_traces         ENABLE ROW LEVEL SECURITY;
ALTER TABLE api_keys           ENABLE ROW LEVEL SECURITY;
ALTER TABLE billing_invoices   ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS p_mp_agents     ON agents;
DROP POLICY IF EXISTS p_mp_versions   ON prompt_versions;
DROP POLICY IF EXISTS p_mp_sources    ON knowledge_sources;
DROP POLICY IF EXISTS p_mp_chunks     ON knowledge_chunks;
DROP POLICY IF EXISTS p_mp_convs      ON conversations;
DROP POLICY IF EXISTS p_mp_msgs       ON messages;
DROP POLICY IF EXISTS p_mp_memory     ON memory_items;
DROP POLICY IF EXISTS p_mp_approvals  ON approvals;
DROP POLICY IF EXISTS p_mp_traces     ON run_traces;
DROP POLICY IF EXISTS p_mp_keys       ON api_keys;
DROP POLICY IF EXISTS p_mp_invoices   ON billing_invoices;

CREATE POLICY p_mp_agents    ON agents            USING (COALESCE(current_setting('app.current_tenant_id', true), '') = '' OR tenant_id::text = current_setting('app.current_tenant_id', true));
CREATE POLICY p_mp_versions  ON prompt_versions   USING (COALESCE(current_setting('app.current_tenant_id', true), '') = '' OR tenant_id::text = current_setting('app.current_tenant_id', true));
CREATE POLICY p_mp_sources   ON knowledge_sources USING (COALESCE(current_setting('app.current_tenant_id', true), '') = '' OR tenant_id::text = current_setting('app.current_tenant_id', true));
CREATE POLICY p_mp_chunks    ON knowledge_chunks  USING (COALESCE(current_setting('app.current_tenant_id', true), '') = '' OR tenant_id::text = current_setting('app.current_tenant_id', true));
CREATE POLICY p_mp_convs     ON conversations     USING (COALESCE(current_setting('app.current_tenant_id', true), '') = '' OR tenant_id::text = current_setting('app.current_tenant_id', true));
CREATE POLICY p_mp_msgs      ON messages          USING (COALESCE(current_setting('app.current_tenant_id', true), '') = '' OR tenant_id::text = current_setting('app.current_tenant_id', true));
CREATE POLICY p_mp_memory    ON memory_items      USING (COALESCE(current_setting('app.current_tenant_id', true), '') = '' OR tenant_id::text = current_setting('app.current_tenant_id', true));
CREATE POLICY p_mp_approvals ON approvals         USING (COALESCE(current_setting('app.current_tenant_id', true), '') = '' OR tenant_id::text = current_setting('app.current_tenant_id', true));
CREATE POLICY p_mp_traces    ON run_traces        USING (COALESCE(current_setting('app.current_tenant_id', true), '') = '' OR tenant_id::text = current_setting('app.current_tenant_id', true));
CREATE POLICY p_mp_keys      ON api_keys          USING (COALESCE(current_setting('app.current_tenant_id', true), '') = '' OR tenant_id::text = current_setting('app.current_tenant_id', true));
CREATE POLICY p_mp_invoices  ON billing_invoices  USING (COALESCE(current_setting('app.current_tenant_id', true), '') = '' OR tenant_id::text = current_setting('app.current_tenant_id', true));
