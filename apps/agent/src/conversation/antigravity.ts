import { titlePath } from "./path-title.js";
import { editLines, lineDiff } from "./transcript-claude.js";
import type { ConversationEntry } from "./transcript-entries.js";
import { transcriptTail, transcriptText } from "./transcript-entries.js";

/**
 * Antigravity CLI (`agy`) keeps each conversation in its own SQLite database, one protobuf row
 * per step. There is no published schema, so this reads only the fields below, found in real
 * conversations and pinned by the fixture test. Anything else in a step is ignored, and an
 * unknown step type shows the same placeholder as other adapters.
 */
export const ANTIGRAVITY_STEP = {
  user: 14,
  reply: 15,
  error: 17,
  context: 90,
  notice: 101,
  tool: 132,
  /** Bookkeeping that never shows a row. */
  checkpoint: 23,
} as const;
/**
 * Step statuses Antigravity writes: done, invalid arguments, compacted, cancelled, failed or
 * denied. A long conversation's older steps are compacted: still done, but with the tool's
 * output, the reply's thinking and its announced calls left out.
 */
const COMPACTED = 5;
const CANCELLED = 6;
const FINAL = new Set([3, 4, COMPACTED, CANCELLED, 7, 9]);

const TEXT_BYTES = 16 * 1024;
const DETAIL_BYTES = 8 * 1024;
const RESULT_BYTES = 1024;
const SUMMARY_BYTES = 120;
const MAX_FIELDS = 4096;
const MAX_DEPTH = 12;

type Field = { readonly number: number } & (
  | { readonly wire: 0; readonly value: number }
  | { readonly wire: 2; readonly value: Uint8Array }
);

/**
 * Top-level fields of one protobuf message. Fails closed: malformed input, deep nesting or too
 * many fields return null rather than a partial read.
 */
export function protobufFields(bytes: Uint8Array, depth = 0): Field[] | null {
  if (depth > MAX_DEPTH) return null;
  const fields: Field[] = [];
  let i = 0;
  /** Values past 2^49 are approximate; only number fields, which this reader never uses, have them. */
  let exact = true;
  const varint = (): number | null => {
    let result = 0;
    exact = true;
    for (let shift = 0; shift < 70; shift += 7) {
      if (i >= bytes.length) return null;
      const byte = bytes[i++]!;
      if (shift < 49) result += (byte & 0x7f) * 2 ** shift;
      else if (byte & 0x7f) exact = false;
      if (byte < 0x80) return result;
    }
    return null;
  };
  while (i < bytes.length) {
    if (fields.length >= MAX_FIELDS) return null;
    const key = varint();
    if (key === null || !exact) return null;
    const number = Math.floor(key / 8);
    const wire = key % 8;
    if (number < 1) return null;
    if (wire === 0) {
      const value = varint();
      if (value === null) return null;
      fields.push({ number, wire, value });
    } else if (wire === 2) {
      const length = varint();
      if (length === null || !exact || i + length > bytes.length) return null;
      fields.push({ number, wire, value: bytes.subarray(i, i + length) });
      i += length;
    } else if (wire === 1 || wire === 5) {
      i += wire === 1 ? 8 : 4;
      if (i > bytes.length) return null;
    } else return null;
  }
  return fields;
}

const decoder = new TextDecoder("utf-8", { fatal: true });
/** Follows a path of nested message fields and returns every message at its end. */
function messages(bytes: Uint8Array, path: readonly number[]): Uint8Array[] {
  let current = [bytes];
  for (const [depth, number] of path.entries()) {
    const next: Uint8Array[] = [];
    for (const message of current)
      for (const field of protobufFields(message, depth) ?? [])
        if (field.number === number && field.wire === 2) next.push(field.value);
    current = next;
  }
  return current;
}
function text(bytes: Uint8Array, path: readonly number[]): string | null {
  const [value] = messages(bytes, path);
  if (!value) return null;
  try {
    return decoder.decode(value);
  } catch {
    return null;
  }
}

