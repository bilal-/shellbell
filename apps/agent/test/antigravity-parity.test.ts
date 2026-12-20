import { describe, expect, it } from "vitest";
import {
  ANTIGRAVITY_STEP,
  type AntigravityStep,
  antigravityEntries,
  parseAntigravityStep,
} from "../src/conversation/antigravity.js";
import { antigravityToolPayload, protobuf } from "./fakes/antigravity-db.js";

/** Everything here is synthetic, shaped like agy 1.6.1's steps. */
const step = (idx: number, type: number, payload: Uint8Array, status = 3): AntigravityStep => ({
  idx,
  type,
  status,
  payload,
});
const tool = (idx: number, options: Parameters<typeof antigravityToolPayload>[0], status = 3) =>
  step(idx, ANTIGRAVITY_STEP.tool, antigravityToolPayload(options), status);
const rows = (steps: AntigravityStep[]) =>
  antigravityEntries(steps).map(({ kind, text, detail, failed, style }) => ({
    kind,
    text,
    ...(detail !== undefined && { detail }),
    ...(failed && { failed }),
    ...(style && { style }),
  }));

describe("Antigravity tool arguments", () => {
  it("reads each argument from its own entry, even when proto3 leaves an empty value out", () => {
    const entries = rows([
      tool(0, {
        name: "run_command",
        json: false,
        list: [
          ["Cwd", undefined],
          ["CommandLine", "make test"],
          ["toolSummary", "Run the tests"],
        ],
        output: "ok",
      }),
    ]);
    expect(entries[0]).toEqual({ kind: "tool-call", text: "Run command · make test" });
  });
});

describe("Antigravity commands", () => {
  it("titles a command with its command line, not the agent's summary of it", () => {
    const entries = rows([
      tool(0, {
        name: "run_command",
        args: { CommandLine: "ls src", toolSummary: "List sources", WaitMsBeforeAsync: 5000 },
        output: "Command exited with code 0.\n\nCommand output:\na.ts\r\n",
        exitCode: 0,
      }),
    ]);
    expect(entries).toEqual([
      { kind: "tool-call", text: "Run command · ls src" },
      {
        kind: "tool-result",
        text: "Tool result",
        detail: "Command exited with code 0.\n\nCommand output:\na.ts\n",
      },
    ]);
  });

  it("marks a command that exited non-zero as failed, with its output", () => {
    const entries = rows([
      tool(0, {
        name: "run_command",
        args: { CommandLine: "ls agy-missing", toolSummary: "List missing path" },
        output:
          "Command exited with code 1.\n\nCommand output:\nls: agy-missing: No such file or directory\r\n",
        exitCode: 1,
      }),
    ]);
    expect(entries).toEqual([
      { kind: "tool-call", text: "Run command · ls agy-missing" },
      {
        kind: "tool-result",
        text: "Exited with code 1",
        detail:
          "Command exited with code 1.\n\nCommand output:\nls: agy-missing: No such file or directory\n",
        failed: true,
      },
    ]);
  });

  it("reads a negative exit code, as for a killed process", () => {
    const entries = rows([
      tool(0, { name: "run_command", args: { CommandLine: "sleep 99" }, output: "", exitCode: -1 }),
    ]);
    expect(entries[1]).toMatchObject({ text: "Exited with code -1", failed: true });
  });

  it("reads the exit code from the output when the step has no number for it", () => {
    const entries = rows([
      tool(0, {
        name: "run_command",
        args: { CommandLine: "false" },
        output: "Command exited with code 2.\n\nCommand output:\n",
      }),
    ]);
    expect(entries[1]).toMatchObject({ text: "Exited with code 2", failed: true });
  });

  it("never marks a command failed from text its output merely contains", () => {
    const entries = rows([
      tool(0, {
        name: "run_command",
        args: { CommandLine: "cat log" },
        output: "Command exited with code 0.\n\nCommand output:\nCommand exited with code 1.\n",
        exitCode: 0,
      }),
      tool(1, {
        name: "view_file",
        args: { Path: "/repo/notes.md" },
        output: "Command exited with code 3.",
      }),
    ]);
    expect(entries.filter((entry) => entry.failed)).toEqual([]);
    expect(entries.map((entry) => entry.text)).toEqual([
      "Run command · cat log",
      "Tool result",
      "View file · /repo/notes.md",
      "Tool result",
    ]);
  });

  it("keeps a long or multiline command whole in the call's details", () => {
    const command = "for f in *.ts; do\n  echo $f\ndone";
    const entries = rows([tool(0, { name: "run_command", args: { CommandLine: command } }, 1)]);
    expect(entries).toEqual([
      { kind: "tool-call", text: "Run command · for f in *.ts; do echo $f done", detail: command },
    ]);
  });

  it("folds a multiline script onto one useful line, cut at its end", () => {
    const command = `python3 -c '\nimport json, sys\n\nfor row in json.load(sys.stdin):\n    print(row["id"])\n' < rows.json`;
    const [call] = rows([tool(0, { name: "run_command", args: { CommandLine: command } }, 1)]);
    expect(call).toEqual({
      kind: "tool-call",
      text: `Run command · python3 -c ' import json, sys for row in json.load(sys.stdin): print(row["id"]) ' < rows.json`,
      detail: command,
    });
    const long = `python3 -c '\n${"x = 1\n".repeat(60)}'`;
    const [cut] = rows([tool(0, { name: "run_command", args: { CommandLine: long } }, 1)]);
    expect(cut!.text.startsWith("Run command · python3 -c ' x = 1 x = 1")).toBe(true);
    expect(cut!.text.endsWith("…")).toBe(true);
    expect(cut!.detail).toBe(long);
    // Must not fire: a one-line command keeps its own spacing and has no details.
    const [plain] = rows([
      tool(0, { name: "run_command", args: { CommandLine: "echo 'a  b'" } }, 1),
    ]);
    expect(plain).toEqual({ kind: "tool-call", text: "Run command · echo 'a  b'" });
  });

  it("says how a tool step ended when it didn't finish normally", () => {
    const entries = rows([
      tool(0, { name: "run_command", args: { CommandLine: "a" }, error: "denied by owner" }, 9),
      tool(1, { name: "run_command", args: { CommandLine: "b" } }, 6),
      tool(2, { name: "view_file", args: { Path: "c" }, error: "bad arguments" }, 4),
      tool(3, { name: "view_file", args: { Path: "d" }, error: "boom" }, 7),
    ]);
    expect(entries.filter((entry) => entry.kind === "tool-result")).toEqual([
      { kind: "tool-result", text: "Permission denied", detail: "denied by owner", failed: true },
      { kind: "tool-result", text: "Cancelled" },
      { kind: "tool-result", text: "Invalid arguments", detail: "bad arguments", failed: true },
      { kind: "tool-result", text: "Tool error", detail: "boom", failed: true },
    ]);
  });
});

