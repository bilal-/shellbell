import { describe, expect, it } from "vitest";
import {
  TRANSCRIPT_DETAIL_BYTES,
  TRANSCRIPT_RECORD_BYTES,
  TRANSCRIPT_RECORD_ENTRIES,
  TRANSCRIPT_TEXT_BYTES,
  transcriptSessionId,
  transcriptTail,
  transcriptText,
} from "../src/conversation/transcript-entries.js";
import type { TranscriptAgent } from "../src/conversation/transcript-file.js";
import { TranscriptJsonl } from "../src/conversation/transcript-jsonl.js";
import { decodeTranscriptRecord, TranscriptHeader } from "../src/conversation/transcript-record.js";

const session = "11111111-1111-4111-8111-111111111111";
const other = "22222222-2222-4222-8222-222222222222";
const main = {
  uuid: "entry-1",
  parentUuid: null,
  sessionId: session,
  timestamp: "2026-10-21T10:00:00.000Z",
};
function decode(agent: TranscriptAgent, value: Record<string, unknown>, start = 0) {
  return decodeTranscriptRecord(agent, {
    kind: "record",
    start,
    end: start + Buffer.byteLength(JSON.stringify(value)) + 1,
    value,
  });
}
function claude(role: "user" | "assistant", content: unknown, extra: Record<string, unknown> = {}) {
  return decode("claude", {
    ...main,
    type: role,
    message: { role, id: "response-1", content },
    ...extra,
  });
}
function codex(payload: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  return decode("codex", { type: "response_item", payload, ...extra });
}

describe("internal-context format guards", () => {
  it("represents an empty Claude tool completion without an unsupported placeholder", () => {
    const record = claude("user", [{ type: "tool_result", tool_use_id: "call-empty" }]);
    expect(record.entries[0]).toMatchObject({ kind: "tool-result", detail: "", collapsed: true });
    expect(record.node?.resultsOnly).toBe(true);
  });
  it.each(
    [null, [], { toString: 0, valueOf: 0 }, { type: "reasoning" }].map((value) => ({ value })),
  )("treats non-string type fields as unknown without coercion: %j", ({ value: type }) => {
    for (const record of [
      decode("claude", { type }),
      decode("codex", { type }),
      decode("codex", { type: "event_msg", payload: { type } }),
      decode("codex", { type: "response_item", payload: { type } }),
    ])
      expect(record.entries[0]?.kind).toBe("unsupported");
  });
  it.each(["analysis", "unknown-channel"])(
    "does not expose Claude compaction in channel %s",
    (channel) => {
      const record = claude("assistant", "SECRET", {
        isCompactSummary: true,
        message: { role: "assistant", channel, content: "SECRET" },
      });
      expect(JSON.stringify(record.entries)).not.toContain("SECRET");
      expect(record.node?.mainMessage).toBe(false);
    },
  );
  it("does not expose meta compaction summaries", () => {
    const record = claude("user", "SECRET", { isCompactSummary: true, isMeta: true });
    expect(record.entries).toEqual([]);
    expect(record.node?.mainMessage).toBe(false);
  });
  it.each([
    { role: "unknown" },
    { role: "assistant", phase: "analysis" },
    { role: "assistant", channel: "future-channel" },
  ])("does not bypass Codex role/phase/channel guards for compaction: %j", (fields) => {
    const record = codex(
      { type: "message", ...fields, content: [{ type: "output_text", text: "SECRET" }] },
      {
        metadata: { compaction_output: true },
      },
    );
    expect(record.entries[0]?.kind).toBe("unsupported");
    expect(JSON.stringify(record.entries)).not.toContain("SECRET");
  });
  it("marks recognized legacy rollbacks as invalidating history", () => {
    expect(
      decode("codex", { type: "event_msg", payload: { type: "thread_rolled_back", num_turns: 1 } }),
    ).toMatchObject({ kind: "unsupported", invalidates: true });
  });
});

describe("bounded transcript text", () => {
  it.each(["plain", "éééé", "世界世界", "🐈🐈🐈", "a\ud800b\udc00c"])(
    "caps UTF-8 without splitting codepoints: %s",
    (value) => {
      for (let limit = 0; limit < 16; limit++) {
        const result = transcriptText(value, limit);
        expect(Buffer.byteLength(result.text)).toBeLessThanOrEqual(limit);
        expect(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(result.text))).toBe(
          result.text,
        );
        expect(result.text).not.toMatch(/[\ud800-\udfff](?![\udc00-\udfff])/u);
      }
    },
  );
  it("removes controls while retaining line breaks and tabs", () => {
    expect(transcriptText("a\0\x1b\x7f\u0085\tb\nc", 50)).toEqual({
      text: "a\tb\nc",
      truncated: false,
    });
    const result = transcriptText("\0".repeat(200_000), 10);
    expect(result).toEqual({ text: "", truncated: true });
  });
  it.each([-1, 1.5, Number.NaN, TRANSCRIPT_TEXT_BYTES + 1])(
    "rejects invalid budget %s",
    (limit) => {
      expect(() => transcriptText("private", limit)).toThrow("Invalid transcript text budget");
    },
  );
});

