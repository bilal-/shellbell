import type { PromptScreen } from "@shellbell/protocol";

/**
 * Whether an agent's own screen shows it still at work while its terminal reports it stopped.
 *
 * Antigravity's Herdr integration reports the pane idle whenever its main loop ends a turn, even
 * with subagents it started still running: when one of them finishes, the main loop wakes for a
 * new turn and Herdr reports it working again. A busy session flips to idle for seconds at a
 * time. Antigravity draws what still runs itself: its spinner line right above its input box,
 * and a tray of running subagents under it. Either one means the agent is not idle.
 *
 * Narrow on purpose: only Antigravity, only those two shapes, and only in their place around the
 * input box, so text in the conversation never reads as work. A schedule or a background shell in
 * the tray doesn't count: those can run for as long as the owner leaves them.
 */
export function agentBusy(agent: string | undefined, screen: PromptScreen): boolean {
  return agentActivity(agent, screen) === "busy";
}

/**
 * The same, telling a screen that shows the agent idle from one that can't say: `unknown` when
 * Antigravity's input box isn't on it, such as a frame caught half drawn. Other agents are
 * never busy by their screen, so `idle`.
 */
export function agentActivity(
  agent: string | undefined,
  screen: PromptScreen,
): "busy" | "idle" | "unknown" {
  if (!isAntigravity(agent)) return "idle";
  return antigravityActivity(screen.lines.map((line) => line.r.map((run) => run.t).join("")));
}

/**
 * What an agent's own screen says of its work, for a terminal that reports no agent state of its
 * own (tmux, iTerm2): `busy` or `idle` when the screen shows it, `unknown` when it can't say, such
 * as a frame caught half drawn or a full-screen view, and `null` for an agent with no reader here.
 * Only Codex and Antigravity are read; Claude Code reports its state through its hooks.
 */
export function screenActivity(
  agent: string | undefined,
  screen: PromptScreen,
): "busy" | "idle" | "unknown" | null {
  return screenVerdict(agent, screen)?.activity ?? null;
}

/**
 * `screenActivity` with why the screen reads that way, for diagnostics: a short fixed code, and
 * the input row's index when one was found. Never any of the screen's text.
 */
export interface ScreenVerdict {
  activity: "busy" | "idle" | "unknown";
  why: string;
  /** The agent's input row, counted from the top; -1 when none was found. */
  inputRow: number;
}

export function screenVerdict(
  agent: string | undefined,
  screen: PromptScreen,
): ScreenVerdict | null {
  const rows = () => screen.lines.map((line) => line.r.map((run) => run.t).join(""));
  if (isAntigravity(agent)) return antigravityVerdict(rows());
  if (isCodex(agent)) return codexVerdict(rows());
  return null;
}

/** Whether `screenActivity` reads this agent's screen at all. */
export function readsAgentScreen(agent: string | undefined): boolean {
  return isAntigravity(agent) || isCodex(agent);
}

function isCodex(agent: string | undefined): boolean {
  return agent?.trim().toLowerCase() === "codex";
}

function isAntigravity(agent: string | undefined): boolean {
  const name = agent?.trim().toLowerCase() ?? "";
  return name === "agy" || name === "antigravity";
}

/** Rows from the bottom the input box, its tray and footer can take. */
const ROWS = 40;
const RULE = /^─{12,}$/;
const PROMPT = /^>(?:\s|$)/;
/** `⣻  Delegating...`, `⣟  Running command... 5s`: a braille spinner, its words, its timer. */
const SPINNER = /^[\u2801-\u28ff]\s+\S.{0,158}?(?:\.\.\.|…)(?:\s+\d[\dhms ]{0,12})?$/u;
/** A tray row of a running subagent: `● Agent(role: task) · Gemini Neon  Running command · 6s`. */
const SUBAGENT = /^●\s+Agent\((?:[^)]|\)(?!\s+·\s)){1,160}?\)\s+·\s+[A-Z]/;

/** Exported for tests: the screen as text rows, top to bottom. */
export function antigravityBusy(raw: readonly string[]): boolean {
  return antigravityActivity(raw) === "busy";
}

function antigravityActivity(raw: readonly string[]): "busy" | "idle" | "unknown" {
  return antigravityVerdict(raw).activity;
}

