import type { KeyProviderV1 } from "@/agent/crypto";

export interface AgentApiDependenciesV1 {
  keys: KeyProviderV1;
  now(): string;
  newId(): string;
}

/** Agent endpoints are off unless explicitly enabled, and the global kill switch always wins. */
export function agentApiEnabledV1(): boolean {
  return process.env.AGENT_ENABLED === "true" && process.env.AGENT_DISABLE_ALL !== "true";
}

/**
 * No production key custody provider is configured in A1.1. Keep the route unavailable until
 * the host supplies one through a reviewed server integration; there is no environment-key fallback.
 */
export function getAgentApiDependenciesV1(): AgentApiDependenciesV1 | null {
  return null;
}
