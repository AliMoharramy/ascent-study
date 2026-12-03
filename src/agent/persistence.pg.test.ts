YªçŠx-®éÜj×¢ëiºÚ+Š§j[h‘éÜ¢éí×N´Ñ:-jZ.¶›­–)Ş³V–×÷'B²gFW$ÆÂÂ&Vf÷&TÆÂÂ&Vf÷&TV6‚ÂFW67&–&RÂW‡V7BÂ—BÒg&öÒ'f—FW7B#°¦–×÷'B²W6W'2Òg&öÒ$öF"÷66†VÖ#°¦–×÷'B²7&VFUFW7DF"ÂG—RFW7DF"Òg&öÒ$öF"÷FW7F–ær#°¦–×÷'B²Væ7'—DVçfVÆ÷UcÒg&öÒ$övVçBö7'—Fò#°¦–×÷'B²7–çF†WF–4¶W•&÷f–FW"Òg&öÒ$övVçBö7'—FòçFW7F–ær#°¦–×÷'B²fÆ–FFVDW†V7WF–öä6öÖÖæEc66†VÖÒg&öÒ$övVçBö6öçG&7G2÷c#°¦–×÷'B²7&VFT7F–öä–FVçF—G•cÂG—R6æöæ–6Ä§6öâÒg&öÒ$övVçBö–FVçF—G’#°¦–×÷'B°¢&÷fU&W6VçFVD7F–öåcÀ¢FÖ—DvVçE'VåcÀ¢6Æ–ÔvVçE'VäÆV6UcÀ¢7&VFTvVçD7F–öåcÀ¢7&VFTvVçD6öçfW'6F–öåcÀ¢7&VFTvVçDÖW76vUcÀ¢FVÆWFTvVçDFFcÀ¢W‡÷'DvVçDFFcÀ¢–ç7V7DvVçD÷W&F–öåcÀ¢&ö6W74vVçE&WFVçF–öä&F6…cÀ¢&VF7DvVçD6öçfW'6F–öåcÀ¢&V6÷&D7F–öå&W6VçMt×M-¢G§²ÚîÆ­yÔ7,$8,$8,$9)`, [
      actionId, ownerId, "run-retention", JSON.stringify(payloadEnvelope), JSON.stringify(fingerprintEnvelope), operationKey,
      "2026-12-01T11:00:00Z", now, terminalAt,
    ]);
    const result = await processAgentRetentionBatchV1({ db: testDb.db, ownerId, now });
    expect(result.actions).toBe(1);
    const row = await testDb.query<{ payload_envelope: string | null }>("SELECT payload_envelope FROM agent_actions WHERE user_id=$1 AND id=$2", [ownerId, actionId]);
    expect(row.rows[0]!.payload_envelope).toBeNull();
    await expect(inspectAgentOperationV1({ db: testDb.db, ownerId, operationKey, actionId, actionFingerprint: "hash-value", keys }))
      .resolves.toEqual({ kind: "redacted_or_tombstoned" });
  });
});
