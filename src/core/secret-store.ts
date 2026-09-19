import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { join } from "node:path";
import { PosixLoomError } from "./errors.js";
import { EnvironmentSecretProvider, type SecretProvider } from "./secrets.js";
import { inFileLane, readBoundedJson, writeAtomicJson } from "./state-files.js";

interface Entry { reference: string; iv: string; tag: string; encrypted: string; updatedAt: string }
interface Vault { schemaVersion: 1; entries: Entry[] }
const MAX_BYTES = 4 * 1024 * 1024;
function invalid(message: string): never { throw new PosixLoomError("SECRET_VAULT_INVALID", message); }
function reference(value: string): void {
  if (typeof value !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value)) invalid("Secret reference is invalid");
}

/** The encryption key belongs to the host environment and is never saved with the vault. */
export class SecretStore implements SecretProvider {
  readonly path: string;
  constructor(dataRoot: string, private readonly keySource = () => process.env.POSIXLOOM_VAULT_KEY) {
    this.path = join(dataRoot, "secrets", "vault.json");
  }
  private key(): Buffer {
    const text = this.keySource();
    const key = Buffer.from(text ?? "", "base64");
    if (!text || key.length !== 32 || key.toString("base64") !== text) throw new PosixLoomError("SECRET_VAULT_LOCKED", "Set POSIXLOOM_VAULT_KEY to a Base64-encoded 32-byte key in the server environment");
    return key;
  }
  get unlocked(): boolean { try { this.key(); return true; } catch { return false; } }
  private async read(): Promise<Vault> {
    const value = await readBoundedJson(this.path, MAX_BYTES) as Vault | undefined;
    if (value === undefined) return { schemaVersion: 1, entries: [] };
    if (!value || value.schemaVersion !== 1 || !Array.isArray(value.entries) || value.entries.length > 256) invalid("Vault format is invalid");
    const seen = new Set<string>();
    for (const entry of value.entries) {
      if (!entry || typeof entry.reference !== "string" || typeof entry.iv !== "string" || typeof entry.tag !== "string" || typeof entry.encrypted !== "string" || typeof entry.updatedAt !== "string" || seen.has(entry.reference)) invalid("Vault entry is invalid");
      reference(entry.reference); seen.add(entry.reference);
    }
    return value;
  }
  private decrypt(entry: Entry, key: Buffer): string {
    try {
      const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(entry.iv, "base64"));
      decipher.setAAD(Buffer.from(entry.reference));
      decipher.setAuthTag(Buffer.from(entry.tag, "base64"));
      return Buffer.concat([decipher.update(Buffer.from(entry.encrypted, "base64")), decipher.final()]).toString("utf8");
    } catch { return invalid("Vault authentication failed; check the host key"); }
  }
  async list(): Promise<Array<{ reference: string; updatedAt: string }>> {
    return inFileLane(this.path, async () => (await this.read()).entries.map(({ reference, updatedAt }) => ({ reference, updatedAt })), { readOnly: true, ifMissing: () => [] });
  }
  async get(name: string): Promise<string | undefined> {
    reference(name);
    return inFileLane(this.path, async () => {
      const entry = (await this.read()).entries.find((item) => item.reference === name);
      return entry ? this.decrypt(entry, this.key()) : undefined;
    }, { readOnly: true, ifMissing: () => undefined });
  }
  async put(name: string, value: string): Promise<void> {
    reference(name);
    if (typeof value !== "string" || !value || value.includes("\0") || Buffer.byteLength(value) > 32768) invalid("Secret must contain 1..32768 UTF-8 bytes without NUL");
    const key = this.key();
    await inFileLane(this.path, async () => {
      const vault = await this.read();
      if (vault.entries[0]) this.decrypt(vault.entries[0], key);
      const index = vault.entries.findIndex((entry) => entry.reference === name);
      if (index < 0 && vault.entries.length >= 256) invalid("Vault limit reached");
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", key, iv);
      cipher.setAAD(Buffer.from(name));
      const encrypted = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
      const entry: Entry = { reference: name, iv: iv.toString("base64"), tag: cipher.getAuthTag().toString("base64"), encrypted: encrypted.toString("base64"), updatedAt: new Date().toISOString() };
      if (index < 0) vault.entries.push(entry); else vault.entries[index] = entry;
      await writeAtomicJson(this.path, vault, MAX_BYTES);
    });
  }
  async delete(name: string): Promise<void> {
    reference(name);
    const key = this.key();
    await inFileLane(this.path, async () => {
      const vault = await this.read();
      if (vault.entries[0]) this.decrypt(vault.entries[0], key);
      vault.entries = vault.entries.filter((entry) => entry.reference !== name);
      await writeAtomicJson(this.path, vault, MAX_BYTES);
    });
  }
}
export class RuntimeSecretProvider implements SecretProvider {
  readonly vault: SecretStore;
  private readonly environment = new EnvironmentSecretProvider();
  constructor(dataRoot: string) { this.vault = new SecretStore(dataRoot); }
  async get(reference: string): Promise<string | undefined> { return await this.vault.get(reference) ?? this.environment.get(reference); }
}
