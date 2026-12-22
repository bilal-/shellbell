import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { writeAtomic } from "./codex-integration.js";

/**
 * What setting up an agent's state hook shares between agents: reading the agent's settings
 * file, the record of the exact commands Shellbell added to it, and replacing it only if no one
 * else changed it meanwhile.
 */

/** A file's text, or null when there is none. */
export function readText(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/** The commands Shellbell added, by the settings file they are in. */
export type HookManifest = Record<string, string[]>;

export function readManifest(path: string): HookManifest {
  try {
    const value = JSON.parse(readFileSync(path, "utf8")) as unknown;
    if (typeof value !== "object" || value === null || Array.isArray(value)) return {};
    const manifest: HookManifest = {};
    for (const [settings, commands] of Object.entries(value))
      if (Array.isArray(commands))
        manifest[settings] = commands.filter((c): c is string => typeof c === "string");
    return manifest;
  } catch {
    return {};
  }
}

export function writeManifest(path: string, manifest: HookManifest): void {
  if (!Object.keys(manifest).length) rmSync(path, { force: true });
  else writeAtomic(path, `${JSON.stringify(manifest, null, 2)}\n`, 0o600);
}

/**
 * Writes `next` only if the file still reads as `before`, as the agent or the owner may have
 * just saved it; false when it changed. A file that wasn't there is created only if it still
 * isn't, so two writers can't both create it.
 */
export function replaceIfUnchanged(path: string, before: string | null, next: string): boolean {
  if (before === null) {
    mkdirSync(dirname(path), { recursive: true });
    try {
      writeFileSync(path, next, { flag: "wx", mode: 0o600 });
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw error;
    }
  }
  if (readText(path) !== before) return false;
  writeAtomic(path, next);
  return true;
}