describe("Antigravity edits", () => {
  it("shows an edit as a diff, titled with the file and its line counts", () => {
    const entries = rows([
      tool(0, {
        name: "edit_file",
        args: {
          Path: "/repo/f7.ts",
          Target: "export function f7(x: number) {",
          Replacement: "// agy parity\nexport function f7(x: number) {",
        },
        output: "Made 1 replacement in /repo/f7.ts starting at line 1 (+1/-0 lines).",
      }),
    ]);
    expect(entries[0]).toEqual({
      kind: "tool-call",
      text: "Edit file · /repo/f7.ts · +1 −0",
      detail: "+// agy parity\n export function f7(x: number) {",
    });
    // The diff says what changed, so the tool's own note, with its whole path, is left out.
    expect(entries[1]).toEqual({ kind: "tool-result", text: "Tool result" });
  });

  it("keeps an edit's own note when there is no diff, with the path as the title shows it", () => {
    const entries = rows([
      tool(0, {
        name: "edit_file",
        args: { Path: "/repo/src/f7.ts", Cwd: "/repo", Edits: "not a list" },
        output: "Made 1 replacement in /repo/src/f7.ts starting at line 1 (+1/-0 lines).",
      }),
      tool(
        1,
        {
          name: "write_to_file",
          args: { TargetFile: "/repo/x.ts", CodeContent: "z" },
          error: "disk full: /repo/x.ts",
        },
        7,
      ),
    ]);
    expect(entries.filter((entry) => entry.kind === "tool-result")).toEqual([
      {
        kind: "tool-result",
        text: "Tool result",
        detail: "Made 1 replacement in src/f7.ts starting at line 1 (+1/-0 lines).",
      },
      // A failed write keeps its error whole, beside its diff.
      { kind: "tool-result", text: "Tool error", detail: "disk full: /repo/x.ts", failed: true },
    ]);
  });

  it("joins several edits to one file with hunk marks", () => {
    const entries = rows([
      tool(0, {
        name: "edit_file",
        args: {
          Path: "/repo/a.ts",
          Edits: [
            { Target: "a = 1", Replacement: "a = 2" },
            { Target: "b = 1\nc = 1", Replacement: "c = 1" },
          ],
        },
      }),
      tool(1, {
        name: "multi_replace_file_content",
        args: {
          TargetFile: "/repo/b.ts",
          ReplacementChunks: [{ TargetContent: "x", ReplacementContent: "y" }],
        },
      }),
      tool(2, {
        name: "replace_file_content",
        args: { TargetFile: "/repo/c.ts", TargetContent: "old", ReplacementContent: "new" },
      }),
    ]);
    expect(entries.filter((entry) => entry.kind === "tool-call")).toEqual([
      {
        kind: "tool-call",
        text: "Edit file · /repo/a.ts · +1 −2",
        detail: "-a = 1\n+a = 2\n@@\n-b = 1\n c = 1",
      },
      {
        kind: "tool-call",
        text: "Multi replace file content · /repo/b.ts · +1 −1",
        detail: "-x\n+y",
      },
      {
        kind: "tool-call",
        text: "Replace file content · /repo/c.ts · +1 −1",
        detail: "-old\n+new",
      },
    ]);
  });

  it("shows a written file as added lines", () => {
    const entries = rows([
      tool(0, { name: "write_file", args: { Path: "/repo/new.ts", Content: "a\nb\n" } }, 1),
      tool(1, { name: "write_to_file", args: { TargetFile: "/repo/x.ts", CodeContent: "z" } }, 1),
    ]);
    expect(entries).toEqual([
      { kind: "tool-call", text: "Write file · /repo/new.ts · +2", detail: "+a\n+b" },
      { kind: "tool-call", text: "Write to file · /repo/x.ts · +1", detail: "+z" },
    ]);
  });

  it("falls back to a plain call when an edit's arguments can't make a diff", () => {
    const entries = rows([
      tool(0, { name: "edit_file", args: { Path: "/repo/a.ts", Target: 3 } }, 1),
      tool(1, { name: "edit_file", args: { Path: "/repo/b.ts", Edits: "not a list" } }, 1),
      tool(2, { name: "write_file", args: { Content: "no path" } }, 1),
    ]);
    expect(entries).toEqual([
      { kind: "tool-call", text: "Edit file · /repo/a.ts" },
      { kind: "tool-call", text: "Edit file · /repo/b.ts" },
      { kind: "tool-call", text: "Write file" },
    ]);
  });

  it("keeps a large edit's diff within the detail budget and says it was shortened", () => {
    const big = Array.from({ length: 2000 }, (_, i) => `line ${i}`).join("\n");
    const [call] = antigravityEntries([
      tool(0, { name: "write_file", args: { Path: "/repo/big.ts", Content: big } }, 1),
    ]);
    expect(call!.text).toBe("Write file · /repo/big.ts · +2000");
    expect(Buffer.byteLength(call!.detail!)).toBeLessThanOrEqual(8 * 1024);
    expect(call!.truncated).toBe(true);
  });
});

