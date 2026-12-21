import { type PromptScreen, promptDialog } from "@shellbell/protocol";
import { readsAgentScreen, screenActivity } from "./agent-busy.js";
import type { AgentState, BackendEvent } from "./backends/types.js";

type AgentStateEvent = Extract<BackendEvent, { type: "agent-state" }>;

export interface ScreenAgentStatesOptions {
  /** Whether a session's terminal reports no agent state of its own (tmux, iTerm2). */
  applies(sessionId: string): boolean;
  /** One bounded read of a session's screen; `null` when it fails or takes too long. */
  read(sessionId: string): Promise<PromptScreen | null>;
  /** Where the states go: on as the terminal's own report, as Herdr's would. */
  deliver(event: AgentStateEvent): void;
  now?: () => number;
  /** The least time between two reads of one session's screen. */
  gapMs?: number;
  /** How long after a read that shows the agent stopped a second read confirms it. */
  confirmMs?: number;
  /** How soon a read that failed, or couldn't say, is tried again while nothing is known. */
  retryMs?: number;
}

interface Tracked {
  /** The agent the terminal last named for the session. */
  agent: string;
  /** The state last delivered; null before the screen said anything. */
  shown: AgentState | null;
  /** One read showed the agent stopped after work; a second, `confirmMs` later, confirms it. */
  ending: boolean;
  reading: boolean;
  again: boolean;
  timer: ReturnType<typeof setTimeout> | null;
  timerAt: number;
  /** Reads tried again while nothing is known. */
  retries: number;
}

const GAP_MS = 1000;
const CONFIRM_MS = 1500;
const RETRY_MS = 5000;
/** A screen that says nothing for this many tries is left to its next change. */
const RETRIES = 6;

/**
 * An agent's state from its own screen, for terminals that report none (tmux and iTerm2), as
 * Herdr reads it for its own panes: Codex and Antigravity at their prompt are idle, with their
 * status or spinner drawn they are working (`screenActivity`). The states go on as the terminal's
 * own report would, so agent hooks, the dialog watch (which turns a stop with a question on screen
 * into waiting) and the event engine treat them as they treat Herdr's.
 *
 * Reads are bounded: one when a session first runs such an agent, then on screen changes at most
 * one per `gapMs`, trailing, so the last frame is always read. A stop after work waits for a
 * second read `confirmMs` later that still shows the agent stopped, so a frame between two steps
 * never ends the turn; a screen that can't say, such as one half drawn, changes nothing. A quiet
 * idle pane is not read again. When the agent leaves the pane its state goes back to unknown.
 */
export class ScreenAgentStates {
  private readonly sessions = new Map<string, Tracked>();
  private readonly now: () => number;
  private readonly gapMs: number;
  private readonly confirmMs: number;
  private readonly retryMs: number;
  private stopped = false;

  constructor(private readonly o: ScreenAgentStatesOptions) {
    this.now = o.now ?? (() => Date.now());
    this.gapMs = o.gapMs ?? GAP_MS;
    this.confirmMs = o.confirmMs ?? CONFIRM_MS;
    this.retryMs = o.retryMs ?? RETRY_MS;
  }

  /** The session list as the terminals show it now, with the agent each session runs. */
  onSessions(list: readonly { id: string; agent?: { kind: string } }[]): void {
    if (this.stopped) return;
    const seen = new Set<string>();
    for (const session of list) {
      if (!this.o.applies(session.id)) continue;
      const kind = session.agent?.kind;
      const tracked = this.sessions.get(session.id);
      if (tracked && tracked.agent === kind) {
        seen.add(session.id);
        continue;
      }
      if (tracked) this.leave(session.id, tracked);
      if (!kind || !readsAgentScreen(kind)) continue;
      seen.add(session.id);
      const s: Tracked = {
        agent: kind,
        shown: null,
        ending: false,
        reading: false,
        again: false,
        timer: null,
        timerAt: 0,
        retries: 0,
      };
      this.sessions.set(session.id, s);
      this.schedule(session.id, s, 0);
    }
    // Gone from the list: the session itself went, which `forget` also says.
    for (const id of [...this.sessions.keys()]) if (!seen.has(id)) this.forget(id);
  }

  onScreenChanged(sessionId: string): void {
    const s = this.sessions.get(sessionId);
    if (this.stopped || !s) return;
    if (s.reading) {
      s.again = true;
      return;
    }
    this.schedule(sessionId, s, this.gapMs);
  }

  forget(sessionId: string): void {
    const s = this.sessions.get(sessionId);
    if (s) this.cancel(s);
    this.sessions.delete(sessionId);
  }

  stop(): void {
    this.stopped = true;
    for (const s of this.sessions.values()) this.cancel(s);
    this.sessions.clear();
  }

  /** The agent left the pane, or another took its place: what was said of it is unknown now. */
  private leave(sessionId: string, s: Tracked): void {
    this.forget(sessionId);
    if (s.shown !== null)
      this.o.deliver({
        type: "agent-state",
        sessionId,
        state: "unknown",
        agent: s.agent,
        at: this.now(),
      });
  }

  private cancel(s: Tracked): void {
    if (s.timer) clearTimeout(s.timer);
    s.timer = null;
    s.reading = false;
    s.again = false;
  }

  /** One read in `ms`; a sooner read replaces a later one pending. */
  private schedule(sessionId: string, s: Tracked, ms: number): void {
    s.again = false;
    const at = this.now() + ms;
    if (s.timer && s.timerAt <= at) return;
    if (s.timer) clearTimeout(s.timer);
    s.timerAt = at;
    s.timer = setTimeout(() => {
      s.timer = null;
      void this.check(sessionId, s);
    }, ms);
    s.timer.unref?.();
  }

  private async check(sessionId: string, s: Tracked): Promise<void> {
    if (this.stopped || this.sessions.get(sessionId) !== s) return;
    s.reading = true;
    let screen: PromptScreen | null;
    try {
      screen = await this.o.read(sessionId);
    } catch {
      screen = null;
    }
    if (this.stopped || this.sessions.get(sessionId) !== s) return;
    s.reading = false;
    // A dialog on screen: the agent stopped to ask, at once, which the dialog watch reads as
    // waiting.
    const dialog = screen !== null && promptDialog(screen) !== null;
    const activity = dialog
      ? "idle"
      : screen
        ? (screenActivity(s.agent, screen) ?? "unknown")
        : "unknown";
    if (activity === "busy") {
      s.ending = false;
      if (s.shown !== "working") this.deliver(sessionId, s, "working");
    } else if (activity === "idle") {
      if (s.shown === null) this.deliver(sessionId, s, "idle");
      else if (s.shown === "working") {
        if (s.ending || dialog) {
          s.ending = false;
          this.deliver(sessionId, s, "done");
        } else {
          s.ending = true;
          if (!s.again) this.schedule(sessionId, s, this.confirmMs);
        }
      }
    } else s.ending = false;
    if (s.again) this.schedule(sessionId, s, this.gapMs);
    // Nothing known yet, as when the agent is still drawing its first screen or a read failed on
    // a quiet pane: try again a few times.
    else if (s.shown === null && !s.timer && s.retries++ < RETRIES)
      this.schedule(sessionId, s, this.retryMs);
  }

  private deliver(sessionId: string, s: Tracked, state: AgentState): void {
    s.shown = state;
    this.o.deliver({ type: "agent-state", sessionId, state, agent: s.agent, at: this.now() });
  }
}
