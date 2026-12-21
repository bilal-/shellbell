import { dialogQuestion, type PromptScreen, promptDialog } from "@shellbell/protocol";
import { agentBusy } from "./agent-busy.js";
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
  /** How long an open question call in the transcript keeps screen changes read. */
  armMs?: number;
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
  /**
   * The agent's own screen showed it still at work, such as Antigravity's running subagents,
   * when the screen was last read while its terminal reported it stopped: shown as working.
   */
  busy: boolean;
  /** Until when screen changes are read after the agent stopped. */
  watchUntil: number;
  /**
   * Until when screen changes are read because the transcript shows a question call still
   * waiting; 0 when none. Bounded, as a killed agent may never write the answer.
   */
  armedUntil: number;
  /** The id of the question call the transcript shows open, or null. */
  call: string | null;
  /** The open call when `asked` was shown, so a new call is a new question even on one screen. */
  askedCall: string | null;
  /**
   * The question last shown as waiting, kept after it goes until the agent works again; `""` for
   * one the terminal reported blocked itself.
   */
  asked: string | null;
  /** The transcript grew while no dialog was shown since `asked` was shown: a new turn. */
  turned: boolean;
  /** The transcript closed `askedCall` since `asked` was shown: that question was answered. */
  answered: boolean;
  reading: boolean;
  again: boolean;
  timer: ReturnType<typeof setTimeout> | null;
  agent?: string;
}

const WATCH_MS = 10_000;
const ARM_MS = 15 * 60_000;
const GAP_MS = 500;

/**
 * Herdr reports some of Claude Code's dialogs, such as a multi-select AskUserQuestion, as done
 * rather than blocked, so nothing would say the agent waits. This reads the screen at the few
 * moments a dialog can appear or go, and shows a dialog it can answer as the agent waiting.
 *
 * Reads are cheap and bounded: none while an agent works or is reported blocked; one when it
 * reports idle or done (that report waits for the read, so a question rings as a question, not as
 * a finished turn); then, on screen changes only, at most one read per `gapMs` for `watchMs`
 * after it stopped or after its transcript last grew, while its transcript shows a question still
 * waiting for an answer, or for as long as a dialog it found is still shown. A quiet idle pane is
 * never read again. Herdr can stay `done` through a whole new turn, so the transcript is what
 * says a question may be coming; only a dialog on screen makes the agent waiting.
 *
 * The same reads keep an agent working whose own screen shows work still going on while its
 * terminal reports it stopped (`agentBusy`: Antigravity's running subagents): its screen changes
 * are read until that work ends, and only then does the stop reach the session's state.
 */
export class DialogWatch {
  private readonly sessions = new Map<string, Watched>();
  private readonly now: () => number;
  private readonly watchMs: number;
  private readonly armMs: number;
  private readonly gapMs: number;
  private stopped = false;

  constructor(private readonly o: DialogWatchOptions) {
    this.now = o.now ?? (() => Date.now());
    this.watchMs = o.watchMs ?? WATCH_MS;
    this.armMs = o.armMs ?? ARM_MS;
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
    if ((event.state !== "idle" && event.state !== "done") || event.finished) {
      s.dialog = null;
      s.busy = false;
      s.watchUntil = 0;
      s.armedUntil = 0;
      s.call = null;
      s.askedCall = null;
      // A question the terminal itself reports rang too: a later dialog in a new turn is another.
      s.asked = event.state === "blocked" ? "" : null;
      s.turned = false;
      s.answered = false;
      this.o.deliver(event);
      return;
    }
    s.watchUntil = this.now() + this.watchMs;
    const shown = s.dialog;
    const seq = s.seq;
    s.reading = true;
    void this.check(event.sessionId, s.agent).then((read) => {
      if (this.stopped || this.sessions.get(event.sessionId) !== s || s.seq !== seq) return;
      s.reading = false;
      // An unread screen proves nothing: what was last read stands (a dialog found before one
      // idle report stays through the next, so does work seen going on), else the terminal's own
      // report.
      if (read) {
        s.dialog = read.question;
        s.busy = read.busy;
      } else s.dialog = shown;
      this.o.deliver(
        s.dialog !== null
          ? this.blocked(s, event)
          : s.busy
            ? { ...event, state: "working" }
            : event,
      );
      if (s.again) this.schedule(event.sessionId, s);
    });
  }

  onScreenChanged(sessionId: string): void {
    const s = this.sessions.get(sessionId);
    if (this.stopped || !s || (s.backend !== "idle" && s.backend !== "done")) return;
    const now = this.now();
    // Work shown going on is read until it ends, however long: its end is the idle to report.
    if (s.dialog === null && !s.busy && now >= s.armedUntil && now >= s.watchUntil) return;
    this.read(sessionId, s);
  }

