import { join } from "node:path";

/**
 * Shellbell's Claude Code state hook. Claude Code runs it on the events below, and it keeps one
 * small file per session saying what Claude is doing now: working, asking the owner something,
 * or done. The service reads those files (`claude-hook-state.ts`), so a phone hears that Claude
 * asks something, or has finished, from Claude itself rather than from reading its screen.
 */
export const CLAUDE_HOOK_FORMAT = "shellbell-claude-state 2";

/**
 * The events the hook is added to. Checked against Claude Code 2.1.353 with throwaway runs
 * logging each event's top-level keys: every event carries `session_id` and `hook_event_name`,
 * tool events a `tool_use_id` (PermissionRequest has none), a subagent's events the main
 * session's ID with its own `agent_id`, and Esc or a stop request runs `Interrupt` instead of
 * `Stop`.
 */
export const CLAUDE_HOOK_EVENTS = [
  "SessionStart",
  "UserPromptSubmit",
  "PreToolUse",
  "PermissionRequest",
  "PermissionDenied",
  "PostToolUse",
  "PostToolUseFailure",
  "Notification",
  "SubagentStop",
  "Stop",
  "StopFailure",
  "Interrupt",
  "SessionEnd",
] as const;
export type ClaudeHookEvent = (typeof CLAUDE_HOOK_EVENTS)[number];

/**
 * The events Claude Code runs the hook for in the background (`async`), so it never waits on
 * it: they come with every tool call. The rest start, end or stop a turn; they run while Claude
 * waits, which keeps them in order with each other and with the tool events around them.
 */
export const CLAUDE_HOOK_BACKGROUND_EVENTS: ReadonlySet<ClaudeHookEvent> = new Set([
  "PreToolUse",
  "PermissionRequest",
  "PermissionDenied",
  "PostToolUse",
  "PostToolUseFailure",
  "Notification",
  "SubagentStop",
]);

/** Where the hook keeps its files, in Shellbell's helper folder. */
export function claudeStateDir(helperDir: string): string {
  return join(helperDir, "claude-state");
}

const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

/**
 * The small shell script Claude Code's settings name. It runs the hook with the Node that set it
 * up (`exec`, so the hook's parent is Claude itself) and does nothing when that Node or the state
 * folder is gone, such as after the app moved: Claude must never see a failing hook.
 */
export function claudeHookLauncher(node: string, script: string, stateDir: string): string {
  return hookLauncher(
    "Tells Shellbell when Claude Code works, asks you something or finishes,\n# so your phone knows at once. Remove it with: shellbell agents remove claude",
    node,
    script,
    stateDir,
  );
}

/**
 * The launcher for any agent's state hook (`about` says what it does, as `#` comment lines): it
 * runs the hook with the given Node, its parent still the agent, and quietly does nothing once
 * that Node, the hook script or the state folder is gone. Nothing it runs can print: a hook's
 * output can reach the agent.
 */
export function hookLauncher(
  about: string,
  node: string,
  script: string,
  stateDir: string,
): string {
  return `#!/bin/sh
# Installed by Shellbell. ${about}
node=${quote(node)}
dir=${quote(stateDir)}
script=${quote(script)}
[ -x "$node" ] && [ -f "$script" ] && [ -d "$dir" ] || exit 0
NODE_OPTIONS= NODE_PATH= exec "$node" "$script" "$dir" >/dev/null 2>&1
`;
}

/**
 * The hook, a self-contained CommonJS script run by Node. It must never slow Claude down or stop
 * it: most events run it in the background, it prints nothing (a hook's output can become context
 * for the model), and it always exits successfully.
 *
 * It parses its whole input as JSON and reads only top-level fields, never what a prompt, a tool's
 * input or output, or Claude's reply holds. Input over 16 MiB is read to its end but not used,
 * so a cut-off `Stop` can never pass for a finished turn. It keeps the state, the event's name, the Claude
 * process (its parent), the pane markers from its environment, tool names, and the opaque IDs of
 * the tool calls still running, so a question closes only with the call that asked it.
 *
 * Background events can run out of order, so each is folded in under a lock by the time its
 * process started: an event older than the last start, end or stop of a turn can't undo it.
 * Each finished turn also counts up `done`, so a reader that only sees the next turn's `working`
 * still knows a turn finished in between.
 */
