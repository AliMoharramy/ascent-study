import { NextResponse } from "next/server";
import { agentApiEnabledV1, getAgentApiDependenciesV1 } from "@/agent/api-runtime";
import { AgentPersistenceError, exportAgentDataV1 } from "@/agent/persistence";
import { ApiError, api } from "@/server/http";

export const GET = api(async ({ db, userId }) => {
  if (!agentApiEnabledV1()) throw new ApiError(503, "agent_disabled", "Agent API is unavailable");
  const dependencies = getAgentApiDependenciesV1();
  if (!dependencies) throw new ApiError(503, "agent_unavailable", "Agent key custody is unavailable");

  try {
    const data = await exportAgentDataV1({ db, ownerId: userId, exportedAt: dependencies.now(), keys: dependencies.keys });
    return NextResponse.json(data);
  } catch (error) {
    if (error instanceof AgentPersistenceError && error.code === "export_too_large") {
      throw new ApiError(413, "export_too_large", "Agent export exceeds the supported bound");
    }
    throw error;
  }
}, { mutating: false, rateLimited: true, noStore: true });
