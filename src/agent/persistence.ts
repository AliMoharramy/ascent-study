YªçŠx-®éÜj×¢ëiºÚ+Š§j[h‘éÜ¢éíÛ~ûñ:-jZ.¶›­–)Ş³V–×÷'B²7&VFT†6‚Â&æFöÔ'—FW2Òg&öÒ&æöFS¦7'—Fò#°¦–×÷'B²7ÂÂG—R5ÂÒg&öÒ&G&—§¦ÆRÖ÷&Ò#°¦–×÷'B²v—F…W6W%G&ç67F–öâÂG—RF"ÂG—RG‚Òg&öÒ$öF"ö6Æ–VçB#°¦–×÷'B²6æöæ–6Ä§6öåcÂ†46æöæ–6Ä6öÖÖæD–FVçF—G•cÒg&öÒ$övVçBö–FVçF—G’#°¦–×÷'B²76W'E'VåG&ç6—F–öåcÂ—47W'&VçDÆV6UcÂæW‡DÆV6TvVæW&F–öåcÂ&W6öÇfU'Vä÷WF6öÖUcÂG—R7F–öå7FFUcÂG—R'VäÆV6UcÂG—R'Vå7FFUcÒg&öÒ$övVçB÷7FFR#°¦–×÷'B²vVçD¶W”÷W&F–öäVF—Ec66†VÖÂFV7'—DVçfVÆ÷UcÂVæ7'—DVçfVÆ÷UcÂVæ7'—FVDf–VÆDVçfVÆ÷Uc66†VÖÂG—RvVçD¶W”÷W&F–öäVF—EcÂG—RVæ7'—FVDf–VÆDVçfVÆ÷UcÂG—R¶W•&÷f–FW%cÒg&öÒ$övVçBö7'—Fò#°¦–×÷'B²vVçD&÷fÅc66†VÖÂWF†÷&—FF—fT7F–öå&W6VçFF–öåc66†VÖÂWF4FFUF–ÖUc66†VÖÂfÆ–FFVDW†V7WF·Û¿-¢G§²ÚîÆ­yßns: exportedQuestions, permissions, settings,
      operationTombstones, keyAudit,
    };
  });
}

/** Hashes used to compare operation identity are encrypted with field-specific AAD, never persisted as plaintext. */
export async function encryptActionFingerprintV1(ownerId: string, actionId: string, fingerprint: string, keys: KeyProviderV1): Promise<EncryptedFieldEnvelopeV1> {
  return encryptEnvelopeV1(fingerprint, {
    ownerId, table: "agent_actions", column: "payload_fingerprint_envelope", recordId: actionId,
    contentKind: "action_fingerprint", schemaVersion: 1,
  }, keys);
}

export function canonicalFingerprintInputV1(value: unknown): string {
  return createHash("sha256").update(canonicalJsonV1(value), "utf8").digest("hex");
}
