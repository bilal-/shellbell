import { createHash } from "node:crypto";
import { CONVERSATION_LIMITS } from "@shellbell/protocol";
import { titlePath } from "./path-title.js";
import type { TranscriptAgent } from "./transcript-file.js";
import { transcriptVersion } from "./transcript-formats.js";
import { TRANSCRIPT_LINE_BYTES, type TranscriptLine } from "./transcript-jsonl.js";
import {
  TRANSCRIPT_BLOCKS,
  TRANSCRIPT_OMITTED,
  TRANSCRIPT_STRING_CHARS,
  type TranscriptOutline,
} from "./transcript-outline.js";

/** The text of the cut-off line a read window starts inside; the document hides it. */
export const TRANSCRIPT_PARTIAL_PREFIX = "Earlier content is not loaded";
export const TRANSCRIPT_RECORD_BYTES = 64 * 1024;
export const TRANSCRIPT_RECORD_ENTRIES = 32;
export const TRANSCRIPT_TEXT_BYTES = TRANSCRIPT_STRING_CHARS;
export const TRANSCRIPT_DETAIL_BYTES = 8 * 1024;
const MAX_BLOCKS = TRANSCRIPT_BLOCKS;
const CLAUDE_BOOKKEEPING: ReadonlySet<string> = new Set([
  "progress",
  "system",
  "attachment",
  "file-history-snapshot",
  "queue-operation",
  "summary",
  "custom-title",
  "tag",
  "last-prompt",
  // Session bookkeeping newer Claude Code versions interleave with the conversation.
  "ai-title",
  "agent-name",
  "agent-setting",
  "mode",
  "permission-mode",
  "atis-latch",
  "cost-state",
  "pr-link",
  "continued-in",
  "file-history-delta",
  "api-request",
  "api-request-blob",
  "api-request-shape",
  // 2.1.33x-2.1.353: request routing, data-flow and tool tracking, account and lineage records.
  "api-request-route",
  "session-owner",
  "call-started",
  "tools-used",
  "data-flow-records",
  "data-flow-incomplete",
  "derived-from",
  "bridge-session",
]);
const CODEX_IGNORED_EVENTS: ReadonlySet<string> = new Set([
  "token_count",
  "agent_message",
  "agent_reasoning",
  "agent_reasoning_raw_content",
  "thread_settings_applied",
  "thread_goal_updated",
  "context_compacted",
  "patch_apply_end",
  "mcp_tool_call_end",
  "web_search_end",
  "image_generation_end",
]);
const CODEX_IGNORED_ITEMS: ReadonlySet<string> = new Set([
  "reasoning",
  "additional_tools",
  "configuration_update",
  "compaction",
  "context_compaction",
]);
/** Turn starts show nothing: the activity bar says the agent is working. */
const CODEX_TURN_STARTS: ReadonlySet<string> = new Set(["task_started", "turn_started"]);
const CODEX_TURN_ENDS: ReadonlySet<string> = new Set(["task_complete", "turn_complete"]);

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const KEY = /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,255}$/;
const UNKNOWN = "(Something this version can't show)";

/** Presentation-only fields. Native session IDs, paths and branch links never belong here. */
export interface ConversationEntry {
  readonly id: string;
  readonly kind:
    | "user"
    | "assistant"
    | "tool-call"
    | "tool-result"
    | "status"
    | "group"
    | "unsupported"
    | "question"
    | "plan";
  readonly text: string;
  readonly detail?: string;
  readonly collapsed?: boolean;
  readonly truncated?: boolean;
  /** A question's choices. */
  readonly options?: string[];
  /** How a question is answered: as the next message, or on the agent's own menu. */
  readonly reply?: "message" | "menu";
  /** The step failed, or the notice reports an error. */
  readonly failed?: true;
  /**
   * The owner refused the step, so it never ran; never `failed` too. On a `user` entry: what the
   * owner told the agent instead when refusing it.
   */
  readonly declined?: true;
  /** `checklist`: the detail is a plan's steps, one per line, each led by ✔, ◐ or □. */
  readonly style?: "checklist";
  /** When a call started, in Unix milliseconds, from its record's own time. */
  readonly at?: number;
  /**
   * The agent's own ID of the call a call or result belongs to. Private: the stream sends an
   * opaque key in its place.
   */
  readonly link?: string;
  /** The agent's own ID of a background job this entry starts or reports; private likewise. */
  readonly job?: string;
  readonly jobState?: "started" | "finished" | "failed" | "stopped";
}

/** Private graph evidence; a projector must select the active branch before exposing entries. */
export interface TranscriptNode {
  readonly id: string;
  readonly parent: string | null | undefined;
  readonly session: string | null;
  readonly role: "user" | "assistant" | "other";
  readonly response: string | null;
  readonly scope: string;
  readonly meta: boolean;
  /** Valid main user/assistant envelope; eligible as a branch leaf after graph selection. */
  readonly mainMessage: boolean;
  readonly compact: boolean;
  /**
   * The last message kept through a compaction. One that ran mid-turn can name a parent Claude
   * Code never wrote; this one it did, so older pages still continue past the summary.
   */
  readonly kept?: string;
  readonly sourceAssistant: string | null;
  readonly calls: readonly TranscriptToolLink[];
  readonly results: readonly TranscriptToolLink[];
  readonly resultsOnly: boolean;
  readonly timestamp: string | null;
  /** A prompt the owner typed, as Claude Code marks it; not a task's or another agent's. */
  readonly typed?: true;
  /** Where a typed prompt falls in the conversation, as Claude Code numbers its prompts. */
  readonly position?: string;
}
export interface TranscriptToolLink {
  readonly id: string;
  readonly entry: string;
}
export interface TranscriptRecord {
  readonly start: number;
  readonly end: number;
  readonly kind:
    | "message"
    | "session"
    | "compaction"
    | "status"
    | "ignored"
    | "unsupported"
    | "skipped";
  readonly entries: readonly ConversationEntry[];
  readonly node?: Readonly<TranscriptNode>;
  readonly session?: string | null;
  /** Whether a canonical Codex header describes a supported, self-contained legacy file. */
  readonly supported?: boolean;
  /** A recognized history rewrite whose meaning this adapter cannot reconstruct safely. */
  readonly invalidates?: boolean;
  /** The agent's own version that wrote this record, when it says. */
  readonly version?: string;
  /**
   * Gemini writes a message again whenever it changes; this record replaces the earlier one with
   * the same ID, in its place.
   */
  readonly message?: string;
  /** Gemini removed this message and everything after it, as after `/rewind`. */
  readonly rewind?: string;
  /** Gemini replaced its whole message list; earlier records no longer apply. */
  readonly resets?: boolean;
  /**
   * Claude Code sent a request to its model; nothing shows. When, in milliseconds since the
   * epoch, from the record's own timestamp, or null if it has none.
   */
  readonly request?: { readonly at: number | null };
  /** Claude Code's queue of messages typed while it was busy. Never a conversation row. */
  readonly queue?: Readonly<TranscriptQueueOperation>;
  /**
   * Codex 0.17x runs its tools inside one `exec` script: this is that script's call, or its
   * output, by call ID. When the script ran steps the document shows those instead of it.
   */
  readonly script?: { readonly call: string; readonly output: boolean; readonly failed?: true };
  /** A step Codex reports it finished, such as a command run inside a script. */
  readonly step?: true;
}
/** One change to Claude Code's queue of messages typed while it works. */
export interface TranscriptQueueOperation {
  readonly operation: (typeof CLAUDE_QUEUE_OPERATIONS)[number];
  /** A digest of the whole content, to match a later dequeue or remove of the same message. */
  readonly content?: string;
  /** The start of the text, as shown. */
  readonly text?: string;
  /** The message carries an image or other non-text part. */
  readonly attachment?: true;
}
export const CLAUDE_QUEUE_OPERATIONS = ["enqueue", "dequeue", "remove", "popAll"] as const;

function claudeQueue(value: Record<string, unknown>): TranscriptQueueOperation | null {
  const operation = CLAUDE_QUEUE_OPERATIONS.find((name) => name === value.operation);
  if (!operation) return null;
  const raw = value.content;
  let text = "";
  let attachment = false;
  if (typeof raw === "string") text = raw;
  else if (Array.isArray(raw))
    for (const block of raw.slice(0, MAX_BLOCKS)) {
      const part = object(block);
      if (part?.type === "text" && typeof part.text === "string") text += part.text;
      else if (part) attachment = true;
    }
  else if (raw !== undefined && raw !== null) return null;
  const shown = Array.from(queuedText(text.trim()))
    .slice(0, CONVERSATION_LIMITS.queuedChars)
    .join("");
  const present = raw !== undefined && raw !== null;
  return Object.freeze({
    operation,
    ...(present && {
      content: createHash("sha256")
        .update(typeof raw === "string" ? raw : JSON.stringify(raw))
        .digest("base64url"),
    }),
    ...(shown && { text: shown }),
    ...(attachment && { attachment: true as const }),
  });
}

/**
 * A queued message as the owner should read it. Claude Code queues its own notices too, such
 * as `<task-notification>` when background work ends: those read as what they say, never as
 * raw tags.
 */
function queuedText(text: string): string {
  const tag = /^<([a-z][a-z-]*)>/.exec(text)?.[1];
  if (!tag) return text;
  const inner = (name: string) =>
    new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(text)?.[1]?.replace(/\s+/g, " ").trim() ||
    undefined;
  switch (tag) {
    case "task-notification": {
      const summary = inner("summary");
      return summary ? `Background task update: ${summary}` : "Background task update";
    }
    case "command-name":
    case "command-message": {
      const name =
        inner("command-name") ?? (inner("command-message") && `/${inner("command-message")}`);
      return name ? [name, inner("command-args")].filter(Boolean).join(" ") : "Command";
    }
    case "bash-input":
      return `! ${inner("bash-input") ?? ""}`.trim();
    case "system-reminder":
    case "local-command-stdout":
    case "local-command-stderr":
    case "bash-stdout":
    case "bash-stderr":
    case "local-command-caveat":
      return "Message from Claude Code";
    default:
      // Something the owner typed that starts with a tag of their own keeps its words.
      return text;
  }
}

function object(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}
function key(value: unknown): string | null {
  return typeof value === "string" && value.trim() === value && KEY.test(value) ? value : null;
}
export function transcriptSessionId(value: unknown): string | null {
  return typeof value === "string" && value.length === 36 && UUID.test(value)
    ? value.toLowerCase()
    : null;
}

