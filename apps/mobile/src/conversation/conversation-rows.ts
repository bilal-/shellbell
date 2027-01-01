import type { ConversationWireEntry } from "@shellbell/protocol";
import { foldName, type TrayItem } from "./agentStatus";

type Entry = Readonly<ConversationWireEntry>;

/** How work the agent sent to the background stands, as the newest row about it says. */
export type JobState = "running" | "finished" | "failed" | "stopped";

/** One tool call and the result that answered it, when the result has arrived. */
export interface ConversationStep {
  readonly key: string;
  readonly call: Entry | null;
  readonly result: Entry | null;
  readonly failed: boolean;
  /** The owner refused it on the agent's prompt, so it never ran; never `failed` too. */
  readonly declined?: boolean;
  /** The call sent its work to the background, and how that work stands now. */
  readonly job?: JobState;
}
export type ConversationRow =
  | {
      readonly kind: "user" | "assistant" | "notice";
      readonly key: string;
      readonly entry: Entry;
    }
  | {
      readonly kind: "question";
      readonly key: string;
      readonly entry: Entry;
      /** What the owner chose, once the agent's menu was answered. */
      readonly answer?: string;
    }
  | { readonly kind: "summary"; readonly key: string; readonly entry: Entry }
  /** The agent's proposed plan, as a Markdown card. */
  | { readonly kind: "plan"; readonly key: string; readonly entry: Entry }
  /** The agent's plan or todo list, as a checklist; only the newest one shows. */
  | { readonly kind: "checklist"; readonly key: string; readonly entry: Entry }
  | {
      readonly kind: "work";
      readonly key: string;
      readonly steps: readonly ConversationStep[];
      readonly title: string;
      readonly failed: number;
      /** Steps the owner refused, which never ran. */
      readonly declined: number;
      /** The turn moved on: a call here still without a result never got one. */
      readonly settled: boolean;
      /** Steps whose work still runs in the background. */
      readonly background: number;
    };

/** The lines agents end a turn with: how long it took, or that it was stopped. */
const TURN_ENDS = /^(?:Worked for |Interrupted$)/;

/** Thinking the computer titled with its summary, such as `Thinking · 7.1s · Weighing it`. */
const SUMMARIZED_THOUGHT = /^Thinking · \S/;
const WORK = new Set<ConversationWireEntry["kind"]>(["tool-call", "tool-result", "group"]);

/** The tool name before ` · `, which the computer puts ahead of each call's summary. */
export function stepTool(entry: Entry | null): string {
  return entry?.text.split(" · ", 1)[0]?.trim() ?? "";
}

/**
 * What each tool name stands for, across the agents' own names. Names are compared lower-case
 * with underscores as spaces, so `run_command` and Antigravity's `Run command` match alike.
 */
const VERBS: readonly [RegExp, string, string][] = [
  [
    /^(bash|bashoutput|killshell|shell|shell command|exec command|exec|local shell|run|run command|command status|write stdin|terminal)$/,
    "ran 1 command",
    "ran # commands",
  ],
  [/^(read|read file|view|view file|notebookread|cat)$/, "read 1 file", "read # files"],
  [
    /^(edit|multiedit|write|write file|write to file|replace file content|multi replace file content|edit file|notebookedit|apply patch|str replace|create|add|delete)$/,
    "edited 1 file",
    "edited # files",
  ],
  [
    /^(grep|grep search|glob|search|find|find by name|ls|list|list dir|tool search)$/,
    "searched once",
    "searched # times",
  ],
  [
    /^(webfetch|websearch|web search|search web|read url content|fetch)$/,
    "looked up 1 page",
    "looked up # pages",
  ],
  [/^(task|agent|subagent|subagent activity|related work)$/, "ran 1 subagent", "ran # subagents"],
  [/^background task\b/, "ran 1 background task", "ran # background tasks"],
  [/^schedule$/, "scheduled 1 job", "scheduled # jobs"],
  [
    /^(taskstop|killshell|killbash|taskoutput|manage task)$/,
    "managed 1 background task",
    "managed # background tasks",
  ],
  [
    /^(todowrite|todos|update plan|updated plan|update steps|taskcreate|taskupdate)$/,
    "updated the plan",
    "updated the plan",
  ],
  [/^message agent$/, "messaged 1 agent", "messaged # agents"],
  [/^view image$/, "viewed 1 image", "viewed # images"],
  [/^agent message$/, "1 agent message", "# agent messages"],
  [/^agent finished$/, "1 agent finished", "# agents finished"],
  [/^thinking$/, "thought", "thought"],
];