describe("Claude record decoding", () => {
  it("keeps graph links private and exposes only presentation fields", () => {
    const record = claude("assistant", [{ type: "text", text: "Hello" }], {
      parentUuid: "parent-1",
      cwd: "/private/project",
      arbitrary: "private metadata",
    });
    expect(record.entries).toEqual([{ id: "0:0", kind: "assistant", text: "Hello" }]);
    expect(record.node).toMatchObject({
      id: "entry-1",
      parent: "parent-1",
      session,
      role: "assistant",
      response: "response-1",
      scope: "main",
      meta: false,
      compact: false,
    });
    expect(JSON.stringify(record.entries)).not.toMatch(/private|parent-1|response-1|11111111/);
    expect(Object.isFrozen(record)).toBe(true);
    expect(Object.isFrozen(record.entries)).toBe(true);
    expect(Object.isFrozen(record.entries[0])).toBe(true);
    expect(Object.isFrozen(record.node)).toBe(true);
  });
  it("accepts text strings and arrays without merging different source entries", () => {
    expect(claude("user", "Question").entries[0]).toMatchObject({ kind: "user", text: "Question" });
    expect(
      claude("assistant", [
        { type: "text", text: "First" },
        { type: "text", text: "Second" },
      ]).entries.map((entry) => entry.text),
    ).toEqual(["First", "Second"]);
  });
  it("caps tool previews and retains call/result associations outside presentation", () => {
    const call = claude("assistant", [
      {
        type: "tool_use",
        id: "tool-1",
        name: "Read",
        input: {
          file_path: "example.ts",
          ignored: { private: "do not serialize the whole object" },
        },
      },
    ]);
    expect(call.entries[0]).toEqual({
      id: "0:0",
      kind: "tool-call",
      text: "Read · example.ts",
      collapsed: true,
      link: "tool-1",
      at: 1792576800000,
    });
    expect(call.node?.calls).toEqual([{ id: "tool-1", entry: "0:0" }]);
    const result = claude(
      "user",
      [
        {
          type: "tool_result",
          tool_use_id: "tool-1",
          is_error: true,
          content: [{ type: "text", text: "No file" }],
        },
      ],
      { sourceToolAssistantUUID: "entry-call" },
    );
    expect(result.entries[0]).toMatchObject({
      kind: "tool-result",
      text: "Tool error",
      detail: "No file",
      collapsed: true,
    });
    expect(result.node).toMatchObject({
      results: [{ id: "tool-1", entry: "0:0" }],
      resultsOnly: true,
      sourceAssistant: "entry-call",
    });
    expect(JSON.stringify(result.entries)).not.toContain("entry-call");
  });
  it("summarizes a tool call on one line and keeps longer arguments in details", () => {
    const call = (input: unknown) =>
      claude("assistant", [{ type: "tool_use", id: "tool-2", name: "Bash", input }]).entries[0];
    expect(call({ command: "git status", description: "Show status" })).toEqual({
      id: "0:0",
      kind: "tool-call",
      text: "Bash · git status",
      collapsed: true,
      link: "tool-2",
      at: 1792576800000,
    });
    expect(call({ command: "cd app\npnpm test" })).toMatchObject({
      text: "Bash · cd app…",
      detail: "command: cd app\npnpm test",
    });
    const long = "x".repeat(300);
    const entry = call({ command: long });
    expect(entry?.text).toBe(`Bash · ${"x".repeat(120)}…`);
    expect(entry?.detail).toBe(`command: ${long}`);
    expect(entry?.truncated).toBeUndefined();
    expect(call({ command: "y".repeat(9000) })?.truncated).toBe(true);
  });
  it("does not serialize deeply nested or arbitrary tool arguments", () => {
    const input: Record<string, unknown> = { unexpected: { secret: "private nested value" } };
    input.cycle = input;
    // A parsed JSONL record cannot contain a cycle; the argument preview still doesn't recurse.
    const record = decodeTranscriptRecord("claude", {
      start: 0,
      end: 100,
      kind: "record",
      value: {
        ...main,
        type: "assistant",
        message: { role: "assistant", content: [{ type: "tool_use", name: "Tool", input }] },
      },
    });
    expect(record.entries[0]).toMatchObject({
      text: "Tool",
      detail: "Structured arguments omitted.",
    });
    expect(record.entries[0]?.truncated).toBeUndefined();
    expect(JSON.stringify(record.entries)).not.toContain("private nested");
  });
  it("retains distinct subagent grouping evidence without showing its identifiers", () => {
    const record = claude("assistant", "Child answer", {
      isSidechain: true,
      agentId: "child-agent",
      sessionId: other,
    });
    expect(record.node).toMatchObject({ scope: "side:child-agent", session: other });
    expect(JSON.stringify(record.entries)).not.toContain("child-agent");
    expect(claude("assistant", "Team", { teamName: "reviewers" }).node?.scope).toBe(
      "side:reviewers",
    );
  });
  it("retains invisible metadata links for branch traversal", () => {
    const record = claude("user", "INTERNAL CONTEXT", { isMeta: true, parentUuid: "previous" });
    expect(record.entries).toEqual([]);
    expect(record.node).toMatchObject({ parent: "previous", meta: true });
    const progress = decode("claude", {
      ...main,
      type: "progress",
      parentUuid: "previous",
      data: { text: "private progress metadata" },
    });
    expect(progress.entries).toEqual([]);
    expect(progress.node).toMatchObject({ role: "other", parent: "previous" });
  });
  it("shows thinking only as Claude Code does and omits a legacy analysis channel", () => {
    const record = claude("assistant", [
      { type: "redacted_thinking", data: "ENCRYPTED" },
      { type: "text", text: "Visible" },
    ]);
    expect(record.entries.map((entry) => entry.text)).toEqual(["Thinking", "Visible"]);
    expect(JSON.stringify(record.entries)).not.toContain("ENCRYPTED");
    const analysis = claude("assistant", [], {
      message: { role: "assistant", channel: "analysis", content: "HIDDEN" },
    });
    expect(analysis.entries).toEqual([]);
    expect(analysis.node?.meta).toBe(true);
  });
  it("groups summaries and does not follow a logical compaction parent", () => {
    const summary = claude("user", "A concise summary", {
      isCompactSummary: true,
      logicalParentUuid: "old-branch",
    });
    expect(summary.kind).toBe("compaction");
    expect(summary.entries[0]).toMatchObject({
      kind: "group",
      text: "Conversation summary",
      detail: "A concise summary",
      collapsed: true,
    });
    expect(summary.node).toMatchObject({ compact: true, parent: null });
    expect(JSON.stringify(summary)).not.toContain("old-branch");
    const boundary = decode("claude", { ...main, type: "system", subtype: "compact_boundary" });
    expect(boundary.kind).toBe("compaction");
    // One line, as on Claude Code's own screen.
    expect(boundary.entries).toEqual([
      expect.objectContaining({ kind: "status", text: "Conversation compacted" }),
    ]);
  });

  it("shows the notices Claude Code prints between turns", () => {
    const system = (subtype: string, extra: Record<string, unknown> = {}) =>
      decode("claude", { ...main, type: "system", subtype, ...extra });
    const texts = (record: ReturnType<typeof system>) => record.entries.map((entry) => entry.text);
    expect(texts(system("turn_duration", { durationMs: 36_400 }))).toEqual(["Worked for 36s"]);
    expect(texts(system("turn_duration", { durationMs: 139_137 }))).toEqual(["Worked for 2m 19s"]);
    expect(texts(system("turn_duration", { durationMs: 3_960_000 }))).toEqual(["Worked for 1h 6m"]);
    expect(
      texts(
        system("away_summary", {
          content: "We fixed the build. Next: release notes. (turn off recaps in /config)",
        }),
      ),
    ).toEqual(["Recap: We fixed the build. Next: release notes."]);
    expect(
      texts(system("informational", { content: "Usage limit reached · resets at 2:10pm" })),
    ).toEqual(["Usage limit reached · resets at 2:10pm"]);
    expect(
      texts(system("scheduled_task_fire", { content: "Running scheduled task (Nov 26 12:44am)" })),
    ).toEqual(["Running scheduled task (Nov 26 12:44am)"]);
    const command = system("local_command", {
      content:
        "<command-name>/artifacts</command-name>\n<command-message>artifacts</command-message>\n<command-args></command-args>",
    });
    expect(command.entries).toEqual([
      expect.objectContaining({ kind: "user", text: "/artifacts" }),
    ]);
    expect(system("turn_duration", { durationMs: 1000 }).kind).toBe("status");
    // Hook bookkeeping and notices with nothing to say stay quiet, as do subagents' notices.
    expect(system("stop_hook_summary", { hookCount: 2 }).entries).toEqual([]);
    expect(system("informational", { content: "  " }).entries).toEqual([]);
    expect(system("turn_duration", { durationMs: 1000, isSidechain: true }).entries).toEqual([]);
    expect(system("turn_duration", { durationMs: 1000, isMeta: true }).entries).toEqual([]);
  });
  it.each([
    { type: "ai-title", aiTitle: "SECRET" },
    { type: "agent-name", agentName: "SECRET" },
    { type: "agent-setting", agentSetting: "SECRET" },
    { type: "mode", mode: "SECRET" },
    { type: "permission-mode", permissionMode: "SECRET" },
    { type: "atis-latch", atis: "SECRET" },
    { type: "cost-state", cost: "SECRET" },
    { type: "api-request", params: "SECRET" },
    { type: "api-request-blob", message: { role: "assistant", content: "SECRET" } },
    { type: "api-request-shape", shape: "SECRET" },
  ])("hides Claude Code session bookkeeping: $type", (fields) => {
    const record = decode("claude", { sessionId: main.sessionId, ...fields });
    expect(record.kind).toBe("ignored");
    expect(record.entries).toEqual([]);
  });
  it("shows server-run tools such as web search as tool calls and results", () => {
    const record = claude("assistant", [
      { type: "server_tool_use", id: "srv-1", name: "web_search", input: { query: "terms" } },
      {
        type: "web_search_tool_result",
        tool_use_id: "srv-1",
        content: [{ type: "web_search_result" }],
      },
      { type: "tool_search_tool_result", tool_use_id: "srv-2", content: { tools: ["SECRET"] } },
    ]);
    expect(record.entries.map((entry) => [entry.kind, entry.text])).toEqual([
      ["tool-call", "web_search · terms"],
      ["tool-result", "Tool result"],
      ["tool-result", "Tool result"],
    ]);
    expect(JSON.stringify(record.entries)).not.toContain("SECRET");
  });
  it("marks unknown records and blocks without forwarding arbitrary fields", () => {
    const unknown = decode("claude", {
      type: "future-message",
      message: { role: "assistant", content: "SECRET" },
    });
    expect(unknown.kind).toBe("unsupported");
    expect(unknown.entries[0]?.kind).toBe("unsupported");
    const block = claude("assistant", [{ type: "future-block", text: "SECRET" }]);
    expect(JSON.stringify([unknown.entries, block.entries])).not.toContain("SECRET");
  });
  it("passes over a new bookkeeping type with no message, such as tools-used in 2.1.316", () => {
    for (const value of [
      { type: "tools-used", sessionId: session, tools: ["Bash", "Edit"] },
      { type: "future-bookkeeping", payload: { count: 2 } },
    ]) {
      const record = decode("claude", value);
      expect(record.kind).toBe("ignored");
      expect(record.entries).toEqual([]);
    }
  });
  it("refuses malformed message envelopes and labels media without copying it", () => {
    const mismatch = claude("assistant", [], { message: { role: "user", content: "SECRET" } });
    expect(mismatch.kind).toBe("unsupported");
    expect(mismatch.node?.mainMessage).toBe(false);
    expect(JSON.stringify(mismatch.entries)).not.toContain("SECRET");
    const media = claude("user", [
      { type: "image", source: { data: "SECRET" } },
      { type: "document", source: { data: "SECRET" } },
    ]);
    expect(media.entries.every((entry) => entry.text === "Non-text content omitted")).toBe(true);
    expect(JSON.stringify(media.entries)).not.toContain("SECRET");
  });
});

