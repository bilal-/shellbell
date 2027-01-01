import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  TRANSCRIPT_DOCUMENT_BYTES,
  TRANSCRIPT_DOCUMENT_ENTRIES,
  TRANSCRIPT_DOCUMENT_RECORDS,
  TranscriptDocument,
} from "../src/conversation/transcript-document.js";
import {
  TRANSCRIPT_DETAIL_BYTES,
  type TranscriptRecord,
} from "../src/conversation/transcript-entries.js";
import type { TranscriptAgent } from "../src/conversation/transcript-file.js";
import { decodeTranscriptRecord } from "../src/conversation/transcript-record.js";

const session = "11111111-1111-4111-8111-111111111111";
vi.mock("node:crypto", { spy: true });
const other = "22222222-2222-4222-8222-222222222222";
function source(agent: TranscriptAgent = "claude") {
  let offset = 0;
  const document = new TranscriptDocument(agent, session);
  const decode = (value: Record<string, unknown>) => {
    const start = offset;
    offset += Buffer.byteLength(JSON.stringify(value)) + 1;
    return decodeTranscriptRecord(agent, { kind: "record", start, end: offset, value });
  };
  const append = (...values: Record<string, unknown>[]) => {
    const records = values.map(decode);
    document.append(records);
    return records;
  };
  const skip = (reason: "partial-prefix" | "invalid-json") => {
    const start = offset++;
    document.append([
      decodeTranscriptRecord(agent, { kind: "skipped", start, end: offset, reason }),
    ]);
  };
  const texts = () => document.snapshot().entries.map((entry) => entry.text);
  return { document, decode, append, texts, skip };
}
function message(
  uuid: string,
  parentUuid: string | null,
  content: unknown,
  role: "user" | "assistant" = "user",
  extra: Record<string, unknown> = {},
) {
  return {
    type: role,
    uuid,
    parentUuid,
    sessionId: session,
    message: { role, content, ...(role === "assistant" && { id: `response-${uuid}` }) },
    ...extra,
  };
}
function call(id: string, parent: string, tool: string, response = "parallel") {
  return message(id, parent, null, "assistant", {
    message: {
      role: "assistant",
      id: response,
      content: [{ type: "tool_use", id: tool, name: `Run ${tool}`, input: { command: tool } }],
    },
  });
}
function result(id: string, parent: string | null, tool: string, text: string) {
  return message(id, parent, [{ type: "tool_result", tool_use_id: tool, content: text }]);
}
function codex(text: string, extra: Record<string, unknown> = {}) {
  return { type: "event_msg", payload: { type: "user_message", message: text }, ...extra };
}
const header = { type: "session_meta", payload: { id: session } };

describe("private physical history anchors", () => {
  it.each(["claude", "codex"] as const)(
    "fingerprints only new immutable %s entries after an append",
    (agent) => {
      const f = source(agent);
      if (agent === "codex") f.append(header);
      for (let i = 0; i < 100; i++)
        f.append(
          agent === "codex"
            ? codex(`Row ${i}`)
            : message(`row-${i}`, i ? `row-${i - 1}` : null, `Row ${i}`),
        );
      const first = f.document.snapshot();
      f.append(agent === "codex" ? codex("New") : message("new", "row-99", "New"));
      const before = vi.mocked(createHash).mock.calls.length;
      const next = f.document.snapshot();
      expect(vi.mocked(createHash).mock.calls.length - before).toBe(1);
      expect(next).toMatchObject({ change: "append", revision: first.revision + 1 });
      expect(next.entries).toEqual([...first.entries, expect.objectContaining({ text: "New" })]);
    },
  );
  it.each(["claude", "codex"] as const)(
    "reuses an unchanged %s projection without hashing retained entries again",
    (agent) => {
      const f = source(agent);
      if (agent === "codex") f.append(header);
      for (let i = 0; i < 100; i++)
        f.append(
          agent === "codex"
            ? codex(`Row ${i}`)
            : message(`row-${i}`, i ? `row-${i - 1}` : null, `Row ${i}`),
        );
      const first = f.document.snapshot();
      const before = vi.mocked(createHash).mock.calls.length;
      for (let i = 0; i < 3; i++)
        expect(f.document.snapshot()).toEqual({ ...first, change: "unchanged" });
      expect(vi.mocked(createHash).mock.calls.length - before).toBe(0);

      const anchor = f.document.anchor(first.entries.at(-1)!.id)!;
      expect(anchor).not.toBeNull();
      expect(f.document.snapshot({ ...anchor, end: anchor.end + 1 }).state).toBe("unbound");
      expect(f.document.snapshot()).toMatchObject({
        state: "ready",
        entries: first.entries,
        change: "append",
      });
      f.append(agent === "codex" ? codex("New") : message("new", "row-99", "New"));
      expect(f.document.snapshot()).toMatchObject({
        change: "append",
        revision: first.revision + 1,
      });
      expect(f.document.snapshot().entries.at(-1)!.text).toBe("New");
    },
  );
  it("continues past a compaction that names a message never written", () => {
    const f = source();
    const boundary = (named: string) => ({
      type: "system",
      subtype: "compact_boundary",
      uuid: "boundary",
      parentUuid: null,
      logicalParentUuid: named,
      sessionId: session,
      compactMetadata: { trigger: "auto", preservedSegment: { tailUuid: "answer" } },
    });
    const before = [
      message("root", null, "Question"),
      message("answer", "root", "Answer", "assistant"),
      message("note", "answer", "Note"),
    ];
    const after = message("next", "boundary", "Next", "assistant");
    f.append(...before, boundary("never-written"), after);
    expect(f.document.snapshot()).toMatchObject({ state: "ready", history: "complete" });
    expect(f.document.snapshot().entries.map((entry) => entry.text)).toEqual([
      "Question",
      "Answer",
      "Conversation compacted",
      "Next",
    ]);
    // The message it names wins when the file has it.
    const g = source();
    g.append(...before, boundary("note"), after);
    expect(g.document.snapshot().entries.map((entry) => entry.text)).toContain("Note");
  });

  it("follows a compaction back, not on to the part it wrote again after itself", () => {
    const f = source();
    f.append(
      {
        type: "system",
        subtype: "compact_boundary",
        uuid: "boundary",
        parentUuid: null,
        logicalParentUuid: "not-in-reach",
        sessionId: session,
        compactMetadata: { trigger: "auto", preservedSegment: { tailUuid: "tail" } },
      },
      message("summary", "boundary", "Summary"),
      message("tail", "summary", "Kept", "assistant"),
      message("next", "tail", "Next"),
    );
    const { state, entries } = f.document.snapshot();
    expect(state).toBe("ready");
    expect(entries.map((entry) => entry.text).slice(-4)).toEqual([
      "Conversation compacted",
      "Summary",
      "Kept",
      "Next",
    ]);
  });

  it("pages back past a compaction that was read before the message after it", () => {
    const f = source();
    f.append(
      message("root", null, "Question"),
      message("answer", "root", "Answer", "assistant"),
      message("ask", "answer", "Again"),
      message("reply", "ask", "Reply", "assistant"),
      message("note", "reply", "Left behind"),
      {
        type: "system",
        subtype: "compact_boundary",
        uuid: "boundary",
        parentUuid: null,
        logicalParentUuid: "never-written",
        sessionId: session,
        compactMetadata: { trigger: "auto", preservedSegment: { tailUuid: "reply" } },
      },
    );
    f.document.snapshot();
    f.append(message("next", "boundary", "Next", "assistant"));
    const again = f.document.snapshot().entries.find((entry) => entry.text === "Again")!;
    expect(f.document.anchor(again.id)).not.toBeNull();
  });

  it("never follows a compaction on to a message after it, even one it names", () => {
    const f = source();
    f.append(
      {
        type: "system",
        subtype: "compact_boundary",
        uuid: "boundary",
        parentUuid: null,
        logicalParentUuid: "tail",
        sessionId: session,
        compactMetadata: { trigger: "auto", preservedSegment: { tailUuid: "tail" } },
      },
      message("summary", "boundary", "Summary"),
      message("tail", "summary", "Kept", "assistant"),
    );
    expect(f.document.snapshot().state).toBe("ready");
  });

  it("still pages back past what a compaction left behind", () => {
    const f = source();
    f.append(
      message("root", null, "Question"),
      message("answer", "root", "Answer", "assistant"),
      message("ask", "answer", "Again"),
      message("reply", "ask", "Reply", "assistant"),
      message("note", "reply", "Left behind"),
      {
        type: "system",
        subtype: "compact_boundary",
        uuid: "boundary",
        parentUuid: null,
        logicalParentUuid: "never-written",
        sessionId: session,
        compactMetadata: { trigger: "auto", preservedSegment: { tailUuid: "reply" } },
      },
      message("next", "boundary", "Next", "assistant"),
    );
    const { entries } = f.document.snapshot();
    const again = entries.find((entry) => entry.text === "Again")!;
    expect(f.document.anchor(again.id)).not.toBeNull();
  });

  it.each([true, false])(
    "keeps paging from an issued cut when tool output lands after it (observed: %s)",
    (observed) => {
      const f = source();
      const records = [
        message("root", null, "Question"),
        call("a", "root", "one"),
        call("b", "a", "two"),
        result("ra", "b", "one", "Result one"),
        message("next", "ra", "Next"),
        { ...result("late", "b", "two", "Late result"), sourceToolAssistantUUID: "b" },
        message("current", "next", "Current", "assistant"),
      ].map(f.decode);
      const live = new TranscriptDocument("claude", session);
      live.beginWindow(records[4]!.start);
      live.append(records.slice(4));
      if (observed) {
        live.snapshot();
        expect(live.anchor(records[4]!.entries[0]!.id)).toBeNull();
      }
      const prior = new TranscriptDocument("claude", session);
      prior.append(records.slice(0, 5));
      prior.snapshot();
      const previouslyIssued = prior.anchor(records[4]!.entries[0]!.id)!;
      expect(previouslyIssued).toBeTruthy();
      if (observed) {
        // No new cut starts here, but the page already offered from it can still be read.
        expect(live.permits(previouslyIssued)).toBe(true);
        expect(live.permits({ ...previouslyIssued, recordHash: "other" })).toBe(false);
      }
      for (let offset = 0; offset < 2304; offset += 64) {
        live.append(
          Array.from({ length: 64 }, (_, j) => {
            const i = offset + j;
            return f.decode(message(`later-${i}`, i ? `later-${i - 1}` : "current", `Later ${i}`));
          }),
        );
      }
      live.snapshot();
      expect(live.permits(previouslyIssued)).toBe(true);
    },
  );

  it("refuses page cuts inside a parallel response and permits its following user turn", () => {
    const f = source();
    const records = f.append(
      message("root", null, "Question"),
      call("a1", "root", "one"),
      call("sibling", "root", "side"),
      result("u1", "a1", "one", "First result"),
      call("a2", "u1", "two"),
      message("u2", "a2", "Next question"),
    );
    const live = f.document.snapshot();
    expect(live.entries.map((entry) => entry.detail ?? entry.text)).toEqual([
      "Question",
      "Run one · one",
      "First result",
      "Run two · two",
      "Run side · side",
      "Next question",
    ]);
    expect(f.document.anchor(records[3]!.entries[0]!.id)).toBeNull();
    expect(f.document.anchor(records[4]!.entries[0]!.id)).toBeNull();
    const anchor = f.document.anchor(records[5]!.entries[0]!.id)!;
    const page = new TranscriptDocument("claude", session);
    page.append(records);
    expect(page.snapshot(anchor).entries).toEqual(live.entries);

    // A source window starting after the sibling cannot prove an assistant cut either.
    const partial = new TranscriptDocument("claude", session);
    partial.beginWindow(records[3]!.start);
    partial.append(records.slice(3));
    partial.snapshot();
    expect(partial.anchor(records[4]!.entries[0]!.id)).toBeNull();
  });

  it("rejects a user-turn cut when its displayed prefix includes later-written tool activity", () => {
    const f = source();
    const records = f.append(
      message("root", null, "Question"),
      call("a", "root", "one"),
      message("next", "a", "Next"),
    );
    f.append(
      result("late", "a", "one", "Late result"),
      message("current", "next", "Current", "assistant"),
    );
    const live = f.document.snapshot();
    expect(live.entries.map((entry) => entry.detail ?? entry.text)).toEqual([
      "Question",
      "Run one · one",
      "Late result",
      "Next",
      "Current",
    ]);
    expect(f.document.anchor(records[2]!.entries[0]!.id)).toBeNull();
  });

  it("projects a proven inherited ancestor without trusting an unbound older window", () => {
    const f = source();
    const records = f.append(
      message("root", null, "Root", "user", { sessionId: other }),
      message("abandoned", "root", "Wrong branch", "assistant", {
        timestamp: "2027-01-01T00:00:00Z",
      }),
      message("older", "root", "Older", "user", {
        sessionId: other,
        timestamp: "2026-01-01T00:00:00Z",
      }),
      message("current", "older", "Current", "assistant", { timestamp: "2028-01-01T00:00:00Z" }),
    );
    const live = f.document.snapshot();
    expect(live.entries.map((entry) => entry.text)).toEqual(["Root", "Older", "Current"]);
    const anchor = f.document.anchor(live.entries[1]!.id)!;
    expect(Object.isFrozen(anchor)).toBe(true);
    const older = new TranscriptDocument("claude", session);
    older.append(records.slice(0, 3));
    expect(older.snapshot()).toMatchObject({ state: "unbound", entries: [] });
    const page = older.snapshot(anchor);
    expect(page.entries.map((entry) => entry.text)).toEqual(["Root", "Older"]);
    expect(older.anchor(page.entries[1]!.id)).not.toBeNull();
    // The abandoned later branch makes a further cut at Root ambiguous.
    expect(older.anchor(page.entries[0]!.id)).toBeNull();
    expect(JSON.stringify(page.entries)).not.toMatch(/recordHash|entryHash|nodeId|sessionId/);
  });

  it("rejects an altered parent link even when the anchor text and native ID are unchanged", () => {
    const f = source();
    const records = f.append(message("root", null, "Root"), message("next", "root", "Next"));
    const snapshot = f.document.snapshot();
    const anchor = f.document.anchor(snapshot.entries[1]!.id)!;
    const changed = new TranscriptDocument("claude", session);
    changed.append([records[0]!, { ...records[1]!, node: { ...records[1]!.node!, parent: null } }]);
    expect(changed.snapshot(anchor)).toMatchObject({ state: "unbound", entries: [] });
    f.append(message("last", "next", "Last"));
    expect(f.document.anchor(snapshot.entries[1]!.id)).toBeNull();
    f.document.snapshot();
    f.document.close();
    expect(f.document.anchor(snapshot.entries[1]!.id)).toBeNull();
  });

  it("requires the canonical Codex header and exact anchor end for a sequential page", () => {
    const f = source("codex");
    const records = f.append(header, codex("Earlier"), codex("Latest"));
    const snapshot = f.document.snapshot();
    const anchor = f.document.anchor(snapshot.entries[1]!.id)!;
    const page = new TranscriptDocument("codex", session);
    page.append(records);
    expect(page.snapshot(anchor).entries.map((entry) => entry.text)).toEqual(["Earlier", "Latest"]);
    const unproven = new TranscriptDocument("codex", session);
    unproven.beginWindow(records[1]!.start);
    unproven.append(records.slice(1));
    expect(unproven.snapshot(anchor).state).toBe("unsupported");
    expect(page.snapshot({ ...anchor, end: anchor.end + 1 }).state).toBe("unbound");
  });
});

