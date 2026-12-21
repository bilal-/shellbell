import { isTerminalRule } from "@shellbell/protocol";
/** How many of the terminal's latest changed lines show under a running step. */
export const LIVE_TAIL_LINES = 3;
const LINE_MAX = 160;

/** Box edges an agent draws around its input, and rows drawn only with rules. */
const EDGE = /^[│┃║▌▐]\s?|\s?[│┃║▌▐]$/gu;
/**
 * A spinner or progress line with its own timer: Claude's `✶ Infusing… (35s · ↓ 494 tokens)`,
 * a tool's `⎿ Running… (28s · 7 lines)`, or that timer alone where the line wrapped. Plain
 * output such as `Tests passed (3s)` doesn't end its words with `…`, so it stays.
 */
const TIMER_LINE =
  /^(?:[^\p{L}\p{N}\s(]\s*)?(?:\S[^()]{0,60}?…\s*)?\((?:\d{1,3}h\s*)?(?:\d{1,3}m\s*)?\d{1,3}s(?:\s*[·•,][^()]*)?\)\s*$/u;
/** Claude's tray of background agents under its box: `○ general-purpose (+1)   Running…`. */
const AGENT_TRAY = /^[○◯●◉]\s+[\w.-]+ \(\+\d{1,3}\)(?:\s|$)/u;
/** The agent's footer counts and modes: `· 3 background tasks ·`, `⏵⏵ accept edits on`. */
const FOOTER = /(?:^|·)\s*\d{1,3} background (?:tasks?|terminals?)\b|^⏵/u;
/** How far up from the bottom the agent's input prompt may sit, under its footer and tray. */
const PROMPT_ROWS = 25;
const PROMPT = /^[>›❯](?:\s|$)/u;
/** Claude Code's hint under a running shell command: `(ctrl+b to run in background)`. */
const KEY_HINT = /^\(?\s*ctrl\+\w+ to [^()]{1,60}\)?$/iu;
/** Claude Code's echo of the running shell command with its own timer: `⎿  $ sleep 40 (9s)`. */
const COMMAND_ECHO = /^(?:⎿\s*)?\$\s.+\s\((?:\d{1,3}h\s*)?(?:\d{1,3}m\s*)?\d{1,3}s\)$/u;
/**
 * Claude Code's call header, `⏺ Bash(sleep 40)`: the step row already says it. Its newer words,
 * `⏺ Wait 40 seconds`, are known by the tool's `⎿` row under them; a message, `⏺ The migration
 * failed`, has none.
 */
const CALL_HEADER = /^⏺\s+[\w.-]+\(/u;
const MARK = /^⏺(?:\s|$)/u;
const TOOL_RESULT = /^⎿/u;
/**
 * What Claude's running step is doing with its ticking time after it, sometimes behind an emoji:
 * `🟨 Waiting 40 seconds · 24s`. Shown as its words alone, so one activity is one line. Only
 * Claude draws these, at the screen's left edge; another agent's `Integration tests · 12s`, or
 * a tool's indented output, is output and kept whole.
 */
const TIMED_ACTIVITY =
  /^(?:\p{Extended_Pictographic}\uFE0F?\s+)?(\S.*?)\s+·\s+(?:\d{1,3}h\s*)?(?:\d{1,3}m\s*)?\d{1,3}s$/u;

/**
 * Whether a screen row is the agent's own chrome rather than output: its input box, prompt,
 * hints, or its status line (which changes every second and has its own bar).
 */
function chrome(line: string): boolean {
  return (
    isTerminalRule(line) ||
    /^[>›❯]\s*$/u.test(line) ||
    /^[>›❯]\s/u.test(line) ||
    /esc to (?:interrupt|cancel)/i.test(line) ||
    /^\?\s+for shortcuts/i.test(line) ||
    TIMER_LINE.test(line) ||
    AGENT_TRAY.test(line) ||
    FOOTER.test(line)
  );
}

/**
 * The screen above the agent's input: its prompt row and the rule drawn over it, and everything
 * below (hints, mode line, its tray of background work), are the agent's chrome, not output.
 * The lowest prompt row near the bottom with a rule beside it marks it; without one the
 * screen is kept whole.
 */
export function outputRows(rows: readonly string[]): readonly string[] {
  for (let i = rows.length - 1; i >= 0 && i >= rows.length - PROMPT_ROWS; i--) {
    const line = rows[i]!.replace(EDGE, "").trim();
    if (!PROMPT.test(line)) continue;
    // A prompt-like output line, such as a quote, has no box rule beside it.
    const rule = (row: string | undefined) => !!row?.trim() && isTerminalRule(row.trim());
    if (rule(rows[i - 1])) return rows.slice(0, i - 1);
    if (rule(rows[i + 1])) return rows.slice(0, i);
  }
  return rows;
}

/** Which agent draws the screen, for the filters only one agent needs. */
export interface TailAgent {
  /** Claude Code: its call headers and timed activity rows are its chrome. */
  claude?: boolean;
}

/**
 * A screen row as the tail would show it, or `null` for blank rows and the agent's chrome.
 * `next` is the row under it, which tells Claude's call header from its message.
 */
export function tailLine(raw: string, agent: TailAgent = {}, next?: string): string | null {
  const unboxed = raw.replace(EDGE, "");
  const trimmed = unboxed.trim();
  if (!trimmed || chrome(trimmed)) return null;
  let line = trimmed;
  if (agent.claude) {
    if (CALL_HEADER.test(trimmed) || KEY_HINT.test(trimmed) || COMMAND_ECHO.test(trimmed))
      return null;
    if (MARK.test(trimmed) && TOOL_RESULT.test(next?.replace(EDGE, "").trim() ?? "")) return null;
    if (!/^\s/u.test(unboxed)) line = TIMED_ACTIVITY.exec(trimmed)?.[1] ?? trimmed;
  }
  return line.length > LINE_MAX ? `${line.slice(0, LINE_MAX - 1)}…` : line;
}

/** Every row of a screen as the tail would show it, in order. */
function screenLines(rows: readonly string[], agent: TailAgent): string[] {
  const lines: string[] = [];
  const output = outputRows(rows);
  output.forEach((raw, index) => {
    const line = tailLine(raw, agent, output[index + 1]);
    if (line) lines.push(line);
  });
  return lines;
}

/**
 * Lines on `after` that weren't on `before`: what the terminal just printed. A row redrawn with
 * the same words, such as a ticking timer, and lines moved up as the output scrolls aren't news;
 * a line printed again, even as an earlier copy scrolls away, is.
 */
export function changedLines(
  before: readonly string[] | null,
  after: readonly string[],
  agent: TailAgent = {},
): string[] {
  if (!before) return [];
  const old = screenLines(before, agent);
  const now = screenLines(after, agent);
  // Output that only grew or scrolled: the new screen starts with the end of the old one, in
  // order, and what follows it is new.
  for (let shift = 0; shift < old.length; shift++) {
    const kept = old.length - shift;
    if (kept > now.length) continue;
    let same = true;
    for (let i = 0; i < kept && same; i++) same = old[shift + i] === now[i];
    if (same) return now.slice(kept);
  }
  // Rows redrawn in place: a line is new when the screen shows it more often than before.
  const seen = new Map<string, number>();
  for (const line of old) seen.set(line, (seen.get(line) ?? 0) + 1);
  const changed: string[] = [];
  for (const line of now) {
    const left = seen.get(line) ?? 0;
    if (left > 0) seen.set(line, left - 1);
    else changed.push(line);
  }
  return changed;
}

/** How long after a secret is sent the screen stays private, while its echo settles. */
export const SECRET_SETTLE_MS = 2000;
/**
 * Lines seen while the screen was private, never shown later; bounded per screen by forgetting
 * the ones seen longest ago, so what was private most recently, such as a secret's echo, stays.
 */
export const PRIVATE_LINES_MAX = 400;

/**
 * The tail after new lines: the latest three, oldest first, so the newest is the terminal's
 * newest state even when it repeats an older line. A line right after the same line, such as
 * one activity drawn twice on screen, shows once. Unchanged input keeps its identity.
 */
export function nextTail(tail: readonly string[], changed: readonly string[]): readonly string[] {
  const fresh: string[] = [];
  for (const line of changed) if (line !== (fresh.at(-1) ?? tail.at(-1))) fresh.push(line);
  if (fresh.length === 0) return tail;
  const next = [...tail, ...fresh].slice(-LIVE_TAIL_LINES);
  return next.length === tail.length && next.every((line, i) => line === tail[i]) ? tail : next;
}

/** What the live tail remembers across screens of one session. */
export interface TailMemory {
  /** The screen's rows as given, and as the tail reads them. */
  source: readonly string[] | null;
  rows: readonly string[] | null;
  tail: readonly string[];
  step: string | null;
  /** Lines seen while the screen was private; none of them is ever shown. */
  unseen: Set<string>;
}

export function newTailMemory(): TailMemory {
  return { source: null, rows: null, tail: [], step: null, unseen: new Set() };
}

/**
 * The tail to show under the running step after the screen's latest rows, updating `memory`.
 * While the screen is private nothing is shown and every line on it is remembered, so it can't
 * enter the tail later, even scrolled to another row. A new step starts its own tail.
 * `display` is an agent's own reading of its rows, such as blanking its spinner; private lines
 * are remembered from the rows as given, since a row it blanks now can show later.
 */
export function advanceTail(
  memory: TailMemory,
  input: {
    rows: readonly string[] | null;
    private: boolean;
    working: boolean;
    step: string | null;
    display?: (rows: readonly string[]) => readonly string[];
  } & TailAgent,
): readonly string[] {
  if (input.step !== memory.step) {
    memory.step = input.step;
    if (memory.tail.length) memory.tail = [];
  }
  if (!input.working && memory.tail.length) memory.tail = [];
  // Private rows are remembered even when they were read before the screen turned private.
  if (input.rows && (input.rows !== memory.source || input.private)) {
    const rows = input.display ? input.display(input.rows) : input.rows;
    if (input.private) {
      // Each row as given and as the agent's tail reads it, plain or with its own filters, so a
      // filter that changes a row, such as cutting a key hint, can't let it by later.
      const lines = [input.rows, rows].flatMap((screen) =>
        screen.flatMap((raw, index) => [tailLine(raw), tailLine(raw, input, screen[index + 1])]),
      );
      for (const line of lines) {
        if (!line) continue;
        // Newest last: a full memory forgets the line seen longest ago, never the one on screen.
        memory.unseen.delete(line);
        memory.unseen.add(line);
        for (const oldest of memory.unseen) {
          if (memory.unseen.size <= PRIVATE_LINES_MAX) break;
          memory.unseen.delete(oldest);
        }
      }
    } else if (input.working)
      memory.tail = nextTail(
        memory.tail,
        changedLines(memory.rows, rows, input).filter((line) => !memory.unseen.has(line)),
      );
    memory.source = input.rows;
    memory.rows = rows;
  }
  if (input.private && memory.tail.length) memory.tail = [];
  return memory.tail;
}