describe("record resource bounds and framing", () => {
  it.each(["claude", "codex"] as const)(
    "bounds entries and serialized bytes for %s before handing data to a projector",
    (agent) => {
      const content = Array.from({ length: 60 }, () => ({
        type: agent === "claude" ? "text" : "output_text",
        text: '\\"\n'.repeat(180),
      }));
      const record =
        agent === "claude"
          ? claude("assistant", content)
          : codex({ type: "message", role: "assistant", content });
      expect(record.entries.length).toBeLessThanOrEqual(TRANSCRIPT_RECORD_ENTRIES);
      expect(Buffer.byteLength(JSON.stringify(record.entries))).toBeLessThanOrEqual(
        TRANSCRIPT_RECORD_BYTES,
      );
      expect(record.entries.at(-1)).toMatchObject({ kind: "status", truncated: true });
      expect(
        record.entries.every((entry) => Buffer.byteLength(entry.text) <= TRANSCRIPT_TEXT_BYTES),
      ).toBe(true);
    },
  );
  it("caps an individually large message and tool result, with visible truncation", () => {
    const text = "x".repeat(40_000);
    const message = claude("assistant", text);
    expect(message.entries[0]).toMatchObject({ kind: "assistant", truncated: true });
    expect(Buffer.byteLength(message.entries[0]!.text)).toBe(TRANSCRIPT_TEXT_BYTES);
    const result = codex({ type: "function_call_output", output: text });
    expect(result.entries[0]).toMatchObject({ kind: "tool-result", truncated: true });
    expect(Buffer.byteLength(result.entries[0]!.detail!)).toBe(1024);
  });
  it("keeps the end of a failed tool result and the start of a successful one", () => {
    const output = (end: string) => `${"line\n".repeat(4000)}${end}`;
    const failed = claude("user", [
      {
        type: "tool_result",
        tool_use_id: "t1",
        is_error: true,
        content: output("FAILED: 2 tests"),
      },
    ]).entries[0]!;
    expect(failed).toMatchObject({ text: "Tool error", truncated: true });
    expect(failed.detail!.endsWith("FAILED: 2 tests")).toBe(true);
    expect(Buffer.byteLength(failed.detail!)).toBe(TRANSCRIPT_DETAIL_BYTES);
    const passed = claude("user", [
      { type: "tool_result", tool_use_id: "t2", content: [{ type: "text", text: output("ok") }] },
    ]).entries[0]!;
    expect(passed.detail!.startsWith("line\nline")).toBe(true);
    expect(Buffer.byteLength(passed.detail!)).toBe(1024);
    const short = claude("user", [
      { type: "tool_result", tool_use_id: "t3", is_error: true, content: "No file" },
    ]).entries[0]!;
    expect(short).toMatchObject({ detail: "No file" });
    expect(short.truncated).toBeUndefined();
  });
  it("keeps whole characters and drops controls at the cut end of a tail", () => {
    expect(transcriptTail("ab\u0007🐈c", 5)).toEqual({ text: "🐈c", truncated: true });
    expect(transcriptTail("abc", 3)).toEqual({ text: "abc", truncated: false });
    expect(transcriptTail("\udc00x", 4)).toEqual({ text: "�x", truncated: false });
  });
  it("keeps array results within one aggregate budget including separators and Unicode", () => {
    const record = codex({
      type: "function_call_output",
      output: Array.from({ length: 50 }, () => ({ type: "input_text", text: "🐈".repeat(200) })),
    });
    expect(Buffer.byteLength(record.entries[0]!.detail!)).toBeLessThanOrEqual(
      TRANSCRIPT_DETAIL_BYTES,
    );
    expect(record.entries[0]?.truncated).toBe(true);
  });
  it("does not interpret an input beyond the framing byte limit", () => {
    const record = claude("assistant", "PRIVATE ".repeat(20_000));
    expect(record.kind).toBe("skipped");
    expect(record.entries[0]?.truncated).toBe(true);
    expect(JSON.stringify(record.entries)).not.toContain("PRIVATE");
  });
  it("reports a bounded notice for each framing failure without including the failed bytes", () => {
    for (const reason of [
      "partial-prefix",
      "line-too-large",
      "invalid-utf8",
      "invalid-json",
    ] as const) {
      const record = decodeTranscriptRecord("claude", {
        kind: "skipped",
        start: 4,
        end: 200_000,
        reason,
      });
      expect(record).toMatchObject({ start: 4, end: 200_000, kind: "skipped" });
      expect(record.entries).toHaveLength(1);
      expect(record.entries[0]?.truncated).toBe(true);
    }
  });
  it("waits for a complete JSONL line before a record is available", () => {
    const decoder = new TranscriptJsonl();
    const value = { ...main, type: "user", message: { role: "user", content: "Question" } };
    const bytes = Buffer.from(JSON.stringify(value));
    expect(decoder.push(bytes).lines).toEqual([]);
    const lines = decoder.push(Buffer.from("\n")).lines;
    expect(lines).toHaveLength(1);
    expect(decodeTranscriptRecord("claude", lines[0]!).entries[0]?.text).toBe("Question");
    decoder.close();
  });
  it("rejects unsupported agents and invalid byte ranges", () => {
    const line = { kind: "record" as const, start: 0, end: 1, value: {} };
    expect(() => decodeTranscriptRecord("unknown" as TranscriptAgent, line)).toThrow(
      "Unsupported transcript agent",
    );
    for (const [start, end] of [
      [-1, 1],
      [1, 1],
      [2, 1],
      [0, Number.NaN],
      [0, 1.5],
    ]) {
      expect(() => decodeTranscriptRecord("claude", { ...line, start: start!, end: end! })).toThrow(
        "Invalid transcript record range",
      );
    }
  });
  it("does not accept control suffixes in private graph and session identities", () => {
    expect(transcriptSessionId(`${session}\n`)).toBeNull();
    const record = claude("assistant", "Answer", { uuid: "entry\n" });
    expect(record.node).toBeUndefined();
    expect(record.kind).toBe("unsupported");
    expect(
      claude("assistant", "Answer", { timestamp: "2026-10-21T10:00:00Z\n" }).node?.timestamp,
    ).toBeNull();
  });
});

describe("Codex canonical file header", () => {
  it.each([
    { history_mode: "paginated", history_base: { path: "/private/other.jsonl", ordinal: 3 } },
    { history_mode: "future" },
    { history_mode: null },
    { history_base: { path: "/private/other.jsonl", ordinal: 12 } },
    { subagent_history_start_ordinal: 0 },
    { subagent_history_start_ordinal: 42 },
  ])("rejects unsupported inherited/paginated history without exposing metadata: %j", (fields) => {
    const record = decode("codex", { type: "session_meta", payload: { id: session, ...fields } });
    const proof = new TranscriptHeader(session);
    proof.observe(record);
    expect(proof.status).toBe("unsupported");
    expect(record.supported).toBe(false);
    expect(JSON.stringify(record)).not.toContain("/private/");
  });
  it("accepts a self-contained paginated header from current Codex", () => {
    const proof = new TranscriptHeader(session);
    proof.observe(
      decode("codex", {
        type: "session_meta",
        payload: { id: session, history_mode: "paginated", history_base: null },
      }),
    );
    expect(proof.status).toBe("verified");
  });
  it("shows typed prompts from paginated files but not harness context", () => {
    const prompt = (metadata: Record<string, unknown>, text = "Fix the build") =>
      decode("codex", {
        type: "response_item",
        payload: { type: "message", role: "user", content: [{ type: "input_text", text }] },
        metadata,
      });
    const typed = {
      retained_source: { id: { role: "user", message_id: "m1" }, complete: true },
      client_authored: false,
      user_input_order: 3,
    };
    expect(prompt(typed).entries).toEqual([
      expect.objectContaining({ kind: "user", text: "Fix the build" }),
    ]);
    expect(prompt({}, "# AGENTS.md instructions").entries).toEqual([]);
    expect(prompt({ ...typed, user_input_order: undefined }).entries).toEqual([]);
    expect(prompt({ ...typed, client_authored: true }).entries).toEqual([]);
    expect(prompt({ ...typed, retained_source: { id: { role: "assistant" } } }).entries).toEqual(
      [],
    );
  });
  it("accepts an explicit self-contained legacy header", () => {
    const proof = new TranscriptHeader(session);
    proof.observe(
      decode("codex", {
        type: "session_meta",
        payload: {
          id: session,
          history_mode: "legacy",
          history_base: null,
          subagent_history_start_ordinal: null,
        },
      }),
    );
    expect(proof.status).toBe("verified");
  });
  const header = (id: unknown, start = 0) =>
    decode(
      "codex",
      {
        type: "session_meta",
        payload: {
          id,
          session_id: other,
          cwd: "/private/project",
          creator_user_id: "PRIVATE ACCOUNT",
        },
      },
      start,
    );
  it("verifies the native thread ID, not a root session_id, and exposes no source metadata", () => {
    const proof = new TranscriptHeader(session);
    expect(proof.status).toBe("pending");
    const record = header(session);
    proof.observe(record);
    expect(proof.status).toBe("verified");
    expect(record.entries).toEqual([]);
    expect(JSON.stringify(record)).not.toMatch(/private|ACCOUNT|22222222/);
  });
  it("ignores inherited fork metadata after the canonical first header", () => {
    const proof = new TranscriptHeader(session);
    proof.observe(header(session));
    proof.observe(header(other, 200));
    expect(proof.status).toBe("verified");
  });
  it("never lets later matching metadata repair an initial mismatch", () => {
    const proof = new TranscriptHeader(session);
    proof.observe(header(other));
    proof.observe(header(session, 200));
    expect(proof.status).toBe("mismatch");
  });
  it("refuses tail-only metadata, malformed identities or an unsupported initial record", () => {
    for (const record of [
      header(session, 200),
      header("not-a-uuid"),
      decode("codex", { type: "unknown", private: "PRIVATE" }),
    ]) {
      const proof = new TranscriptHeader(session);
      proof.observe(record);
      proof.observe(header(session));
      expect(proof.status).toBe("unsupported");
    }
  });
  it("does not revive after its generation is closed", () => {
    const proof = new TranscriptHeader(session);
    proof.observe(header(session));
    proof.close();
    proof.observe(header(session));
    expect(proof.status).toBe("closed");
    expect(() => new TranscriptHeader("private invalid ID")).toThrow(
      "Invalid transcript session identity",
    );
  });
});