/** UTF-8 byte cap, valid Unicode and plain controls only, without allocating the entire input. */
export function transcriptText(value: string, limit: number): { text: string; truncated: boolean } {
  if (!Number.isSafeInteger(limit) || limit < 0 || limit > TRANSCRIPT_TEXT_BYTES)
    throw new RangeError("Invalid transcript text budget");
  let text = "";
  let bytes = 0;
  let consumed = 0;
  for (const character of value) {
    const n = character.codePointAt(0)!;
    if (consumed >= limit * 4) break;
    if ((n < 32 && n !== 9 && n !== 10) || (n >= 127 && n <= 159)) {
      consumed += character.length;
      continue;
    }
    const safe = n >= 0xd800 && n <= 0xdfff ? "�" : character;
    const count = Buffer.byteLength(safe);
    if (bytes + count > limit) break;
    text += safe;
    bytes += count;
    consumed += character.length;
  }
  return { text, truncated: consumed < value.length };
}

class Entries {
  readonly items: ConversationEntry[] = [];
  /** The folder the record's agent worked in, when the record says, for titling paths. */
  cwd: string | undefined;
  /** When the record was written, in Unix milliseconds; each call made in it carries it. */
  at: number | undefined;
  private bytes = 2;
  clipped = false;
  /** Where the current prefix's rows start, so each prefix numbers its rows from 0. */
  private scopeStart = 0;
  constructor(
    /** Each row's ID prefix: the record's byte offset, or for Gemini its message's ID. */
    private offset: number | string,
    /** The record was too large to read whole, so some of its text was replaced. */
    private readonly outlined = false,
  ) {}
  /** Numbers the following rows under another prefix, such as each message in a Gemini list. */
  scope(prefix: string): void {
    this.offset = prefix;
    this.scopeStart = this.items.length;
  }
  get full(): boolean {
    return (
      this.items.length >= TRANSCRIPT_RECORD_ENTRIES - 1 ||
      this.bytes >= TRANSCRIPT_RECORD_BYTES - 512
    );
  }
  add(
    kind: ConversationEntry["kind"],
    text: string,
    detail?: string,
    collapsed = false,
    clipped = false,
    extra?: Pick<
      ConversationEntry,
      "options" | "reply" | "failed" | "declined" | "style" | "link" | "job" | "jobState"
    >,
  ): ConversationEntry | undefined {
    if (this.full) {
      this.clipped = true;
      return;
    }
    const main = transcriptText(text, TRANSCRIPT_TEXT_BYTES);
    const body = detail === undefined ? undefined : transcriptText(detail, TRANSCRIPT_DETAIL_BYTES);
    if (
      this.outlined &&
      (text.includes(TRANSCRIPT_OMITTED) || detail?.includes(TRANSCRIPT_OMITTED))
    )
      clipped = true;
    const entry: ConversationEntry = {
      id: `${this.offset}:${this.items.length - this.scopeStart}`,
      kind,
      text: main.text,
      ...(body && { detail: body.text }),
      ...(collapsed && { collapsed: true }),
      ...((clipped || main.truncated || body?.truncated) && { truncated: true }),
      ...(extra?.options?.length && { options: [...extra.options] }),
      ...(extra?.reply && { reply: extra.reply }),
      ...(extra?.failed && { failed: true as const }),
      ...(extra?.declined && { declined: true as const }),
      ...(extra?.style && { style: extra.style }),
      ...(kind === "tool-call" && this.at !== undefined && { at: this.at }),
      ...(extra?.link && { link: extra.link }),
      ...(extra?.job && extra.jobState && { job: extra.job, jobState: extra.jobState }),
    };
    const bytes = Buffer.byteLength(JSON.stringify(entry)) + 1;
    if (bytes + this.bytes > TRANSCRIPT_RECORD_BYTES - 512) {
      this.clipped = true;
      return;
    }
    this.items.push(Object.freeze(entry));
    this.bytes += bytes;
    return entry;
  }
  unknown(): ConversationEntry | undefined {
    return this.add("unsupported", UNKNOWN);
  }
  /**
   * Adds the call or job an entry already added belongs to. IDs that aren't plain keys are left
   * out: a row is better unpaired than paired by a malformed ID.
   */
  mark(
    entry: ConversationEntry | undefined,
    fields: Pick<ConversationEntry, "link" | "job" | "jobState">,
  ): ConversationEntry | undefined {
    const index = entry ? this.items.indexOf(entry) : -1;
    if (index < 0) return entry;
    const link = fields.link !== undefined && KEY.test(fields.link) ? fields.link : undefined;
    const job =
      fields.job !== undefined && fields.jobState && KEY.test(fields.job) ? fields.job : undefined;
    if (!link && !job) return entry;
    const marked: ConversationEntry = Object.freeze({
      ...entry!,
      ...(link && { link }),
      ...(job && { job, jobState: fields.jobState }),
    });
    const grown =
      Buffer.byteLength(JSON.stringify(marked)) - Buffer.byteLength(JSON.stringify(entry));
    if (grown + this.bytes > TRANSCRIPT_RECORD_BYTES - 512) return entry;
    this.bytes += grown;
    this.items[index] = marked;
    return marked;
  }
  finish(): readonly ConversationEntry[] {
    if (this.clipped)
      this.items.push(
        Object.freeze({
          id: `${this.offset}:${this.items.length - this.scopeStart}`,
          kind: "status",
          text: "Additional content omitted to keep this entry small.",
          truncated: true,
        }),
      );
    return Object.freeze(this.items);
  }
}

function blocks(value: unknown, entries: Entries): readonly unknown[] | null {
  if (!Array.isArray(value)) return null;
  if (value.length > MAX_BLOCKS) entries.clipped = true;
  return value.slice(0, MAX_BLOCKS);
}
/** At most this many choices per question, each at most this many bytes, as the wire allows. */
const QUESTION_OPTIONS = 9;
const QUESTION_OPTION_BYTES = 512;
const QUESTIONS = 4;

/**
 * The questions an agent's question tool asks: Codex's `request_user_input` arguments
 * (`{questions: [{title, options: [text]}]}`) or Claude Code's `AskUserQuestion` input
 * (`{questions: [{question, options: [{label}], multiSelect}]}`). A question that lets the owner
 * pick several choices keeps its words but offers no choice to tap.
 */
function agentQuestions(
  value: unknown,
): { text: string; options: string[]; clipped: boolean }[] | null {
  const list = object(value)?.questions;
  if (!Array.isArray(list) || list.length === 0) return null;
  const found: { text: string; options: string[]; clipped: boolean }[] = [];
  for (const item of list.slice(0, QUESTIONS)) {
    const question = object(item);
    const words = question?.question ?? question?.title;
    if (typeof words !== "string" || !words.trim()) return null;
    const options: string[] = [];
    let clipped = false;
    if (question!.multiSelect !== true && Array.isArray(question!.options)) {
      if (question!.options.length > QUESTION_OPTIONS) clipped = true;
      for (const option of question!.options.slice(0, QUESTION_OPTIONS)) {
        const label = typeof option === "string" ? option : object(option)?.label;
        if (typeof label === "string" && label.trim()) {
          const kept = transcriptText(label.trim(), QUESTION_OPTION_BYTES);
          if (kept.truncated) clipped = true;
          options.push(kept.text);
        }
      }
    }
    found.push({ text: words.trim(), options, clipped });
  }
  return found;
}

/** Adds an agent's questions; the first entry, for linking a tool's result, or undefined. */
function addQuestions(
  entries: Entries,
  questions: { text: string; options: string[]; clipped: boolean }[],
  reply: "message" | "menu",
): ConversationEntry | undefined {
  let first: ConversationEntry | undefined;
  for (const question of questions) {
    // A choice that couldn't be kept whole is shown, never sent as the answer.
    const entry = entries.add("question", question.text, undefined, false, question.clipped, {
      ...(question.options.length && { options: question.options }),
      ...(!(reply === "message" && question.clipped) && { reply }),
    });
    first ??= entry;
  }
  return first;
}

function toolName(value: unknown): string {
  return typeof value === "string" ? transcriptText(value, 128).text || "Tool" : "Tool";
}
const SUMMARY_BYTES = 120;
interface ArgumentsPreview {
  readonly text: string;
  readonly clipped: boolean;
  /** First line of the main argument, shown beside the tool name. */
  readonly summary?: string;
  /** The summary already shows the whole argument, so details would only repeat it. */
  readonly complete?: boolean;
}
function preview(value: string, field?: string): ArgumentsPreview {
  const body = transcriptText(value, TRANSCRIPT_DETAIL_BYTES);
  const line = body.text.trim().split("\n", 1)[0]!.trim();
  const head = transcriptText(line, SUMMARY_BYTES);
  const whole = !head.truncated && line === body.text && !body.truncated;
  return {
    text: field ? `${field}: ${body.text}` : body.text,
    clipped: body.truncated,
    ...(line && { summary: whole ? head.text : `${head.text}…` }),
    ...(whole && { complete: true }),
  };
}
/** Arguments that name a file or folder, titled by `titlePath`. */
const PATH_FIELDS: ReadonlySet<string> = new Set(["file_path", "path"]);
/** A path's preview: titled short, with the whole path left in details. */
function pathPreview(path: string, cwd: string | undefined, field?: string): ArgumentsPreview {
  const whole = preview(path, field);
  const shown = titlePath(path.trim(), cwd);
  if (shown === path.trim()) return whole;
  const head = preview(shown);
  return {
    text: whole.text,
    clipped: whole.clipped,
    ...(head.summary && { summary: head.summary }),
  };
}
const ARGUMENT_FIELDS = [
  "command",
  "cmd",
  "file_path",
  "path",
  "pattern",
  "query",
  "url",
  "description",
  "prompt",
] as const;
/** A short argument preview, not serialization of arbitrary nested tool objects. */
function argumentsPreview(value: unknown, listed = false, cwd?: string): ArgumentsPreview {
  if (typeof value === "string") return preview(value);
  const input = object(value);
  if (input) {
    for (const field of ARGUMENT_FIELDS) {
      const argument = input[field];
      if (typeof argument === "string")
        return PATH_FIELDS.has(field)
          ? pathPreview(argument, cwd, field)
          : preview(argument, field);
    }
    if (listed) {
      const shown = listedArguments(input);
      if (shown) return shown;
    }
  }
  return { text: "Structured arguments omitted.", clipped: false };
}
const LISTED_KEYS = 16;
const LISTED_KEY = /^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/;
/**
 * Claude Code shows other tools' arguments, such as an MCP tool's, as `key: value` pairs. The
 * top-level ones only: text, numbers and true/false in the summary, and nested values as a
 * marker, never serialized.
 */
