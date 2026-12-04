import { ApiError } from "@/server/http";

const MAX_AGENT_REQUEST_BYTES = 64 * 1024;

/** Parse a small JSON body without buffering an unbounded request into memory. */
export async function readAgentJsonBodyV1(req: Request): Promise<unknown> {
  if (!/^application\/json(?:\s*;|$)/i.test(req.headers.get("content-type") ?? "")) {
    throw new ApiError(415, "content_type", "Content-Type must be application/json");
  }
  const declaredLength = req.headers.get("content-length");
  if (declaredLength !== null && (!/^\d+$/.test(declaredLength) || Number(declaredLength) > MAX_AGENT_REQUEST_BYTES)) {
    throw new ApiError(413, "request_too_large", "Agent request body is too large");
  }
  if (!req.body) throw new ApiError(400, "bad_json", "Request body must be JSON");

  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > MAX_AGENT_REQUEST_BYTES) {
        await reader.cancel().catch(() => undefined);
        throw new ApiError(413, "request_too_large", "Agent request body is too large");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, totalBytes));
    return JSON.parse(text) as unknown;
  } catch {
    throw new ApiError(400, "bad_json", "Request body must be valid JSON");
  }
}
