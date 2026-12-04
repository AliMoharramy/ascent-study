import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { z } from "zod";
import { canonicalJsonV1 } from "@/agent/identity";

const MAX_PLAINTEXT_BYTES = 65_536;
const MAX_ENVELOPE_BYTES = 100_000;
const keyVersionSchema = z.string().min(1).max(64).regex(/^[A-Za-z0-9._-]+$/);
const base64urlSchema = z.string().regex(/^[A-Za-z0-9_-]*$/);

const wrappedDekV1Schema = z.object({
  nonce: base64urlSchema,
  ciphertext: base64urlSchema,
  tag: base64urlSchema,
}).strict();

export const encryptedFieldEnvelopeV1Schema = z.object({
  version: z.literal(1),
  algorithm: z.literal("A256GCM"),
  keyVersion: keyVersionSchema,
  wrappedDek: wrappedDekV1Schema,
  nonce: base64urlSchema,
  ciphertext: base64urlSchema,
  tag: base64urlSchema,
}).strict();

export type EncryptedFieldEnvelopeV1 = z.infer<typeof encryptedFieldEnvelopeV1Schema>;

export interface EnvelopeContextV1 {
  ownerId: string;
  table: string;
  column: string;
  recordId: string;
  contentKind: string;
  schemaVersion: number;
}

export interface KeyMaterialV1 {
  version: string;
  key: Uint8Array;
}

/** Production deployments must inject a server-side implementation; there is no environment or DB fallback. */
export interface KeyProviderV1 {
  getCurrentKey(): Promise<KeyMaterialV1>;
  getKey(version: string): Promise<KeyMaterialV1 | null>;
}

export type AgentCryptoErrorCode =
  | "INVALID_ENVELOPE"
  | "PAYLOAD_TOO_LARGE"
  | "KEY_UNAVAILABLE"
  | "INVALID_KEY"
  | "AUTHENTICATION_FAILED";

export class AgentCryptoError extends Error {
  constructor(readonly code: AgentCryptoErrorCode) {
    super("Agent encrypted content operation failed: " + code);
    this.name = "AgentCryptoError";
  }
}

export const agentKeyOperationAuditV1Schema = z.object({
  schemaVersion: z.literal(1),
  operation: z.enum(["envelope_created", "dek_rewrapped", "content_reencrypted", "recovery_check"]),
  ownerId: z.string().min(1).max(80),
  recordId: z.string().min(1).max(80),
  fromKeyVersion: keyVersionSchema.nullable(),
  toKeyVersion: keyVersionSchema.nullable(),
  occurredAt: z.string().datetime({ offset: true }),
  outcome: z.enum(["succeeded", "failed"]),
}).strict();

export type AgentKeyOperationAuditV1 = z.infer<typeof agentKeyOperationAuditV1Schema>;

function aadFor(context: EnvelopeContextV1): Buffer {
  let parsed: EnvelopeContextV1;
  try {
    parsed = z.object({
      ownerId: z.string().min(1).max(80),
      table: z.string().min(1).max(80).regex(/^[a-z][a-z0-9_]*$/),
      column: z.string().min(1).max(80).regex(/^[a-z][a-z0-9_]*$/),
      recordId: z.string().min(1).max(80),
      contentKind: z.string().min(1).max(80).regex(/^[a-z][a-z0-9_]*$/),
      schemaVersion: z.number().int().min(1).max(1000),
    }).strict().parse(context);
  } catch {
    throw new AgentCryptoError("INVALID_ENVELOPE");
  }
  return Buffer.from(canonicalJsonV1({ application: "ascent-study", envelopeVersion: 1, ...parsed }), "utf8");
}

function decodeBase64url(value: string): Buffer {
  if (!base64urlSchema.safeParse(value).success) throw new AgentCryptoError("INVALID_ENVELOPE");
  const decoded = Buffer.from(value, "base64url");
  if (decoded.toString("base64url") !== value) throw new AgentCryptoError("INVALID_ENVELOPE");
  return decoded;
}

