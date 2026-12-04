import { z } from "zod";

export const agentIntakeDiagnosticCodeV1Schema = z.enum([
  "planned", "clarification_required", "provider_disabled", "provider_unavailable", "provider_policy_mismatch",
  "provider_policy_unapproved", "provider_policy_changed", "provider_identity_invalid", "current_message_consent_required", "context_consent_changed",
  "budget_daily_requests", "budget_monthly_requests", "budget_daily_tokens", "budget_monthly_tokens", "budget_daily_cost",
  "budget_monthly_cost", "budget_duplicate_request", "budget_payload_exceeded", "deadline_or_cancelled", "deadline_exceeded", "intake_identity_invalid",
  "message_size_invalid", "unsafe_bidi_control", "date_environment_invalid", "read_clock_mismatch", "read_descriptor_unanchored",
  "read_limit_exceeded", "provider_response_invalid", "provider_refused", "provider_output_too_large", "provider_output_token_limit",
  "intake_unavailable", "intake_result_too_large", "persistence_unavailable", "stale_lease", "planner_request_exhausted",
  "provider_outcome_unknown", "duplicate_processing", "stale_worker", "in_progress", "completed_result", "turn_unavailable",
  "fact_evidence_invalid", "fact_time_invalid", "fact_date_invalid", "fact_text_evidence_invalid", "fact_kind_evidence_invalid",
  "fact_interleaved_evidence_invalid", "action_evidence_invalid", "action_numeric_evidence_invalid", "action_time_evidence_invalid",
  "proposal_fields_invalid", "action_title_evidence_invalid", "proposal_output_invalid", "proposal_schema_invalid",
  "read_output_invalid", "read_request_mismatch", "read_result_mismatch", "read_output_too_large", "read_descriptor_invalid",
  "read_tool_unavailable", "capacity_context_invalid",
]);

export type AgentIntakeDiagnosticCodeV1 = z.infer<typeof agentIntakeDiagnosticCodeV1Schema>;

/** Carries only a server-authored, closed-set code across the intake boundary. */
export class AgentIntakeDiagnosticErrorV1 extends Error {
  constructor(readonly code: AgentIntakeDiagnosticCodeV1) {
    super("Agent intake operation failed");
    this.name = "AgentIntakeDiagnosticErrorV1";
  }
}

export function failAgentIntakeV1(code: AgentIntakeDiagnosticCodeV1): never {
  throw new AgentIntakeDiagnosticErrorV1(code);
}