export const CLAUDE_HOOK_SCRIPT = String.raw`"use strict";
// Installed by Shellbell. Tells Shellbell when Claude Code works, asks you something or finishes.
// Remove it with: shellbell agents remove claude
// When this process started, not when Node got round to running this: a background hook that
// started before a turn ended can't land after it.
// Nothing from the environment: a variable a project sets could push every later event out.
const time = Math.floor(performance.timeOrigin) || Date.now();
const fs = require("node:fs");
const path = require("node:path");
const FORMAT = "shellbell-claude-state 2";
const CAP = 16 * 1024 * 1024;
const SESSION = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const NAME = /^[A-Za-z0-9_.:-]{1,128}$/;
const QUESTION_TOOLS = ["AskUserQuestion", "ExitPlanMode"];
const SYNC = ["SessionStart", "UserPromptSubmit", "Stop", "StopFailure", "Interrupt", "SessionEnd"];
const CALLS = 32;
const ENDED = 32;
const ASKS = 8;
/** A permission question with no running call to tie it to takes one that starts this close. */
const ATTACH_MS = 2000;
const dir = process.argv[2];

const quit = () => process.exit(0);
process.on("uncaughtException", quit);
process.on("unhandledRejection", quit);

const chunks = [];
let size = 0;
let finished = false;
function finish(complete) {
  if (finished) return;
  finished = true;
  try {
    if (complete) run(Buffer.concat(chunks).toString("utf8"));
  } catch {
    // Never fail Claude's hook.
  }
  quit();
}
if (typeof dir !== "string" || !path.isAbsolute(dir)) quit();
// Input over the cap is still read to its end, and dropped, so Claude never writes into a pipe
// the hook closed.
process.stdin.on("data", (chunk) => {
  size += chunk.length;
  if (size > CAP) chunks.length = 0;
  else chunks.push(chunk);
});
process.stdin.on("end", () => finish(size <= CAP));
process.stdin.on("error", () => finish(false));

function name(value) {
  return typeof value === "string" && NAME.test(value) ? value : null;
}
function marker(value) {
  return typeof value === "string" && /^[A-Za-z0-9_.:\/%,@=+-]{0,512}$/.test(value) ? value : "";
}

function run(text) {
  const input = JSON.parse(text);
  if (!input || typeof input !== "object" || Array.isArray(input)) return;
  const event = name(input.hook_event_name);
  const session = typeof input.session_id === "string" ? input.session_id.toLowerCase() : "";
  // Claude already gone, so the hook was handed to init: there is no Claude process to name.
  if (!event || !SESSION.test(session) || process.ppid <= 1) return;
  const e = {
    event,
    time,
    agent: name(input.agent_id),
    tool: name(input.tool_name),
    id: name(input.tool_use_id),
    kind: name(input.notification_type),
    source: name(input.source),
    running: event === "Stop" ? running(input.background_tasks) : false,
  };
  const file = path.join(dir, session + ".state");
  // Claude waits on a turn's events, for at most 5 s; a write made without the lock can be
  // overwritten by the holder's, so even they wait a while.
  const unlock = lock(path.join(dir, session + ".lock"), 2000);
  try {
    if (event === "SessionEnd") {
      try {
        fs.unlinkSync(file);
      } catch {}
      return;
    }
    // A background event never starts a session's file: one landing after its session ended,
    // such as at /clear, would bring the old session back over the new one.
    if (!SYNC.includes(event) && !fs.existsSync(file)) return;
    const state = read(file);
    if (!fold(state, e)) return;
    write(file, state);
  } finally {
    unlock();
  }
}

/**
 * Whether Claude left work running that will wake it again: a subagent still running. A task
 * list that isn't the list Claude documents counts as running, so it can't end the session.
 */
function running(tasks) {
  if (tasks === undefined) return false;
  if (!Array.isArray(tasks)) return true;
  return tasks.some(
    (task) =>
      !task ||
      typeof task !== "object" ||
      (task.type === "subagent" && (typeof task.status !== "string" || task.status === "running")),
  );
}

function lock(where, waitMs) {
  const until = Date.now() + waitMs;
  const nap = new Int32Array(new SharedArrayBuffer(4));
  for (;;) {
    try {
      fs.mkdirSync(where, { mode: 0o700 });
      return () => {
        try {
          fs.rmdirSync(where);
        } catch {}
      };
    } catch (error) {
      if (!error || error.code !== "EEXIST") return () => {};
    }
    try {
      // A lock left by a hook that was killed.
      if (Date.now() - fs.statSync(where).mtimeMs > 5000) fs.rmdirSync(where);
    } catch {}
    // Out of time: write anyway rather than lose the event.
    if (Date.now() >= until) return () => {};
    Atomics.wait(nap, 0, 0, 5);
  }
}

function fresh() {
  return {
    turn: { state: "idle", event: "-", at: 0 },
    closed: 0,
    stopped: 0,
    done: 0,
    asks: [],
    calls: [],
    ended: [],
  };
}

function read(file) {
  try {
    const text = fs.readFileSync(file, "utf8");
    const newline = text.indexOf("\n");
    if (text.slice(0, newline) !== FORMAT) return fresh();
    const saved = JSON.parse(text.slice(newline + 1));
    const state = fresh();
    if (saved.turn && typeof saved.turn.at === "number") state.turn = saved.turn;
    if (typeof saved.closed === "number") state.closed = saved.closed;
    if (typeof saved.stopped === "number") state.stopped = saved.stopped;
    if (typeof saved.done === "number") state.done = saved.done;
    for (const key of ["asks", "calls", "ended"])
      if (Array.isArray(saved[key])) state[key] = saved[key];
    return state;
  } catch {
    return fresh();
  }
}

function setTurn(state, value, e) {
  if (e.time < state.turn.at) return false;
  state.turn = { state: value, event: e.event, at: e.time };
  return true;
}

/**
 * Whether an event comes from before the turn it would change ended: the last start, end or stop
 * of a turn, or, for the main session, the last Stop that left subagents running.
 */
function stale(state, e) {
  return e.time < state.closed || (e.agent === null && e.time < state.stopped);
}

/** Ends the questions and calls of a turn that started, stopped or ended. */
function close(state, e) {
  state.closed = Math.max(state.closed, e.time);
  state.asks = [];
  state.calls = [];
}

/** A tool call that has run, or never will: a question waiting only on it is answered. */
function end(state, e) {
  // A question with no call of its own, such as an MCP form: the agent getting on with a call
  // after it was asked means it was answered.
  state.asks = state.asks.filter(
    (ask) => !(ask.tool === null && ask.by === e.agent && e.time > ask.at),
  );
  if (!e.id) return;
  state.calls = state.calls.filter((call) => call.id !== e.id);
  if (!state.ended.includes(e.id)) state.ended = [...state.ended, e.id].slice(-ENDED);
  state.asks = state.asks.filter((ask) => {
    if (!ask.ids.includes(e.id)) return true;
    ask.ids = ask.ids.filter((id) => id !== e.id);
    return ask.ids.length > 0;
  });
}

/** Folds one event into the session's state; false when it changes nothing to write. */
function fold(state, e) {
  const main = e.agent === null;
  switch (e.event) {
    case "SessionStart":
      // A compaction goes on with the same turn.
      if (e.source === "compact" || !setTurn(state, "idle", e)) return false;
      close(state, e);
      return true;
    case "UserPromptSubmit":
      if (!setTurn(state, "working", e)) return false;
      state.closed = Math.max(state.closed, e.time);
      state.asks = [];
      return true;
    case "Stop":
    case "StopFailure": {
      // A subagent's Stop says nothing about the session's turn.
      if (!main) return false;
      const value = e.running ? "working" : "done";
      if (!setTurn(state, value, e)) return false;
      if (e.running) {
        // Subagents still running in the background go on asking: only the main session's
        // questions and calls end here.
        state.stopped = Math.max(state.stopped, e.time);
        state.asks = state.asks.filter((open) => open.by !== null);
        state.calls = state.calls.filter((call) => call.agent !== null);
        return true;
      }
      close(state, e);
      state.done++;
      return true;
    }
    case "Interrupt":
      // The owner stopped the turn: it is over, but it didn't finish.
      if (!main || !setTurn(state, "idle", e)) return false;
      close(state, e);
      return true;
    case "PreToolUse": {
      if (stale(state, e) || !e.id || state.ended.includes(e.id)) return false;
      if (!state.calls.some((call) => call.id === e.id))
        state.calls = [...state.calls, { id: e.id, agent: e.agent, tool: e.tool }].slice(-CALLS);
      if (e.tool && QUESTION_TOOLS.includes(e.tool))
        ask(state, { at: e.time, by: e.agent, tool: e.tool, event: e.event, ids: [e.id] });
      else
        for (const open of state.asks)
          if (
            open.event === "PermissionRequest" &&
            open.by === e.agent &&
            open.tool === e.tool &&
            Math.abs(e.time - open.at) <= ATTACH_MS &&
            !open.ids.includes(e.id) &&
            open.ids.length < CALLS
          )
            open.ids.push(e.id);
      continueTurn(state, e);
      return true;
    }
    case "PermissionRequest": {
      if (stale(state, e)) return false;
      const ids = state.calls
        .filter((call) => call.agent === e.agent && call.tool === e.tool)
        .map((call) => call.id);
      const same = state.asks.find(
        (open) => open.event === e.event && open.by === e.agent && open.tool === e.tool,
      );
      if (!same) {
        // Its dialog's permission_prompt notice, folded first: the same question, already shown
        // since the notice, which now closes with its calls.
        const notice = state.asks.find(
          (open) =>
            open.event === "Notification" &&
            open.kind === "permission_prompt" &&
            Math.abs(e.time - open.at) <= ATTACH_MS,
        );
        if (notice) Object.assign(notice, { by: e.agent, tool: e.tool, event: e.event, ids });
        else ask(state, { at: e.time, by: e.agent, tool: e.tool, event: e.event, ids });
        return true;
      }
      for (const id of ids) if (!same.ids.includes(id)) same.ids.push(id);
      // Asked again: a new question, even if the screen showed the last one gone.
      same.at = Math.max(same.at, e.time);
      return true;
    }
    case "PostToolUse":
    case "PostToolUseFailure":
    case "PermissionDenied":
      // Never carries a stopped turn on: a call's end comes before the turn's, and one that lands
      // after it is from the turn that stopped, whose calls and questions are already closed.
      if (stale(state, e)) return false;
      end(state, e);
      return true;
    case "Notification":
      if (stale(state, e)) return false;
      if (e.kind === "permission_prompt" || e.kind === "elicitation_dialog") {
        // A reminder of a question already open is not a new one. A form is new while only
        // permission questions are open: an approved call's stays open while the call runs.
        if (
          e.kind === "permission_prompt"
            ? state.asks.length
            : state.asks.some((open) => open.event !== "PermissionRequest")
        )
          return false;
        ask(state, { at: e.time, by: e.agent, tool: null, event: e.event, kind: e.kind, ids: [] });
        return true;
      }
      if (e.kind === "idle_prompt" && main && !state.asks.length && e.time > state.turn.at)
        return setTurn(state, "idle", e);
      return false;
    case "SubagentStop": {
      // A subagent that ended asks nothing any more. One that names none can't end the main
      // session's questions.
      if (main) return false;
      const before = state.asks.length + state.calls.length;
      state.asks = state.asks.filter((open) => open.by !== e.agent);
      state.calls = state.calls.filter((call) => call.agent !== e.agent);
      return state.asks.length + state.calls.length !== before;
    }
    default:
      return false;
  }
}

function ask(state, question) {
  state.asks = [...state.asks, question].slice(-ASKS);
}

/**
 * Claude working again after it said it stopped, such as when another Stop hook sent it on: a new
 * call starts.
 */
function continueTurn(state, e) {
  if (e.agent === null && state.turn.state !== "working" && e.time > state.turn.at)
    setTurn(state, "working", e);
}

function write(file, state) {
  const newest = state.asks[state.asks.length - 1];
  const shown = newest
    ? { state: "blocked", event: newest.event, since: newest.at, by: newest.by, tool: newest.tool }
    : { state: state.turn.state, event: state.turn.event, since: state.turn.at, by: null, tool: null };
  const record = {
    ...shown,
    done: state.done,
    pid: process.ppid,
    tmux_pane: marker(process.env.TMUX_PANE),
    iterm: marker(process.env.ITERM_SESSION_ID),
    herdr_pane: marker(process.env.HERDR_PANE_ID),
    turn: state.turn,
    closed: state.closed,
    stopped: state.stopped,
    asks: state.asks,
    calls: state.calls,
    ended: state.ended,
  };
  const tmp = path.join(dir, "." + path.basename(file) + "." + process.pid + ".tmp");
  try {
    fs.writeFileSync(tmp, FORMAT + "\n" + JSON.stringify(record) + "\n", { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch {
    try {
      fs.unlinkSync(tmp);
    } catch {}
  }
}
`;