describe("Claude active conversation projection", () => {
  it("discards an old answer when a malformed duplicate replaces its UUID", () => {
    const { append, document, texts } = source();
    append(message("root", null, "Question"), message("answer", "root", "Old answer", "assistant"));
    texts();
    append(
      message("answer", "root", null, "assistant", {
        message: { role: "developer", content: "INTERNAL" },
      }),
    );
    expect(document.snapshot().change).toBe("replace");
    expect(texts()).toEqual(["Question"]);
  });
  it("keeps a framing notice at its source position when a reply is appended", () => {
    const { append, skip, document } = source();
    append(message("root", null, "Question"));
    skip("invalid-json");
    append(message("answer", "root", "Answer", "assistant"));
    const previous = document.snapshot();
    expect(previous.entries.map((entry) => entry.text)).toEqual([
      "Question",
      "1 step couldn't be shown here.",
      "Answer",
    ]);
    append(message("next", "answer", "Next"));
    const current = document.snapshot();
    expect(current.change).toBe("append");
    expect(current.entries.slice(0, -1)).toEqual(previous.entries);
  });
  it("merges steps it can't show into one line where they occur", () => {
    const { append, skip, document } = source();
    append(message("root", null, "Question"));
    // A record of a kind this computer doesn't know that may hold content, outside the links.
    const unknown = { type: "future", sessionId: session, content: "?" };
    skip("invalid-json");
    const first = document.snapshot().entries[1]!;
    append(unknown);
    skip("invalid-json");
    append(message("answer", "root", "Answer", "assistant"), unknown);
    const entries = document.snapshot().entries;
    expect(entries.map((entry) => [entry.kind, entry.text])).toEqual([
      ["user", "Question"],
      ["unsupported", "3 steps couldn't be shown here."],
      ["assistant", "Answer"],
      ["unsupported", "1 step couldn't be shown here."],
    ]);
    // The line keeps the first step's ID as more steps join it.
    expect(entries[1]!.id).toBe(first.id);
  });
  it("does not duplicate the unloaded-history notice for a skipped tail prefix", () => {
    const { decode, skip, append, document } = source();
    const skipped = decode(message("old", null, "Not loaded"));
    document.beginWindow(skipped.end);
    skip("partial-prefix");
    append(message("current", "missing", "Recent"));
    expect(document.snapshot().entries.map((entry) => entry.text)).toEqual([
      "Earlier conversation is not loaded.",
      "Recent",
    ]);
  });
  it("requires a current main leaf with the expected session, while retaining inherited ancestors", () => {
    const { append, document, texts } = source();
    expect(document.snapshot().state).toBe("unbound");
    append(message("old", null, "Inherited", "user", { sessionId: other }));
    expect(document.snapshot().state).toBe("unbound");
    append(message("current", "old", "Current", "assistant"));
    expect(texts()).toEqual(["Inherited", "Current"]);
    append(message("different", "current", "Other writer", "user", { sessionId: other }));
    expect(document.snapshot()).toMatchObject({ state: "unbound", entries: [], change: "replace" });
  });

  it("replaces an abandoned branch and ignores later sidechain and metadata leaves", () => {
    const { append, document, texts } = source();
    append(message("root", null, "Question"), message("old", "root", "Abandoned", "assistant"));
    expect(texts()).toEqual(["Question", "Abandoned"]);
    append(message("new", "root", "Current", "assistant"));
    expect(document.snapshot()).toMatchObject({ state: "ready", change: "replace" });
    append(
      message("old-child", "old", "Old child secret", "assistant", { isSidechain: true }),
      { type: "progress", uuid: "progress", parentUuid: "new" },
      message("meta", "progress", "Internal instruction", "user", { isMeta: true }),
    );
    expect(texts()).toEqual(["Question", "Current"]);
  });

  it("uses the last occurrence of a duplicated UUID", () => {
    const { append, document, texts } = source();
    append(message("root", null, "Question"), message("answer", "root", "Draft", "assistant"));
    texts();
    append(message("answer", "root", "Finished", "assistant"));
    expect(document.snapshot().change).toBe("replace");
    expect(texts()).toEqual(["Question", "Finished"]);
  });

  it("keeps unknown records as placeholders without treating them as session proof", () => {
    const { append, document } = source();
    append({
      type: "future",
      uuid: "unknown",
      parentUuid: null,
      sessionId: session,
      secret: "hidden",
    });
    expect(document.snapshot()).toMatchObject({ state: "unbound", entries: [] });
    append(message("current", "unknown", "Visible"));
    const snapshot = document.snapshot();
    expect(snapshot.state).toBe("ready");
    expect(snapshot.entries.map((entry) => entry.kind)).toEqual(["unsupported", "user"]);
    expect(JSON.stringify(snapshot)).not.toContain("hidden");
  });

  it("labels incomplete ancestry instead of inventing a root", () => {
    const { append, document } = source();
    append(message("tail", "missing", "Recent"));
    expect(document.snapshot()).toMatchObject({ state: "ready", history: "unlinked" });
    expect(document.snapshot().entries.map((entry) => entry.text)).toEqual([
      "Some earlier conversation entries could not be linked.",
      "Recent",
    ]);
  });

  it.each([false, true])("rejects cyclic ancestry (with a terminal: %s)", (terminal) => {
    const { append, document } = source();
    append(message("a", "b", "A"), message("b", "a", "B"));
    if (terminal) append(message("c", "b", "C"));
    expect(document.snapshot()).toMatchObject({ state: "unsupported", entries: [] });
  });

  it("shows Claude Code's notices after the last reply, such as the recap", () => {
    const { append, texts } = source();
    const notice = (uuid: string, parentUuid: string, subtype: string, extra = {}) => ({
      type: "system",
      subtype,
      uuid,
      parentUuid,
      sessionId: session,
      ...extra,
    });
    append(
      message("ask", null, "Fix the build"),
      message("reply", "ask", "Fixed.", "assistant"),
      notice("hooks", "reply", "stop_hook_summary", { hookCount: 1 }),
      notice("took", "hooks", "turn_duration", { durationMs: 36_000 }),
    );
    expect(texts()).toEqual(["Fix the build", "Fixed.", "Worked for 36s"]);
    append(notice("recap", "took", "away_summary", { content: "The build is fixed." }));
    expect(texts()).toEqual([
      "Fix the build",
      "Fixed.",
      "Worked for 36s",
      "Recap: The build is fixed.",
    ]);
    // The next message continues from the notices, which keep their places.
    append(message("next", "recap", "Thanks", "user"));
    expect(texts()).toEqual([
      "Fix the build",
      "Fixed.",
      "Worked for 36s",
      "Recap: The build is fixed.",
      "Thanks",
    ]);
  });

  it("never lets a notice on an abandoned reply pick that branch", () => {
    const { append, texts } = source();
    append(
      message("ask", null, "Fix the build"),
      message("old", "ask", "First try", "assistant"),
      message("new", "ask", "Second try", "assistant"),
      {
        type: "system",
        subtype: "turn_duration",
        uuid: "late",
        parentUuid: "old",
        sessionId: session,
        durationMs: 5000,
      },
    );
    expect(texts()).toEqual(["Fix the build", "Second try"]);
  });

  it("finds the turn's notice past a later record with no row", () => {
    const { append, texts } = source();
    const system = (uuid: string, parentUuid: string, extra: Record<string, unknown>) => ({
      type: "system",
      uuid,
      parentUuid,
      sessionId: session,
      ...extra,
    });
    append(
      message("ask", null, "Fix the build"),
      message("reply", "ask", "Fixed.", "assistant"),
      system("took", "reply", { subtype: "turn_duration", durationMs: 9000 }),
      system("hooks", "reply", { subtype: "stop_hook_summary", hookCount: 1 }),
    );
    expect(texts()).toEqual(["Fix the build", "Fixed.", "Worked for 9s"]);
    // A hidden record between the reply and a notice doesn't hide the notice.
    append(
      system("hidden", "took", { subtype: "informational", content: "x", isMeta: true }),
      system("recap", "hidden", { subtype: "away_summary", content: "Done." }),
    );
    expect(texts()).toEqual(["Fix the build", "Fixed.", "Worked for 9s", "Recap: Done."]);
  });

  it("shows a compaction that ends the conversation so far", () => {
    const { append, texts } = source();
    append(message("ask", null, "Hello"), message("reply", "ask", "Hi", "assistant"), {
      type: "system",
      subtype: "compact_boundary",
      uuid: "boundary",
      parentUuid: null,
      logicalParentUuid: "reply",
      sessionId: session,
    });
    expect(texts()).toEqual(["Hello", "Hi", "Conversation compacted"]);
  });

  it("follows a compaction back to the conversation it summarized", () => {
    const { append, document, texts } = source();
    append(message("old", null, "Before compaction"));
    texts();
    append(
      {
        type: "system",
        subtype: "compact_boundary",
        uuid: "boundary",
        parentUuid: null,
        logicalParentUuid: "old",
      },
      message("summary", "boundary", "Summary text", "user", { isCompactSummary: true }),
      message("new", "summary", "After compaction", "assistant"),
    );
    const snapshot = document.snapshot();
    // The compaction continues the same conversation rather than replacing it.
    expect(snapshot).toMatchObject({ state: "ready", history: "complete", change: "append" });
    // The summary sits where the conversation was compacted, after what it summarized.
    expect(snapshot.entries.map((entry) => entry.text)).toEqual([
      "Before compaction",
      "Conversation compacted",
      "Conversation summary",
      "After compaction",
    ]);
    expect(snapshot.entries[2]).toMatchObject({
      kind: "group",
      detail: "Summary text",
      collapsed: true,
    });
  });

  it("offers older pages before a compaction when a window starts there", () => {
    const f = source();
    const records = [
      message("old", null, "Before compaction"),
      {
        type: "system",
        subtype: "compact_boundary",
        uuid: "boundary",
        parentUuid: null,
        logicalParentUuid: "old",
        sessionId: session,
      },
      message("summary", "boundary", "Summary text", "user", { isCompactSummary: true }),
      message("new", "summary", "After compaction", "assistant"),
    ].map(f.decode);
    const document = new TranscriptDocument("claude", session);
    document.beginWindow(records[1]!.start);
    document.append(records.slice(1));
    const snapshot = document.snapshot();
    // The conversation before the compaction is still there to page back to.
    expect(snapshot).toMatchObject({ state: "ready", history: "unloaded" });
    expect(
      snapshot.entries.filter((entry) => !entry.id.startsWith("history:")).map((e) => e.text),
    ).toEqual(["Conversation summary", "After compaction"]);
    // A chain that leaves the window still has earlier history to load.
    const partial = new TranscriptDocument("claude", session);
    partial.beginWindow(records[3]!.start);
    partial.append(records.slice(3));
    expect(partial.snapshot()).toMatchObject({ state: "ready", history: "unloaded" });
  });

  it("shows reasoning on the active chain only as a collapsed Thinking step", () => {
    const { append, texts } = source();
    append(
      message("root", null, "Question"),
      message(
        "thinking",
        "root",
        [{ type: "thinking", thinking: "Private reasoning" }],
        "assistant",
      ),
      message("answer", "thinking", "Answer", "assistant"),
    );
    expect(texts()).toEqual(["Question", "Thinking", "Answer"]);
  });
});

