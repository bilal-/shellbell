import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { AGY_HOOK_EVENTS, AGY_HOOK_SCRIPT, agyHookLauncher, agyStateDir } from "./agy-hook.js";
import { writeAtomic } from "./codex-integration.js";
import { agentHelperDir } from "./conversation/agent-sessions.js";
import { readManifest, readText, replaceIfUnchanged, writeManifest } from "./hook-install.js";
import { formatJson, type JsonNode, jsonStyle, scanJson, setTopLevelMember } from "./json-text.js";

/**
 * Shellbell's Antigravity hook, in Antigravity's global hooks file. It tells the service when
 * Antigravity works or has finished (`agy-hook.ts`). That file is one JSON object of named hooks;
 * Shellbell adds one named `shellbell` beside the owner's own and takes out again only an entry
 * of that name whose every command Shellbell recorded adding. Both edit only that entry's text,
 * so the rest of the file keeps its exact text and layout.
 */
export const AGY_HOOK_NAME = "shellbell";

export interface AgyIntegrationPaths {
  /** Antigravity's global hooks file: `~/.gemini/config/hooks.json`. */
  readonly hooks: string;
  /** Where the hook, its launcher, its record and its state files live (`agentHelperDir`). */
  readonly helperDir: string;
  /** The Node that runs the hook; the one running Shellbell when absent. */
  readonly node?: string;
}

export function agyIntegrationPaths(
  stateDir: string,
  home = homedir(),
  helperDir = agentHelperDir(stateDir),
): AgyIntegrationPaths {
  return { hooks: resolve(home, ".gemini", "config", "hooks.json"), helperDir };
}

const SCRIPT = "agy-state-hook.cjs";
const LAUNCHER = "agy-state-hook.sh";
/** The commands Shellbell added to the hooks file, so it removes those and nothing else. */
const MANIFEST = "agy-hooks.json";
/** Antigravity waits for its hooks and stops one after this many seconds; Shellbell's takes ms. */
const TIMEOUT_S = 2;
/** Edits that lose a race with another writer are tried again this many times. */
const ATTEMPTS = 3;

const scriptPath = (p: AgyIntegrationPaths) => join(p.helperDir, SCRIPT);
const launcherPath = (p: AgyIntegrationPaths) => join(p.helperDir, LAUNCHER);
const manifestPath = (p: AgyIntegrationPaths) => join(p.helperDir, MANIFEST);
/**
 * Antigravity runs a hook's command with `sh -c`; `exec` (here and in the launcher) makes the
 * hook's parent Antigravity itself, so the hook can name it by its parent. A launcher already
 * removed, as Antigravity sessions started before `shellbell agents remove agy` may still run
 * their hooks, is skipped quietly rather than failing each hook. An entry with the older command,
 * `exec sh` alone, is no longer current: setup brings it up to date.
 */