describe("Codex record decoding", () => {
  it("omits known legacy internal/duplicate events while keeping canonical content", () => {
    for (const type of [
      "thread_settings_applied",
      "thread_goal_updated",
      "context_compacted",
      "patch_apply_end",
      "mcp_tool_call_end",
      "web_search_end",
      "image_generation_end",
      "item_completed",
    ])
      expect(
        decode("codex", {
          type: "event_msg",
          payload: { type, message: "INTERNAL", item: { text: "DUPLICATE" } },
        }).entries,
      ).toEqual([]);
    // Built-in steps with no result record in the transcript are one-line work, not calls:
    // the phone pairs results with calls in order, so a call that is never answered would
    // take the next tool's result.
    for (const [type, kind] of [
      ["local_shell_call", "group"],
      ["tool_search_call", "tool-call"],
      ["web_search_call", "group"],
      ["image_generation_call", "group"],
    ] as const) {
      const record = codex({ type, content: "PRIVATE", internal: { path: "/private" } });
      expect(record.entries[0]).toMatchObject({ kind, collapsed: true });
      expect(JSON.stringify(record)).not.toMatch(/PRIVATE|private/);
    }
    expect(codex({ type: "tool_search_output", content: "PRIVATE" }).entries[0]).toMatchObject({
      kind: "tool-result",
      text: "Tool search result",
      collapsed: true,
    });
    const records = [
      decode("codex", {
        type: "event_msg",
        payload: { type: "sub_agent_activity", agent_id: "PRIVATE" },
      }),
    ];
    for (const record of records) {
      expect(record.entries[0]).toMatchObject({
        kind: "group",
        text: "Subagent activity",
        collapsed: true,
      });
      expect(JSON.stringify(record)).not.toContain("PRIVATE");
    }
  });
  it.each(["environment_context", "future-context", null])(
    "does not display user events with an unrecognized explicit kind: %s",
    (kind) => {
      expect(
        decode("codex", {
          type: "event_msg",
          payload: { type: "user_message", kind, message: "INTERNAL" },
        }).entries,
      ).toEqual([]);
      expect(
        decode("codex", {
          type: "event_msg",
          payload: { type: "user_message", kind: "plain", message: "Question" },
        }).entries[0]?.text,
      ).toBe("Question");
    },
  );
  it.each([
    "user_instructions",
    "environment_context",
    "environments_instructions",
    "apps_instructions",
    "skills_instructions",
    "plugins_instructions",
    "tools",
    "collaboration_mode",
    "multi_agent_mode",
    "realtime_conversation",
    "context_window",
    "context_window_guidance",
  ])("omits harness user-role context in %s blocks", (tag) => {
    const record = codex({
      type: "message",
      role: "user",
      content: [
        {
          type: "input_text",
          text: `<${tag}>PRIVATE CONTEXT</${tag}>`,
        },
      ],
    });
    expect(record.entries).toEqual([]);
  });
  it("uses the legacy display-input event once without duplicating its model-context response item", () => {
    const duplicate = codex({
      type: "message",
      role: "user",
      content: [{ type: "input_text", text: "Actual question" }],
    });
    const event = decode("codex", {
      type: "event_msg",
      payload: {
        type: "user_message",
        message: "Actual question",
        images: ["PRIVATE IMAGE"],
        local_images: ["/private/image"],
      },
    });
    expect(duplicate.entries).toEqual([]);
    expect(event.entries).toEqual([{ id: "0:0", kind: "user", text: "Actual question" }]);
    expect(JSON.stringify(event)).not.toMatch(/PRIVATE|private/);
    expect(
      decode("codex", { type: "event_msg", payload: { type: "user_message", message: {} } })
        .entries[0]?.kind,
    ).toBe("unsupported");
  });
  it.each([{ inherited_user_message: true }, { delivered_assistant_message: "confirmed" }])(
    "omits inherited/delivered harness text: %j",
    (metadata) => {
      const record = codex(
        {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "INTERNAL" }],
        },
        { metadata },
      );
      expect(record.entries).toEqual([]);
    },
  );
  it("keeps stable partial answers visible", () => {
    const record = codex({
      type: "message",
      role: "assistant",
      phase: "partial_answer",
      content: [{ type: "output_text", text: "Partial answer" }],
    });
    expect(record.entries[0]).toMatchObject({ kind: "assistant", text: "Partial answer" });
  });
  it("previews only known fields from JSON function arguments", () => {
    const record = codex({
      type: "function_call",
      name: "exec",
      arguments: JSON.stringify({ cmd: "pwd", workdir: "/PRIVATE", internal: "SECRET" }),
    });
    expect(record.entries[0]).toMatchObject({ text: "exec · pwd" });
    expect(record.entries[0]?.truncated).toBeUndefined();
    expect(JSON.stringify(record)).not.toMatch(/PRIVATE|SECRET|workdir/);
    for (const args of ['{"secret":"PRIVATE"}', '{"broken":', '"PRIVATE"', '["PRIVATE"]'])
      expect(codex({ type: "function_call", arguments: args }).entries[0]).toMatchObject({
        text: "Tool",
        detail: "Structured arguments omitted.",
      });
  });
  it.each(["configuration_update", "compaction", "context_compaction"])(
    "omits internal response item %s",
    (type) => {
      expect(codex({ type, content: "INTERNAL" }).entries).toEqual([]);
    },
  );
  it("reads only known message content fields and keeps source metadata private", () => {
    const record = codex(
      {
        type: "message",
        role: "assistant",
        phase: "final_answer",
        content: [{ type: "output_text", text: "Answer", annotations: ["SECRET"] }],
        encrypted_content: "SECRET",
      },
      { metadata: { private: "SECRET" } },
    );
    expect(record.entries).toEqual([{ id: "0:0", kind: "assistant", text: "Answer" }]);
    expect(JSON.stringify(record)).not.toContain("SECRET");
  });
  it.each(["function_call", "custom_tool_call"])(
    "normalizes %s arguments as collapsed text",
    (type) => {
      const record = codex({ type, name: "exec", arguments: '{"cmd":"pwd"}', input: "pwd" });
      expect(record.entries[0]).toMatchObject({
        kind: "tool-call",
        text: "exec · pwd",
        collapsed: true,
      });
      expect(record.entries[0]?.detail).toBeUndefined();
    },
  );
  it.each(["function_call_output", "custom_tool_call_output"])(
    "reads string and text-array %s results",
    (type) => {
      expect(codex({ type, output: "result" }).entries[0]).toMatchObject({
        kind: "tool-result",
        detail: "result",
        collapsed: true,
      });
      const record = codex({
        type,
        output: [
          { type: "input_text", text: "first" },
          { type: "input_image", image_url: "SECRET" },
          { type: "input_text", text: "last" },
        ],
      });
      expect(record.entries[0]?.detail).toBe("first\n[Non-text content omitted]\nlast");
      expect(JSON.stringify(record)).not.toContain("SECRET");
    },
  );
  it.each([
    { type: "reasoning", summary: [{ text: "SECRET" }], encrypted_content: "SECRET" },
    { type: "additional_tools", tools: ["SECRET"] },
    { type: "message", role: "developer", content: [{ type: "input_text", text: "SECRET" }] },
    { type: "message", role: "system", content: [{ type: "input_text", text: "SECRET" }] },
    {
      type: "message",
      role: "assistant",
      channel: "analysis",
      content: [{ type: "output_text", text: "SECRET" }],
    },
  ])("omits model-internal record $type", (payload) => {
    expect(codex(payload).entries).toEqual([]);
  });
  it("does not duplicate message events or reveal reasoning event payloads", () => {
    for (const type of [
      "agent_message",
      "agent_reasoning",
      "agent_reasoning_raw_content",
      "token_count",
    ]) {
      expect(
        decode("codex", { type: "event_msg", payload: { type, message: "SECRET" } }).entries,
      ).toEqual([]);
    }
    expect(
      decode("codex", { type: "event_msg", payload: { type: "task_started", hidden: "SECRET" } })
        .entries,
    ).toEqual([]);
    // A turn ends with how long it took, as on Codex's own screen.
    const done = (extra: Record<string, unknown>) =>
      decode("codex", { type: "event_msg", payload: { type: "task_complete", ...extra } }).entries;
    expect(done({ duration_ms: 20_076 })).toEqual([
      expect.objectContaining({ kind: "status", text: "Worked for 20s" }),
    ]);
    expect(done({})).toEqual([]);
    expect(
      decode("codex", { type: "event_msg", payload: { type: "turn_aborted" } }).entries[0],
    ).toMatchObject({ kind: "status", text: "Interrupted" });
    const error = decode("codex", {
      type: "event_msg",
      payload: { type: "error", message: "PRIVATE ERROR" },
    });
    expect(error.entries[0]?.text).toBe("Agent reported an error");
    expect(JSON.stringify(error)).not.toContain("PRIVATE ERROR");
  });
  it("groups compaction without flattening duplicated replacement history", () => {
    const record = decode("codex", {
      type: "compacted",
      payload: {
        message: "Summary",
        replacement_history: [
          { type: "message", role: "user", content: [{ type: "input_text", text: "DUPLICATE" }] },
        ],
      },
    });
    expect(record.kind).toBe("compaction");
    expect(record.entries).toEqual([
      {
        id: "0:0",
        kind: "group",
        text: "Conversation summary",
        detail: "Summary",
        collapsed: true,
      },
    ]);
    expect(JSON.stringify(record)).not.toContain("DUPLICATE");
    const generated = codex(
      { type: "message", role: "assistant", content: [{ type: "output_text", text: "Summary" }] },
      { metadata: { compaction_output: true } },
    );
    expect(generated.kind).toBe("compaction");
    expect(generated.entries[0]?.collapsed).toBe(true);
  });
  it("groups inter-agent activity without interpreting unreviewed payloads", () => {
    const event = decode("codex", {
      type: "inter_agent_communication",
      payload: { unknown: "SECRET" },
    });
    expect(event.entries[0]).toMatchObject({
      kind: "group",
      text: "Subagent activity",
      collapsed: true,
    });
    expect(JSON.stringify(event)).not.toContain("SECRET");
  });
  it("uses explicit placeholders for unfamiliar phases, content, event and record kinds", () => {
    for (const record of [
      codex({
        type: "message",
        role: "assistant",
        phase: "future-phase",
        content: [{ type: "output_text", text: "SECRET" }],
      }),
      codex({
        type: "message",
        role: "assistant",
        content: [{ type: "future-content", text: "SECRET" }],
      }),
      decode("codex", { type: "event_msg", payload: { type: "future-event", text: "SECRET" } }),
      decode("codex", { type: "future-record", payload: { text: "SECRET" } }),
    ]) {
      expect(record.entries[0]?.kind).toBe("unsupported");
      expect(JSON.stringify(record.entries)).not.toContain("SECRET");
    }
  });
});

describe("Claude text written on the owner's behalf", () => {
  const shown = (content: unknown) =>
    claude("user", content).entries.map((entry) => [entry.kind, entry.text]);
  it("shows a background task notice as one line", () => {
    const notice =
      '<task-notification>\n<task-id>b1</task-id>\n<status>completed</status>\n<summary>Background command "Wait for CI" completed (exit code 0)</summary>\n</task-notification>';
    expect(shown(notice)).toEqual([
      ["status", 'Background command "Wait for CI" completed (exit code 0)'],
    ]);
    expect(shown([{ type: "text", text: notice }])).toEqual([
      ["status", 'Background command "Wait for CI" completed (exit code 0)'],
    ]);
    expect(shown("<task-notification><status>killed</status></task-notification>")).toEqual([
      ["status", "A background task finished"],
    ]);
  });
  it("shows slash and shell commands as the owner typed them", () => {
    expect(
      shown(
        "<command-name>/model</command-name>\n<command-message>model</command-message>\n<command-args>opus</command-args>",
      ),
    ).toEqual([["user", "/model opus"]]);
    expect(shown("<command-message>compact</command-message>")).toEqual([["user", "/compact"]]);
    expect(shown("<bash-input>git status</bash-input>")).toEqual([["user", "! git status"]]);
  });
  it("keeps the first line of command output and drops caveats and reminders", () => {
    expect(
      shown("<local-command-stdout>\n\nSet model to opus\nmore</local-command-stdout>"),
    ).toEqual([["status", "Set model to opus"]]);
    expect(shown("<bash-stdout></bash-stdout><bash-stderr>fatal: no repo</bash-stderr>")).toEqual([
      ["status", "fatal: no repo"],
    ]);
    expect(shown("<local-command-caveat>Caveat: generated</local-command-caveat>")).toEqual([]);
    expect(shown("<system-reminder>internal</system-reminder>")).toEqual([]);
  });
  it("leaves ordinary messages and the agent's own text alone", () => {
    expect(shown("Fix <b>this</b>")).toEqual([["user", "Fix <b>this</b>"]]);
    expect(
      claude("assistant", "<task-notification>x</task-notification>").entries[0],
    ).toMatchObject({ kind: "assistant" });
  });
});