describe("Claude parallel tools", () => {
  it("recovers missing response blocks and completions, keeping a different response out", () => {
    const { append, document } = source();
    append(
      message("root", null, "Question"),
      call("a", "root", "one"),
      call("b", "a", "two"),
      result("rb", "b", "two", "Second result"),
      result("ra", "a", "one", "First result"),
      call("abandoned", "root", "old", "old-response"),
      result("old-result", "abandoned", "old", "Abandoned output"),
      message("final", "ra", "Done", "assistant"),
    );
    const entries = document.snapshot().entries;
    expect(entries.map((entry) => entry.text)).toEqual([
      "Question",
      "Run one · one",
      "Run two · two",
      "Tool result",
      "Tool result",
      "Done",
    ]);
    expect(
      entries.filter((entry) => entry.kind === "tool-result").map((entry) => entry.detail),
    ).toEqual(["Second result", "First result"]);
    expect(JSON.stringify(entries)).not.toContain("Abandoned");
  });

  it("keeps on-chain content in place when a response has later blocks", () => {
    const { append, document } = source();
    append(
      message("root", null, "Question"),
      call("a", "root", "one"),
      result("ra", "a", "one", "First result"),
      call("b", "ra", "two"),
      call("c", "b", "three"),
      result("rc", "c", "three", "Third result"),
      result("rb", "b", "two", "Second result"),
      message("final", "rb", "Done", "assistant"),
    );
    expect(document.snapshot().entries.map((entry) => entry.detail ?? entry.text)).toEqual([
      "Question",
      "Run one · one",
      "First result",
      "Run two · two",
      "Run three · three",
      "Third result",
      "Second result",
      "Done",
    ]);
  });

  it.each(["source", "unique-call"])("recovers a detached result using %s evidence", (proof) => {
    const { append, document } = source();
    append(
      message("root", null, "Question"),
      call("a", "root", "one"),
      {
        ...result("detached", null, "one", "Recovered"),
        ...(proof === "source" && { sourceToolAssistantUUID: "a" }),
      },
      message("final", "a", "Done", "assistant"),
    );
    expect(document.snapshot().entries.some((entry) => entry.detail === "Recovered")).toBe(true);
  });

  it.each([true, false])(
    "keeps what the owner typed with a refusal right after the refused step (on chain: %s)",
    (onChain) => {
      const { append, document } = source();
      const refusal = (id: string, parent: string | null) =>
        message(
          id,
          parent,
          [{ type: "tool_result", tool_use_id: "one", content: "Rejected", is_error: true }],
          "user",
          { toolDenialKind: "user-rejected", userFeedback: "Try the other folder" },
        );
      append(
        message("root", null, "Question"),
        call("a", "root", "one"),
        onChain
          ? refusal("refused", "a")
          : { ...refusal("refused", null), sourceToolAssistantUUID: "a" },
        message("final", onChain ? "refused" : "a", "Done", "assistant"),
      );
      expect(document.snapshot().entries.map((entry) => [entry.kind, entry.text])).toEqual([
        ["user", "Question"],
        ["tool-call", "Run one · one"],
        ["tool-result", "Declined"],
        ["user", "Try the other folder"],
        ["assistant", "Done"],
      ]);
    },
  );

  it("rejects contradictory source evidence, ambiguous IDs and mixed off-chain user records", () => {
    const { append, document } = source();
    append(
      message("root", null, "Question"),
      call("old", "root", "one", "old-response"),
      call("a", "root", "one"),
      call("b", "a", "two"),
      { ...result("bad-source", null, "two", "Wrong source"), sourceToolAssistantUUID: "old" },
      result("ambiguous", null, "one", "Ambiguous result"),
      message("mixed", "b", [
        { type: "tool_result", tool_use_id: "two", content: "Mixed result" },
        { type: "text", text: "Abandoned user content" },
      ]),
      message("final", "a", "Done", "assistant"),
    );
    const serialized = JSON.stringify(document.snapshot().entries);
    for (const text of [
      "Wrong source",
      "Ambiguous result",
      "Mixed result",
      "Abandoned user content",
    ])
      expect(serialized).not.toContain(text);
  });

  it("prefers an on-chain result and suppresses duplicate completions", () => {
    const { append, document } = source();
    append(
      message("root", null, "Question"),
      call("a", "root", "one"),
      result("stray", "a", "one", "Stray copy"),
      result("on-chain", "a", "one", "Chosen result"),
      { ...result("duplicate", "on-chain", "one", "Duplicate copy"), sourceToolAssistantUUID: "a" },
      message("final", "duplicate", "Done", "assistant"),
    );
    expect(
      document
        .snapshot()
        .entries.filter((entry) => entry.kind === "tool-result")
        .map((entry) => entry.detail),
    ).toEqual(["Chosen result"]);
  });

  it("uses completion timestamps for recovered results with file position as a tie-breaker", () => {
    const { append, document } = source();
    append(
      message("root", null, "Question"),
      call("a", "root", "one"),
      call("b", "a", "two"),
      { ...result("later", "a", "one", "Later"), timestamp: "2026-10-21T10:00:00.9Z" },
      { ...result("earlier", "b", "two", "Earlier"), timestamp: "2026-10-21T10:00:00.100000Z" },
      message("final", "a", "Done", "assistant"),
    );
    expect(
      document
        .snapshot()
        .entries.filter((entry) => entry.kind === "tool-result")
        .map((entry) => entry.detail),
    ).toEqual(["Earlier", "Later"]);
  });

  it("handles multiple tool results in one record independently", () => {
    const { append, document } = source();
    append(
      message("root", null, "Question"),
      call("a", "root", "one"),
      call("b", "a", "two"),
      message("multi", "a", [
        { type: "tool_result", tool_use_id: "one", content: "One" },
        { type: "tool_result", tool_use_id: "two", content: "Two" },
      ]),
      message("final", "a", "Done", "assistant"),
    );
    expect(
      document
        .snapshot()
        .entries.filter((entry) => entry.kind === "tool-result")
        .map((entry) => entry.detail),
    ).toEqual(["One", "Two"]);
  });

  it("uses a total ordering when recovered results have mixed timestamp availability", () => {
    const { append, document } = source();
    append(
      message("root", null, "Question"),
      call("a", "root", "one"),
      call("b", "a", "two"),
      call("c", "b", "three"),
      result("unknown-time", "a", "one", "Unknown time"),
      { ...result("later", "b", "two", "Later"), timestamp: "2026-10-21T10:00:00.900Z" },
      { ...result("earlier", "c", "three", "Earlier"), timestamp: "2026-10-21T10:00:00.100Z" },
      message("final", "a", "Done", "assistant"),
    );
    expect(
      document
        .snapshot()
        .entries.filter((entry) => entry.kind === "tool-result")
        .map((entry) => entry.detail),
    ).toEqual(["Earlier", "Later", "Unknown time"]);
    expect(document.snapshot().change).toBe("unchanged");
  });
});