function antigravityVerdict(raw: readonly string[]): ScreenVerdict {
  const rows = raw.map((row) => row.trim());
  let end = rows.length;
  while (end > 0 && !rows[end - 1]) end--;
  const start = Math.max(0, end - ROWS);
  // The input box: the lowest prompt row with a rule right above it.
  let prompt = -1;
  for (let i = end - 1; i > start; i--)
    if (PROMPT.test(rows[i]!) && RULE.test(rows[i - 1]!)) {
      prompt = i;
      break;
    }
  if (prompt < 0) return { activity: "unknown", why: "no-input-box", inputRow: -1 };
  const top = prompt - 1;
  // Its spinner: right above the box, with at most its own `└` detail lines between. In a narrow
  // pane a long label wraps, so its last row is no spinner: read it with the rows it began on.
  for (let i = top - 1; i >= Math.max(start, top - 8); i--) {
    const row = rows[i]!;
    if (SPINNER.test(row) || wrappedSpinner(rows, i, start))
      return { activity: "busy", why: "spinner", inputRow: prompt };
    if (row && !row.startsWith("└")) break;
  }
  // Its tray: under the box's lower rule.
  let bottom = -1;
  for (let i = prompt + 1; i < end; i++)
    if (RULE.test(rows[i]!)) {
      bottom = i;
      break;
    }
  if (bottom < 0) return { activity: "unknown", why: "no-box-bottom", inputRow: prompt };
  for (let i = bottom + 1; i < end; i++)
    if (SUBAGENT.test(rows[i]!)) return { activity: "busy", why: "subagent", inputRow: prompt };
  return { activity: "idle", why: "input-box", inputRow: prompt };
}

/** A spinner's first row, cut short: one that would read as a spinner whole doesn't wrap. */
const SPINNER_HEAD = /^[\u2801-\u28ff]\s+\S/u;

/**
 * Whether `rows[end]` is the last row of a spinner whose label wrapped: a spinner's first row at
 * most two rows up, no spinner alone, and one with the rows under it down to `end`.
 */
function wrappedSpinner(rows: readonly string[], end: number, start: number): boolean {
  if (!rows[end]) return false;
  for (let head = end - 1; head >= Math.max(start, end - 2); head--) {
    const row = rows[head]!;
    if (!row || row.startsWith("└")) return false;
    if (SPINNER_HEAD.test(row))
      return !SPINNER.test(row) && SPINNER.test(rows.slice(head, end + 1).join(" "));
  }
  return false;
}

/** Codex's input row: `› Ask Codex to do anything`, or the draft typed in it. */
const CODEX_PROMPT = /^\u203a(?:\s|$)/u;
/** A row that starts an item of Codex's history: its answers, commands, notices. */
const CODEX_ITEM = /^(?:[\u2022\u25e6\u25cf\u25cb\u00b7\u26a0\u203a]|>_)/u;
/**
 * Codex's status row while it works, right above its input row: a spinner, a label such as
 * `Working` or what it does now (which may hold parentheses itself), a live timer and the
 * interrupt hint, `• Working (1m 05s • esc to interrupt)`. The hint is required: an answer's
 * row such as `• All tests passed (12s)` is no status, and a status read where there is none
 * would hold an idle agent working with no redraw to correct it.
 */
const CODEX_STATUS =
  /^(?:[\u2022\u25e6\u25cf\u25cb\u00b7]\s+)?\S.{0,160}?\s\((?:\d{1,3}[hm]\s)*\d{1,2}s\s\u2022\s[^()]{1,40}?\bto interrupt\)(?:\s\u00b7\s.*)?$/u;
/**
 * The hint under an agent's dialog or picker, `Press enter to confirm or esc to cancel`, `enter
 * select · esc back`, `Esc to cancel`: never under its input row. Codex draws a highlighted choice
 * with its input row's `›`, so the hint, not the choices, tells a dialog from a numbered draft.
 */
const MENU_HINT =
  /\b(?:press enter to (?:confirm|continue|select)|enter (?:to )?(?:select|confirm)|esc to (?:cancel|go back)|esc back)\b/i;
/**
 * The status cut off at the pane's edge after its timer, `• Working (1m 05s • esc to inte`: a
 * narrow pane clips the row, and the live timer with its bullet still says it is the status.
 */