describe("Antigravity paths in titles", () => {
  it("titles a file relative to the step's folder, or short, keeping it whole in details", () => {
    const deep = "/home/me/repo/src/deep/f7.ts";
    const entries = rows([
      tool(
        0,
        {
          name: "edit_file",
          args: { Path: deep, Cwd: "/home/me/repo", Target: "a", Replacement: "b" },
        },
        1,
      ),
      tool(1, { name: "view_file", args: { Path: deep } }, 1),
      tool(2, { name: "run_command", args: { CommandLine: `cat ${deep}` } }, 1),
    ]);
    expect(entries).toEqual([
      { kind: "tool-call", text: "Edit file · src/deep/f7.ts · +1 −1", detail: "-a\n+b" },
      { kind: "tool-call", text: "View file · …/deep/f7.ts", detail: deep },
      // A command is shown as typed, paths and all.
      { kind: "tool-call", text: `Run command · cat ${deep}` },
    ]);
  });
});

describe("Antigravity step checklists", () => {
  const steps = (idx: number, list: unknown) =>
    tool(idx, { name: "update_steps", args: { steps: list }, output: "Steps updated." });

  it("shows update_steps as a checklist with the agent's marks", () => {
    const entries = rows([
      steps(0, [
        { title: "Read the code", status: "done" },
        { title: "Fix the bug", status: "in_progress" },
        { title: "Run tests", status: "pending" },
        { title: "Deploy", status: "skipped" },
        { title: "Lint", status: "failed" },
      ]),
    ]);
    expect(entries[0]).toEqual({
      kind: "tool-call",
      text: "Update steps · 1 of 5 done",
      detail: "✔ Read the code\n◐ Fix the bug\n□ Run tests\n□ Deploy (skipped)\n□ Lint (failed)",
      style: "checklist",
    });
  });

  it("shows each list in turn, for the phone to keep the newest", () => {
    const entries = rows([
      steps(0, [{ title: "A", status: "in_progress" }]),
      steps(1, [{ title: "A", status: "done" }]),
    ]);
    expect(entries.filter((entry) => entry.style === "checklist").map((e) => e.detail)).toEqual([
      "◐ A",
      "✔ A",
    ]);
  });

  it("shows a list it can't read as a plain call, never as a checklist", () => {
    const entries = rows([
      steps(0, "nope"),
      steps(1, [{ title: 5, status: "done" }, { status: "done" }]),
      steps(2, [{ title: "A", status: "weird" }]),
    ]);
    expect(entries.filter((entry) => entry.style)).toEqual([]);
    expect(entries.filter((entry) => entry.kind === "tool-call").map((e) => e.text)).toEqual([
      "Update steps",
      "Update steps",
      "Update steps",
    ]);
  });
});