describe("agent questions", () => {
  it("shows Codex's questions that don't wait, answered by the next message", () => {
    const record = decode("codex", {
      type: "response_item",
      payload: {
        type: "function_call",
        name: "request_user_input_async",
        call_id: "call-1",
        arguments: JSON.stringify({
          questions: [{ title: "Which file name should I use?", options: ["a.txt", "b.txt"] }],
        }),
      },
    });
    expect(record.entries).toEqual([
      expect.objectContaining({
        kind: "question",
        text: "Which file name should I use?",
        options: ["a.txt", "b.txt"],
        reply: "message",
      }),
    ]);
  });

  it("shows Claude Code's questions, answered on its menu, and several-choice ones without choices", () => {
    const record = claude("assistant", [
      {
        type: "tool_use",
        id: "toolu_1",
        name: "AskUserQuestion",
        input: {
          questions: [
            {
              question: "Which database should the cache use?",
              header: "Database",
              options: [
                { label: "PostgreSQL", description: "Relational" },
                { label: "SQLite", description: "Embedded" },
              ],
              multiSelect: false,
            },
            { question: "Which checks?", options: [{ label: "Lint" }], multiSelect: true },
          ],
        },
      },
    ]);
    expect(record.entries).toEqual([
      expect.objectContaining({
        kind: "question",
        text: "Which database should the cache use?",
        options: ["PostgreSQL", "SQLite"],
        reply: "menu",
      }),
      expect.objectContaining({ kind: "question", text: "Which checks?", reply: "menu" }),
    ]);
    expect(record.entries[1]).not.toHaveProperty("options");
    expect(record.node?.calls).toHaveLength(1);
  });

  it("shows a malformed question tool as an ordinary step", () => {
    const record = decode("codex", {
      type: "response_item",
      payload: { type: "function_call", name: "request_user_input", arguments: "{not json" },
    });
    expect(record.entries[0]).toMatchObject({ kind: "tool-call" });
  });
});

describe("Claude Code terminal parity", () => {
  const use = (name: string, input: unknown) =>
    claude("assistant", [{ type: "tool_use", id: "call-1", name, input }]).entries[0];
  const result = (toolUseResult: unknown, content: unknown = "Done", is_error = false) =>
    claude("user", [{ type: "tool_result", tool_use_id: "call-1", content, is_error }], {
      toolUseResult,
    });

  it("shows an edit as a diff with its added and removed line counts", () => {
    const edit = use("Edit", {
      file_path: "src/app.ts",
      old_string: "const a = 1;\nconst b = 2;\nconst c = 3;",
      new_string: "const a = 1;\nconst b = 20;\nconst bb = 21;\nconst c = 3;",
    });
    expect(edit).toMatchObject({
      kind: "tool-call",
      text: "Edit · src/app.ts · +2 −1",
      detail: " const a = 1;\n-const b = 2;\n+const b = 20;\n+const bb = 21;\n const c = 3;",
      collapsed: true,
    });
    const multi = use("MultiEdit", {
      file_path: "a.md",
      edits: [
        { old_string: "one", new_string: "uno" },
        { old_string: "two\nthree", new_string: "two" },
      ],
    });
    expect(multi).toMatchObject({
      text: "MultiEdit · a.md · +1 −2",
      detail: "-one\n+uno\n@@\n two\n-three",
    });
    expect(use("Write", { file_path: "new.txt", content: "hello\nworld\n" })).toMatchObject({
      text: "Write · new.txt · +2",
      detail: "+hello\n+world",
    });
  });

  it("keeps an edit's call readable when its strings are missing or too large", () => {
    expect(use("Edit", { file_path: "x.ts" })).toMatchObject({ text: "Edit · x.ts" });
    const huge = use("Edit", {
      file_path: "x.ts",
      old_string: "a\n".repeat(6000),
      new_string: "b\n".repeat(6000),
    });
    expect(huge?.text).toBe("Edit · x.ts · +6000 −6000");
    expect(Buffer.byteLength(huge!.detail!)).toBeLessThanOrEqual(TRANSCRIPT_DETAIL_BYTES);
    expect(huge?.truncated).toBe(true);
  });

  it("shows the agent's own patch, with line numbers, on an edit's result", () => {
    const patched = result(
      {
        filePath: "src/app.ts",
        oldString: "x",
        newString: "y",
        originalFile: "PRIVATE WHOLE FILE",
        structuredPatch: [
          {
            oldStart: 10,
            oldLines: 3,
            newStart: 10,
            newLines: 3,
            lines: [" keep", "-const b = 2;", "+const b = 20;", " keep"],
          },
        ],
      },
      "The file src/app.ts has been updated successfully.",
    );
    expect(patched.entries[0]).toMatchObject({
      kind: "tool-result",
      text: "Tool result",
      detail: "@@ -10,3 +10,3 @@\n keep\n-const b = 2;\n+const b = 20;\n keep",
    });
    expect(JSON.stringify(patched.entries)).not.toContain("PRIVATE WHOLE FILE");
    // A new file's patch is empty: the call's own lines already show it.
    expect(
      result({ type: "create", structuredPatch: [] }, "File created").entries[0],
    ).toMatchObject({ text: "Tool result", detail: "File created" });
  });

  it("shows a todo list as a checklist on its call", () => {
    const todo = use("TodoWrite", {
      todos: [
        { content: "Write tests", status: "completed", activeForm: "Writing tests" },
        { content: "Build it", status: "in_progress", activeForm: "Building it" },
        { content: "Ship", status: "pending", activeForm: "Shipping" },
        { content: "", status: "pending" },
      ],
    });
    expect(todo).toEqual({
      id: "0:0",
      kind: "tool-call",
      text: "Todos · 1 of 3 done",
      detail: "✔ Write tests\n◐ Building it\n□ Ship",
      collapsed: true,
      style: "checklist",
      at: expect.any(Number),
      link: expect.any(String),
    });
    expect(use("TodoWrite", { todos: [{ status: "unknown" }] })).toMatchObject({
      text: "TodoWrite",
      detail: "Structured arguments omitted.",
    });
  });

  it("shows a proposed plan as a plan row, linked as the call", () => {
    const record = claude("assistant", [
      {
        type: "tool_use",
        id: "plan-1",
        name: "ExitPlanMode",
        input: { plan: "# Plan\n\n1. Do it" },
      },
    ]);
    expect(record.entries).toEqual([{ id: "0:0", kind: "plan", text: "# Plan\n\n1. Do it" }]);
    expect(record.node?.calls).toEqual([{ id: "plan-1", entry: "0:0" }]);
    const approved = result({ plan: "# Plan", isAgent: false }, "User has approved your plan.");
    expect(approved.entries[0]).toMatchObject({ kind: "status", text: "Plan approved" });
    expect(approved.node?.results).toEqual([{ id: "call-1", entry: "0:0" }]);
    const rejected = result("Rejected", "The user doesn't want to proceed", true);
    expect(rejected.entries[0]).toMatchObject({ kind: "tool-result", text: "Tool error" });
  });

  it("marks API errors and failed hooks as errors, never as replies", () => {
    const api = claude("assistant", [{ type: "text", text: "API Error: 529 Overloaded" }], {
      isApiErrorMessage: true,
      error: "server_error",
    });
    expect(api.entries).toEqual([
      { id: "0:0", kind: "status", text: "API Error: 529 Overloaded", failed: true },
    ]);
    expect(api.node?.mainMessage).toBe(true);
    const system = (extra: Record<string, unknown>) =>
      decode("claude", { ...main, type: "system", subtype: "stop_hook_summary", ...extra });
    expect(system({ hookErrors: [], preventedContinuation: false }).entries).toEqual([]);
    expect(system({ hookErrors: ["lint failed: 2 errors"] }).entries).toEqual([
      expect.objectContaining({
        kind: "status",
        text: "Stop hook error",
        detail: "lint failed: 2 errors",
        failed: true,
      }),
    ]);
    expect(
      system({ hookErrors: [], preventedContinuation: true, stopReason: "Tests must pass" })
        .entries,
    ).toEqual([
      expect.objectContaining({ text: "Stop hook stopped Claude: Tests must pass", failed: true }),
    ]);
    const attachment = (fields: Record<string, unknown>) =>
      decode("claude", { ...main, type: "attachment", attachment: fields });
    expect(
      attachment({
        type: "hook_non_blocking_error",
        hookName: "PostToolUse:Edit",
        stderr: "formatter crashed",
      }).entries,
    ).toEqual([
      expect.objectContaining({
        kind: "status",
        text: "PostToolUse:Edit hook error",
        detail: "formatter crashed",
        failed: true,
      }),
    ]);
    expect(attachment({ type: "hook_success", hookName: "Stop", stdout: "ok" }).entries).toEqual(
      [],
    );
    // A failed tool's result stays a failed step, and says so on the wire.
    expect(result("x", "boom", true).entries[0]).toMatchObject({
      text: "Tool error",
      failed: true,
    });
  });

  it("keeps a slash or shell command's whole output one tap away", () => {
    const shown = (text: string) => claude("user", text).entries;
    expect(
      shown(
        "<local-command-stdout>\u001b[1mContext\u001b[22m\nline 2\nline 3</local-command-stdout>",
      ),
    ).toEqual([
      expect.objectContaining({
        kind: "status",
        text: "Context",
        detail: "Context\nline 2\nline 3",
        collapsed: true,
      }),
    ]);
    expect(shown("<bash-stdout>one\ntwo</bash-stdout><bash-stderr>warn</bash-stderr>")).toEqual([
      expect.objectContaining({ text: "one", detail: "one\ntwo\nwarn" }),
    ]);
    expect(shown("<bash-stdout></bash-stdout><bash-stderr>fatal: no repo</bash-stderr>")).toEqual([
      expect.objectContaining({ text: "fatal: no repo", failed: true }),
    ]);
    expect(shown("<local-command-stdout>Set model to opus</local-command-stdout>")[0]).toEqual({
      id: "0:0",
      kind: "status",
      text: "Set model to opus",
    });
  });

  it("titles a subagent by its type and description and says how it finished", () => {
    expect(
      use("Agent", {
        description: "Find the bug",
        subagent_type: "Explore",
        prompt: "Look through src for the bug",
      }),
    ).toMatchObject({
      text: "Agent · Explore: Find the bug",
      detail: "Look through src for the bug",
    });
    expect(use("Task", { description: "Plain", prompt: "Go" })).toMatchObject({
      text: "Task · Plain",
      detail: "Go",
    });
    const done = result(
      {
        status: "completed",
        agentId: "private-agent",
        totalToolUseCount: 12,
        totalTokens: 45_123,
        totalDurationMs: 63_000,
      },
      [{ type: "text", text: "Found it in src/a.ts" }],
    );
    expect(done.entries[0]).toMatchObject({
      kind: "tool-result",
      text: "Done (12 tool uses · 45.1k tokens · 1m 3s)",
      detail: "Found it in src/a.ts",
    });
    expect(JSON.stringify(done.entries)).not.toContain("private-agent");
    expect(result({ status: "async_launched", agentId: "a" }, "Started").entries[0]).toMatchObject({
      text: "Running in the background",
    });
    expect(
      result({ status: "completed", totalToolUseCount: 1, totalTokens: 900, totalDurationMs: 400 })
        .entries[0],
    ).toMatchObject({ text: "Done (1 tool use · 900 tokens · 1s)" });
  });

  it("shows thinking as a collapsed step, with its text when Claude Code kept it", () => {
    // An empty block, a signature alone, shows nothing.
    const record = claude("assistant", [
      { type: "thinking", thinking: "Consider the cache first." },
      { type: "thinking", thinking: "", signature: "sig" },
      { type: "redacted_thinking", data: "ENCRYPTED" },
      { type: "text", text: "Visible" },
    ]);
    expect(record.entries).toEqual([
      {
        id: "0:0",
        kind: "group",
        text: "Thinking",
        detail: "Consider the cache first.",
        collapsed: true,
      },
      { id: "0:1", kind: "group", text: "Thinking", collapsed: true },
      { id: "0:2", kind: "assistant", text: "Visible" },
    ]);
    expect(JSON.stringify(record.entries)).not.toMatch(/ENCRYPTED|sig/);
  });

  it("covers what review found: cleared lists, approved plans, cut patches and long arguments", () => {
    expect(use("TodoWrite", { todos: [] })).toEqual({
      id: "0:0",
      kind: "tool-call",
      text: "Todos · cleared",
      detail: "",
      collapsed: true,
      style: "checklist",
      at: expect.any(Number),
      link: expect.any(String),
    });
    // Newer Claude Code keeps the plan in a file; the approval carries it.
    expect(result({ plan: "# From file" }, "Approved").entries[0]).toMatchObject({
      kind: "status",
      text: "Plan approved",
      detail: "# From file",
      collapsed: true,
    });
    // A hunk that says it holds more lines than arrived is marked cut.
    const cut = result({
      structuredPatch: [
        { oldStart: 1, oldLines: 100, newStart: 1, newLines: 100, lines: ["-a", "+b"] },
      ],
    });
    expect(cut.entries[0]).toMatchObject({ truncated: true });
    // Details belong to a record's only result, counted over the whole list.
    const many = claude(
      "user",
      [
        { type: "tool_result", tool_use_id: "a", content: "one" },
        ...Array.from({ length: 70 }, () => ({ type: "text", text: "x" })),
        { type: "tool_result", tool_use_id: "b", content: "two" },
      ],
      { toolUseResult: { plan: "# P" } },
    );
    expect(many.entries[0]).toMatchObject({ kind: "tool-result", text: "Tool result" });
    const long = use("mcp__s__t", { owner: "o".repeat(140) });
    expect(long?.text).toBe(`s - t (MCP) · owner: ${"o".repeat(113)}…`);
    expect(long?.detail).toBe(`owner: ${"o".repeat(140)}`);
  });

  it("summarises MCP and Skill arguments instead of omitting them", () => {
    expect(
      use("mcp__github__get_issue", { owner: "acme", repo: "app", number: 42, extra: { deep: 1 } }),
    ).toMatchObject({
      text: "github - get_issue (MCP) · owner: acme, repo: app, number: 42",
      detail: "owner: acme\nrepo: app\nnumber: 42\nextra: {…}",
    });
    expect(use("Skill", { skill: "crossfire", args: "review the plan" })).toMatchObject({
      text: "Skill · crossfire review the plan",
    });
    expect(use("SendMessage", { to: "worker", message: "hi", list: [1, 2] })).toMatchObject({
      text: "SendMessage · to: worker, message: hi",
      detail: "to: worker\nmessage: hi\nlist: [2 items]",
    });
  });
});