/** The kinds of tool step Chat colours: running commands, reading, editing, searching, the web. */
export type StepKind = "run" | "read" | "edit" | "search" | "web" | "other";
const KINDS: readonly StepKind[] = ["run", "read", "edit", "search", "web"];

/** What kind of step a call is, from its tool name across the agents' own names. */
export function stepKind(entry: Entry | null): StepKind {
  const tool = stepTool(entry);
  const name = tool.toLowerCase().replace(/_/g, " ").trim();
  const index = VERBS.findIndex(([pattern]) => pattern.test(name));
  return KINDS[index] ?? "other";
}

/**
 * A step's detail that reads as a diff: lines starting `+` or `-` alongside a diff header
 * (`@@`, `---`, `+++`) or, for an edit step, at least one added or removed line.
 */
export function isDiff(text: string | undefined, kind: StepKind): boolean {
  if (!text) return false;
  const lines = text.split("\n");
  const changed = lines.some((line) => /^[+-](?![+-]{2} )/.test(line));
  if (!changed) return false;
  return kind === "edit" || lines.some((line) => /^(?:@@ |--- |\+\+\+ )/.test(line));
}

/**
 * An edit's `+n −m` at the end of its title, as the computer writes it, split off so it can be
 * coloured; null when the title has none.
 */
export function diffCounts(
  title: string,
): { title: string; added: number; removed?: number } | null {
  const match = / · \+(\d+)(?: −(\d+))?$/.exec(title);
  if (!match) return null;
  return {
    title: title.slice(0, match.index),
    added: Number(match[1]),
    ...(match[2] !== undefined && { removed: Number(match[2]) }),
  };
}

/**
 * How a step's title is cut to fit its line. A file's title keeps the tool name and the file
 * name whole and shortens only the folders between; anything else keeps its start, as a
 * command's start says what it runs, and a command may take two lines.
 */
export type TitleCut =
  | {
      readonly kind: "path";
      /** The tool name, such as `Read file`. */
      readonly tool: string;
      /** The folders, ending in `/`, which give way first. */
      readonly folder: string;
      /** The file name, and anything after it but an edit's counts. */
      readonly file: string;
    }
  | { readonly kind: "text"; readonly lines: 1 | 2 };

export function titleCut(title: string, kind: StepKind): TitleCut {
  const body = diffCounts(title)?.title ?? title;
  const split = body.indexOf(" · ");
  if ((kind === "read" || kind === "edit") && split > 0) {
    const path = body.slice(split + 3);
    const slash = path.lastIndexOf("/");
    if (!path.includes(" · ") && slash > 0 && slash < path.length - 1)
      return {
        kind: "path",
        tool: body.slice(0, split),
        folder: path.slice(0, slash + 1),
        file: path.slice(slash + 1),
      };
  }
  return { kind: "text", lines: kind === "run" ? 2 : 1 };
}

/** How many lines a diff adds and removes, leaving its `---`/`+++` headers out. */
export function diffLineCounts(text: string): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const line of text.split("\n"))
    if (line.startsWith("+") && !line.startsWith("+++ ")) added++;
    else if (line.startsWith("-") && !line.startsWith("--- ")) removed++;
  return { added, removed };
}

/**
 * Whether a result's diff shows the same change as its call's: every line it adds or removes is
 * one the call adds or removes. Results carry no call ID, so parallel edits answered out of order
 * would otherwise show one file's patch under another's call.
 */
