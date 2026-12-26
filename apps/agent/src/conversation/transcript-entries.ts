import { titlePath } from "./path-title.js";
import {
  TRANSCRIPT_BLOCKS,
  TRANSCRIPT_OMITTED,
  TRANSCRIPT_STRING_CHARS,
} from "./transcript-outline.js";

/** What every agent's transcript reader builds from: records, their rows, and the limits on both. */

/** The text of the cut-off line a read window starts inside; the document hides it. */
export const TRANSCRIPT_PARTIAL_PREFIX = "Earlier content is not loaded";
export const TRANSCRIPT_RECORD_BYTES = 64 * 1024;
export const TRANSCRIPT_RECORD_ENTRIES = 32;
export const TRANSCRIPT_TEXT_BYTES = TRANSCRIPT_STRING_CHARS;
export const TRANSCRIPT_DETAIL_BYTES = 8 * 1024;
export const MAX_BLOCKS = TRANSCRIPT_BLOCKS;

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
  /** A Codex header that is supported once the earlier files it goes on from are read too. */
  readonly inherits?: boolean;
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

export function object(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}
export function key(value: unknown): string | null {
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

export class Entries {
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
    readonly outlined = false,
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

export function blocks(value: unknown, entries: Entries): readonly unknown[] | null {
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
export function agentQuestions(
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
export function addQuestions(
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

export function toolName(value: unknown): string {
  return typeof value === "string" ? transcriptText(value, 128).text || "Tool" : "Tool";
}
const SUMMARY_BYTES = 120;
export interface ArgumentsPreview {
  readonly text: string;
  readonly clipped: boolean;
  /** First line of the main argument, shown beside the tool name. */
  readonly summary?: string;
  /** The summary already shows the whole argument, so details would only repeat it. */
  readonly complete?: boolean;
}
export function preview(value: string, field?: string): ArgumentsPreview {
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
export const ARGUMENT_FIELDS = [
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
export function argumentsPreview(value: unknown, listed = false, cwd?: string): ArgumentsPreview {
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
/** One line per call, such as `Bash · git status`; the full argument stays in details. */
export function addCall(entries: Entries, name: unknown, args: ArgumentsPreview) {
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
export const RESULT_BYTES = 1024;
export function resultText(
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
export function addResult(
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
export const count = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

/** `36s`, `2m 19s`, `1h 5m`: how Claude Code's screen states how long a turn took. */
export function duration(ms: number): string {
  const seconds = Math.max(1, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

/** A record's own UTC timestamp in milliseconds, or null. */
export function recordTime(value: Record<string, unknown>): number | null {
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
export function str(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}
/** A table's own entry for a string key; never an inherited one such as `constructor`. */
export function lookup<T>(table: Readonly<Record<string, T>>, name: unknown): T | undefined {
  return typeof name === "string" && Object.hasOwn(table, name) ? table[name] : undefined;
}