const CODEX_STATUS_CLIPPED =
  /^(?:[\u2022\u25e6\u25cf\u25cb\u00b7]\s+)?\S.{0,160}?\s\((?:\d{1,3}[hm]\s)*\d{1,2}s\s\u2022(?:\s[^()]{0,40})?\u2026?$/u;
/** The rest of a status that wrapped before its hint's bullet: `• esc to interrupt)`. */
const CODEX_STATUS_TAIL = /^\u2022\s[^()]{1,40}?\bto interrupt\)(?:\s\u00b7\s.*)?$/u;
/** How many rows a status may wrap onto in a narrow pane. */
const CODEX_STATUS_WRAP = 3;
/**
 * How far above the input row the status may sit, with queued messages between, which a narrow
 * pane wraps onto more rows.
 */
const CODEX_STATUS_ROWS = 20;

/**
 * Codex's screen as text rows, top to bottom: `busy` while its status row with a live timer sits
 * above its input row (queued messages may come between), `idle` when the input row shows with
 * no status over it, `unknown` with no input row, such as the transcript viewer or a picker drawn
 * in its place. Text in the conversation never reads as work: the first history item above the
 * input row ends the search. A narrow pane wraps Codex's rows: its footer, its placeholder or
 * draft, a dialog's hint and its status may each take several rows.
 */
export function codexActivity(raw: readonly string[]): "busy" | "idle" | "unknown" {
  return codexVerdict(raw).activity;
}

function codexVerdict(raw: readonly string[]): ScreenVerdict {
  const rows = raw.map((row) => row.trimEnd());
  let end = rows.length;
  while (end > 0 && !rows[end - 1]) end--;
  const start = Math.max(0, end - ROWS);
  let prompt = -1;
  for (let i = end - 1; i >= start; i--)
    if (CODEX_PROMPT.test(rows[i]!)) {
      prompt = i;
      break;
    }
  // Below the input row only its own wrapped draft, popups and footer, all indented, and at
  // least the footer: a shell's `› codex` before Codex draws has none. A row over a dialog's or
  // picker's own hint is its highlighted choice, numbered or not, whichever is highlighted: it
  // can't say. A numbered draft, one line or several, has Codex's footer under it instead. In a
  // narrow pane the hint wraps, so it is read across its rows too.
  const below = rows.slice(prompt + 1, end);
  const unknown = (why: string): ScreenVerdict => ({ activity: "unknown", why, inputRow: prompt });
  if (prompt < 0) return unknown("no-input-row");
  if (
    below.some((row) => MENU_HINT.test(row)) ||
    MENU_HINT.test(below.map((row) => row.trim()).join(" "))
  )
    return unknown("menu-hint");
  if (!below.some((row) => row)) return unknown("nothing-below");
  if (below.some((row) => row && !/^\s/.test(row))) return unknown("unindented-below");
  for (let i = prompt - 1; i >= Math.max(0, prompt - CODEX_STATUS_ROWS); i--) {
    const row = rows[i]!;
    if (codexStatus(rows, i, prompt)) return { activity: "busy", why: "status", inputRow: prompt };
    if (CODEX_ITEM.test(row) && !CODEX_STATUS_TAIL.test(row))
      return { activity: "idle", why: "history-item", inputRow: prompt };
  }
  return { activity: "idle", why: "no-status", inputRow: prompt };
}

/**
 * Whether Codex's status starts at `rows[at]`, above the input row at `prompt`: whole on its row,
 * clipped at the pane's edge after its timer, or wrapped onto the rows under it in a narrow pane.
 * A status starts at the left edge, and the rows it wrapped onto start with no item's mark but
 * the hint's own bullet, so a row quoting a status under an answer's first row is not one.
 */
function codexStatus(rows: readonly string[], at: number, prompt: number): boolean {
  const row = rows[at]!;
  if (CODEX_STATUS.test(row)) return true;
  if (!row || /^\s/.test(row)) return false;
  // Clipped, not wrapped: nothing of it under it, only a blank, its detail or a queued message.
  const under = at + 1 < prompt ? rows[at + 1]!.trim() : "";
  if (CODEX_STATUS_CLIPPED.test(row) && (!under || /^[\u2514\u21b3]/u.test(under))) return true;
  let joined = row;
  for (let i = at + 1; i < Math.min(prompt, at + 1 + CODEX_STATUS_WRAP); i++) {
    const next = rows[i]!.trim();
    if (!next || (CODEX_ITEM.test(next) && !CODEX_STATUS_TAIL.test(next))) return false;
    joined += ` ${next}`;
    if (CODEX_STATUS.test(joined)) return true;
  }
  return false;
}