export function sameChange(call: string, result: string): boolean {
  const changed = (text: string) =>
    text.split("\n").filter((line) => /^[+-]/.test(line) && !/^(?:\+\+\+|---) /.test(line));
  const ours = changed(call);
  const set = new Set(ours);
  // A whole-file write only adds lines; the file's old lines it replaced can't be checked.
  const writes = !ours.some((line) => line.startsWith("-"));
  const theirs = changed(result);
  return (
    theirs.length > 0 && theirs.every((line) => set.has(line) || (writes && line.startsWith("-")))
  );
}

/**
 * Which of a step's details read as diffs. The agent's own `patch`, with its line numbers,
 * stands in for the call's diff when it shows this call's change and arrived whole. A `foreign`
 * patch is for another call, from parallel edits answered out of order, and isn't shown at all.
 */
export function stepDiffs(
  step: ConversationStep,
  kind: StepKind,
): { detailsDiff: boolean; patch: boolean; foreign: boolean } {
  const details = step.call?.detail;
  const output = step.result?.detail;
  const detailsDiff = !!details && isDiff(details, kind);
  const resultDiff = !!output && isDiff(output, kind);
  const same = resultDiff && detailsDiff && sameChange(details!, output!);
  const patch =
    resultDiff && (!detailsDiff || (same && (!step.result?.truncated || !!step.call?.truncated)));
  return { detailsDiff, patch, foreign: resultDiff && detailsDiff && !same };
}

/** A result's own line, such as how a subagent ended; null for the plain result and error. */
export function stepOutcome(entry: Entry | null): string | null {
  // A refusal shows as the step's own mark, not as a line under it.
  if (entry?.kind !== "tool-result" || entry.declined) return null;
  return entry.text === "Tool result" || entry.text === "Tool error" ? null : entry.text;
}

/** A tool call still waiting for its result; one-line work steps never get one. */
export function stepWaiting(step: ConversationStep): boolean {
  return step.call?.kind === "tool-call" && !step.result;
}

/**
 * Where a step stands: `running` while the agent works on it; `background` while work it sent
 * there goes on; `none` when its result never came, because the turn moved on or the agent is
 * idle; `pending` when nothing says which, such as while the agent waits for an answer;
 * `declined` when the owner refused it; else `done` or `failed`.
 */
export type StepState =
  | "running"
  | "background"
  | "none"
  | "pending"
  | "done"
  | "failed"
  | "declined";
export function stepState(
  step: ConversationStep,
  context: {
    /** The agent is working now. */
    readonly working: boolean;
    /** The agent is idle: its turn is over. */
    readonly idle: boolean;
    /** The turn moved on past the step's row. */
    readonly settled: boolean;
  },
): StepState {
  if (step.job === "running") return "background";
  if (stepWaiting(step)) {
    if (context.settled || context.idle) return "none";
    return context.working ? "running" : "pending";
  }
  if (step.declined) return "declined";
  return step.failed ? "failed" : "done";
}

/** What a background step's line says about its work, by how it stands. */
export const JOB_OUTCOMES: Readonly<Record<JobState, string>> = {
  running: "Running in the background",
  finished: "Finished in the background",
  failed: "Failed in the background",
  stopped: "Stopped",
};

/** How each background job stands, by its key: the newest entry about it wins. */
export function jobStates(entries: readonly Entry[]): Map<string, JobState> {
  const jobs = new Map<string, JobState>();
  for (const entry of entries)
    if (entry.job && entry.jobState)
      jobs.set(entry.job, entry.jobState === "started" ? "running" : entry.jobState);
  return jobs;
}

/** One piece of work still running in the background: its step's title and start time. */
export interface RunningWork {
  readonly key: string;
  readonly title: string;
  readonly at?: number;
}
/** What still runs in the background, oldest first, from built rows. */
export function runningWork(rows: readonly ConversationRow[]): RunningWork[] {
  const found: RunningWork[] = [];
  for (const row of rows)
    if (row.kind === "work")
      for (const step of row.steps)
        if (step.job === "running")
          found.push({
            key: step.key,
            title: step.call?.text ?? step.result?.text ?? "Background task",
            ...(step.call?.at !== undefined && { at: step.call.at }),
          });
  return found;
}

