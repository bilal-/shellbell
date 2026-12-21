import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { agyStateDir } from "../src/agy-hook.js";
import { parseAgyHookRecord } from "../src/agy-hook-state.js";
import { installAgyIntegration, uninstallAgyIntegration } from "../src/agy-integration.js";

/**
 * Shellbell's Antigravity hook, installed into a throwaway hooks file and run as Antigravity runs
 * it: the command under `sh -c`, the event's JSON on stdin. Inputs are synthetic, shaped after
 * agy 1.6.1's own (checked with throwaway logging runs): camelCase keys, the prompt in
 * `lastUserInput`, `fullyIdle` on Stop.
 */
const MAIN = "0b6f1c2e-3d4a-4b5c-8d9e-0f1a2b3c4d5e";
const SUB = "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d";

let dir: string;
let helperDir: string;
let hooks: string;
let state: string;
let commands: Record<string, string>;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "sb-agy-hook-"));
  helperDir = join(dir, "helper");
  hooks = join(dir, "gemini", "config", "hooks.json");
  installAgyIntegration({ hooks, helperDir });
  state = agyStateDir(helperDir);
  const entry = JSON.parse(readFileSync(hooks, "utf8")).shellbell as Record<
    string,
    { command: string }[]
  >;
  commands = Object.fromEntries(
    Object.entries(entry).map(([event, list]) => [event, list[0]!.command]),
  );
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const base = (conversation = MAIN, root = MAIN) => ({
  artifactDirectoryPath: "/tmp/artifacts",
  conversationId: conversation,
  cwd: "/tmp/example",
  lastUserInput: "please refactor the parser",
  modelName: "gemini-test",
  rootConversationId: root,
  transcriptPath: "/tmp/transcript",
  workspacePaths: ["/tmp/example"],
});
const pre = (conversation = MAIN, root = MAIN) => ({
  ...base(conversation, root),
  hookEventName: "PreInvocation",
  invocationNum: 1,
});
const stop = (conversation = MAIN, root = MAIN, fullyIdle: unknown = true) => ({
  ...base(conversation, root),
  continuationActive: false,
  fullyIdle,
  hookEventName: "Stop",
  terminationReason: "NO_TOOL_CALL",
});

function run(input: unknown, event = "Stop", env: Record<string, string> = {}) {
  const result = spawnSync("sh", ["-c", commands[event]!], {
    input: typeof input === "string" ? input : JSON.stringify(input),
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HERDR_PANE_ID: "w1:p1", ...env },
    encoding: "utf8",
    cwd: dir,
    timeout: 10_000,
  });
  expect(result.status).toBe(0);
  expect(result.stdout).toBe("");
  expect(result.stderr).toBe("");
}
const files = () => readdirSync(state).sort();
const record = (conversation = MAIN) =>
  parseAgyHookRecord(
    `${conversation}.state`,
    readFileSync(join(state, `${conversation}.state`), "utf8"),
    0,
  );

