import { type PromptScreen, promptDialog } from "@shellbell/protocol";
import { claudeDraft, menuWaiting } from "./agent-busy.js";
import type { ClaudeHookRecord } from "./claude-hook-state.js";

/** Screen reads for an open question: after a change, while it stays up, after a failed read. */
const SCREEN_GAP_MS = 1000;
const RETRY_MS = 2000;
const DIALOG_CHECK_MS = 15_000;
/** The same for a question not yet seen on the screen, whose dialog may still be being drawn. */
const UNSEEN_GAP_MS = 250;
/** How long Claude's input box must stay, its draft unchanged, to prove a question gone. */
const INPUT_BOX_MS = 3000;
/**
 * How long the screen is still read closely after a question closed: Claude asks queued questions one
 * after another, and the next one is drawn only once the last is answered. After that it is read
 * at `DIALOG_CHECK_MS`, whatever changes on it.
 */
const NEXT_QUESTION_MS = 10_000;
/** How long after an answer from a phone the screen is read again without waiting for a redraw. */
const ANSWERED_MS = 10_000;

/** What Claude's screen shows: a question, its input box with the draft in it, or neither for sure. */
export type ClaudeScreen = "dialog" | "unclear" | { draft: string };

/** Reads which of the three a screen of Claude's shows. */
export function claudeScreen(screen: PromptScreen): ClaudeScreen {
  // The box first: what is above it, such as a command's output, can look like a menu.
  const draft = claudeDraft(screen);
  if (draft !== null) return { draft };
  // One too tall to read whole still shows its choices and hint.
  return promptDialog(screen) || menuWaiting(screen) ? "dialog" : "unclear";
}

/** Whether a question is one Shellbell reads off the screen: a permission, or Claude's own. */
function screenRead(hook: ClaudeHookRecord): boolean {
  return hook.event === "PermissionRequest" || hook.event === "PreToolUse";
}

export interface QuestionScreenOptions {
  /** One read of a session's screen, or null when it fails. */
  dialogShown?: (sessionId: string) => Promise<ClaudeScreen | null>;
  /** Asks for the session's state to be worked out again after a while. */
  recheck(sessionId: string, delayMs: number): void;
  /** What the screen says has changed: work the session's state out again. */
  resolve(sessionId: string): void;
  now(): number;
}

/**
 * Whether a question Claude's hook reported is still on its pane's screen. The hook says when one
 * is asked, but nothing when it is turned down, and of an approved call only its end.
 */
export class QuestionScreen {
  /** The last screen read for a question the hook reported, per session. */
  private readonly checks = new Map<
    string,
    {
      /** When the question was asked (`since`), which names it. */
      asked: number;
      at: number;
      shown: ClaudeScreen | null;
      /** Whether any read of this question found it on the screen. */
      seen: boolean;
      reading: boolean;
      changed: boolean;
    }
  >();
  /** A question the terminal itself reported, by when it was asked. */
  private readonly saw = new Map<string, number>();
  /**
   * When a question was last known to be on the pane's screen, whoever read it: every question of
   * that session asked by then has been seen, as Claude shows one dialog at a time.
   */
  private readonly seenAt = new Map<string, { session: string; at: number }>();
  /** When a phone last answered the question on the pane's screen. */
  private readonly answeredAt = new Map<string, number>();
  /**
   * A question the screen showed gone, by when it was asked. Claude shows one dialog at a time,
   * so a screen with none shows every question asked until then gone, such as an approved one
   * whose call still runs while a later one is answered.
   */
  private readonly dismissed = new Map<string, { session: string; since: number; at: number }>();

  constructor(private readonly o: QuestionScreenOptions) {}

