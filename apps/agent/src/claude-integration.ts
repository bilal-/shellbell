import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import {
  CLAUDE_HOOK_BACKGROUND_EVENTS,
  CLAUDE_HOOK_EVENTS,
  CLAUDE_HOOK_SCRIPT,
  type ClaudeHookEvent,
  claudeHookLauncher,
  claudeStateDir,
} from "./claude-hook.js";
import { writeAtomic } from "./codex-integration.js";
import { agentHelperDir } from "./conversation/agent-sessions.js";
import {
  formatJson,
  inline,
  type JsonNode,
  joinLike,
  jsonStyle,
  layoutJson,
  scanJson,
  setTopLevelMember,
} from "./json-text.js";

/**
 * Shellbell's Claude Code hook, in Claude Code's user settings. It tells the service when Claude
 * works, asks the owner something or finishes (`claude-hook.ts`). Shellbell adds one entry per
 * event beside the owner's own hooks and takes out again only the exact commands it recorded
 * adding, editing just those lists so the rest of the file keeps its text and layout.
 *
 * Each Claude settings file (`CLAUDE_CONFIG_DIR` profile) gets its own small launcher script, so
 * removing Shellbell from one profile leaves another's hook working. The hook itself, its state
 * folder and the record of installed commands are shared, and go with the last launcher.
 */
export interface ClaudeIntegrationPaths {
  /** Claude Code's user settings: `settings.json` in `$CLAUDE_CONFIG_DIR` or `~/.claude`. */
  readonly settings: string;
  /** Where the hook script and its state files live (`agentHelperDir`). */
  readonly helperDir: string;
  /** The Node that runs the hook; the one running Shellbell when absent. */
  readonly node?: string;
}

export function claudeIntegrationPaths(
  stateDir: string,
  home = homedir(),
  helperDir = agentHelperDir(stateDir),
  claudeDir = process.env.CLAUDE_CONFIG_DIR || join(home, ".claude"),
): ClaudeIntegrationPaths {
  return { settings: resolve(claudeDir, "settings.json"), helperDir };
}

const SCRIPT = "claude-state-hook.cjs";
const LAUNCHER = /^claude-state-hook-[0-9a-f]{12}\.sh$/;
/** The commands Shellbell added to each settings file, so it removes those and nothing else. */
const MANIFEST = "claude-hooks.json";
/** Claude Code stops a hook it waits for after this many seconds; Shellbell's takes milliseconds. */
const TIMEOUT_S = 5;
/** Edits that lose a race with another writer are tried again this many times. */
const ATTEMPTS = 3;

const scriptPath = (p: ClaudeIntegrationPaths) => join(p.helperDir, SCRIPT);
const launcherPath = (p: ClaudeIntegrationPaths) =>
  join(
    p.helperDir,
    `claude-state-hook-${createHash("sha256").update(resolve(p.settings)).digest("hex").slice(0, 12)}.sh`,
  );
const manifestPath = (p: ClaudeIntegrationPaths) => join(p.helperDir, MANIFEST);
/**
 * Claude Code runs a hook's command with `sh -c`; `exec` (here and in the launcher) makes the
 * hook's parent Claude itself, whichever shell that is, so the hook can name it by its parent.
 */