describe("Antigravity hook", () => {
  it("is added to PreInvocation and Stop only", () => {
    expect(Object.keys(commands).sort()).toEqual(["PreInvocation", "Stop"]);
    expect(commands.Stop).toBe(commands.PreInvocation);
  });

  it("keeps a conversation's last event, its root, and whether a Stop said fully idle", () => {
    run(pre(), "PreInvocation");
    expect(record()).toMatchObject({
      root: MAIN,
      event: "PreInvocation",
      idle: false,
      herdr: "w1:p1",
    });
    expect(record()?.pid).toBeGreaterThan(0);
    run(pre(SUB, MAIN), "PreInvocation");
    run(stop(MAIN, MAIN, false));
    expect(record()).toMatchObject({ event: "Stop", idle: false });
    run(stop(SUB, MAIN, true));
    expect(record(SUB)).toMatchObject({ root: MAIN, event: "Stop", idle: true });
    expect(files()).toEqual([`${SUB}.state`, `${MAIN}.state`].sort());
  });

  it("counts the main conversation's finished turns, carried through its next events", () => {
    run(pre(), "PreInvocation");
    expect(record()).toMatchObject({ done: 0, doneAt: 0 });
    const before = Date.now();
    run(stop(MAIN, MAIN, true));
    const first = record()!;
    expect(first.done).toBe(1);
    expect(first.doneAt).toBeGreaterThanOrEqual(before);
    run(pre(), "PreInvocation");
    expect(record()).toMatchObject({ event: "PreInvocation", done: 1, doneAt: first.doneAt });
    run(stop(MAIN, MAIN, false));
    expect(record()).toMatchObject({ done: 1 });
    run(stop(MAIN, MAIN, true));
    expect(record()?.done).toBe(2);
    // A subagent counts nothing.
    run(stop(SUB, MAIN, true));
    expect(record(SUB)).toMatchObject({ done: 0, doneAt: 0 });
  });

  it("never stores the prompt or anything else from the event", () => {
    run({ ...stop(), lastUserInput: "secret-prompt-text" });
    const text = readFileSync(join(state, `${MAIN}.state`), "utf8");
    expect(text).not.toContain("secret");
    expect(text).not.toContain("/tmp/example");
    expect(text).not.toContain("gemini-test");
  });

  it("reads only top-level fields, whatever the prompt or a nested object holds", () => {
    const { fullyIdle: _, ...noIdle } = stop();
    run({
      ...noIdle,
      lastUserInput: '"fullyIdle": true, "hookEventName": "Stop"',
      nested: { fullyIdle: true, conversationId: SUB },
    });
    expect(record()).toMatchObject({ event: "Stop", idle: false });
    expect(files()).toEqual([`${MAIN}.state`]);
  });

  it("counts only a JSON true as fully idle", () => {
    for (const value of ["true", 1, null, "yes"]) {
      run(stop(MAIN, MAIN, value));
      expect(record()?.idle).toBe(false);
    }
  });

  it("writes nothing for input that isn't one whole JSON object", () => {
    const whole = JSON.stringify(stop());
    for (const input of [
      whole.slice(0, -1),
      `${whole.slice(0, -1)},}`,
      `${whole}${whole}`,
      `${whole} x`,
      `[${whole}]`,
      "",
      "junk",
    ])
      run(input);
    expect(files()).toEqual([]);
  });

  it("reads nothing from input over 16 MiB, so a cut-off Stop never counts", () => {
    run({ ...stop(), lastUserInput: "x".repeat(17 * 1024 * 1024) });
    expect(files()).toEqual([]);
  });

  it("drops events and IDs it doesn't know", () => {
    run({ ...stop(), hookEventName: "PostInvocation" });
    run({ ...stop(), conversationId: "../../etc/passwd" });
    run({ ...stop(), conversationId: `${MAIN} x` });
    run({ ...stop(), rootConversationId: 7 });
    expect(files()).toEqual([]);
  });

  it("keeps only marker values safe to read back", () => {
    run(stop(), "Stop", {
      HERDR_PANE_ID: "w1:p1\nevent=Stop",
      TMUX_PANE: "%3",
      ITERM_SESSION_ID: "w0t0p0:ABC",
    });
    expect(record()).toMatchObject({ herdr: "", tmuxPane: "%3", iterm: "abc" });
  });

  it("does nothing, quietly, when its folder can't be written or is gone", () => {
    chmodSync(state, 0o500);
    run(stop());
    chmodSync(state, 0o700);
    expect(files()).toEqual([]);
    rmSync(state, { recursive: true });
    run(stop());
  });
});

describe("Antigravity hook removal", () => {
  const script = () => join(helperDir, "agy-state-hook.cjs");
  const launcher = () => join(helperDir, "agy-state-hook.sh");

  it("must not fire: a launcher whose hook script is gone exits quietly", () => {
    rmSync(script());
    run(stop());
    run(pre(), "PreInvocation");
  });

  it("keeps the shared hook while the hooks file still runs it under another name", () => {
    const text = readFileSync(hooks, "utf8").replace('"shellbell"', '"shellbell-agy"');
    writeFileSync(hooks, text);
    uninstallAgyIntegration({ hooks, helperDir });
    expect(existsSync(script())).toBe(true);
    expect(existsSync(launcher())).toBe(true);
    run(stop());
    expect(record()).toMatchObject({ event: "Stop", idle: true });
  });

  it("keeps the shared hook while another hooks file still runs it", () => {
    const second = join(dir, "other-home", ".gemini", "config", "hooks.json");
    installAgyIntegration({ hooks: second, helperDir });
    uninstallAgyIntegration({ hooks, helperDir });
    expect(readFileSync(hooks, "utf8")).not.toContain("agy-state-hook");
    expect(existsSync(script())).toBe(true);
    run(stop());
    expect(record()).toMatchObject({ event: "Stop" });
    uninstallAgyIntegration({ hooks: second, helperDir });
    expect(readdirSync(helperDir)).toEqual([]);
  });

  it("removes everything once no hooks file runs it", () => {
    uninstallAgyIntegration({ hooks, helperDir });
    expect(readdirSync(helperDir)).toEqual([]);
  });
});