const CLAUDE_RULE = /^─{12,}/;
/** Its prompt mark, or that of its shell and memory modes. */
const CLAUDE_INPUT = /^[\u276f!#](?:\s|$)/u;

/**
 * What is typed in Claude Code's input box, or null when the box isn't on the screen. Claude
 * draws a question in place of the box, so with the box there no question is: a rule at the left
 * edge, the prompt mark right under it, a rule under the draft, and no dialog's hint below. A
 * dialog's highlighted choice has no rule right above it and is indented.
 */
export function claudeDraft(screen: PromptScreen): string | null {
  const rows = screen.lines.map((line) =>
    line.r
      .map((run) => run.t)
      .join("")
      .trimEnd(),
  );
  for (let i = rows.length - 1; i > 0; i--) {
    if (!CLAUDE_INPUT.test(rows[i]!) || !CLAUDE_RULE.test(rows[i - 1]!)) continue;
    const bottom = rows.findIndex((row, at) => at > i && CLAUDE_RULE.test(row));
    if (bottom < 0) return null;
    // Nothing of a dialog below: no hint, which a narrow pane wraps, nor the rule it starts with.
    const below = rows.slice(bottom + 1).map((row) => row.trim());
    if (MENU_HINT.test(below.join(" ")) || below.some((row) => CLAUDE_RULE.test(row))) return null;
    return rows.slice(i, bottom).join("\n").slice(1).trim();
  }
  return null;
}

/** A numbered choice drawn highlighted, with any agent's marker. */
const MARKED_CHOICE = /^\s*[\u276f\u203a\u25b6\u27a4\u25b8]\s*[1-9][.)]\s+\S/u;
/** An agent's input row: its prompt mark, then a draft or nothing. */
const INPUT_ROW = /^\s*[\u203a\u276f>](?:\s|$)/u;
/**
 * A row that starts an item of an agent's history at the left edge: Antigravity's and Claude's
 * `●`/`⏺`, Codex's `•`. A menu's own rows never do: its choices and hint are indented or marked.
 */
const HISTORY_ITEM = /^[\u25cf\u23fa\u2022]\s/u;

/**
 * Whether the screen ends in an agent's menu waiting for an answer, by the agent's own hint under
 * it: below the lowest highlighted numbered choice, the dialog's hint, and no input row of the
 * agent's anywhere down to the screen's end. Conversation history always has the input row under
 * it, and a numbered draft is in the input row, with no hint under it; neither counts. For a
 * menu the dialog watch can't read whole, such as one too tall to match or with its top cut off.
 *
 * The hint belongs to the choices only when nothing else comes between them: no two blank rows
 * in a row, and no history item. A full-screen view, such as of the conversation, can show a
 * numbered list far above its own footer's `esc to go back`. A frame caught half drawn, with an
 * agent's reply quoting a menu and its input box not drawn yet, reads the same as a menu; the
 * screen's reader holds a menu read off a screen that can't say until it stays.
 */
export function menuWaiting(screen: PromptScreen): boolean {
  const rows = screen.lines.map((line) =>
    line.r
      .map((run) => run.t)
      .join("")
      .trimEnd(),
  );
  let marked = -1;
  for (let i = rows.length - 1; i >= 0; i--)
    if (MARKED_CHOICE.test(rows[i]!)) {
      marked = i;
      break;
    }
  if (marked < 0) return false;
  const below = rows.slice(marked + 1);
  const hint = below.findIndex((row) => MENU_HINT.test(row));
  if (hint < 0 || below.some((row) => INPUT_ROW.test(row) && !MARKED_CHOICE.test(row)))
    return false;
  const between = below.slice(0, hint);
  return (
    !between.some((row) => HISTORY_ITEM.test(row)) &&
    !between.some((row, i) => !row.trim() && i > 0 && !between[i - 1]!.trim())
  );
}
