import { constants, type FSWatcher, watch } from "node:fs";
import { open } from "node:fs/promises";
import type { BackendEvent } from "../backends/types.js";
import { agentKind } from "../session-naming.js";
import type { ConversationReference } from "./reference.js";
import { createTranscriptIdentityProbe } from "./transcript-binding.js";
import type { TranscriptLocator } from "./transcript-locator.js";

type AgentStateEvent = Extract<BackendEvent, { type: "agent-state" }>;
type QuestionAgent = "claude" | "codex";

/** The end of a transcript read for its newest turn; a question call is among its last records. */
export const QUESTION_TAIL_BYTES = 64 * 1024;
/** One read per burst of appends. */
const QUESTION_GAP_MS = 250;
const LOCATE_MS = 5000;
const LOCATE_RETRY_MS = 1000;
const LOCATE_TRIES = 3;
/** Claude Code's tools that wait on a dialog for the owner's answer. */
const CLAUDE_QUESTIONS: ReadonlySet<string> = new Set(["AskUserQuestion", "ExitPlanMode"]);
/** Codex's question tool that waits on its menu; `request_user_input_async` waits for nothing. */
const CODEX_QUESTIONS: ReadonlySet<string> = new Set(["request_user_input"]);
const CODEX_TURN_ENDS: ReadonlySet<string> = new Set([
  "task_complete",
  "turn_complete",
  "turn_aborted",
  "user_message",
]);

const object = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;

/**
 * The id of the question tool call the newest turn still waits on, from the end of a transcript:
 * Claude Code's AskUserQuestion or ExitPlanMode `tool_use` with no `tool_result` yet, or Codex's
 * `request_user_input` with no output. A later prompt, an interruption or the turn's end closes
 * it. The first line is skipped as possibly cut, and the last unless it is whole.
 */
export function openQuestion(tail: string, agent: QuestionAgent, whole = false): string | null {
  const lines = tail.split("\n");
  if (!whole) lines.shift();
  // The last element is what follows the final newline: a record still being written.
  lines.pop();
  let open: string | null = null;
  for (const line of lines) {
    if (!line) continue;
    let record: Record<string, unknown> | null;
    try {
      record = object(JSON.parse(line));
    } catch {
      continue;
    }
    if (!record) continue;
    open = agent === "claude" ? claudeStep(record, open) : codexStep(record, open);
  }
  return open;
}

function claudeStep(record: Record<string, unknown>, open: string | null): string | null {
  if (record.isSidechain === true) return open;
  const role = record.type;
  if (role !== "assistant" && role !== "user") return open;
  const content = object(record.message)?.content;
  if (role === "user" && record.isMeta === true) return open;
  if (typeof content === "string") return role === "user" ? null : open;
  if (!Array.isArray(content)) return open;
  for (const item of content) {
    const block = object(item);
    if (!block) continue;
    if (role === "assistant" && block.type === "tool_use") {
      if (typeof block.name === "string" && CLAUDE_QUESTIONS.has(block.name))
        open = typeof block.id === "string" && block.id ? block.id : null;
    } else if (role === "user") {
      if (block.type === "tool_result") {
        if (block.tool_use_id === open) open = null;
      } else if (block.type === "text") open = null;
    }
  }
  return open;
}

function codexStep(record: Record<string, unknown>, open: string | null): string | null {
  const payload = object(record.payload);
  if (!payload) return open;
  if (record.type === "event_msg")
    return typeof payload.type === "string" && CODEX_TURN_ENDS.has(payload.type) ? null : open;
  if (record.type !== "response_item") return open;
  if (payload.type === "function_call" || payload.type === "custom_tool_call") {
    if (typeof payload.name === "string" && CODEX_QUESTIONS.has(payload.name))
      return typeof payload.call_id === "string" && payload.call_id ? payload.call_id : null;
    return open;
  }
  if (payload.type === "function_call_output" || payload.type === "custom_tool_call_output")
    return payload.call_id === open ? null : open;
  if (payload.type === "message" && payload.role === "user") return null;
  return open;
}

export interface QuestionWatchOptions {
  /** The owner's conversation setting: transcripts are read only while it is on. */
  enabled(): boolean;
  /** Fresh native proof of the conversation a session runs. */
  reference(sessionId: string, signal: AbortSignal): Promise<ConversationReference | null>;
  /** The shared locator, with its one-scan admission. */
  locator: Pick<TranscriptLocator, "locate">;
  /** The transcript grew. */
  activity(sessionId: string): void;
  /** The question tool call the newest turn waits on, or null; said again for each new call. */
  question(sessionId: string, call: string | null): void;
  tailBytes?: number;
  gapMs?: number;
}

