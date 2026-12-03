import { createHash } from "node:crypto";
import { z } from "zod";
import {
  actionToolIdV1Schema,
  validatedExecutionCommandV1Schema,
  type ResolvedEntityRefV1,
  type RevisionBindingV1,
} from "@/agent/contracts/v1";

export type CanonicalJson =
  | null
  | boolean
  | number
  | string
  | CanonicalJson[]
  | { [key: string]: CanonicalJson };

function isPlainObject(value: object): boolean {
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/**
 * Serializes JSON values with lexically sorted object keys. Arrays keep their order.
 * Undefined values, non-finite numbers, cycles, and non-plain objects are rejected.
 */
export function canonicalJsonV1(value: unknown): string {
  const active = new Set<object>();

  const visit = (item: unknown): string => {
    if (item === null) return "null";
    if (typeof item === "string" || typeof item === "boolean") return JSON.stringify(item);
    if (typeof item === "number") {
      if (!Number.isFinite(item)) throw new TypeError("Canonical JSON cannot contain a non-finite number");
      return Object.is(item, -0) ? "0" : JSON.stringify(item);
    }
    if (Array.isArray(item)) {
      if (active.has(item)) throw new TypeError("Canonical JSON cannot contain a cycle");
      if (Object.getOwnPropertySymbols(item).length > 0) throw new TypeError("Canonical JSON cannot contain symbol keys");
      const extraKeys = Object.keys(item).filter((key) => !/^(0|[1-9][0-9]*)$/.test(key));
      if (extraKeys.length > 0) throw new TypeError("Canonical JSON arrays cannot contain named properties");
      active.add(item);
      const values: string[] = [];
      for (let index = 0; index < item.length; index += 1) {
        if (!Object.prototype.hasOwnProperty.call(item, index)) {
          throw new TypeError("Canonical JSON arrays cannot contain holes");
        }
        values.push(visit(item[index]));
      }
      const result = "[" + values.join(",") + "]";
      active.delete(item);
      return result;
    }
    if (typeof item === "object") {
      if (!isPlainObject(item)) throw new TypeError("Canonical JSON accepts only plain objects");
      if (active.has(item)) throw new TypeError("Canonical JSON cannot contain a cycle");
      if (Object.getOwnPropertySymbols(item).length > 0) throw new TypeError("Canonical JSON cannot contain symbol keys");
      active.add(item);
      const object = item as Record<string, unknown>;
      const keys = Object.keys(object).sort();
      const result =
        "{" +
        keys
          .map((key) => {
            const descriptor = Object.getOwnPropertyDescriptor(object, key);
            if (!descriptor || !("value" in descriptor)) throw new TypeError("Canonical JSON cannot contain getters");
            if (descriptor.value === undefined) throw new TypeError("Canonical JSON cannot contain undefined");
            return JSON.stringify(key) + ":" + visit(descriptor.value);
          })
          .join(",") +
        "}";
      active.delete(item);
      return result;
    }
    throw new TypeError("Canonical JSON contains a value outside the JSON data model");
  };

  return visit(value);
}

export function canonicalPayloadHashV1(value: CanonicalJson): string {
  return createHash("sha256").update(canonicalJsonV1(value), "utf8").digest("hex");
}

export const operationKeyForActionV1 = (actionId: string): string => {
  const validId = z.string().min(1).max(80).parse(actionId);
  return "agent:v1:" + validId;
};

export interface ActionIdentityInputV1 {
  actionId: string;
  ownerId: string;
  toolId: z.infer<typeof actionToolIdV1Schema>;
  input: CanonicalJson;
  targetRefs: ResolvedEntityRefV1[];
  expectedRevisions: RevisionBindingV1[];
  /** Server-resolved commit context, such as timezone-resolved focus timestamps. */
  executionContext?: CanonicalJson;
}

/**
 * The owner and immutable target revisions are included in the hash.
 * Callers must pass owner identity derived from authenticated server context.
 */
export function createActionIdentityV1(input: ActionIdentityInputV1): {
  operationKey: string;
  actionHash: string;
} {
  const validatedId = z.string().min(1).max(80).parse(input.actionId);
  const validatedOwner = z.string().min(1).max(80).parse(input.ownerId);
  const toolId = actionToolIdV1Schema.parse(input.toolId);
  const hashPayload = {
    schemaVersion: 1,
    actionId: validatedId,
    ownerId: validatedOwner,
    toolId,
    input: input.input,
    targetRefs: input.targetRefs,
    expectedRevisions: input.expectedRevisions,
    executionContext: input.executionContext ?? null,
  } satisfies CanonicalJson;

  return {
    operationKey: operationKeyForActionV1(validatedId),
    actionHash: canonicalPayloadHashV1(hashPayload),
  };
}

export type IdempotencyResolutionV1 = "new_operation" | "replay";

export class IdempotencyConflictError extends Error {
  readonly code = "IDEMPOTENCY_PAYLOAD_CONFLICT";

  constructor() {
    super("Operation key was previously used with a different canonical payload");
    this.name = "IdempotencyConflictError";
  }
}

/** Reuse the original result for the same key and hash; reject changed payloads. */
export function resolveIdempotencyV1(existingHash: string | null, incomingHash: string): IdempotencyResolutionV1 {
  if (existingHash === null) return "new_operation";
  if (existingHash === incomingHash) return "replay";
  throw new IdempotencyConflictError();
}

/**
 * Confirms that a parsed server command is bound to the identity values computed
 * from its own immutable action payload and targets.
 */
export function hasCanonicalCommandIdentityV1(command: unknown): boolean {
  const parsed = validatedExecutionCommandV1Schema.safeParse(command);
  if (!parsed.success) return false;
  const value = parsed.data;
  const identity = createActionIdentityV1({
    actionId: value.actionId,
    ownerId: value.ownerId,
    toolId: value.toolId,
    input: value.input as CanonicalJson,
    targetRefs: value.targetRefs as ResolvedEntityRefV1[],
    expectedRevisions: value.expectedRevisions as RevisionBindingV1[],
    executionContext:
      value.toolId === "mutation.focus.manual_log"
        ? (value.timeResolution as unknown as CanonicalJson)
        : null,
  });
  return value.operationKey === identity.operationKey && value.actionHash === identity.actionHash;
}
