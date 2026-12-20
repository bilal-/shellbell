import { dialogQuestion, type PromptScreen, promptDialog } from "@shellbell/protocol";
import type { AgentState, BackendEvent } from "./backends/types.js";

type AgentStateEvent = Extract<BackendEvent, { type: "agent-state" }>;

export interface DialogWatchOptions {
  /** One bounded read of a session's screen; `null` when it fails or takes too long. */
  read(sessionId: string): Promise<PromptScreen | null>;
  /** Where agent states go once checked: the event engine and the session list. */
  deliver(event: AgentStateEvent): void;
  now?: () => number;
  /** How long after an agent stops that its screen changes are read. */
  watchMs?: number;
  /** The least time between two reads of one session's screen. */
  gapMs?: number;
}

interface Watched {
  /** The state the terminal last reported. */
  backend: AgentState;
  /** Counts the terminal's reports, so a read that started before a newer one is dropped. */
  seq: number;
  /** The question on screen while this session is shown as waiting because of it. */
  dialog: string | null;
  /** Until when screen changes are read after the agent stopped. */
  watchUntil: number;
  reading: boolean;
  again: boolean;
  timer: ReturnType<typeof setTimeout> | null;
  agent?: string;
}

const WATCH_MS = 10_000;
const GAP_MS = 500;

/**
 * Herdr reports some of Claude Code's dialogs, such as a multi-select AskUserQuestion, as done
 * rather than blocked, so nothing would say the agent waits. This reads the screen at the few
 * moments a dialog can appear or go, and shows a dialog it can answer as the agent waiting.
 *
 * Reads are cheap and bounded: none while an agent works or is reported blocked; one when it
 * reports idle or done (that report waits for the read, so a question rings as a question, not as
 * a finished turn); then, on screen changes only, at most one read per `gapMs` for `watchMs`
 * after it stopped, or for as long as a dialog it found is still shown. A quiet idle pane is
 * never read again.
 */
export class DialogWatch {
  private readonly sessions = new Map<string, Watched>();
  private readonly now: () => number;
  private readonly watchMs: number;
  private readonly gapMs: number;
  private stopped = false;

  constructor(private readonly o: DialogWatchOptions) {
    this.now = o.now ?? (() => Date.now());
    this.watchMs = o.watchMs ?? WATCH_MS;
    this.gapMs = o.gapMs ?? GAP_MS;
  }

  /** Whether the session shows as waiting only because of a dialog on its screen. */
  waiting(sessionId: string): boolean {
    return this.sessions.get(sessionId)?.dialog != null;
  }

  onAgentState(event: AgentStateEvent): void {
    if (this.stopped) return;
    const s = this.get(event.sessionId);
    s.seq++;
    s.backend = event.state;
    if (event.agent !== undefined) s.agent = event.agent;
    this.cancel(s);
    if (event.state !== "idle" && event.state !== "done") {
      s.dialog = null;
      s.watchUntil = 0;
      this.o.deliver(event);
      return;
    }
    s.watchUntil = this.now() + this.watchMs;
    const shown = s.dialog;
    const seq = s.seq;
    s.reading = true;
    void this.check(event.sessionId).then((question) => {
      if (this.stopped || this.sessions.get(event.sessionId) !== s || s.seq !== seq) return;
      s.reading = false;
      // An unread screen proves nothing: what was last read stands (a dialog found before one
      // idle report stays through the next), else the terminal's own report.
      s.dialog = question === undefined ? shown : question;
      this.o.deliver(s.dialog === null ? event : { ...event, state: "blocked" });
      if (s.again) this.schedule(event.sessionId, s);
    });
  }

  onScreenChanged(sessionId: string): void {
    const s = this.sessions.get(sessionId);
    if (this.stopped || !s || (s.backend !== "idle" && s.backend !== "done")) return;
    if (s.dialog === null && this.now() >= s.watchUntil) return;
    if (s.reading) {
      s.again = true;
      return;
    }
    this.schedule(sessionId, s);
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

  private get(sessionId: string): Watched {
    let s = this.sessions.get(sessionId);
    if (!s) {
      s = {
        backend: "unknown",
        seq: 0,
        dialog: null,
        watchUntil: 0,
        reading: false,
        again: false,
        timer: null,
      };
      this.sessions.set(sessionId, s);
    }
    return s;
  }

  private cancel(s: Watched): void {
    if (s.timer) clearTimeout(s.timer);
    s.timer = null;
    s.reading = false;
    s.again = false;
  }

  /** One trailing read per gap, however many redraws land in it. */
  private schedule(sessionId: string, s: Watched): void {
    s.again = false;
    if (s.timer) return;
    s.timer = setTimeout(() => {
      s.timer = null;
      this.recheck(sessionId, s);
    }, this.gapMs);
    s.timer.unref?.();
  }

  private recheck(sessionId: string, s: Watched): void {
    if (this.stopped || this.sessions.get(sessionId) !== s) return;
    const seq = s.seq;
    s.reading = true;
    void this.check(sessionId).then((question) => {
      if (this.stopped || this.sessions.get(sessionId) !== s || s.seq !== seq) return;
      s.reading = false;
      const was = s.dialog;
      // A failed read changes nothing; a later redraw reads again.
      if (question !== undefined) {
        s.dialog = question;
        const state = s.backend;
        const event = (next: AgentState): AgentStateEvent => ({
          type: "agent-state",
          sessionId,
          state: next,
          ...(s.agent !== undefined && { agent: s.agent }),
          at: this.now(),
        });
        if (was === null && question !== null) this.o.deliver(event("blocked"));
        else if (was !== null && question === null) this.o.deliver(event(state));
      }
      if (s.again) this.schedule(sessionId, s);
    });
  }

  /** The answerable dialog's question on screen, `null` for none, `undefined` when unread. */
  private async check(sessionId: string): Promise<string | null | undefined> {
    try {
      const screen = await this.o.read(sessionId);
      if (!screen) return undefined;
      const dialog = promptDialog(screen);
      return dialog ? dialogQuestion(dialog) : null;
    } catch {
      return undefined;
    }
  }
}