interface Tracked {
  agent?: string;
  /** Watched now: the terminal reports the agent stopped. */
  active: boolean;
  /** Bumped by every change that makes earlier async work stale. */
  epoch: number;
  path: string | null;
  /** The transcript's format, from the conversation found. */
  kind: QuestionAgent;
  /** The found path may name an older conversation. */
  stale: boolean;
  locating: boolean;
  /** The conversation changed during a lookup: look again once it ends. */
  relocate: boolean;
  tries: number;
  watcher: FSWatcher | null;
  timer: ReturnType<typeof setTimeout> | null;
  reading: boolean;
  again: boolean;
  /** The transcript's size at the last read; -1 before the first since the watch began. */
  size: number;
  open: string | null;
}

/**
 * Watches the transcript of each Claude Code or Codex session its terminal reports stopped, so
 * the dialog watch knows when a question may be on screen even though the terminal never said the
 * agent worked. Event-driven: one file watch per stopped agent session, and on each burst of
 * appends one read of the transcript's last `tailBytes`. The transcript is located once and again
 * only after the session's conversation changes. Nothing read leaves the computer, and nothing
 * here makes an agent waiting: only a dialog the screen shows does.
 */
export class QuestionWatch {
  private readonly sessions = new Map<string, Tracked>();
  private readonly tailBytes: number;
  private readonly gapMs: number;
  /** Sessions whose transcript is to be located, one lookup at a time. */
  private readonly queue: string[] = [];
  private locating = false;
  private stopped = false;

  constructor(private readonly o: QuestionWatchOptions) {
    this.tailBytes = o.tailBytes ?? QUESTION_TAIL_BYTES;
    this.gapMs = o.gapMs ?? QUESTION_GAP_MS;
  }

  onAgentState(event: AgentStateEvent): void {
    if (this.stopped) return;
    let s = this.sessions.get(event.sessionId);
    if (!s) {
      s = {
        active: false,
        epoch: 0,
        path: null,
        kind: "claude",
        stale: false,
        locating: false,
        relocate: false,
        tries: 0,
        watcher: null,
        timer: null,
        reading: false,
        again: false,
        size: -1,
        open: null,
      };
      this.sessions.set(event.sessionId, s);
    }
    if (event.agent !== undefined) s.agent = agentKind(event.agent);
    const want =
      (event.state === "idle" || event.state === "done") &&
      (s.agent === "claude" || s.agent === "codex") &&
      this.enabled();
    if (want === s.active) return;
    if (want) this.start(event.sessionId, s);
    else this.pause(event.sessionId, s);
  }

  /** The session's conversation may have changed, such as after /resume: locate it again. */
  onConversationChanged(sessionId: string): void {
    const s = this.sessions.get(sessionId);
    if (this.stopped || !s) return;
    s.stale = true;
    if (!s.active) return;
    // Herdr says this of every pane when any tab opens: keep watching the found file meanwhile.
    s.tries = 0;
    if (s.locating) s.relocate = true;
    else this.locate(sessionId, s);
  }

  /** The conversation setting changed: off stops every watch until the agent stops again. */
  onEnabledChanged(): void {
    if (this.stopped || this.enabled()) return;
    for (const [id, s] of this.sessions) {
      if (s.active) this.pause(id, s);
      s.path = null;
    }
  }

  forget(sessionId: string): void {
    const s = this.sessions.get(sessionId);
    if (!s) return;
    this.detach(sessionId, s);
    s.epoch++;
    this.sessions.delete(sessionId);
  }

  stop(): void {
    this.stopped = true;
    for (const [id, s] of this.sessions) {
      this.detach(id, s);
      s.epoch++;
    }
    this.sessions.clear();
    this.queue.length = 0;
  }

  private enabled(): boolean {
    try {
      return this.o.enabled();
    } catch {
      return false;
    }
  }

  private start(sessionId: string, s: Tracked): void {
    s.active = true;
    s.epoch++;
    s.tries = 0;
    if (s.path && !s.stale) this.attach(sessionId, s);
    else this.locate(sessionId, s);
  }

  private pause(sessionId: string, s: Tracked): void {
    s.active = false;
    s.epoch++;
    this.detach(sessionId, s);
  }

  private detach(sessionId: string, s: Tracked): void {
    s.watcher?.close();
    s.watcher = null;
    if (s.timer) clearTimeout(s.timer);
    s.timer = null;
    s.reading = false;
    s.again = false;
    s.size = -1;
    if (s.open !== null) {
      s.open = null;
      this.o.question(sessionId, null);
    }
  }

  private locate(sessionId: string, s: Tracked): void {
    if (s.locating) return;
    s.locating = true;
    this.queue.push(sessionId);
    this.pump();
  }

