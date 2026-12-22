import { dialogQuestion, type PromptScreen, promptDialog } from "@shellbell/protocol";
import { menuWaiting, readsAgentScreen, screenVerdict } from "./agent-busy.js";
import type { AgentState, BackendEvent } from "./backends/types.js";

type AgentStateEvent = Extract<BackendEvent, { type: "agent-state" }>;

/**
 * What one read of a session's screen showed, for diagnostics: fixed codes and row numbers only,
 * never the screen's text.
 */
export interface ScreenStateTrace {
  agent: string;
  /** `track` when a session starts to be read, `leave` when it stops; `read` for each read. */
  step: "track" | "leave" | "read";
  /** Whether the read returned a screen. */
  read?: "ok" | "failed";
  /** What the screen showed: the agent's activity, `blocked`, or `deferred` to another source. */
  verdict?: "busy" | "idle" | "unknown" | "blocked" | "dialog" | "deferred";
  /** Why the screen reads that way (`screenVerdict`), such as `no-input-row`. */
  why?: string;
  /** The screen's rows, the agent's input row and the cursor's row; -1 for none. */
  rows?: number;
  inputRow?: number;
  cursorRow?: number;
  /**
   * With no input row found: the first two code points on the cursor's row and their cell count,
   * as one number each, to tell what the reader missed without logging the row's text.
   */
  cursorLead?: number[];
  /** The state said for the session after the read; null while none was. */
  shown: AgentState | null;
  retries: number;
}

export interface ScreenAgentStatesOptions {
  /** Whether a session's terminal reports no agent state of its own (tmux, iTerm2). */
  applies(sessionId: string): boolean;
  /** One bounded read of a session's screen; `null` when it fails or takes too long. */
  read(sessionId: string): Promise<PromptScreen | null>;
  /** Where the states go: the dialog watch, as a terminal's own report would. */
  deliver(event: AgentStateEvent): void;
  /**
   * Whether another source speaks for the session's agent now, such as Antigravity's hooks: the
   * screen then says nothing, and starts afresh once it no longer does (`wake`).
   */
  defers?(sessionId: string, agent: string): boolean;
  /**
   * A dialog appeared on the screen of an agent already shown stopped: the dialog watch, which
   * reads screens only a while after a stop, reads it again.
   */
  dialogShown?(sessionId: string): void;
  /** Each read's outcome and why, for a debug log. */
  trace?(sessionId: string, trace: ScreenStateTrace): void;
  now?: () => number;
  /** The least time between two reads of one session's screen. */
  gapMs?: number;
  /** How long a screen must keep showing the agent stopped after work before the turn ends. */
  confirmMs?: number;
  /**
   * How soon the screen is read again with no redraw: while the agent works (a read that failed
   * or couldn't say as it went quiet must not hold it working), and a few times while nothing is
   * known yet.
   */
  pollMs?: number;
}

interface Tracked {
  /** The agent the terminal last named for the session. */
  agent: string;
  /**
   * The state last delivered; null before the screen said anything, or while another speaks.
   * `blocked` only for a question the dialog watch can't read whole (`check`).
   */
  shown: AgentState | null;
  /** When reads began to show the agent stopped after work; null while they don't. */
  endingAt: number | null;
  /**
   * When reads began to show a menu on a screen that can't say, for an agent that draws its
   * frames in pieces (`holdsMenus`); null while they don't.
   */
  askingAt: number | null;
  /** The dialog on screen at the last read (`dialogQuestion`); null for none. */
  dialog: string | null;
  reading: boolean;
  again: boolean;
  timer: ReturnType<typeof setTimeout> | null;
  timerAt: number;
  /** Reads tried again while nothing is known. */
  retries: number;
}

const GAP_MS = 1000;
const CONFIRM_MS = 1500;
const POLL_MS = 5000;
/** A screen that says nothing for this many tries is left to its next change. */
const RETRIES = 6;