describe("grouped subagent activity", () => {
  it("keeps separate unnamed sidechain roots grouped at their active ancestor", () => {
    const { append, document } = source();
    append(
      message("root", null, "Question"),
      message("child-a", "root", "Child A", "assistant", { isSidechain: true }),
      message("child-b", "root", "Child B", "assistant", { isSidechain: true }),
      message("answer", "root", "Answer", "assistant"),
    );
    const before = document.snapshot();
    expect(before.entries.map((entry) => entry.kind)).toEqual([
      "user",
      "group",
      "group",
      "assistant",
    ]);
    expect(before.entries[1]!.detail).toBe("assistant: Child A");
    expect(before.entries[2]!.detail).toBe("assistant: Child B");
    append(message("next", "answer", "Next question"));
    const next = document.snapshot();
    expect(next.change).toBe("append");
    expect(next.entries.slice(0, -1)).toEqual(before.entries);
  });
  it("includes only sidechains linked to the selected branch, including recovered parallel calls", () => {
    const { append, document } = source();
    append(
      message("root", null, "Question"),
      call("old", "root", "old", "abandoned"),
      call("a", "root", "one"),
      call("b", "a", "two"),
      message("child-one", "b", "Child text", "assistant", {
        isSidechain: true,
        agentId: "worker",
      }),
      {
        ...result("child-result", "child-one", "one", "Child result"),
        isSidechain: true,
        agentId: "worker",
      },
      message("old-child", "old", "Abandoned child", "assistant", {
        isSidechain: true,
        agentId: "other-worker",
      }),
      message("unknown-child", "missing", "Unproven secret", "assistant", { isSidechain: true }),
      message("final", "a", "Done", "assistant"),
    );
    const entries = document.snapshot().entries;
    const groups = entries.filter((entry) => entry.kind === "group");
    expect(groups).toHaveLength(1);
    expect(groups[0]).toMatchObject({ text: "Subagent conversation", collapsed: true });
    expect(groups[0]!.detail).toContain("Child text");
    expect(groups[0]!.detail).toContain("Child result");
    expect(entries.some((entry) => entry.kind === "tool-result")).toBe(false);
    expect(entries.some((entry) => entry.kind === "unsupported")).toBe(true);
    const serialized = JSON.stringify(entries);
    for (const text of ["Abandoned child", "Unproven secret", "worker", "other-worker"])
      expect(serialized).not.toContain(text);
  });

  it("does not expose unlinked cyclic subagent payloads", () => {
    const { append, document } = source();
    append(
      message("root", null, "Question"),
      message("a", "b", "Secret A", "assistant", { isSidechain: true }),
      message("b", "a", "Secret B", "assistant", { isSidechain: true }),
    );
    const entries = document.snapshot().entries;
    expect(entries.map((entry) => entry.kind)).toEqual(["unsupported", "user"]);
    expect(JSON.stringify(entries)).not.toContain("Secret");
  });

  it.each([false, true])(
    "marks an exactly filled group truncated if another record follows: %s",
    (extra) => {
      const { append, document } = source();
      append(
        message("root", null, "Question"),
        message(
          "child",
          "root",
          "x".repeat(TRANSCRIPT_DETAIL_BYTES - "assistant: ".length),
          "assistant",
          { isSidechain: true },
        ),
      );
      if (extra)
        append(
          message("child-more", "child", "More child text", "assistant", { isSidechain: true }),
        );
      const group = document.snapshot().entries[1]!;
      expect(group).toMatchObject({ kind: "group", collapsed: true });
      expect(Buffer.byteLength(group.detail!)).toBe(TRANSCRIPT_DETAIL_BYTES);
      expect(group.truncated).toBe(extra ? true : undefined);
    },
  );
});