/** A message's own text: field 19.2, or in newer versions its parts' text, each in 19.3.1. */
function userText(payload: Uint8Array): string | null {
  const whole = text(payload, [19, 2]);
  if (whole?.trim()) return whole;
  const parts: string[] = [];
  for (const part of messages(payload, [19, 3])) {
    const value = text(part, [1]);
    if (value) parts.push(value);
  }
  return parts.length ? parts.join("") : null;
}

/** A protobuf Duration (seconds 1, nanos 2) at `path`, as `7.1s` or `1m 5s`; null if none. */
function duration(payload: Uint8Array, path: readonly number[]): string | null {
  const [value] = messages(payload, path);
  if (!value) return null;
  let seconds = 0;
  for (const field of protobufFields(value, path.length) ?? [])
    if (field.wire === 0 && field.number === 1) seconds += field.value;
    else if (field.wire === 0 && field.number === 2 && field.value < 1e9)
      seconds += field.value / 1e9;
  if (!(seconds > 0) || seconds > 366 * 24 * 3600) return null;
  if (seconds < 60) return `${Math.max(0.1, Math.round(seconds * 10) / 10)}s`;
  const whole = Math.round(seconds);
  const minutes = Math.floor(whole / 60);
  return minutes < 60
    ? `${minutes}m ${whole % 60}s`
    : `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

/** A number field of the message at `path`, or null. */
function numberAt(bytes: Uint8Array, path: readonly number[], number: number): number | null {
  for (const message of path.length ? messages(bytes, path) : [bytes])
    for (const field of protobufFields(message, path.length) ?? [])
      if (field.number === number && field.wire === 0) return field.value;
  return null;
}
/** When a step was made, in Unix milliseconds (field 5.1, seconds then nanoseconds). */
function stepTime(payload: Uint8Array): number | undefined {
  const seconds = numberAt(payload, [5, 1], 1);
  if (seconds === null || seconds <= 0 || seconds > 1e11) return undefined;
  return seconds * 1000 + Math.floor((numberAt(payload, [5, 1], 2) ?? 0) / 1e6);
}
/** Antigravity's ID of a background task, such as `<conversation>/task-3`. */
function taskId(value: string | null): string | undefined {
  const id = value?.trim();
  return id && id.length <= 256 && /^[\w./:-]+$/.test(id) ? id : undefined;
}

export interface AntigravityStep {
  readonly idx: number;
  readonly type: number;
  readonly status: number;
  /** Null when the row was too large to read; it shows as a fixed notice. */
  readonly payload: Uint8Array | null;
}

/**
 * The conversation a finished `invoke_subagent` step created for its subagent: field
 * 140.2.6.2.2.1 of the step, or the `conversationId` its output names. Null for any other step.
 */
export function antigravitySubagentChild(payload: Uint8Array): string | null {
  if (text(payload, [5, 4, 2])?.trim() !== "invoke_subagent") return null;
  const id =
    text(payload, [140, 2, 6, 2, 2, 1]) ?? CHILD.exec(text(payload, [140, 2, 1]) ?? "")?.[1];
  return id && UUID.test(id) ? id.toLowerCase() : null;
}
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const UNKNOWN = "(Something this version can't show)";
function line(value: string): string {
  const first = value.trim().split("\n", 1)[0]!.trim();
  const cut = transcriptText(first, SUMMARY_BYTES);
  return cut.truncated || first !== value.trim() ? `${cut.text}…` : cut.text;
}
/**
 * A command on one line: each line break and the spaces around it folded to one space, then cut at the
 * end, so `python3 -c '\nimport x\n…'` reads `python3 -c ' import x …` rather than its first line.
 */
function commandLine(value: string): string {
  // Only the breaks and the indentation around them: spaces within a line may be quoted.
  const folded = value.trim().replace(/\s*\n\s*/g, " ");
  const cut = transcriptText(folded, SUMMARY_BYTES);
  return cut.truncated ? `${cut.text}…` : cut.text;
}
function toolName(name: string): string {
  // `run_command` reads better as `Run command`, closer to the agent's own screen.
  const words = name.replace(/_/g, " ").trim();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : "Tool";
}
/**
 * The argument a call's title shows, first found first: what the terminal itself shows (the
 * command, the file), then the agent's own summary of the call.
 */
const SUMMARY_ARGUMENTS = [
  "CommandLine",
  "Path",
  "TargetFile",
  "AbsolutePath",
  "DirectoryPath",
  "SearchPath",
  "Query",
  "query",
  "Url",
  "toolSummary",
];
/** Arguments that name a file or folder: titled short by `titlePath`, whole in the details. */
const PATH_ARGUMENTS: ReadonlySet<string> = new Set([
  "Path",
  "TargetFile",
  "AbsolutePath",
  "DirectoryPath",
  "SearchPath",
]);
/** A path as a title shows it, from the step's own folder when it names one. */
function shortPath(path: string, args: Record<string, unknown>): string {
  return titlePath(path.trim(), textArgument(args, "Cwd"));
}

/** A tool step's arguments: the call's JSON (5.4.3) where it parses, else the 140.1 list. */
function toolArguments(payload: Uint8Array): Record<string, unknown> {
  const json = text(payload, [5, 4, 3]);
  if (json) {
    try {
      const parsed: unknown = JSON.parse(json);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed))
        return parsed as Record<string, unknown>;
    } catch {
      // Older versions, or a call cut short: the list below has the same arguments.
    }
  }
  // Each entry is its own message: proto3 leaves an empty value out, so the keys and values
  // can't be read as two lists side by side.
  const args: Record<string, unknown> = {};
  for (const item of messages(payload, [140, 1])) {
    const key = text(item, [1]);
    if (key && !Object.hasOwn(args, key)) args[key] = text(item, [2]) ?? "";
  }
  return args;
}
/** A JSON argument the list form keeps as a string, such as an edit's list of changes. */
function structured(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}
function textArgument(args: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const value = args[key];
    if (typeof value === "string") return value;
  }
  return undefined;
}