  /**
   * Reads the screen to see whether an open question is still on it. Only Claude's input box,
   * back in its place, shows one gone: at once for a question seen there, and after staying a
   * while for one never seen, such as one Shellbell can't read. That the terminal still reports it
   * (`reported`) is no sighting: it may see one Shellbell can't. A closed question is still looked
   * for now and then, to open it again.
   */
  look(sessionId: string, hook: ClaudeHookRecord, reported: boolean): void {
    const dialogShown = this.o.dialogShown;
    if (!dialogShown || !screenRead(hook)) return;
    const now = this.o.now();
    const gone = this.gone(sessionId, hook);
    const last = this.checks.get(sessionId);
    const same = last?.asked === hook.since ? last : undefined;
    if (same?.reading) return;
    const gap = !same
      ? 0
      : same.shown === null
        ? RETRY_MS
        : gone
          ? now - gone.at < NEXT_QUESTION_MS
            ? SCREEN_GAP_MS
            : DIALOG_CHECK_MS
          : typeof same.shown === "object" && !same.seen
            ? INPUT_BOX_MS
            : same.changed || now - (this.answeredAt.get(sessionId) ?? -ANSWERED_MS) < ANSWERED_MS
              ? same.seen
                ? SCREEN_GAP_MS
                : UNSEEN_GAP_MS
              : DIALOG_CHECK_MS;
    const at = same?.at ?? 0;
    if (now - at < gap) {
      this.o.recheck(sessionId, at + gap - now);
      return;
    }
    const check = {
      asked: hook.since,
      at: now,
      shown: null as ClaudeScreen | null,
      seen:
        same?.seen ||
        (!reported && this.saw.get(sessionId) === hook.since) ||
        this.wasSeen(sessionId, hook),
      reading: true,
      changed: false,
    };
    this.checks.set(sessionId, check);
    const finish = (shown: ClaudeScreen | null) => {
      if (this.checks.get(sessionId) !== check) return;
      check.reading = false;
      check.shown = shown;
      if (shown === "dialog") {
        check.seen = true;
        this.seenAt.set(sessionId, { session: hook.session, at: check.at });
        // Closed a moment ago, and a question shows again: the next one, still to be answered.
        this.dismissed.delete(sessionId);
      }
      // Answered from a phone while this read was under way.
      if (this.wasSeen(sessionId, hook)) check.seen = true;
      // Claude draws its input box only with no question up. A screen that shows neither, such as
      // an editor, the transcript or older rows scrolled into view, closes nothing. For a question
      // never seen the box must stay, as the question may still be about to be drawn, with its
      // draft unchanged, as Claude can hold a question back from a typist.
      const draft = typeof shown === "object" ? shown?.draft : undefined;
      const before = typeof same?.shown === "object" ? same.shown?.draft : undefined;
      if (draft !== undefined && (check.seen || draft === before)) {
        const gone = this.dismissed.get(sessionId);
        this.dismissed.set(sessionId, {
          session: hook.session,
          since: gone?.session === hook.session ? Math.max(gone.since, hook.since) : hook.since,
          at: gone && gone.since >= hook.since ? gone.at : check.at,
        });
      }
      this.o.resolve(sessionId);
    };
    void dialogShown(sessionId).then(
      (shown) => finish(shown),
      () => finish(null),
    );
  }

  /** When the screen showed this question gone, if it has. */
  gone(sessionId: string, hook: ClaudeHookRecord): { at: number } | null {
    const gone = this.dismissed.get(sessionId);
    return screenRead(hook) && gone?.session === hook.session && gone.since >= hook.since
      ? gone
      : null;
  }

  /** Something else showed a question up again after the screen had shown this one gone. */
  reopen(sessionId: string): void {
    this.dismissed.delete(sessionId);
  }

  private wasSeen(sessionId: string, hook: ClaudeHookRecord): boolean {
    const seen = this.seenAt.get(sessionId);
    return seen?.session === hook.session && seen.at >= hook.since;
  }

  /** The terminal itself reports the question: once it no longer does, that counts as seen. */
  onTerminalReport(sessionId: string, hook: ClaudeHookRecord): void {
    this.saw.set(sessionId, hook.since);
  }

  /** A phone is answering the question on the screen, which was just read and matched. */
  onAnswered(sessionId: string, hook: ClaudeHookRecord): void {
    this.seenAt.set(sessionId, { session: hook.session, at: this.o.now() });
    this.answeredAt.set(sessionId, this.o.now());
  }

  /** The screen changed; true when a question on it should be looked at again. */
  onChanged(sessionId: string): boolean {
    const check = this.checks.get(sessionId);
    if (!check || check.changed) return false;
    check.changed = true;
    return true;
  }

  forget(sessionId: string): void {
    this.checks.delete(sessionId);
    this.dismissed.delete(sessionId);
    this.saw.delete(sessionId);
    this.seenAt.delete(sessionId);
    this.answeredAt.delete(sessionId);
  }

  /** Drops the reads under way: what they find is no longer wanted. */
  stop(): void {
    this.checks.clear();
  }
}