const command = (p: ClaudeIntegrationPaths) =>
  `exec sh '${launcherPath(p).replaceAll("'", `'\\''`)}'`;

type Hook = { type: "command"; command: string; async?: true; timeout?: number };
/** Shellbell's hook for one event: tool events run in the background, the rest in order. */
function ourHook(p: ClaudeIntegrationPaths, event: ClaudeHookEvent): Hook {
  return CLAUDE_HOOK_BACKGROUND_EVENTS.has(event)
    ? { type: "command", command: command(p), async: true }
    : { type: "command", command: command(p), timeout: TIMEOUT_S };
}

type Entry = { matcher?: unknown; hooks?: unknown[] };
type Settings = { hooks?: Record<string, unknown>; disableAllHooks?: unknown };

function readText(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/** The settings, or null when the text holds what Shellbell won't rewrite. */
function parseSettings(text: string | null): Settings | null {
  if (text === null) return {};
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const settings = value as Settings;
  const hooks = settings.hooks as unknown;
  if (hooks !== undefined && (typeof hooks !== "object" || hooks === null || Array.isArray(hooks)))
    return null;
  // Keys given twice read as the last by JSON but the first by a text edit: don't edit those.
  const root = scanJson(text);
  const unique = (node: JsonNode | undefined) =>
    node?.kind !== "object" || new Set(node.members.map((m) => m.key)).size === node.members.length;
  const hooksNode =
    root.kind === "object" ? root.members.find((m) => m.key === "hooks")?.value : undefined;
  if (!unique(root) || !unique(hooksNode)) return null;
  for (const list of Object.values(settings.hooks ?? {})) {
    if (!Array.isArray(list)) return null;
    for (const entry of list as unknown[]) {
      const inner = (entry as Entry | null)?.hooks as unknown;
      if (
        typeof entry !== "object" ||
        entry === null ||
        (inner !== undefined && !Array.isArray(inner))
      )
        return null;
    }
  }
  return settings;
}

type Manifest = Record<string, string[]>;
function readManifest(p: ClaudeIntegrationPaths): Manifest {
  try {
    const value = JSON.parse(readFileSync(manifestPath(p), "utf8")) as unknown;
    if (typeof value !== "object" || value === null || Array.isArray(value)) return {};
    const manifest: Manifest = {};
    for (const [settings, commands] of Object.entries(value))
      if (Array.isArray(commands))
        manifest[settings] = commands.filter((c): c is string => typeof c === "string");
    return manifest;
  } catch {
    return {};
  }
}
function writeManifest(p: ClaudeIntegrationPaths, manifest: Manifest): void {
  if (!Object.keys(manifest).length) rmSync(manifestPath(p), { force: true });
  else writeAtomic(manifestPath(p), `${JSON.stringify(manifest, null, 2)}\n`, 0o600);
}
/** Every command Shellbell recorded adding to this settings file, and the one it adds now. */
function ourCommands(p: ClaudeIntegrationPaths): ReadonlySet<string> {
  return new Set([command(p), ...(readManifest(p)[resolve(p.settings)] ?? [])]);
}

const isOurs = (commands: ReadonlySet<string>) => (hook: unknown) => {
  const c = (hook as { command?: unknown } | null)?.command;
  return typeof c === "string" && commands.has(c);
};

/**
 * The settings text with every recorded Shellbell hook taken out and, when `add`, Shellbell's
 * current hook added after the owner's own for each event; null when nothing changes. Lists and
 * entries Shellbell doesn't touch keep their exact text.
 */
function edit(
  text: string | null,
  settings: Settings,
  commands: ReadonlySet<string>,
  add: ((event: ClaudeHookEvent) => Hook) | null,
): string | null {
  const ours = isOurs(commands);
  const root: JsonNode | null = text === null ? null : scanJson(text);
  const style = root && text !== null ? jsonStyle(text, root) : null;
  const hooksNode =
    root?.kind === "object"
      ? root.members.find((member) => member.key === "hooks")?.value
      : undefined;
  const original = settings.hooks ?? {};
  const lists = new Map<
    string,
    { entries: unknown[]; texts: string[]; changed: boolean; node?: JsonNode }
  >();
  const entryText = (entry: unknown, node: JsonNode | undefined) =>
    node && text !== null && inline(text, node)
      ? JSON.stringify(entry)
      : formatJson(entry, 3, style ?? DEFAULT_STYLE);
  for (const [event, list] of Object.entries(original)) {
    const node =
      hooksNode?.kind === "object"
        ? hooksNode.members.find((member) => member.key === event)?.value
        : undefined;
    const entries: unknown[] = [];
    const texts: string[] = [];
    let changed = false;
    (list as Entry[]).forEach((entry, n) => {
      const element = node?.kind === "array" ? node.elements[n] : undefined;
      const hooks = entry.hooks ?? [];
      if (!hooks.some(ours)) {
        entries.push(entry);
        texts.push(
          element && text !== null
            ? text.slice(element.start, element.end)
            : formatJson(entry, 3, style ?? DEFAULT_STYLE),
        );
        return;
      }
      changed = true;
      const rest = hooks.filter((hook) => !ours(hook));
      if (!rest.length) return;
      const trimmed = { ...entry, hooks: rest };
      entries.push(trimmed);
      texts.push(entryText(trimmed, node));
    });
    lists.set(event, { entries, texts, changed, ...(node && { node }) });
  }
  if (add)
    for (const event of CLAUDE_HOOK_EVENTS) {
      const list = lists.get(event) ?? { entries: [], texts: [], changed: false };
      const entry = { hooks: [add(event)] };
      list.entries.push(entry);
      list.texts.push(entryText(entry, list.node));
      list.changed = true;
      lists.set(event, list);
    }
  // Adding back exactly what was there is no change.
  for (const [event, list] of lists)
    if (list.changed && JSON.stringify(list.entries) === JSON.stringify(original[event] ?? null))
      list.changed = false;
  if (![...lists.values()].some((list) => list.changed)) return null;

  const kept = [...lists].filter(([, list]) => list.entries.length || !list.changed);
  if (text === null || root === null || style === null) {
    const hooks = Object.fromEntries(kept.map(([event, list]) => [event, list.entries]));
    return `${JSON.stringify({ hooks }, null, 2)}\n`;
  }
  const members = kept.map(([event, list]) => {
    const member =
      hooksNode?.kind === "object" ? hooksNode.members.find((m) => m.key === event) : undefined;
    if (member && !list.changed) return text.slice(member.start, member.value.end);
    const value = list.node
      ? joinLike(text, list.node, list.texts, 2, style)
      : layoutJson("[", list.texts, 2, style);
    return member
      ? text.slice(member.start, member.value.start) + value
      : `${JSON.stringify(event)}${style.colon}${value}`;
  });
  return setTopLevelMember(
    text,
    root,
    "hooks",
    !members.length
      ? null
      : hooksNode
        ? joinLike(text, hooksNode, members, 1, style)
        : layoutJson("{", members, 1, style),
    style,
  );
}
const DEFAULT_STYLE = { indent: "  ", newline: "\n", colon: ": " };

/** Writes the settings only if they still read as `before`: Claude may have just saved them. */
function replaceSettings(p: ClaudeIntegrationPaths, before: string | null, next: string): boolean {
  if (readText(p.settings) !== before) return false;
  writeAtomic(p.settings, next);
  return true;
}
const changedWhileEditing = (p: ClaudeIntegrationPaths) =>
  new Error(`${p.settings} changed while Shellbell was editing it. Try again.`);

export interface ClaudeIntegrationStatus {
  readonly installed: boolean;
  /**
   * `off`: the owner turned Claude Code's hooks off (`disableAllHooks`).
   * `unknown`: a settings file Shellbell won't edit, such as one that isn't plain JSON.
   */
  readonly hooks: "on" | "off" | "unknown";
}

export function claudeIntegrationStatus(p: ClaudeIntegrationPaths): ClaudeIntegrationStatus {
  let settings: Settings | null;
  try {
    settings = parseSettings(readText(p.settings));
  } catch {
    settings = null;
  }
  if (!settings) return { installed: false, hooks: "unknown" };
  const same = (hook: unknown, want: Hook) => {
    const h = hook as Partial<Hook> | null;
    return (
      h?.type === want.type &&
      h.command === want.command &&
      h.async === want.async &&
      h.timeout === want.timeout
    );
  };
  const installed =
    CLAUDE_HOOK_EVENTS.every((event) => {
      const want = ourHook(p, event);
      const list = (settings.hooks?.[event] ?? []) as Entry[];
      return list.some((entry) => entry.hooks?.some((hook) => same(hook, want)));
    }) &&
    existsSync(launcherPath(p)) &&
    existsSync(scriptPath(p));
  return { installed, hooks: settings.disableAllHooks === true ? "off" : "on" };
}

function writeHelpers(p: ClaudeIntegrationPaths): void {
  mkdirSync(claudeStateDir(p.helperDir), { recursive: true, mode: 0o700 });
  writeAtomic(scriptPath(p), CLAUDE_HOOK_SCRIPT, 0o600);
  writeAtomic(launcherPath(p), launcher(p), 0o700);
}
const launcher = (p: ClaudeIntegrationPaths) =>
  claudeHookLauncher(p.node ?? process.execPath, scriptPath(p), claudeStateDir(p.helperDir));

/**
 * Adds the hook to each event, after the owner's own hooks, replacing any earlier Shellbell entry.
 * Never turns hooks on that the owner turned off.
 */
export function installClaudeIntegration(p: ClaudeIntegrationPaths): ClaudeIntegrationStatus {
  for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
    const before = readText(p.settings);
    const settings = parseSettings(before);
    if (!settings)
      throw new Error(
        `${p.settings} isn't settings Shellbell can safely change. Check that it is plain JSON, then run shellbell agents setup claude.`,
      );
    if (settings.disableAllHooks === true)
      throw new Error(
        `Claude Code hooks are turned off in ${p.settings}; Shellbell leaves them off.`,
      );
    writeHelpers(p);
    const commands = ourCommands(p);
    // Recorded before the settings name it, so a removal later always knows it.
    const manifest = readManifest(p);
    const key = resolve(p.settings);
    if (!manifest[key]?.includes(command(p))) {
      manifest[key] = [...(manifest[key] ?? []), command(p)];
      writeManifest(p, manifest);
    }
    const next = edit(before, settings, commands, (event) => ourHook(p, event));
    if (next === null || replaceSettings(p, before, next)) return claudeIntegrationStatus(p);
  }
  throw changedWhileEditing(p);
}