describe("Codex canonical file projection", () => {
  it("requires the first canonical header and ignores inherited later metadata", () => {
    const { append, document, texts } = source("codex");
    expect(document.snapshot().state).toBe("unbound");
    append({ ...header, payload: { id: session, session_id: other } }, codex("Current"));
    append({ ...header, payload: { id: other } }, codex("Continued"));
    expect(document.snapshot().state).toBe("ready");
    expect(texts()).toEqual(["Current", "Continued"]);
  });

  it("cannot repair a mismatched first header using a later matching header or window", () => {
    const { append, document } = source("codex");
    append({ ...header, payload: { id: other } }, codex("Wrong transcript"));
    expect(document.snapshot()).toMatchObject({ state: "unbound", entries: [] });
    document.beginWindow(document.cursor);
    append(header, codex("Still wrong"));
    expect(document.snapshot()).toMatchObject({ state: "unbound", entries: [] });
  });

  it("supports a bounded tail only after header validation at offset zero", () => {
    const { append, document, texts } = source("codex");
    append(header);
    const tail = document.cursor;
    document.beginWindow(tail);
    append(codex("Recent"));
    expect(document.snapshot()).toMatchObject({
      state: "ready",
      history: "unloaded",
      change: "replace",
    });
    expect(texts()).toEqual(["Earlier conversation is not loaded.", "Recent"]);
    const unverified = source("codex");
    unverified.document.beginWindow(tail);
    const record = unverified.decode(header);
    unverified.document.append([{ ...record, start: tail, end: tail + record.end }]);
    expect(unverified.document.snapshot()).toMatchObject({ state: "unsupported", entries: [] });
  });

  it("does not revive a legacy rollback by discarding the window", () => {
    const { append, document } = source("codex");
    append(header, codex("Before rollback"));
    expect(document.snapshot().state).toBe("ready");
    append({ type: "event_msg", payload: { type: "thread_rolled_back", num_turns: 1 } });
    expect(document.snapshot()).toMatchObject({
      state: "unsupported",
      entries: [],
      change: "replace",
    });
    document.beginWindow(document.cursor);
    append(codex("Later"));
    expect(document.snapshot()).toMatchObject({ state: "unsupported", entries: [] });
  });

  it("groups inter-agent activity and compaction without forwarding payloads or duplicate replacements", () => {
    const { append, document } = source("codex");
    append(
      header,
      codex("Main"),
      { type: "inter_agent_communication", payload: { content: "Child private metadata" } },
      { type: "turn_context", payload: { internal: "Private context" } },
      {
        type: "compacted",
        payload: { message: "Summary", replacement_history: [codex("Duplicate")] },
      },
      codex("After"),
    );
    const entries = document.snapshot().entries;
    expect(entries.map((entry) => entry.kind)).toEqual(["user", "group", "group", "user"]);
    expect(entries[1]!.text).toBe("Subagent activity");
    expect(entries[2]).toMatchObject({
      text: "Conversation summary",
      detail: "Summary",
      collapsed: true,
    });
    expect(JSON.stringify(entries)).not.toMatch(/Private context|Duplicate|Child private metadata/);
  });
});

describe("projection lifetime and bounds", () => {
  it("labels Claude ancestry lost to eviction and replaces the retained presentation", () => {
    const { append, document } = source();
    for (let i = 0; i < 40; i++)
      append(message(`message-${i}`, i ? `message-${i - 1}` : null, `${i}: ${"x".repeat(16000)}`));
    const before = document.snapshot();
    expect(before).toMatchObject({ state: "ready", history: "truncated" });
    append(message("message-40", "message-39", `40: ${"x".repeat(16000)}`));
    const after = document.snapshot();
    expect(after).toMatchObject({ state: "ready", history: "truncated", change: "replace" });
    expect(after.entries.at(-1)!.text).toMatch(/^40:/);
  });
  it("distinguishes appends, unchanged snapshots and replacements without exposing graph metadata", () => {
    const { append, document } = source();
    append(message("root", null, "Question"));
    expect(document.snapshot().change).toBe("replace");
    expect(document.snapshot().change).toBe("unchanged");
    append(message("answer", "root", "Answer", "assistant"));
    const snapshot = document.snapshot();
    expect(snapshot.change).toBe("append");
    expect(Object.isFrozen(snapshot)).toBe(true);
    expect(Object.isFrozen(snapshot.entries)).toBe(true);
    for (const entry of snapshot.entries) expect(Object.isFrozen(entry)).toBe(true);
    expect(JSON.stringify(snapshot)).not.toMatch(/parent|response-answer|sessionId|11111111|uuid/);
    document.beginWindow(0);
    // A window reset must clear even if the resulting presentation has the same prefix.
    const first = decodeTranscriptRecord("claude", {
      kind: "record",
      start: 0,
      end: 1,
      value: message("root", null, "Question"),
    });
    document.append([first]);
    expect(document.snapshot().change).toBe("replace");
  });

  it("caps retained decoded bytes, retains recent content and labels eviction", () => {
    const { append, document } = source("codex");
    append(header);
    for (let i = 0; i < 40; i++) append(codex(`${i}: ${"x".repeat(16000)}`));
    expect(document.retainedBytes).toBeLessThanOrEqual(TRANSCRIPT_DOCUMENT_BYTES);
    expect(document.retainedRecords).toBeLessThan(40);
    const snapshot = document.snapshot();
    expect(snapshot).toMatchObject({ state: "ready", history: "truncated" });
    expect(snapshot.entries[0]!.text).toBe("Earlier conversation omitted to save memory.");
    expect(snapshot.entries.at(-1)!.text).toMatch(/^39:/);
    expect(Buffer.byteLength(JSON.stringify(snapshot.entries))).toBeLessThanOrEqual(
      TRANSCRIPT_DOCUMENT_BYTES,
    );
  });

  it("bounds small records independently from their byte size", () => {
    const { append, document } = source("codex");
    append(header);
    for (let i = 0; i < TRANSCRIPT_DOCUMENT_RECORDS + 10; i++) append(codex(`${i}`));
    expect(document.retainedRecords).toBe(TRANSCRIPT_DOCUMENT_RECORDS);
    expect(document.snapshot()).toMatchObject({ state: "ready", history: "truncated" });
  });

  it("keeps no bookkeeping that shows nothing and links nothing, so rows stay", () => {
    const claude = source();
    claude.append(message("root", null, "Question"));
    for (let i = 0; i < TRANSCRIPT_DOCUMENT_RECORDS + 10; i++)
      claude.append({ type: "mode", mode: "normal", sessionId: session });
    claude.append(message("answer", "root", [{ type: "text", text: "Answer" }], "assistant"));
    expect(claude.document.retainedRecords).toBe(2);
    expect(claude.document.snapshot()).toMatchObject({ state: "ready", history: "complete" });
    expect(claude.texts()).toEqual(["Question", "Answer"]);

    const codexSource = source("codex");
    codexSource.append(header, codex("First"));
    for (let i = 0; i < TRANSCRIPT_DOCUMENT_RECORDS + 10; i++)
      codexSource.append({ type: "turn_context" });
    expect(codexSource.document.retainedRecords).toBe(1);
    expect(codexSource.texts()).toEqual(["First"]);
  });

  it("links a record whose parent is a link folded into a later one", () => {
    const f = source();
    f.append(
      message("root", null, "Question"),
      { type: "progress", uuid: "g1", parentUuid: "root", sessionId: session },
      { type: "progress", uuid: "g2", parentUuid: "g1", sessionId: session },
      message("follow", "g1", "Follow-up"),
      message("side", "g1", [{ type: "text", text: "Subagent work" }], "assistant", {
        isSidechain: true,
      }),
    );
    expect(f.document.retainedRecords).toBe(4);
    expect(f.document.snapshot()).toMatchObject({ state: "ready", history: "complete" });
    expect(f.texts()).toEqual(["Question", "Subagent conversation", "Follow-up"]);
  });

  it("issues the same anchor for a record past a folded chain, wherever the window starts", () => {
    const f = source();
    const records = [
      message("root", null, "Question"),
      { type: "progress", uuid: "g1", parentUuid: "root", sessionId: session },
      { type: "progress", uuid: "g2", parentUuid: "g1", sessionId: session },
      { type: "progress", uuid: "g3", parentUuid: "g2", sessionId: session },
      message("follow", "g2", "Follow-up"),
    ].map(f.decode);
    const anchorFrom = (at: number) => {
      const document = new TranscriptDocument("claude", session);
      document.beginWindow(records[at]!.start);
      document.append(records.slice(at));
      const entry = document.snapshot().entries.find((value) => value.text === "Follow-up")!;
      return document.anchor(entry.id);
    };
    // From g2 the chain's ancestor is g1, which this window lacks; from root it is root.
    const live = anchorFrom(2);
    expect(live).not.toBeNull();
    expect(anchorFrom(0)).toEqual(live);
    // An older page's document, which starts before the chain, accepts the live anchor.
    const page = new TranscriptDocument("claude", session);
    page.append(records);
    expect(page.snapshot(live!)).toMatchObject({ state: "ready" });
  });

  it("keeps a chain of rowless records as its newest, at that record's own offset", () => {
    const chain = (count: number) => {
      const values: Record<string, unknown>[] = [message("root", null, "Question")];
      let parent = "root";
      for (let i = 0; i < count; i++) {
        values.push({
          type: "attachment",
          uuid: `link${i}`,
          parentUuid: parent,
          sessionId: session,
        });
        parent = `link${i}`;
      }
      values.push(message("answer", parent, [{ type: "text", text: "Answer" }], "assistant"));
      return values;
    };
    const whole = source();
    const records = chain(TRANSCRIPT_DOCUMENT_RECORDS * 2).map(whole.decode);
    for (let i = 0; i < records.length; i += 64) whole.document.append(records.slice(i, i + 64));
    expect(whole.document.retainedRecords).toBe(3);
    const snapshot = whole.document.snapshot();
    expect(snapshot).toMatchObject({ state: "ready", history: "complete" });
    expect(whole.texts()).toEqual(["Question", "Answer"]);
    const newest = records.at(-2)!;
    expect(snapshot.branch).toMatchObject({
      kind: "claude",
      nodes: [
        { id: "root", start: 0 },
        { id: newest.node!.id, start: newest.start },
        { id: "answer", start: records.at(-1)!.start },
      ],
    });
    expect(whole.document.anchor(snapshot.entries.at(-1)!.id)).not.toBeNull();

    // A window starting partway along the chain reports the same node at the same offset.
    const part = new TranscriptDocument("claude", session);
    part.beginWindow(records[100]!.start);
    for (let i = 100; i < records.length; i += 64) part.append(records.slice(i, i + 64));
    const partial = part.snapshot();
    expect(partial.branch).toMatchObject({
      kind: "claude",
      nodes: [
        { id: newest.node!.id, start: newest.start },
        { id: "answer", start: records.at(-1)!.start },
      ],
    });
  });

  it("caps visible entries while keeping the newest rows", () => {
    const { append, document } = source("codex");
    append(header);
    for (let i = 0; i < 70; i++)
      append({
        type: "response_item",
        payload: {
          type: "message",
          role: "assistant",
          content: Array.from({ length: 31 }, (_, j) => ({
            type: "output_text",
            text: `${i}:${j}`,
          })),
        },
      });
    const snapshot = document.snapshot();
    expect(snapshot.entries).toHaveLength(TRANSCRIPT_DOCUMENT_ENTRIES);
    expect(snapshot.history).toBe("truncated");
    expect(snapshot.entries.at(-1)!.text).toBe("69:30");
  });

  it("validates a whole batch before mutating state", () => {
    const { append, decode, document } = source("codex");
    append(header);
    const cursor = document.cursor;
    const retained = document.retainedRecords;
    const first = decode(codex("One"));
    const second = decode(codex("Two"));
    expect(() => document.append([first, { ...second, start: first.start }])).toThrow(RangeError);
    expect(document.cursor).toBe(cursor);
    expect(document.retainedRecords).toBe(retained);
    expect(() => document.append(Array(65).fill(first))).toThrow(RangeError);
    document.append([first, second]);
    expect(document.snapshot().entries.map((entry) => entry.text)).toEqual(["One", "Two"]);
  });

  it("clears memory on close and cannot reopen or append", () => {
    const { append, document } = source();
    append(message("root", null, "Visible"));
    document.snapshot();
    document.close();
    expect(document.retainedBytes).toBe(0);
    expect(document.retainedRecords).toBe(0);
    expect(document.snapshot()).toMatchObject({ state: "closed", entries: [] });
    expect(() => document.beginWindow(0)).toThrow(RangeError);
    expect(() => document.append([])).toThrow(RangeError);
  });

  it.each([-1, NaN, Infinity, 0.1, Number.MAX_SAFE_INTEGER + 1])(
    "rejects invalid window offsets: %s",
    (offset) => {
      expect(() => new TranscriptDocument("claude", session).beginWindow(offset)).toThrow(
        RangeError,
      );
    },
  );

  it("rejects invalid identities and invalid record offsets", () => {
    expect(() => new TranscriptDocument("claude", "invalid")).toThrow(TypeError);
    expect(() => new TranscriptDocument("other" as TranscriptAgent, session)).toThrow(TypeError);
    const document = new TranscriptDocument("claude", session);
    for (const [start, end] of [
      [-1, 1],
      [0, 0],
      [1, 0],
      [0, Infinity],
      [NaN, 1],
    ])
      expect(() =>
        document.append([{ start, end, kind: "ignored", entries: [] } as TranscriptRecord]),
      ).toThrow(RangeError);
  });
});