interface CallView {
  readonly summary?: string;
  readonly detail?: string;
  /** Appended to the title after the summary, such as an edit's `+n −m`. */
  readonly suffix?: string;
  readonly style?: "checklist";
  readonly truncated?: boolean;
  /** An edit or write whose details are its change as a diff. */
  readonly diff?: true;
}

/** Edit tools, by their own names, and the arguments each change is in. */
const EDIT_NAMES = new Set(["edit_file", "replace_file_content", "multi_replace_file_content"]);
const WRITE_NAMES = new Set(["write_file", "write_to_file"]);
const MAX_EDITS = 64;

/** An edit or write as the terminal shows it: the file, `+n −m`, and the change as a diff. */
function editView(name: string, args: Record<string, unknown>): CallView | null {
  const path = textArgument(args, "Path", "TargetFile", "AbsolutePath");
  if (!path?.trim()) return null;
  const lines: string[] = [];
  let added = 0;
  let removed = 0;
  if (WRITE_NAMES.has(name)) {
    const content = textArgument(args, "Content", "CodeContent");
    if (content === undefined) return null;
    for (const value of editLines(content)) lines.push(`+${value}`);
    added = lines.length;
  } else {
    const edits =
      typeof args.Target === "string" || typeof args.TargetContent === "string"
        ? [args]
        : structured(args.Edits ?? args.ReplacementChunks);
    if (!Array.isArray(edits) || !edits.length || edits.length > MAX_EDITS) return null;
    for (const [index, item] of edits.entries()) {
      if (!item || typeof item !== "object") return null;
      const edit = item as Record<string, unknown>;
      const before = textArgument(edit, "Target", "TargetContent");
      const after = textArgument(edit, "Replacement", "ReplacementContent");
      if (before === undefined || after === undefined) return null;
      const diff = lineDiff(before, after);
      if (index > 0) lines.push("@@");
      // One at a time: an edit can have more lines than a call's arguments may.
      for (const line of diff.lines) lines.push(line);
      added += diff.added;
      removed += diff.removed;
    }
  }
  return {
    summary: line(shortPath(path, args)),
    detail: lines.join("\n"),
    suffix: WRITE_NAMES.has(name) ? `+${added}` : `+${added} −${removed}`,
    diff: true,
  };
}