describe("Antigravity notices", () => {
  it("shows an error's whole message, marked failed", () => {
    const message = "Quota exceeded for model.\nResets at 14:00.\nSee your plan.";
    const entries = rows([
      step(0, ANTIGRAVITY_STEP.error, protobuf([[24, [[3, [[2, message]]]]]])),
      step(1, ANTIGRAVITY_STEP.error, protobuf([[24, [[3, [[2, "Short error"]]]]]])),
      step(2, ANTIGRAVITY_STEP.error, protobuf([[31, [[2, "Step error"]]]])),
      step(3, ANTIGRAVITY_STEP.error, protobuf([[1, 17]])),
    ]);
    expect(entries).toEqual([
      { kind: "status", text: "Quota exceeded for model.…", detail: message, failed: true },
      { kind: "status", text: "Short error", failed: true },
      { kind: "status", text: "Step error", failed: true },
      { kind: "status", text: "Agent reported an error", failed: true },
    ]);
  });

  it("says a reply or message was interrupted", () => {
    const entries = rows([
      step(0, ANTIGRAVITY_STEP.user, protobuf([[19, [[2, "Do it"]]]])),
      step(1, ANTIGRAVITY_STEP.reply, protobuf([[20, [[1, "Starting"]]]]), 6),
      step(2, ANTIGRAVITY_STEP.reply, protobuf([[20, [[1, "Done"]]]]), 3),
    ]);
    expect(entries).toEqual([
      { kind: "user", text: "Do it" },
      { kind: "assistant", text: "Starting" },
      { kind: "status", text: "Interrupted" },
      { kind: "assistant", text: "Done" },
    ]);
  });

  it("shows a model change and hides every other injected context", () => {
    const change = (text: string) =>
      step(0, ANTIGRAVITY_STEP.context, protobuf([[103, [[1, text]]]]));
    const model =
      "<USER_SETTINGS_CHANGE>The user changed setting `Model Selection` from Gemini 4 Neon to Gemini 4 Carbon.</USER_SETTINGS_CHANGE>";
    expect(rows([change(model)])).toEqual([
      { kind: "status", text: "Model changed to Gemini 4 Carbon" },
    ]);
    for (const hidden of [
      "<ADDITIONAL_METADATA>The user changed setting `Model Selection` from A to B.</ADDITIONAL_METADATA>",
      "<USER_SETTINGS_CHANGE>The user changed setting `Theme` from dark to light.</USER_SETTINGS_CHANGE>",
      "<SYSTEM_MESSAGE>hook output</SYSTEM_MESSAGE>",
      "The user changed setting `Model Selection` from A to B.",
    ])
      expect(rows([change(hidden)])).toEqual([]);
  });
});

/** A reply step as agy 1.6 writes it: text 20.1, thinking summary 20.3, thinking time 20.11. */
const reply = (
  idx: number,
  options: { text?: string; thought?: string; seconds?: number; nanos?: number },
  status = 3,
) => {
  const fields: [number, Parameters<typeof protobuf>[0][number][1]][] = [];
  if (options.text !== undefined) fields.push([1, options.text]);
  if (options.thought !== undefined) fields.push([3, options.thought]);
  if (options.seconds !== undefined || options.nanos !== undefined)
    fields.push([
      11,
      [
        ...(options.seconds !== undefined ? [[1, options.seconds] as const] : []),
        ...(options.nanos !== undefined ? [[2, options.nanos] as const] : []),
      ],
    ]);
  return step(idx, ANTIGRAVITY_STEP.reply, protobuf([[20, fields]]), status);
};

