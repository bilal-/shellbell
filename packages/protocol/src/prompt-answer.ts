import {
  type DialogOption,
  type PromptDialog,
  type PromptScreen,
  promptDialog,
} from "./agent-prompt.js";

/**
 * Answering an agent's dialog from the phone. The phone says what the owner chose; the computer
 * works out the keys from the dialog it reads itself, types them one step at a time, and reads
 * the screen again after each step, so it never types on a question it can't see.
 */

/** The longest words the owner may type as an answer. */
export const ANSWER_TEXT_MAX = 2000;

/**
 * - `choose`: one numbered choice, by its digit.
 * - `esc`: cancel the dialog.
 * - `text`: the owner's own words, for a choice that takes them ("Type something else").
 * - `amend`: a No that says what to do instead, where the dialog offers "tab to amend".
 * - `instead`: a "No, and tell … what to do differently" that has no field of its own (Codex's,
 *   answered by Esc): Esc, then once the agent's message prompt is back, the owner's words as
 *   the next message.
 * - `multi`: exactly these boxes ticked, and the owner's words in its "Type something else" row
 *   when given (typing there ticks that row), then the dialog's own Next or Submit.
 */
export type PromptAnswer =
  | { kind: "choose"; digit: string }
  | { kind: "esc" }
  | { kind: "text"; digit: string; text: string }
  | { kind: "amend"; digit: string; text: string }
  | { kind: "instead"; digit: string; text: string }
  | { kind: "multi"; digits: string[]; text?: string };

/** An answer stopped: the dialog changed under it, or never matched. */
export class PromptAnswerError extends Error {
  constructor(
    /** Whether some keys were typed before it stopped. */
    readonly typed: boolean,
    message: string,
  ) {
    super(message);
    this.name = "PromptAnswerError";
  }
}

export const KEY_UP = "\x1b[A";
export const KEY_DOWN = "\x1b[B";
const ENTER = "\r";
const TAB = "\t";
const SPACE = " ";
const ESC = "\x1b";
/** How long a y/n prompt's row must show the typed reply before Enter goes after it. */
const ECHO_MS = 250;

/** The owner's words on one line, without control characters. */
function cleanAnswer(text: string): string {
  return (
    text
      .replace(/[\r\n\t]+/g, " ")
      // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are removed
      .replace(/[\x00-\x1f\x7f-\x9f]/g, "")
      .trim()
  );
}

/** The owner's words as one bracketed paste, so no word is read as a key. */
export function pastedAnswer(text: string): string {
  return `\x1b[200~${cleanAnswer(text)}\x1b[201~`;
}

function boxes(dialog: PromptDialog): boolean {
  return dialog.submit !== undefined || dialog.options.some((o) => o.checked !== undefined);
}

function option(dialog: PromptDialog, digit: string): DialogOption | undefined {
  return dialog.options.find((o) => o.digit === digit);
}

/** Whether `answer` can be typed on `dialog` at all; checked before anything is typed. */
export function answerFits(dialog: PromptDialog, answer: PromptAnswer): boolean {
  // The agent's own field for words has the keys: a digit or words would be typed into it.
  if (dialog.editing && answer.kind !== "esc") return false;
  // A y/n prompt takes Yes or No, nothing else.
  if (dialog.kind === "yes-no" && answer.kind !== "esc" && answer.kind !== "choose") return false;
  switch (answer.kind) {
    case "esc":
      return true;
    case "choose": {
      // A digit on a checkbox menu ticks a box rather than answering.
      const chosen = option(dialog, answer.digit);
      return !!chosen && chosen.role !== "free-text" && !boxes(dialog);
    }
    case "text":
      return (
        option(dialog, answer.digit)?.role === "free-text" &&
        !boxes(dialog) &&
        !!cleanAnswer(answer.text)
      );
    case "amend": {
      const chosen = option(dialog, answer.digit)?.role;
      return (
        dialog.amend === true && chosen === "deny" && !boxes(dialog) && !!cleanAnswer(answer.text)
      );
    }
    case "instead":
      // A No that only cancels: where the dialog takes words itself, they go there instead.
      return (
        dialog.kind === "permission" &&
        !dialog.amend &&
        option(dialog, answer.digit)?.role === "deny-feedback" &&
        !boxes(dialog) &&
        !!cleanAnswer(answer.text)
      );
    case "multi": {
      // Words go only into an empty "Type something else" row: words already there would join.
      const free = dialog.options.find((o) => o.role === "free-text");
      if (answer.text !== undefined && (!free || free.checked || !cleanAnswer(answer.text)))
        return false;
      return (
        dialog.submit !== undefined &&
        new Set(answer.digits).size === answer.digits.length &&
        answer.digits.every((digit) => {
          const chosen = option(dialog, digit);
          return !!chosen && chosen.checked !== undefined && chosen.role !== "free-text";
        })
      );
    }
  }
}

