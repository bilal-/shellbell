import { join } from "node:path";
import { hookLauncher } from "./claude-hook.js";

/**
 * Shellbell's Antigravity (`agy`) state hook. Antigravity runs it before each model call and when
 * a conversation's loop stops, and it keeps one small file per conversation saying which it was.
 * The service reads those files (`agy-hook-state.ts`) to tell a turn still at work, such as one
 * whose subagents still run after the main loop stopped, from one that is really over.
 */
export const AGY_HOOK_FORMAT = "shellbell-agy-state 1";

/**
 * The events the hook is added to, checked against agy 1.6.1 with throwaway logging runs in a
 * private folder. Every event carries `conversationId` and `rootConversationId` (equal for the
 * main conversation; a subagent has its own ID and its parent's root), and Stop carries
 * `fullyIdle`. PostInvocation is always followed within ~100 ms by PreInvocation or Stop, and
 * SessionStart by PreInvocation, so neither adds anything; tool events would only add their
 * input and output to read. Antigravity runs no hook when the owner interrupts it (Esc) or quits.
 */
export const AGY_HOOK_EVENTS = ["PreInvocation", "Stop"] as const;

/** Where the hook keeps its files, in Shellbell's helper folder. */
export function agyStateDir(helperDir: string): string {
  return join(helperDir, "agy-state");
}

/** The launcher Antigravity's hooks file names (`hookLauncher`). */
export function agyHookLauncher(node: string, script: string, stateDir: string): string {
  return hookLauncher(
    "Tells Shellbell when Antigravity works or has finished, so your\n# phone knows at once. Remove it with: shellbell agents remove agy",
    node,
    script,
    stateDir,
  );
}

/**
 * The hook, a self-contained CommonJS script run by Node. Antigravity waits for every hook before
 * going on, so it does as little as it can: it parses its input, writes one small file and exits.
 * It prints nothing and always exits successfully; Antigravity stops it after 2 seconds anyway.
 *
 * It parses its whole input as JSON and reads only top-level fields, never what the prompt or
 * anything else in it holds. Input over 16 MiB, or that isn't one JSON object, is not read at
 * all, so a cut-off Stop can never pass for a finished turn. It keeps the event's name, the
 * conversation and its root, whether a Stop said Antigravity is fully idle, the Antigravity
 * process (its parent) and the pane markers from its environment.
 *
 * A conversation's hooks run one at a time, and each conversation has its own file, so writes
 * need no lock: a main conversation and its subagents never write the same file.
 *
 * The main conversation's file also counts its fully idle Stops (`done`) and keeps when the last
 * one was (`done_at`), carried from its last file: a reader that only sees the next turn's start,
 * such as one queued at once, still knows a turn finished in between, and when.
 */
export const AGY_HOOK_SCRIPT = String.raw`"use strict";
// Installed by Shellbell. Tells Shellbell when Antigravity works or has finished.
// Remove it with: shellbell agents remove agy
const fs = require("node:fs");
const path = require("node:path");
const FORMAT = "shellbell-agy-state 1";
const CAP = 16 * 1024 * 1024;
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EVENTS = ["PreInvocation", "Stop"];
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
    // Never fail Antigravity's hook.
  }
  quit();
}
if (typeof dir !== "string" || !path.isAbsolute(dir)) quit();
process.stdin.on("data", (chunk) => {
  size += chunk.length;
  if (size > CAP) {
    process.stdin.destroy();
    finish(false);
  } else chunks.push(chunk);
});
process.stdin.on("end", () => finish(true));
process.stdin.on("error", () => finish(false));

function marker(value) {
  return typeof value === "string" && /^[A-Za-z0-9_.:\/%,@=+-]{0,512}$/.test(value) ? value : "";
}

function run(text) {
  // Orphaned, as when Antigravity exited first: there is no Antigravity process to name.
  if (process.ppid <= 1) return;
  const input = JSON.parse(text);
  if (typeof input !== "object" || input === null || Array.isArray(input)) return;
  const event = input.hookEventName;
  const conversation = input.conversationId;
  const root = input.rootConversationId;
  if (!EVENTS.includes(event)) return;
  if (typeof conversation !== "string" || !ID.test(conversation)) return;
  if (typeof root !== "string" || !ID.test(root)) return;
  const idle = event === "Stop" && input.fullyIdle === true;
  const name = conversation.toLowerCase();
  const file = path.join(dir, name + ".state");
  let done = 0;
  let doneAt = 0;
  if (name === root.toLowerCase()) {
    try {
      const last = fs.readFileSync(file, "utf8").split("\n");
      if (last[0] === FORMAT)
        for (const line of last) {
          if (/^done=\d{1,9}$/.test(line)) done = Number(line.slice(5));
          if (/^done_at=\d{1,15}$/.test(line)) doneAt = Number(line.slice(8));
        }
    } catch {
      // The conversation's first event.
    }
    if (idle) {
      done = (done + 1) % 1e9;
      doneAt = Date.now();
    }
  }
  const body = [
    FORMAT,
    "root=" + root.toLowerCase(),
    "event=" + event,
    "idle=" + (idle ? 1 : 0),
    "pid=" + process.ppid,
    "tmux_pane=" + marker(process.env.TMUX_PANE),
    "iterm=" + marker(process.env.ITERM_SESSION_ID),
    "herdr_pane=" + marker(process.env.HERDR_PANE_ID),
    "done=" + done,
    "done_at=" + doneAt,
    "",
  ].join("\n");
  const tmp = path.join(dir, "." + name + "." + process.pid + ".tmp");
  try {
    fs.writeFileSync(tmp, body, { mode: 0o600 });
    fs.renameSync(tmp, file);
  } finally {
    try {
      fs.unlinkSync(tmp);
    } catch {
      // Renamed into place.
    }
  }
}
`;
