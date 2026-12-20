import { appendFileSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentState } from "../src/backends/types.js";
import { openQuestion, QuestionWatch } from "../src/conversation/question-watch.js";
import type { ConversationReference } from "../src/conversation/reference.js";

const SESSION_ID = "0b6c9c7e-4f2a-4b8e-9c1d-2a3b4c5d6e7f";
const line = (value: unknown) => `${JSON.stringify(value)}\n`;
const userText = (text: string) =>
  line({ type: "user", message: { role: "user", content: text }, sessionId: SESSION_ID });
const assistantText = (text: string) =>
  line({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text }] } });
const ask = (id: string, name = "AskUserQuestion") =>
  line({
    type: "assistant",
    message: {
      role: "assistant",
      content: [
        {
          type: "tool_use",
          id,
          name,
          input: { questions: [{ question: "Which?", options: [{ label: "A" }] }] },
        },
      ],
    },
  });
const result = (id: string, text = "User answered") =>
  line({
    type: "user",
    message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: text }] },
  });
const bash = (id: string) =>
  line({
    type: "assistant",
    message: {
      role: "assistant",
      content: [{ type: "tool_use", id, name: "Bash", input: { command: "ls" } }],
    },
  });

describe("openQuestion for Claude Code", () => {
  const open = (text: string) => openQuestion(text, "claude", true);
  it("finds an AskUserQuestion or ExitPlanMode call with no result", () => {
    expect(open(userText("hi") + ask("toolu_1"))).toBe("toolu_1");
    expect(open(userText("plan") + ask("toolu_2", "ExitPlanMode"))).toBe("toolu_2");
  });
  it("closes on its result, a declined answer included", () => {
    expect(open(ask("toolu_1") + result("toolu_1"))).toBeNull();
    expect(open(ask("toolu_1") + result("toolu_1", "The user doesn't want to proceed"))).toBeNull();
  });
  it("closes on a later prompt or interruption", () => {
    expect(open(ask("toolu_1") + userText("never mind"))).toBeNull();
    expect(
      open(
        ask("toolu_1") +
          line({
            type: "user",
            message: { content: [{ type: "text", text: "[Request interrupted by user]" }] },
          }),
      ),
    ).toBeNull();
  });
  it("keeps the newest of two questions, and ignores other tools and their results", () => {
    expect(open(ask("toolu_1") + result("toolu_1") + ask("toolu_2"))).toBe("toolu_2");
    expect(open(ask("toolu_1") + bash("toolu_3") + result("toolu_3"))).toBe("toolu_1");
  });
  it("does not take a numbered list in a reply, or a question tool named only in text", () => {
    expect(open(userText("go") + assistantText("1. Apple\n2. Banana\n3. Cherry"))).toBeNull();
    expect(open(assistantText('I will call AskUserQuestion: {"type":"tool_use"}'))).toBeNull();
  });
  it("ignores sidechain and meta records", () => {
    expect(
      open(
        line({
          type: "assistant",
          isSidechain: true,
          message: { content: [{ type: "tool_use", id: "toolu_9", name: "AskUserQuestion" }] },
        }),
      ),
    ).toBeNull();
    expect(
      open(ask("toolu_1") + line({ type: "user", isMeta: true, message: { content: "caveat" } })),
    ).toBe("toolu_1");
  });
  it("skips a cut first line and an unfinished last one", () => {
    const text = ask("toolu_1");
    expect(openQuestion(text.slice(5) + ask("toolu_2"), "claude")).toBe("toolu_2");
    expect(openQuestion(`\n${ask("toolu_1")}${ask("toolu_2").slice(0, 40)}`, "claude")).toBe(
      "toolu_1",
    );
  });
});

describe("openQuestion for Codex", () => {
  const item = (payload: unknown) => line({ type: "response_item", payload });
  const event = (payload: unknown) => line({ type: "event_msg", payload });
  const call = (id: string, name = "request_user_input") =>
    item({ type: "function_call", name, call_id: id, arguments: "{}" });
  const open = (text: string) => openQuestion(text, "codex", true);
  it("finds request_user_input with no output, and not the async kind", () => {
    expect(open(call("call_1"))).toBe("call_1");
    expect(open(call("call_1", "request_user_input_async"))).toBeNull();
  });
  it("closes on its output, a new prompt or the turn's end", () => {
    expect(open(call("call_1") + item({ type: "function_call_output", call_id: "call_1" }))).toBe(
      null,
    );
    expect(open(call("call_1") + event({ type: "user_message", message: "x" }))).toBeNull();
    expect(open(call("call_1") + event({ type: "turn_aborted" }))).toBeNull();
    expect(open(call("call_1") + event({ type: "task_complete" }))).toBeNull();
  });
});