function validateEnvelope(input: unknown): EncryptedFieldEnvelopeV1 {
  let parsed: ReturnType<typeof encryptedFieldEnvelopeV1Schema.safeParse>;
  try { parsed = encryptedFieldEnvelopeV1Schema.safeParse(input); }
  catch { throw new AgentCryptoError("INVALID_ENVELOPE"); }
  if (!parsed.success || Buffer.byteLength(JSON.stringify(parsed.data), "utf8") > MAX_ENVELOPE_BYTES) {
    throw new AgentCryptoError("INVALID_ENVELOPE");
  }
  const envelope = parsed.data;
  if (
    decodeBase64url(envelope.nonce).byteLength !== 12 ||
    decodeBase64url(envelope.tag).byteLength !== 16 ||
    decodeBase64url(envelope.wrappedDek.nonce).byteLength !== 12 ||
    decodeBase64url(envelope.wrappedDek.ciphertext).byteLength !== 32 ||
    decodeBase64url(envelope.wrappedDek.tag).byteLength !== 16 ||
    decodeBase64url(envelope.ciphertext).byteLength > MAX_PLAINTEXT_BYTES
  ) {
    throw new AgentCryptoError("INVALID_ENVELOPE");
  }
  return envelope;
}

function validateKey(key: KeyMaterialV1 | null | undefined, expectedVersion?: string): KeyMaterialV1 {
  if (!key || !keyVersionSchema.safeParse(key.version).success || (expectedVersion && key.version !== expectedVersion)) {
    throw new AgentCryptoError("KEY_UNAVAILABLE");
  }
  if (!(key.key instanceof Uint8Array) || key.key.byteLength !== 32) throw new AgentCryptoError("INVALID_KEY");
  return key;
}

async function getKey(provider: KeyProviderV1, version: string): Promise<KeyMaterialV1> {
  try {
    return validateKey(await provider.getKey(version), version);
  } catch (error) {
    if (error instanceof AgentCryptoError) throw error;
    throw new AgentCryptoError("KEY_UNAVAILABLE");
  }
}

async function currentKey(provider: KeyProviderV1): Promise<KeyMaterialV1> {
  try {
    return validateKey(await provider.getCurrentKey());
  } catch (error) {
    if (error instanceof AgentCryptoError) throw error;
    throw new AgentCryptoError("KEY_UNAVAILABLE");
  }
}

function wrapDek(dek: Buffer, key: KeyMaterialV1): EncryptedFieldEnvelopeV1["wrappedDek"] {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key.key, nonce);
  cipher.setAAD(Buffer.from(canonicalJsonV1({ application: "ascent-study", purpose: "agent-dek-wrap", version: 1, keyVersion: key.version }), "utf8"));
  const ciphertext = Buffer.concat([cipher.update(dek), cipher.final()]);
  return { nonce: nonce.toString("base64url"), ciphertext: ciphertext.toString("base64url"), tag: cipher.getAuthTag().toString("base64url") };
}

function unwrapDek(wrapped: EncryptedFieldEnvelopeV1["wrappedDek"], key: KeyMaterialV1): Buffer {
  try {
    const decipher = createDecipheriv("aes-256-gcm", key.key, decodeBase64url(wrapped.nonce));
    decipher.setAAD(Buffer.from(canonicalJsonV1({ application: "ascent-study", purpose: "agent-dek-wrap", version: 1, keyVersion: key.version }), "utf8"));
    decipher.setAuthTag(decodeBase64url(wrapped.tag));
    const dek = Buffer.concat([decipher.update(decodeBase64url(wrapped.ciphertext)), decipher.final()]);
    if (dek.byteLength !== 32) throw new AgentCryptoError("AUTHENTICATION_FAILED");
    return dek;
  } catch (error) {
    if (error instanceof AgentCryptoError) throw error;
    throw new AgentCryptoError("AUTHENTICATION_FAILED");
  }
}