function listedArguments(input: Record<string, unknown>): ArgumentsPreview | null {
  const summary: string[] = [];
  const lines: string[] = [];
  for (const [name, argument] of Object.entries(input).slice(0, LISTED_KEYS)) {
    if (!LISTED_KEY.test(name)) continue;
    if (
      typeof argument === "string" ||
      typeof argument === "number" ||
      typeof argument === "boolean"
    ) {
      const shown = String(argument);
      const line = shown.trim().split("\n", 1)[0]!.trim();
      summary.push(`${name}: ${line === shown ? line : `${line}…`}`);
      lines.push(`${name}: ${shown}`);
    } else if (Array.isArray(argument)) lines.push(`${name}: [${argument.length} items]`);
    else if (object(argument)) lines.push(`${name}: {…}`);
  }
  if (!summary.length) return null;
  const body = transcriptText(lines.join("\n"), TRANSCRIPT_DETAIL_BYTES);
  const joined = summary.join(", ");
  const head = transcriptText(joined, SUMMARY_BYTES);
  const complete =
    !head.truncated && summary.length === 1 && lines.length === 1 && lines[0] === summary[0];
  return {
    text: body.text,
    clipped: body.truncated,
    summary: head.truncated ? `${head.text}…` : head.text,
    ...(complete && { complete: true }),
  };
}

/** `mcp__server__tool` as Claude Code shows it: `server - tool (MCP)`. */
function claudeToolName(value: unknown): unknown {
  if (typeof value !== "string") return value;
  const mcp = /^mcp__(.+?)__(.+)$/.exec(value);
  return mcp ? `${mcp[1]} - ${mcp[2]} (MCP)` : value;
}

/** One Claude Code tool call, shown the way its own screen shows that tool. */
function claudeCall(
  entries: Entries,
  name: unknown,
  value: unknown,
): ConversationEntry | undefined {
  const input = object(value);
  if (input && typeof name === "string") {
    if (EDIT_TOOLS.has(name)) {
      const edit = editCall(entries, name, input);
      if (edit !== null) return edit;
    } else if (name === "TodoWrite") {
      const list = todoChecklist(input.todos);
      if (list) {
        // A call, so its result pairs with it; the phone shows the newest list as a card.
        return entries.add(
          "tool-call",
          list.total ? `Todos · ${list.done} of ${list.total} done` : "Todos · cleared",
          list.lines.join("\n"),
          true,
          false,
          { style: "checklist" },
        );
      }
    } else if (name === "ExitPlanMode" && typeof input.plan === "string" && input.plan.trim())
      return entries.add("plan", input.plan.trim());
    else if ((name === "Agent" || name === "Task") && typeof input.description === "string") {
      const type = typeof input.subagent_type === "string" ? input.subagent_type.trim() : "";
      const title = preview(type ? `${type}: ${input.description}` : input.description);
      const prompt = typeof input.prompt === "string" ? input.prompt : undefined;
      return entries.add(
        "tool-call",
        title.summary ? `${toolName(name)} · ${title.summary}` : toolName(name),
        prompt,
        true,
      );
    } else if (name === "Skill" && typeof input.skill === "string") {
      const args = typeof input.args === "string" ? input.args : "";
      return addCall(entries, name, preview(`${input.skill} ${args}`.trim()));
    }
  }
  return addCall(entries, claudeToolName(name), argumentsPreview(value, true, entries.cwd));
}

const EDIT_TOOLS: ReadonlySet<string> = new Set(["Edit", "MultiEdit", "Write"]);
/** Lines as an edit sees them; a final newline adds no empty line. */
export function editLines(value: string): string[] {
  if (!value) return [];
  const lines = value.split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines;
}
/** Past this many cells the changed middle is shown as removed then added, without matching. */
const DIFF_CELLS = 40_000;
/** One edit as ` `, `-` and `+` lines, and how many lines it adds and removes. */
export function lineDiff(
  before: string,
  after: string,
): { lines: string[]; added: number; removed: number } {
  const a = editLines(before);
  const b = editLines(after);
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let end = 0;
  while (
    end < a.length - start &&
    end < b.length - start &&
    a[a.length - 1 - end] === b[b.length - 1 - end]
  )
    end++;
  const x = a.slice(start, a.length - end);
  const y = b.slice(start, b.length - end);
  const middle: string[] = [];
  if (x.length && y.length && x.length * y.length <= DIFF_CELLS) {
    // Longest common subsequence, so lines kept inside the change read as context.
    const table = Array.from({ length: x.length + 1 }, () => new Uint32Array(y.length + 1));
    for (let i = x.length - 1; i >= 0; i--)
      for (let j = y.length - 1; j >= 0; j--)
        table[i]![j] =
          x[i] === y[j]
            ? table[i + 1]![j + 1]! + 1
            : Math.max(table[i + 1]![j]!, table[i]![j + 1]!);
    let i = 0;
    let j = 0;
    while (i < x.length && j < y.length) {
      if (x[i] === y[j]) {
        middle.push(` ${x[i++]}`);
        j++;
      } else if (table[i + 1]![j]! >= table[i]![j + 1]!) middle.push(`-${x[i++]}`);
      else middle.push(`+${y[j++]}`);
    }
    while (i < x.length) middle.push(`-${x[i++]}`);
    while (j < y.length) middle.push(`+${y[j++]}`);
  } else {
    // One at a time: an edit can have more lines than a call's arguments may.
    for (const line of x) middle.push(`-${line}`);
    for (const line of y) middle.push(`+${line}`);
  }
  let added = 0;
  let removed = 0;
  for (const line of middle)
    if (line.startsWith("+")) added++;
    else if (line.startsWith("-")) removed++;
  return {
    lines: [
      ...a.slice(0, start).map((line) => ` ${line}`),
      ...middle,
      ...a.slice(a.length - end).map((line) => ` ${line}`),
    ],
    added,
    removed,
  };
}
/**
 * Claude Code's Edit, MultiEdit and Write as its screen shows them: the file, `+n −m`, and the
 * change as a diff in the details. Null when the input can't make one, such as text too large
 * to read here, so the call shows like any other.
 */
function editCall(
  entries: Entries,
  name: string,
  input: Record<string, unknown>,
): ConversationEntry | undefined | null {
  const path = input.file_path;
  if (typeof path !== "string" || !path.trim()) return null;
  const readable = (text: unknown): text is string =>
    typeof text === "string" && text !== TRANSCRIPT_OMITTED;
  const lines: string[] = [];
  let added = 0;
  let removed = 0;
  if (name === "Write") {
    if (!readable(input.content)) return null;
    for (const line of editLines(input.content)) lines.push(`+${line}`);
    added = lines.length;
  } else {
    const edits = name === "Edit" ? [input] : Array.isArray(input.edits) ? input.edits : [];
    if (!edits.length) return null;
    for (const [index, item] of edits.slice(0, MAX_BLOCKS).entries()) {
      const edit = object(item);
      if (!edit || !readable(edit.old_string) || !readable(edit.new_string)) return null;
      const diff = lineDiff(edit.old_string, edit.new_string);
      if (index > 0) lines.push("@@");
      for (const line of diff.lines) lines.push(line);
      added += diff.added;
      removed += diff.removed;
    }
  }
  const file = preview(titlePath(path.trim(), entries.cwd));
  const counts = name === "Write" ? `+${added}` : `+${added} −${removed}`;
  return entries.add(
    "tool-call",
    `${toolName(name)} · ${file.summary} · ${counts}`,
    lines.join("\n"),
    true,
  );
}

/** Claude Code's todo states, as the checklist marks every agent's rows share. */
const TODO_MARKS: Readonly<Record<string, string>> = {
  completed: "✔",
  in_progress: "◐",
  pending: "□",
};
/**
 * A todo list as checklist lines, each led by its mark: the item's words, or what it is doing
 * while in progress, as Claude Code's own list shows it. Null when there is no list to show; an
 * empty list, which clears it, has no lines.
 */
function todoChecklist(value: unknown): { lines: string[]; done: number; total: number } | null {
  if (!Array.isArray(value)) return null;
  const lines: string[] = [];
  let done = 0;
  for (const raw of value.slice(0, MAX_BLOCKS)) {
    const todo = object(raw);
    const status = typeof todo?.status === "string" ? todo.status : "";
    const mark = Object.hasOwn(TODO_MARKS, status) ? TODO_MARKS[status] : undefined;
    if (!todo || !mark) continue;
    const doing =
      status === "in_progress" && typeof todo.activeForm === "string" ? todo.activeForm : "";
    const words = doing.trim() ? doing : typeof todo.content === "string" ? todo.content : "";
    const line = words.trim().split("\n", 1)[0]!.trim();
    if (!line) continue;
    lines.push(`${mark} ${line}`);
    if (mark === "✔") done++;
  }
  return lines.length || value.length === 0 ? { lines, done, total: lines.length } : null;
}
function jsonArgumentsPreview(value: unknown, cwd?: string): ArgumentsPreview {
  // Arguments too long to read whole, from a line too large to buffer, can't be parsed.
  if (value === TRANSCRIPT_OMITTED)
    return { text: "Arguments too large to show here.", clipped: true };
  if (typeof value === "string") {
    try {
      const parsed: unknown = JSON.parse(value);
      if (object(parsed)) return argumentsPreview(parsed, false, cwd);
    } catch {
      // Parse errors can contain private text. Only the fixed omission notice is retained.
    }
  }
  return { text: "Structured arguments omitted.", clipped: false };
}
/** One line per call, such as `Bash · git status`; the full argument stays in details. */
function addCall(entries: Entries, name: unknown, args: ArgumentsPreview) {
  const tool = toolName(name);
  return entries.add(
    "tool-call",
    args.summary ? `${tool} · ${args.summary}` : tool,
    args.complete ? undefined : args.text,
    true,
    args.clipped,
  );
}
/** Like transcriptText, but keeps the end of the input, where errors and summaries usually are. */
export function transcriptTail(value: string, limit: number): { text: string; truncated: boolean } {
  if (!Number.isSafeInteger(limit) || limit < 0 || limit > TRANSCRIPT_TEXT_BYTES)
    throw new RangeError("Invalid transcript text budget");
  const parts: string[] = [];
  let bytes = 0;
  let consumed = 0;
  let index = value.length;
  while (index > 0 && consumed < limit * 4) {
    const low = value.charCodeAt(index - 1);
    const high = index > 1 ? value.charCodeAt(index - 2) : 0;
    const width = low >= 0xdc00 && low <= 0xdfff && high >= 0xd800 && high <= 0xdbff ? 2 : 1;
    const character = value.slice(index - width, index);
    const n = character.codePointAt(0)!;
    if (!((n < 32 && n !== 9 && n !== 10) || (n >= 127 && n <= 159))) {
      const safe = n >= 0xd800 && n <= 0xdfff ? "�" : character;
      const count = Buffer.byteLength(safe);
      if (bytes + count > limit) break;
      parts.push(safe);
      bytes += count;
    }
    index -= width;
    consumed += width;
  }
  return { text: parts.reverse().join(""), truncated: index > 0 };
}