/**
 * An agent's state from its own screen, for terminals that report none (tmux and iTerm2), as
 * Herdr reads it for its own panes: Codex and Antigravity at their prompt are idle, with their
 * status or spinner drawn they are working (`screenActivity`). The states go to the dialog watch
 * as a terminal's own report would, which turns a stop with a question on screen into waiting.
 *
 * Reads are bounded: one when a session first runs such an agent, then on screen changes at most
 * one per `gapMs`, trailing, so the last frame is always read, and every `pollMs` while the agent
 * works. A stop after work stands only once reads have shown it for `confirmMs`, so a frame
 * between two steps never ends the turn; a dialog on screen ends it at once. A question the phone
 * can't answer, such as a menu cut off by a short pane or a dialog too tall to match whole, is
 * still one: the agent is shown waiting on it straight away, or for Antigravity, which draws its
 * frames in pieces, once reads have shown it for `confirmMs`. A screen that can't
 * say, such as one half drawn, changes nothing. A quiet idle pane is not read again. When the
 * agent leaves the pane its state goes back to unknown.
 */
export class ScreenAgentStates {
  private readonly sessions = new Map<string, Tracked>();
  private readonly now: () => number;
  private readonly gapMs: number;
  private readonly confirmMs: number;
  private readonly pollMs: number;
  private stopped = false;

