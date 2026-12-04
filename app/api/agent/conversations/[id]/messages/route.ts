import { NextResponse } from "next/server";
import { z } from "zod";
import { agentApiEnabledV1, getAgentApiDependenciesV1 } from "@/agent/api-runtime";
import { AgentPersistenceError, createAgentMessageV1 } from "@/agent/persistence";
import { readAgentJsonBodyV1 } from "@/agent/http";
import { ApiError, api } from "@/server/http";

const conversationIdV1Schema = z.string().min(1).max(80);
const createMessageRequestV1Schema = z.object({
  content: z.string().min(1).max(8_000).refine((value) => value.trim().length > 0, "Message must not be empty"),
}).strict();

export const POST = api(async ({ db, userId, req, params }) => {
  if (!agentApiEnabledV1()) throw new ApiError(503, "agent_disabled", "Agent API is unavailable");
  const dependencies = getAgentApiDependenciesV1();
  if (!dependencies) throw new ApiError(503, "agent_unavailable", "Agent key custody is unavailable");
  const { id } = await params;
  const conversationId = conversationIdV1Schema.parse(id);
  const input = createMessageRequestV1Schema.parse(await readAgentJsonBodyV1(req));
  const createdAt = dependencies.now();
  const messageId = dependencies.newId();

  try {
    await createAgentMessageV1({
      db,
      ownerId: userId,
      conversationId,
      messageId,
      role: "user",
      content: input.content,
      createdAt,
      keys: dependencies.keys,
    });
  } catch (error) {
    if (error instanceof AgentPersistenceError && error.code === "conversation_unavailable") {
      throw new ApiError(404, "not_found", "Conversation not found");
    }
    throw error;
  }

  return NextResponse.json({ id: messageId, conversationId, role: "user", createdAt }, { status: 201 });
}, { mutating: true, noStore: true });
