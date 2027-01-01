import {
  addCall,
  addResult,
  argumentsPreview,
  blocks,
  type Entries,
  key,
  object,
  preview,
  type TranscriptRecord,
  transcriptSessionId,
} from "./transcript-entries.js";
import type { TranscriptLine } from "./transcript-jsonl.js";

/** Gemini CLI's session lines as records. */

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
export function gemini(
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