describe("Antigravity thinking", () => {
  it("shows the thinking summary its own screen shows, collapsed, with how long it thought", () => {
    expect(
      rows([
        reply(0, {
          thought: "Weighing the options\nSecond line\nThird line",
          seconds: 7,
          nanos: 100_000_000,
          text: "Done.",
        }),
        reply(1, { thought: "Long think", seconds: 65 }),
        reply(2, { thought: "Untimed" }),
      ]),
    ).toEqual([
      {
        kind: "group",
        text: "Thinking · 7.1s · Weighing the options…",
        detail: "Weighing the options\nSecond line\nThird line",
      },
      { kind: "assistant", text: "Done." },
      { kind: "group", text: "Thinking · 1m 5s · Long think", detail: "Long think" },
      { kind: "group", text: "Thinking · Untimed", detail: "Untimed" },
    ]);
    const [thinking] = antigravityEntries([reply(0, { thought: "x", seconds: 1 })]);
    expect(thinking?.collapsed).toBe(true);
  });

  it("adds no thinking row without a summary, or for a zero or absurd duration's time", () => {
    expect(
      rows([
        reply(0, { text: "Plain reply" }),
        reply(1, { thought: "   \n ", seconds: 3, text: "Blank thought" }),
        // A compacted reply keeps its text but drops its thinking.
        reply(2, { text: "Old reply", seconds: 9 }, 5),
      ]),
    ).toEqual([
      { kind: "assistant", text: "Plain reply" },
      { kind: "assistant", text: "Blank thought" },
      { kind: "assistant", text: "Old reply" },
    ]);
    expect(rows([reply(0, { thought: "t", seconds: 0 })])[0]?.text).toBe("Thinking · t");
    expect(rows([reply(0, { thought: "t", seconds: 10 ** 12 })])[0]?.text).toBe("Thinking · t");
  });
});

describe("Antigravity long conversations", () => {
  it("reads a message kept as parts (19.3.1), as newer versions write it", () => {
    const user = (fields: Parameters<typeof protobuf>[0]) =>
      step(0, ANTIGRAVITY_STEP.user, protobuf([[19, fields]]), 5);
    expect(rows([user([[3, [[1, "Audit the bills"]]]])])).toEqual([
      { kind: "user", text: "Audit the bills" },
    ]);
    expect(
      rows([
        user([
          [3, [[1, "Part one, "]]],
          [3, [[1, "part two"]]],
        ]),
      ]),
    ).toEqual([{ kind: "user", text: "Part one, part two" }]);
    // The whole text wins when both are there; neither still reads as something unknown.
    expect(
      rows([
        user([
          [2, "Whole"],
          [3, [[1, "Part"]]],
        ]),
      ]),
    ).toEqual([{ kind: "user", text: "Whole" }]);
    expect(rows([user([[3, [[2, "not text"]]]])])[0]?.kind).toBe("unsupported");
  });

  it("finishes a compacted tool step, keeping a failed exit code but no output", () => {
    expect(
      rows([
        tool(0, { name: "run_command", args: { CommandLine: "make" } }, 5),
        tool(1, { name: "run_command", args: { CommandLine: "make bad" }, exitCode: 2 }, 5),
        tool(2, { name: "view_file", args: { Path: "a.ts" } }, 5),
      ]),
    ).toEqual([
      { kind: "tool-call", text: "Run command · make" },
      { kind: "tool-result", text: "Tool result" },
      { kind: "tool-call", text: "Run command · make bad" },
      { kind: "tool-result", text: "Exited with code 2", failed: true },
      { kind: "tool-call", text: "View file · a.ts" },
      { kind: "tool-result", text: "Tool result" },
    ]);
  });

  it("leaves a step still running without a result", () => {
    for (const status of [1, 2])
      expect(
        rows([tool(0, { name: "run_command", args: { CommandLine: "sleep 9" } }, status)]),
      ).toEqual([{ kind: "tool-call", text: "Run command · sleep 9" }]);
  });
});

