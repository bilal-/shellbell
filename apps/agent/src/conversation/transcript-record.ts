import { CLAUDE_BOOKKEEPING, claude } from "./transcript-claude.js";
import {
  CODEX_IGNORED_EVENTS,
  CODEX_IGNORED_ITEMS,
  CODEX_TURN_ENDS,
  CODEX_TURN_STARTS,
  codex,
} from "./transcript-codex.js";
import {
  ARGUMENT_FIELDS,
  CLAUDE_QUEUE_OPERATIONS,
  Entries,
  key,
  object,
  str,
  TRANSCRIPT_PARTIAL_PREFIX,
  type TranscriptRecord,
  transcriptSessionId,
} from "./transcript-entries.js";
import type { TranscriptAgent } from "./transcript-file.js";
import { transcriptVersion } from "./transcript-formats.js";
import { gemini } from "./transcript-gemini.js";
import { TRANSCRIPT_LINE_BYTES, type TranscriptLine } from "./transcript-jsonl.js";
import type { TranscriptOutline } from "./transcript-outline.js";

const LEAF: TranscriptOutline = {};
function outline(keys: readonly string[], nested: Record<string, TranscriptOutline> = {}) {
  return { keys: { ...Object.fromEntries(keys.map((name) => [name, LEAF])), ...nested } };
}
const ARGUMENTS = outline(ARGUMENT_FIELDS);
const TEXT_BLOCKS: TranscriptOutline = { items: outline(["type", "text"]) };
/** What a tool printed: a success shows how it begins, a failure how it ends. */
const ENDS: TranscriptOutline = { ends: true };
const OUTPUT: TranscriptOutline = { ends: true, items: outline(["type"], { text: ENDS }) };
/** Claude Code tool inputs: the listed arguments and what its edits, plans and lists hold. */
const CLAUDE_INPUT = outline(
  [
    ...ARGUMENT_FIELDS,
    "file_path",
    "old_string",
    "new_string",
    "content",
    "plan",
    "subagent_type",
    "skill",
    "args",
  ],
  {
    edits: { items: outline(["old_string", "new_string"]) },
    todos: { items: outline(["content", "status", "activeForm"]) },
  },
);
/**
 * Every field the decoders above read. A line too large to buffer is read down to these,
 * so it still classifies and links like any other record. Keep in step with the decoders.
 */
const GEMINI_MESSAGE = outline(["id", "type"], {
  content: { items: outline(["text"]) },
  displayContent: { items: outline(["text"]) },
  toolCalls: {
    items: outline(["name", "displayName", "description", "status"], {
      args: ARGUMENTS,
      resultDisplay: outline(["fileName"]),
      result: {
        items: outline([], {
          functionResponse: outline([], { response: outline([], { output: ENDS, error: ENDS }) }),
        }),
      },
    }),
  },
});
/** What Codex's `item_completed` records hold that the decoder reads. A patch's changes are
 * keyed by file. */
