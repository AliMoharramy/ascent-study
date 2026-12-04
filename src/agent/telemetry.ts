import { z } from "zod";
import { actionToolIdV1Schema, utcDateTimeV1Schema } from "@/agent/contracts/v1";
import { runStatesV1, actionStatesV1 } from "@/agent/state";

export const agentAuditEventV1Schema = z
  .object({
    schemaVersion: z.literal(1),
    eventId: z.string().min(1).max(80),
    ownerId: z.string().min(1).max(80),
    runId: z.string().min(1).max(80).nullable(),
    actionId: z.string().min(1).max(80).nullable(),
    toolId: actionToolIdV1Schema.nullable(),
    event:
      z.enum([
        "run_admitted",
        "run_transition",
        "action_transition",
        "permission_granted",
        "permission_revoked",
        "approval_decided",
        "dispatch_denied",
        "reconciliation_required",
        "reconciliation_completed",
      ]),
    decisionCode: z.string().min(1).max(60).nullable(),
    runState: z.enum(runStatesV1).nullable(),
    actionState: z.enum(actionStatesV1).nullable(),
    policyVersion: z.string().min(1).max(40),
    occurredAt: utcDateTimeV1Schema,
  })
  .strict();

export type AgentAuditEventV1 = z.infer<typeof agentAuditEventV1Schema>;