describe("a window that starts inside a Codex line", () => {
  it("hides the cut-off line and starts no older page from it", () => {
    const f = source("codex");
    f.append(header);
    f.document.beginWindow(4096);
    // The decoder reports the window's first, partial line as skipped at the window's start.
    f.document.append([
      decodeTranscriptRecord("codex", {
        kind: "skipped",
        start: 4096,
        end: 4200,
        reason: "partial-prefix",
      }),
    ]);
    const offset = 4200;
    const value = codex("First full row");
    f.document.append([
      decodeTranscriptRecord("codex", {
        kind: "record",
        start: offset,
        end: offset + Buffer.byteLength(JSON.stringify(value)) + 1,
        value,
      }),
    ]);
    const rows = f.document.snapshot().entries.filter((entry) => !entry.id.startsWith("history:"));
    expect(rows.map((entry) => entry.text)).toEqual(["First full row"]);
    expect(f.document.anchor(rows[0]!.id)).toMatchObject({ start: 4200 });
    expect(f.document.anchor("4096:0")).toBeNull();
  });
});

describe("Claude's queue of messages typed while it works", () => {
  const queue = (operation: string, content?: unknown) => ({
    type: "queue-operation",
    operation,
    sessionId: session,
    timestamp: "2026-01-01T00:00:00.000Z",
    ...(content !== undefined && { content }),
  });
  it("lists messages enqueued and not yet taken or removed, never as rows", () => {
    const { append, document } = source();
    append(message("root", null, "Question"));
    append(queue("enqueue", "First"), queue("enqueue", "Second"), queue("enqueue", "Third"));
    expect(document.snapshot().queued).toEqual([
      { text: "First" },
      { text: "Second" },
      { text: "Third" },
    ]);
    // A dequeue takes the oldest; a remove names its message.
    append(queue("dequeue"), queue("remove", "Third"));
    const snapshot = document.snapshot();
    expect(snapshot.queued).toEqual([{ text: "Second" }]);
    expect(snapshot.entries.map((entry) => entry.text)).toEqual(["Question"]);
    append(queue("popAll"));
    expect(document.snapshot().queued).toEqual([]);
  });
  it("names Claude Code's own queued notices plainly, never as raw tags", () => {
    const { append, document } = source();
    append(message("root", null, "Question"));
    append(
      queue(
        "enqueue",
        '<task-notification>\n<task-id>b1x2</task-id>\n<status>completed</status>\n<summary>Background command "npm test" completed (exit code 0)</summary>\n</task-notification>',
      ),
      queue("enqueue", "<task-notification><status>killed</status></task-notification>"),
      queue("enqueue", "<command-name>/review</command-name><command-args>PR 4</command-args>"),
      queue("enqueue", "<system-reminder>internal</system-reminder>"),
      // A message the owner typed that merely mentions a tag keeps its words.
      queue("enqueue", "why does <task-notification> show up?"),
      queue("enqueue", "<div> needs a fix"),
    );
    const queued = document.snapshot().queued!.map((item) => item.text);
    expect(queued).toEqual([
      'Background task update: Background command "npm test" completed (exit code 0)',
      "Background task update",
      "/review PR 4",
      "Message from Claude Code",
      "why does <task-notification> show up?",
      "<div> needs a fix",
    ]);
  });

  it("shows attachment-only messages as attachments", () => {
    const { append, document } = source();
    append(message("root", null, "Question"));
    append(
      queue("enqueue", [{ type: "image", source: { type: "base64", data: "AAAA" } }]),
      queue("enqueue", [
        { type: "text", text: "Look at this" },
        { type: "image", source: { type: "base64", data: "AAAA" } },
      ]),
    );
    expect(document.snapshot().queued).toEqual([
      { attachment: true },
      { text: "Look at this", attachment: true },
    ]);
  });
  it("never lists a message enqueued before the read window", () => {
    const { decode, append, document } = source();
    const before = decode(queue("enqueue", "Before the window"));
    document.beginWindow(before.end);
    append(message("root", null, "Question"));
    expect(document.snapshot().queued).toEqual([]);
    // Its dequeue takes nothing seen here.
    append(queue("enqueue", "Inside"), queue("remove", "Before the window"));
    expect(document.snapshot().queued).toEqual([{ text: "Inside" }]);
  });
  it("keeps at most eight messages of at most 500 characters", () => {
    const { append, document } = source();
    append(message("root", null, "Question"));
    append(...Array.from({ length: 10 }, (_, i) => queue("enqueue", `${i}${"x".repeat(600)}`)));
    const queued = document.snapshot().queued!;
    expect(queued).toHaveLength(8);
    expect(queued[0]!.text).toHaveLength(500);
    expect(queued[0]!.text!.startsWith("0")).toBe(true);
  });
  it("starts again with a new window and never offers a page cut", () => {
    const { append, document } = source();
    append(message("root", null, "Question"), queue("enqueue", "Queued"));
    expect(document.snapshot().queued).toHaveLength(1);
    // Queue records are kept apart from the conversation: no row, so nothing to page from.
    expect(document.retainedRecords).toBe(1);
    expect(document.snapshot().entries.map((entry) => entry.text)).toEqual(["Question"]);
    document.beginWindow(0);
    expect(document.snapshot().queued ?? []).toEqual([]);
  });
});