  constructor(private readonly o: ScreenAgentStatesOptions) {
    this.now = o.now ?? (() => Date.now());
    this.gapMs = o.gapMs ?? GAP_MS;
    this.confirmMs = o.confirmMs ?? CONFIRM_MS;
    this.pollMs = o.pollMs ?? POLL_MS;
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
        endingAt: null,
        askingAt: null,
        dialog: null,
        reading: false,
        again: false,
        timer: null,
        timerAt: 0,
        retries: 0,
      };
      this.sessions.set(session.id, s);
      this.trace(session.id, s, { step: "track" });
      this.schedule(session.id, s, 0);
    }
    // Gone from the list: the session itself went, which `forget` also says.
    for (const id of [...this.sessions.keys()]) if (!seen.has(id)) this.forget(id);
  }

  onScreenChanged(sessionId: string): void {
    const s = this.sessions.get(sessionId);
    if (this.stopped || !s) return;
    // Nothing known yet: a redraw earns a few more tries, as a read that fails just after it
    // would otherwise leave the agent unknown until the next one.
    if (s.shown === null) s.retries = 0;
    if (s.reading) {
      s.again = true;
      return;
    }
    this.schedule(sessionId, s, this.gapMs);
  }

  /** Whether the session's agent is one whose state its screen says, and so is read. */
  tracks(sessionId: string): boolean {
    return this.sessions.has(sessionId);
  }

  /** Whether the screen speaks for the session's agent now, having said what state it is in. */
  speaks(sessionId: string): boolean {
    return (this.sessions.get(sessionId)?.shown ?? null) !== null;
  }

  /**
   * The source the screen deferred to fell silent, or said the state is unknown: read the
   * screen afresh, and say what it shows even if it was said before.
   */
  wake(sessionId: string): void {
    const s = this.sessions.get(sessionId);
    if (this.stopped || !s) return;
    s.shown = null;
    s.endingAt = null;
    s.askingAt = null;
    s.retries = 0;
    if (s.reading) s.again = true;
    else this.schedule(sessionId, s, 0);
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
    this.trace(sessionId, s, { step: "leave" });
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
    const now = this.now();
    // A dialog on screen: the agent stopped to ask, at once, which the dialog watch reads as
    // waiting. One that appears while the agent already shows stopped, such as a second
    // approval straight after the first, is the dialog watch's to read again.
    const found = screen && promptDialog(screen);
    const dialog = found ? dialogQuestion(found) : null;
    const newDialog = dialog !== null && dialog !== s.dialog;
    if (screen) s.dialog = dialog;
    if (this.o.defers?.(sessionId, s.agent)) {
      // Another source speaks: nothing to say, nor to poll for; a dialog it may not have seen is
      // still the dialog watch's to read. What the screen said before is withdrawn, so no one
      // keeps it after the agent leaves (the other source's word stands over an `unknown`).
      if (s.shown !== null)
        this.o.deliver({
          type: "agent-state",
          sessionId,
          state: "unknown",
          agent: s.agent,
          at: now,
        });
      s.shown = null;
      s.endingAt = null;
      s.askingAt = null;
      s.retries = 0;
      if (newDialog) this.o.dialogShown?.(sessionId);
      this.trace(sessionId, s, {
        step: "read",
        read: screen ? "ok" : "failed",
        verdict: "deferred",
      });
      if (s.again) this.schedule(sessionId, s, this.gapMs);
      return;
    }
    const verdict = screen && dialog === null ? screenVerdict(s.agent, screen) : null;
    const activity = dialog !== null ? "idle" : (verdict?.activity ?? "unknown");
    // A question the dialog watch can't read whole, as it reads only dialogs the phone can
    // answer: the screen shows it as waiting itself. Only on a screen that shows the agent
    // neither at work nor at its input row, and only with the menu's own hint under it.
    const menu =
      dialog === null && screen !== null && activity === "unknown" && menuWaiting(screen);
    // Antigravity draws a frame in pieces: one caught half drawn, its reply quoting a menu over
    // an input box not drawn yet, reads as a menu. It counts once reads have shown it for
    // `confirmMs`, as a menu waiting for an answer stays.
    if (menu && holdsMenus(s.agent)) s.askingAt ??= now;
    else if (!menu) s.askingAt = null;
    const asks = menu && (s.askingAt === null || now - s.askingAt >= this.confirmMs);
    if (menu && !asks) {
      s.endingAt = null;
      if (!s.again) this.schedule(sessionId, s, s.askingAt! + this.confirmMs - now);
    } else if (asks) {
      s.endingAt = null;
      if (s.shown !== "blocked") this.deliver(sessionId, s, "blocked");
    } else if (activity === "busy") {
      s.endingAt = null;
      if (s.shown !== "working") this.deliver(sessionId, s, "working");
    } else if (activity === "idle") {
      if (s.shown === null) this.deliver(sessionId, s, "idle");
      else if (s.shown === "working") {
        s.endingAt ??= now;
        if (dialog !== null || now - s.endingAt >= this.confirmMs) {
          s.endingAt = null;
          this.deliver(sessionId, s, "done");
        } else if (!s.again) this.schedule(sessionId, s, s.endingAt + this.confirmMs - now);
      } else if (s.shown === "blocked")
        // The question went: answered with no work after it, or replaced by one the dialog watch
        // reads, which a stop hands it.
        this.deliver(sessionId, s, dialog !== null ? "done" : "idle");
      else if (newDialog) this.o.dialogShown?.(sessionId);
    } else s.endingAt = null;
    this.trace(sessionId, s, {
      step: "read",
      read: screen ? "ok" : "failed",
      ...(screen && {
        verdict: asks ? "blocked" : dialog !== null ? "dialog" : activity,
        why: verdict?.why ?? (dialog !== null ? "dialog" : "no-reader"),
        rows: screen.lines.length,
        inputRow: verdict?.inputRow ?? -1,
        cursorRow: screen.cursor.y,
        ...(verdict?.inputRow === -1 && { cursorLead: leadCodePoints(screen) }),
      }),
    });
    if (s.again) this.schedule(sessionId, s, this.gapMs);
    else if (!s.timer && s.shown === "working") this.schedule(sessionId, s, this.pollMs);
    // Nothing known yet, as when the agent is still drawing its first screen or a read failed on
    // a quiet pane: try again a few times.
    else if (!s.timer && s.shown === null && s.retries++ < RETRIES)
      this.schedule(sessionId, s, this.pollMs);
  }

  private trace(
    sessionId: string,
    s: Tracked,
    fields: Omit<ScreenStateTrace, "agent" | "shown" | "retries">,
  ): void {
    if (!this.o.trace) return;
    try {
      this.o.trace(sessionId, { agent: s.agent, ...fields, shown: s.shown, retries: s.retries });
    } catch {
      // Diagnostics never change what is read or said.
    }
  }

  private deliver(sessionId: string, s: Tracked, state: AgentState): void {
    s.shown = state;
    this.o.deliver({ type: "agent-state", sessionId, state, agent: s.agent, at: this.now() });
  }
}

/** Whether a menu read off this agent's screen counts only once it stays (`Tracked.askingAt`). */
function holdsMenus(agent: string): boolean {
  const name = agent.trim().toLowerCase();
  return name === "agy" || name === "antigravity";
}

/** The cursor row's first two code points and how many runs it has, as numbers only. */
function leadCodePoints(screen: PromptScreen): number[] {
  const line = screen.lines[screen.cursor.y];
  if (!line) return [];
  const text = line.r.map((run) => run.t).join("");
  return [
    ...Array.from(text)
      .slice(0, 2)
      .map((ch) => ch.codePointAt(0) ?? 0),
    line.r.length,
  ];
}