describe("Antigravity background commands", () => {
  const task = "33333333-3333-4333-8333-333333333333/task-3";
  /** A task notice (step 101) as agy 1.6.1 writes it when a background command ends. */
  const finished = (idx: number, exitCode: number, kind = "task_notification") =>
    step(
      idx,
      ANTIGRAVITY_STEP.notice,
      protobuf([
        [
          114,
          [
            [
              2,
              [
                [1, "Background sleep command finished"],
                [
                  10,
                  [
                    [
                      3,
                      [
                        [1, "sleep 20; echo bg-done"],
                        [3, exitCode],
                        [4, "bg-done\n"],
                      ],
                    ],
                  ],
                ],
              ],
            ],
            [3, kind],
            [4, [[3, task]]],
          ],
        ],
      ]),
    );
  const background = (status: number, extra: { output?: string; exitCode?: number } = {}) =>
    tool(
      3,
      {
        name: "run_command",
        args: { CommandLine: "sleep 20; echo bg-done", WaitMsBeforeAsync: 500 },
        task,
        created: 1_797_791_241,
        ...extra,
      },
      status,
    );

  it("shows a command still running in the background as started, with when it began", () => {
    const entries = antigravityEntries([background(2)]);
    expect(entries[0]).toMatchObject({
      kind: "tool-call",
      text: "Run command · sleep 20; echo bg-done",
      at: 1_797_791_241_000,
    });
    expect(entries[1]).toMatchObject({
      kind: "tool-result",
      text: "Running in the background",
      job: task,
      jobState: "started",
    });
  });

  it("marks it ended when the step is final, and failed for a non-zero exit", () => {
    const done = antigravityEntries([background(3, { output: "bg-done\n", exitCode: 0 })]);
    expect(done[1]).toMatchObject({ job: task, jobState: "finished" });
    const failed = antigravityEntries([background(3, { output: "x", exitCode: 3 })]);
    expect(failed[1]).toMatchObject({ job: task, jobState: "failed", failed: true });
  });

  it("shows the task's notice with its output and exit code, as the end of that job", () => {
    expect(antigravityEntries([finished(7, 0)])).toEqual([
      expect.objectContaining({
        kind: "status",
        text: "Background sleep command finished",
        detail: "bg-done\n\nExit code 0",
        job: task,
        jobState: "finished",
      }),
    ]);
    expect(antigravityEntries([finished(7, 3)])[0]).toMatchObject({
      failed: true,
      jobState: "failed",
    });
  });

  it("hides a hook's injected context instead of counting it as a background task", () => {
    expect(antigravityEntries([finished(1, 0, "hook_json_PreInvocation")])).toEqual([]);
  });

  it("titles a task status check by its action and the task's short name", () => {
    const rows = antigravityEntries([
      tool(9, { name: "manage_task", args: { Action: "status", TaskId: task }, output: "DONE" }),
    ]);
    expect(rows[0]?.text).toBe("Manage task · status task-3");
    expect(rows[1]?.job).toBeUndefined();
    const stop = antigravityEntries([
      tool(9, { name: "manage_task", args: { Action: "kill", TaskId: task }, output: "Killed" }),
    ]);
    expect(stop[1]).toMatchObject({ job: task, jobState: "stopped" });
  });
});

describe("Antigravity subagents and schedules", () => {
  const child = "44444444-4444-4444-8444-444444444444";
  const subagent = (status = 3) =>
    tool(
      3,
      {
        name: "invoke_subagent",
        args: { Role: "red-teamer", TypeName: "self", Prompt: "Audit #12\nCheck every total." },
        output: `Created the following subagent:\n{\n  "conversationId": "${child}"\n}`,
      },
      status,
    );
  /** A subagent's reply, as agy 1.6.1 writes it: a 101 notice of kind agent_message. */
  const reply = (idx: number) =>
    step(
      idx,
      ANTIGRAVITY_STEP.notice,
      protobuf([
        [
          114,
          [
            [
              2,
              [
                [1, "Message from red-teamer (self)"],
                [10, [[1, "All totals match."]]],
              ],
            ],
            [3, "agent_message"],
            [4, [[3, child]]],
          ],
        ],
      ]),
    );

  it("titles a subagent by its role and task, running in the background once created", () => {
    const entries = antigravityEntries([subagent()]);
    expect(entries[0]).toMatchObject({
      kind: "tool-call",
      text: "Subagent · red-teamer (self) — Audit #12…",
      detail: "Audit #12\nCheck every total.",
    });
    expect(entries[1]).toMatchObject({
      text: "Running in the background",
      job: child,
      jobState: "started",
    });
    // Its creation note, with log paths, is bookkeeping.
    expect(entries[1]?.detail).toBeUndefined();
  });

  it("shows the subagent's reply as a notice that ends its job", () => {
    expect(antigravityEntries([subagent(), reply(5)])[2]).toMatchObject({
      kind: "status",
      text: "red-teamer (self) replied",
      detail: "All totals match.",
      job: child,
      jobState: "finished",
    });
  });

  it("names a schedule as the terminal's tray does, running until it is cancelled", () => {
    const task = `${child}/task-4`;
    const schedule = (status: number, output?: string) =>
      antigravityEntries([
        tool(
          4,
          {
            name: "schedule",
            args: { CronExpression: "*/20 * * * *", Prompt: "say hi" },
            task,
            taskLabel: "cron (every 20 minutes)",
            ...(output !== undefined && { output }),
          },
          status,
        ),
      ]);
    const running = schedule(2);
    expect(running[0]?.text).toBe("Schedule · cron (every 20 minutes)");
    expect(running[1]).toMatchObject({ job: task, jobState: "started" });
    expect(schedule(3, "Cron schedule cancelled after 0 iterations.")[1]).toMatchObject({
      job: task,
      jobState: "stopped",
    });
  });

  it("never reads a compacted step as still running in the background", () => {
    const task = `${child}/task-5`;
    const entries = antigravityEntries([
      tool(
        4,
        { name: "schedule", args: { Prompt: "say hi" }, task, taskLabel: "cron (hourly)" },
        5,
      ),
    ]);
    expect(entries[0]?.text).toBe("Schedule · cron (hourly)");
    expect(entries.some((entry) => entry.jobState === "started")).toBe(false);
  });
});

