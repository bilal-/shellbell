import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { CLAUDE_HOOK_EVENTS, claudeHookScript, claudeStateDir } from "./claude-hook.js";
import { writeAtomic } from "./codex-integration.js";
import { agentHelperDir } from "./conversation/agent-sessions.js";

/**
 * Shellbell's Claude Code hook, in Claude Code's user settings. It tells the service when Claude
 * works, asks the owner something or finishes (`claude-hook.ts`). Shellbell adds one entry per
 * event beside the owner's own hooks and takes only its own entries out again.
 */
export interface ClaudeIntegrationPaths {
  /** Claude Code's user settings: `settings.json` in `$CLAUDE_CONFIG_DIR` or `~/.claude`. */
  readonly settings: string;
  /** Where the hook script and its state files live (`agentHelperDir`). */
  readonly helperDir: string;
}

export function claudeIntegrationPaths(
  stateDir: string,
  home = homedir(),
  helperDir = agentHelperDir(stateDir),
  claudeDir = process.env.CLAUDE_CONFIG_DIR || join(home, ".claude"),
): ClaudeIntegrationPaths {
  return { settings: join(claudeDir, "settings.json"), helperDir };
}

const SCRIPT = "claude-state-hook.sh";
/** Claude Code stops a hook after this many seconds; Shellbell's takes milliseconds. */
const TIMEOUT_S = 5;
const scriptPath = (p: ClaudeIntegrationPaths) => join(p.helperDir, SCRIPT);
/**
 * Claude Code runs a hook's command with `sh -c`; `exec` makes the hook script's parent Claude
 * itself, whichever shell that is, so the script can name the Claude process by `$PPID`.
 */
const command = (p: ClaudeIntegrationPaths) =>
  `exec sh '${scriptPath(p).replaceAll("'", `'\\''`)}'`;

type Hook = { type?: unknown; command?: unknown; timeout?: unknown };
type Entry = { matcher?: unknown; hooks?: Hook[] };
type Settings = { hooks?: Record<string, Entry[]>; disableAllHooks?: unknown };

/** Shellbell's hook, wherever its helper folder was when it was added. */
const isOurs = (hook: Hook | undefined) =>
  typeof hook?.command === "string" &&
  /^(?:exec )?sh '/.test(hook.command) &&
  hook.command.endsWith(`/${SCRIPT}'`);