/**
 * What a finished edit or write adds under its call. Its diff already shows the change, so the
 * tool's own "Made 1 replacement in /full/path…" is left out; without one, that note stays,
 * with the file's path as the title shows it.
 */
function editOutput(
  name: string | undefined,
  args: Record<string, unknown>,
  view: CallView,
  output: string,
): string | undefined {
  if (!name || !(EDIT_NAMES.has(name) || WRITE_NAMES.has(name))) return output;
  if (view.diff) return undefined;
  const path = textArgument(args, "Path", "TargetFile", "AbsolutePath")?.trim();
  return path?.startsWith("/") ? output.replaceAll(path, shortPath(path, args)) : output;
}

/** `update_steps` states, as the checklist marks every agent's rows share. */
const STEP_MARKS: Readonly<Record<string, string>> = {
  done: "✔",
  in_progress: "◐",
  pending: "□",
  skipped: "□",
  failed: "□",
};
/** The whole list of steps, which replaces any earlier one, as checklist lines. */
function stepsView(args: Record<string, unknown>): CallView | null {
  const list = structured(args.steps);
  if (!Array.isArray(list) || list.length > MAX_EDITS) return null;
  const lines: string[] = [];
  let done = 0;
  for (const item of list) {
    const entry = item && typeof item === "object" ? (item as Record<string, unknown>) : null;
    const status = typeof entry?.status === "string" ? entry.status : "";
    const title = typeof entry?.title === "string" ? entry.title.trim().split("\n", 1)[0]! : "";
    if (!Object.hasOwn(STEP_MARKS, status) || !title.trim()) return null;
    const note = status === "skipped" || status === "failed" ? ` (${status})` : "";
    lines.push(`${STEP_MARKS[status]} ${title.trim()}${note}`);
    if (status === "done") done++;
  }
  return {
    summary: lines.length ? `${done} of ${lines.length} done` : "cleared",
    detail: lines.join("\n"),
    style: "checklist",
  };
}

/** A subagent as `role (type) — first line of its task`, with the whole task in details. */
function subagentView(args: Record<string, unknown>): CallView | null {
  const role = textArgument(args, "Role", "TypeName")?.trim();
  const type = textArgument(args, "TypeName")?.trim();
  const prompt = textArgument(args, "Prompt")?.trim();
  if (!role && !prompt) return null;
  const who = role && type && type !== role ? `${role} (${type})` : role;
  return {
    summary: line([who, prompt && line(prompt)].filter(Boolean).join(" — ")),
    ...(prompt && { detail: prompt }),
  };
}
/** The child conversation a subagent call created, from its output. */
const CHILD =
  /"conversationId"\s*:\s*"([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})"/i;

/** Tools whose own names read worse than the terminal's words for them. */
const TOOL_NAMES: Readonly<Record<string, string>> = { invoke_subagent: "Subagent" };
function lookup(table: Readonly<Record<string, string>>, key: string): string | undefined {
  return Object.hasOwn(table, key) ? table[key] : undefined;
}

/** `manage_task` actions that stop a background task. */
const STOPS = /^(?:kill|stop|terminate|cancel)$/i;
/** `manage_subagents` actions that stop subagents, which then never reply. */
const KILLS = /^kill(?:_all)?$/i;

/**
 * The subagents a finished `manage_subagents` kill stopped: each named in its result
 * (140.2.3.10.4, conversation then role), else the conversations its arguments name.
 */
