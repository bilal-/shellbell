import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  agentSetupLine,
  agentSetupPaths,
  agentsToOffer,
  detectAgents,
  removeAgentSetup,
  setupAgents,
  skipAgentSetup,
} from "../src/agent-setup.js";

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "sb-agent-setup-"));
  vi.stubEnv("CODEX_HOME", "");
  vi.stubEnv("CLAUDE_CONFIG_DIR", "");
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});
const where = () => agentSetupPaths(join(home, ".shellbell"), home);

it("finds only the agents whose folders exist, full-history agents first", () => {
  expect(detectAgents(where())).toEqual([]);
  mkdirSync(join(home, ".qwen"));
  mkdirSync(join(home, ".codex"));
  mkdirSync(join(home, ".gemini", "antigravity-cli"), { recursive: true });
  expect(detectAgents(where()).map((a) => [a.kind, a.state])).toEqual([
    ["codex", "needs-setup"],
    ["agy", "ready"],
    ["qwen", "coming-soon"],
  ]);
});

it("offers set up until it is done or skipped, and setting up clears a skip", () => {
  mkdirSync(join(home, ".codex"));
  mkdirSync(join(home, ".shellbell"), { mode: 0o700 });
  expect(agentsToOffer(detectAgents(where())).map((a) => a.kind)).toEqual(["codex"]);
  expect(agentsToOffer(skipAgentSetup(where(), ["codex"]))).toEqual([]);
  const done = setupAgents(where());
  expect(done.find((a) => a.kind === "codex")).toMatchObject({ state: "ready", skipped: false });
  expect(agentsToOffer(done)).toEqual([]);
});

it("explains a Codex config it won't edit instead of changing it", () => {
  mkdirSync(join(home, ".codex"));
  writeFileSync(join(home, ".codex", "config.toml"), "features = { hooks = true }\n");
  const [codex] = setupAgents(where());
  expect(codex).toMatchObject({ kind: "codex", state: "blocked" });
  expect(agentSetupLine(codex!)).toContain("hooks = true");
});

it("doctor warns about agents that still need setup, without failing", async () => {
  const { agentsCheck } = await import("../src/doctor.js");
  mkdirSync(join(home, ".codex"));
  expect(agentsCheck(join(home, ".shellbell"), home)).toMatchObject({
    ok: true,
    severity: "warning",
    fix: "run shellbell agents setup",
  });
  setupAgents(where());
  expect(agentsCheck(join(home, ".shellbell"), home)).toMatchObject({
    severity: "pass",
    detail: "ready for Codex",
  });
});

it("updates only a helper script Shellbell already installed", async () => {
  const { refreshAgentHooks } = await import("../src/agent-setup.js");
  const state = join(home, ".shellbell");
  mkdirSync(state, { mode: 0o700 });
  refreshAgentHooks(where());
  expect(existsSync(join(state, "codex-session-hook.sh"))).toBe(false);
  writeFileSync(join(state, "codex-session-hook.sh"), "#!/bin/sh\nhead -c 65536\n");
  refreshAgentHooks(where());
  const script = readFileSync(join(state, "codex-session-hook.sh"), "utf8");
  expect(script).toContain("shellbell-agent-hook 2");
  expect(script).not.toContain("head -c 65536\n}");
});

describe("Gemini setup", () => {
  const settings = () => join(home, ".gemini", "settings.json");
  const read = () => JSON.parse(readFileSync(settings(), "utf8"));
  const gemini = (contents?: string) => {
    mkdirSync(join(home, ".gemini", "tmp"), { recursive: true });
    if (contents !== undefined) writeFileSync(settings(), contents);
  };
  const other = { hooks: [{ type: "command", name: "mine", command: "echo hi" }] };

  it("is offered only when Gemini CLI itself is installed", () => {
    mkdirSync(join(home, ".gemini", "antigravity-cli"), { recursive: true });
    expect(detectAgents(where()).map((a) => a.kind)).toEqual(["agy"]);
    gemini();
    expect(detectAgents(where()).find((a) => a.kind === "gemini")?.state).toBe("needs-setup");
  });

  it("adds its hook beside others, once, and removes only its own", () => {
    gemini(JSON.stringify({ security: { auth: "x" }, hooks: { SessionStart: [other] } }));
    setupAgents(where(), ["gemini"]);
    setupAgents(where(), ["gemini"]);
    const added = read();
    expect(added.security).toEqual({ auth: "x" });
    expect(added.hooks.SessionStart).toHaveLength(2);
    expect(added.hooks.SessionStart[0]).toEqual(other);
    expect(added.hooks.BeforeAgent).toHaveLength(1);
    expect(added.hooks.BeforeAgent[0].hooks[0]).toMatchObject({
      name: "shellbell-session",
      command: expect.stringContaining("gemini-session-hook.sh"),
    });
    expect(detectAgents(where()).find((a) => a.kind === "gemini")?.state).toBe("ready");
    removeAgentSetup(where(), "gemini");
    expect(read()).toEqual({ security: { auth: "x" }, hooks: { SessionStart: [other] } });
  });

  it("never rewrites a settings file with comments, and leaves hooks the owner turned off", () => {
    const commented = '{\n  // mine\n  "security": {}\n}\n';
    gemini(commented);
    expect(setupAgents(where(), ["gemini"]).find((a) => a.kind === "gemini")?.state).toBe(
      "blocked",
    );
    expect(readFileSync(settings(), "utf8")).toBe(commented);
    writeFileSync(settings(), JSON.stringify({ hooksConfig: { enabled: false } }));
    expect(setupAgents(where(), ["gemini"]).find((a) => a.kind === "gemini")?.state).toBe(
      "hooks-off",
    );
    expect(read()).toEqual({ hooksConfig: { enabled: false } });
  });
});

