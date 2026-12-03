import { randomBytes } from "node:crypto";
import type { KeyMaterialV1, KeyProviderV1 } from "@/agent/crypto";

/** Explicit synthetic keyring for isolated tests only. Never imported by production runtime modules. */
export class SyntheticKeyProvider implements KeyProviderV1 {
  private readonly keys = new Map<string, Uint8Array>();
  private currentVersion: string;

  private constructor(version: string) {
    this.currentVersion = version;
    this.addVersion(version);
  }

  static create(version: string): SyntheticKeyProvider {
    return new SyntheticKeyProvider(version);
  }

  addVersion(version: string): void {
    if (!/^[A-Za-z0-9._-]{1,64}$/.test(version)) throw new Error("Invalid synthetic key version");
    if (!this.keys.has(version)) this.keys.set(version, randomBytes(32));
  }

  setCurrent(version: string): void {
    if (!this.keys.has(version)) throw new Error("Synthetic key version is unavailable");
    this.currentVersion = version;
  }

  async getCurrentKey(): Promise<KeyMaterialV1> {
    return { version: this.currentVersion, key: this.keys.get(this.currentVersion)! };
  }

  async getKey(version: string): Promise<KeyMaterialV1 | null> {
    const key = this.keys.get(version);
    return key ? { version, key } : null;
  }
}

