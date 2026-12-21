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

function isAntigravity(agent: string | undefined): boolean {
  const name = agent?.trim().toLowerCase() ?? "";
  return name === "agy" || name === "antigravity";
}

/** Rows from the bottom the input box, its tray and footer can take. */
const ROWS = 40;
const RULE = /^─{12,}$/;
const PROMPT = /^>(?:\s|$)/;
/** `⣻  Delegating...`, `⣟  Running command... 5s`: a braille spinner, its words, its timer. */
const SPINNER = /^[\u2801-\u28ff]\s+\S.{0,46}?(?:\.\.\.|…)(?:\s+\d[\dhms ]{0,12})?$/u;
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
  for (let i = top - 1; i >= Math.max(start, top - 4); i--) {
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
