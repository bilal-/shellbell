import { dialogQuestion, type PromptScreen, promptDialog } from "@shellbell/protocol";
import { agentActivity } from "./agent-busy.js";
import type { AgentState, BackendEvent } from "./backends/types.js";
import { SUSPEND_GAP_MS } from "./events.js";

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
  /** How often a screen showing work going on is read while its terminal reports it stopped. */
  busyPollMs?: number;
  /** How long a screen showing work, unchanged, still counts as work. */
  busyStaleMs?: number;
  /**
   * What the agent's own hooks say of its work, ahead of the screen's signs of it: `true` still
   * at work, `false` finished, `null` or absent when they can't say (`AgyHookStates.busy`).
   */
  hookBusy?(sessionId: string): boolean | null;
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
  /** The screen's text when last read, to tell work going on from a frozen tray. */
  shown: string;
  /** When the screen last showed work going on that had changed since the read before. */
  workAt: number;
  /** One read found the work ended; a second, `gapMs` later, confirms it before the stop. */
  ending: boolean;
  /** When the timer pending in `timer` fires. */
  timerAt: number;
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
  /** The stop last reported ends the turn quietly, such as one the owner cancelled: no ring. */
  quiet: boolean;
  reading: boolean;
  again: boolean;
  timer: ReturnType<typeof setTimeout> | null;
  agent?: string;
}

const WATCH_MS = 10_000;
const ARM_MS = 15 * 60_000;
const GAP_MS = 500;
const BUSY_POLL_MS = 5_000;
const BUSY_STALE_MS = 3 * 60_000;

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
 * are read until that work ends, and only then does the stop reach the session's state. A quiet
 * pane sends no redraws, so while that work shows the screen is also read every `busyPollMs`,
 * which retries a read that failed. The stop then waits for evidence it is real: a frame that
 * can't say, such as one half drawn, keeps the work; the screen must show the agent idle on two
 * reads `gapMs` apart; and a screen unchanged for `busyStaleMs` no longer counts as work, as a
 * hung tray would otherwise hold the session working for ever. Where the agent's own hooks say
 * whether it still works (`hookBusy`), their word stands in for the screen's signs of work, and
 * counts even when the screen can't be read.
 */
export class DialogWatch {
  private readonly sessions = new Map<string, Watched>();
  private readonly now: () => number;
  private readonly watchMs: number;
  private readonly armMs: number;
  private readonly gapMs: number;
  private readonly busyPollMs: number;
  private readonly busyStaleMs: number;
  private stopped = false;