describe("Antigravity subagents and tasks that end without a reply", () => {
  const parent = "55555555-5555-4555-8555-555555555555";
  const first = "66666666-6666-4666-8666-666666666666";
  const second = "77777777-7777-4777-8777-777777777777";
  const subagent = (idx: number, child: string) =>
    tool(idx, {
      name: "invoke_subagent",
      args: { Role: "checker", Prompt: "Check it" },
      output: `Created the following subagent:\n{\n  "conversationId": "${child}"\n}`,
    });
  const manage = (idx: number, action: string, status = 3, ids = [first, second]) =>
    tool(
      idx,
      {
        name: "manage_subagents",
        args: { Action: action },
        output: action === "list" ? "You have 2 active subagent(s)" : "Successfully killed",
        subagents: ids.map((id, n) => [id, `Checker ${n + 1}`] as const),
      },
      status,
    );
  const jobs = (steps: AntigravityStep[]) =>
    Object.fromEntries(
      antigravityEntries(steps)
        .filter((entry) => entry.job)
        .map((entry) => [entry.job, entry.jobState]),
    );

  it("stops every subagent that killing them names, as no reply ever comes", () => {
    const entries = antigravityEntries([
      subagent(1, first),
      subagent(2, second),
      manage(3, "kill_all"),
    ]);
    expect(entries.find((entry) => entry.id === "agy:3:0")?.text).toBe(
      "Manage subagents · kill_all",
    );
    expect(jobs([subagent(1, first), subagent(2, second), manage(3, "kill_all")])).toEqual({
      [first]: "stopped",
      [second]: "stopped",
    });
    expect(jobs([subagent(1, first), manage(3, "kill", 3, [first])])).toEqual({
      [first]: "stopped",
    });
  });

  it("leaves subagents running when they are only listed, or killing them failed", () => {
    for (const steps of [
      [subagent(1, first), subagent(2, second), manage(3, "list")],
      [subagent(1, first), subagent(2, second), manage(3, "kill_all", 7)],
      [subagent(1, first), subagent(2, second), manage(3, "kill_all", 2)],
    ])
      expect(jobs(steps)).toEqual({ [first]: "started", [second]: "started" });
  });

  /** A task notice (step 101): its title, body, task and how it ended (114.4.5). */
  const notice = (
    idx: number,
    options: {
      title?: string;
      body?: string;
      task?: string;
      kind?: string;
      ended?: number;
      child?: string;
    },
  ) =>
    step(
      idx,
      ANTIGRAVITY_STEP.notice,
      protobuf([
        [
          114,
          [
            [
              2,
              [
                ...(options.title !== undefined ? [[1, options.title] as const] : []),
                ...(options.body !== undefined ? [[10, [[1, options.body]]] as const] : []),
              ],
            ],
            ...(options.kind !== undefined ? [[3, options.kind] as const] : []),
            [
              4,
              [
                ...(options.task !== undefined ? [[3, options.task] as const] : []),
                ...(options.ended !== undefined ? [[5, options.ended] as const] : []),
                ...(options.child !== undefined ? [[12, [[4, options.child]]] as const] : []),
              ],
            ],
          ],
        ],
      ]),
    );
  const cron = `${parent}/task-4`;
  const schedule = (status: number) =>
    tool(
      2,
      { name: "schedule", args: { Prompt: "say hi" }, task: cron, taskLabel: "cron (hourly)" },
      status,
    );

  it("keeps a schedule running through each of its triggers, with what it asked", () => {
    const tick = notice(5, {
      title: "cron (hourly): Cron trigger #2",
      body: "> say hi",
      task: cron,
      kind: "task_notification",
      ended: 3,
    });
    const entries = antigravityEntries([schedule(2), tick]);
    expect(entries.at(-1)).toMatchObject({
      kind: "status",
      text: "cron (hourly): Cron trigger #2",
      detail: "> say hi",
    });
    expect(entries.at(-1)?.job).toBeUndefined();
    expect(jobs([schedule(2), tick])).toEqual({ [cron]: "started" });
    // Its end still ends it.
    const completed = notice(9, {
      title: "cron (hourly): Cron schedule completed",
      task: cron,
      kind: "task_notification",
      ended: 3,
    });
    expect(jobs([schedule(2), tick, completed])).toEqual({ [cron]: "finished" });
  });

  it("marks a background task the agent cancelled as stopped, not finished", () => {
    const task = `${parent}/task-9`;
    const cancelled = notice(5, {
      title: "Search the repos was canceled",
      body: "Tool execution was canceled",
      task,
      kind: "task_notification",
      ended: 1,
    });
    expect(antigravityEntries([cancelled])[0]).toMatchObject({
      text: "Search the repos was canceled",
      detail: "Tool execution was canceled",
      job: task,
      jobState: "stopped",
    });
  });

  it("ends a subagent that failed, from the notice the system sends for it", () => {
    const failed = notice(5, {
      title: "Error Checker 1 (checker)",
      body: "The subagent Checker 1 (checker) stopped with an error.",
      task: "system",
      child: first,
    });
    expect(antigravityEntries([subagent(1, first), failed]).at(-1)).toMatchObject({
      kind: "status",
      text: "Error Checker 1 (checker)",
      detail: "The subagent Checker 1 (checker) stopped with an error.",
      failed: true,
      job: first,
      jobState: "failed",
    });
    // Any other system notice keeps what it says, and ends nothing.
    const other = notice(6, {
      title: "System Message",
      body: "[Notice] Something",
      task: "system",
      child: first,
    });
    const entries = antigravityEntries([subagent(1, first), other]);
    expect(entries.at(-1)).toMatchObject({
      text: "Background task · System Message",
      detail: "[Notice] Something",
    });
    expect(jobs([subagent(1, first), other])).toEqual({ [first]: "started" });
  });

  it("never shows a blank notice title", () => {
    for (const kind of ["task_notification", undefined]) {
      const [entry] = antigravityEntries([
        notice(5, { title: " \n ", task: `${parent}/task-1`, ...(kind && { kind }) }),
      ]);
      expect(entry?.text.trim()).toBeTruthy();
      expect(entry?.text).not.toMatch(/·\s*$/);
    }
  });
});