  /**
   * The agent's transcript grew while its terminal reports it stopped, such as a new prompt
   * Herdr never reported as work: its screen changes are read again for the next `watchMs`.
   */
  onTranscriptActivity(sessionId: string): void {
    const s = this.sessions.get(sessionId);
    if (this.stopped || !s || (s.backend !== "idle" && s.backend !== "done")) return;
    // A dialog drawn before the growth was seen redraws no more: read once now too.
    s.watchUntil = Math.max(s.watchUntil, this.now() + this.watchMs);
    if (s.dialog === null && s.asked !== null) s.turned = true;
    this.read(sessionId, s);
  }

  /**
   * Whether the agent's transcript shows a question tool call still waiting for its answer. While
   * it does, screen changes are read whenever the terminal reports the agent stopped; arming
   * reads once now too, as the dialog may have been drawn before the transcript was read.
   */
  onTranscriptQuestion(sessionId: string, call: string | null): void {
    const s = this.sessions.get(sessionId);
    if (this.stopped || !s) return;
    if (s.askedCall !== null && call !== s.askedCall) s.answered = true;
    s.call = call;
    s.armedUntil = call === null ? 0 : this.now() + this.armMs;
    // The call behind a dialog already shown, read only now: that dialog's own.
    if (call !== null && s.dialog !== null && s.askedCall === null) s.askedCall = call;
    if (call !== null && (s.backend === "idle" || s.backend === "done")) this.read(sessionId, s);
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

  /**
   * Whether the dialog now shown is a new question to ring again: Herdr may never have reported
   * its turn as work. While the transcript names the open question call, only a new call is a
   * new question, even with the same words, such as a second plan: tabs and glitches of one
   * AskUserQuestion stay one. Otherwise the last call having been answered, or any transcript
   * growth with no dialog shown in between and a different question, marks a new one.
   */
  private renews(s: Watched): boolean {
    if (s.asked === null) return false;
    if (s.call !== null && s.askedCall !== null) return s.call !== s.askedCall;
    return s.answered || (s.asked !== s.dialog && s.turned);
  }

  /** `event` as waiting on the dialog now shown, which becomes the question last asked. */
  private blocked(s: Watched, event: AgentStateEvent): AgentStateEvent {
    const renew = this.renews(s);
    s.asked = s.dialog;
    s.askedCall = s.call;
    s.turned = false;
    s.answered = false;
    return { ...event, state: "blocked", ...(renew && { renew: true as const }) };
  }

  /** One read soon: after the one in flight, or at the next free gap. */
  private read(sessionId: string, s: Watched): void {
    if (s.reading) {
      s.again = true;
      return;
    }
    this.schedule(sessionId, s);
  }

  private get(sessionId: string): Watched {
    let s = this.sessions.get(sessionId);
    if (!s) {
      s = {
        backend: "unknown",
        seq: 0,
        dialog: null,
        busy: false,
        watchUntil: 0,
        armedUntil: 0,
        call: null,
        askedCall: null,
        asked: null,
        turned: false,
        answered: false,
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
    void this.check(sessionId, s.agent).then((read) => {
      if (this.stopped || this.sessions.get(sessionId) !== s || s.seq !== seq) return;
      s.reading = false;
      const was = s.dialog;
      const busy = s.busy;
      // A failed read changes nothing; a later redraw reads again.
      if (read) {
        const question = read.question;
        s.dialog = question;
        s.busy = read.busy;
        const state = s.backend;
        const event = (next: AgentState): AgentStateEvent => ({
          type: "agent-state",
          sessionId,
          state: next,
          ...(s.agent !== undefined && { agent: s.agent }),
          at: this.now(),
        });
        if (was === null && question !== null) this.o.deliver(this.blocked(s, event(state)));
        else if (
          was !== null &&
          question !== null &&
          (question !== was ||
            (s.asked !== question && s.call !== null && s.call !== s.askedCall)) &&
          this.renews(s)
        )
          // One dialog replaced by another between two reads, or one not yet rung whose call the
          // transcript showed only now: a new question rings. Until then the question last rung
          // stays the one asked, so a call read later still tells this one apart from it.
          this.o.deliver(this.blocked(s, event(state)));
        else if (question === null && (was !== null || busy !== s.busy))
          // The dialog went, or work shown going on ended or began again.
          this.o.deliver(event(s.busy ? "working" : state));
      }
      if (s.again) this.schedule(sessionId, s);
    });
  }

  /**
   * The answerable dialog's question on screen, `null` for none, and whether the agent's screen
   * shows it still at work; `undefined` when unread.
   */
  private async check(
    sessionId: string,
    agent: string | undefined,
  ): Promise<{ question: string | null; busy: boolean } | undefined> {
    try {
      const screen = await this.o.read(sessionId);
      if (!screen) return undefined;
      const dialog = promptDialog(screen);
      return {
        question: dialog ? dialogQuestion(dialog) : null,
        busy: !dialog && agentBusy(agent, screen),
      };
    } catch {
      return undefined;
    }
  }
}