  constructor(private readonly o: DialogWatchOptions) {
    this.now = o.now ?? (() => Date.now());
    this.watchMs = o.watchMs ?? WATCH_MS;
    this.armMs = o.armMs ?? ARM_MS;
    this.gapMs = o.gapMs ?? GAP_MS;
    this.busyPollMs = o.busyPollMs ?? BUSY_POLL_MS;
    this.busyStaleMs = o.busyStaleMs ?? BUSY_STALE_MS;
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
    s.ending = false;
    s.quiet = !!event.quiet;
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
      s.dialog = read ? read.question : shown;
      this.settle(s, read, event.sessionId);
      this.o.deliver(
        s.dialog !== null
          ? this.blocked(s, event)
          : s.busy
            ? { ...event, state: "working" }
            : event,
      );
      if (s.again) this.schedule(event.sessionId, s);
      else if (s.busy || this.retries(event.sessionId, s, read))
        this.schedule(event.sessionId, s, this.busyPollMs);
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

  /** The agent's hooks changed their word on its work: read its screen again if it stopped. */
  onHookChanged(sessionId: string): void {
    const s = this.sessions.get(sessionId);
    if (this.stopped || !s || (s.backend !== "idle" && s.backend !== "done")) return;
    // As after a stop the terminal reports: screen changes are read, and failed reads tried
    // again, for the next `watchMs`.
    s.watchUntil = Math.max(s.watchUntil, this.now() + this.watchMs);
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
        shown: "",
        workAt: 0,
        ending: false,
        timerAt: 0,
        watchUntil: 0,
        armedUntil: 0,
        call: null,
        askedCall: null,
        asked: null,
        turned: false,
        answered: false,
        quiet: false,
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

  /**
   * One trailing read per gap, however many redraws land in it; a sooner read replaces a later
   * one pending, such as the poll while work shows.
   */
  private schedule(sessionId: string, s: Watched, ms = this.gapMs): void {
    s.again = false;
    const at = this.now() + ms;
    if (s.timer && s.timerAt <= at) return;
    if (s.timer) clearTimeout(s.timer);
    s.timerAt = at;
    s.timer = setTimeout(() => {
      s.timer = null;
      // Long overdue: the computer slept. Work seen going on before it didn't age while asleep,
      // so a tray not yet redrawn on wake is no frozen one, whose stop would ring as a finish.
      const late = this.now() - s.timerAt;
      if (late > SUSPEND_GAP_MS) s.workAt += late;
      this.recheck(sessionId, s);
    }, ms);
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
      // A failed read changes nothing but the age of the work last seen; a later redraw reads
      // again, or, while work shows, the poll.
      if (read) s.dialog = read.question;
      this.settle(s, read, sessionId);
      const state = s.backend;
      const event = (next: AgentState): AgentStateEvent => ({
        type: "agent-state",
        sessionId,
        state: next,
        ...(s.agent !== undefined && { agent: s.agent }),
        ...(s.quiet && (next === "idle" || next === "done") && { quiet: true as const }),
        at: this.now(),
      });
      if (!read) {
        // Work last seen too long ago ended without a screen to show it, or the agent's hooks
        // said it began or ended.
        if (busy !== s.busy) this.o.deliver(event(s.busy ? "working" : state));
      } else {
        const question = read.question;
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
      else if (s.busy || this.retries(sessionId, s, read))
        this.schedule(sessionId, s, this.busyPollMs);
    });
  }

  /**
   * A dialog kept through a failed read while the agent's hooks say it works, or say it finished
   * within `watchMs` of a stop or of their change, as when it was answered at the computer: read
   * again, as a redraw may never come to prompt it.
   */
  private retries(sessionId: string, s: Watched, read: unknown): boolean {
    if (read || s.dialog === null) return false;
    const hook = this.o.hookBusy?.(sessionId);
    return hook === true || (hook === false && this.now() < s.watchUntil);
  }

  /**
   * Whether the agent's own screen shows work still going on, after a read (`undefined` when it
   * failed). Work first seen counts at once. Work seen before ends only on two reads in a row, a
   * gap apart, that show the agent idle: a frame that can't say, such as one caught half drawn,
   * keeps it, and the second read is scheduled through `again`. Whatever the reads, work counts
   * only for `busyStaleMs` after the screen last showed it changing.
   */
  private settle(
    s: Watched,
    read: { question: string | null; busy: "busy" | "idle" | "unknown"; text: string } | undefined,
    sessionId: string,
  ): void {
    const now = this.now();
    const was = s.busy;
    const before = s.shown;
    // The hooks' word is fresh each time: work they report counts as work just seen. A dialog
    // shown, read now or kept through a failed read, is waiting whatever they say.
    const hook =
      (read ? read.question : s.dialog) != null ? null : (this.o.hookBusy?.(sessionId) ?? null);
    if (hook === true) {
      if (read) s.shown = read.text;
      s.workAt = now;
      s.busy = true;
      s.ending = false;
    } else if (hook === false) {
      // The hooks said it finished: no second read to confirm it, so a next turn starting a
      // moment later can't swallow this one's end.
      if (read) s.shown = read.text;
      s.busy = false;
      s.ending = false;
    } else if (read) {
      const changed = read.text !== s.shown;
      s.shown = read.text;
      if (read.busy === "busy" && (changed || !was)) s.workAt = now;
      if (read.question !== null || !was) {
        s.busy = read.question === null && read.busy === "busy";
        s.ending = false;
      } else if (read.busy !== "idle") s.ending = false;
      else if (s.ending) {
        s.busy = false;
        s.ending = false;
      } else {
        s.ending = true;
        s.again = true;
      }
    }
    if (s.busy && now - s.workAt >= this.busyStaleMs) {
      s.busy = false;
      s.ending = false;
    }
    // Work again after a quiet stop, such as the turn after a cancelled one, or the hooks or the
    // screen showing work going on after it (a quiet stop while work still shows isn't the end,
    // even when the read made with it failed; a tray frozen since the last read is no work): the
    // real end rings. The hooks saying finished don't, as that may be another conversation's.
    if ((s.busy && !was) || hook === true || (read?.busy === "busy" && read.text !== before))
      s.quiet = false;
  }

  /**
   * The answerable dialog's question on screen, `null` for none, and whether the agent's screen
   * shows it still at work; `undefined` when unread.
   */
  private async check(
    sessionId: string,
    agent: string | undefined,
  ): Promise<
    { question: string | null; busy: "busy" | "idle" | "unknown"; text: string } | undefined
  > {
    try {
      const screen = await this.o.read(sessionId);
      if (!screen) return undefined;
      const dialog = promptDialog(screen);
      const hook = dialog ? null : (this.o.hookBusy?.(sessionId) ?? null);
      return {
        question: dialog ? dialogQuestion(dialog) : null,
        busy: dialog
          ? "idle"
          : hook === null
            ? agentActivity(agent, screen)
            : hook
              ? "busy"
              : "idle",
        text: screen.lines.map((line) => line.r.map((run) => run.t).join("")).join("\n"),
      };
    } catch {
      return undefined;
    }
  }
}