const command = (p: AgyIntegrationPaths) => {
  const launcher = `'${launcherPath(p).replaceAll("'", `'\\''`)}'`;
  return `[ ! -f ${launcher} ] || exec sh ${launcher}`;
};

/** Shellbell's entry, as it is added. */
function entry(p: AgyIntegrationPaths): Record<string, unknown> {
  const handler = { type: "command", command: command(p), timeout: TIMEOUT_S };
  return Object.fromEntries(AGY_HOOK_EVENTS.map((event) => [event, [handler]]));
}

/** Every command Shellbell recorded adding to this hooks file, and the one it adds now. */
function ourCommands(p: AgyIntegrationPaths): ReadonlySet<string> {
  return new Set([command(p), ...(readManifest(manifestPath(p))[resolve(p.hooks)] ?? [])]);
}

/**
 * Every handler's command in a named hook, and whether it holds anything else: another key, or a
 * handler that runs no command.
 */
function commandsOf(value: unknown): { commands: string[]; other: boolean } {
  const commands: string[] = [];
  let other = typeof value !== "object" || value === null || Array.isArray(value);
  if (other) return { commands, other };
  for (const [key, list] of Object.entries(value as object)) {
    if (key === "enabled") continue;
    if (!Array.isArray(list)) {
      other = true;
      continue;
    }
    for (const handler of list) {
      const c = (handler as { command?: unknown } | null)?.command;
      if (typeof c === "string") commands.push(c);
      else other = true;
    }
  }
  return { commands, other };
}

/**
 * Whether a hooks file still runs any of these commands, under any name. A file that can't be
 * read as JSON counts if its text names one, so a hook it may still run is never taken away.
 */
function runsAny(hooksFile: string, commands: ReadonlySet<string>): boolean {
  let text: string | null;
  try {
    text = readText(hooksFile);
  } catch {
    return true;
  }
  if (text === null) return false;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return [...commands].some((c) => text.includes(c) || text.includes(JSON.stringify(c)));
  }
  const walk = (node: unknown): boolean =>
    typeof node === "string"
      ? commands.has(node)
      : typeof node === "object" && node !== null && Object.values(node).some(walk);
  return walk(value);
}

/** Whether a node, or any object in it, names a key twice. */
function duplicateKeys(node: JsonNode): boolean {
  if (node.kind === "object")
    return (
      new Set(node.members.map((m) => m.key)).size !== node.members.length ||
      node.members.some((m) => duplicateKeys(m.value))
    );
  if (node.kind === "array") return node.elements.some(duplicateKeys);
  return false;
}

/** Whether Shellbell's entry is the current one, whatever its key order or `enabled` says. */
function current(p: AgyIntegrationPaths, value: unknown): boolean {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const { enabled: _, ...events } = value as Record<string, unknown>;
  const keys = Object.keys(events).sort();
  return (
    keys.join() === [...AGY_HOOK_EVENTS].sort().join() &&
    keys.every((event) => {
      const list = events[event];
      if (!Array.isArray(list) || list.length !== 1) return false;
      const handler = list[0] as Record<string, unknown> | null;
      return (
        typeof handler === "object" &&
        handler !== null &&
        Object.keys(handler).length === 3 &&
        handler.type === "command" &&
        handler.command === command(p) &&
        handler.timeout === TIMEOUT_S
      );
    })
  );
}

type Hooks =
  | { kind: "unreadable" }
  | {
      kind: "read";
      value: Record<string, unknown>;
      /** Shellbell's own entry: every command in it is one Shellbell recorded adding. */
      ours: boolean;
      /** An entry of Shellbell's name that isn't wholly Shellbell's, and whether it runs its hook. */
      taken: false | "foreign" | "mixed";
    };

function readHooks(p: AgyIntegrationPaths, text: string | null): Hooks {
  if (text === null) return { kind: "read", value: {}, ours: false, taken: false };
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { kind: "unreadable" };
  }
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return { kind: "unreadable" };
  // A name given twice reads as the last by JSON but the first by a text edit, and could hide
  // what an entry holds: don't edit those.
  const root = scanJson(text);
  if (
    root.kind !== "object" ||
    new Set(root.members.map((m) => m.key)).size !== root.members.length
  )
    return { kind: "unreadable" };
  const member = root.members.find((m) => m.key === AGY_HOOK_NAME);
  if (member && duplicateKeys(member.value)) return { kind: "unreadable" };
  const object = value as Record<string, unknown>;
  if (!Object.hasOwn(object, AGY_HOOK_NAME))
    return { kind: "read", value: object, ours: false, taken: false };
  const { commands, other } = commandsOf(object[AGY_HOOK_NAME]);
  const known = ourCommands(p);
  const ours = !other && commands.length > 0 && commands.every((c) => known.has(c));
  // An entry the owner added to still runs Shellbell's hook: never take that hook away under it.
  const taken = ours ? false : commands.some((c) => known.has(c)) ? "mixed" : "foreign";
  return { kind: "read", value: object, ours, taken };
}

export interface AgyIntegrationStatus {
  readonly installed: boolean;
  /**
   * `off`: the owner turned Shellbell's entry off (`"enabled": false`).
   * `unknown`: a hooks file Shellbell won't edit, such as one that isn't plain JSON.
   * `taken`: an entry named `shellbell` that Shellbell didn't put there, or one the owner added to.
   */
  readonly hooks: "on" | "off" | "unknown" | "taken";
}

export function agyIntegrationStatus(p: AgyIntegrationPaths): AgyIntegrationStatus {
  let hooks: Hooks;
  try {
    hooks = readHooks(p, readText(p.hooks));
  } catch {
    hooks = { kind: "unreadable" };
  }
  if (hooks.kind === "unreadable") return { installed: false, hooks: "unknown" };
  if (hooks.taken) return { installed: false, hooks: "taken" };
  const value = hooks.value[AGY_HOOK_NAME] as { enabled?: unknown } | undefined;
  const installed =
    hooks.ours && current(p, value) && existsSync(launcherPath(p)) && existsSync(scriptPath(p));
  return { installed, hooks: hooks.ours && value?.enabled === false ? "off" : "on" };
}

/** The hooks file's text with Shellbell's entry set to `value`, or taken out when null. */
function edit(text: string | null, value: Record<string, unknown> | null): string {
  if (text === null) return `${JSON.stringify({ [AGY_HOOK_NAME]: value }, null, 2)}\n`;
  const root = scanJson(text);
  const style = jsonStyle(text, root);
  return setTopLevelMember(
    text,
    root,
    AGY_HOOK_NAME,
    value === null ? null : formatJson(value, 1, style),
    style,
  );
}

const changedWhileEditing = (p: AgyIntegrationPaths) =>
  new Error(`${p.hooks} changed while Shellbell was editing it. Try again.`);
const launcher = (p: AgyIntegrationPaths) =>
  agyHookLauncher(p.node ?? process.execPath, scriptPath(p), agyStateDir(p.helperDir));

/**
 * Adds Shellbell's entry to Antigravity's hooks file, after the owner's own, or brings an older
 * one of Shellbell's up to date. Never turns on an entry the owner turned off, and never touches
 * an entry named `shellbell` that isn't wholly Shellbell's.
 */
export function installAgyIntegration(p: AgyIntegrationPaths): AgyIntegrationStatus {
  for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
    const before = readText(p.hooks);
    const hooks = readHooks(p, before);
    if (hooks.kind === "unreadable")
      throw new Error(
        `${p.hooks} isn't plain JSON Shellbell can safely change. Fix it, then run shellbell agents setup agy.`,
      );
    if (hooks.taken)
      throw new Error(
        `${p.hooks} already has a hook named "${AGY_HOOK_NAME}" that Shellbell didn't add, so Shellbell leaves it. Rename it, then run shellbell agents setup agy.`,
      );
    const value = hooks.value[AGY_HOOK_NAME] as { enabled?: unknown } | undefined;
    if (hooks.ours && value?.enabled === false)
      throw new Error(
        `Shellbell's Antigravity hook is turned off in ${p.hooks}; Shellbell leaves it off.`,
      );
    mkdirSync(agyStateDir(p.helperDir), { recursive: true, mode: 0o700 });
    writeAtomic(scriptPath(p), AGY_HOOK_SCRIPT, 0o600);
    writeAtomic(launcherPath(p), launcher(p), 0o700);
    // Recorded before the hooks file names it, so a removal later always knows it.
    const manifest = readManifest(manifestPath(p));
    const key = resolve(p.hooks);
    if (!manifest[key]?.includes(command(p))) {
      manifest[key] = [...(manifest[key] ?? []), command(p)];
      writeManifest(manifestPath(p), manifest);
    }
    if (hooks.ours && current(p, value)) return agyIntegrationStatus(p);
    if (replaceIfUnchanged(p.hooks, before, edit(before, entry(p)))) return agyIntegrationStatus(p);
  }
  throw changedWhileEditing(p);
}