/**
 * Removes only the hooks Shellbell recorded adding to this settings file, and this profile's
 * launcher; the hook and its state files go once no profile uses them.
 */
export function uninstallClaudeIntegration(p: ClaudeIntegrationPaths): ClaudeIntegrationStatus {
  for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
    const before = readText(p.settings);
    const settings = parseSettings(before);
    // Settings it can't read may still run the script: keep it, so Claude doesn't fail each hook.
    if (!settings)
      throw new Error(
        `${p.settings} isn't settings Shellbell can safely change, so Shellbell's hook stays. Check that it is plain JSON, then run shellbell agents remove claude.`,
      );
    const next = edit(before, settings, ourCommands(p), null);
    if (next !== null && !replaceSettings(p, before, next)) continue;
    rmSync(launcherPath(p), { force: true });
    const manifest = readManifest(p);
    delete manifest[resolve(p.settings)];
    const others = existsSync(p.helperDir)
      ? readdirSync(p.helperDir).filter((name) => LAUNCHER.test(name))
      : [];
    if (others.length) writeManifest(p, manifest);
    else {
      rmSync(manifestPath(p), { force: true });
      rmSync(scriptPath(p), { force: true });
      rmSync(claudeStateDir(p.helperDir), { recursive: true, force: true });
    }
    return claudeIntegrationStatus(p);
  }
  throw changedWhileEditing(p);
}

/**
 * Rewrites the installed hook and every profile's launcher with the current ones, such as after an
 * update or when Shellbell's Node moved; never touches Claude's settings.
 */
export function refreshClaudeHookScript(p: ClaudeIntegrationPaths): void {
  if (!existsSync(scriptPath(p))) return;
  if (readFileSync(scriptPath(p), "utf8") !== CLAUDE_HOOK_SCRIPT)
    writeAtomic(scriptPath(p), CLAUDE_HOOK_SCRIPT, 0o600);
  const text = launcher(p);
  for (const name of readdirSync(p.helperDir).filter((n) => LAUNCHER.test(n))) {
    const path = join(p.helperDir, name);
    if (readFileSync(path, "utf8") !== text) writeAtomic(path, text, 0o700);
  }
}
