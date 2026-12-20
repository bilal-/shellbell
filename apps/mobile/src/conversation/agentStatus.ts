/**
 * The agent's own status line, read from the terminal screen the phone already receives while
 * Chat is showing. Readers are deliberately narrow: a line counts only when it has the agent's
 * shape and its "esc to interrupt" hint or a running timer, and anything unsure reads as nothing.
 * Screen text is read here and shown on this phone only; it is never sent anywhere.
 */

export interface AgentStatus {
  /** What the agent says it is doing, such as `Cogitating…` or `Working`. */
  readonly label: string;
  /** The agent's own elapsed time, when its line shows one. */
  readonly seconds: number | null;
  /** The rest of its line worth showing, such as `↑ 1.2k tokens`. */
  readonly detail: string | null;
  /** Something going wrong while it works, such as an API error it is retrying. */
  readonly problem?: string;
}

/** How far up from the bottom of the screen a status line may sit (Claude's box and hints). */
const ROWS = 15;
const LABEL_MAX = 48;
const DETAIL_MAX = 48;

/** `12s`, `1m 5s`, `2h 3m 4s`. */
const DURATION = /^(?:(\d{1,3})h\s*)?(?:(\d{1,3})m\s*)?(\d{1,3})s$/;
const INTERRUPT = /^esc to (?:interrupt|cancel)$/i;

function seconds(text: string): number | null {
  const match = DURATION.exec(text.trim());
  if (!match) return null;
  return Number(match[1] ?? 0) * 3600 + Number(match[2] ?? 0) * 60 + Number(match[3]);
}

/**
 * The bracketed part of a status line: its timer, the interrupt hint and anything else. `null`
 * unless it carries the hint or a timer, which is what makes it a status rather than prose.
 */
function inner(parts: string[]): { seconds: number | null; detail: string | null } | null {
  let time: number | null = null;
  let hint = false;
  const rest: string[] = [];
  for (const raw of parts) {
    const part = raw.trim();
    if (!part) continue;
    if (INTERRUPT.test(part)) hint = true;
    else if (time === null && seconds(part) !== null) time = seconds(part);
    else rest.push(part);
  }
  if (!hint && time === null) return null;
  const detail = rest.join(" · ");
  return {
    seconds: time,
    detail: detail && detail.length <= DETAIL_MAX ? detail : null,
  };
}

/** Claude Code: `✻ Cogitating… (12s · ↑ 1.2k tokens · esc to interrupt)`. */
const CLAUDE = /^[·✢✳✶✻✽*]\s+(\S[^()]{0,60}?…)\s*\(([^()]*)\)\s*$/u;

function readClaude(line: string): AgentStatus | null {
  const match = CLAUDE.exec(line);
  if (!match) return null;
  const parts = inner(match[2]!.split("·"));
  return parts && match[1]!.length <= LABEL_MAX ? { label: match[1]!, ...parts } : null;
}

/** Codex: `• Working (8s • esc to interrupt)`, and older `Working (34s, esc to interrupt)`. */
const CODEX = /^(?:[•◦·]\s+)?([A-Z][A-Za-z]+(?: [a-z]+){0,3})\s*\(([^()]*)\)\s*$/;

function readCodex(line: string): AgentStatus | null {
  const match = CODEX.exec(line);
  if (!match) return null;
  const parts = inner(match[2]!.split(/[•,]/));
  // Codex always prints its interrupt hint; a bare word and timer could be anything.
  return parts && /esc to interrupt/i.test(match[2]!) ? { label: match[1]!, ...parts } : null;
}

/** Claude Code under its spinner: `⎿ API Error (Overloaded) · Retrying in 7 seconds… (attempt 3/10)`. */
const CLAUDE_RETRY =
  /^(?:⎿\s*)?(API Error(?: \([^()]{1,40}\))?(?::[^·]{1,60})? · Retrying in \d{1,4} seconds?…?(?: \(attempt \d{1,3}\/\d{1,3}\))?)$/;
const PROBLEMS: Readonly<Record<string, RegExp>> = { claude: CLAUDE_RETRY };

const READERS: Readonly<Record<string, (line: string) => AgentStatus | null>> = {
  claude: readClaude,
  codex: readCodex,
};

/**
 * Antigravity: `⣻  Delegating...` with a braille spinner, the line just above its input box (a
 * `└` line of detail may sit between). Its timer, when shown, follows; else the bar uses the session's.
 */
const AGY = /^[\u2801-\u28ff]\s+(\S[^\n]{0,46}?)(?:\.\.\.|…)(?:\s+(\d[\dhms ]{0,12}))?$/u;
const RULE = /^─{12,}$/;
/** Rows from the bottom its line can sit: the box, the tray of running agents, its footer. */
const AGY_ROWS = 30;