describe("a tool the owner refused in Claude Code", () => {
  const REJECTED =
    "The user doesn't want to proceed with this tool use. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file). STOP what you are doing and wait for the user to tell you how to proceed.";
  const refused = (extra: Record<string, unknown> = {}, content: unknown = REJECTED) =>
    claude("user", [{ type: "tool_result", tool_use_id: "call-9", content, is_error: true }], {
      ...extra,
    });

  it("shows the step as declined, not as an error", () => {
    const record = refused({ toolDenialKind: "user-rejected" });
    expect(record.entries).toHaveLength(1);
    expect(record.entries[0]).toMatchObject({
      kind: "tool-result",
      text: "Declined",
      declined: true,
      link: "call-9",
    });
    expect(record.entries[0]?.failed).toBeUndefined();
    expect(record.node?.results).toEqual([{ id: "call-9", entry: record.entries[0]!.id }]);
  });

  it("knows a refusal by its words when the record has no denial kind", () => {
    expect(refused().entries[0]).toMatchObject({ declined: true });
  });

  it("follows the step with what the owner typed instead, as their own words", () => {
    const record = refused({
      toolDenialKind: "user-rejected",
      userFeedback: "  use the staging folder instead \n",
      feedbackTyped: true,
    });
    expect(record.entries.map((entry) => [entry.kind, entry.text, entry.declined])).toEqual([
      ["tool-result", "Declined", true],
      ["user", "use the staging folder instead", true],
    ]);
  });

  it("must not fire for errors, other denials, or empty feedback", () => {
    // A plain tool error.
    const error = refused({}, "Exit code 1\nnpm ERR! missing script");
    expect(error.entries[0]).toMatchObject({ text: "Tool error", failed: true });
    expect(error.entries[0]?.declined).toBeUndefined();
    // A rule or hook that blocked the tool is not the owner saying no, even in the same words.
    const blocked = refused({ toolDenialKind: "permission-rule", userFeedback: "x" });
    expect(blocked.entries).toHaveLength(1);
    expect(blocked.entries[0]).toMatchObject({ text: "Tool error", failed: true });
    expect(blocked.entries[0]?.declined).toBeUndefined();
    // The rejection words in a successful result are just output.
    const ok = claude("user", [{ type: "tool_result", tool_use_id: "call-9", content: REJECTED }]);
    expect(ok.entries[0]).toMatchObject({ text: "Tool result" });
    expect(ok.entries[0]?.declined).toBeUndefined();
    // Feedback that is blank or not text adds no row.
    for (const userFeedback of ["", "   ", 42, null])
      expect(refused({ toolDenialKind: "user-rejected", userFeedback }).entries).toHaveLength(1);
    // Feedback on a result that wasn't a refusal adds no row.
    expect(refused({ userFeedback: "hi" }, "boom").entries).toHaveLength(1);
  });
});

