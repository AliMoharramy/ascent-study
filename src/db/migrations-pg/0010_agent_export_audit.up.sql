CREATE TABLE agent_export_audit (
  id text PRIMARY KEY CHECK (length(id) BETWEEN 1 AND 80),
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  exported_at timestamptz NOT NULL,
  outcome text NOT NULL CHECK (outcome IN ('succeeded','failed')),
  record_count integer NOT NULL CHECK (record_count BETWEEN 0 AND 2001),
  response_bytes integer CHECK (response_bytes IS NULL OR response_bytes BETWEEN 0 AND 10485760),
  failure_code text CHECK (failure_code IS NULL OR length(failure_code) BETWEEN 1 AND 40),
  expires_at timestamptz NOT NULL CHECK (expires_at <= exported_at + interval '365 days'),
  CHECK ((outcome='succeeded' AND response_bytes IS NOT NULL AND failure_code IS NULL) OR
         (outcome='failed' AND response_bytes IS NULL AND failure_code IS NOT NULL))
);
CREATE INDEX idx_agent_export_audit_owner_time ON agent_export_audit(user_id, exported_at DESC);
CREATE INDEX idx_agent_export_audit_expiry ON agent_export_audit(expires_at);