  /** One transcript lookup at a time, as the locator admits one scan. */
  private pump(): void {
    if (this.locating || this.stopped) return;
    const sessionId = this.queue.shift();
    if (sessionId === undefined) return;
    const s = this.sessions.get(sessionId);
    if (!s?.active) {
      if (s) s.locating = false;
      this.pump();
      return;
    }
    this.locating = true;
    const epoch = s.epoch;
    void this.find(sessionId).then((found) => {
      this.locating = false;
      s.locating = false;
      if (!this.stopped && this.sessions.get(sessionId) === s && s.active) {
        if (s.epoch !== epoch || s.relocate) {
          // Stopped and started again, or the conversation changed, during the lookup.
          s.relocate = false;
          this.locate(sessionId, s);
        } else if (found) {
          s.stale = false;
          if (found.path !== s.path || !s.watcher) {
            // A read of the old file still in flight must not count.
            s.epoch++;
            this.detach(sessionId, s);
            s.path = found.path;
            s.kind = found.kind;
            this.attach(sessionId, s);
          }
        } else if (++s.tries < LOCATE_TRIES) {
          const retry = setTimeout(() => {
            if (this.sessions.get(sessionId) === s && s.active && s.epoch === epoch)
              this.locate(sessionId, s);
          }, LOCATE_RETRY_MS);
          retry.unref?.();
        }
      }
      this.pump();
    });
  }

  private async find(sessionId: string): Promise<{ path: string; kind: QuestionAgent } | null> {
    const controller = new AbortController();
    const deadline = setTimeout(() => controller.abort(), LOCATE_MS);
    deadline.unref?.();
    try {
      const prove = createTranscriptIdentityProbe({
        enabled: () => !this.stopped && this.enabled(),
        reference: (signal) => this.o.reference(sessionId, signal),
        locator: this.o.locator,
      });
      const identity = await prove(controller.signal);
      if (!identity || (identity.agent !== "claude" && identity.agent !== "codex")) return null;
      // A job moved to the background is not the dialog this terminal shows.
      if (identity.reference?.background) return null;
      return identity.path.endsWith(".jsonl")
        ? { path: identity.path, kind: identity.agent }
        : null;
    } catch {
      return null;
    } finally {
      clearTimeout(deadline);
    }
  }

  private attach(sessionId: string, s: Tracked): void {
    const path = s.path;
    if (!path) return;
    try {
      s.watcher = watch(path, { persistent: false }, () => this.schedule(sessionId, s));
      s.watcher.on("error", () => {
        s.watcher?.close();
        s.watcher = null;
        // Renamed or removed: find it again now.
        s.stale = true;
        if (s.active) this.locate(sessionId, s);
      });
    } catch {
      // Gone since it was found, such as moved while the agent worked: find it again now, a
      // bounded number of times, as a lookup may name the same missing file again.
      s.stale = true;
      if (s.active && ++s.tries < LOCATE_TRIES) this.locate(sessionId, s);
      return;
    }
    this.read(sessionId, s);
  }

  private schedule(sessionId: string, s: Tracked): void {
    if (s.reading) {
      s.again = true;
      return;
    }
    if (s.timer) return;
    s.timer = setTimeout(() => {
      s.timer = null;
      this.read(sessionId, s);
    }, this.gapMs);
    s.timer.unref?.();
  }

  private read(sessionId: string, s: Tracked): void {
    const path = s.path;
    if (!path || !s.active) return;
    const epoch = s.epoch;
    s.reading = true;
    s.again = false;
    void this.tail(path).then((read) => {
      if (this.stopped || this.sessions.get(sessionId) !== s || s.epoch !== epoch) return;
      s.reading = false;
      if (read) {
        const grew = s.size >= 0 && read.size !== s.size;
        s.size = read.size;
        if (grew) this.o.activity(sessionId);
        const open = openQuestion(read.text, s.kind, read.whole);
        if (open !== s.open) {
          s.open = open;
          this.o.question(sessionId, open);
        }
      }
      if (s.again) this.schedule(sessionId, s);
    });
  }

  /** The file's last bytes, opened without following links; `null` when it can't be read. */
  private async tail(path: string): Promise<{ text: string; size: number; whole: boolean } | null> {
    let file: Awaited<ReturnType<typeof open>> | null = null;
    try {
      file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const stat = await file.stat();
      if (!stat.isFile()) return null;
      const size = stat.size;
      const length = Math.min(size, this.tailBytes);
      const buffer = Buffer.alloc(length);
      const { bytesRead } = await file.read(buffer, 0, length, size - length);
      return {
        text: buffer.subarray(0, bytesRead).toString("utf8"),
        size,
        whole: length === size,
      };
    } catch {
      return null;
    } finally {
      await file?.close().catch(() => {});
    }
  }
}