/** The titles of work sent to the background that has since ended, from built rows. */
export function endedWork(rows: readonly ConversationRow[]): string[] {
  const found: string[] = [];
  for (const row of rows)
    if (row.kind === "work")
      for (const step of row.steps)
        if (step.job && step.job !== "running" && step.call) found.push(step.call.text);
  return found;
}

/** One line of the Running now strip: what runs, what it does now, and for how long. */
export interface RunningItem {
  readonly key: string;
  readonly title: string;
  readonly activity?: string;
  /** When it started, by the computer's record of its call; the line's time ticks from it. */
  readonly at?: number;
  /** How long the agent's own tray says it has run, when it has no recorded start. */
  readonly seconds?: number;
}

/** The names a call's title could go by in the agent's tray: a subagent's role or type, a schedule. */
function trayNames(title: string): string[] {
  const [tool, ...rest] = title.split(" · ");
  const summary = rest.join(" · ");
  if (tool === "Schedule") return [foldName(summary)];
  if (tool !== "Subagent") return [];
  const who = summary.split(" — ", 1)[0]!;
  const typed = /^(.*?)\s*\(([^()]+)\)$/.exec(who);
  return (typed ? [typed[1]!, typed[2]!] : [who]).map(foldName).filter(Boolean);
}

/**
 * Everything running now: the work Chat's rows say still runs, each with what the agent's own
 * tray says it is doing, then what the tray lists that the rows don't name, such as work begun
 * before the loaded history. Work the tray no longer lists still shows while its rows say it runs;
 * work the rows say `ended` doesn't, whatever the tray still lists.
 */
export function runningNow(
  work: readonly RunningWork[],
  tray: readonly TrayItem[] | null | undefined,
  ended: readonly string[] = [],
): RunningItem[] {
  const unmatched = [...(tray ?? [])];
  const items: RunningItem[] = work.map((item) => {
    const names = trayNames(item.title);
    const at = unmatched.findIndex((entry) => names.includes(entry.match));
    if (at < 0) return item;
    const [entry] = unmatched.splice(at, 1);
    return {
      ...item,
      ...(entry!.activity && { activity: entry!.activity }),
      ...(item.at === undefined && entry!.seconds !== undefined && { seconds: entry!.seconds }),
    };
  });
  // The tray can list a subagent for a moment after Chat's rows say it ended; the strip drops it
  // then too, so its inline line and its strip line leave together.
  const gone = new Set(ended.flatMap(trayNames));
  for (let i = unmatched.length - 1; i >= 0; i--)
    if (gone.has(unmatched[i]!.match)) unmatched.splice(i, 1);
  unmatched.forEach((entry, index) => {
    // Steady while other lines come and go: its name, and which of that name it is.
    const nth = unmatched.slice(0, index).filter((other) => other.match === entry.match).length;
    items.push({
      key: `tray:${entry.match}:${nth}`,
      title: entry.title,
      ...(entry.activity && { activity: entry.activity }),
      ...(entry.seconds !== undefined && { seconds: entry.seconds }),
    });
  });
  return items;
}

/** How many jobs the agent sent to the background still run, as far as these rows say. */
export function runningJobs(entries: readonly Entry[]): number {
  let count = 0;
  for (const state of jobStates(entries).values()) if (state === "running") count++;
  return count;
}

/**
 * `Ran 4 commands, read 2 files`: counts per kind of step, in first-seen order. Steps the owner
 * declined never ran, so they aren't counted; the card counts them on their own.
 */