describe("Claude Code's turns as the terminal shows them", () => {
  const queue = (operation: string, content?: unknown, reason?: string) => ({
    type: "queue-operation",
    operation,
    sessionId: session,
    ...(content !== undefined && { content }),
    ...(reason && { reason }),
  });
  /** A message typed while Claude works, taken into its turn between tool calls. */
  const absorbed = (
    uuid: string,
    parentUuid: string,
    prompt: unknown,
    commandMode = "prompt",
    origin: Record<string, unknown> | undefined = { kind: "human" },
  ) => ({
    type: "attachment",
    uuid,
    parentUuid,
    sessionId: session,
    attachment: {
      type: "queued_command",
      prompt,
      commandMode,
      ...(origin && { origin }),
      source_uuid: "33333333-3333-4333-8333-333333333333",
      delivery_id: "delivery",
    },
  });
  const reply = (uuid: string, parent: string, text: string, response = `response-${uuid}`) =>
    message(uuid, parent, null, "assistant", {
      message: { role: "assistant", id: response, content: [{ type: "text", text }] },
    });
  const rows = (f: ReturnType<typeof source>) =>
    f.document
      .snapshot()
      .entries.filter((entry) => !entry.id.startsWith("history:"))
      .map((entry) => `${entry.kind}: ${entry.text}`);

  it("shows a message absorbed mid-turn as the owner's message where Claude took it", () => {
    const f = source();
    f.append(message("root", null, "Question"), call("c1", "root", "t1", "r1"));
    f.append(queue("enqueue", "Also check the tests"));
    expect(f.document.snapshot().queued).toEqual([{ text: "Also check the tests" }]);
    f.append(
      result("res1", "c1", "t1", "ok"),
      queue("remove", "Also check the tests", "absorbed_mid_turn"),
      absorbed("q1", "res1", "Also check the tests"),
      reply("a1", "q1", "Checked"),
    );
    const snapshot = f.document.snapshot();
    expect(snapshot.queued).toEqual([]);
    expect(rows(f)).toEqual([
      "user: Question",
      "tool-call: Run t1 · t1",
      "tool-result: Tool result",
      "user: Also check the tests",
      "assistant: Checked",
    ]);
    // The row is there before Claude answers it, so the queued item never just vanishes.
    const g = source();
    g.append(
      message("root", null, "Question"),
      call("c1", "root", "t1", "r1"),
      result("res1", "c1", "t1", "ok"),
      absorbed("q1", "res1", "Also check the tests"),
    );
    expect(rows(g).at(-1)).toBe("user: Also check the tests");
    // Its row is a turn start, so older pages can begin at it.
    const entry = f.document.snapshot().entries.find((e) => e.text === "Also check the tests")!;
    expect(f.document.anchor(entry.id)).not.toBeNull();
  });

  it("shows an absorbed message with an image as its text and a notice", () => {
    const f = source();
    f.append(
      message("root", null, "Question"),
      absorbed("q1", "root", [
        { type: "text", text: "Look at this" },
        { type: "image", source: { type: "base64", data: "AAAA" } },
      ]),
    );
    expect(rows(f)).toEqual([
      "user: Question",
      "user: Look at this",
      "status: Non-text content omitted",
    ]);
  });

  it("shows an absorbed background task notice as a status line", () => {
    const f = source();
    f.append(
      message("root", null, "Question"),
      absorbed(
        "q1",
        "root",
        "<task-notification><task-id>x</task-id><status>completed</status><summary>Build finished</summary></task-notification>",
        "task-notification",
        { kind: "task-notification" },
      ),
      reply("a1", "q1", "Noted"),
    );
    expect(rows(f)).toEqual(["user: Question", "status: Build finished", "assistant: Noted"]);
  });

  it("never shows another agent's message as the owner's", () => {
    const f = source();
    f.append(
      message("root", null, "Question"),
      absorbed("q1", "root", "Please review my change", "prompt", { kind: "peer", from: "x" }),
    );
    expect(rows(f)).toEqual(["user: Question", "status: Message from another agent"]);
  });

  it("shows nothing for a queued command it can't read or that is hidden context", () => {
    const f = source();
    f.append(
      message("root", null, "Question"),
      { ...absorbed("q1", "root", "x"), attachment: { type: "queued_command" } },
      {
        ...absorbed("q2", "q1", "reminder"),
        attachment: { type: "queued_command", prompt: "reminder", isMeta: true },
      },
      reply("a1", "q2", "Answer"),
    );
    expect(rows(f)).toEqual(["user: Question", "assistant: Answer"]);
  });

  it.each(["[Request interrupted by user]", "[Request interrupted by user for tool use]"])(
    "shows %s as Interrupted, not as the owner's message",
    (text) => {
      const f = source();
      f.append(
        message("root", null, "Question"),
        message("int", "root", [{ type: "text", text }]),
        message("next", "int", text.slice(1, -1)),
      );
      expect(rows(f)).toEqual([
        "user: Question",
        "status: Interrupted",
        `user: ${text.slice(1, -1)}`,
      ]);
    },
  );

  const typed = (uuid: string, parent: string, text: string) =>
    message(uuid, parent, text, "user", {
      promptSource: "typed",
      turnPosition: { promptIndex: 1, turnIndex: 1 },
    });
  it("drops a prompt cancelled before any output once it is sent again", () => {
    const f = source();
    const records = [
      message("root", null, "Question"),
      reply("a0", "root", "Answer"),
      typed("A", "a0", "Fix it"),
      { type: "attachment", uuid: "A-ctx", parentUuid: "A", sessionId: session },
      { type: "api-request", sessionId: session, id: "req" },
      typed("B", "a0", "Fix it properly"),
      reply("b1", "B", "Fixing"),
    ].map(f.decode);
    f.document.append(records);
    expect(rows(f)).toEqual([
      "user: Question",
      "assistant: Answer",
      "user: Fix it properly",
      "assistant: Fixing",
    ]);
    // An older page from the resent prompt never brings the cancelled one back.
    const b = f.document.snapshot().entries.find((entry) => entry.text === "Fix it properly")!;
    const anchor = f.document.anchor(b.id)!;
    expect(anchor).not.toBeNull();
    const page = new TranscriptDocument("claude", session);
    page.append(records.filter((record) => record.end <= anchor.end));
    const older = page.snapshot(anchor);
    expect(older.state).toBe("ready");
    expect(older.entries.map((entry) => entry.text)).not.toContain("Fix it");
    // Nor does a window that starts at the cancelled prompt.
    const window = new TranscriptDocument("claude", session);
    window.beginWindow(records[2]!.start);
    window.append(records.slice(2));
    expect(window.snapshot().entries.map((entry) => entry.text)).not.toContain("Fix it");
  });

  it("hides a typed prompt cancelled with nothing after it once the agent is idle", () => {
    const f = source();
    f.append(
      message("root", null, "Question"),
      reply("a0", "root", "Answer"),
      typed("A", "a0", "Fix it"),
      { type: "attachment", uuid: "A-ctx", parentUuid: "A", sessionId: session },
    );
    // Still being sent: no request yet, so it shows.
    f.document.agentIdle(true);
    expect(rows(f).at(-1)).toBe("user: Fix it");
    f.append({ type: "api-request", sessionId: session, id: "req" });
    // Claude may still be working on it.
    f.document.agentIdle(false);
    expect(rows(f).at(-1)).toBe("user: Fix it");
    f.document.agentIdle(true);
    expect(rows(f)).toEqual(["user: Question", "assistant: Answer"]);
    // Older pages can still start from the rows before it.
    const answer = f.document.snapshot().entries.find((entry) => entry.text === "Answer")!;
    expect(f.document.anchor(answer.id)).not.toBeNull();
    // An answer to it after all brings it back.
    f.document.agentIdle(false);
    f.append(reply("a1", "A-ctx", "Fixing"));
    f.document.agentIdle(true);
    expect(rows(f)).toEqual([
      "user: Question",
      "assistant: Answer",
      "user: Fix it",
      "assistant: Fixing",
    ]);
  });
});

