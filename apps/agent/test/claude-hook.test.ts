import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CLAUDE_HOOK_SCRIPT, claudeStateDir } from "../src/claude-hook.js";
import { parseClaudeHookRecord } from "../src/claude-hook-state.js";
import { installClaudeIntegration } from "../src/claude-integration.js";

/**
 * Shellbell's Claude Code hook, installed into a throwaway settings file and run as Claude Code
 * runs it: the command from the settings under `sh -c`, the event's JSON on stdin. Inputs are
 * synthetic, shaped after Claude Code 2.1.353's own (checked with throwaway logging runs).
 */
const SESSION = "0b6f1c2e-3d4a-4b5c-8d9e-0f1a2b3c4d5e";
const OTHER = "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d";
let dir: string;
let state: string;
let commands: Record<string, string>;
/** How the shipped hook tells the time: when its process started. */
const PROCESS_TIME = "const time = Math.floor(performance.timeOrigin) || Date.now();";
/** The hook's clock: each event runs a millisecond after the last unless a test says otherwise. */
let clock: number;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "sb-claude-hook-"));
  const helperDir = join(dir, "helper");
  const settings = join(dir, "claude", "settings.json");
  installClaudeIntegration({ settings, helperDir });
  // The tests' own clock, put into this throwaway copy only: the shipped hook reads none.
  const script = join(helperDir, "claude-state-hook.cjs");
  const shipped = readFileSync(script, "utf8");
  const clocked = shipped.replace(PROCESS_TIME, "const time = Number(process.env.TEST_HOOK_TIME);");
  expect(clocked).not.toBe(shipped);
  writeFileSync(script, clocked);
  state = claudeStateDir(helperDir);
  const hooks = JSON.parse(readFileSync(settings, "utf8")).hooks as Record<
    string,
    { hooks: { command: string }[] }[]
  >;
  commands = Object.fromEntries(
    Object.entries(hooks).map(([event, list]) => [event, list[0]!.hooks[0]!.command]),
  );
  clock = 1_000_000;
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const base = (session = SESSION) => ({
  session_id: session,
  transcript_path: `/tmp/projects/example/${session}.jsonl`,
  cwd: "/tmp/example",
  permission_mode: "default",
});

function run(
  input: unknown,
  {
    env = {},
    event = "Stop",
    at,
  }: { env?: Record<string, string>; event?: string; at?: number } = {},
) {
  clock = at ?? clock + 1;
  return spawnSync("sh", ["-c", commands[event] ?? commands.Stop!], {
    input: typeof input === "string" ? input : JSON.stringify(input),
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HERDR_PANE_ID: "w1:p2",
      TEST_HOOK_TIME: String(clock),
      ...env,
    },
    encoding: "utf8",
    timeout: 10_000,
  });
}
function fire(
  event: string,
  extra: Record<string, unknown> = {},
  { session = SESSION, at }: { session?: string; at?: number } = {},
) {
  const result = run({ ...base(session), hook_event_name: event, ...extra }, { event, at });
  expect(result.status).toBe(0);
  expect(result.stdout).toBe("");
  expect(result.stderr).toBe("");
}
function current(session = SESSION) {
  try {
    const text = readFileSync(join(state, `${session}.state`), "utf8");
    return parseClaudeHookRecord(`${session}.state`, text, 0);
  } catch {
    return null;
  }
}
const stateOf = (session = SESSION) => current(session)?.state ?? null;
const pre = (id: string, tool = "Bash", extra: Record<string, unknown> = {}) =>
  fire("PreToolUse", { tool_name: tool, tool_input: { command: "x" }, tool_use_id: id, ...extra });
const post = (id: string, tool = "Bash", extra: Record<string, unknown> = {}) =>
  fire("PostToolUse", {
    tool_name: tool,
    tool_input: {},
    tool_response: { stdout: "" },
    tool_use_id: id,
    ...extra,
  });

