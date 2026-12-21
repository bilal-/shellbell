import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { claudeHookScript } from "../src/claude-hook.js";
import { parseClaudeHookRecord } from "../src/claude-hook-state.js";

/**
 * Shellbell's Claude Code hook, run as Claude Code runs it: the event's JSON on stdin. Inputs are
 * synthetic, shaped after Claude Code 2.1.353's own (checked with a throwaway logging run).
 */
const SESSION = "0b6f1c2e-3d4a-4b5c-8d9e-0f1a2b3c4d5e";
const OTHER = "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d";
let dir: string;
let state: string;
let script: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "sb-claude-hook-"));
  state = join(dir, "claude-state");
  mkdirSync(state, { mode: 0o700 });
  script = join(dir, "hook.sh");
  writeFileSync(script, claudeHookScript(state), { mode: 0o700 });
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const base = (session = SESSION) => ({
  session_id: session,
  transcript_path: `/tmp/projects/example/${session}.jsonl`,
  cwd: "/tmp/example",
  permission_mode: "default",
});

function run(input: unknown, env: Record<string, string> = {}) {
  const result = spawnSync("sh", [script], {
    input: typeof input === "string" ? input : JSON.stringify(input),
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HERDR_PANE_ID: "w1:p2", ...env },
    encoding: "utf8",
    timeout: 5000,
  });
  return result;
}
function fire(event: string, extra: Record<string, unknown> = {}, session = SESSION) {
  const result = run({ ...base(session), hook_event_name: event, ...extra });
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

describe("Claude Code state hook", () => {
  it("maps a whole turn: prompt, tools, a question, its answer and the end", () => {
    fire("SessionStart", { source: "startup" });
    expect(stateOf()).toBe("idle");
    fire("UserPromptSubmit", { prompt: "do things" });
    expect(stateOf()).toBe("working");
    fire("PreToolUse", { tool_name: "Bash", tool_input: { command: "ls" }, tool_use_id: "t1" });
    expect(stateOf()).toBe("working");
    fire("PermissionRequest", { tool_name: "Bash", tool_input: { command: "rm x" } });
    expect(current()).toMatchObject({ state: "blocked", event: "PermissionRequest" });
    // A reminder about the same question is not a new one.
    fire("Notification", { notification_type: "permission_prompt", message: "needs you" });
    expect(current()).toMatchObject({ state: "blocked", event: "PermissionRequest" });
    fire("PostToolUse", { tool_name: "Bash", tool_input: {}, tool_response: { stdout: "" } });
    expect(stateOf()).toBe("working");
    fire("PreToolUse", { tool_name: "AskUserQuestion", tool_input: { questions: [] } });
    expect(stateOf()).toBe("blocked");
    fire("PostToolUse", { tool_name: "AskUserQuestion", tool_input: {}, tool_response: {} });
    expect(stateOf()).toBe("working");
    fire("Stop", { stop_hook_active: false, last_assistant_message: "ok", background_tasks: [] });
    expect(stateOf()).toBe("done");
    fire("Notification", { notification_type: "idle_prompt", message: "waiting" });
    expect(stateOf()).toBe("idle");
    fire("SessionEnd", { reason: "other" });
    expect(readdirSync(state)).toEqual([]);
  });

  it("keeps only the state and pane markers, never the prompt or a tool's input", () => {
    fire("UserPromptSubmit", { prompt: "my secret plan" });
    fire("PreToolUse", { tool_name: "Bash", tool_input: { command: "echo private" } });
    const text = readFileSync(join(state, `${SESSION}.state`), "utf8");
    expect(text).not.toContain("secret");
    expect(text).not.toContain("private");
    expect(text).toMatch(
      /^shellbell-claude-state 1\nstate=working\nevent=PreToolUse\nby=-\ntool=-\npid=\d+\n/,
    );
    expect(text).toContain("herdr_pane=w1:p2\n");
  });

  it("reads fields only from the event itself, not from text or tool input inside it", () => {
    fire("UserPromptSubmit", {
      prompt: '"hook_event_name":"Stop" "session_id":"9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d"',
    });
    expect(stateOf()).toBe("working");
    expect(current(OTHER)).toBeNull();
    // Keys inside a tool's input are real JSON keys: they come after `tool_input` and are skipped.
    fire("PostToolUse", {
      tool_name: "Bash",
      tool_input: { hook_event_name: "Stop", notification_type: "idle_prompt" },
      tool_response: { session_id: OTHER },
    });
    expect(stateOf()).toBe("working");
    expect(current(OTHER)).toBeNull();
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
    expect(current()).toMatchObject({ state: "working", event: "Stop" });
    // The background subagent finishing doesn't end the session; Claude's own next Stop does.
    fire("SubagentStop", { agent_id: "a1", agent_type: "g", background_tasks: [] });
    expect(stateOf()).toBe("working");
    fire("UserPromptSubmit", { prompt: "" });
    fire("Stop", { last_assistant_message: "done", background_tasks: [], session_crons: [] });
    expect(stateOf()).toBe("done");
  });

  it("a subagent's Stop or work never makes the main session done or idle", () => {
    fire("UserPromptSubmit", { prompt: "go" });
    fire("PreToolUse", { tool_name: "Agent", tool_input: {} });
    fire("PostToolUse", { agent_id: "sub1", tool_name: "Read", tool_input: {} });
    fire("SubagentStop", { agent_id: "sub1", agent_type: "Explore", stop_hook_active: false });
    expect(current()).toMatchObject({ state: "working", event: "PreToolUse" });
    fire("Stop", { agent_id: "sub1", background_tasks: [] });
    expect(current()).toMatchObject({ state: "working", event: "PreToolUse" });
    fire("Notification", { agent_id: "sub1", notification_type: "idle_prompt" });
    expect(stateOf()).toBe("working");
  });

  it("a subagent's question stays open until that subagent moves on", () => {
    fire("UserPromptSubmit", { prompt: "go" });
    fire("PermissionRequest", { agent_id: "sub1", tool_name: "Bash", tool_input: {} });
    expect(current()).toMatchObject({ state: "blocked" });
    // Another subagent's step, or the main session's, doesn't answer it.
    fire("PostToolUse", { agent_id: "sub2", tool_name: "Read", tool_input: {} });
    fire("PostToolUse", { tool_name: "Read", tool_input: {} });
    expect(stateOf()).toBe("blocked");
    fire("PostToolUse", { agent_id: "sub1", tool_name: "Bash", tool_input: {} });
    expect(stateOf()).toBe("working");
    fire("PermissionRequest", { agent_id: "sub1", tool_name: "Bash", tool_input: {} });
    fire("SubagentStop", { agent_id: "sub1" });
    expect(stateOf()).toBe("working");
  });

  it("a tool running beside a permission question doesn't answer it", () => {
    fire("UserPromptSubmit", { prompt: "go" });
    fire("PermissionRequest", { tool_name: "Bash", tool_input: { command: "rm x" } });
    expect(current()).toMatchObject({ state: "blocked" });
    fire("PreToolUse", { tool_name: "Read", tool_input: {} });
    fire("PostToolUse", { tool_name: "Read", tool_input: {}, tool_response: {} });
    expect(stateOf()).toBe("blocked");
    fire("PostToolUse", { tool_name: "Bash", tool_input: {}, tool_response: {} });
    expect(stateOf()).toBe("working");
    // A turn that ends, such as after the owner said no, closes it too.
    fire("PermissionRequest", { tool_name: "Bash", tool_input: {} });
    fire("Stop", { background_tasks: [] });
    expect(stateOf()).toBe("done");
  });

  it("an idle reminder doesn't close an open question, and a compaction says nothing", () => {
    fire("PreToolUse", { tool_name: "ExitPlanMode", tool_input: {} });
    fire("Notification", { notification_type: "idle_prompt" });
    expect(stateOf()).toBe("blocked");
    fire("PostToolUse", { tool_name: "ExitPlanMode", tool_input: {} });
    fire("SessionStart", { source: "compact" });
    expect(stateOf()).toBe("working");
  });

  it("does nothing, quietly and successfully, for anything it can't use", () => {
    for (const input of ["", "not json", "{}", '{"session_id":"x","hook_event_name":"Stop"}'])
      expect(run(input)).toMatchObject({ status: 0, stdout: "", stderr: "" });
    expect(run({ ...base("../../etc"), hook_event_name: "Stop" }).status).toBe(0);
    expect(readdirSync(state)).toEqual([]);
    // Without its folder (removed, or never set up) it writes nothing anywhere.
    rmSync(state, { recursive: true });
    expect(run({ ...base(), hook_event_name: "UserPromptSubmit" })).toMatchObject({ status: 0 });
    expect(readdirSync(dir)).toEqual(["hook.sh"]);
  });

  it("drops pane markers it can't trust and reads a large input quickly", () => {
    const big = { ...base(), hook_event_name: "PostToolUse", tool_name: "Read" };
    const started = Date.now();
    const result = run(
      { ...big, tool_input: { file_path: "/x" }, tool_response: "y".repeat(3_000_000) },
      { TMUX_PANE: "%3", ITERM_SESSION_ID: "w0t0p0:ABC $(touch x)", HERDR_PANE_ID: "" },
    );
    expect(result.status).toBe(0);
    expect(Date.now() - started).toBeLessThan(3000);
    expect(current()).toMatchObject({ state: "working", tmuxPane: "%3", iterm: "", herdr: "" });
  });
});
