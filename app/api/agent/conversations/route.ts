import { NextResponse } from "next/server";
import { z } from "zod";
import { createAgentConversationV1 } from "@/agent/persistence";
import { agentApiEnabledV1, getAgentApiDependenciesV1 } from "@/agent/api-runtime";
import { readAgentJsonBodyV1 } from "@/agent/http";
import { ApiError, api } from "@/server/http";

const createConversationRequestV1Schema = z.object({
  title: z.string().max(200).refine((value) => value.trim().length > 0, "Title must not be empty").optional(),
}).strict();

export const POST = api(async ({ db, userId, req }) => {
  if (!agentApiEnabledV1()) throw new ApiError(503, "agent_disabled", "Agent API is unavailable");
  const dependencies = getAgentApiDependenciesV1();
  if (!dependencies) throw new ApiError(503, "agent_unavailable", "Agent key custody is unavailable");
  const input = createConversationRequestV1Schema.parse(await readAgentJsonBodyV1(req));
  const createdAt = dependencies.now();
  const conversationId = dependencies.newId();

  await createAgentConversationV1({
    db,
    ownerId: userId,
    conversationId,
    createdAt,
    title: input.title,
    keys: dependencies.keys,
  });
  return NextResponse.json({ id: conversationId, status: "active", createdAt }, { status: 201 });
}, { mutating: true, noStore: true });