describe("the shipped hook's clock", () => {
  it("reads no time from the environment, so a project's variable can't stop later events", () => {
    expect(CLAUDE_HOOK_SCRIPT).toContain(PROCESS_TIME);
    expect(CLAUDE_HOOK_SCRIPT).not.toMatch(/HOOK_TIME/);
    // The shipped script again, run with a far-future time in its environment.
    writeFileSync(join(dir, "helper", "claude-state-hook.cjs"), CLAUDE_HOOK_SCRIPT);
    const poisoned = { TEST_HOOK_TIME: "9999999999999", SHELLBELL_TEST_HOOK_TIME: "9999999999999" };
    for (const [event, extra] of [
      ["UserPromptSubmit", { prompt: "go" }],
      ["Stop", { background_tasks: [] }],
    ] as const) {
      const result = run({ ...base(), hook_event_name: event, ...extra }, { event, env: poisoned });
      expect(result.status).toBe(0);
    }
    expect(current()).toMatchObject({ state: "done", done: 1 });
    // A later turn, without the variable, still counts.
    for (const [event, extra] of [
      ["UserPromptSubmit", { prompt: "again" }],
      ["Stop", { background_tasks: [] }],
    ] as const) {
      const result = run(
        { ...base(), hook_event_name: event, ...extra },
        { event, env: { TEST_HOOK_TIME: "" } },
      );
      expect(result.status).toBe(0);
    }
    expect(current()).toMatchObject({ state: "done", done: 2 });
  });
});