describe("on a computer where Shellbell has never run", () => {
  it("creates its private state folder the way the service requires, for set up and skip", () => {
    mkdirSync(join(home, ".codex"));
    const state = join(home, ".shellbell");
    skipAgentSetup(where(), ["codex"]);
    expect(statSync(state).mode & 0o777).toBe(0o700);
    rmSync(state, { recursive: true });
    setupAgents(where(), ["codex"]);
    expect(statSync(state).mode & 0o777).toBe(0o700);
  });
});

it("edits a settings file kept as a symlink, such as in a dotfiles repo, through the link", () => {
  const dotfiles = join(home, "dotfiles");
  mkdirSync(dotfiles);
  mkdirSync(join(home, ".gemini", "tmp"), { recursive: true });
  writeFileSync(join(dotfiles, "settings.json"), "{}");
  symlinkSync(join(dotfiles, "settings.json"), join(home, ".gemini", "settings.json"));
  setupAgents(where(), ["gemini"]);
  expect(lstatSync(join(home, ".gemini", "settings.json")).isSymbolicLink()).toBe(true);
  expect(readFileSync(join(dotfiles, "settings.json"), "utf8")).toContain("shellbell-session");
});

describe("on Linux", () => {
  it("keeps every setup file beside the state folder, which host admission owns", () => {
    mkdirSync(join(home, ".codex"));
    mkdirSync(join(home, ".gemini", "tmp"), { recursive: true });
    const state = join(home, "state", "hosts", "scope");
    const linux = agentSetupPaths(state, home, "linux");
    skipAgentSetup(linux, ["codex"]);
    setupAgents(linux);
    // Host initialization requires an absent or initialized state folder; setup creates neither.
    expect(existsSync(state)).toBe(false);
    const helpers = `${state}-agents`;
    expect(statSync(helpers).mode & 0o777).toBe(0o700);
    expect(existsSync(join(helpers, "codex-session-hook.sh"))).toBe(true);
    expect(existsSync(join(helpers, "gemini-session-hook.sh"))).toBe(true);
    expect(readFileSync(join(home, ".codex", "hooks.json"), "utf8")).toContain(helpers);
  });
});