describe("Codex 0.17x script steps", () => {
  const item = (value: Record<string, unknown>) =>
    decode("codex", { type: "event_msg", payload: { type: "item_completed", item: value } });
  const command = (cmd: string, extra: Record<string, unknown> = {}) =>
    item({
      type: "CommandExecution",
      command: ["/bin/zsh", "-lc", cmd],
      parsed_cmd: [{ type: "unknown", cmd }],
      status: "completed",
      exit_code: 0,
      aggregated_output: "ok\n",
      ...extra,
    });

  it("titles a running script from the first tool it calls, not its JavaScript", () => {
    const script = (input: string) =>
      codex({ type: "custom_tool_call", name: "exec", call_id: "call_1", input });
    const shell = script("text(await tools.exec_command({cmd:`pnpm test --run`}))\n");
    expect(shell.entries[0]).toMatchObject({ kind: "tool-call", text: "Shell · pnpm test --run" });
    expect(shell.script).toEqual({ call: "call_1", output: false });
    expect(script('await tools.exec_command({"cmd": "ls -la"})').entries[0]?.text).toBe(
      "Shell · ls -la",
    );
    expect(
      script("await tools.apply_patch(`*** Begin Patch\n*** Update File: src/a.ts\n@@`)").entries[0]
        ?.text,
    ).toBe("Edit · src/a.ts");
    expect(script("await tools.mcp__github__search_issues({q:1})").entries[0]?.text).toBe(
      "github.search_issues",
    );
    expect(script("const x = 1 + 1; text(x)").entries[0]?.text).toBe(
      "exec · const x = 1 + 1; text(x)",
    );
  });

  it("marks a script's output, and a failed script as an error", () => {
    const output = (text: string) =>
      codex({
        type: "custom_tool_call_output",
        call_id: "call_1",
        output: [{ type: "input_text", text }],
      });
    const done = output("Script completed\nWall time 0.1 seconds\nOutput:\n");
    expect(done.entries[0]).toMatchObject({ kind: "tool-result", text: "Tool result" });
    expect(done.script).toEqual({ call: "call_1", output: true });
    const failed = output("Script failed\nTypeError: x is not a function");
    expect(failed.entries[0]).toMatchObject({ kind: "tool-result", text: "Tool error" });
    expect(failed.script).toEqual({ call: "call_1", output: true, failed: true });
    // A plain tool's output is not a script's, and a script that yielded goes on.
    expect(output("hello").script).toBeUndefined();
    expect(output("Script running with cell ID 3").script).toBeUndefined();
  });

  it("marks a command or edit the owner declined as declined, not failed", () => {
    const declined = command("rm -rf build", {
      status: "declined",
      exit_code: null,
      aggregated_output: "",
    });
    expect(declined.entries[0]).toMatchObject({ text: "Shell · rm -rf build", declined: true });
    expect(declined.entries[0]?.failed).toBeUndefined();
    const edit = item({
      type: "FileChange",
      status: "declined",
      changes: { "a.ts": { type: "update", unified_diff: "@@ -1 +1 @@\n-a\n+b\n" } },
    });
    expect(edit.entries[0]).toMatchObject({ declined: true });
    expect(edit.entries[0]?.failed).toBeUndefined();
    // Must not fire: a failed command, or one that exited non-zero, is still failed.
    for (const failed of [
      command("x", { status: "failed", exit_code: null }),
      command("x", { exit_code: 1 }),
    ]) {
      expect(failed.entries[0]?.failed).toBe(true);
      expect(failed.entries[0]?.declined).toBeUndefined();
    }
    expect(command("x").entries[0]?.declined).toBeUndefined();
  });

  it("shows a command it ran with its output, and marks a failed one", () => {
    const ran = command("pnpm test");
    expect(ran.step).toBe(true);
    expect(ran.entries).toEqual([
      expect.objectContaining({ kind: "group", text: "Shell · pnpm test", detail: "ok" }),
    ]);
    expect(ran.entries[0]?.failed).toBeUndefined();
    const failed = command("pnpm lint", { exit_code: 2, aggregated_output: "1 error\n" });
    expect(failed.entries[0]).toMatchObject({ text: "Shell · pnpm lint", failed: true });
    expect(failed.entries[0]?.detail).toBe("1 error\n\nExit code 2");
    expect(command("x", { status: "failed", exit_code: null }).entries[0]?.failed).toBe(true);
    // A long command is in full above its output.
    const long = command("echo one\necho two");
    expect(long.entries[0]).toMatchObject({ text: "Shell · echo one…" });
    expect(long.entries[0]?.detail).toBe("$ echo one\necho two\n\nok");
  });

  it("names reads, searches and listings as the terminal's Explored lines do", () => {
    const parsed = (list: Record<string, unknown>[]) =>
      item({
        type: "CommandExecution",
        command: ["/bin/zsh", "-lc", "cat"],
        parsed_cmd: list,
        status: "completed",
        exit_code: 0,
        aggregated_output: "",
      }).entries[0]?.text;
    expect(
      parsed([
        { type: "read", cmd: "cat a", name: "a.ts", path: "src/a.ts" },
        { type: "read", cmd: "cat b", name: "b.ts", path: "src/b.ts" },
      ]),
    ).toBe("Read · a.ts, b.ts");
    expect(parsed([{ type: "search", cmd: "rg", query: "foo", path: "src" }])).toBe(
      "Search · foo in src",
    );
    expect(parsed([{ type: "list_files", cmd: "ls", path: "src" }])).toBe("List · src");
    // Anything not read-only reads as the command itself.
    expect(
      parsed([
        { type: "read", cmd: "cat a", name: "a.ts", path: "a.ts" },
        { type: "unknown", cmd: "rm b" },
      ]),
    ).toBe("Shell · cat");
  });

  it("shows each edited file with its diff and counts", () => {
    const diff = "@@ -1,2 +1,2 @@\n-old\n+new\n same\n";
    const record = item({
      type: "FileChange",
      status: "completed",
      changes: {
        "src/a.ts": { type: "update", unified_diff: diff, move_path: null },
        "src/new.ts": { type: "add", content: "one\ntwo\n" },
        "src/gone.ts": { type: "delete", content: "bye\n" },
      },
    });
    expect(record.step).toBe(true);
    expect(record.entries.map((entry) => [entry.kind, entry.text, entry.detail])).toEqual([
      ["group", "Edit · src/a.ts (+1 −1)", diff],
      ["group", "Add · src/new.ts (+2)", "+one\n+two"],
      ["group", "Delete · src/gone.ts (−1)", "-bye"],
    ]);
    const failed = item({
      type: "FileChange",
      status: "failed",
      stderr: "patch did not apply",
      changes: { "a.ts": { type: "update", unified_diff: diff } },
    });
    expect(failed.entries[0]).toMatchObject({ failed: true });
    expect(failed.entries[0]?.detail).toContain("patch did not apply");
  });

  it("shows MCP calls, web searches and viewed images", () => {
    const mcp = item({
      type: "McpToolCall",
      server: "github",
      tool: "search_issues",
      arguments: { query: "crash" },
      status: "completed",
      result: { content: [{ type: "text", text: "3 issues" }], isError: false },
    });
    expect(mcp.entries[0]).toMatchObject({
      kind: "group",
      text: "github.search_issues · crash",
      detail: "3 issues",
    });
    const mcpFailed = item({
      type: "McpToolCall",
      server: "github",
      tool: "x",
      status: "failed",
      error: { message: "denied" },
    });
    expect(mcpFailed.entries[0]).toMatchObject({ failed: true, detail: "denied" });
    const web = item({
      type: "Extension",
      kind: "web.search",
      query: "codex release notes",
      results: [{ title: "Changelog", domain: "example.com", url: "https://example.com" }],
    });
    expect(web.entries[0]).toMatchObject({
      text: "Web search · codex release notes",
      detail: "Changelog — example.com",
    });
    expect(item({ type: "Extension", kind: "clock.sleep" }).entries).toEqual([]);
    expect(item({ type: "ImageView", path: "/tmp/shot.png" }).entries[0]).toMatchObject({
      kind: "group",
      text: "View image · /tmp/shot.png",
    });
  });

  it("shows what agents did without counting every message as a subagent", () => {
    expect(
      decode("codex", { type: "inter_agent_communication_metadata", payload: { trigger: 1 } })
        .entries,
    ).toEqual([]);
    const finished = item({ type: "SubAgentActivity", kind: "completed", agent_path: "/root/a" });
    expect(finished.entries[0]).toMatchObject({ kind: "group", text: "Agent finished · /root/a" });
    for (const kind of ["started", "interacted"])
      expect(item({ type: "SubAgentActivity", kind, agent_path: "/root/a" }).entries).toEqual([]);
    expect(item({ type: "CollabAgentToolCall", tool: "wait" }).entries).toEqual([]);
    const spawn = codex({
      type: "function_call",
      name: "spawn_agent",
      arguments: JSON.stringify({ task_name: "review", message: "Review the diff" }),
    });
    expect(spawn.entries[0]).toMatchObject({
      kind: "tool-call",
      text: "Agent · review",
      detail: "Review the diff",
    });
    const send = codex({
      type: "function_call",
      name: "send_message",
      arguments: JSON.stringify({ target: "/root/review", message: "Also lint" }),
    });
    expect(send.entries[0]).toMatchObject({
      text: "Message agent · /root/review",
      detail: "Also lint",
    });
    const message = codex({
      type: "agent_message",
      author: "/root/review",
      recipient: "/root",
      content: [{ type: "input_text", text: "Looks good" }],
    });
    expect(message.entries[0]).toMatchObject({
      kind: "group",
      text: "Agent message · /root/review → /root",
      detail: "Looks good",
    });
  });

  it("shows a turn's error instead of how long it took", () => {
    const end = decode("codex", {
      type: "event_msg",
      payload: {
        type: "task_complete",
        duration_ms: 433,
        error: {
          message: "You've hit your usage limit. Try again at 10:32 AM.",
          codex_error_info: "usage_limit_exceeded",
        },
      },
    });
    expect(end.entries).toEqual([
      expect.objectContaining({
        kind: "status",
        text: "You've hit your usage limit. Try again at 10:32 AM.",
        failed: true,
      }),
    ]);
    // Other errors can hold request details; only the fact shows.
    const unnamed = decode("codex", {
      type: "event_msg",
      payload: {
        type: "task_complete",
        duration_ms: 433,
        error: { message: "PRIVATE request body", codex_error_info: "other" },
      },
    });
    expect(JSON.stringify(unnamed)).not.toContain("PRIVATE");
    expect(unnamed.entries).toEqual([
      expect.objectContaining({
        kind: "status",
        text: "The turn ended with an error",
        failed: true,
      }),
    ]);
  });

  it("shows a plan as a checklist", () => {
    const plan = codex({
      type: "function_call",
      name: "update_plan",
      arguments: JSON.stringify({
        explanation: "Two steps left",
        plan: [
          { step: "Read the code", status: "completed" },
          { step: "Fix it", status: "in_progress" },
          { step: "Test it", status: "pending" },
        ],
      }),
    });
    expect(plan.entries).toEqual([
      expect.objectContaining({
        kind: "tool-call",
        text: "Updated Plan",
        detail: "Two steps left\n\n✔ Read the code\n◐ Fix it\n□ Test it",
        style: "checklist",
      }),
    ]);
  });

  it("marks a code review's start and finish", () => {
    expect(
      item({ type: "EnteredReviewMode", user_facing_hint: "current changes" }).entries[0],
    ).toMatchObject({ kind: "status", text: "Code review started: current changes" });
    expect(item({ type: "ExitedReviewMode", review_output: null }).entries[0]).toMatchObject({
      kind: "status",
      text: "Code review finished",
    });
  });

  it("reads odd or oversized records without mistaking them", () => {
    const hostile = { toString: 0, valueOf: 0 };
    const odd = item({
      type: "CommandExecution",
      command: ["/bin/zsh", "-lc", "x"],
      parsed_cmd: [{ type: hostile }, { type: "constructor" }],
      status: "completed",
    });
    expect(odd.entries[0]?.text).toBe("Shell · x");
    const many = item({
      type: "CommandExecution",
      command: ["/bin/zsh", "-lc", "cat a; rm b"],
      parsed_cmd: [
        ...Array.from({ length: 64 }, () => ({ type: "read", name: "a" })),
        { type: "unknown", cmd: "rm b" },
      ],
      status: "completed",
    });
    expect(many.entries[0]?.text).toBe("Shell · cat a; rm b");
    const plan = codex({
      type: "function_call",
      name: "update_plan",
      arguments: JSON.stringify({ plan: [{ step: "a", status: "constructor" }] }),
    });
    expect(plan.entries[0]?.detail).toBe("□ a");
    expect(
      codex({ type: "custom_tool_call", name: "exec", input: "await tools.constructor(1)" })
        .entries[0]?.text,
    ).toBe("constructor");
    // A long failed command keeps its output and exit code.
    const long = command(`echo ${"x".repeat(9000)}`, { exit_code: 1, aggregated_output: "boom" });
    expect(long.entries[0]?.detail).toMatch(/boom\n\nExit code 1$/);
    const mcp = item({
      type: "McpToolCall",
      server: "s",
      tool: "t",
      status: "completed",
      result: { content: [{ type: "text", text: "y".repeat(2000) }] },
    });
    expect(mcp.entries[0]).toMatchObject({ truncated: true });
  });

  it("ignores items that repeat records shown elsewhere", () => {
    for (const type of ["UserMessage", "AgentMessage", "Reasoning", "ContextCompaction"])
      expect(item({ type, content: [{ type: "text", text: "DUPLICATE" }] }).entries).toEqual([]);
  });
});