const CODEX_ITEM = outline(
  [
    "type",
    "status",
    "exit_code",
    "stderr",
    "server",
    "tool",
    "kind",
    "query",
    "path",
    "agent_path",
    "user_facing_hint",
    "cwd",
  ],
  {
    aggregated_output: ENDS,
    changes: {
      values: outline(["type", "move_path"], { content: ENDS, unified_diff: ENDS }),
    },
    command: { items: LEAF },
    parsed_cmd: { items: outline(["type", "cmd", "name", "path", "query"]) },
    arguments: ARGUMENTS,
    error: outline(["message"]),
    result: outline(["isError"], { content: OUTPUT }),
    action: outline(["query", "url"], { queries: { items: LEAF } }),
    results: { items: outline(["title", "domain", "url"]) },
  },
);
const OUTLINES: Readonly<Record<"claude" | "codex" | "gemini", TranscriptOutline>> = {
  // Gemini's `thoughts` are left out, so they are never buffered.
  gemini: {
    keys: {
      ...GEMINI_MESSAGE.keys,
      sessionId: LEAF,
      projectHash: LEAF,
      kind: LEAF,
      $rewindTo: LEAF,
      $set: outline([], { messages: { items: GEMINI_MESSAGE } }),
    },
  },
  claude: outline(
    [
      "uuid",
      "parentUuid",
      "logicalParentUuid",
      "type",
      "subtype",
      "durationMs",
      "sessionId",
      "timestamp",
      "isSidechain",
      "cwd",
      "agentId",
      "teamName",
      "isMeta",
      "isCompactSummary",
      "sourceToolAssistantUUID",
      "version",
      "operation",
      "promptSource",
      "isApiErrorMessage",
      // The owner refused a tool, and what they typed instead.
      "toolDenialKind",
      "userFeedback",
      "preventedContinuation",
      "stopReason",
    ],
    {
      turnPosition: outline(["promptIndex", "turnIndex"]),
      // A message taken into a running turn.
      attachment: outline(
        ["type", "commandMode", "isMeta", "hookName", "hookEvent", "stderr", "blockingError"],
        {
          prompt: TEXT_BLOCKS,
          origin: outline(["kind"]),
        },
      ),
      // A queued message: text, or text and image blocks.
      content: TEXT_BLOCKS,
      message: outline(["role", "channel", "id"], {
        content: {
          items: outline(["type", "text", "thinking", "id", "name", "tool_use_id", "is_error"], {
            input: CLAUDE_INPUT,
            content: OUTPUT,
          }),
        },
      }),
      // An edit's patch, never the whole file; how a subagent ended; an approved plan.
      toolUseResult: outline(
        [
          "status",
          "totalToolUseCount",
          "totalTokens",
          "totalDurationMs",
          "plan",
          // A shell or subagent sent to the background, or stopped there.
          "backgroundTaskId",
          "agentId",
          "task_id",
          "shell_id",
          "message",
        ],
        {
          structuredPatch: {
            items: outline(["oldStart", "oldLines", "newStart", "newLines"], {
              lines: { items: LEAF },
            }),
          },
        },
      ),
      hookErrors: { items: outline(["message", "error", "stderr", "blockingError"]) },
    },
  ),
  codex: outline(["type"], {
    payload: outline(
      [
        "id",
        "history_mode",
        "history_base",
        "subagent_history_start_ordinal",
        "type",
        "kind",
        "message",
        "role",
        "channel",
        "phase",
        "name",
        "arguments",
        "cli_version",
        "duration_ms",
        "call_id",
        "author",
        "recipient",
      ],
      {
        content: TEXT_BLOCKS,
        input: ARGUMENTS,
        output: OUTPUT,
        error: outline(["message"]),
        item: CODEX_ITEM,
      },
    ),
    metadata: outline(
      [
        "inherited_user_message",
        "delivered_assistant_message",
        "compaction_output",
        "user_input_order",
        "client_authored",
      ],
      { retained_source: outline([], { id: outline(["role"]) }) },
    ),
  }),
};
/**
 * Every string value the decoders compare against, for tools that must keep a record's kind,
 * such as the fixture anonymiser. Not used for decoding.
 */
/** Gemini tool call states the decoder tells apart. */
const GEMINI_STATUSES = ["success", "error", "cancelled", "scheduled", "executing", "validating"];
export const TRANSCRIPT_VOCABULARY: ReadonlySet<string> = new Set([
  ...GEMINI_STATUSES,
  ...CLAUDE_QUEUE_OPERATIONS,
  ...CLAUDE_BOOKKEEPING,
  ...CODEX_IGNORED_EVENTS,
  ...CODEX_IGNORED_ITEMS,
  ...CODEX_TURN_STARTS,
  ...CODEX_TURN_ENDS,
  "turn_aborted",
  "error",
  // Codex's `item_completed` items and the kinds of extension step it reports.
  "CommandExecution",
  "FileChange",
  "McpToolCall",
  "Extension",
  "ImageView",
  "SubAgentActivity",
  "EnteredReviewMode",
  "ExitedReviewMode",
  "read",
  "search",
  "list_files",
  "web.search",
  "clock.sleep",
  "image_gen.generation",
  // Claude Code's typed prompts and messages taken into a running turn.
  "typed",
  "queued_command",
  "prompt",
  "task-notification",
  "peer",
]);
/** Agents whose transcripts are JSONL files, read by the decoders above. */
const JSONL_AGENTS: ReadonlySet<string> = new Set(["claude", "codex", "gemini"]);
export function transcriptOutline(agent: TranscriptAgent): TranscriptOutline {
  if (!JSONL_AGENTS.has(agent)) throw new TypeError("Unsupported transcript agent");
  return OUTLINES[agent as keyof typeof OUTLINES];
}