export async function encryptEnvelopeV1(plaintext: string | Uint8Array, context: EnvelopeContextV1, provider: KeyProviderV1): Promise<EncryptedFieldEnvelopeV1> {
  const bytes = typeof plaintext === "string" ? Buffer.from(plaintext, "utf8") : Buffer.from(plaintext);
  if (bytes.byteLength > MAX_PLAINTEXT_BYTES) throw new AgentCryptoError("PAYLOAD_TOO_LARGE");
  const key = await currentKey(provider);
  const dek = randomBytes(32);
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", dek, nonce);
  cipher.setAAD(aadFor(context));
  const ciphertext = Buffer.concat([cipher.update(bytes), cipher.final()]);
  return {
    version: 1,
    algorithm: "A256GCM",
    keyVersion: key.version,
    wrappedDek: wrapDek(dek, key),
    nonce: nonce.toString("base64url"),
    ciphertext: ciphertext.toString("base64url"),
    tag: cipher.getAuthTag().toString("base64url"),
  };
}

export async function decryptEnvelopeV1(input: unknown, context: EnvelopeContextV1, provider: KeyProviderV1): Promise<Buffer>;
export async function decryptEnvelopeV1(input: unknown, context: EnvelopeContextV1, provider: KeyProviderV1, encoding: "utf8"): Promise<string>;
export async function decryptEnvelopeV1(input: unknown, context: EnvelopeContextV1, provider: KeyProviderV1, encoding?: "utf8"): Promise<Buffer | string> {
  const envelope = validateEnvelope(input);
  const key = await getKey(provider, envelope.keyVersion);
  const dek = unwrapDek(envelope.wrappedDek, key);
  try {
    const decipher = createDecipheriv("aes-256-gcm", dek, decodeBase64url(envelope.nonce));
    decipher.setAAD(aadFor(context));
    decipher.setAuthTag(decodeBase64url(envelope.tag));
    const plaintext = Buffer.concat([decipher.update(decodeBase64url(envelope.ciphertext)), decipher.final()]);
    if (plaintext.byteLength > MAX_PLAINTEXT_BYTES) throw new AgentCryptoError("PAYLOAD_TOO_LARGE");
    if (encoding === "utf8") {
      const text = plaintext.toString("utf8");
      if (!Buffer.from(text, "utf8").equals(plaintext)) throw new AgentCryptoError("AUTHENTICATION_FAILED");
      return text;
    }
    return plaintext;
  } catch (error) {
    if (error instanceof AgentCryptoError) throw error;
    throw new AgentCryptoError("AUTHENTICATION_FAILED");
  }
}

export async function rewrapEnvelopeV1(input: unknown, context: EnvelopeContextV1, provider: KeyProviderV1): Promise<EncryptedFieldEnvelopeV1> {
  const envelope = validateEnvelope(input);
  // A valid wrapped DEK is not proof that the content envelope belongs to this row.
  // Authenticate the content tag with the supplied owner/table/column/record AAD before rotation.
  const authenticatedContent = await decryptEnvelopeV1(envelope, context, provider);
  authenticatedContent.fill(0);
  const oldKey = await getKey(provider, envelope.keyVersion);
  const dek = unwrapDek(envelope.wrappedDek, oldKey);
  const nextKey = await currentKey(provider);
  return { ...envelope, keyVersion: nextKey.version, wrappedDek: wrapDek(dek, nextKey) };
}

/** Compromise recovery: decrypt and encrypt the content with a new random DEK before wrapping under the current KEK. */
export async function reencryptEnvelopeV1(input: unknown, context: EnvelopeContextV1, provider: KeyProviderV1): Promise<EncryptedFieldEnvelopeV1> {
  const plaintext = await decryptEnvelopeV1(input, context, provider);
  return encryptEnvelopeV1(plaintext, context, provider);
}