describe("paths in step titles", () => {
  const cwd = "/private/tmp/claude-501/sb-loop";
  const use = (name: string, input: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
    claude("assistant", [{ type: "tool_use", id: "toolu_1", name, input }], extra).entries[0]!;

  it("titles a Claude step with the path relative to the session's folder, full path in details", () => {
    const write = use("Write", { file_path: `${cwd}/src/f3.ts`, content: "x\n" }, { cwd });
    expect(write.text).toBe("Write · src/f3.ts · +1");
    expect(write.detail).toContain("+x");
    const read = use("Read", { file_path: `${cwd}/f3.ts` }, { cwd });
    expect(read.text).toBe("Read · f3.ts");
    expect(read.detail).toBe(`file_path: ${cwd}/f3.ts`);
    // The folder itself is `.`; a sibling folder that only shares a prefix isn't inside it.
    expect(use("Glob", { path: cwd }, { cwd }).text).toBe("Glob · .");
    expect(use("Read", { file_path: `${cwd}-other/a/b.ts` }, { cwd }).text).toBe("Read · …/a/b.ts");
  });

  it("shortens a path outside the folder from the left, keeping its file name", () => {
    const read = use("Read", { file_path: "/Users/someone/code/project/src/deep/file.ts" });
    expect(read.text).toBe("Read · …/deep/file.ts");
    expect(read.detail).toBe("file_path: /Users/someone/code/project/src/deep/file.ts");
    // Short and relative paths are already readable.
    expect(use("Read", { file_path: "/etc/hosts" }).text).toBe("Read · /etc/hosts");
    expect(use("Read", { file_path: "src/a.ts" }).text).toBe("Read · src/a.ts");
  });

  it("titles Codex edits and commands the same way", () => {
    const item = (value: Record<string, unknown>) =>
      decode("codex", { type: "event_msg", payload: { type: "item_completed", item: value } });
    const diff = "@@ -1 +1,2 @@\n+// parity\n same\n";
    const edit = item({
      type: "FileChange",
      status: "completed",
      changes: { [`${cwd}/f5.ts`]: { type: "update", unified_diff: diff } },
    });
    expect(edit.entries[0]?.text).toBe("Edit · …/sb-loop/f5.ts (+1)");
    const read = item({
      type: "CommandExecution",
      command: ["/bin/zsh", "-lc", "cat x"],
      cwd: `file://${cwd}`,
      status: "completed",
      exit_code: 0,
      aggregated_output: "",
      parsed_cmd: [{ type: "list_files", cmd: "ls", path: `${cwd}/src` }],
    });
    expect(read.entries[0]?.text).toBe("List · src");
    // The title shortened the path, so details keep the command with it whole.
    expect(read.entries[0]?.detail).toContain("$ cat x");
    const spaced = item({
      type: "CommandExecution",
      command: ["/bin/zsh", "-lc", "ls"],
      cwd: "file:///Users/someone/My%20Project",
      status: "completed",
      exit_code: 0,
      aggregated_output: "",
      parsed_cmd: [{ type: "list_files", cmd: "ls", path: "/Users/someone/My Project/src" }],
    });
    expect(spaced.entries[0]?.text).toBe("List · src");
  });
});

describe("background work and pairing", () => {
  const notice = (body: string) =>
    claude("user", `<task-notification>\n${body}\n</task-notification>`).entries[0];
  const bashResult = (toolUseResult: Record<string, unknown>, content: string) =>
    claude("user", [{ type: "tool_result", tool_use_id: "toolu_bg", content }], { toolUseResult })
      .entries[0];

  it("marks a Claude shell sent to the background as started, keyed by its task", () => {
    // Shape from a throwaway Claude Code 2.1 session: `run_in_background: true`.
    const call = claude("assistant", [
      {
        type: "tool_use",
        id: "toolu_bg",
        name: "Bash",
        input: { command: "sleep 8; echo bg-done", run_in_background: true },
      },
    ]).entries[0];
    expect(call).toMatchObject({ kind: "tool-call", link: "toolu_bg", at: 1792576800000 });
    const result = bashResult(
      { stdout: "", stderr: "", interrupted: false, backgroundTaskId: "bv51aa3e3" },
      "Command running in background with ID: bv51aa3e3.",
    );
    expect(result).toMatchObject({
      kind: "tool-result",
      text: "Running in the background",
      link: "toolu_bg",
      job: "bv51aa3e3",
      jobState: "started",
    });
  });

  it("marks an async subagent as started and its notice as how it ended", () => {
    const launched = bashResult(
      { isAsync: true, status: "async_launched", agentId: "ad600c1d6a15a2df1" },
      "Async agent launched successfully.",
    );
    expect(launched).toMatchObject({ job: "ad600c1d6a15a2df1", jobState: "started" });
    expect(
      notice(
        '<task-id>ad600c1d6a15a2df1</task-id>\n<tool-use-id>toolu_x</tool-use-id>\n<status>completed</status>\n<summary>Agent "Echo" completed</summary>',
      ),
    ).toMatchObject({
      kind: "status",
      text: 'Agent "Echo" completed',
      job: "ad600c1d6a15a2df1",
      jobState: "finished",
    });
  });

  it("reads failed and killed notices, and a notice without a task or status stays a notice", () => {
    expect(
      notice(
        "<task-id>b1</task-id>\n<status>failed</status>\n<summary>Background command failed</summary>",
      ),
    ).toMatchObject({ job: "b1", jobState: "failed", failed: true });
    expect(
      notice("<task-id>b2</task-id>\n<status>killed</status>\n<summary>Stopped</summary>"),
    ).toMatchObject({ job: "b2", jobState: "stopped" });
    const plain = notice("<summary>Something finished</summary>");
    expect(plain).toMatchObject({ kind: "status", text: "Something finished" });
    expect(plain?.job).toBeUndefined();
    // A status this version doesn't know says nothing about the job.
    expect(notice("<task-id>b3</task-id>\n<status>running</status>")?.job).toBeUndefined();
  });

  it("reads a notice taken into a running turn the same way", () => {
    const record = decode("claude", {
      ...main,
      type: "attachment",
      attachment: {
        type: "queued_command",
        commandMode: "task-notification",
        prompt:
          '<task-notification>\n<task-id>bv51aa3e3</task-id>\n<status>completed</status>\n<summary>Background command "Sleep" completed (exit code 0)</summary>\n</task-notification>',
      },
    });
    expect(record.entries[0]).toMatchObject({ job: "bv51aa3e3", jobState: "finished" });
  });

  it("marks a stopped background task from TaskStop's result, never from an error", () => {
    const stop = (is_error: boolean) =>
      claude(
        "user",
        [{ type: "tool_result", tool_use_id: "toolu_stop", is_error, content: "Stopped" }],
        {
          toolUseResult: {
            message: "Successfully stopped task: bcu77fsl5 (sleep 120)",
            task_id: "bcu77fsl5",
            task_type: "local_bash",
          },
        },
      ).entries[0];
    expect(stop(false)).toMatchObject({
      job: "bcu77fsl5",
      jobState: "stopped",
      link: "toolu_stop",
    });
    expect(stop(true)?.job).toBeUndefined();
  });

  it("never puts a malformed ID on a row", () => {
    const result = bashResult({ backgroundTaskId: "../../etc passwd" }, "x");
    expect(result?.job).toBeUndefined();
    expect(result?.text).toBe("Running in the background");
  });

  it("pairs Codex calls and outputs by call ID, and titles a background terminal wait", () => {
    const call = codex(
      {
        type: "custom_tool_call",
        name: "exec",
        call_id: "call_1",
        input: 'text(await tools.write_stdin({session_id: 7, chars: ""}))',
      },
      { timestamp: "2026-10-21T10:00:05.000Z" },
    ).entries[0];
    expect(call).toMatchObject({
      kind: "tool-call",
      text: "Terminal · wait for background terminal 7",
      link: "call_1",
      at: Date.parse("2026-10-21T10:00:05.000Z"),
    });
    const typed = codex({
      type: "custom_tool_call",
      name: "exec",
      call_id: "call_2",
      input: 'text(await tools.write_stdin({session_id: 7, chars: "y\\n"}))',
    }).entries[0];
    expect(typed?.text).toBe("Terminal · input to background terminal 7");
    const output = codex({
      type: "custom_tool_call_output",
      call_id: "call_1",
      output: "Script completed\nWall time 1.0 seconds\nOutput:\n{}",
    }).entries[0];
    expect(output).toMatchObject({ kind: "tool-result", link: "call_1" });
  });
});