function readAgy(rows: readonly string[]): AgentStatus | null {
  for (let i = rows.length - 1, seen = 0; i >= 0 && seen < AGY_ROWS; i--, seen++) {
    const match = AGY.exec(rows[i]!.trim());
    if (!match) continue;
    // Only the line right above the box: the next rule within two rows, else it's prose.
    const below = rows.slice(i + 1, i + 4).map((row) => row.trim());
    const rule = below.findIndex((row) => RULE.test(row));
    if (rule < 0 || below.slice(0, rule).some((row) => row && !row.startsWith("└"))) continue;
    // Its own timer, when it shows one: `⣟  Thinking... 5s`.
    const time = match[2] === undefined ? null : seconds(match[2]);
    if (match[2] !== undefined && time === null) continue;
    return { label: `${match[1]!.trimEnd()}…`, seconds: time, detail: null };
  }
  return null;
}

/** What the agent's own footer says about the session: model, context used and branch. */
export interface AgentFooter {
  readonly model: string;
  /** Such as `74% (375k/1M)`. */
  readonly context: string | null;
  readonly branch: string | null;
}

const FOOTER_ROWS = 3;
const CONTEXT = /(?:^|\s)(\d{1,3})%\s+(\d{1,4}(?:\.\d)?[kM]?\/\d{1,4}(?:\.\d)?[kM]?)$/;
const BRANCH = /⎇\s+([^\s│]{1,60})/;

/**
 * Antigravity's footer, its last line: `◐ Model · mode │ ━━── 74% 375k/1M │ dir ⎇ main *3 │ …`.
 * Only the model, the context and the branch are kept; the account and the rest are left out.
 */
function readAgyFooter(rows: readonly string[]): AgentFooter | null {
  for (let i = rows.length - 1, seen = 0; i >= 0 && seen < FOOTER_ROWS; i--) {
    const line = rows[i]!.trim();
    if (!line) continue;
    seen++;
    const parts = line.split("│").map((part) => part.trim());
    if (parts.length < 3) continue;
    const model = /^[◐◑◒◓○●◌]\s+(\S.{0,47})$/u.exec(parts[0]!)?.[1]?.trim();
    const context = parts.map((part) => CONTEXT.exec(part)).find(Boolean);
    // The context gauge is what makes it the footer and not a table row.
    if (!model || !context) continue;
    const branch = parts.map((part) => BRANCH.exec(part)?.[1]).find(Boolean) ?? null;
    return { model, context: `${context[1]}% (${context[2]})`, branch };
  }
  return null;
}

const FOOTERS: Readonly<Record<string, (rows: readonly string[]) => AgentFooter | null>> = {
  agy: readAgyFooter,
};

/** The agent's footer at the bottom of the screen, or `null` when none reads as one. */
export function readAgentFooter(
  kind: string | undefined,
  rows: readonly string[],
): AgentFooter | null {
  const key = kind?.trim().toLowerCase() ?? "";
  const read = Object.hasOwn(FOOTERS, key) ? FOOTERS[key] : undefined;
  return read ? read(rows) : null;
}

/** A footer as one short line: `Gemini 3 Pro · 74% context (375k/1M) · ⎇ main`. */
export function footerLine(footer: AgentFooter | null): string | null {
  if (!footer) return null;
  return [
    footer.model,
    footer.context && `${footer.context.replace(" (", " context (")}`,
    footer.branch && `⎇ ${footer.branch}`,
  ]
    .filter(Boolean)
    .join(" · ");
}

/** The agent's status line near the bottom of the screen, or `null` when none reads as one. */
export function readAgentStatus(
  kind: string | undefined,
  rows: readonly string[],
): AgentStatus | null {
  const key = kind?.trim().toLowerCase() ?? "";
  if (key === "agy") return readAgy(rows);
  const read = Object.hasOwn(READERS, key) ? READERS[key] : undefined;
  if (!read) return null;
  const problemLine = Object.hasOwn(PROBLEMS, key) ? PROBLEMS[key] : undefined;
  let problem: string | undefined;
  for (let i = rows.length - 1, seen = 0; i >= 0 && seen < ROWS; i--, seen++) {
    const line = rows[i]!.trim();
    if (!line) continue;
    problem ??= problemLine?.exec(line)?.[1];
    const status = read(line);
    if (status) return problem ? { ...status, problem } : status;
  }
  return problem ? { label: "Retrying…", seconds: null, detail: null, problem } : null;
}

/** `12s`, `1m 05s`, `1h 02m`: short enough for the bar, steady enough not to jitter. */
export function formatElapsed(total: number): string {
  const s = Math.max(0, Math.floor(total));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, "0")}s`;
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}m`;
}