/** The settings, or null when the file holds what Shellbell won't rewrite. */
function readSettings(p: ClaudeIntegrationPaths): Settings | null {
  if (!existsSync(p.settings)) return {};
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(p.settings, "utf8"));
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const settings = value as Settings;
  const hooks = settings.hooks as unknown;
  if (hooks !== undefined && (typeof hooks !== "object" || hooks === null || Array.isArray(hooks)))
    return null;
  for (const event of CLAUDE_HOOK_EVENTS) {
    const list = settings.hooks?.[event] as unknown;
    if (list === undefined) continue;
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

export interface ClaudeIntegrationStatus {
  readonly installed: boolean;
  /**
   * `off`: the owner turned Claude Code's hooks off (`disableAllHooks`).
   * `unknown`: a settings file Shellbell won't edit, such as one that isn't plain JSON.
   */
  readonly hooks: "on" | "off" | "unknown";
}

export function claudeIntegrationStatus(p: ClaudeIntegrationPaths): ClaudeIntegrationStatus {
  const settings = readSettings(p);
  if (!settings) return { installed: false, hooks: "unknown" };
  const current = command(p);
  const installed =
    CLAUDE_HOOK_EVENTS.every((event) =>
      (settings.hooks?.[event] ?? []).some((entry) =>
        entry.hooks?.some((hook) => hook?.command === current),
      ),
    ) && existsSync(scriptPath(p));
  return { installed, hooks: settings.disableAllHooks === true ? "off" : "on" };
}

/** The settings with every Shellbell hook taken out; the owner's entries stay as they were. */
function without(settings: Settings): Record<string, Entry[]> {
  const hooks: Record<string, Entry[]> = { ...settings.hooks };
  for (const [event, list] of Object.entries(hooks)) {
    if (!Array.isArray(list) || !list.some((entry) => entry?.hooks?.some?.(isOurs))) continue;
    const kept = list.flatMap((entry) => {
      if (!entry?.hooks?.some(isOurs)) return [entry];
      const rest = entry.hooks.filter((hook) => !isOurs(hook));
      return rest.length ? [{ ...entry, hooks: rest }] : [];
    });
    if (kept.length) hooks[event] = kept;
    else delete hooks[event];
  }
  return hooks;
}

/**
 * Adds the hook to each event, after the owner's own hooks, replacing any earlier Shellbell entry.
 * Never turns hooks on that the owner turned off.
 */
export function installClaudeIntegration(p: ClaudeIntegrationPaths): ClaudeIntegrationStatus {
  const before = existsSync(p.settings) ? readFileSync(p.settings, "utf8") : null;
  const settings = readSettings(p);
  if (!settings)
    throw new Error(
      `${p.settings} isn't settings Shellbell can safely change. Check that it is plain JSON, then run shellbell agents setup claude.`,
    );
  if (settings.disableAllHooks === true)
    throw new Error(
      `Claude Code hooks are turned off in ${p.settings}; Shellbell leaves them off.`,
    );
  mkdirSync(claudeStateDir(p.helperDir), { recursive: true, mode: 0o700 });
  writeAtomic(scriptPath(p), claudeHookScript(claudeStateDir(p.helperDir)), 0o700);
  chmodSync(scriptPath(p), 0o700);
  const hooks = without(settings);
  for (const event of CLAUDE_HOOK_EVENTS)
    hooks[event] = [
      ...(hooks[event] ?? []),
      { hooks: [{ type: "command", command: command(p), timeout: TIMEOUT_S }] },
    ];
  // A running Claude Code can rewrite its settings, such as after /config; don't race it.
  const now = existsSync(p.settings) ? readFileSync(p.settings, "utf8") : null;
  if (now !== before)
    throw new Error(`${p.settings} changed while Shellbell was editing it. Try again.`);
  if (before !== null && JSON.stringify(hooks) === JSON.stringify(settings.hooks))
    return claudeIntegrationStatus(p);
  writeAtomic(p.settings, `${JSON.stringify({ ...settings, hooks }, null, 2)}\n`);
  return claudeIntegrationStatus(p);
}

/** Removes only Shellbell's hook, script and state files; other hooks and settings stay. */
export function uninstallClaudeIntegration(p: ClaudeIntegrationPaths): ClaudeIntegrationStatus {
  const settings = readSettings(p);
  // Settings it can't read may still run the script: keep it, so Claude doesn't fail each hook.
  if (!settings)
    throw new Error(
      `${p.settings} isn't settings Shellbell can safely change, so Shellbell's hook stays. Check that it is plain JSON, then run shellbell agents remove claude.`,
    );
  if (
    settings?.hooks &&
    Object.values(settings.hooks).some(
      (list) => Array.isArray(list) && list.some((entry) => entry?.hooks?.some?.(isOurs)),
    )
  ) {
    const hooks = without(settings);
    const { hooks: _previous, ...rest } = settings;
    const next = Object.keys(hooks).length ? { ...rest, hooks } : rest;
    writeAtomic(p.settings, `${JSON.stringify(next, null, 2)}\n`);
  }
  rmSync(scriptPath(p), { force: true });
  rmSync(claudeStateDir(p.helperDir), { recursive: true, force: true });
  return claudeIntegrationStatus(p);
}

/** Rewrites an installed hook script with the current one; never touches Claude's settings. */
export function refreshClaudeHookScript(p: ClaudeIntegrationPaths): void {
  if (!existsSync(scriptPath(p))) return;
  const current = claudeHookScript(claudeStateDir(p.helperDir));
  if (readFileSync(scriptPath(p), "utf8") === current) return;
  writeAtomic(scriptPath(p), current, 0o700);
}
