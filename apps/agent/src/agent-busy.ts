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
  const rows = () => screen.lines.map((line) => line.r.map((run) => run.t).join(""));
  if (isAntigravity(agent)) return antigravityActivity(rows());
  if (isCodex(agent)) return codexActivity(rows());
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
  if (prompt < 0) return "unknown";
  const top = prompt - 1;
  // Its spinner: right above the box, with at most its own `└` detail lines between.
  for (let i = top - 1; i >= Math.max(start, top - 8); i--) {
    const row = rows[i]!;
    if (SPINNER.test(row)) return "busy";
    if (row && !row.startsWith("└")) break;
  }
  // Its tray: under the box's lower rule.
  let bottom = -1;
  for (let i = prompt + 1; i < end; i++)
    if (RULE.test(rows[i]!)) {
      bottom = i;
      break;
    }
  if (bottom < 0) return "unknown";
  for (let i = bottom + 1; i < end; i++) if (SUBAGENT.test(rows[i]!)) return "busy";
  return "idle";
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
 * A numbered choice Codex highlights in a dialog or picker, drawn with the same `›`, with its
 * sibling choices indented right under or over it. A draft typed as one numbered line is still
 * the input row.
 */
const CODEX_CHOICE = /^\u203a\s+\d+\.\s/u;
const CODEX_NEXT_CHOICE = /^\s+\d+\.\s/u;
/** How many rows of choices, wrapped ones included, may sit right over the highlighted one. */
const CODEX_CHOICES_ABOVE = 8;
/**
 * The hint under a Codex dialog or picker, `Press enter to confirm or esc to cancel`, `enter
 * select · esc back`: never under its input row.
 */
const CODEX_MENU_HINT =
  /\b(?:press enter to (?:confirm|continue|select)|enter (?:to )?select|esc to (?:cancel|go back)|esc back)\b/i;
/** How far above the input row the status may sit, with queued messages between. */
const CODEX_STATUS_ROWS = 12;

/**
 * Codex's screen as text rows, top to bottom: `busy` while its status row with a live timer sits
 * above its input row (queued messages may come between), `idle` when the input row shows with
 * no status over it, `unknown` with no input row, such as the transcript viewer or a picker drawn
 * in its place. Text in the conversation never reads as work: the first history item above the
 * input row ends the search.
 */
export function codexActivity(raw: readonly string[]): "busy" | "idle" | "unknown" {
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
  // least the footer: a shell's `› codex` before Codex draws has none. A highlighted numbered
  // choice is a dialog or picker, which can't say, whichever of its choices is highlighted, and
  // so is any row over a dialog's or picker's own hint, numbered or not.
  const below = rows.slice(prompt + 1, end);
  if (
    prompt < 0 ||
    (CODEX_CHOICE.test(rows[prompt]!) &&
      (below.slice(0, 3).some((row) => CODEX_NEXT_CHOICE.test(row)) ||
        choiceAbove(rows, prompt))) ||
    below.some((row) => CODEX_MENU_HINT.test(row)) ||
    !below.some((row) => row) ||
    below.some((row) => row && !/^\s/.test(row))
  )
    return "unknown";
  for (let i = prompt - 1; i >= Math.max(0, prompt - CODEX_STATUS_ROWS); i--) {
    const row = rows[i]!;
    if (CODEX_STATUS.test(row)) return "busy";
    if (CODEX_ITEM.test(row)) return "idle";
  }
  return "idle";
}

/**
 * Whether a sibling choice sits right over the highlighted one, as when the last is highlighted:
 * Codex's input row always has a blank row over it.
 */
function choiceAbove(rows: readonly string[], at: number): boolean {
  for (let i = at - 1; i >= Math.max(0, at - CODEX_CHOICES_ABOVE) && rows[i]; i--)
    if (CODEX_NEXT_CHOICE.test(rows[i]!)) return true;
  return false;
}