/** Successful output is context; a failure's last lines usually explain it. */
const RESULT_BYTES = 1024;
function resultText(
  value: unknown,
  limit = TRANSCRIPT_DETAIL_BYTES,
  tail = false,
): { text: string; clipped: boolean } | null {
  const cut = (text: string) => (tail ? transcriptTail(text, limit) : transcriptText(text, limit));
  if (typeof value === "string") {
    const result = cut(value);
    return { text: result.text, clipped: result.truncated };
  }
  if (!Array.isArray(value)) return null;
  const parts: string[] = [];
  let clipped = value.length > MAX_BLOCKS;
  for (const item of value.slice(0, MAX_BLOCKS)) {
    const block = object(item);
    if (!block) {
      clipped = true;
      continue;
    }
    parts.push(
      (block.type === "text" || block.type === "input_text" || block.type === "output_text") &&
        typeof block.text === "string"
        ? block.text
        : "[Non-text content omitted]",
    );
  }
  // Decoded lines are already bounded by TRANSCRIPT_LINE_BYTES, so joining them is bounded too.
  const result = cut(parts.join("\n"));
  return { text: result.text, clipped: clipped || result.truncated };
}
function addResult(
  entries: Entries,
  content: unknown,
  failed = false,
): ConversationEntry | undefined {
  const result = failed
    ? resultText(content, TRANSCRIPT_DETAIL_BYTES, true)
    : resultText(content, RESULT_BYTES);
  if (!result) {
    return entries.unknown();
  }
  return entries.add(
    "tool-result",
    failed ? "Tool error" : "Tool result",
    result.text,
    true,
    result.clipped,
    failed ? { failed: true } : undefined,
  );
}

/**
 * Claude Code's own patch for an edit, as a unified diff with its line numbers, or null. Cut
 * when any hunk or line didn't arrive, such as from a record too large to read whole.
 */
function patchText(value: unknown): { text: string; clipped: boolean } | null {
  if (!Array.isArray(value) || !value.length) return null;
  const lines: string[] = [];
  let clipped = value.length > MAX_BLOCKS;
  for (const item of value.slice(0, MAX_BLOCKS)) {
    const hunk = object(item);
    const numbers = [hunk?.oldStart, hunk?.oldLines, hunk?.newStart, hunk?.newLines];
    if (!hunk || !numbers.every(Number.isSafeInteger) || !Array.isArray(hunk.lines)) return null;
    lines.push(`@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`);
    let old = 0;
    let fresh = 0;
    for (const line of hunk.lines) {
      if (typeof line !== "string") continue;
      lines.push(line);
      if (!line.startsWith("+")) old++;
      if (!line.startsWith("-")) fresh++;
    }
    if (old < (hunk.oldLines as number) || fresh < (hunk.newLines as number)) clipped = true;
  }
  return { text: lines.join("\n"), clipped };
}
/** `45.1k`: a token count as Claude Code's screen states it. */
function tokens(count: number): string {
  if (count < 1000) return String(count);
  if (count < 1_000_000) return `${(count / 1000).toFixed(1)}k`;
  return `${(count / 1_000_000).toFixed(1)}m`;
}
const count = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
/** How a subagent ended, as Claude Code's screen says it, or null when this isn't one. */
function agentOutcome(outcome: Record<string, unknown>): string | null {
  if (outcome.status === "async_launched") return "Running in the background";
  const { totalToolUseCount: uses, totalTokens: used, totalDurationMs: ms } = outcome;
  if (!count(uses) || !count(used) || !count(ms)) return null;
  return `Done (${uses} tool use${uses === 1 ? "" : "s"} · ${tokens(used)} tokens · ${duration(ms)})`;
}
/**
 * A Claude Code tool result, with what its record adds beside the text the model saw: an edit's
 * patch, how a subagent ended, or that the owner approved a plan.
 */
function claudeResult(
  entries: Entries,
  block: Record<string, unknown>,
  outcome: Record<string, unknown> | null,
  /** The record's own `toolDenialKind`, when it carries its only result. */
  denial: unknown,
): ConversationEntry | undefined {
  const failed = block.is_error === true;
  const content = block.content ?? "";
  if (failed && claudeDeclined(denial, content)) {
    // The owner said no on Claude Code's prompt: the step never ran, which is not an error.
    const result = resultText(content);
    return entries.add("tool-result", "Declined", result?.text, true, result?.clipped, {
      declined: true,
    });
  }
  if (!failed && outcome) {
    // A shell or subagent sent to the background: its result only says it started.
    const job =
      str(outcome.backgroundTaskId) ??
      (outcome.status === "async_launched" ? str(outcome.agentId) : undefined);
    if (job) {
      const result = resultText(content);
      return entries.mark(
        entries.add(
          "tool-result",
          "Running in the background",
          result?.text,
          true,
          result?.clipped,
        ),
        { job, jobState: "started" },
      );
    }
    // Stopping one ends it, as its own notice would.
    const stopped = str(outcome.task_id) ?? str(outcome.shell_id);
    if (stopped && /\b(?:stopped|killed)\b/i.test(str(outcome.message) ?? "")) {
      const result = resultText(content);
      return entries.mark(
        entries.add("tool-result", "Tool result", result?.text ?? "", true, result?.clipped),
        { job: stopped, jobState: "stopped" },
      );
    }
    const patch = patchText(outcome.structuredPatch);
    if (patch) return entries.add("tool-result", "Tool result", patch.text, true, patch.clipped);
    const ended = agentOutcome(outcome);
    if (ended) {
      const result = resultText(content);
      return entries.add("tool-result", ended, result?.text ?? "", true, result?.clipped);
    }
    // The plan as approved, one tap away: newer Claude Code keeps it in a file, not the call.
    if (typeof outcome.plan === "string") {
      const plan = outcome.plan.trim();
      return entries.add("status", "Plan approved", plan || undefined, !!plan);
    }
  }
  return addResult(entries, content, failed);
}

/** How Claude Code's tool result starts when the owner refused the tool on its prompt. */
const CLAUDE_REJECTED =
  /^The user doesn't want to proceed with this tool use\. The tool use was rejected/;
/**
 * Whether an error result is the owner refusing the tool on Claude Code's prompt. Its record says
 * so as `toolDenialKind: "user-rejected"`; a record without that field (older Claude Code) is
 * known by the result's own opening words. Any other denial kind, such as a rule or hook that
 * blocked the tool, stays an error.
 */
function claudeDeclined(denial: unknown, content: unknown): boolean {
  if (denial !== undefined) return denial === "user-rejected";
  const text = resultText(content, 256)?.text ?? "";
  return CLAUDE_REJECTED.test(text.trimStart());
}

const CLAUDE_WRAPPED = /^\s*<([a-z-]+)>/;
/** How a Claude Code task notification says its background shell or subagent ended. */
const TASK_ENDINGS: Readonly<Record<string, "finished" | "failed" | "stopped">> = {
  completed: "finished",
  failed: "failed",
  killed: "stopped",
  stopped: "stopped",
  cancelled: "stopped",
};
// biome-ignore lint/suspicious/noControlCharactersInRegex: terminal colour and title escapes.
const ANSI = /\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g;
/** What Claude Code records, as the owner's text, when Esc stops a turn. */
const CLAUDE_INTERRUPTED = /^\[Request interrupted by user( for tool use)?\]$/;

/**
 * Claude Code records some things done on the owner's behalf as user text in tags: background
 * task notices, slash commands and `!` shell commands. Its own screen shows each as one line,
 * not as something the owner typed, so these become a short notice or the command itself.
 */
function claudeUserText(entries: Entries, text: string): void {
  const tag = CLAUDE_WRAPPED.exec(text)?.[1];
  const inner = (name: string) =>
    new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(text)?.[1]?.trim() || undefined;
  const firstLine = (value: string | undefined) =>
    value
      ?.split("\n")
      .map((line) => line.trim())
      .find(Boolean);
  switch (tag) {
    case "task-notification": {
      // Says how a background shell or subagent ended, and which one: its start shows it.
      const status = inner("status")?.toLowerCase();
      const ended = status ? lookup(TASK_ENDINGS, status) : undefined;
      const notice = entries.add(
        "status",
        inner("summary") ?? "A background task finished",
        undefined,
        false,
        false,
        ended === "failed" ? { failed: true } : undefined,
      );
      const task = inner("task-id");
      if (task && ended) entries.mark(notice, { job: task, jobState: ended });
      return;
    }
    case "command-name":
    case "command-message": {
      const name = inner("command-name") ?? `/${inner("command-message") ?? ""}`;
      entries.add("user", [name, inner("command-args")].filter(Boolean).join(" "));
      return;
    }
    case "bash-input":
      entries.add("user", `! ${inner("bash-input") ?? ""}`);
      return;
    case "local-command-stdout":
    case "local-command-stderr":
    case "bash-stdout":
    case "bash-stderr": {
      // The first line as the notice, as on Claude Code's screen; all of it one tap away.
      const plain = (value: string | undefined) => value?.replace(ANSI, "").trim() || undefined;
      const out = plain(inner("bash-stdout") ?? inner("local-command-stdout"));
      const err = plain(inner("bash-stderr") ?? inner("local-command-stderr"));
      const whole = [out, err].filter(Boolean).join("\n");
      const line = firstLine(whole);
      if (!line) return;
      const more = whole !== line;
      entries.add("status", line, more ? whole : undefined, more, false, {
        ...(!out && { failed: true as const }),
      });
      return;
    }
    case "local-command-caveat":
    case "system-reminder":
      return;
    default:
      if (CLAUDE_INTERRUPTED.test(text)) entries.add("status", "Interrupted");
      else entries.add("user", text);
  }
}

/**
 * A message Claude Code took into a turn already running, typed while it worked or sent by a
 * background task or another agent. It records it as an attachment, not a user message, where
 * the turn took it. The owner's own shows as theirs; a task's as its notice; another agent's as
 * a line that says so, never as the owner's. False when it holds nothing to show.
 */
function claudeQueuedCommand(entries: Entries, value: Record<string, unknown>): boolean {
  const before = entries.items.length;
  queuedCommandRows(entries, value);
  return entries.items.length > before;
}
function queuedCommandRows(entries: Entries, value: Record<string, unknown>): boolean {
  const command = object(value.attachment);
  if (command?.type !== "queued_command" || command.isMeta === true) return false;
  const prompt = command.prompt;
  if (typeof prompt !== "string" && !Array.isArray(prompt)) return false;
  if (object(command.origin)?.kind === "peer") {
    entries.add("status", "Message from another agent");
    return true;
  }
  if (command.commandMode === "task-notification") {
    claudeUserText(entries, typeof prompt === "string" ? prompt : "<task-notification>");
    return true;
  }
  if (command.commandMode !== undefined && command.commandMode !== "prompt") return false;
  if (typeof prompt === "string") {
    claudeUserText(entries, prompt);
    return true;
  }
  const items = blocks(prompt, entries) ?? [];
  for (const item of items) {
    const block = object(item);
    if (block?.type === "text" && typeof block.text === "string")
      claudeUserText(entries, block.text);
    else entries.add("status", "Non-text content omitted");
  }
  return items.length > 0;
}