describe("Claude Code state hook", () => {
  it("maps a whole turn: prompt, tools, a question, its answer and the end", () => {
    fire("SessionStart", { source: "startup" });
    expect(stateOf()).toBe("idle");
    fire("UserPromptSubmit", { prompt: "do things" });
    expect(stateOf()).toBe("working");
    pre("t1");
    expect(stateOf()).toBe("working");
    fire("PermissionRequest", { tool_name: "Bash", tool_input: { command: "rm x" } });
    expect(current()).toMatchObject({ state: "blocked", event: "PermissionRequest" });
    // A reminder about the same question is not a new one.
    fire("Notification", { notification_type: "permission_prompt", message: "needs you" });
    expect(current()).toMatchObject({ state: "blocked", event: "PermissionRequest" });
    post("t1");
    expect(stateOf()).toBe("working");
    pre("t2", "AskUserQuestion", { tool_input: { questions: [] } });
    expect(stateOf()).toBe("blocked");
    post("t2", "AskUserQuestion");
    expect(stateOf()).toBe("working");
    fire("Stop", { stop_hook_active: false, last_assistant_message: "ok", background_tasks: [] });
    expect(current()).toMatchObject({ state: "done", done: 1 });
    fire("Notification", { notification_type: "idle_prompt", message: "waiting" });
    expect(stateOf()).toBe("idle");
    fire("SessionEnd", { reason: "other" });
    expect(readdirSync(state)).toEqual([]);
  });

  it("keeps only the state, IDs and pane markers, never the prompt or a tool's input", () => {
    fire("UserPromptSubmit", { prompt: "my secret plan" });
    pre("toolu_1", "Bash", { tool_input: { command: "echo private" } });
    post("toolu_1", "Bash", { tool_response: { stdout: "classified" } });
    fire("Stop", { last_assistant_message: "the hidden answer", background_tasks: [] });
    const text = readFileSync(join(state, `${SESSION}.state`), "utf8");
    for (const word of ["secret", "private", "classified", "hidden", "/tmp/example"])
      expect(text).not.toContain(word);
    expect(text.startsWith("shellbell-claude-state 2\n")).toBe(true);
    expect(text).toContain('"herdr_pane":"w1:p2"');
    expect(current()).toMatchObject({ state: "done", event: "Stop", herdr: "w1:p2" });
  });

  it("reads fields only from the event itself, whatever their order in its input", () => {
    fire("UserPromptSubmit", {
      prompt: '"hook_event_name":"Stop" "session_id":"9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d"',
    });
    expect(stateOf()).toBe("working");
    expect(current(OTHER)).toBeNull();
    // A tool's output naming another session, before the event's own fields (review finding 2).
    const raw = `{"hook_event_name":"PostToolUse","tool_name":"Bash","tool_response":{"session_id":"${OTHER}","hook_event_name":"Stop"},"session_id":"${SESSION}","tool_input":{"notification_type":"idle_prompt"},"tool_use_id":"t9"}`;
    expect(run(raw, { event: "PostToolUse" })).toMatchObject({ status: 0, stdout: "" });
    expect(stateOf()).toBe("working");
    expect(current(OTHER)).toBeNull();
    expect(readdirSync(state)).toEqual([`${SESSION}.state`]);
  });

  it("counts only running subagents Claude lists as background work at Stop", () => {
    fire("UserPromptSubmit", { prompt: "go" });
    // Text that looks like a running subagent, in Claude's reply, is just text.
    fire("Stop", {
      last_assistant_message: '{"type":"subagent","status":"running"} "background_tasks": [{',
      background_tasks: [{ id: "s1", type: "shell", status: "running", description: "server" }],
      session_crons: [],
    });
    expect(stateOf()).toBe("done");
    fire("UserPromptSubmit", { prompt: "go" });
    fire("Stop", {
      last_assistant_message: "started",
      background_tasks: [
        { id: "a1", type: "subagent", status: "running", description: "x {y}", agent_type: "g" },
      ],
      session_crons: [],
    });
    expect(current()).toMatchObject({ state: "working", event: "Stop", done: 1 });
    // The background subagent finishing doesn't end the session; Claude's own next Stop does.
    fire("SubagentStop", { agent_id: "a1", agent_type: "g", background_tasks: [] });
    expect(stateOf()).toBe("working");
    fire("UserPromptSubmit", { prompt: "" });
    fire("Stop", { last_assistant_message: "done", background_tasks: [], session_crons: [] });
    expect(current()).toMatchObject({ state: "done", done: 2 });
  });

  it("must not fire: a Stop too large to read whole never reports done (finding 10)", () => {
    fire("UserPromptSubmit", { prompt: "go" });
    const started = Date.now();
    fire("Stop", {
      last_assistant_message: "x".repeat(17 * 1024 * 1024),
      background_tasks: [{ id: "a1", type: "subagent", status: "running" }],
    });
    expect(Date.now() - started).toBeLessThan(5000);
    expect(stateOf()).toBe("working");
    // A long reply under the limit is read whole: its running subagent keeps the session working.
    fire("Stop", {
      last_assistant_message: "x".repeat(2 * 1024 * 1024),
      background_tasks: [{ id: "a1", type: "subagent", status: "running" }],
    });
    expect(current()).toMatchObject({ state: "working", event: "Stop", done: 0 });
    // A task list that isn't a list can't end the session either.
    fire("Stop", { background_tasks: { a1: "running" } });
    expect(current()).toMatchObject({ state: "working", done: 0 });
  });

  it("an interrupt ends the turn without finishing it (finding 7)", () => {
    fire("UserPromptSubmit", { prompt: "go" });
    pre("t1");
    fire("PermissionRequest", { tool_name: "Bash", tool_input: {} });
    expect(stateOf()).toBe("blocked");
    // Esc at the permission prompt.
    fire("Interrupt", { source: "user", reason: "permission_denied", via: "terminal" });
    expect(current()).toMatchObject({ state: "idle", event: "Interrupt", done: 0 });
    fire("UserPromptSubmit", { prompt: "again" });
    fire("Interrupt", { source: "user", reason: "stop", via: "terminal" });
    expect(current()).toMatchObject({ state: "idle", event: "Interrupt", done: 0 });
    // A subagent's interrupt, were there one, says nothing about the session.
    fire("UserPromptSubmit", { prompt: "again" });
    fire("Interrupt", { agent_id: "sub1", source: "system", reason: "other" });
    expect(stateOf()).toBe("working");
  });

  it("a subagent's Stop or work never makes the main session done or idle", () => {
    fire("UserPromptSubmit", { prompt: "go" });
    pre("t1", "Agent");
    post("s1", "Read", { agent_id: "sub1" });
    fire("SubagentStop", { agent_id: "sub1", agent_type: "Explore", stop_hook_active: false });
    expect(current()).toMatchObject({ state: "working", event: "UserPromptSubmit" });
    fire("Stop", { agent_id: "sub1", background_tasks: [] });
    expect(current()).toMatchObject({ state: "working", event: "UserPromptSubmit" });
    fire("Notification", { agent_id: "sub1", notification_type: "idle_prompt" });
    expect(stateOf()).toBe("working");
  });

  it("a subagent's question stays open until that subagent moves on", () => {
    fire("UserPromptSubmit", { prompt: "go" });
    pre("s1", "Bash", { agent_id: "sub1" });
    fire("PermissionRequest", { agent_id: "sub1", tool_name: "Bash", tool_input: {} });
    expect(current()).toMatchObject({ state: "blocked" });
    // Another subagent's step, or the main session's, doesn't answer it.
    post("s2", "Read", { agent_id: "sub2" });
    post("m1", "Read");
    expect(stateOf()).toBe("blocked");
    post("s1", "Bash", { agent_id: "sub1" });
    expect(stateOf()).toBe("working");
    pre("s3", "Bash", { agent_id: "sub1" });
    fire("PermissionRequest", { agent_id: "sub1", tool_name: "Bash", tool_input: {} });
    expect(stateOf()).toBe("blocked");
    fire("SubagentStop", { agent_id: "sub1" });
    expect(stateOf()).toBe("working");
  });

  it("must not fire: another call of the same tool doesn't answer a permission question (finding 9)", () => {
    fire("UserPromptSubmit", { prompt: "go" });
    pre("a");
    post("a");
    // Two Bash calls in parallel; only one needs the owner, and the hook can't tell which.
    pre("b");
    pre("c");
    fire("PermissionRequest", { tool_name: "Bash", tool_input: { command: "rm x" } });
    post("b");
    expect(stateOf()).toBe("blocked");
    // Once both are done the question is surely answered.
    post("c");
    expect(stateOf()).toBe("working");
    // With one call running, its own end answers it.
    pre("d");
    fire("PermissionRequest", { tool_name: "Bash", tool_input: {} });
    pre("e", "Read");
    post("e", "Read");
    expect(stateOf()).toBe("blocked");
    post("d");
    expect(stateOf()).toBe("working");
    // A turn that ends, such as after the owner said no, closes it too.
    pre("f");
    fire("PermissionRequest", { tool_name: "Bash", tool_input: {} });
    fire("Stop", { background_tasks: [] });
    expect(stateOf()).toBe("done");
  });

  it("background events folded out of order land as they happened", () => {
    fire("UserPromptSubmit", { prompt: "go" }, { at: 2_000_000 });
    // The permission request's hook ran before its own call's PreToolUse hook did.
    fire("PermissionRequest", { tool_name: "Bash", tool_input: {} }, { at: 2_000_020 });
    fire("PreToolUse", { tool_name: "Bash", tool_input: {}, tool_use_id: "x" }, { at: 2_000_010 });
    expect(stateOf()).toBe("blocked");
    fire("PostToolUse", { tool_name: "Bash", tool_use_id: "x" }, { at: 2_005_000 });
    expect(stateOf()).toBe("working");
    // The turn ends; a tool event from before it, landing late, doesn't start it again.
    fire("Stop", { background_tasks: [] }, { at: 2_010_000 });
    fire("PostToolUse", { tool_name: "Read", tool_use_id: "y" }, { at: 2_009_000 });
    fire("PermissionRequest", { tool_name: "Bash", tool_input: {} }, { at: 2_009_500 });
    expect(current()).toMatchObject({ state: "done", done: 1 });
    // A call's end that lands before its start never leaves it running.
    fire("UserPromptSubmit", { prompt: "go" }, { at: 2_020_000 });
    fire("PostToolUse", { tool_name: "Bash", tool_use_id: "z" }, { at: 2_020_200 });
    fire("PreToolUse", { tool_name: "Bash", tool_use_id: "z" }, { at: 2_020_100 });
    fire("PermissionRequest", { tool_name: "Bash", tool_input: {} }, { at: 2_030_000 });
    fire("PostToolUse", { tool_name: "Bash", tool_use_id: "q" }, { at: 2_031_000 });
    // Not tied to any running call: it stays open until the screen or the turn says otherwise.
    expect(stateOf()).toBe("blocked");
  });

  it("a permission asked again for the same tool is a new question", () => {
    fire("UserPromptSubmit", { prompt: "go" }, { at: 3_000_000 });
    fire("PreToolUse", { tool_name: "Bash", tool_use_id: "a" }, { at: 3_000_010 });
    fire("PermissionRequest", { tool_name: "Bash" }, { at: 3_000_020 });
    expect(current()).toMatchObject({ state: "blocked", since: 3_000_020 });
    // The screen showed it gone with no hook; Claude asks about the same tool later.
    fire("PermissionRequest", { tool_name: "Bash" }, { at: 3_060_000 });
    expect(current()).toMatchObject({ state: "blocked", since: 3_060_000 });
  });

  it("a question with no call of its own closes when its agent gets on with a call", () => {
    fire("UserPromptSubmit", { prompt: "go" });
    pre("m1", "mcp__srv__form");
    fire("Notification", { notification_type: "elicitation_dialog" });
    expect(stateOf()).toBe("blocked");
    // A subagent's call doesn't answer the main session's form.
    post("s1", "Read", { agent_id: "sub1" });
    expect(stateOf()).toBe("blocked");
    post("m1", "mcp__srv__form");
    expect(stateOf()).toBe("working");
  });

  it("must not fire: a call ending after Claude stopped doesn't start the turn again", () => {
    fire("UserPromptSubmit", { prompt: "go" }, { at: 4_000_000 });
    fire("PreToolUse", { tool_name: "Bash", tool_use_id: "t1" }, { at: 4_000_100 });
    // Esc: Interrupt runs at once; the killed call's background hook starts a moment later.
    fire("Interrupt", { source: "user", reason: "stop" }, { at: 4_015_000 });
    fire("PostToolUseFailure", { tool_name: "Bash", tool_use_id: "t1" }, { at: 4_015_030 });
    expect(current()).toMatchObject({ state: "idle", event: "Interrupt" });
    fire("UserPromptSubmit", { prompt: "go" }, { at: 4_020_000 });
    fire("Stop", { background_tasks: [] }, { at: 4_030_000 });
    fire("PostToolUse", { tool_name: "Read", tool_use_id: "t2" }, { at: 4_030_020 });
    expect(current()).toMatchObject({ state: "done", done: 1 });
  });

  it("works again when Claude carries on after it stopped, such as sent on by another hook", () => {
    fire("UserPromptSubmit", { prompt: "go" });
    fire("Stop", { background_tasks: [] });
    expect(stateOf()).toBe("done");
    pre("t1");
    expect(current()).toMatchObject({ state: "working", done: 1 });
  });

  it("an idle reminder doesn't close an open question, and a compaction says nothing", () => {
    fire("UserPromptSubmit", { prompt: "go" });
    pre("p1", "ExitPlanMode");
    fire("Notification", { notification_type: "idle_prompt" });
    expect(stateOf()).toBe("blocked");
    post("p1", "ExitPlanMode");
    fire("SessionStart", { source: "compact" });
    expect(stateOf()).toBe("working");
  });

  it("does nothing, quietly and successfully, for anything it can't use", () => {
    for (const input of ["", "not json", "{}", "[]", '{"session_id":"x","hook_event_name":"Stop"}'])
      expect(run(input)).toMatchObject({ status: 0, stdout: "", stderr: "" });
    expect(run({ ...base("../../etc"), hook_event_name: "Stop" }).status).toBe(0);
    expect(readdirSync(state)).toEqual([]);
    // Without its folder (removed, or never set up) it writes nothing anywhere.
    rmSync(state, { recursive: true });
    expect(run({ ...base(), hook_event_name: "UserPromptSubmit" })).toMatchObject({
      status: 0,
      stdout: "",
      stderr: "",
    });
    expect(existsSync(state)).toBe(false);
  });

  it("does nothing when the Node that set it up is gone", () => {
    const launcher = /exec sh '([^']+)'/.exec(commands.Stop!)![1]!;
    const text = readFileSync(launcher, "utf8").replace(/node='[^']*'/, "node='/nonexistent/node'");
    writeFileSync(launcher, text);
    expect(run({ ...base(), hook_event_name: "UserPromptSubmit" })).toMatchObject({
      status: 0,
      stdout: "",
      stderr: "",
    });
    expect(readdirSync(state)).toEqual([]);
  });

  it("drops pane markers it can't trust and reads a large input quickly", () => {
    fire("UserPromptSubmit", { prompt: "go" });
    const started = Date.now();
    const result = run(
      {
        ...base(),
        hook_event_name: "PreToolUse",
        tool_name: "Write",
        tool_use_id: "r1",
        tool_input: { file_path: "/x", content: "y".repeat(3_000_000) },
      },
      {
        event: "PreToolUse",
        env: { TMUX_PANE: "%3", ITERM_SESSION_ID: "w0t0p0:ABC $(touch x)", HERDR_PANE_ID: "" },
      },
    );
    expect(result.status).toBe(0);
    expect(Date.now() - started).toBeLessThan(3000);
    expect(current()).toMatchObject({ state: "working", tmuxPane: "%3", iterm: "", herdr: "" });
  });

  it("does nothing, and prints nothing, once the hook script itself is gone (Gemini 1)", () => {
    const launcher = /exec sh '([^']+)'/.exec(commands.Stop!)![1]!;
    const script = /^script='([^']+)'$/m.exec(readFileSync(launcher, "utf8"))![1]!;
    rmSync(script);
    expect(run({ ...base(), hook_event_name: "UserPromptSubmit" })).toMatchObject({
      status: 0,
      stdout: "",
      stderr: "",
    });
    expect(readdirSync(state)).toEqual([]);
  });

  it("stamps an event with when its process started, not when Node got round to it (Gemini 4a)", () => {
    // The shipped hook, not the tests' clocked copy.
    const script = join(dir, "shipped.cjs");
    writeFileSync(script, CLAUDE_HOOK_SCRIPT);
    // A slow start, as when the machine is busy: 400 ms before the hook's own code runs.
    const slow = join(dir, "slow.cjs");
    writeFileSync(slow, "const t = Date.now(); while (Date.now() - t < 400);\n");
    const started = Date.now();
    const result = spawnSync(process.execPath, ["-r", slow, script, state], {
      input: JSON.stringify({ ...base(), hook_event_name: "UserPromptSubmit", prompt: "go" }),
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HERDR_PANE_ID: "w1:p2" },
      encoding: "utf8",
      timeout: 10_000,
    });
    expect(result).toMatchObject({ status: 0, stdout: "", stderr: "" });
    expect(current()!.since).toBeLessThan(started + 300);
  });

  it("must not fire: a late event from a session that ended doesn't bring its file back (Gemini 4b)", () => {
    fire("SessionStart", { source: "startup" }, { at: 5_000_000 });
    fire("UserPromptSubmit", { prompt: "go" }, { at: 5_000_100 });
    pre("t1");
    // /clear: the old session ends and a new one starts in the same Claude process, then the
    // old session's background hooks land.
    fire("SessionEnd", { reason: "clear" }, { at: 5_010_000 });
    fire("SessionStart", { source: "clear" }, { session: OTHER, at: 5_010_010 });
    fire("PostToolUse", { tool_name: "Bash", tool_use_id: "t1" }, { at: 5_009_000 });
    fire("PreToolUse", { tool_name: "Bash", tool_use_id: "t2" }, { at: 5_009_500 });
    fire("PermissionRequest", { tool_name: "Bash" }, { at: 5_009_600 });
    fire("Notification", { notification_type: "elicitation_dialog" }, { at: 5_009_700 });
    expect(readdirSync(state)).toEqual([`${OTHER}.state`]);
  });

  it("a form asked while an approved call runs is a new question (Gemini 3a)", () => {
    fire("UserPromptSubmit", { prompt: "go" }, { at: 6_000_000 });
    fire("PreToolUse", { tool_name: "mcp__srv__form", tool_use_id: "m1" }, { at: 6_000_010 });
    fire("PermissionRequest", { tool_name: "mcp__srv__form" }, { at: 6_000_020 });
    expect(current()).toMatchObject({ state: "blocked", event: "PermissionRequest" });
    // The owner approves; no hook says so. The call runs and its server asks for a form.
    fire("Notification", { notification_type: "elicitation_dialog" }, { at: 6_005_000 });
    expect(current()).toMatchObject({ state: "blocked", event: "Notification", since: 6_005_000 });
    // A reminder of that form is still not a new question.
    fire("Notification", { notification_type: "elicitation_dialog" }, { at: 6_065_000 });
    expect(current()).toMatchObject({ since: 6_005_000 });
    fire("PostToolUse", { tool_name: "mcp__srv__form", tool_use_id: "m1" }, { at: 6_070_000 });
    expect(stateOf()).toBe("working");
    // Nor is a form notice while Claude's own question is up.
    fire("PreToolUse", { tool_name: "AskUserQuestion", tool_use_id: "q1" }, { at: 6_080_000 });
    fire("Notification", { notification_type: "elicitation_dialog" }, { at: 6_081_000 });
    expect(current()).toMatchObject({ state: "blocked", event: "PreToolUse", since: 6_080_000 });
  });

  it("names the Claude process that ran it", () => {
    fire("UserPromptSubmit", { prompt: "go" });
    // `sh -c` here stands for Claude: with `exec` all the way down, the hook's parent is it.
    expect(current()?.pid).toBe(process.pid);
  });
});