/**
 * The same question as `start`: the same words above the same choices, wherever the highlight
 * is and whichever boxes are ticked. A choice that takes the owner's words may show them.
 */
function sameQuestion(start: PromptDialog, now: PromptDialog): boolean {
  return (
    start.kind === now.kind &&
    start.body.join("\n") === now.body.join("\n") &&
    start.submit === now.submit &&
    JSON.stringify(start.steps ?? null) === JSON.stringify(now.steps ?? null) &&
    start.options.length === now.options.length &&
    start.options.every(
      (o, i) =>
        o.role === "free-text" ||
        (o.label === now.options[i]!.label && o.description === now.options[i]!.description),
    )
  );
}

/** The cursor's row and its text. */
function cursorRow(screen: PromptScreen): { y: number; text: string } | null {
  const line = screen.lines[screen.cursor.y];
  return line ? { y: screen.cursor.y, text: line.r.map((run) => run.t).join("") } : null;
}

function screenText(screen: PromptScreen): string {
  return screen.lines
    .map((line) => line.r.map((run) => run.t).join(""))
    .join("")
    .replace(/\s+/g, "");
}

function rowText(screen: PromptScreen, y: number): string {
  return screen.lines[y]?.r.map((run) => run.t).join("") ?? "";
}

/** Codex's status line under its message prompt, such as `? for shortcuts  100% context left`. */
const CODEX_FOOTER = /\? for shortcuts|\b\d{1,3}% (?:context )?left\b/;
/** Claude Code's rules above and below its message prompt. */
const RULE = /^\s*─{8,}\s*$/;

/**
 * The agent's message prompt with the cursor in it, once a dialog is gone, framed the way only
 * that agent frames it: Codex's `› ` with its status line just below, or Claude Code's `❯ `
 * between its rules. A shell's prompt can start with `❯ ` or `> ` too, as when the agent has
 * just quit, and the owner's words must never be typed there; so a marker alone never counts.
 */
function messagePrompt(screen: PromptScreen): boolean {
  const row = cursorRow(screen);
  if (!row || promptDialog(screen) !== null) return false;
  const y = row.y;
  if (/^\s*›(?:\s|$)/u.test(row.text)) {
    for (let below = y + 1; below <= y + 3; below++)
      if (CODEX_FOOTER.test(rowText(screen, below))) return true;
    return false;
  }
  return (
    /^\s*❯(?:\s|$)/u.test(row.text) &&
    RULE.test(rowText(screen, y - 1)) &&
    RULE.test(rowText(screen, y + 1))
  );
}

/** The message prompt's text: the rows from where it began down to the cursor's row. */
function promptRowsText(screen: PromptScreen, fromY: number): string {
  const top = Math.max(0, Math.min(fromY, screen.cursor.y));
  return screen.lines
    .slice(top, screen.cursor.y + 1)
    .map((line) => line.r.map((run) => run.t).join(""))
    .join("");
}

function count(haystack: string, needle: string): number {
  let n = 0;
  for (let at = haystack.indexOf(needle); at >= 0; at = haystack.indexOf(needle, at + 1)) n++;
  return n;
}

export interface AnswerIo {
  /** Types keys into the session. */
  send(keys: string): Promise<void>;
  /** A fresh read of the session's screen, or null when it can't be read. */
  read(): Promise<PromptScreen | null>;
  /**
   * A fresh proof that the agent whose dialog this is still runs in the session, not a shell it
   * quit to. Words typed as a message go only after it says so, twice: before they are pasted
   * and before the Enter that sends them. Without it, no words are typed as a message.
   */
  agentStillThere?(): Promise<boolean>;
}

/**
 * Types `answer` on `start`, the dialog the computer has just checked is the one the phone
 * answered. A single choice or Esc is one key. Anything longer moves the highlight one row at a
 * time and reads the screen after each key; ticked boxes are checked against the owner's choice
 * before Next, and Enter is typed only as the last key, so a menu that takes several choices is
 * never sent on unless the owner pressed Next or Submit.
 */