describe("Claude Code 2.1.353 bookkeeping", () => {
  it.each([
    { type: "api-request", id: "req", params: { model: "m" }, version: "2.1.353" },
    { type: "api-request-blob", hash: "h", message: { role: "user", content: "Prompt" } },
    { type: "api-request-route", credential: "c", provider: "p" },
    {
      type: "call-started",
      input: { command: "ls" },
      name: "Bash",
      toolUseId: "t",
      lastRowUuid: "u",
      promptUuid: "p",
    },
    { type: "data-flow-records", records: [{ text: "x" }], snapshot: {}, v: 1 },
    { type: "data-flow-incomplete", codes: ["x"], v: 1 },
    { type: "session-owner", accountUuid: "a", organizationUuid: "o", via: "v" },
    { type: "tools-used", tools: ["Bash"] },
    { type: "derived-from", sessions: ["s"], v: 1 },
    { type: "bridge-session", bridgeSessionId: "b", lastSequenceNum: 1 },
  ])("shows no row and no unshown step for $type", (record) => {
    const f = source();
    f.append(message("root", null, "Question"), { ...record, sessionId: session });
    f.append(
      message("a1", "root", null, "assistant", {
        message: { role: "assistant", id: "r", content: [{ type: "text", text: "Answer" }] },
      }),
    );
    expect(f.document.snapshot().entries.map((entry) => `${entry.kind}: ${entry.text}`)).toEqual([
      "user: Question",
      "assistant: Answer",
    ]);
  });
});

describe("Claude Code prompts dropped by Esc, in edge cases", () => {
  const reply = (uuid: string, parent: string, text: string) =>
    message(uuid, parent, null, "assistant", {
      message: { role: "assistant", id: `response-${uuid}`, content: [{ type: "text", text }] },
    });
  const typed = (uuid: string, parent: string | null, text: string, extra = {}) =>
    message(uuid, parent, text, "user", {
      promptSource: "typed",
      turnPosition: { promptIndex: 5, turnIndex: 5 },
      ...extra,
    });
  const request = { type: "api-request", sessionId: session, id: "req" };
  const rows = (document: TranscriptDocument) =>
    document
      .snapshot()
      .entries.filter((entry) => !entry.id.startsWith("history:"))
      .map((entry) => entry.text);

  it("keeps every earlier row pageable after a cancelled prompt is sent again", () => {
    const f = source();
    const values: Record<string, unknown>[] = [message("m0", null, "Row 0")];
    for (let i = 1; i < 90; i++)
      values.push(
        i % 2 ? reply(`m${i}`, `m${i - 1}`, `Row ${i}`) : message(`m${i}`, `m${i - 1}`, `Row ${i}`),
      );
    values.push(typed("A", "m89", "Draft"), request, typed("B", "m89", "Final"));
    const records = values.map(f.decode);
    for (let i = 0; i < records.length; i += 32) f.document.append(records.slice(i, i + 32));
    const snapshot = f.document.snapshot();
    expect(rows(f.document).at(-1)).toBe("Final");
    expect(rows(f.document)).not.toContain("Draft");
    // Rows before the dropped draft can still start an older page.
    const row = snapshot.entries.find((entry) => entry.text === "Row 40")!;
    expect(f.document.anchor(row.id)).not.toBeNull();
  });

  it("checks the session of the newest message, not of the one it falls back to", () => {
    const f = source();
    f.append(
      message("root", null, "Question", "user", { sessionId: other }),
      message("a0", "root", null, "assistant", {
        sessionId: other,
        message: { role: "assistant", id: "r0", content: [{ type: "text", text: "Answer" }] },
      }),
      typed("A", "a0", "Draft"),
      request,
    );
    f.document.agentIdle(true);
    expect(f.document.snapshot().state).toBe("ready");
    expect(rows(f.document)).toEqual(["Question", "Answer"]);
  });

  it("falls back past hidden context to the notices after the message before it", () => {
    const f = source();
    f.append(
      message("root", null, "Question"),
      reply("a0", "root", "Answer"),
      { type: "attachment", uuid: "ctx", parentUuid: "a0", sessionId: session },
      {
        type: "system",
        subtype: "turn_duration",
        durationMs: 2000,
        uuid: "dur",
        parentUuid: "ctx",
        sessionId: session,
      },
      typed("A", "dur", "Draft"),
      request,
    );
    f.document.agentIdle(true);
    expect(rows(f.document)).toEqual(["Question", "Answer", "Worked for 2s"]);
    const answer = f.document.snapshot().entries.find((entry) => entry.text === "Answer")!;
    expect(f.document.anchor(answer.id)).not.toBeNull();
  });

  it("keeps a prompt that a shown notice follows, such as an error", () => {
    const f = source();
    f.append(
      message("root", null, "Question"),
      reply("a0", "root", "Answer"),
      typed("A", "a0", "Draft"),
      request,
      {
        type: "system",
        subtype: "informational",
        content: "Usage limit reached",
        level: "error",
        uuid: "err",
        parentUuid: "A",
        sessionId: session,
      },
    );
    const before = rows(f.document);
    f.document.agentIdle(true);
    expect(rows(f.document)).toEqual(before);
    expect(rows(f.document)).toContain("Draft");
  });

  it("reads when each model request was sent from its own timestamp", () => {
    const f = source();
    f.append(message("root", null, "Question"), {
      ...request,
      timestamp: "2026-12-20T14:48:55.698Z",
    });
    expect(f.document.requestedAt).toBe(Date.parse("2026-12-20T14:48:55.698Z"));
    f.append({ ...request, id: "req2", timestamp: "yesterday" });
    expect(f.document.requestedAt).toBeNull();
  });

  it("never lets a queued command without a row pick the branch", () => {
    const f = source();
    f.append(message("root", null, "Question"), reply("a0", "root", "Answer"), {
      type: "attachment",
      uuid: "q",
      parentUuid: "root",
      sessionId: session,
      attachment: {
        type: "queued_command",
        prompt: "<system-reminder>context</system-reminder>",
        commandMode: "prompt",
      },
    });
    expect(rows(f.document)).toEqual(["Question", "Answer"]);
  });
});

describe("Codex scripts", () => {
  const script = (call: string, cmd: string) => ({
    type: "response_item",
    payload: {
      type: "custom_tool_call",
      name: "exec",
      call_id: call,
      input: `text(await tools.exec_command({cmd:\`${cmd}\`}))`,
    },
  });
  const ran = (cmd: string) => ({
    type: "event_msg",
    payload: {
      type: "item_completed",
      item: {
        type: "CommandExecution",
        command: ["/bin/zsh", "-lc", cmd],
        parsed_cmd: [{ type: "unknown", cmd }],
        status: "completed",
        exit_code: 0,
        aggregated_output: "ok",
      },
    },
  });
  const output = (call: string, first = "Script completed") => ({
    type: "response_item",
    payload: {
      type: "custom_tool_call_output",
      call_id: call,
      output: [{ type: "input_text", text: `${first}\nWall time 0.1 seconds\nOutput:\n` }],
    },
  });

  it("shows a running script until it ends, then only the steps it ran", () => {
    const { append, document } = source("codex");
    append(header, codex("Run it"), script("call_1", "ls"));
    const rows = () => document.snapshot().entries.map((entry) => [entry.kind, entry.text]);
    expect(rows().at(-1)).toEqual(["tool-call", "Shell · ls"]);
    append(ran("ls"));
    expect(rows().slice(1)).toEqual([
      ["tool-call", "Shell · ls"],
      ["group", "Shell · ls"],
    ]);
    append(output("call_1"));
    expect(rows().slice(1)).toEqual([["group", "Shell · ls"]]);
  });

  it("keeps overlapping scripts, whose steps can't be told apart, and one that ran no step", () => {
    const { append, texts } = source("codex");
    append(
      header,
      script("call_1", "a"),
      script("call_2", "b"),
      ran("a"),
      output("call_1"),
      ran("b"),
      output("call_2"),
      script("call_3", "c"),
      output("call_3"),
    );
    expect(texts()).toEqual([
      "Shell · a",
      "Shell · b",
      "Shell · a",
      "Tool result",
      "Shell · b",
      "Tool result",
      "Shell · c",
      "Tool result",
    ]);
    const next = source("codex");
    next.append(header, script("call_1", "a"), ran("a"), output("call_1"));
    next.append(script("call_2", "b"), ran("b"), output("call_2"));
    expect(next.texts()).toEqual(["Shell · a", "Shell · b"]);
  });

  it("keeps a failed script with its error, so the error answers that call", () => {
    const { append, document } = source("codex");
    append(header, script("call_1", "a"), ran("a"), output("call_1", "Script failed"));
    expect(document.snapshot().entries.map((entry) => [entry.kind, entry.text])).toEqual([
      ["tool-call", "Shell · a"],
      ["group", "Shell · a"],
      ["tool-result", "Tool error"],
    ]);
  });

  it("hides a script on an older page when its steps follow it there", () => {
    const { append, document } = source("codex");
    append(header, codex("Run it"), script("call_1", "a"), ran("a"));
    const step = document.snapshot().entries.at(-1)!;
    const anchor = document.anchor(step.id);
    append(output("call_1"), codex("Next"));
    expect(anchor).not.toBeNull();
    const page = new TranscriptDocument("codex", session);
    let offset = 0;
    const records = [header, codex("Run it"), script("call_1", "a"), ran("a")].map((value) => {
      const start = offset;
      offset += Buffer.byteLength(JSON.stringify(value)) + 1;
      return decodeTranscriptRecord("codex", { kind: "record", start, end: offset, value });
    });
    page.append(records);
    expect(page.snapshot(anchor!).entries.map((entry) => entry.text)).toEqual([
      "Run it",
      "Shell · a",
    ]);
  });
});