describe("Antigravity limits", () => {
  it("shows an edit of very many lines without overflowing the stack", () => {
    const before = "a\n".repeat(150_000);
    const after = "b\n".repeat(150_000);
    const entries = antigravityEntries([
      tool(0, {
        name: "edit_file",
        args: { Path: "/repo/big.txt", Cwd: "/repo", Target: before, Replacement: after },
      }),
    ]);
    expect(entries[0]?.text).toBe("Edit file · big.txt · +150000 −150000");
    expect(entries[0]?.truncated).toBe(true);
  });

  it("reads a list of edits beside an empty single-edit argument", () => {
    const entries = antigravityEntries([
      tool(0, {
        name: "edit_file",
        args: {
          Path: "/repo/a.ts",
          Cwd: "/repo",
          Target: null,
          Edits: [{ Target: "x", Replacement: "y" }],
        },
      }),
    ]);
    expect(entries[0]?.text).toBe("Edit file · a.ts · +1 −1");
  });

  it("keeps only the shown part of a large call's details between reads", () => {
    const parsed = parseAntigravityStep(
      tool(0, {
        name: "write_file",
        args: { Path: "/repo/big.txt", Content: "x\n".repeat(100_000) },
      }),
    );
    expect(parsed.kind).toBe("tool");
    if (parsed.kind !== "tool") return;
    expect(Buffer.byteLength(parsed.view.detail ?? "")).toBeLessThanOrEqual(8 * 1024);
    expect(parsed.view.truncated).toBe(true);
  });

  it("reads a negative exit code from a command's output when the step has no number for it", () => {
    const entries = rows([
      tool(0, {
        name: "run_command",
        args: { CommandLine: "sleep 99" },
        output: "Command exited with code -1.\n\nCommand output:\n",
      }),
    ]);
    expect(entries[1]).toMatchObject({ text: "Exited with code -1", failed: true });
  });

  it("names the model the owner switched to, as Antigravity words the change", () => {
    const change = (text: string) =>
      step(0, ANTIGRAVITY_STEP.context, protobuf([[103, [[1, text]]]]));
    expect(
      rows([
        change(
          "<USER_SETTINGS_CHANGE>\nThe user changed setting `Model Selection` from None to Gemini 9.1 Flash (High). No need to comment on this change if the user doesn't ask about it. If reporting what model you are, please use a human readable name instead of the exact string.\n</USER_SETTINGS_CHANGE>",
        ),
      ]),
    ).toEqual([{ kind: "status", text: "Model changed to Gemini 9.1 Flash (High)" }]);
  });
});
