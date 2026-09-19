import { access, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { readBoundedJson } from "../core/state-files.js";
import { PosixLoomError } from "../core/errors.js";
import { validatePluginManifest, type PluginManifest } from "./marketplace.js";

const safeId = /^[a-z0-9](?:[a-z0-9._-]{0,62}[a-z0-9])?$/;

export function pluginTemplate(id: string, name = id): PluginManifest {
  if (!safeId.test(id)) throw new PosixLoomError("PLUGIN_ID_INVALID", "Plugin id is invalid", { id });
  return validatePluginManifest({
    manifestVersion: 1,
    id,
    name,
    version: "0.1.0",
    description: "A PosixLoom declarative command pack.",
    author: "Your Team",
    category: "Development",
    tags: ["workspace"],
    commands: [{
      id: "inspect",
      title: "Inspect workspace",
      description: "Show a safe workspace summary.",
      input: { kind: "argv", argv: ["rg", "--files", "/workspace"] },
    }],
  });
}

export async function validatePluginFile(path: string): Promise<PluginManifest> {
  let value: unknown;
  try { value = await readBoundedJson(path, 1024 * 1024); }
  catch { throw new PosixLoomError("PLUGIN_MANIFEST_INVALID", "Plugin manifest file is not valid UTF-8 JSON", { path }); }
  return validatePluginManifest(value);
}

export async function scaffoldPlugin(directory: string, id: string, name = id): Promise<{ manifestPath: string; readmePath: string; manifest: PluginManifest }> {
  const manifest = pluginTemplate(id, name);
  await mkdir(directory, { recursive: true });
  const manifestPath = join(directory, "plugin.json");
  const readmePath = join(directory, "README.md");
  try { await access(manifestPath); throw new PosixLoomError("PLUGIN_SCAFFOLD_EXISTS", "plugin.json already exists; refusing to overwrite it", { path: manifestPath }); }
  catch (error) { if (error instanceof PosixLoomError) throw error; }
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, { encoding: "utf8", flag: "wx" });
  await writeFile(readmePath, `# ${manifest.name}\n\nValidate this manifest with "posixloom plugin validate plugin.json".\n\nCommands are data-only and run through the PosixLoom policy gate.\n`, { encoding: "utf8", flag: "wx" });
  return { manifestPath, readmePath, manifest };
}