export async function typeAnswer(
  start: PromptDialog,
  answer: PromptAnswer,
  io: AnswerIo,
  timing: { settleMs?: number; pollMs?: number; echoMs?: number; promptMs?: number } = {},
): Promise<void> {
  if (!answerFits(start, answer)) throw new PromptAnswerError(false, "answer-does-not-fit");
  if (answer.kind === "esc") return io.send(ESC);
  if (answer.kind === "choose" && !start.unnumbered && !start.reply) return io.send(answer.digit);
  const settleMs = timing.settleMs ?? 1500;
  const pollMs = timing.pollMs ?? 40;
  let typed = false;
  const send = async (keys: string) => {
    typed = true;
    await io.send(keys);
  };
  const fail = (why: string) => new PromptAnswerError(typed, why);
  /** Reads until the screen shows a dialog `ok` accepts, or fails. */
  const until = async (
    ok: (dialog: PromptDialog, screen: PromptScreen) => boolean,
    why: string,
  ): Promise<PromptDialog> => {
    const deadline = Date.now() + settleMs;
    for (;;) {
      const screen = await io.read();
      const dialog = screen ? promptDialog(screen) : null;
      if (screen && dialog && ok(dialog, screen)) return dialog;
      if (Date.now() >= deadline) throw fail(why);
      await new Promise((resolve) => setTimeout(resolve, pollMs));
    }
  };
  const index = (digit: string) => start.options.findIndex((o) => o.digit === digit);
  /** Moves the highlight to row `target` (the choices, then the submit row), one key at a time. */
  const moveTo = async (target: number): Promise<PromptDialog> => {
    let dialog = await until((d) => sameQuestion(start, d), "prompt-changed");
    for (let moves = 0; dialog.highlighted !== target; moves++) {
      if (moves > start.options.length + 1) throw fail("highlight-stuck");
      const from = dialog.highlighted;
      await send(from < target ? KEY_DOWN : KEY_UP);
      dialog = await until(
        (d) => sameQuestion(start, d) && d.highlighted !== from,
        "highlight-stuck",
      );
    }
    return dialog;
  };

  if (answer.kind === "choose" && start.reply) {
    // A y/n prompt: the reply, then Enter only if the prompt shows it typed on its own row and
    // waits for the line. A prompt that takes one key has moved on by then, and an Enter would
    // land on whatever comes next.
    // Still this very prompt: one gone by now leaves its row to whatever came next, such as a
    // shell, where the reply and an Enter would run as a command.
    const before = await io.read();
    const shown = before ? promptDialog(before) : null;
    if (!shown || !sameQuestion(start, shown)) throw fail("prompt-changed");
    const at = cursorRow(before!);
    const word = answer.digit === "1" ? start.reply.yes : start.reply.no;
    await send(word);
    if (at === null) return;
    const base = at.text.replace(/\s+/g, "");
    const echoed = `${base}${word}`;
    const deadline = Date.now() + settleMs;
    // A one-key prompt shows the key on its row too, for a moment, before its program moves on:
    // the row must hold it a while before Enter.
    let since: number | null = null;
    for (;;) {
      const screen = await io.read();
      const now = screen ? cursorRow(screen) : null;
      if (now && now.y === at.y && now.text.replace(/\s+/g, "") === echoed) {
        since ??= Date.now();
        if (Date.now() - since >= (timing.echoMs ?? ECHO_MS)) {
          await send(ENTER);
          return;
        }
        if (Date.now() >= deadline) return;
        await new Promise((resolve) => setTimeout(resolve, pollMs));
        continue;
      }
      since = null;
      // Moved on (a one-key prompt), or no echo in time: nothing more is typed. A row showing
      // only the start of the reply is still echoing it.
      const text = now?.text.replace(/\s+/g, "");
      const moved =
        !!now &&
        text !== undefined &&
        (now.y !== at.y || !text.startsWith(base) || !word.startsWith(text.slice(base.length)));
      if (moved || Date.now() >= deadline) return;
      await new Promise((resolve) => setTimeout(resolve, pollMs));
    }
  }

  if (answer.kind === "choose") {
    // Choices without digits: the highlight moves to the chosen one, then Enter.
    const dialog = await moveTo(index(answer.digit));
    if (!sameQuestion(start, dialog)) throw fail("prompt-changed");
    await send(ENTER);
    return;
  }

  if (answer.kind === "instead") {
    if (!io.agentStillThere) throw fail("agent-unproved");
    const agentThere = async () => {
      if (!(await io.agentStillThere!())) throw fail("agent-gone");
    };
    // Still this very question, before Esc: Esc on another dialog would answer that one.
    await until((d) => sameQuestion(start, d), "prompt-changed");
    const words = cleanAnswer(answer.text).replace(/\s+/g, "");
    await send(ESC);
    // The agent cancels, ends its turn and puts its message prompt back: the words wait for it,
    // so none lands on the dialog or anywhere else.
    const deadline = Date.now() + (timing.promptMs ?? Math.max(settleMs, 5000));
    let promptY = -1;
    for (;;) {
      const screen = await io.read();
      if (screen && messagePrompt(screen)) {
        promptY = screen.cursor.y;
        break;
      }
      if (Date.now() >= deadline) throw fail("prompt-not-back");
      await new Promise((resolve) => setTimeout(resolve, pollMs));
    }
    // The agent may have quit after Esc and left a shell: its prompt would run the words.
    await agentThere();
    await send(pastedAnswer(answer.text));
    // Enter only once all the words show in the message prompt itself (its row down to the
    // cursor, as long words wrap), with no dialog come up since. Text the agent prints elsewhere,
    // such as "Conversation interrupted", can't stand in for a short answer like "no".
    const shown = Date.now() + settleMs;
    for (;;) {
      const screen = await io.read();
      if (
        screen &&
        promptDialog(screen) === null &&
        promptRowsText(screen, promptY).replace(/\s+/g, "").includes(words)
      )
        break;
      if (Date.now() >= shown) throw fail("text-not-shown");
      await new Promise((resolve) => setTimeout(resolve, pollMs));
    }
    await agentThere();
    await send(ENTER);
    return;
  }

  if (answer.kind === "multi") {
    const free = start.options.findIndex((o) => o.role === "free-text");
    const words = answer.text === undefined ? "" : cleanAnswer(answer.text).replace(/\s+/g, "");
    // Rows by where they sit on `start`: words typed into the free-text row change its label.
    const wanted = (i: number) =>
      i === free
        ? words
          ? true
          : !!start.options[i]!.checked
        : answer.digits.includes(start.options[i]!.digit);
    let dialog = await until((d) => sameQuestion(start, d), "prompt-changed");
    for (let i = 0; i < start.options.length; i++) {
      // Typing ticks the free-text row; Space there would type a space.
      if (i === free) continue;
      const want = wanted(i);
      if (!!dialog.options[i]!.checked === want) continue;
      await moveTo(i);
      await send(SPACE);
      dialog = await until(
        (d) => sameQuestion(start, d) && d.highlighted === i && !!d.options[i]!.checked === want,
        "toggle-failed",
      );
    }
    if (words) {
      await moveTo(free);
      const before = await io.read();
      const seen = before ? count(screenText(before), words) : 0;
      await send(pastedAnswer(answer.text!));
      // Every word shows in its row and the row is ticked, on the same question, before moving on.
      await until(
        (d, screen) =>
          sameQuestion(start, d) &&
          d.highlighted === free &&
          !!d.options[free]!.checked &&
          count(screenText(screen), words) > seen,
        "text-not-shown",
      );
    }
    dialog = await moveTo(start.options.length);
    // The last look before moving on: every box as the owner chose, and nothing else.
    if (dialog.options.some((o, i) => !!o.checked !== wanted(i))) throw fail("toggle-failed");
    await send(ENTER);
    return;
  }

  const target = index(answer.digit);
  const words = cleanAnswer(answer.text).replace(/\s+/g, "");
  if (!words) throw fail("answer-does-not-fit");
  const before = await io.read();
  const seen = before ? count(screenText(before), words) : 0;
  /**
   * Still the same question, its highlight on the chosen row. Words typed there can change how
   * that row reads, so only the question and the other rows' count must hold.
   */
  const placed = (dialog: PromptDialog | null) =>
    !!dialog &&
    dialog.highlighted === target &&
    dialog.options.length === start.options.length &&
    sameBody(dialog) &&
    JSON.stringify(dialog.steps ?? null) === JSON.stringify(start.steps ?? null);
  /**
   * The same words over the choices. A dialog taller than the screen hides a row more above for
   * each row its field wraps to: then the end of what was asked, no fewer rows than it hid more.
   */
  const sameBody = (dialog: PromptDialog) => {
    if (dialog.body.join("\n") === start.body.join("\n")) return true;
    if (start.hiddenAbove === undefined || dialog.hiddenAbove === undefined) return false;
    const lost = start.body.length - dialog.body.length;
    return (
      lost > 0 &&
      lost <= dialog.hiddenAbove - start.hiddenAbove &&
      dialog.body.join("\n") === start.body.slice(lost).join("\n")
    );
  };
  const settled = async (ok: (screen: PromptScreen) => boolean, why: string) => {
    const deadline = Date.now() + settleMs;
    for (;;) {
      const screen = await io.read();
      if (screen && ok(screen)) return;
      if (Date.now() >= deadline) throw fail(why);
      await new Promise((resolve) => setTimeout(resolve, pollMs));
    }
  };
  const highlighted = await moveTo(target);
  if (answer.kind === "amend") {
    // Tab opens the agent's own field for words on the highlighted No; the screen must change,
    // and still show the same permission with No highlighted, before any word is typed.
    const was = (await io.read()) ?? null;
    const before = was ? screenText(was) : "";
    await send(TAB);
    await settled(
      (screen) => screenText(screen) !== before && placed(promptDialog(screen)),
      "amend-not-open",
    );
  } else if (!placed(highlighted)) throw fail("prompt-changed");
  await send(pastedAnswer(answer.text));
  // Enter only once all the words show, on the same question, still on the chosen row.
  await settled(
    (screen) => count(screenText(screen), words) > seen && placed(promptDialog(screen)),
    "text-not-shown",
  );
  await send(ENTER);
}
