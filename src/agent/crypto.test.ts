import { describe, expect, it } from "vitest";
import {
  AgentCryptoError,
  decryptEnvelopeV1,
  encryptEnvelopeV1,
  reencryptEnvelopeV1,
  rewrapEnvelopeV1,
  type EnvelopeContextV1,
} from "@/agent/crypto";
import { SyntheticKeyProvider } from "@/agent/crypto.testing";

const context: EnvelopeContextV1 = {
  ownerId: "owner-a",
  table: "agent_messages",
  column: "content_envelope",
  recordId: "message-a",
  contentKind: "user_message",
  schemaVersion: 1,
};

describe("Agent field envelopes", () => {
  it("round-trips bounded content and binds it to its owner, row and column", async () => {
    const keys = SyntheticKeyProvider.create("k1");
    const envelope = await encryptEnvelopeV1("review these notes", context, keys);
    await expect(decryptEnvelopeV1(envelope, context, keys, "utf8")).resolves.toBe("review these notes");
    await expect(decryptEnvelopeV1(envelope, { ...context, ownerId: "owner-b" }, keys, "utf8")).rejects.toMatchObject({ code: "AUTHENTICATION_FAILED" });
    await expect(decryptEnvelopeV1(envelope, { ...context, recordId: "message-b" }, keys, "utf8")).rejects.toMatchObject({ code: "AUTHENTICATION_FAILED" });
    await expect(decryptEnvelopeV1(envelope, { ...context, column: "title_envelope" }, keys, "utf8")).rejects.toMatchObject({ code: "AUTHENTICATION_FAILED" });
    await expect(decryptEnvelopeV1(envelope, { ...context, column: "Content" }, keys, "utf8")).rejects.toMatchObject({ code: "INVALID_ENVELOPE" });
  });

  it("rejects tampering, malformed envelopes and missing historical keys", async () => {
    const keys = SyntheticKeyProvider.create("k1");
    const envelope = await encryptEnvelopeV1("secret", context, keys);
    const changed = { ...envelope, ciphertext: envelope.ciphertext.slice(0, -2) + "AA" };
    await expect(decryptEnvelopeV1(changed, context, keys)).rejects.toBeInstanceOf(AgentCryptoError);
    await expect(decryptEnvelopeV1({ ...envelope, version: 99 }, context, keys)).rejects.toMatchObject({ code: "INVALID_ENVELOPE" });
    const withoutHistory = SyntheticKeyProvider.create("k2");
    await expect(decryptEnvelopeV1(envelope, context, withoutHistory)).rejects.toMatchObject({ code: "KEY_UNAVAILABLE" });
  });

  it("rewraps DEKs for normal rotation and re-encrypts under a fresh DEK for compromise recovery", async () => {
    const keys = SyntheticKeyProvider.create("k1");
    const original = await encryptEnvelopeV1("content", context, keys);
    keys.addVersion("k2");
    keys.setCurrent("k2");
    const rewrapped = await rewrapEnvelopeV1(original, context, keys);
    expect(rewrapped.keyVersion).toBe("k2");
    expect(rewrapped).toMatchObject({
      nonce: original.nonce,
      ciphertext: original.ciphertext,
      tag: original.tag,
    });
    expect(rewrapped.wrappedDek).not.toEqual(original.wrappedDek);
    expect(await decryptEnvelopeV1(rewrapped, context, keys, "utf8")).toBe("content");
    const recovered = await reencryptEnvelopeV1(rewrapped, context, keys);
    expect(recovered.keyVersion).toBe("k2");
    expect(recovered.wrappedDek).not.toBe(rewrapped.wrappedDek);
    expect(recovered.nonce).not.toBe(rewrapped.nonce);
    expect(await decryptEnvelopeV1(recovered, context, keys, "utf8")).toBe("content");
  });

  it("authenticates content AAD and ciphertext before rewrapping a DEK", async () => {
    const keys = SyntheticKeyProvider.create("k1");
    const original = await encryptEnvelopeV1("sensitive content", context, keys);
    const tampered = { ...original, ciphertext: original.ciphertext.slice(0, -2) + "AA" };

    await expect(rewrapEnvelopeV1(tampered, context, keys))
      .rejects.toMatchObject({ code: "AUTHENTICATION_FAILED" });
    await expect(rewrapEnvelopeV1(original, { ...context, ownerId: "owner-b" }, keys))
      .rejects.toMatchObject({ code: "AUTHENTICATION_FAILED" });
    await expect(rewrapEnvelopeV1(original, { ...context, recordId: "message-b" }, keys))
      .rejects.toMatchObject({ code: "AUTHENTICATION_FAILED" });
    await expect(rewrapEnvelopeV1(original, { ...context, column: "title_envelope" }, keys))
      .rejects.toMatchObject({ code: "AUTHENTICATION_FAILED" });
  });

  it("fails a rewrap when historical or current key material is unavailable or invalid", async () => {
    const keys = SyntheticKeyProvider.create("k1");
    const original = await encryptEnvelopeV1("sensitive content", context, keys);
    const missingHistoricalKey = SyntheticKeyProvider.create("k2");
    await expect(rewrapEnvelopeV1(original, context, missingHistoricalKey))
      .rejects.toMatchObject({ code: "KEY_UNAVAILABLE" });

    const invalidCurrentKey = {
      getKey: keys.getKey.bind(keys),
      getCurrentKey: async () => ({ version: "k2", key: new Uint8Array(31) }),
    };
    await expect(rewrapEnvelopeV1(original, context, invalidCurrentKey))
      .rejects.toMatchObject({ code: "INVALID_KEY" });
  });

  it("fails closed on absent keys and payloads beyond the configured bound", async () => {
    await expect(encryptEnvelopeV1("x".repeat(65_537), context, SyntheticKeyProvider.create("k1")))
      .rejects.toMatchObject({ code: "PAYLOAD_TOO_LARGE" });
    const unavailable = { getCurrentKey: async () => { throw new AgentCryptoError("KEY_UNAVAILABLE"); }, getKey: async () => null };
    await expect(encryptEnvelopeV1("content", context, unavailable)).rejects.toMatchObject({ code: "KEY_UNAVAILABLE" });
  });
});