describe("QuestionWatch", () => {
  let dir: string;
  let file: string;
  let watch: QuestionWatch;
  let enabled: boolean;
  let references: number;
  const activity: number[] = [];
  const questions: (string | null)[] = [];
  const reference: ConversationReference = {
    agent: "claude",
    kind: "id",
    value: SESSION_ID,
    owner: "owner-1",
  };
  const state = (s: AgentState, agent = "Claude Code") =>
    watch.onAgentState({ type: "agent-state", sessionId: "herdr:a", state: s, agent, at: 0 });

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "question-watch-"));
    file = join(dir, `${SESSION_ID}.jsonl`);
    writeFileSync(file, userText("first") + assistantText("done"));
    enabled = true;
    references = 0;
    activity.length = 0;
    questions.length = 0;
    watch = new QuestionWatch({
      enabled: () => enabled,
      reference: async () => {
        references++;
        return reference;
      },
      locator: {
        locate: async () => ({
          status: "candidate",
          candidate: { agent: "claude", path: file, session: SESSION_ID },
        }),
      },
      activity: () => activity.push(Date.now()),
      question: (_id, call) => questions.push(call),
      gapMs: 20,
    });
  });
  afterEach(() => {
    watch.stop();
    rmSync(dir, { recursive: true, force: true });
  });

  it("says when a question call is written while the terminal reports done", async () => {
    state("working");
    state("done");
    await vi.waitFor(() => expect(references).toBeGreaterThan(0));
    // The first read sets where the transcript ends; it is not new activity.
    await new Promise((r) => setTimeout(r, 100));
    expect(activity).toEqual([]);
    expect(questions).toEqual([]);

    appendFileSync(file, userText("second prompt"));
    await vi.waitFor(() => expect(activity.length).toBeGreaterThan(0));
    appendFileSync(file, ask("toolu_1"));
    await vi.waitFor(() => expect(questions).toEqual(["toolu_1"]));
    appendFileSync(file, result("toolu_1", "User declined"));
    await vi.waitFor(() => expect(questions).toEqual(["toolu_1", null]));
  });

  it("finds a question already open when the agent stops, and locates the transcript once", async () => {
    appendFileSync(file, ask("toolu_1"));
    state("done");
    await vi.waitFor(() => expect(questions).toEqual(["toolu_1"]));
    const proofs = references;
    // Working closes the watch and its question; stopping again reuses the found file.
    state("working");
    expect(questions).toEqual(["toolu_1", null]);
    state("done");
    await vi.waitFor(() => expect(questions).toEqual(["toolu_1", null, "toolu_1"]));
    expect(references).toBe(proofs);
  });

  it("finds the transcript again when the file it found went away while the agent worked", async () => {
    state("done");
    await vi.waitFor(() => expect(references).toBeGreaterThan(0));
    // Watching: the found file's growth is seen.
    await new Promise((r) => setTimeout(r, 100));
    appendFileSync(file, userText("second prompt"));
    await vi.waitFor(() => expect(activity.length).toBeGreaterThan(0));
    const proofs = references;
    state("working");
    // Moved while the watch was paused, so watching the old path fails at once.
    const moved = join(dir, "moved", `${SESSION_ID}.jsonl`);
    mkdirSync(dirname(moved));
    renameSync(file, moved);
    file = moved;
    state("done");
    await vi.waitFor(() => expect(references).toBeGreaterThan(proofs));
    await new Promise((r) => setTimeout(r, 100));
    appendFileSync(file, ask("toolu_1"));
    await vi.waitFor(() => expect(questions).toEqual(["toolu_1"]));
  });

  it("watches nothing for other agents, or while conversations are off", async () => {
    state("done", "opencode");
    enabled = false;
    state("working");
    state("done");
    appendFileSync(file, ask("toolu_1"));
    await new Promise((r) => setTimeout(r, 150));
    expect(references).toBe(0);
    expect(questions).toEqual([]);
  });

  it("stops when conversations are turned off", async () => {
    state("done");
    await vi.waitFor(() => expect(references).toBeGreaterThan(0));
    appendFileSync(file, ask("toolu_1"));
    await vi.waitFor(() => expect(questions).toEqual(["toolu_1"]));
    enabled = false;
    watch.onEnabledChanged();
    expect(questions).toEqual(["toolu_1", null]);
    appendFileSync(file, userText("more"));
    await new Promise((r) => setTimeout(r, 150));
    expect(activity).toEqual([]);
  });
});
