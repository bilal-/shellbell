import { createHash } from "node:crypto";
import { CONVERSATION_LIMITS } from "@shellbell/protocol";
import { titlePath } from "./path-title.js";
import {
  addCall,
  addQuestions,
  addResult,
  agentQuestions,
  argumentsPreview,
  blocks,
  CLAUDE_QUEUE_OPERATIONS,
  type ConversationEntry,
  count,
  duration,
  type Entries,
  key,
  lookup,
  MAX_BLOCKS,
  object,
  preview,
  recordTime,
  resultText,
  str,
  type TranscriptNode,
  type TranscriptQueueOperation,
  type TranscriptRecord,
  type TranscriptToolLink,
  toolName,
  transcriptSessionId,
} from "./transcript-entries.js";
import type { TranscriptLine } from "./transcript-jsonl.js";
import { TRANSCRIPT_OMITTED } from "./transcript-outline.js";

/** Claude Code's transcript lines as records. */

export const CLAUDE_BOOKKEEPING: ReadonlySet<string> = new Set([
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

export function claude(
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