export function workTitle(all: readonly ConversationStep[]): string {
  const steps = all.filter((step) => !step.declined);
  if (!steps.length) return "Nothing ran";
  const counts = new Map<number, number>();
  for (const step of steps) {
    const tool = stepTool(step.call);
    const name = tool.toLowerCase().replace(/_/g, " ").trim();
    let kind = VERBS.findIndex(([pattern]) => pattern.test(name));
    if (kind < 0) kind = VERBS.length;
    counts.set(kind, (counts.get(kind) ?? 0) + 1);
  }
  const parts = [...counts].map(([kind, count]) => {
    if (kind === VERBS.length) return count === 1 ? "used 1 tool" : `used ${count} tools`;
    const [, one, many] = VERBS[kind]!;
    return count === 1 ? one : many.replace("#", String(count));
  });
  const text = parts.join(", ");
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function failed(entry: Entry): boolean {
  return entry.failed === true || (entry.kind === "tool-result" && entry.text === "Tool error");
}

/** Claude Code's AskUserQuestion result: `"<question>"="<answer>"` for each question. */
const ANSWER_PAIR = /"((?:[^"\\]|\\.)*)"="((?:[^"\\]|\\.)*)"/g;

/** The answer shown for a question the owner dismissed; Chat draws it muted, unlike a choice. */
export const NOT_ANSWERED = "Not answered";

/** What Claude Code records when the owner dismisses its question. */
const DISMISSED = /\b(?:doesn't want to proceed|declined|rejected)\b/i;

/**
 * What the owner answered to each question on the agent's menu, from the result the agent
 * recorded: the chosen words where the result names them, else that it was answered. `null`
 * when the result doesn't read as the answer to these questions, such as another tool's
 * output: results carry no call ID on the wire, so it stays a work step.
 */
export function menuAnswers(result: Entry, questions: readonly Entry[]): string[] | null {
  const detail = result.detail ?? "";
  if (failed(result) || result.declined)
    return DISMISSED.test(detail) ? questions.map(() => NOT_ANSWERED) : null;
  const said = new Map<string, string>();
  for (const [, question, answer] of detail.matchAll(ANSWER_PAIR))
    said.set(question!.replace(/\\"/g, '"'), answer!.replace(/\\"/g, '"'));
  if (!questions.some((q) => said.has(q.text))) return null;
  return questions.map((q) => said.get(q.text) ?? "Answered");
}

type QuestionRow = Extract<ConversationRow, { kind: "question" }>;

/** Puts `result` on the newest unanswered menu questions when it reads as their answer. */
function answersMenu(rows: ConversationRow[], result: Entry): boolean {
  const asked = unansweredMenu(rows);
  if (!asked.length) return false;
  const answers = menuAnswers(
    result,
    asked.map((i) => (rows[i] as QuestionRow).entry),
  );
  if (!answers) return false;
  asked.forEach((i, n) => {
    rows[i] = { ...(rows[i] as QuestionRow), answer: answers[n]! };
  });
  return true;
}

/** The newest rows when they are menu questions not yet answered: their indexes, else none. */
function unansweredMenu(rows: readonly ConversationRow[]): number[] {
  const found: number[] = [];
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i]!;
    if (row.kind !== "question" || row.entry.reply !== "menu" || row.answer !== undefined) break;
    found.unshift(i);
  }
  return found;
}

/** Rows before the checklist's last step, with the entries they came from. */
interface Built {
  entries: readonly Entry[];
  rows: readonly ConversationRow[];
}
const builds = new WeakMap<readonly ConversationRow[], Built>();

/**
 * How many of the first entries, up to one of the owner's messages, gave rows that still stand:
 * the same entries as last time, with nothing after them that answers a call or reports on a job
 * of theirs. A reply being written changes only the last turn, so the turns before it, thousands
 * of rows in a long chat, need no second look.
 */
function settledEntries(before: readonly Entry[], entries: readonly Entry[]): number {
  let same = 0;
  while (same < before.length && same < entries.length && before[same] === entries[same]) same++;
  let cut = same - 1;
  while (cut > 0 && entries[cut]!.kind !== "user") cut--;
  if (cut <= 0) return 0;
  const later = new Set<string>();
  for (const list of [before, entries])
    for (let i = cut; i < list.length; i++) {
      const { link, job } = list[i]!;
      if (link) later.add(`link:${link}`);
      if (job) later.add(`job:${job}`);
    }
  if (later.size)
    for (let i = 0; i < cut; i++) {
      const { link, job } = entries[i]!;
      if ((link && later.has(`link:${link}`)) || (job && later.has(`job:${job}`))) return 0;
    }
  return cut;
}

/** Whether two rows under one key show the same thing: the same entries, in the same states. */
function unchanged(a: ConversationRow, b: ConversationRow): boolean {
  if (a.kind !== "work" || b.kind !== "work")
    return (
      a.kind === b.kind &&
      "entry" in a &&
      "entry" in b &&
      a.entry === b.entry &&
      (a.kind === "question" ? a.answer : undefined) ===
        (b.kind === "question" ? b.answer : undefined)
    );
  return (
    a.title === b.title &&
    a.failed === b.failed &&
    a.declined === b.declined &&
    a.settled === b.settled &&
    a.background === b.background &&
    a.steps.length === b.steps.length &&
    a.steps.every((step, index) => sameStep(step, b.steps[index]!))
  );
}

/** Whether two steps show the same thing: the same call and result, in the same state. */
function sameStep(a: ConversationStep, b: ConversationStep): boolean {
  return (
    a.key === b.key &&
    a.call === b.call &&
    a.result === b.result &&
    a.failed === b.failed &&
    a.declined === b.declined &&
    a.job === b.job
  );
}

/**
 * `row` with each step that stands as it did in `was` being the one from before, so a card that
 * gains a step draws only that step again.
 */
function keepSteps(was: ConversationRow, row: ConversationRow): ConversationRow {
  if (was.kind !== "work" || row.kind !== "work") return row;
  const before = new Map(was.steps.map((step) => [step.key, step]));
  return {
    ...row,
    steps: row.steps.map((step) => {
      const old = before.get(step.key);
      return old && sameStep(old, step) ? old : step;
    }),
  };
}

/**
 * Oldest-first rows: messages stand alone, and each stretch of tool steps between them
 * becomes one work row. A work row is keyed by its first step, which doesn't change as live
 * steps are added. Given the last rows, a stretch that still holds one of a work row's steps
 * keeps that row's key, so an opened row stays open when an older page adds earlier steps.
 */
export function conversationRows(
  entries: readonly Entry[],
  previous?: readonly ConversationRow[],
): ConversationRow[] {
  const last = previous && builds.get(previous);
  const cut = last ? settledEntries(last.entries, entries) : 0;
  const at = cut
    ? last!.rows.findLastIndex((row) => row.kind === "user" && row.entry === entries[cut])
    : -1;
  const kept = at > 0 ? last!.rows.slice(0, at) : [];
  const used = new Set<string>();
  for (const row of kept) if (row.kind === "work") used.add(row.key);
  const built = kept.length
    ? buildRows(entries.slice(cut), last!.rows.slice(at), used)
    : buildRows(entries, last?.rows ?? previous, used);
  // A row built again as it was is the one from before: a list draws only what it is given new.
  const before = new Map<string, ConversationRow>();
  for (const row of last?.rows.slice(kept.length) ?? []) before.set(row.key, row);
  const rows = kept.concat(
    built.map((row) => {
      const was = before.get(row.key);
      if (!was) return row;
      return unchanged(was, row) ? was : keepSteps(was, row);
    }),
  );
  // A newer plan replaces the earlier ones; one the agent cleared shows no card.
  const plan = rows.findLastIndex((row) => row.kind === "checklist");
  const cleared = plan >= 0 && "entry" in rows[plan]! && !rows[plan]!.entry.detail?.trim();
  const shown = rows.filter(
    (row, index) => row.kind !== "checklist" || (index === plan && !cleared),
  );
  builds.set(shown, { entries, rows });
  return shown;
}

/** The rows of `entries`, each checklist among them; `used` holds the work keys already taken. */
function buildRows(
  entries: readonly Entry[],
  previous: readonly ConversationRow[] | undefined,
  used: Set<string>,
): ConversationRow[] {
  // Each entry of an earlier work row, call or result, names that row: a result whose call an
  // older page brings in later still finds its card.
  const earlier = new Map<string, string>();
  for (const row of previous ?? [])
    if (row.kind === "work")
      for (const step of row.steps)
        for (const part of [step.call, step.result]) if (part) earlier.set(part.id, row.key);
  const jobs = jobStates(entries);
  /** Where each job was seen to start. */
  const starts = new Map<string, string>();
  for (const entry of entries)
    if (entry.job && entry.jobState === "started" && !starts.has(entry.job))
      starts.set(entry.job, entry.id);
  /**
   * The work a result started or ended, unless it only stopped work another step started,
   * such as a stop call's result.
   */
  const jobOf = (result: Entry): JobState | undefined => {
    if (!result.job || !result.jobState) return undefined;
    const start = starts.get(result.job);
    if (result.jobState === "stopped" && start !== undefined && start !== result.id)
      return undefined;
    return jobs.get(result.job);
  };
  const answered = (step: ConversationStep, result: Entry): ConversationStep => {
    const job = jobOf(result);
    return {
      ...step,
      result,
      failed: failed(result) || job === "failed",
      ...(result.declined && { declined: true }),
      ...(job && { job }),
    };
  };
  // A result that names its call goes under it, even when the agent's text came between them,
  // as Claude Code writes between parallel calls: each linked call's result, found up front.
  const linked = new Map<string, Entry>();
  const calls = new Set<string>();
  for (const entry of entries)
    if (entry.kind === "tool-call" && entry.link) calls.add(entry.link);
    else if (entry.kind === "tool-result" && entry.link && calls.has(entry.link))
      if (!linked.has(entry.link)) linked.set(entry.link, entry);
  const claimed = new Set<string>();
  const rows: ConversationRow[] = [];
  /** The keys each work row may take, in order of preference. */
  const keys: { at: number; candidates: (string | null | undefined)[]; first: string }[] = [];
  let steps: ConversationStep[] = [];
  /** Calls still waiting for a result, as indexes into `steps`. */
  let open: number[] = [];
  const flush = () => {
    // A plan is a step for pairing its result, then shows on its own after the work around
    // it, as the terminal does. One its tool rejected stays a failed step.
    const plans = steps.filter(
      (step) => step.call?.style === "checklist" && !step.failed && !step.declined,
    );
    steps = steps.filter((step) => !plans.includes(step));
    const plan = plans.at(-1)?.call;
    const done = () => {
      // One checklist per conversation, with one key: each update of the list is the same row
      // changing, not a new one that rises in and counts as a new message.
      if (plan) rows.push({ kind: "checklist", key: CHECKLIST_KEY, entry: plan });
      steps = [];
      open = [];
    };
    if (!steps.length) return done();
    const candidates = [
      ...steps.flatMap((step) =>
        [step.call, step.result].map((part) => part && earlier.get(part.id)),
      ),
      ...steps.map((step) => `work:${step.key}`),
    ];
    keys.push({ at: rows.length, candidates, first: steps[0]!.key });
    rows.push({
      kind: "work",
      key: "",
      steps,
      title: workTitle(steps),
      failed: steps.filter((step) => step.failed).length,
      declined: steps.filter((step) => step.declined).length,
      settled: false,
      background: steps.filter((step) => step.job === "running").length,
    });
    done();
  };
  for (const entry of entries) {
    if (WORK.has(entry.kind)) {
      if (entry.kind === "group" && entry.text === "Conversation summary") {
        flush();
        rows.push({ kind: "summary", key: entry.id, entry });
      } else if (entry.kind === "tool-result" && claimed.has(entry.id)) {
        // Already shown under its call.
      } else if (entry.kind === "tool-result" && !steps.length && answersMenu(rows, entry)) {
        // The result of the agent's question tool says what the owner chose: it belongs on the
        // question, not in a work row of its own.
      } else if (entry.kind === "tool-result") {
        // A result that names its call goes under it. One that doesn't is answered in order,
        // as parallel calls are, by a call that names none.
        const at = entry.link ? open.findIndex((i) => steps[i]!.call?.link === entry.link) : -1;
        const index = at >= 0 ? at : open.findIndex((i) => !steps[i]!.call?.link || !entry.link);
        const waiting = index >= 0 ? open.splice(index, 1)[0] : undefined;
        const alone: ConversationStep = {
          key: entry.id,
          call: null,
          result: null,
          failed: false,
        };
        if (waiting !== undefined) steps[waiting] = answered(steps[waiting]!, entry);
        else steps.push(answered(alone, entry));
      } else if (entry.kind === "group" && SUMMARIZED_THOUGHT.test(entry.text)) {
        // Thinking with its own summary stands alone, as the terminal's `Thought for 7.1s (…)`
        // line does, rather than as one count in a card of the calls around it.
        flush();
        steps.push({ key: entry.id, call: entry, result: null, failed: false });
        flush();
      } else {
        const step: ConversationStep = {
          key: entry.id,
          call: entry,
          result: null,
          failed: entry.kind === "group" && failed(entry),
          ...(entry.kind === "group" && entry.declined && { declined: true }),
        };
        const answer =
          entry.kind === "tool-call" && entry.link ? linked.get(entry.link) : undefined;
        if (answer && !claimed.has(answer.id)) {
          claimed.add(answer.id);
          steps.push(answered(step, answer));
        } else {
          steps.push(step);
          if (entry.kind === "tool-call") open.push(steps.length - 1);
        }
      }
      continue;
    }
    flush();
    rows.push(
      entry.kind === "question"
        ? { kind: "question", key: entry.id, entry }
        : {
            kind:
              entry.kind === "user" || entry.kind === "assistant" || entry.kind === "plan"
                ? entry.kind
                : "notice",
            key: entry.id,
            entry,
          },
    );
  }
  flush();
  // Newest first, so a row already on screen keeps its key when an older page takes one of its
  // steps to a row further up. Every key goes to one row at most, carried or not; a stretch with
  // none left to take gets its first step's key with the first free number after it.
  for (const { at, candidates, first } of keys.reverse()) {
    let key = candidates.find((value): value is string => !!value && !used.has(value));
    for (let n = 1; key === undefined; n++) {
      const next = `work:${first}:${n}`;
      if (!used.has(next)) key = next;
    }
    used.add(key);
    rows[at] = { ...(rows[at] as Extract<ConversationRow, { kind: "work" }>), key };
  }
  // Once the turn is over, a call without a result won't get one: a later message of the
  // owner's or the line that ends a turn says so. The agent's own words don't: Claude Code can
  // write text between parallel calls, which still run after it.
  let over = false;
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i]!;
    if (row.kind === "user" || (row.kind === "notice" && TURN_ENDS.test(row.entry.text)))
      over = true;
    else if (row.kind === "work" && over) rows[i] = { ...row, settled: true };
  }
  return rows;
}

/** The key of the conversation's one checklist row, whichever update of the list it shows. */
export const CHECKLIST_KEY = "checklist";

/** Text compared without its spacing, as the terminal wraps a question wherever it fits. */
const unspaced = (text: string) => text.replace(/\s+/g, "");
/** A shorter piece of the card's words than this is too little to say which question it is. */
const CARD_MATCH_MIN = 8;

/**
 * The question the waiting card shows, which Chat draws as one line above it: the newest of the
 * agent's menu questions not yet answered, and only when the card's words are that question's.
 * `rows` newest first. Its id, or null, so every other question shows whole.
 */
export function cardQuestion(
  rows: readonly ConversationRow[],
  card: string | null | undefined,
): string | null {
  const shown = card ? unspaced(card) : "";
  if (!shown) return null;
  const row = rows.find(
    (row): row is QuestionRow =>
      row.kind === "question" && row.entry.reply === "menu" && row.answer === undefined,
  );
  if (!row) return null;
  const asked = unspaced(row.entry.text);
  if (!asked) return null;
  // The card can hold more than the question (a header, the rows around it), or only its last
  // line when that is all the screen shows of it.
  const same = shown.includes(asked) || (shown.length >= CARD_MATCH_MIN && asked.includes(shown));
  return same ? row.entry.id : null;
}

/**
 * The question Chat can answer with a tap: the newest question that Codex answers by the next
 * message, while nothing the owner sent has followed it. Its id, or null.
 */
export function openQuestion(entries: readonly Entry[]): string | null {
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i]!;
    if (entry.kind === "user") return null;
    if (entry.kind === "question")
      return entry.reply === "message" && entry.options?.length ? entry.id : null;
  }
  return null;
}
