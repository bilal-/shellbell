import { type PromptScreen, promptDialog } from "@shellbell/protocol";
import type { AgentState, BackendEvent } from "./backends/types.js";

type AgentStateEvent = Extract<BackendEvent, { type: "agent-state" }>;

export interface ScreenQuestionsOptions {
  /** Whether a session's terminal reports no agent state of its own (tmux, iTerm2). */
  applies(sessionId: string): boolean;
  /** Whether the agent's hooks speak for the session now: its screen is then not read at all. */
  defers(sessionId: string): boolean;
  /** One bounded read of a session's screen; `null` when it fails or takes too long. */
  read(sessionId: string): Promise<PromptScreen | null>;
  deliver(event: AgentStateEvent): void;
  now?: () => number;
  /** The least time between two reads of one session's screen. */
  gapMs?: number;
  /** How long a question must have been gone for the next one to ring as new. */
  goneMs?: number;
  /** How soon a failed read is tried again. */
  retryMs?: number;
}

interface Tracked {
  /** The state last said for the session; null before any, or while its hooks speak. */
  said: Extract<AgentState, "blocked" | "unknown"> | null;
  /** Since when its screen has been read with no question on it; null before that, or with one. */
  clearSince: number | null;
  reading: boolean;
  again: boolean;
  timer: ReturnType<typeof setTimeout> | null;
  timerAt: number;
  retries: number;
}

const GAP_MS = 1000;
const GONE_MS = 1500;
const RETRY_MS = 5000;
const RETRIES = 6;

/**
 * Whether Claude Code waits for an answer, from its screen, on a terminal that reports no agent
 * state (tmux and iTerm2) while its hooks say nothing, as before they are set up. Only a whole
 * dialog on screen counts, and only waiting is ever said: whether Claude works or has finished
 * stays unknown, as a wrong guess would ring for a turn that hasn't ended.
 *
 * A screen is read once when Claude is first seen, then on its changes, at most once per `gapMs`,
 * trailing, so the last frame is always read.
 */
export class ScreenQuestions {
  private readonly sessions = new Map<string, Tracked>();
  /** Sessions whose terminal reports the agent's state itself after all: its word stands. */
  private readonly reported = new Set<string>();
  private readonly now: () => number;
  private readonly gapMs: number;
  private readonly goneMs: number;
  private readonly retryMs: number;

  constructor(private readonly o: ScreenQuestionsOptions) {
    this.now = o.now ?? (() => Date.now());
    this.gapMs = o.gapMs ?? GAP_MS;
    this.goneMs = o.goneMs ?? GONE_MS;
    this.retryMs = o.retryMs ?? RETRY_MS;
  }

  /** The session list as the terminals show it now, with the agent each session runs. */
  onSessions(list: readonly { id: string; agent?: { kind: string } }[]): void {
    const running = new Set(
      list.filter((s) => s.agent?.kind === "claude" && this.o.applies(s.id)).map((s) => s.id),
    );
    const listed = new Set(list.map((s) => s.id));
    for (const [id, s] of [...this.sessions]) {
      if (running.has(id)) continue;
      this.forget(id);
      // Claude left the pane with its question unanswered: nothing waits there now.
      if (listed.has(id) && s.said === "blocked") this.deliver(id, "unknown");
    }
    for (const id of running) {
      if (this.sessions.has(id)) continue;
      this.sessions.set(id, {
        said: null,
        clearSince: null,
        reading: false,
        again: false,
        timer: null,
        timerAt: 0,
        retries: 0,
      });
      this.schedule(id, 0);
    }
  }

  onScreenChanged(sessionId: string): void {
    const s = this.sessions.get(sessionId);
    if (!s) return;
    s.retries = 0;
    this.schedule(sessionId, this.gapMs);
  }

  /** The hooks began to speak for the session, or fell silent, when the screen is read again. */
  onHookState(sessionId: string, state: AgentState): void {
    const s = this.sessions.get(sessionId);
    if (!s) return;
    s.said = null;
    s.clearSince = null;
    if (state === "unknown") this.schedule(sessionId, 0);
  }

  /** The terminal said the agent's state itself, or that it no longer knows it. */
  onTerminalState(sessionId: string, state: AgentState): void {
    // Kept for a session not seen yet too: the report can come before the list that names it.
    if (state === "unknown") this.reported.delete(sessionId);
    else this.reported.add(sessionId);
    this.onHookState(sessionId, state);
  }

  forget(sessionId: string): void {
    const s = this.sessions.get(sessionId);
    if (s?.timer) clearTimeout(s.timer);
    this.sessions.delete(sessionId);
    this.reported.delete(sessionId);
  }

  stop(): void {
    for (const id of [...this.sessions.keys()]) this.forget(id);
  }

  /** Whether the terminal or the hooks speak for the session, so its screen says nothing. */
  private silent(sessionId: string): boolean {
    return this.reported.has(sessionId) || this.o.defers(sessionId);
  }

  private schedule(sessionId: string, ms: number): void {
    const s = this.sessions.get(sessionId);
    if (!s || this.silent(sessionId)) return;
    if (s.reading) {
      s.again = true;
      return;
    }
    // A sooner read replaces a later one pending, such as the retry of a failed one.
    const at = this.now() + ms;
    if (s.timer && s.timerAt <= at) return;
    if (s.timer) clearTimeout(s.timer);
    s.timerAt = at;
    s.timer = setTimeout(() => {
      s.timer = null;
      if (this.silent(sessionId)) return;
      void this.check(sessionId, s);
    }, ms);
    s.timer.unref?.();
  }

  private async check(sessionId: string, s: Tracked): Promise<void> {
    s.reading = true;
    const screen = await this.o.read(sessionId).catch(() => null);
    s.reading = false;
    // The terminal or the hooks may have spoken, or Claude left, while the screen was read.
    if (this.sessions.get(sessionId) !== s || this.silent(sessionId)) return;
    if (!screen) {
      if (s.again || s.retries++ < RETRIES) this.schedule(sessionId, this.retryMs);
      s.again = false;
      return;
    }
    const now = this.now();
    if (promptDialog(screen)) {
      // One that comes back at once is the same question redrawn, or one asked of somebody who
      // is answering right now.
      const renew = s.clearSince !== null && now - s.clearSince >= this.goneMs;
      s.clearSince = null;
      if (s.said !== "blocked") {
        s.said = "blocked";
        this.deliver(sessionId, "blocked", renew);
      }
    } else {
      s.clearSince ??= now;
      if (s.said !== "unknown") {
        s.said = "unknown";
        this.deliver(sessionId, "unknown");
      }
    }
    if (s.again) {
      s.again = false;
      this.schedule(sessionId, this.gapMs);
    }
  }

  private deliver(sessionId: string, state: AgentState, renew = false): void {
    this.o.deliver({
      type: "agent-state",
      sessionId,
      state,
      agent: "claude",
      ...(renew && { renew: true as const }),
      at: this.now(),
    });
  }
}
