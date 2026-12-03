-- A1.1 ratified Agent persistence foundation. All user-authored or derived content is
-- stored as a bounded authenticated envelope; runtime flags and production keys remain off.

CREATE TABLE agent_conversations (
  id text PRIMARY KEY CHECK (length(id) BETWEEN 1 AND 80),
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title_envelope text CHECK (title_envelope IS NULL OR octet_length(title_envelope) <= 100000),
  status text NOT NULL CHECK (status IN ('active', 'archived', 'deleted')),
  schema_version integer NOT NULL CHECK (schema_version = 1),
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  UNIQUE (id, user_id),
  CHECK (expires_at >= created_at)
);
CREATE INDEX idx_agent_conversations_owner_status_updated ON agent_conversations(user_id, status, updated_at DESC);

CREATE TABLE agent_runs (
  id text PRIMARY KEY CHECK (length(id) BETWEEN 1 AND 80),
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  conversation_id text NOT NULL,
  parent_run_id text,
  client_request_id text NOT NULL CHECK (length(client_request_id) BETWEEN 1 AND 80),
  request_fingerprint_envelope text CHECK (request_fingerprint_envelope IS NULL OR octet_length(request_fingerprint_envelope) <= 100000),
  status text NOT NULL CHECK (status IN ('queued','running','awaiting_user','partially_completed','completed','failed','cancelled','outcome_unknown')),
  intent_version text NOT NULL CHECK (length(intent_version) BETWEEN 1 AND 80),
  catalog_version text NOT NULL CHECK (length(catalog_version) BETWEEN 1 AND 80),
  provider text,
  model text,
  planner_request_count integer NOT NULL DEFAULT 0 CHECK (planner_request_count BETWEEN 0 AND 1),
  read_resolution_count integer NOT NULL DEFAULT 0 CHECK (read_resolution_count BETWEEN 0 AND 8),
  write_action_count integer NOT NULL DEFAULT 0 CHECK (write_action_count BETWEEN 0 AND 4),
  lease_generation integer NOT NULL DEFAULT 0 CHECK (lease_generation >= 0),
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  terminal_at timestamptz,
  failure_code text,
  budget_state text NOT NULL CHECK (budget_state IN ('not_requested','reserved','settled','uncertain','not_applicable')),
  schema_version integer NOT NULL CHECK (schema_version = 1),
  UNIQUE (id, user_id),
  UNIQUE (user_id, client_request_id),
  FOREIGN KEY (conversation_id, user_id) REFERENCES agent_conversations(id, user_id) ON DELETE CASCADE,
  FOREIGN KEY (parent_run_id, user_id) REFERENCES agent_runs(id, user_id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX uq_agent_one_active_run_per_owner ON agent_runs(user_id) WHERE status IN ('queued','running');
CREATE INDEX idx_agent_runs_owner_status_created ON agent_runs(user_id, status, created_at DESC);
CREATE INDEX idx_agent_runs_unknown_created ON agent_runs(user_id, created_at) WHERE status = 'outcome_unknown';

CREATE TABLE agent_messages (
  id text PRIMARY KEY CHECK (length(id) BETWEEN 1 AND 80),
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  conversation_id text NOT NULL,
  run_id text,
  role text NOT NULL CHECK (role IN ('user','assistant','system_notice')),
  content_envelope text NOT NULL CHECK (octet_length(content_envelope) <= 100000),
  content_fingerprint_envelope text CHECK (content_fingerprint_envelope IS NULL OR octet_length(content_fingerprint_envelope) <= 100000),
  created_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  redacted_at timestamptz,
  UNIQUE (id, user_id),
  CHECK (expires_at <= created_at + interval '90 days'),
  FOREIGN KEY (conversation_id, user_id) REFERENCES agent_conversations(id, user_id) ON DELETE CASCADE,
  FOREIGN KEY (run_id, user_id) REFERENCES agent_runs(id, user_id) ON DELETE CASCADE
);
CREATE INDEX idx_agent_messages_owner_conversation_created ON agent_messages(user_id, conversation_id, created_at);
CREATE INDEX idx_agent_messages_expiry ON agent_messages(expires_at) WHERE redacted_at IS NULL;

CREATE TABLE agent_run_admission (
  user_id text PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  run_id text NOT NULL,
  lease_generation integer NOT NULL CHECK (lease_generation >= 0),
  lease_token_hash text CHECK (lease_token_hash IS NULL OR lease_token_hash ~ '^[0-9a-f]{64}$'),
  lease_expires_at timestamptz,
  updated_at timestamptz NOT NULL,
  UNIQUE (run_id),
  UNIQUE (run_id, user_id),
  CHECK ((lease_token_hash IS NULL) = (lease_expires_at IS NULL)),
  FOREIGN KEY (run_id, user_id) REFERENCES agent_runs(id, user_id) ON DELETE CASCADE
);
CREATE INDEX idx_agent_admission_lease_expiry ON agent_run_admission(lease_expires_at) WHERE lease_expires_at IS NOT NULL;

CREATE TABLE agent_run_steps (
  id text PRIMARY KEY CHECK (length(id) BETWEEN 1 AND 80),
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  run_id text NOT NULL,
  step_index integer NOT NULL CHECK (step_index BETWEEN 0 AND 63),
  kind text NOT NULL CHECK (kind IN ('plan','local_read','policy','dispatch','reconcile')),
  status text NOT NULL CHECK (status IN ('started','completed','failed','skipped','outcome_unknown')),
  tool_id text,
  input_fingerprint_envelope text CHECK (input_fingerprint_envelope IS NULL OR octet_length(input_fingerprint_envelope) <= 100000),
  output_fingerprint_envelope text CHECK (output_fingerprint_envelope IS NULL OR octet_length(output_fingerprint_envelope) <= 100000),
  safe_output_ref text CHECK (safe_output_ref IS NULL OR length(safe_output_ref) <= 160),
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  failure_code text,
  UNIQUE (run_id, step_index),
  UNIQUE (id, user_id),
  FOREIGN KEY (run_id, user_id) REFERENCES agent_runs(id, user_id) ON DELETE CASCADE
);
CREATE INDEX idx_agent_steps_owner_run ON agent_run_steps(user_id, run_id, step_index);

CREATE TABLE agent_actions (
  id text PRIMARY KEY CHECK (length(id) BETWEEN 1 AND 80),
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  run_id text NOT NULL,
  tool_id text NOT NULL CHECK (tool_id IN ('mutation.focus.manual_log','mutation.tests.log','mutation.personal_task.create')),
  catalog_version text NOT NULL CHECK (length(catalog_version) BETWEEN 1 AND 80),
  payload_schema_version integer NOT NULL CHECK (payload_schema_version = 1),
  payload_envelope text CHECK (payload_envelope IS NULL OR octet_length(payload_envelope) <= 100000),
  payload_fingerprint_envelope text CHECK (payload_fingerprint_envelope IS NULL OR octet_length(payload_fingerprint_envelope) <= 100000),
  target_refs text NOT NULL CHECK (octet_length(target_refs) <= 8192),
  expected_revisions text NOT NULL CHECK (octet_length(expected_revisions) <= 8192),
  risk text NOT NULL CHECK (risk = 'R1'),
  status text NOT NULL CHECK (status IN ('proposed','awaiting_user','approved','rejected','expired','dispatching','committed','failed','outcome_unknown','reconciled_committed','reconciled_failed')),
  operation_key text NOT NULL CHECK (length(operation_key) BETWEEN 1 AND 120),
  approval_id text,
  presentation_id text,
  preview_envelope text CHECK (preview_envelope IS NULL OR octet_length(preview_envelope) <= 100000),
  presented_summary_hash_envelope text CHECK (presented_summary_hash_envelope IS NULL OR octet_length(presented_summary_hash_envelope) <= 100000),
  presented_at timestamptz,
  preview_expires_at timestamptz,
  expires_at timestamptz NOT NULL,
  dispatch_generation integer CHECK (dispatch_generation IS NULL OR dispatch_generation >= 0),
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  terminal_at timestamptz,
  redacted_at timestamptz,
  unknown_since timestamptz,
  manual_escalated_at timestamptz,
  failure_code text,
  UNIQUE (id, user_id),
  UNIQUE (user_id, operation_key),
  FOREIGN KEY (run_id, user_id) REFERENCES agent_runs(id, user_id) ON DELETE CASCADE,
  CHECK ((presentation_id IS NULL) = (presented_at IS NULL)),
  CHECK (preview_expires_at IS NULL OR (presented_at IS NOT NULL AND preview_expires_at > presented_at)),
  CHECK (status NOT IN ('dispatching','outcome_unknown') OR dispatch_generation IS NOT NULL)
);
CREATE INDEX idx_agent_actions_owner_run_status ON agent_actions(user_id, run_id, status);
CREATE UNIQUE INDEX uq_agent_action_presentation_id ON agent_actions(user_id, presentation_id) WHERE presentation_id IS NOT NULL;
CREATE INDEX idx_agent_actions_terminal_expiry ON agent_actions(terminal_at) WHERE terminal_at IS NOT NULL AND redacted_at IS NULL;
CREATE INDEX idx_agent_actions_unknown ON agent_actions(user_id, unknown_since) WHERE status = 'outcome_unknown';

CREATE TABLE agent_action_dependencies (
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  run_id text NOT NULL,
  action_id text NOT NULL,
  depends_on_action_id text NOT NULL,
  ordinal integer NOT NULL CHECK (ordinal BETWEEN 0 AND 31),
  dependency_kind text NOT NULL CHECK (dependency_kind IN ('requires_commit','ordering')),
  created_at timestamptz NOT NULL,
  PRIMARY KEY (action_id, depends_on_action_id),
  CHECK (action_id <> depends_on_action_id),
  FOREIGN KEY (run_id, user_id) REFERENCES agent_runs(id, user_id) ON DELETE CASCADE,
  FOREIGN KEY (action_id, user_id) REFERENCES agent_actions(id, user_id) ON DELETE CASCADE,
  FOREIGN KEY (depends_on_action_id, user_id) REFERENCES agent_actions(id, user_id) ON DELETE CASCADE
);
CREATE INDEX idx_agent_dependencies_owner_run ON agent_action_dependencies(user_id, run_id, ordinal);

CREATE TABLE agent_permissions (
  id text PRIMARY KEY CHECK (length(id) BETWEEN 1 AND 80),
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  permission_kind text NOT NULL CHECK (permission_kind IN ('execution','data_sharing')),
  scope text NOT NULL CHECK (length(scope) BETWEEN 1 AND 100),
  purpose text NOT NULL CHECK (length(purpose) BETWEEN 1 AND 100),
  provider_scope text NOT NULL CHECK (length(provider_scope) BETWEEN 1 AND 100),
  status text NOT NULL CHECK (status IN ('granted','revoked')),
  grant_version integer NOT NULL CHECK (grant_version > 0),
  granted_at timestamptz NOT NULL,
  revoked_at timestamptz,
  expires_at timestamptz,
  source text NOT NULL CHECK (source IN ('user_confirmation','managed_grant')),
  policy_version text NOT NULL CHECK (length(policy_version) BETWEEN 1 AND 40),
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  UNIQUE (id, user_id),
  CHECK ((status = 'granted' AND revoked_at IS NULL) OR (status = 'revoked' AND revoked_at IS NOT NULL)),
  CHECK (expires_at IS NULL OR expires_at > granted_at),
  CHECK (revoked_at IS NULL OR revoked_at >= granted_at)
);
CREATE UNIQUE INDEX uq_agent_active_permission_scope ON agent_permissions(user_id, permission_kind, scope, purpose, provider_scope) WHERE status = 'granted';
CREATE INDEX idx_agent_permissions_expiry ON agent_permissions(user_id, status, expires_at);

CREATE TABLE agent_approvals (
  id text PRIMARY KEY CHECK (length(id) BETWEEN 1 AND 80),
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  action_id text NOT NULL,
  action_fingerprint_envelope text CHECK (action_fingerprint_envelope IS NULL OR octet_length(action_fingerprint_envelope) <= 100000),
  target_refs text NOT NULL CHECK (octet_length(target_refs) <= 8192),
  expected_revisions text NOT NULL CHECK (octet_length(expected_revisions) <= 8192),
  risk text NOT NULL CHECK (risk = 'R1'),
  decision text NOT NULL CHECK (decision IN ('approved','denied','expired','revoked')),
  source text NOT NULL CHECK (source IN ('user_confirmation','managed_grant')),
  permission_id text,
  permission_grant_version integer CHECK (permission_grant_version IS NULL OR permission_grant_version > 0),
  policy_version text NOT NULL CHECK (length(policy_version) BETWEEN 1 AND 40),
  presentation_id text NOT NULL CHECK (length(presentation_id) BETWEEN 1 AND 80),
  presented_summary_hash_envelope text CHECK (presented_summary_hash_envelope IS NULL OR octet_length(presented_summary_hash_envelope) <= 100000),
  field_set text NOT NULL CHECK (octet_length(field_set) <= 4096),
  data_categories text NOT NULL CHECK (octet_length(data_categories) <= 2048),
  decided_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  redacted_at timestamptz,
  created_at timestamptz NOT NULL,
  UNIQUE (id, user_id),
  UNIQUE (action_id, user_id, presentation_id),
  FOREIGN KEY (action_id, user_id) REFERENCES agent_actions(id, user_id) ON DELETE CASCADE,
  FOREIGN KEY (permission_id, user_id) REFERENCES agent_permissions(id, user_id) ON DELETE RESTRICT,
  CHECK (expires_at > decided_at),
  CHECK ((source = 'managed_grant' AND permission_id IS NOT NULL AND permission_grant_version IS NOT NULL) OR (source = 'user_confirmation'))
);
CREATE INDEX idx_agent_approvals_owner_action_decided ON agent_approvals(user_id, action_id, decided_at DESC);

ALTER TABLE agent_actions
  ADD CONSTRAINT fk_agent_actions_approval_owner FOREIGN KEY (approval_id, user_id) REFERENCES agent_approvals(id, user_id) ON DELETE SET NULL (approval_id);

CREATE TABLE agent_action_receipts (
  id text PRIMARY KEY CHECK (length(id) BETWEEN 1 AND 80),
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  action_id text NOT NULL,
  operation_key text NOT NULL CHECK (length(operation_key) BETWEEN 1 AND 120),
  domain_event_id text,
  domain_entity_type text CHECK (domain_entity_type IS NULL OR domain_entity_type IN ('focus_session','test_log','personal_task')),
  domain_entity_id text CHECK (domain_entity_id IS NULL OR length(domain_entity_id) BETWEEN 1 AND 80),
  outcome text NOT NULL CHECK (outcome IN ('committed','failed','rejected','outcome_unknown','reconciled_committed','reconciled_failed')),
  receipt_version integer NOT NULL CHECK (receipt_version = 1),
  safe_summary_envelope text CHECK (safe_summary_envelope IS NULL OR octet_length(safe_summary_envelope) <= 100000),
  summary_redacted_at timestamptz,
  created_at timestamptz NOT NULL,
  committed_at timestamptz,
  expires_at timestamptz NOT NULL,
  UNIQUE (action_id),
  UNIQUE (user_id, operation_key),
  FOREIGN KEY (action_id, user_id) REFERENCES agent_actions(id, user_id) ON DELETE CASCADE,
  CHECK (expires_at <= created_at + interval '365 days'),
  CHECK (
    (outcome IN ('committed','reconciled_committed') AND committed_at IS NOT NULL AND domain_event_id IS NOT NULL AND domain_entity_type IS NOT NULL AND domain_entity_id IS NOT NULL)
    OR (outcome NOT IN ('committed','reconciled_committed') AND committed_at IS NULL)
  )
);
CREATE INDEX idx_agent_receipts_expiry ON agent_action_receipts(expires_at);

CREATE TABLE agent_questions (
  id text PRIMARY KEY CHECK (length(id) BETWEEN 1 AND 80),
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  run_id text NOT NULL,
  action_id text,
  question_kind text NOT NULL CHECK (length(question_kind) BETWEEN 1 AND 60),
  field_path text NOT NULL CHECK (length(field_path) BETWEEN 1 AND 100),
  prompt_key text NOT NULL CHECK (length(prompt_key) BETWEEN 1 AND 100),
  choices_envelope text CHECK (choices_envelope IS NULL OR octet_length(choices_envelope) <= 100000),
  status text NOT NULL CHECK (status IN ('open','answered','expired','cancelled')),
  source_message_id text,
  created_at timestamptz NOT NULL,
  answered_at timestamptz,
  expires_at timestamptz NOT NULL,
  UNIQUE (id, user_id),
  FOREIGN KEY (run_id, user_id) REFERENCES agent_runs(id, user_id) ON DELETE CASCADE,
  FOREIGN KEY (action_id, user_id) REFERENCES agent_actions(id, user_id) ON DELETE CASCADE,
  FOREIGN KEY (source_message_id, user_id) REFERENCES agent_messages(id, user_id) ON DELETE SET NULL (source_message_id),
  CHECK (expires_at <= created_at + interval '90 days')
);
CREATE INDEX idx_agent_questions_owner_status_expiry ON agent_questions(user_id, status, expires_at);

CREATE TABLE agent_settings (
  user_id text PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  mode text NOT NULL DEFAULT 'advisor' CHECK (mode IN ('advisor','managed')),
  timezone text NOT NULL CHECK (length(timezone) BETWEEN 1 AND 80),
  daily_question_cap integer NOT NULL DEFAULT 0 CHECK (daily_question_cap BETWEEN 0 AND 2),
  daily_proactive_cap integer NOT NULL DEFAULT 0 CHECK (daily_proactive_cap BETWEEN 0 AND 2),
  settings_version integer NOT NULL DEFAULT 1 CHECK (settings_version > 0),
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL
);

CREATE TABLE agent_operation_tombstones (
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  operation_key text NOT NULL CHECK (length(operation_key) BETWEEN 1 AND 120),
  action_id text NOT NULL CHECK (length(action_id) BETWEEN 1 AND 80),
  reason text NOT NULL CHECK (reason IN ('payload_expired','conversation_deleted','user_redacted')),
  created_at timestamptz NOT NULL,
  PRIMARY KEY (user_id, operation_key)
);
CREATE INDEX idx_agent_tombstones_created ON agent_operation_tombstones(user_id, created_at);

CREATE TABLE agent_key_audit (
  id text PRIMARY KEY CHECK (length(id) BETWEEN 1 AND 80),
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  record_id text NOT NULL CHECK (length(record_id) BETWEEN 1 AND 80),
  operation text NOT NULL CHECK (operation IN ('envelope_created','dek_rewrapped','content_reencrypted','recovery_check')),
  from_key_version text CHECK (from_key_version IS NULL OR length(from_key_version) BETWEEN 1 AND 64),
  to_key_version text CHECK (to_key_version IS NULL OR length(to_key_version) BETWEEN 1 AND 64),
  occurred_at timestamptz NOT NULL,
  outcome text NOT NULL CHECK (outcome IN ('succeeded','failed'))
);
CREATE INDEX idx_agent_key_audit_owner_time ON agent_key_audit(user_id, occurred_at DESC);