/** `36s`, `2m 19s`, `1h 5m`: how Claude Code's screen states how long a turn took. */
function duration(ms: number): string {
  const seconds = Math.max(1, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

/**
 * The one-line notices Claude Code prints between turns, which it records as `system` records:
 * how long a turn took, the recap after time away, usage-limit and other notices, scheduled tasks
 * and slash commands. Anything else of this type is its own bookkeeping and shows nothing.
 */
function claudeSystem(entries: Entries, value: Record<string, unknown>): boolean {
  const content = typeof value.content === "string" ? value.content.trim() : "";
  switch (value.subtype) {
    case "turn_duration":
      if (typeof value.durationMs !== "number" || !Number.isFinite(value.durationMs)) return false;
      entries.add("status", `Worked for ${duration(value.durationMs)}`);
      return true;
    case "away_summary": {
      // Claude Code ends each recap with how to turn recaps off, which only fits its own screen.
      const hint = "(turn off recaps in /config)";
      const recap = content.endsWith(hint) ? content.slice(0, -hint.length).trimEnd() : content;
      if (!recap) return false;
      entries.add("status", `Recap: ${recap}`);
      return true;
    }
    case "informational":
    case "scheduled_task_fire":
      if (!content) return false;
      entries.add("status", content);
      return true;
    case "local_command":
      if (!content) return false;
      claudeUserText(entries, content);
      return true;
    case "stop_hook_summary": {
      // Clean runs show nothing, as on Claude Code's screen; failures read as errors.
      const errors = Array.isArray(value.hookErrors)
        ? value.hookErrors.slice(0, MAX_BLOCKS).map(hookMessage).filter(Boolean)
        : [];
      const detail = errors.join("\n\n") || undefined;
      if (value.preventedContinuation === true) {
        const reason = typeof value.stopReason === "string" ? value.stopReason.trim() : "";
        const text = reason ? `Stop hook stopped Claude: ${reason}` : "Stop hook stopped Claude";
        entries.add("status", text, detail, !!detail, false, { failed: true });
        return true;
      }
      if (!detail) return false;
      entries.add("status", "Stop hook error", detail, true, false, { failed: true });
      return true;
    }
    default:
      return false;
  }
}

/** A hook's error as text: its message, or its own output. */
function hookMessage(value: unknown): string {
  if (typeof value === "string") return value.trim();
  const error = object(value);
  for (const field of ["message", "error", "stderr", "blockingError"] as const)
    if (typeof error?.[field] === "string" && error[field].trim()) return error[field].trim();
  return "";
}
/** Claude Code's attachments for a hook that failed, shown as `PostToolUse:Edit hook error`. */
const CLAUDE_HOOK_ERRORS: ReadonlySet<string> = new Set([
  "hook_non_blocking_error",
  "hook_blocking_error",
  "hook_error_during_execution",
]);
function claudeHookError(entries: Entries, value: Record<string, unknown>): boolean {
  const hook = object(value.attachment);
  if (typeof hook?.type !== "string" || !CLAUDE_HOOK_ERRORS.has(hook.type)) return false;
  const name = [hook.hookName, hook.hookEvent].find(
    (field): field is string => typeof field === "string" && !!field.trim(),
  );
  const detail = [hook.stderr, hook.blockingError, hook.content].map(hookMessage).find(Boolean);
  entries.add("status", `${name?.trim() ?? "A"} hook error`, detail, !!detail, false, {
    failed: true,
  });
  return true;
}

/**
 * Whether a Claude record of a type this reader doesn't know could hold something the owner
 * would see. Claude Code adds bookkeeping types often, such as `tools-used` in 2.1.316; those
 * carry no uuid, message or content, so they pass quietly instead of showing as a step Chat couldn't
 * show. A new type with a message or content still does.
 */
function claudeMayShowSomething(value: Record<string, unknown>): boolean {
  return (
    // A record in the conversation's own chain may be a step; bookkeeping has no uuid.
    value.uuid !== undefined ||
    value.message !== undefined ||
    value.content !== undefined ||
    value.text !== undefined ||
    value.toolUseResult !== undefined
  );
}

function claude(
  line: Extract<TranscriptLine, { kind: "record" }>,
  entries: Entries,
): Omit<TranscriptRecord, "start" | "end" | "entries"> {
  const value = line.value;
  entries.at = recordTime(value) ?? undefined;
  const message = object(value.message);
  const id = key(value.uuid);
  const calls: TranscriptToolLink[] = [];
  const results: TranscriptToolLink[] = [];
  const side =
    value.isSidechain === true ||
    typeof value.agentId === "string" ||
    typeof value.teamName === "string";
  const meta = value.isMeta === true || message?.channel === "analysis";
  const compactBoundary = value.type === "system" && value.subtype === "compact_boundary";
  const compact = value.isCompactSummary === true || compactBoundary;
  const kept = compactBoundary
    ? key(object(object(value.compactMetadata)?.preservedSegment)?.tailUuid)
    : null;
  let resultsOnly = true;
  let messageValid = false;
  // A message taken into a running turn is the owner's turn in the chain, like a user message.
  const queued =
    value.type === "attachment" && !side && !meta && claudeQueuedCommand(entries, value);
  const role =
    value.type === "user" || value.type === "assistant" ? value.type : queued ? "user" : "other";
  if (queued) messageValid = true;
  // Claude Code writes a failed request as an assistant message; it reads as an error.
  const apiError =
    value.type === "assistant" && value.isApiErrorMessage === true
      ? { failed: true as const }
      : null;
  const turn = object(value.turnPosition);
  const position =
    Number.isSafeInteger(turn?.promptIndex) && Number.isSafeInteger(turn?.turnIndex)
      ? `${turn!.promptIndex}:${turn!.turnIndex}`
      : null;
  const node = (): Readonly<TranscriptNode> | undefined =>
    id
      ? Object.freeze({
          id,
          // A compaction boundary starts a new chain but names the message it followed, so
          // older pages continue past the summary into the conversation before it.
          parent:
            value.parentUuid === null
              ? compactBoundary
                ? (key(value.logicalParentUuid) ?? null)
                : null
              : (key(value.parentUuid) ?? undefined),
          session: transcriptSessionId(value.sessionId),
          role,
          response: key(message?.id),
          scope: side ? `side:${key(value.agentId) ?? key(value.teamName) ?? "unknown"}` : "main",
          meta,
          mainMessage: messageValid && !meta && !side,
          compact,
          ...(kept && { kept }),
          sourceAssistant: key(value.sourceToolAssistantUUID),
          calls: Object.freeze(calls),
          results: Object.freeze(results),
          resultsOnly: resultsOnly && results.length > 0,
          ...(role === "user" && value.promptSource === "typed" && { typed: true as const }),
          ...(role === "user" && position && { position }),
          timestamp:
            typeof value.timestamp === "string" &&
            value.timestamp.endsWith("Z") &&
            /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$/.test(value.timestamp)
              ? value.timestamp
              : null,
        })
      : undefined;
  let kind: TranscriptRecord["kind"] = queued ? "message" : "ignored";
  if (meta || queued) {
    // Compaction flags cannot turn internal context or reasoning into visible text.
  } else if (
    role !== "other" &&
    message?.channel !== undefined &&
    message.channel !== null &&
    message.channel !== "final" &&
    message.channel !== "commentary"
  ) {
    entries.unknown();
    kind = "unsupported";
  } else if (compact && id) {
    const boundary = value.type === "system" && value.subtype === "compact_boundary";
    messageValid =
      role !== "other" &&
      message?.role === role &&
      (typeof message.content === "string" || Array.isArray(message.content));
    if (boundary || messageValid) {
      const summary = boundary ? null : resultText(message?.content);
      // Claude Code's screen marks the boundary with one line; the summary stays collapsed.
      if (boundary) entries.add("status", "Conversation compacted");
      else entries.add("group", "Conversation summary", summary?.text, true, summary?.clipped);
      kind = "compaction";
    } else {
      entries.unknown();
      kind = "unsupported";
    }
  } else if (role !== "other") {
    kind = "message";
    if (!id || !message || message.role !== role) {
      entries.unknown();
      kind = "unsupported";
    } else if (!meta) {
      messageValid = typeof message.content === "string" || Array.isArray(message.content);
      if (typeof message.content === "string") {
        if (role === "user") claudeUserText(entries, message.content);
        else if (apiError)
          entries.add("status", message.content, undefined, false, false, apiError);
        else entries.add(role, message.content);
        resultsOnly = false;
      } else {
        const content = blocks(message.content, entries);
        // Counted over the whole list, and never when the list was cut short.
        const list = message.content as unknown[];
        const single =
          list.length <= MAX_BLOCKS &&
          list.filter((item) => object(item)?.type === "tool_result").length === 1;
        if (!content) {
          entries.unknown();
          kind = "unsupported";
        }
        for (const item of content ?? []) {
          if (entries.full) {
            entries.clipped = true;
            break;
          }
          const block = object(item);
          if (!block) {
            entries.unknown();
            resultsOnly = false;
            continue;
          }
          if (block.type === "tool_result" && role === "user") {
            const tool = key(block.tool_use_id);
            // A record's tool result details belong to its only result.
            const outcome = single ? object(value.toolUseResult) : null;
            const denial = single ? value.toolDenialKind : undefined;
            const entry = entries.mark(claudeResult(entries, block, outcome, denial), {
              ...(tool && { link: tool }),
            });
            if (tool && entry) results.push(Object.freeze({ id: tool, entry: entry.id }));
            // What the owner typed with their refusal, as Claude Code's screen shows it: their
            // own words, right after the step they refused.
            const feedback =
              entry?.declined && single && typeof value.userFeedback === "string"
                ? value.userFeedback.trim()
                : "";
            if (feedback)
              entries.add("user", feedback, undefined, false, false, { declined: true });
          } else {
            resultsOnly = false;
            if (block.type === "text" && typeof block.text === "string") {
              if (role === "user") claudeUserText(entries, block.text);
              else if (apiError)
                entries.add("status", block.text, undefined, false, false, apiError);
              else entries.add(role, block.text);
            } else if (block.type === "tool_use" && role === "assistant") {
              const tool = key(block.id);
              const asked = block.name === "AskUserQuestion" ? agentQuestions(block.input) : null;
              // Claude Code shows its questions as a menu and waits on it.
              const call = asked ? undefined : claudeCall(entries, block.name, block.input);
              const entry = asked
                ? addQuestions(entries, asked, "menu")
                : call?.kind === "tool-call" && tool
                  ? entries.mark(call, { link: tool })
                  : call;
              if (tool && entry) calls.push(Object.freeze({ id: tool, entry: entry.id }));
            } else if (block.type === "server_tool_use" && role === "assistant") {
              // Tools the API runs itself, such as web search; their results arrive inline.
              addCall(entries, block.name, argumentsPreview(block.input, false, entries.cwd));
            } else if (
              typeof block.type === "string" &&
              block.type.endsWith("_tool_result") &&
              role === "assistant"
            ) {
              if (resultText(block.content ?? "")) addResult(entries, block.content ?? "");
              else entries.add("tool-result", "Tool result", "[Non-text content omitted]", true);
            } else if (block.type === "thinking" || block.type === "redacted_thinking") {
              // Claude Code shows thinking collapsed, with its text when the transcript kept it.
              // Redacted thinking is a marker only; an empty block (a signature alone) is nothing.
              const thought = typeof block.thinking === "string" ? block.thinking.trim() : "";
              if (thought || block.type === "redacted_thinking")
                entries.add("group", "Thinking", thought || undefined, true);
            } else if (block.type === "image" || block.type === "document")
              entries.add("status", "Non-text content omitted");
            else entries.unknown();
          }
        }
      }
    }
  } else if (value.type === "system" && !side && claudeSystem(entries, value)) {
    kind = "status";
  } else if (value.type === "attachment" && !side && !meta && claudeHookError(entries, value)) {
    kind = "status";
  } else if (
    typeof value.type !== "string" ||
    (!CLAUDE_BOOKKEEPING.has(value.type) && claudeMayShowSomething(value))
  ) {
    entries.unknown();
    kind = "unsupported";
  }
  const queue = value.type === "queue-operation" ? claudeQueue(value) : null;
  const evidence = node();
  return {
    kind,
    ...(evidence && { node: evidence }),
    ...(queue && { queue }),
    ...(value.type === "api-request" && { request: Object.freeze({ at: recordTime(value) }) }),
  };
}

/** A record's own UTC timestamp in milliseconds, or null. */
function recordTime(value: Record<string, unknown>): number | null {
  const stamp = value.timestamp;
  if (
    typeof stamp !== "string" ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$/.test(stamp)
  )
    return null;
  const at = Date.parse(stamp);
  return Number.isFinite(at) ? at : null;
}

/** A string field, or undefined. */
function str(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}
/** A table's own entry for a string key; never an inherited one such as `constructor`. */
function lookup<T>(table: Readonly<Record<string, T>>, name: unknown): T | undefined {
  return typeof name === "string" && Object.hasOwn(table, name) ? table[name] : undefined;
}
/** One step shown as finished one-line work, with what the terminal shows under it. */
function addStep(
  entries: Entries,
  tool: string,
  summary: string | undefined,
  detail: string | undefined,
  /** `declined`: the owner refused the step on the agent's approval prompt, so it never ran. */
  outcome: "failed" | "declined" | false = false,
  clipped = false,
): void {
  const head = summary === undefined ? undefined : preview(summary);
  entries.add(
    "group",
    head?.summary ? `${tool} · ${head.summary}` : tool,
    detail || undefined,
    true,
    clipped,
    outcome ? { [outcome]: true } : undefined,
  );
}
/** How a Codex item ended badly: the owner declined its approval, or it failed. */
function codexOutcome(
  item: Record<string, unknown>,
  failed: boolean,
): "failed" | "declined" | false {
  return item.status === "declined" ? "declined" : failed ? "failed" : false;
}

/** The first tool a Codex `exec` script calls: `tools.exec_command({cmd: …})` and the like. */
const SCRIPT_TOOL = /\btools\.([A-Za-z_]\w{0,127})\s*\(/;
const SCRIPT_COMMAND =
  /\bcmd["']?\s*:\s*(`(?:[^`\\]|\\[\s\S])*`|"(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\]|\\[\s\S])*')/;
const SCRIPT_SESSION = /\bsession_id["']?\s*:\s*(\d{1,9})\b/;
const SCRIPT_PATCH = /\*\*\* (?:Update|Add|Delete) File: ([^\n\\`]+)/;
const SCRIPT_TOOLS: Record<string, string> = {
  exec_command: "Shell",
  write_stdin: "Terminal",
  apply_patch: "Edit",
  view_image: "View image",
  web__run: "Web search",
  update_plan: "Updated Plan",
};
/**
 * A running script's step, titled from the first tool it calls, as the terminal's `Running`
 * line is. The script's own source stays in details.
 */
function scriptCall(input: string): ArgumentsPreview & { tool: string } {
  const source = input.slice(0, TRANSCRIPT_TEXT_BYTES);
  const body = transcriptText(input, TRANSCRIPT_DETAIL_BYTES);
  const base = { text: body.text, clipped: body.truncated };
  const name = SCRIPT_TOOL.exec(source)?.[1];
  // A script that calls no tool reads as its own first line.
  if (!name) return { ...preview(input), tool: "exec" };
  const mcp = /^mcp__(.+?)__(.+)$/.exec(name);
  const tool = mcp ? `${mcp[1]}.${mcp[2]}` : (lookup(SCRIPT_TOOLS, name) ?? name);
  let summary: string | undefined;
  if (name === "exec_command") {
    const quoted = SCRIPT_COMMAND.exec(source)?.[1];
    summary = quoted?.slice(1, -1).replace(/\\([\s\S])/g, "$1");
  } else if (name === "apply_patch") summary = SCRIPT_PATCH.exec(source)?.[1]?.trim();
  else if (name === "write_stdin") {
    // Input to a command still running in the background; none at all only waits on it.
    const session = SCRIPT_SESSION.exec(source)?.[1];
    const quiet =
      /\bchars["']?\s*:\s*(?:""|''|``)/.test(source) || !/\bchars["']?\s*:/.test(source);
    if (session)
      summary = quiet
        ? `wait for background terminal ${session}`
        : `input to background terminal ${session}`;
  }
  const head = summary ? preview(summary) : null;
  return { ...base, tool, ...(head?.summary && { summary: head.summary }) };
}

const PARSED_VERBS: Record<string, string> = { read: "Read", search: "Search", list_files: "List" };
/**
 * What a read-only command looked at, as the terminal's `Explored` lines put it: `Read a.ts,
 * b.ts`, `Search foo in src`, `List src`. Null when any part may change something.
 */
function explored(
  parsed: unknown,
  cwd?: string,
): { verb: string; summary: string; shortened: boolean } | null {
  // A list too long to check whole may hide a command that changes something.
  if (!Array.isArray(parsed) || parsed.length === 0 || parsed.length > MAX_BLOCKS) return null;
  const parts: { verb: string; text: string }[] = [];
  let shortened = false;
  for (const item of parsed) {
    const part = object(item);
    const verb = lookup(PARSED_VERBS, part?.type);
    if (!part || !verb) return null;
    const where = str(part.path);
    const path = where === undefined ? undefined : titlePath(where, cwd);
    if (path !== where) shortened = true;
    const label =
      part.type === "read"
        ? (str(part.name) ?? path)
        : part.type === "search"
          ? [str(part.query), path && `in ${path}`].filter(Boolean).join(" ")
          : path;
    parts.push({ verb, text: label || str(part.cmd) || "" });
  }
  const verb = parts[0]!.verb;
  return {
    verb,
    shortened,
    summary: parts
      .map((part) => (part.verb === verb ? part.text : `${part.verb} ${part.text}`))
      .join(", "),
  };
}

function codexCommand(item: Record<string, unknown>, entries: Entries): void {
  const command = item.command;
  const cmd = Array.isArray(command)
    ? command.length === 3 && typeof command[2] === "string" && /^-l?c$/.test(String(command[1]))
      ? command[2]
      : command.filter((part) => typeof part === "string").join(" ")
    : (str(command) ?? "");
  const exit = typeof item.exit_code === "number" ? item.exit_code : null;
  const outcome = codexOutcome(item, item.status === "failed" || (exit !== null && exit !== 0));
  const failed = outcome !== false;
  const output = str(item.aggregated_output) ?? "";
  // The end of a command's output is where its result and errors usually are, as in the terminal.
  const tail = transcriptTail(output, failed ? TRANSCRIPT_DETAIL_BYTES / 2 : RESULT_BYTES);
  const look = explored(item.parsed_cmd, entries.cwd);
  const head = preview(cmd);
  // A long command leaves room for the output and exit code after it.
  const shown = transcriptText(cmd, TRANSCRIPT_DETAIL_BYTES / 4);
  const detail = [
    // A title that shortened a path leaves the command, with the whole path, in details.
    (look ? !look.shortened : head.complete) ? "" : `$ ${shown.text}${shown.truncated ? "…" : ""}`,
    tail.text.trimEnd(),
    failed && exit !== null ? `Exit code ${exit}` : "",
  ]
    .filter(Boolean)
    .join("\n\n");
  addStep(entries, look?.verb ?? "Shell", look?.summary ?? cmd, detail, outcome, tail.truncated);
}

/** Added and removed lines in a unified diff, not counting its file headers. */
function diffCounts(diff: string): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const line of diff.split("\n")) {
    if (line.startsWith("+") && !line.startsWith("+++ ")) added++;
    else if (line.startsWith("-") && !line.startsWith("--- ")) removed++;
  }
  return { added, removed };
}
/** A file's whole content as added or removed diff lines. */
function asDiff(content: string, mark: "+" | "-"): string {
  const lines = content.split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines.map((line) => `${mark}${line}`).join("\n");
}

/** Each file a patch changed: `Edit · path (+3 −1)` with its diff, as the terminal shows it. */
function codexFileChange(item: Record<string, unknown>, entries: Entries): void {
  const outcome = codexOutcome(item, item.status === "failed");
  const problem = outcome ? (str(item.stderr) ?? "").trim() : "";
  const changes = Object.entries(object(item.changes) ?? {});
  if (changes.length > MAX_BLOCKS) entries.clipped = true;
  if (!changes.length) addStep(entries, "Edit", undefined, problem, outcome);
  for (const [path, value] of changes.slice(0, MAX_BLOCKS)) {
    const change = object(value);
    const type = str(change?.type) ?? str(object(change?.type)?.type);
    const content = str(change?.content) ?? "";
    let diff = str(change?.unified_diff) ?? "";
    let verb = "Edit";
    if (type === "add") {
      verb = "Add";
      diff = asDiff(content, "+");
    } else if (type === "delete") {
      verb = "Delete";
      diff = asDiff(content, "-");
    }
    const { added, removed } = diffCounts(diff);
    const counts = [added && `+${added}`, removed && `−${removed}`].filter(Boolean).join(" ");
    const moved = str(change?.move_path);
    const shown = titlePath(path, entries.cwd);
    const name = moved ? `${shown} → ${titlePath(moved, entries.cwd)}` : shown;
    addStep(
      entries,
      verb,
      counts ? `${name} (${counts})` : name,
      [problem, diff].filter(Boolean).join("\n\n"),
      outcome,
    );
  }
}

function codexMcp(item: Record<string, unknown>, entries: Entries): void {
  const tool = `${toolName(item.server)}.${toolName(item.tool)}`;
  const args =
    typeof item.arguments === "string"
      ? jsonArgumentsPreview(item.arguments, entries.cwd)
      : argumentsPreview(item.arguments, false, entries.cwd);
  const result = object(item.result);
  const error = str(item.error) ?? str(object(item.error)?.message);
  const failed = item.status === "failed" || result?.isError === true || error !== undefined;
  const output = error
    ? { text: error, clipped: false }
    : (resultText(result?.content ?? "", RESULT_BYTES, failed) ?? { text: "", clipped: false });
  const shown = !!args.summary && !args.complete;
  entries.add(
    "group",
    args.summary ? `${tool} · ${args.summary}` : tool,
    [shown ? args.text : "", output.text].filter(Boolean).join("\n\n") || undefined,
    true,
    output.clipped || (shown && args.clipped),
    failed ? { failed: true } : undefined,
  );
}

function codexExtension(item: Record<string, unknown>, entries: Entries): boolean {
  if (item.kind === "clock.sleep") return false;
  if (item.kind === "web.search") {
    const action = object(item.action);
    const query =
      str(item.query) ??
      str(action?.query) ??
      (Array.isArray(action?.queries) ? str(action.queries[0]) : undefined) ??
      str(action?.url);
    const results = (Array.isArray(item.results) ? item.results : [])
      .slice(0, 10)
      .map(object)
      .filter((result) => result !== null)
      .map((result) =>
        [str(result.title) ?? str(result.url), str(result.domain)].filter(Boolean).join(" — "),
      )
      .filter(Boolean);
    addStep(entries, "Web search", query, results.join("\n"));
    return true;
  }
  if (item.kind === "image_gen.generation") {
    addStep(entries, "Image generation", undefined, undefined);
    return true;
  }
  addStep(entries, toolName(item.kind), undefined, undefined);
  return true;
}

/**
 * What Codex reports it did, one `item_completed` record at a time: commands, file edits, MCP
 * calls, web searches, images it looked at and agents finishing. Its messages and reasoning
 * repeat records shown elsewhere and show nothing here. True when it is a step a script ran.
 */
function codexItem(item: Record<string, unknown>, entries: Entries): boolean {
  switch (item.type) {
    case "CommandExecution":
      codexCommand(item, entries);
      return true;
    case "FileChange":
      codexFileChange(item, entries);
      return true;
    case "McpToolCall":
      codexMcp(item, entries);
      return true;
    case "Extension":
      return codexExtension(item, entries);
    case "ImageView": {
      const path = str(item.path);
      const shown = titleOf(path, entries.cwd);
      addStep(entries, "View image", shown, shown === path ? undefined : path);
      return true;
    }
    case "SubAgentActivity":
      // Spawning shows as its call, and messages as their own records.
      if (item.kind === "completed")
        addStep(entries, "Agent finished", str(item.agent_path), undefined);
      return false;
    case "EnteredReviewMode": {
      const hint = str(item.user_facing_hint)?.trim();
      entries.add("status", hint ? `Code review started: ${hint}` : "Code review started");
      return false;
    }
    case "ExitedReviewMode":
      entries.add("status", "Code review finished");
      return false;
    default:
      return false;
  }
}

/** Turn errors whose message Codex writes for the owner, such as when to try again. */
const CODEX_TURN_ERRORS: Readonly<Record<string, true>> = {
  usage_limit_exceeded: true,
  server_overloaded: true,
};

/** `update_plan`'s steps, each led by the terminal's ✔, ◐ or □. */
const PLAN_MARKS: Record<string, string> = { completed: "✔", in_progress: "◐", pending: "□" };
function planChecklist(value: unknown): string | null {
  const args = object(value);
  if (!args || !Array.isArray(args.plan)) return null;
  const steps = args.plan
    .slice(0, MAX_BLOCKS)
    .map(object)
    .filter((step) => step !== null && typeof step.step === "string")
    .map((step) => `${lookup(PLAN_MARKS, step!.status) ?? "□"} ${step!.step}`);
  const explanation = str(args.explanation)?.trim();
  return [explanation, steps.join("\n")].filter(Boolean).join("\n\n");
}

/** Codex's agent tools, titled by the task or agent they name, with the message in details. */
const AGENT_TOOLS: Record<string, { tool: string; field: string }> = {
  spawn_agent: { tool: "Agent", field: "task_name" },
  send_message: { tool: "Message agent", field: "target" },
  followup_task: { tool: "Message agent", field: "target" },
};
function agentCall(name: string, value: unknown): ArgumentsPreview | null {
  const args = object(value);
  const field = lookup(AGENT_TOOLS, name)?.field;
  if (!args || !field) return null;
  const message = transcriptText(str(args.message) ?? "", TRANSCRIPT_DETAIL_BYTES);
  const target = str(args[field]);
  const head = target ? preview(target) : null;
  return {
    text: message.text,
    clipped: message.truncated,
    ...(head?.summary && { summary: head.summary }),
    ...(!message.text && { complete: true }),
  };
}
function parsedArguments(value: unknown): unknown {
  if (typeof value !== "string" || value.length >= 65536) return null;
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

function codex(
  line: Extract<TranscriptLine, { kind: "record" }>,
  entries: Entries,
): Omit<TranscriptRecord, "start" | "end" | "entries"> {
  const value = line.value;
  const payload = object(value.payload);
  const metadata = object(value.metadata);
  entries.at = recordTime(value) ?? undefined;
  if (value.type === "session_meta")
    return {
      kind: "session",
      session: transcriptSessionId(payload?.id),
      supported:
        !!payload &&
        // Paginated files without a history base hold their whole conversation, like legacy.
        (payload.history_mode === undefined ||
          payload.history_mode === "legacy" ||
          payload.history_mode === "paginated") &&
        payload.history_base == null &&
        payload.subagent_history_start_ordinal == null,
    };
  if (
    value.type === "turn_context" ||
    value.type === "token_usage_record" ||
    value.type === "world_state" ||
    value.type === "security_risk_score" ||
    value.type === "retained_context" ||
    value.type === "realtime_item"
  )
    return { kind: "ignored" };
  if (value.type === "compacted" && payload) {
    entries.add(
      "group",
      "Conversation summary",
      typeof payload.message === "string" ? payload.message : undefined,
      true,
    );
    return { kind: "compaction" };
  }
  // Which turn woke an agent: bookkeeping, with nothing the terminal shows.
  if (value.type === "inter_agent_communication_metadata") return { kind: "ignored" };
  if (value.type === "inter_agent_communication") {
    entries.add(
      "group",
      "Subagent activity",
      "This activity is recorded separately from the main conversation.",
      true,
    );
    return { kind: "status" };
  }
  if (value.type === "event_msg" && payload) {
    if (payload.type === "user_message") {
      // Canonical legacy display input. role:user response items also contain harness context.
      if (payload.kind !== undefined && payload.kind !== "plain") return { kind: "ignored" };
      if (typeof payload.message === "string") entries.add("user", payload.message);
      else entries.unknown();
      return { kind: "message" };
    }
    if (payload.type === "thread_rolled_back") {
      entries.unknown();
      return { kind: "unsupported", invalidates: true };
    }

    if (typeof payload.type === "string" && CODEX_TURN_STARTS.has(payload.type))
      return { kind: "ignored" };
    if (typeof payload.type === "string" && CODEX_TURN_ENDS.has(payload.type)) {
      const error = object(payload.error);
      if (error) {
        // A turn that ended in an error, such as a usage limit, shows that, as the terminal
        // does, not how long it took.
        // Only errors Codex words for the owner are shown in full; others can hold request
        // details, so the phone gets only the fact, as for error events.
        const message = lookup(CODEX_TURN_ERRORS, error.codex_error_info)
          ? str(error.message)?.trim()
          : undefined;
        entries.add("status", message || "The turn ended with an error", undefined, false, false, {
          failed: true,
        });
        return { kind: "status" };
      }
      // Codex's own screen ends a turn with how long it took.
      const ms = payload.duration_ms;
      if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) return { kind: "ignored" };
      entries.add("status", `Worked for ${duration(ms)}`);
      return { kind: "status" };
    }
    if (payload.type === "turn_aborted") {
      entries.add("status", "Interrupted");
      return { kind: "status" };
    }
    if (payload.type === "item_completed") {
      const item = object(payload.item);
      const step = item ? codexItem(item, entries) : false;
      return entries.items.length || entries.clipped
        ? { kind: "message", ...(step && { step: true as const }) }
        : { kind: "ignored" };
    }
    if (payload.type === "error") {
      // Its text can hold private details, so the phone gets only the fact.
      entries.add("status", "Agent reported an error");
      return { kind: "status" };
    }
    if (typeof payload.type === "string" && CODEX_IGNORED_EVENTS.has(payload.type as string))
      return { kind: "ignored" };
    if (payload.type === "sub_agent_activity") {
      entries.add("group", "Subagent activity", undefined, true);
      return { kind: "status" };
    }
  }
  if (value.type === "response_item" && payload) {
    if (metadata?.inherited_user_message === true || metadata?.delivered_assistant_message != null)
      return { kind: "ignored" };
    if (typeof payload.type === "string" && CODEX_IGNORED_ITEMS.has(payload.type as string))
      return { kind: "ignored" };
    if (payload.type === "tool_search_call") {
      entries.add("tool-call", "Tool search", undefined, true);
      return { kind: "message" };
    }
    // These never get a result record. As calls, the phone would pair the next tool's result
    // with them, because results carry no call ID on the wire, so they are one-line work.
    const work: Record<string, string> = {
      local_shell_call: "Shell command",
      web_search_call: "Web search",
      image_generation_call: "Image generation",
    };
    if (typeof payload.type === "string" && Object.hasOwn(work, payload.type)) {
      entries.add("group", work[payload.type]!, undefined, true);
      return { kind: "message" };
    }
    if (payload.type === "tool_search_output") {
      entries.add("tool-result", "Tool search result", undefined, true);
      return { kind: "message" };
    }
    if (payload.type === "agent_message") {
      // A message between agents, as the terminal shows it: who wrote to whom, and what.
      const route = [toolName(payload.author), toolName(payload.recipient)].join(" → ");
      const content = resultText(payload.content ?? "");
      entries.add("group", `Agent message · ${route}`, content?.text, true, content?.clipped);
      return { kind: "message" };
    }
    if (payload.type === "message") {
      // Paginated files have no user-message events. A typed prompt is the user record the
      // input order counts; harness context such as AGENTS.md is a user record without one.
      const source = object(object(metadata?.retained_source)?.id);
      if (
        payload.role === "user" &&
        source?.role === "user" &&
        typeof metadata?.user_input_order === "number" &&
        metadata.client_authored !== true
      ) {
        const content = blocks(payload.content, entries);
        if (!content) entries.unknown();
        for (const item of content ?? []) {
          const block = object(item);
          if (block?.type === "input_text" && typeof block.text === "string")
            entries.add("user", block.text);
          else if (block?.type === "input_image" || block?.type === "input_audio")
            entries.add("status", "Non-text content omitted");
          else entries.unknown();
        }
        return { kind: "message" };
      }
      if (
        payload.role === "system" ||
        payload.role === "developer" ||
        payload.role === "user" ||
        payload.channel === "analysis"
      )
        return { kind: "ignored" };
      if (
        payload.role === "assistant" &&
        (payload.channel === undefined ||
          payload.channel === null ||
          payload.channel === "final" ||
          payload.channel === "commentary") &&
        (payload.phase === undefined ||
          payload.phase === null ||
          payload.phase === "commentary" ||
          payload.phase === "partial_answer" ||
          payload.phase === "final_answer")
      ) {
        if (metadata?.compaction_output === true) {
          const summary = resultText(payload.content);
          entries.add("group", "Conversation summary", summary?.text, true, summary?.clipped);
          return { kind: "compaction" };
        }
        const content = blocks(payload.content, entries);
        if (!content) entries.unknown();
        for (const item of content ?? []) {
          if (entries.full) {
            entries.clipped = true;
            break;
          }
          const block = object(item);
          if (
            block &&
            (block.type === "input_text" || block.type === "output_text") &&
            typeof block.text === "string"
          )
            entries.add(payload.role, block.text);
          else if (block?.type === "input_image" || block?.type === "input_audio")
            entries.add("status", "Non-text content omitted");
          else entries.unknown();
        }
        return { kind: "message" };
      }
    } else if (payload.type === "function_call" || payload.type === "custom_tool_call") {
      const decoded = codexCall(payload, entries);
      linkLast(entries, "tool-call", key(payload.call_id));
      return decoded;
    } else if (
      payload.type === "function_call_output" ||
      payload.type === "custom_tool_call_output"
    ) {
      const decoded = codexOutput(payload, entries);
      linkLast(entries, "tool-result", key(payload.call_id));
      return decoded;
    }
  }
  entries.unknown();
  return { kind: "unsupported" };
}

/** Marks the record's last row, when it is a call or result, with the agent's own call ID. */
function linkLast(
  entries: Entries,
  kind: "tool-call" | "tool-result",
  call: string | null | undefined,
): void {
  const last = entries.items.at(-1);
  if (call && last?.kind === kind && last.link === undefined) entries.mark(last, { link: call });
}

type CodexDecoded = Omit<TranscriptRecord, "start" | "end" | "entries">;
function codexCall(payload: Record<string, unknown>, entries: Entries): CodexDecoded {
  const asking =
    payload.name === "request_user_input" || payload.name === "request_user_input_async";
  let asked: ReturnType<typeof agentQuestions> = null;
  if (asking && typeof payload.arguments === "string" && payload.arguments.length < 65536)
    try {
      asked = agentQuestions(JSON.parse(payload.arguments));
    } catch {}
  if (asked) {
    // Codex's questions that don't wait are answered by the next message; the others by
    // the menu it shows.
    addQuestions(entries, asked, payload.name === "request_user_input_async" ? "message" : "menu");
    return { kind: "message" };
  }
  const name = typeof payload.name === "string" ? payload.name : "";
  const args = payload.type === "function_call" ? parsedArguments(payload.arguments) : null;
  const plan = name === "update_plan" ? planChecklist(args) : null;
  if (plan !== null) {
    // A call, so the result Codex writes for it pairs with it on the phone.
    entries.add("tool-call", "Updated Plan", plan, true, false, { style: "checklist" });
    return { kind: "message" };
  }
  const agent = agentCall(name, args);
  if (agent) {
    addCall(entries, lookup(AGENT_TOOLS, name)!.tool, agent);
    return { kind: "message" };
  }
  if (payload.type === "custom_tool_call" && name === "exec" && typeof payload.input === "string") {
    const script = scriptCall(payload.input);
    addCall(entries, script.tool, script);
    const call = key(payload.call_id);
    return { kind: "message", ...(call && { script: { call, output: false } }) };
  }
  addCall(
    entries,
    payload.name,
    payload.type === "function_call"
      ? jsonArgumentsPreview(payload.arguments, entries.cwd)
      : argumentsPreview(payload.input, false, entries.cwd),
  );
  return { kind: "message" };
}
function codexOutput(payload: Record<string, unknown>, entries: Entries): CodexDecoded {
  // A script's output starts `Script completed`, `Script failed` or `Script running`.
  const first = resultText(payload.output, 32)?.text ?? "";
  const call = key(payload.call_id);
  // A script that yields (`Script running`) goes on, so only an ended one is marked.
  const script = /^Script (completed|failed)\b/.exec(first)?.[1];
  const failed = script === "failed";
  addResult(entries, payload.output, failed);
  return {
    kind: "message",
    ...(script &&
      call && {
        script: { call, output: true, ...(failed && { failed: true as const }) },
      }),
  };
}

/** Context Gemini adds as a message of its own, wrapped in a tag it uses for that alone. */
const GEMINI_WRAPPED = /^\s*<(session_context)>[\s\S]*<\/\1>\s*$/;
function geminiText(value: unknown, entries: Entries): string | null {
  if (typeof value === "string") return value;
  const items = blocks(value, entries);
  if (!items) return null;
  return items
    .map((item) => {
      const text = object(item)?.text;
      return typeof text === "string" ? text : "[Non-text content omitted]";
    })
    .join("\n");
}
/** One Gemini message: the prompt, or the reply's text then each tool call and its result. */
function geminiMessage(message: Record<string, unknown>, entries: Entries): void {
  if (message.type === "user") {
    // `displayContent` is what the owner typed; `content` can hold the text of attached files.
    const text = geminiText(message.displayContent ?? message.content, entries);
    if (text === null) entries.unknown();
    else if (!GEMINI_WRAPPED.test(text) && text.trim()) entries.add("user", text);
    return;
  }
  if (message.type === "info" || message.type === "warning" || message.type === "error") {
    const text = geminiText(message.content, entries);
    if (text?.trim()) entries.add("status", text);
    return;
  }
  if (message.type !== "gemini") {
    entries.unknown();
    return;
  }
  // `thoughts`, `tokens` and `model` are never read, like other agents' reasoning.
  const text = geminiText(message.content, entries);
  if (text?.trim()) entries.add("assistant", text);
  const calls = blocks(message.toolCalls ?? [], entries) ?? [];
  for (const item of calls) {
    const call = object(item);
    if (!call) {
      entries.unknown();
      continue;
    }
    if (call.name === "invoke_agent") {
      entries.add("group", "Subagent activity", undefined, true);
      continue;
    }
    const args =
      typeof call.description === "string" && call.description.trim()
        ? preview(call.description)
        : argumentsPreview(call.args, false, entries.cwd);
    addCall(entries, call.displayName ?? call.name, args);
    if (call.status === "scheduled" || call.status === "executing" || call.status === "validating")
      continue;
    const failed = call.status === "error" || call.status === "cancelled";
    const response = object(
      object(object((Array.isArray(call.result) ? call.result : [])[0])?.functionResponse)
        ?.response,
    );
    const display = call.resultDisplay;
    const output =
      typeof display === "string"
        ? display
        : object(display) && typeof object(display)!.fileName === "string"
          ? `${String(object(display)!.fileName).split("/").pop()}`
          : (response?.error ?? response?.output);
    addResult(entries, typeof output === "string" ? output : "", failed);
  }
}
function gemini(
  line: Extract<TranscriptLine, { kind: "record" }>,
  entries: Entries,
): Omit<TranscriptRecord, "start" | "end" | "entries"> {
  const value = line.value;
  if (line.start === 0 && "sessionId" in value && "projectHash" in value) {
    return {
      kind: "session",
      session: transcriptSessionId(value.sessionId),
      // Subagent transcripts are separate files with their own kind; only the main one is read.
      supported: value.kind === undefined || value.kind === "main",
    };
  }
  if (typeof value.$rewindTo === "string") {
    const id = key(value.$rewindTo);
    return id ? { kind: "status", rewind: id } : { kind: "unsupported", invalidates: true };
  }
  const set = object(value.$set);
  if (set) {
    if (!Array.isArray(set.messages)) return { kind: "ignored" };
    // Each listed message's rows are named by its ID, as on its own line, so a later line for
    // it, or a rewind to it, finds them. A repeated ID keeps the list's own unique names.
    const seen = new Set<string>();
    for (const [index, item] of (blocks(set.messages, entries) ?? []).entries()) {
      const message = object(item);
      const id = key(message?.id);
      entries.scope(id && !seen.has(id) ? `gemini:${id}` : `${line.start}.${index}`);
      if (id) seen.add(id);
      if (message) geminiMessage(message, entries);
      else entries.unknown();
    }
    return { kind: "message", resets: true };
  }
  const id = key(value.id);
  if (!id || typeof value.type !== "string") {
    entries.unknown();
    return { kind: "unsupported" };
  }
  geminiMessage(value, entries);
  return { kind: "message", message: id };
}

const LEAF: TranscriptOutline = {};
function outline(keys: readonly string[], nested: Record<string, TranscriptOutline> = {}) {
  return { keys: { ...Object.fromEntries(keys.map((name) => [name, LEAF])), ...nested } };
}
const ARGUMENTS = outline(ARGUMENT_FIELDS);
const TEXT_BLOCKS: TranscriptOutline = { items: outline(["type", "text"]) };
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
          functionResponse: outline([], { response: outline(["output", "error"]) }),
        }),
      },
    }),
  },
});
/** What Codex's `item_completed` records hold that the decoder reads. A patch's changes are
 * keyed by file, which an outline can't list, so an oversized one shows without them. */
const CODEX_ITEM = outline(
  [
    "type",
    "status",
    "aggregated_output",
    "exit_code",
    "stderr",
    "server",
    "tool",
    "kind",
    "query",
    "path",
    "agent_path",
    "user_facing_hint",
    "changes",
    "cwd",
  ],
  {
    command: { items: LEAF },
    parsed_cmd: { items: outline(["type", "cmd", "name", "path", "query"]) },
    arguments: ARGUMENTS,
    error: outline(["message"]),
    result: outline(["isError"], { content: TEXT_BLOCKS }),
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
            content: TEXT_BLOCKS,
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
        output: TEXT_BLOCKS,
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
function titleOf(path: string | undefined, cwd: string | undefined): string | undefined {
  return path === undefined ? undefined : titlePath(path, cwd);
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