/**
 * How many tasks the agent's own footer says run in the background: Claude Code's
 * `· 3 background tasks ·` mode line, Codex's `2 background terminals running`. Null when the
 * bottom of the screen says nothing about it.
 */
const BACKGROUND: Readonly<Record<string, RegExp>> = {
  claude: /(?:^|·)\s*(\d{1,3}) background tasks?\s*(?:·|$)/,
  codex: /^(?:[•◦·]\s+)?(\d{1,3}) background terminals? running\b/,
};
export function readBackgroundCount(
  kind: string | undefined,
  rows: readonly string[],
): number | null {
  const key = kind?.trim().toLowerCase() ?? "";
  const pattern = Object.hasOwn(BACKGROUND, key) ? BACKGROUND[key] : undefined;
  if (!pattern) return null;
  for (let i = rows.length - 1, seen = 0; i >= 0 && seen < ROWS; i--, seen++) {
    const match = pattern.exec(rows[i]!.trim());
    if (match) return Number(match[1]);
  }
  return null;
}

/** One piece of background work the agent's own terminal tray lists as running now. */
export interface TrayItem {
  /** What it is, named as Chat names the call that started it, such as `Subagent · role — task`. */
  readonly title: string;
  /** What it is doing now, when the tray says, such as `Running command`. */
  readonly activity?: string;
  /** How long it has run, when the tray says. */
  readonly seconds?: number;
  /** A key to find the call that started it among Chat's rows: its role or schedule, folded. */
  readonly match: string;
}

/** Letters and digits only, lower-case: `Data Integrity Red-Teamer` and `data-integrity-red-teamer` alike. */
export function foldName(text: string): string {
  return text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
}

/** How far up from the bottom the tray may reach; it grows with every running item. */
const TRAY_ROWS = 24;
/** agy: `● [12:23:26] cron (every 20 minutes) running`. */
const AGY_CRON = /^●\s+\[\d{1,2}:\d{2}(?::\d{2})?\]\s+(cron \([^()]{1,60}\))\s+running$/;
/**
 * agy: `● Agent(role: Title …) · Gemini Neon  Running command · 6m14s`; the model is required. A
 * title can hold brackets of its own, cut open by the tray (`Civic Researcher (Dat...)`), so the
 * call ends at the first `) · ` rather than at a matching bracket. No `)` before it is followed by
 * a space, which keeps prose such as `Agent(x) started (y) · now` out.
 */
const AGY_AGENT =
  /^●\s+Agent\(((?:[^)]|\)(?!\s)){1,160}?)\)\s+·\s+([^·\s][^·]{0,40}?)(?:\s{2,}(\S.{0,120}))?$/;
/** A trailing elapsed time on an activity: `Running command · 6m14s`. */
const TRAILING_TIME = /^(.*?)\s*·\s*((?:\d{1,3}h\s*)?(?:\d{1,3}m\s*)?\d{1,3}s)$/;

function readAgyTray(line: string): TrayItem | null {
  const cron = AGY_CRON.exec(line);
  if (cron) return { title: `Schedule · ${cron[1]!}`, match: foldName(cron[1]!) };
  const agent = AGY_AGENT.exec(line);
  if (!agent) return null;
  const inside = agent[1]!.trim();
  const colon = inside.indexOf(":");
  const role = (colon < 0 ? inside : inside.slice(0, colon)).trim();
  const task = colon < 0 ? "" : inside.slice(colon + 1).trim();
  if (!role) return null;
  let activity = agent[3]?.trim() || undefined;
  let time: number | null = null;
  const timed = activity ? TRAILING_TIME.exec(activity) : null;
  if (timed) {
    time = seconds(timed[2]!);
    activity = timed[1]!.trim() || undefined;
  } else if (activity && seconds(activity) !== null) {
    time = seconds(activity);
    activity = undefined;
  }
  return {
    title: task ? `Subagent · ${role} — ${task}` : `Subagent · ${role}`,
    ...(activity && { activity }),
    ...(time !== null && { seconds: time }),
    match: foldName(role),
  };
}

const TRAYS: Readonly<Record<string, (line: string) => TrayItem | null>> = { agy: readAgyTray };

/**
 * What the agent's own terminal tray lists as running in the background, top to bottom: agy's
 * subagents and schedules. Null when the agent has no tray this reads, or none is on screen.
 */
export function readRunningTray(
  kind: string | undefined,
  rows: readonly string[],
): TrayItem[] | null {
  const key = kind?.trim().toLowerCase() ?? "";
  const read = Object.hasOwn(TRAYS, key) ? TRAYS[key] : undefined;
  if (!read) return null;
  const found: TrayItem[] = [];
  for (let i = Math.max(0, rows.length - TRAY_ROWS); i < rows.length; i++) {
    const item = read(rows[i]!.trim());
    if (item) found.push(item);
  }
  return found.length ? found : null;
}