/** Removes only Shellbell's entry, hook, launcher, record and state files; other hooks stay. */
export function uninstallAgyIntegration(p: AgyIntegrationPaths): AgyIntegrationStatus {
  for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
    const before = readText(p.hooks);
    const hooks = readHooks(p, before);
    // A file it can't read may still run the hook: keep it, so Antigravity doesn't fail a hook.
    if (hooks.kind === "unreadable")
      throw new Error(
        `${p.hooks} isn't plain JSON Shellbell can safely change, so Shellbell's hook stays. Fix it, then run shellbell agents remove agy.`,
      );
    if (hooks.taken === "mixed")
      throw new Error(
        `The "${AGY_HOOK_NAME}" hook in ${p.hooks} has commands Shellbell didn't add, so Shellbell's hook stays. Take your own commands out of it, then run shellbell agents remove agy.`,
      );
    if (hooks.ours && !replaceIfUnchanged(p.hooks, before, edit(before, null))) continue;
    // One hook and launcher serve every hooks file that names them, such as another home's
    // sharing this helper folder, or this one with Shellbell's entry renamed: while any still
    // runs it, it stays, or Antigravity would fail that hook on every model call.
    const manifest = readManifest(manifestPath(p));
    const key = resolve(p.hooks);
    for (const file of Object.keys(manifest))
      if (!runsAny(file, file === key ? ourCommands(p) : new Set(manifest[file])))
        delete manifest[file];
    if (Object.keys(manifest).length) {
      writeManifest(manifestPath(p), manifest);
      return agyIntegrationStatus(p);
    }
    // The state folder first: a launcher run meanwhile finds it gone and does nothing.
    rmSync(agyStateDir(p.helperDir), { recursive: true, force: true });
    rmSync(scriptPath(p), { force: true });
    rmSync(launcherPath(p), { force: true });
    rmSync(manifestPath(p), { force: true });
    return agyIntegrationStatus(p);
  }
  throw changedWhileEditing(p);
}

/**
 * Rewrites the installed hook and its launcher with the current ones, such as after an update or
 * when Shellbell's Node moved; never touches Antigravity's files.
 */
export function refreshAgyHookScript(p: AgyIntegrationPaths): void {
  if (!existsSync(scriptPath(p))) return;
  if (readFileSync(scriptPath(p), "utf8") !== AGY_HOOK_SCRIPT)
    writeAtomic(scriptPath(p), AGY_HOOK_SCRIPT, 0o600);
  const text = launcher(p);
  if (!existsSync(launcherPath(p)) || readFileSync(launcherPath(p), "utf8") !== text)
    writeAtomic(launcherPath(p), text, 0o700);
}
