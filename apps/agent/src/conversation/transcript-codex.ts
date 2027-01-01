import { titlePath } from "./path-title.js";
import {
  type ArgumentsPreview,
  addCall,
  addQuestions,
  addResult,
  agentQuestions,
  argumentsPreview,
  blocks,
  duration,
  type Entries,
  key,
  lookup,
  MAX_BLOCKS,
  object,
  preview,
  RESULT_BYTES,
  recordTime,
  resultText,
  str,
  TRANSCRIPT_DETAIL_BYTES,
  TRANSCRIPT_TEXT_BYTES,
  type TranscriptRecord,
  toolName,
  transcriptSessionId,
  transcriptTail,
  transcriptText,
} from "./transcript-entries.js";
import type { TranscriptLine } from "./transcript-jsonl.js";
import { TRANSCRIPT_CUT, TRANSCRIPT_OMITTED } from "./transcript-outline.js";

/** Codex's rollout lines as records. */

export const CODEX_IGNORED_EVENTS: ReadonlySet<string> = new Set([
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
export const CODEX_IGNORED_ITEMS: ReadonlySet<string> = new Set([
  "reasoning",
  "additional_tools",
  "configuration_update",
  "compaction",
  "context_compaction",
]);
/** Turn starts show nothing: the activity bar says the agent is working. */
export const CODEX_TURN_STARTS: ReadonlySet<string> = new Set(["task_started", "turn_started"]);
export const CODEX_TURN_ENDS: ReadonlySet<string> = new Set(["task_complete", "turn_complete"]);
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
    if (type === "add" || type === "delete") {
      verb = type === "add" ? "Add" : "Delete";
      diff = content === TRANSCRIPT_OMITTED ? content : asDiff(content, type === "add" ? "+" : "-");
    }
    // From a line too large to buffer, only part of a long change is here: no count is right.
    const partly =
      entries.outlined &&
      [content, diff].some((text) => text === TRANSCRIPT_OMITTED || text.includes(TRANSCRIPT_CUT));
    const { added, removed } = partly ? { added: 0, removed: 0 } : diffCounts(diff);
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

export function codex(
  line: Extract<TranscriptLine, { kind: "record" }>,
  entries: Entries,
): Omit<TranscriptRecord, "start" | "end" | "entries"> {
  const value = line.value;
  const payload = object(value.payload);
  const metadata = object(value.metadata);
  entries.at = recordTime(value) ?? undefined;
  if (value.type === "session_meta") {
    const known =
      !!payload &&
      (payload.history_mode === undefined ||
        payload.history_mode === "legacy" ||
        payload.history_mode === "paginated") &&
      payload.subagent_history_start_ordinal == null;
    // Without a history base, a paginated file holds its whole conversation, like legacy.
    const inherits = known && payload.history_base != null;
    return {
      kind: "session",
      session: transcriptSessionId(payload?.id),
      supported: known && !inherits,
      ...(inherits && { inherits }),
    };
  }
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
function titleOf(path: string | undefined, cwd: string | undefined): string | undefined {
  return path === undefined ? undefined : titlePath(path, cwd);
}