it("refuses a helper folder that isn't this user's private folder", () => {
  mkdirSync(join(home, ".codex"));
  const state = join(home, "shared", "state");
  const linux = agentSetupPaths(state, home, "linux");
  // Someone else made it first, open to others, as could happen under /tmp.
  mkdirSync(`${state}-agents`, { recursive: true, mode: 0o777 });
  chmodSync(`${state}-agents`, 0o777);
  expect(() => setupAgents(linux)).toThrow(/isn't a private folder/);
  expect(existsSync(join(`${state}-agents`, "codex-session-hook.sh"))).toBe(false);
  expect(existsSync(join(home, ".codex", "hooks.json"))).toBe(false);
});

it("neither refreshes nor removes helpers in a folder that isn't private", async () => {
  const { refreshAgentHooks } = await import("../src/agent-setup.js");
  mkdirSync(join(home, ".codex"));
  const state = join(home, "shared", "state");
  const linux = agentSetupPaths(state, home, "linux");
  setupAgents(linux, ["codex"]);
  const script = join(`${state}-agents`, "codex-session-hook.sh");
  const hooks = readFileSync(join(home, ".codex", "hooks.json"), "utf8");
  chmodSync(`${state}-agents`, 0o777);
  writeFileSync(script, "old");
  refreshAgentHooks(linux);
  expect(readFileSync(script, "utf8")).toBe("old");
  expect(() => removeAgentSetup(linux, "codex")).toThrow(/isn't a private folder/);
  expect(readFileSync(join(home, ".codex", "hooks.json"), "utf8")).toBe(hooks);
  chmodSync(`${state}-agents`, 0o700);
});

describe("Claude Code setup", () => {
  const settings = () => join(home, ".claude", "settings.json");
  const read = () => JSON.parse(readFileSync(settings(), "utf8"));
  /** The owner's own hooks, like an iTerm2 status hook and a matcher-scoped one. */
  const iterm = { hooks: [{ type: "command", command: "/Users/me/.config/iterm2/cc-status" }] };
  const scoped = {
    matcher: "mcp__.*",
    hooks: [{ type: "command", command: "audit", timeout: 10 }],
  };
  const owner = {
    theme: "dark",
    statusLine: { type: "command", command: "status" },
    hooks: {
      Stop: [iterm],
      PreToolUse: [iterm, scoped],
      PreCompact: [{ hooks: [{ type: "command", command: "keep" }] }],
    },
  };
  const claude = (contents?: string) => {
    mkdirSync(join(home, ".claude"), { recursive: true });
    if (contents !== undefined) writeFileSync(settings(), contents);
  };
  const entry = () => detectAgents(where()).find((a) => a.kind === "claude");
  /** The command Shellbell puts in a settings file: that profile's own launcher. */
  const ourCommand = (text: string) =>
    /"command": "(exec sh '[^']*claude-state-hook-[0-9a-f]{12}\.sh')"/.exec(text)?.[1];

  it("is offered until set up, adds its hook after the owner's once, and removes only its own", () => {
    const text = JSON.stringify(owner, null, 2);
    claude(text);
    expect(entry()).toMatchObject({ state: "needs-setup", helper: false });
    expect(agentSetupLine(entry()!)).toContain("asks you something or finishes");
    setupAgents(where(), ["claude"]);
    setupAgents(where(), ["claude"]);
    const added = read();
    expect(added.theme).toBe("dark");
    expect(added.statusLine).toEqual(owner.statusLine);
    expect(added.hooks.PreCompact).toEqual(owner.hooks.PreCompact);
    expect(added.hooks.Stop).toHaveLength(2);
    expect(added.hooks.Stop[0]).toEqual(iterm);
    expect(added.hooks.PreToolUse.slice(0, 2)).toEqual([iterm, scoped]);
    const command = ourCommand(readFileSync(settings(), "utf8"))!;
    expect(command).toMatch(new RegExp(`^exec sh '${join(home, ".shellbell")}/claude-state-hook-`));
    // Turn events run in order; tool events in the background, so Claude never waits on them.
    expect(added.hooks.Stop[1]).toEqual({ hooks: [{ type: "command", command, timeout: 5 }] });
    expect(added.hooks.PreToolUse[2]).toEqual({
      hooks: [{ type: "command", command, async: true }],
    });
    expect(added.hooks.Interrupt[0].hooks[0]).toEqual({ type: "command", command, timeout: 5 });
    expect(Object.keys(added.hooks).sort()).toEqual(
      [
        "Interrupt",
        "Notification",
        "PermissionDenied",
        "PermissionRequest",
        "PostToolUse",
        "PostToolUseFailure",
        "PreCompact",
        "PreToolUse",
        "SessionEnd",
        "SessionStart",
        "Stop",
        "StopFailure",
        "SubagentStop",
        "UserPromptSubmit",
      ].sort(),
    );
    for (const list of Object.values(added.hooks) as { hooks: { command: string }[] }[][])
      expect(
        list.filter((e) => e.hooks.some((h) => h.command.includes("claude-state"))),
      ).toHaveLength(list === added.hooks.PreCompact ? 0 : 1);
    expect(statSync(join(home, ".shellbell", "claude-state")).mode & 0o777).toBe(0o700);
    expect(entry()).toMatchObject({ state: "ready", helper: true });
    removeAgentSetup(where(), "claude");
    // Back to the owner's file exactly, layout and all.
    expect(readFileSync(settings(), "utf8")).toBe(text);
    expect(readdirSync(join(home, ".shellbell")).filter((n) => n.startsWith("claude"))).toEqual([]);
  });

  it("replaces only the entries it recorded adding, never another hook named like its own", () => {
    // Shellbell once added its hook from another helper folder, and recorded the command.
    const before = "exec sh '/old/place/claude-state-hook-0123456789ab.sh'";
    const resolved = join(home, ".claude", "settings.json");
    mkdirSync(join(home, ".shellbell"), { recursive: true, mode: 0o700 });
    writeFileSync(
      join(home, ".shellbell", "claude-hooks.json"),
      JSON.stringify({ [resolved]: [before] }),
    );
    // Someone else's script with the same file name is theirs (review finding 3).
    const foreign = { type: "command", command: "sh '/opt/company/claude-state-hook.sh'" };
    const old = { hooks: [{ type: "command", command: before }] };
    const shared = { hooks: [iterm.hooks[0], { type: "command", command: before }] };
    claude(
      JSON.stringify({ hooks: { Stop: [old, { hooks: [foreign] }], Notification: [shared] } }),
    );
    setupAgents(where(), ["claude"]);
    const added = read();
    expect(added.hooks.Stop).toHaveLength(2);
    expect(added.hooks.Stop[0]).toEqual({ hooks: [foreign] });
    expect(added.hooks.Stop[1].hooks[0].command).toContain(join(home, ".shellbell"));
    expect(added.hooks.Notification[0]).toEqual({ hooks: [iterm.hooks[0]] });
    removeAgentSetup(where(), "claude");
    expect(read()).toEqual({
      hooks: { Stop: [{ hooks: [foreign] }], Notification: [{ hooks: [iterm.hooks[0]] }] },
    });
  });

  it("removing it from one Claude profile leaves another's hook working (finding 1)", () => {
    claude("{}");
    setupAgents(where(), ["claude"]);
    const moved = join(home, "claude-work");
    mkdirSync(moved);
    vi.stubEnv("CLAUDE_CONFIG_DIR", moved);
    setupAgents(where(), ["claude"]);
    const work = ourCommand(readFileSync(join(moved, "settings.json"), "utf8"))!;
    expect(work).not.toBe(ourCommand(readFileSync(settings(), "utf8")));
    vi.unstubAllEnvs();
    removeAgentSetup(where(), "claude");
    expect(readFileSync(settings(), "utf8")).toBe("{}");
    // The work profile's hook still runs, and still reports.
    const session = "0b6f1c2e-3d4a-4b5c-8d9e-0f1a2b3c4d5e";
    const run = spawnSync("sh", ["-c", work], {
      input: JSON.stringify({ session_id: session, hook_event_name: "UserPromptSubmit" }),
      encoding: "utf8",
    });
    expect(run).toMatchObject({ status: 0, stdout: "", stderr: "" });
    expect(existsSync(join(home, ".shellbell", "claude-state", `${session}.state`))).toBe(true);
    vi.stubEnv("CLAUDE_CONFIG_DIR", moved);
    expect(entry()).toMatchObject({ state: "ready" });
    removeAgentSetup(where(), "claude");
    expect(readdirSync(join(home, ".shellbell")).filter((n) => n.startsWith("claude"))).toEqual([]);
  });

  it("creates settings when there are none, and never edits ones it can't read safely", () => {
    claude();
    setupAgents(where(), ["claude"]);
    expect(Object.keys(read().hooks)).toHaveLength(13);
    removeAgentSetup(where(), "claude");
    expect(read()).toEqual({});
    const broken = '{ "hooks": { "Stop": "not a list" } }';
    writeFileSync(settings(), broken);
    expect(entry()).toMatchObject({ state: "blocked" });
    expect(() => setupAgents(where(), ["claude"])).not.toThrow();
    expect(readFileSync(settings(), "utf8")).toBe(broken);
    writeFileSync(settings(), "{ // comment\n}");
    expect(entry()).toMatchObject({ state: "blocked" });
  });

  it("leaves hooks the owner turned off, off", () => {
    claude(JSON.stringify({ disableAllHooks: true }));
    expect(entry()).toMatchObject({ state: "hooks-off" });
    setupAgents(where(), ["claude"]);
    expect(read()).toEqual({ disableAllHooks: true });
  });

  it("sets up the Claude settings CLAUDE_CONFIG_DIR names", () => {
    const moved = join(home, "claude-elsewhere");
    mkdirSync(moved);
    vi.stubEnv("CLAUDE_CONFIG_DIR", moved);
    setupAgents(where(), ["claude"]);
    expect(readFileSync(join(moved, "settings.json"), "utf8")).toContain("claude-state-hook-");
    expect(existsSync(settings())).toBe(false);
  });
});