/**
 * The folder a record says its agent worked in: each Claude record's `cwd`, or the one a Codex
 * command ran in. Codex's edits don't say, so their paths shorten from the left instead.
 */
function recordFolder(agent: TranscriptAgent, value: Record<string, unknown>): string | undefined {
  if (agent === "claude") return str(value.cwd);
  if (agent === "codex") return str(object(object(value.payload)?.item)?.cwd);
  return undefined;
}

/** Decode only bounded, completed JSONL lines. This is not branch selection or delivery authority. */
export function decodeTranscriptRecord(
  agent: TranscriptAgent,
  line: TranscriptLine,
): Readonly<TranscriptRecord> {
  if (!JSONL_AGENTS.has(agent)) throw new TypeError("Unsupported transcript agent");
  if (
    !Number.isSafeInteger(line.start) ||
    !Number.isSafeInteger(line.end) ||
    line.start < 0 ||
    line.end <= line.start
  )
    throw new RangeError("Invalid transcript record range");
  const outlined = line.kind === "record" && line.outlined === true;
  // Gemini writes a message again at a new offset whenever it changes; IDs from its message ID
  // let the phone update those rows in place rather than add the new version beside the old.
  const message =
    agent === "gemini" && line.kind === "record" && typeof line.value.$set !== "object"
      ? key(line.value.id)
      : null;
  const entries = new Entries(message ? `gemini:${message}` : line.start, outlined);
  if (line.kind === "record") entries.cwd = recordFolder(agent, line.value);
  let decoded: Omit<TranscriptRecord, "start" | "end" | "entries">;
  if (line.kind === "skipped") {
    entries.add(
      "status",
      line.reason === "partial-prefix"
        ? TRANSCRIPT_PARTIAL_PREFIX
        : "A transcript entry could not be read",
      undefined,
      false,
      true,
    );
    decoded = { kind: "skipped" };
  } else if (!outlined && line.end - line.start > TRANSCRIPT_LINE_BYTES + 1) {
    entries.add("status", "A transcript entry exceeded the read limit", undefined, false, true);
    decoded = { kind: "skipped" };
  } else {
    decoded =
      agent === "claude"
        ? claude(line, entries)
        : agent === "codex"
          ? codex(line, entries)
          : gemini(line, entries);
    const version = transcriptVersion(
      agent === "claude" ? line.value.version : object(line.value.payload)?.cli_version,
    );
    if (version && (agent === "claude" || decoded.kind === "session"))
      decoded = { ...decoded, version };
  }
  return Object.freeze({ start: line.start, end: line.end, ...decoded, entries: entries.finish() });
}

/**
 * A transcript's identity is its first record: Codex's session metadata or Gemini's header,
 * never metadata inherited from a fork later on.
 */
export class TranscriptHeader {
  private state: "pending" | "verified" | "mismatch" | "unsupported" | "closed" = "pending";
  private readonly expected: string;
  constructor(session: string) {
    const parsed = transcriptSessionId(session);
    if (!parsed) throw new TypeError("Invalid transcript session identity");
    this.expected = parsed;
  }
  get status() {
    return this.state;
  }
  observe(record: TranscriptRecord): void {
    if (this.state !== "pending") return;
    if (
      record.start !== 0 ||
      record.kind !== "session" ||
      !record.session ||
      record.supported !== true
    )
      this.state = "unsupported";
    else this.state = record.session === this.expected ? "verified" : "mismatch";
  }
  close(): void {
    this.state = "closed";
  }
}