function killedSubagents(
  payload: Uint8Array,
  args: Record<string, unknown>,
): { id: string; role: string | undefined }[] {
  const action = textArgument(args, "Action") ?? text(payload, [140, 2, 6, 2, 1]) ?? "";
  if (!KILLS.test(action.trim())) return [];
  const killed = new Map<string, string | undefined>();
  for (const item of messages(payload, [140, 2, 3, 10, 4]).slice(0, MAX_EDITS)) {
    const id = text(item, [1])?.trim();
    if (id && UUID.test(id)) killed.set(id.toLowerCase(), text(item, [2])?.trim() || undefined);
  }
  const named = structured(args.ConversationIds);
  if (!killed.size && Array.isArray(named))
    for (const id of named.slice(0, MAX_EDITS))
      if (typeof id === "string" && UUID.test(id.trim()))
        killed.set(id.trim().toLowerCase(), undefined);
  return [...killed].map(([id, role]) => ({ id, role }));
}
/** A background task's action, as `status task-3`: the task's own short name, not the path. */
function taskView(args: Record<string, unknown>): CallView | null {
  const action = textArgument(args, "Action")?.trim();
  const task = taskId(textArgument(args, "TaskId") ?? null);
  if (!action && !task) return null;
  return { summary: line([action, task?.split("/").at(-1)].filter(Boolean).join(" ")) };
}

/** A call's title summary and details, from its own tool name and arguments. */
function callView(name: string | undefined, args: Record<string, unknown>): CallView {
  const special =
    name && (EDIT_NAMES.has(name) || WRITE_NAMES.has(name))
      ? editView(name, args)
      : name === "update_steps"
        ? stepsView(args)
        : name === "manage_task" || name === "manage_subagents"
          ? taskView(args)
          : name === "invoke_subagent"
            ? subagentView(args)
            : null;
  if (special) return special;
  const key = SUMMARY_ARGUMENTS.find((item) => {
    const value = args[item];
    return typeof value === "string" && !!value.trim();
  });
  if (key === undefined) return {};
  const value = args[key] as string;
  if (PATH_ARGUMENTS.has(key)) {
    const shown = shortPath(value, args);
    return { summary: line(shown), ...(shown !== value.trim() && { detail: value.trim() }) };
  }
  const summary = key === "CommandLine" ? commandLine(value) : line(value);
  // A command folded onto one line, or cut short, keeps the whole of it in the details.
  const whole = summary !== value.trim() && key === "CommandLine";
  return { summary, ...(whole && { detail: value }) };
}

/** A command's exit code: the step's own number for it, else the line its output starts with. */
function exitCode(
  payload: Uint8Array,
  output: string,
  path: readonly number[] = [140, 2, 3, 10, 3],
): number | undefined {
  for (const message of messages(payload, path))
    for (const field of protobufFields(message, path.length) ?? [])
      if (field.number === 3 && field.wire === 0) {
        // A negative code, such as -1 for a killed process, is a ten-byte varint; the field
        // reader keeps its low bits, which read as a signed 32-bit number.
        const low = field.value % 2 ** 32;
        return low >= 2 ** 31 ? low - 2 ** 32 : low;
      }
  const match = /^(?:Duration: [^\n]*\n)?Command exited with code (-?\d{1,10})\./.exec(output);
  return match ? Number(match[1]) : undefined;
}

/** How a tool step that didn't finish normally ended, by its status. */
const ENDED: Readonly<Record<number, { text: string; failed: boolean }>> = {
  4: { text: "Invalid arguments", failed: true },
  6: { text: "Cancelled", failed: false },
  7: { text: "Tool error", failed: true },
  9: { text: "Permission denied", failed: true },
};

/**
 * The model the owner switched to, from the notice Antigravity gives the model about it: its
 * name ends the first sentence, and any sentences after it are instructions to the model.
 */
const MODEL_CHANGE =
  /^\s*<USER_SETTINGS_CHANGE>\s*The user changed setting `Model Selection` from [^\n]*? to ([^\n<]+?)(?:\.\s[^<]*?)?\.?\s*<\/USER_SETTINGS_CHANGE>\s*$/;
