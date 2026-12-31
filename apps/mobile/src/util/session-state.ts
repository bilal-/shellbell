export type StateTone = "muted" | "active" | "alert";

export interface StatePill {
  label: string;
  tone: StateTone;
}

const KNOWN: Record<string, StatePill | null> = {
  unknown: null,
  editing: { label: "editing", tone: "muted" },
  running: { label: "running", tone: "active" },
  finished: { label: "finished", tone: "muted" },
  // spec 8.13/10.6: an agent is waiting for a human. First-class, not a flavour of `running`.
  blocked: { label: "waiting for you", tone: "alert" },
};

/** `null` means "render no pill". An unrecognised state renders its raw string, muted. */
export function statePill(state: string): StatePill | null {
  if (state in KNOWN) return KNOWN[state] ?? null;
  return { label: state, tone: "muted" };
}

/** The cursor blinks only while the session is doing something (spec 10.5). */
export function cursorBlinks(state: string): boolean {
  return state === "running" || state === "editing" || state === "blocked";
}

/** Reply chips are for "the terminal is waiting on you" (spec 10.6). */
export function wantsReply(state: string, lastEventKind: string | undefined): boolean {
  return (
    state === "running" ||
    state === "blocked" ||
    lastEventKind === "idle" ||
    lastEventKind === "blocked"
  );
}

/**
 * Whether an open session is still on its computer.
 *
 * Only a whole list, received on this connection, says that a session isn't there, and only of
 * one it has named before: one just made isn't in it yet, and one opened from a notification
 * may be asked for before any list has come. Whatever else isn't there, the computer says so
 * when its output is asked for.
 */
export function sessionPresence(at: {
  /** The list names it now. */
  inList: boolean;
  /** The list has named it while this screen was open. */
  named: boolean;
  /** A whole list has come on this connection. */
  listed: boolean;
  online: boolean;
  /** Something of it has been shown here. */
  shown: boolean;
  /** The computer ended its output. */
  outputEnded: boolean;
}): {
  /** It was here and is no more: nothing is asked of it. */
  gone: boolean;
  /** As far as can be told it isn't there: the screen says so, and offers no input. */
  ended: boolean;
} {
  const dropped = at.named && at.listed && !at.inList;
  const gone = at.outputEnded || (dropped && at.shown);
  return { gone, ended: gone || (dropped && at.online) };
}
