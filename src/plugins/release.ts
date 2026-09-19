import { createHash, createPrivateKey, createPublicKey, sign, verify } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { PosixLoomError } from "../core/errors.js";
import { isRecord } from "../core/execution-request.js";
import { readBoundedJson } from "../core/state-files.js";
import type { PosixLoomService } from "../core/service.js";
import { validatePluginManifest, type PluginManifest, type InstalledPlugin } from "./marketplace.js";

function invalid(message: string): never { throw new PosixLoomError("PLUGIN_RELEASE_INVALID", message); }
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (isRecord(value)) return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])]));
  return value;
}
function bytes(manifest: PluginManifest): Buffer { return Buffer.from(JSON.stringify(canonical(manifest))); }
export function pluginDigest(manifest: PluginManifest): string { return createHash("sha256").update(bytes(manifest)).digest("hex"); }
export interface PluginBundle { bundleVersion: 1; manifest: PluginManifest; sha256: string; signature?: string; algorithm?: "Ed25519" }
export function packPlugin(value: unknown, privateKey?: string): PluginBundle {
  const manifest = validatePluginManifest(value);
  const bundle: PluginBundle = { bundleVersion: 1, manifest, sha256: pluginDigest(manifest) };
  if (privateKey) {
    const key = createPrivateKey(privateKey);
    if (key.asymmetricKeyType !== "ed25519") invalid("Signing requires an Ed25519 private key");
    bundle.algorithm = "Ed25519";
    bundle.signature = sign(null, bytes(manifest), key).toString("base64");
  }
  return bundle;
}
/** A verification key is supplied by the caller, never trusted from the bundle. */
export function verifyPluginBundle(value: unknown, trustedKey?: string): { manifest: PluginManifest; signed: boolean; sha256: string } {
  if (!isRecord(value) || value.bundleVersion !== 1) invalid("Unknown plugin bundle format");
  const manifest = validatePluginManifest(value.manifest), sha256 = pluginDigest(manifest);
  if (value.sha256 !== sha256) invalid("Plugin digest does not match");
  if (value.signature !== undefined || trustedKey !== undefined) {
    if (!trustedKey || value.algorithm !== "Ed25519" || typeof value.signature !== "string" || !/^[A-Za-z0-9+/]{86}==$/.test(value.signature)) invalid("A signed bundle requires a trusted Ed25519 public key and a canonical signature");
    const key = createPublicKey(trustedKey);
    if (key.asymmetricKeyType !== "ed25519" || !verify(null, bytes(manifest), key, Buffer.from(value.signature, "base64"))) invalid("Plugin signature verification failed");
    return { manifest, signed: true, sha256 };
  }
  return { manifest, signed: false, sha256 };
}
export interface PluginLock { lockVersion: 1; plugins: Array<{ id: string; version: string; sha256: string; source: string }> }
export function pluginLock(installed: InstalledPlugin[]): PluginLock {
  return { lockVersion: 1, plugins: installed.map((entry) => ({ id: entry.manifest.id, version: entry.manifest.version, sha256: pluginDigest(entry.manifest), source: entry.source })).sort((a, b) => a.id.localeCompare(b.id)) };
}
export function verifyPluginLock(value: unknown, installed: InstalledPlugin[]): void {
  if (!isRecord(value) || value.lockVersion !== 1 || !Array.isArray(value.plugins) || JSON.stringify(canonical(value)) !== JSON.stringify(canonical(pluginLock(installed)))) invalid("Installed plugins differ from the version lock");
}
export async function readPluginData(path: string): Promise<unknown> {
  const value = await readBoundedJson(path, 1024 * 1024);
  if (value === undefined) invalid("Plugin file does not exist");
  return value;
}
export async function writePluginData(path: string, value: unknown): Promise<void> {
  await writeFile(path, JSON.stringify(value, null, 2) + "\n", { encoding: "utf8", flag: "wx", mode: 0o600 });
}
export async function previewPlugin(service: PosixLoomService, manifest: PluginManifest, commandId: string): Promise<unknown> {
  const command = manifest.commands.find((entry) => entry.id === commandId);
  if (!command) invalid("Unknown plugin command");
  const sessionId = service.createSession(command.cwd);
  try { return await service.explain({ sessionId, ...command.input, cwd: command.cwd, timeoutMs: command.timeoutMs, statePolicy: "isolated" }); }
  finally { service.sessions.close(sessionId); }
}
export async function testPlugin(service: PosixLoomService, manifest: PluginManifest, value: unknown): Promise<{ passed: number; failed: number; tests: Array<{ command: string; passed: boolean; errors: string[] }> }> {
  if (!isRecord(value) || !Array.isArray(value.tests) || !value.tests.length || value.tests.length > 100) invalid("Fixtures require 1..100 tests");
  // Validate the entire fixture before executing its first command.
  const fixtures = value.tests.map((entry) => {
    if (!isRecord(entry) || typeof entry.command !== "string" || !isRecord(entry.expect) || !Number.isSafeInteger(entry.expect.exitCode) || (entry.expect.exitCode as number) < 0 || (entry.expect.exitCode as number) > 255) invalid("Fixture requires a command and expected exitCode");
    for (const field of ["stdoutIncludes", "stderrIncludes"]) if (entry.expect[field] !== undefined && (typeof entry.expect[field] !== "string" || (entry.expect[field] as string).length > 4096)) invalid("Fixture output expectation must be a bounded string");
    const command = manifest.commands.find((item) => item.id === entry.command);
    if (!command) invalid("Fixture references an unknown command");
    return { command, expect: entry.expect };
  });
  const tests: Array<{ command: string; passed: boolean; errors: string[] }> = [];
  for (const { command, expect } of fixtures) {
    const sessionId = service.createSession(command.cwd), errors: string[] = [];
    try {
      const result = await service.execute({ sessionId, ...command.input, cwd: command.cwd, timeoutMs: command.timeoutMs ?? 30000, statePolicy: "isolated" });
      if (result.command.kind !== "exited" || result.command.exitCode !== expect.exitCode) errors.push("Exit code did not match");
      if (typeof expect.stdoutIncludes === "string" && !result.stdout.toString("utf8").includes(expect.stdoutIncludes)) errors.push("stdout did not contain the expected text");
      if (typeof expect.stderrIncludes === "string" && !result.stderr.toString("utf8").includes(expect.stderrIncludes)) errors.push("stderr did not contain the expected text");
    } catch (error) { errors.push(error instanceof PosixLoomError ? error.code : "PLUGIN_TEST_FAILED"); }
    finally { service.sessions.close(sessionId); }
    tests.push({ command: command.id, passed: !errors.length, errors });
  }
  return { passed: tests.filter((entry) => entry.passed).length, failed: tests.filter((entry) => !entry.passed).length, tests };
}