const CONTEXT_TEXT_BYTES = 4096;
function modelChange(payload: Uint8Array): string | null {
  for (const value of messages(payload, [103])) {
    for (const field of protobufFields(value, 1) ?? []) {
      if (field.number !== 1 || field.wire !== 2 || field.value.length > CONTEXT_TEXT_BYTES)
        continue;
      let content: string;
      try {
        content = decoder.decode(field.value);
      } catch {
        continue;
      }
      const model = MODEL_CHANGE.exec(content)?.[1]
        ?.replace(/^[`"']|[`"']$/g, "")
        .trim();
      if (model) return model;
    }
  }
  return null;
}

/**
 * One step decoded on its own. Only a tool run depends on other steps, for the name of the
 * call it answers, so everything else is final here and can be kept between reads.
 */
export type ParsedStep =
  | {
      readonly kind: "entries";
      readonly entries: readonly ConversationEntry[];
      readonly calls: readonly string[];
    }
  | {
      readonly kind: "tool";
      readonly idx: number;
      /** The tool's own name, which the step carries beside its call ID (field 5.4.2). */
      readonly name: string | undefined;
      readonly view: CallView;
      readonly final: boolean;
      readonly result: ConversationEntry | undefined;
      /** Rows after its result, such as each subagent a kill stopped. */
      readonly after?: readonly ConversationEntry[];
      /** When the step was made, in Unix milliseconds. */
      readonly at?: number;
    };

function entry(
  idx: number,
  n: number,
  kind: ConversationEntry["kind"],
  value: string,
  detail?: string,
  options: {
    collapsed?: boolean;
    truncated?: boolean;
    tail?: boolean;
    failed?: boolean;
    style?: "checklist";
    at?: number;
    job?: { id: string; state: NonNullable<ConversationEntry["jobState"]> };
  } = {},
): ConversationEntry {
  const main = transcriptText(value, TEXT_BYTES);
  const body =
    detail === undefined
      ? undefined
      : (options.tail ? transcriptTail : transcriptText)(
          detail,
          options.tail ? DETAIL_BYTES : kind === "tool-result" ? RESULT_BYTES : DETAIL_BYTES,
        );
  return Object.freeze({
    id: `agy:${idx}:${n}`,
    kind,
    text: main.text,
    ...(body && { detail: body.text }),
    ...(options.collapsed && { collapsed: true }),
    ...((options.truncated || main.truncated || body?.truncated) && { truncated: true }),
    ...(options.failed && { failed: true as const }),
    ...(options.style && { style: options.style }),
    ...(kind === "tool-call" && options.at !== undefined && { at: options.at }),
    ...(options.job && { job: options.job.id, jobState: options.job.state }),
  });
}

export function parseAntigravityStep(step: AntigravityStep): ParsedStep {
  const entries: ConversationEntry[] = [];
  const calls: string[] = [];
  const done = (): ParsedStep => ({ kind: "entries", entries: Object.freeze(entries), calls });
  if (step.type === ANTIGRAVITY_STEP.checkpoint) return done();
  const add = (
    ...args: Parameters<typeof entry> extends [number, number, ...infer R] ? R : never
  ) => entries.push(entry(step.idx, entries.length, ...args));
  const payload = step.payload;
  if (!payload) {
    if (step.type !== ANTIGRAVITY_STEP.context)
      add("status", "A step was too large to show here", undefined, { truncated: true });
    return done();
  }
  if (step.type === ANTIGRAVITY_STEP.context) {
    // Injected context stays hidden, except the owner switching models, which the terminal shows.
    const model = modelChange(payload);
    if (model) add("status", `Model changed to ${model}`);
  } else if (step.type === ANTIGRAVITY_STEP.user) {
    const value = userText(payload);
    if (value?.trim()) add("user", value);
    else add("unsupported", UNKNOWN);
  } else if (step.type === ANTIGRAVITY_STEP.reply) {
    // Field 20.3 is the short summary of its thinking the agent's own screen shows as
    // `Thought for 7.1s (…)`, and 20.11 how long it thought; collapsed, like Claude's thinking.
    const thought = text(payload, [20, 3])?.trim();
    if (thought) {
      const seconds = duration(payload, [20, 11]);
      const title = ["Thinking", seconds, line(thought)].filter(Boolean).join(" · ");
      add("group", title, thought, { collapsed: true });
    }
    const reply = text(payload, [20, 1]);
    if (reply?.trim()) add("assistant", reply);
    for (const call of messages(payload, [20, 7])) calls.push(toolName(text(call, [2]) ?? ""));
    if (step.status === CANCELLED) add("status", "Interrupted");
  } else if (step.type === ANTIGRAVITY_STEP.tool) {
    const own = text(payload, [5, 4, 2])?.trim() || undefined;
    const args = toolArguments(payload);
    let view = callView(own, args);
    // A schedule names itself as the terminal's tray does, such as `cron (every 20 minutes)`.
    const label = own === "schedule" ? text(payload, [148, 7]) : null;
    if (label?.trim()) view = { ...view, summary: line(label) };
    // Kept between reads: only as much of the details as a row shows, not a whole large file.
    if (view.detail !== undefined) {
      const cut = transcriptText(view.detail, DETAIL_BYTES);
      if (cut.truncated) view = { ...view, detail: cut.text, truncated: true };
    }
    const final = FINAL.has(step.status);
    // A command sent to the background names its task (field 148); it runs on after the turn.
    const task = taskId(text(payload, [148, 1]));
    // Stopping a task ends it, as its own notice would.
    const stopping =
      own === "manage_task" && STOPS.test(textArgument(args, "Action") ?? "")
        ? taskId(textArgument(args, "TaskId") ?? null)
        : undefined;
    let result: ConversationEntry | undefined;
    const after: ConversationEntry[] = [];
    if (final) {
      const ended = ENDED[step.status];
      const output = ended
        ? (text(payload, [31, 2]) ?? text(payload, [140, 2, 1]) ?? "")
        : (text(payload, [140, 2, 1]) ?? "");
      const code = !ended && own === "run_command" ? exitCode(payload, output) : undefined;
      const exited = code !== undefined && code !== 0;
      const failed = exited || !!ended?.failed;
      const child = !ended && own === "invoke_subagent" ? CHILD.exec(output)?.[1] : undefined;
      // A schedule ends when it is cancelled; it never finishes on its own.
      const cancelled = own === "schedule" && /\bcancell?ed\b/i.test(output);
      if (child)
        // The subagent was created and now works on its own: its reply comes as a notice.
        result = entry(step.idx, 1, "tool-result", "Running in the background", undefined, {
          collapsed: true,
          job: { id: child, state: "started" },
        });
      else
        result = entry(
          step.idx,
          1,
          "tool-result",
          exited ? `Exited with code ${code}` : (ended?.text ?? "Tool result"),
          // A compacted step keeps how it ended but not its output.
          (ended ? output : editOutput(own, args, view, output)) || undefined,
          {
            collapsed: true,
            tail: failed,
            failed,
            ...(task
              ? {
                  job: {
                    id: task,
                    state: failed ? "failed" : ended || cancelled ? "stopped" : "finished",
                  },
                }
              : stopping && !failed && { job: { id: stopping, state: "stopped" as const } }),
          },
        );
      // Killed subagents never reply: each ends here instead.
      if (own === "manage_subagents" && !ended)
        for (const { id, role } of killedSubagents(payload, args))
          after.push(
            entry(
              step.idx,
              2 + after.length,
              "status",
              `${role ? line(role) : "A subagent"} stopped`,
              undefined,
              {
                collapsed: true,
                job: { id, state: "stopped" },
              },
            ),
          );
    } else if (task)
      // Still running, but in the background: the turn goes on without it.
      result = entry(step.idx, 1, "tool-result", "Running in the background", undefined, {
        collapsed: true,
        job: { id: task, state: "started" },
      });
    return {
      kind: "tool",
      idx: step.idx,
      name: own ? (lookup(TOOL_NAMES, own) ?? toolName(own)) : undefined,
      view,
      final,
      result,
      ...(after.length && { after: Object.freeze(after) }),
      ...(stepTime(payload) !== undefined && { at: stepTime(payload) }),
    };
  } else if (step.type === ANTIGRAVITY_STEP.error) {
    const message = (text(payload, [24, 3, 2]) ?? text(payload, [31, 2]))?.trim();
    if (!message) add("status", "Agent reported an error", undefined, { failed: true });
    else {
      const title = line(message);
      add("status", title, title === message ? undefined : message, { failed: true });
    }
  } else if (step.type === ANTIGRAVITY_STEP.notice) {
    const kind = text(payload, [114, 3]) ?? "";
    const title = text(payload, [114, 2, 1])?.trim() || null;
    // What the notice says: a subagent's reply, a schedule's prompt, a cancelled task's reason.
    const body = text(payload, [114, 2, 10, 1]) ?? "";
    const task = kind === "task_notification" ? taskId(text(payload, [114, 4, 3])) : undefined;
    const sender = kind === "agent_message" ? taskId(text(payload, [114, 4, 3])) : undefined;
    // The system tells of a subagent that failed, naming its conversation (114.4.12.4).
    const broken =
      !kind && text(payload, [114, 4, 3])?.trim() === "system" && /^Error\b/.test(title ?? "")
        ? text(payload, [114, 4, 12, 4])?.trim()
        : undefined;
    if (sender) {
      // A subagent's reply: what it said, one tap away, and its call marked as answered.
      const who = title?.replace(/^Message\s+(?:from\s+)?/i, "").trim();
      add("status", who ? `${line(who)} replied` : "A subagent replied", body || undefined, {
        collapsed: true,
        tail: true,
        job: { id: sender, state: "finished" },
      });
    } else if (/^hook_/.test(kind)) {
      // Context a hook added for the model, which the terminal doesn't show.
    } else if (task) {
      // A background command ended: a notice, as the terminal prints it, with its output and
      // exit code one tap away, and the command it started from marked as ended.
      const output = text(payload, [114, 2, 10, 3, 4]) ?? "";
      const code = exitCode(payload, "", [114, 2, 10, 3]);
      const failed = code !== undefined && code !== 0;
      const detail = [(output || body).trimEnd(), code === undefined ? "" : `Exit code ${code}`]
        .filter(Boolean)
        .join("\n\n");
      // How the task ended (114.4.5): 1 when the agent cancelled it.
      const cancelled = numberAt(payload, [114, 4], 5) === 1;
      // A recurring schedule's trigger: the schedule runs on, so it ends nothing.
      const tick = /\bCron trigger #\d+$/.test(title ?? "");
      add("status", title ? line(title) : "A background task finished", detail || undefined, {
        collapsed: true,
        tail: true,
        failed,
        ...(!tick && {
          job: { id: task, state: failed ? "failed" : cancelled ? "stopped" : "finished" },
        }),
      });
    } else if (broken && UUID.test(broken))
      add("status", line(title ?? ""), body || undefined, {
        collapsed: true,
        tail: true,
        failed: true,
        job: { id: broken.toLowerCase(), state: "failed" },
      });
    else
      add(
        "group",
        title ? `Background task · ${line(title)}` : "Background task",
        body || undefined,
        {
          collapsed: true,
        },
      );
  } else add("unsupported", UNKNOWN);
  return done();
}

/**
 * Turns decoded steps into rows. A tool step names its own tool; one that doesn't, from an older
 * version, takes its name from the oldest call announced in a reply and still waiting, as calls
 * run in order.
 */
export function assembleAntigravity(parsed: readonly ParsedStep[]): ConversationEntry[] {
  const entries: ConversationEntry[] = [];
  const calls: string[] = [];
  for (const step of parsed) {
    if (step.kind === "entries") {
      entries.push(...step.entries);
      calls.push(...step.calls);
      continue;
    }
    const announced = step.final ? calls.shift() : calls[0];
    const name = step.name ?? announced ?? "Tool";
    const { summary, suffix, detail, style, truncated } = step.view;
    // The same limits and shortened mark as every other row.
    const text = [name, summary, suffix].filter(Boolean).join(" · ");
    entries.push(
      entry(step.idx, 0, "tool-call", text, detail, {
        collapsed: true,
        style,
        truncated,
        ...(step.at !== undefined && { at: step.at }),
      }),
    );
    if (step.result) entries.push(step.result);
    if (step.after) entries.push(...step.after);
  }
  return entries;
}

export function antigravityEntries(steps: readonly AntigravityStep[]): ConversationEntry[] {
  return assembleAntigravity(steps.map(parseAntigravityStep));
}