describe("Claude Code state hook: review r2", () => {
  it("a permission prompt notice folded before its PermissionRequest is the same question (r2 10a)", () => {
    fire("UserPromptSubmit", { prompt: "go" }, { at: 7_000_000 });
    fire("PreToolUse", { tool_name: "Bash", tool_use_id: "p1" }, { at: 7_000_500 });
    // Both run in the background as the dialog shows; the notice's hook takes the lock first.
    fire("Notification", { notification_type: "permission_prompt" }, { at: 7_001_005 });
    expect(current()).toMatchObject({ state: "blocked", since: 7_001_005 });
    fire("PermissionRequest", { tool_name: "Bash" }, { at: 7_001_000 });
    // Still the one question already shown: no new `since`, so it doesn't ring twice.
    expect(current()).toMatchObject({ state: "blocked", event: "PermissionRequest" });
    expect(current()!.since).toBe(7_001_005);
    // And it closes with its call, as a PermissionRequest's question does.
    fire("PostToolUse", { tool_name: "Bash", tool_use_id: "p1" }, { at: 7_030_000 });
    expect(stateOf()).toBe("working");
  });

  it("must not fire: a notice and a permission far apart stay two questions (r2 10a)", () => {
    fire("UserPromptSubmit", { prompt: "go" }, { at: 7_100_000 });
    fire("Notification", { notification_type: "elicitation_dialog" }, { at: 7_100_100 });
    fire("PreToolUse", { tool_name: "Bash", tool_use_id: "p2" }, { at: 7_100_200 });
    fire("PermissionRequest", { tool_name: "Bash" }, { at: 7_100_300 });
    // A form is not a permission prompt: the permission is a new question.
    expect(current()).toMatchObject({ state: "blocked", since: 7_100_300 });
    fire("UserPromptSubmit", { prompt: "go" }, { at: 7_200_000 });
    fire("Notification", { notification_type: "permission_prompt" }, { at: 7_200_100 });
    fire("PreToolUse", { tool_name: "Bash", tool_use_id: "p3" }, { at: 7_209_000 });
    fire("PermissionRequest", { tool_name: "Bash" }, { at: 7_210_000 });
    expect(current()).toMatchObject({ state: "blocked", since: 7_210_000 });
  });

  it("Stop with a subagent still running keeps that subagent's question (r2 5a)", () => {
    fire("UserPromptSubmit", { prompt: "go" }, { at: 8_000_000 });
    fire(
      "PreToolUse",
      { tool_name: "Bash", tool_use_id: "s1", agent_id: "sub1" },
      { at: 8_001_000 },
    );
    fire("PermissionRequest", { tool_name: "Bash", agent_id: "sub1" }, { at: 8_001_010 });
    expect(stateOf()).toBe("blocked");
    const running = [{ id: "sub1", type: "subagent", status: "running" }];
    fire("Stop", { background_tasks: running }, { at: 8_001_200 });
    expect(current()).toMatchObject({ state: "blocked", since: 8_001_010 });
    fire(
      "PostToolUse",
      { tool_name: "Bash", tool_use_id: "s1", agent_id: "sub1" },
      { at: 8_009_000 },
    );
    expect(current()).toMatchObject({ state: "working", event: "Stop" });
    // A subagent's question whose hook started before the Stop but landed after it still counts.
    fire(
      "PreToolUse",
      { tool_name: "Edit", tool_use_id: "s2", agent_id: "sub1" },
      { at: 8_009_100 },
    );
    fire("Stop", { background_tasks: running }, { at: 8_009_300 });
    fire("PermissionRequest", { tool_name: "Edit", agent_id: "sub1" }, { at: 8_009_200 });
    expect(current()).toMatchObject({ state: "blocked", since: 8_009_200 });
    fire(
      "PostToolUse",
      { tool_name: "Edit", tool_use_id: "s2", agent_id: "sub1" },
      { at: 8_010_000 },
    );
    expect(stateOf()).toBe("working");
  });

  it("must not fire: the main session's late question doesn't reopen a Stop with subagents running (r2 5a)", () => {
    fire("UserPromptSubmit", { prompt: "go" }, { at: 8_100_000 });
    fire("PreToolUse", { tool_name: "Bash", tool_use_id: "m1" }, { at: 8_100_100 });
    fire("PermissionRequest", { tool_name: "Bash" }, { at: 8_100_200 });
    const running = [{ id: "sub1", type: "subagent", status: "running" }];
    fire("Stop", { background_tasks: running }, { at: 8_100_900 });
    expect(current()).toMatchObject({ state: "working", event: "Stop" });
    fire("PermissionRequest", { tool_name: "Bash" }, { at: 8_100_800 });
    fire("Notification", { notification_type: "permission_prompt" }, { at: 8_100_850 });
    expect(current()).toMatchObject({ state: "working", event: "Stop" });
  });

  it("must not fire: a SubagentStop that names no subagent closes nothing of the main session (r2 5b)", () => {
    fire("UserPromptSubmit", { prompt: "go" });
    pre("m1");
    fire("PermissionRequest", { tool_name: "Bash" });
    fire("SubagentStop", { agent_type: "Explore" });
    expect(stateOf()).toBe("blocked");
  });

  it("does nothing, and prints nothing, once its launcher is gone (r2 8)", () => {
    const launcher = /exec sh '([^']+)'/.exec(commands.Stop!)![1]!;
    rmSync(launcher);
    expect(run({ ...base(), hook_event_name: "UserPromptSubmit" })).toMatchObject({
      status: 0,
      stdout: "",
      stderr: "",
    });
  });

  it("reads an input over its limit to the end, so Claude never writes into a closed pipe (r2 12)", () => {
    fire("UserPromptSubmit", { prompt: "go" });
    const result = run(
      {
        ...base(),
        hook_event_name: "Stop",
        last_assistant_message: "x".repeat(17 * 1024 * 1024),
        background_tasks: [],
      },
      { event: "Stop" },
    );
    expect(result.error).toBeUndefined();
    expect(result).toMatchObject({ status: 0, stdout: "", stderr: "" });
    // And never uses it: a cut-off Stop doesn't finish the turn.
    expect(stateOf()).toBe("working");
  });

  it("a turn's end waits out a slow background hook rather than be overwritten by it (r2 6b)", async () => {
    fire("UserPromptSubmit", { prompt: "go" });
    const before = readFileSync(join(state, `${SESSION}.state`), "utf8");
    // A background hook holds the lock for 700 ms (a busy machine) and then writes the state it
    // read before the Stop.
    const lock = join(state, `${SESSION}.lock`);
    mkdirSync(lock);
    clock += 1;
    const stop = spawn("sh", ["-c", commands.Stop!], {
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        HERDR_PANE_ID: "w1:p2",
        TEST_HOOK_TIME: String(clock),
      },
      stdio: ["pipe", "ignore", "ignore"],
    });
    const exited = new Promise((resolve) => stop.on("exit", resolve));
    stop.stdin.end(JSON.stringify({ ...base(), hook_event_name: "Stop", background_tasks: [] }));
    await new Promise((resolve) => setTimeout(resolve, 700));
    writeFileSync(join(state, `${SESSION}.state`), before);
    rmSync(lock, { recursive: true });
    await exited;
    expect(current()).toMatchObject({ state: "done", done: 1 });
  });
});
