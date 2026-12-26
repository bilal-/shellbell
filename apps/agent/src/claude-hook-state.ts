import { execFile } from "node:child_process";
import { basename } from "node:path";
import type { AgentState, BackendEvent } from "./backends/types.js";
import { CLAUDE_HOOK_FORMAT } from "./claude-hook.js";
import type { ConversationReference } from "./conversation/reference.js";
import { HookStateFolder } from "./hook-state-folder.js";

type AgentStateEvent = Extract<BackendEvent, { type: "agent-state" }>;
/** The states the hook reports. */
export type ClaudeHookState = "working" | "blocked" | "idle" | "done";

/** One session's file, as Shellbell's Claude Code hook (`claude-hook.ts`) last wrote it. */
export interface ClaudeHookRecord {
  /** Claude Code's session ID, lower case. */
  readonly session: string;
  readonly state: ClaudeHookState;
  /** The hook event that set the state, such as `PermissionRequest`. */
  readonly event: string;
  /** When the state began by the hook's clock, such as when the question it shows was asked. */
  readonly since: number;
  /** How many of the session's turns have finished: one more for each done. */
  readonly done: number;
  /** The turn's own state behind an open question: what shows once the question is gone. */
  readonly turn: Exclude<ClaudeHookState, "blocked">;
  /** The Claude Code process that ran the hook. */
  readonly pid: number;
  /** When the hook last wrote the file, in milliseconds. */
  readonly time: number;
  /** When the session's turn last started, stopped or ended, by the hook's clock; 0 if unknown. */
  readonly turnAt: number;
  readonly tmuxPane: string;
  /** iTerm2's session UUID, lower case. */
  readonly iterm: string;
  readonly herdr: string;
}

/** What a terminal knows a pane by, as the hook sees it in its environment. */
export interface ClaudePaneMarkers {
  readonly herdr?: string;
  readonly tmuxPane?: string;
  readonly iterm?: string;
}

const SESSION = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const FILE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.state$/i;
const STATES: ReadonlySet<string> = new Set(["working", "blocked", "idle", "done"]);
const RECORD_BYTES = 65_536;
const RECORDS = 256;

const text = (value: unknown) => (typeof value === "string" ? value : "");
const count = (value: unknown) =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;

export function parseClaudeHookRecord(
  name: string,
  file: string,
  time: number,
): ClaudeHookRecord | null {
  if (!FILE.test(name)) return null;
  const newline = file.indexOf("\n");
  if (newline < 0 || file.slice(0, newline) !== CLAUDE_HOOK_FORMAT) return null;
  let fields: Record<string, unknown>;
  try {
    const value = JSON.parse(file.slice(newline + 1)) as unknown;
    if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
    fields = value as Record<string, unknown>;
  } catch {
    return null;
  }
  const session = name.slice(0, -".state".length).toLowerCase();
  const state = text(fields.state);
  const pid = count(fields.pid);
  const since = count(fields.since);
  const done = count(fields.done);
  if (!SESSION.test(session) || !STATES.has(state) || !pid || pid <= 1 || pid > 999_999_999)
    return null;
  if (since === null || done === null) return null;
  const turnState = text((fields.turn as { state?: unknown } | null)?.state);
  const turnAt = count((fields.turn as { at?: unknown } | null)?.at) ?? 0;
  return Object.freeze({
    session,
    state: state as ClaudeHookState,
    event: text(fields.event),
    since,
    done,
    turn:
      turnState === "working" || turnState === "done" || turnState === "idle"
        ? turnState
        : state === "blocked"
          ? "working"
          : (state as Exclude<ClaudeHookState, "blocked">),
    pid,
    time,
    turnAt,
    tmuxPane: text(fields.tmux_pane),
    // `$ITERM_SESSION_ID` is `w0t1p0:UUID`; the API names a session by the UUID.
    iterm: text(fields.iterm).split(":").pop()!.toLowerCase(),
    herdr: text(fields.herdr_pane),
  });
}

/** Whether a hook's record names this pane, by the marker the terminal knows it by best. */
export function onPane(
  record: Pick<ClaudeHookRecord, "herdr" | "tmuxPane" | "iterm">,
  markers: ClaudePaneMarkers,
): boolean {
  if (markers.herdr) return record.herdr === markers.herdr;
  if (markers.tmuxPane) return record.tmuxPane === markers.tmuxPane;
  if (markers.iterm) return record.iterm === markers.iterm.toLowerCase();
  return false;
}

/** Claude Code's session a proven conversation names: its ID, or its transcript's file name. */
function claudeSession(reference: ConversationReference | null): string | null {
  if (reference?.agent !== "claude" || reference.background) return null;
  const value = (
    reference.kind === "id" ? reference.value : basename(reference.value, ".jsonl")
  ).toLowerCase();
  return SESSION.test(value) ? value : null;
}

/** Whether a question is one Shellbell reads off the screen: a permission, or Claude's own. */
function screenRead(hook: ClaudeHookRecord): boolean {
  return hook.event === "PermissionRequest" || hook.event === "PreToolUse";
}

export function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** When a process started, to the second, or null when `ps` can't say. */
export function processStartedAt(pid: number, signal?: AbortSignal): Promise<number | null> {
  return new Promise((resolve) => {
    execFile(
      "ps",
      ["-o", "lstart=", "-p", String(pid)],
      {
        encoding: "utf8",
        timeout: 1000,
        signal,
        env: { ...process.env, PATH: "/usr/bin:/bin", TZ: "UTC", LC_ALL: "C" },
      },
      (error, stdout) => {
        if (error) {
          resolve(null);
          return;
        }
        const started = stdout.trim().replace(/\s+/g, " ");
        const at = started ? Date.parse(`${started} UTC`) : Number.NaN;
        resolve(Number.isFinite(at) ? at : null);
      },
    );
  });
}

/** What Claude's screen shows: a question, its input box with the draft in it, or neither for sure. */
export type ClaudeScreen = "dialog" | "unclear" | { draft: string };

export interface ClaudeHookStatesOptions {
  /** The folder the hook writes to (`claudeStateDir`). */
  dir: string;
  /** The sessions the terminals show now. */
  sessions(): readonly string[];
  /** What the terminal knows a session's pane by, or undefined when it can't say. */
  markers(sessionId: string): ClaudePaneMarkers | undefined;
  /** Fresh native proof of the conversation a session runs. */
  reference(sessionId: string, signal: AbortSignal): Promise<ConversationReference | null>;
  /** Where agent states go: the dialog watch, which may read the screen before passing it on. */
  deliver(event: AgentStateEvent): void;
  now?: () => number;
  alive?: (pid: number) => boolean;
  /**
   * When a process started, in milliseconds, or null when unknown: a process that started after
   * the hook last wrote is another one that took the Claude process's ID.
   */
  startedAt?: (pid: number, signal?: AbortSignal) => number | null | Promise<number | null>;
  /**
   * How long the hook's word stands against a terminal report that came after it. Claude Code
   * runs no hook when the owner interrupts it or turns down a permission, so a terminal that
   * then reports the agent stopped is believed once the hook has said nothing for this long.
   */
  graceMs?: number;
  /**
   * How long a `working` report stands with no further hook event, when the process's start
   * time can't be read to prove it is still the Claude that ran the hook.
   */
  workingMs?: number;
  /** The same for a `blocked` report. */
  blockedMs?: number;
  /**
   * Whether the pane's screen shows a question Shellbell can read, or null when unread. Claude
   * runs no hook when the owner turns a question down; the screen showing it gone closes it.
   */
  dialogShown?(sessionId: string): Promise<ClaudeScreen | null>;
  /**
   * How often the folder is read again while no watcher is active, and stale reports dropped.
   * 0 turns the timer off.
   */
  pollMs?: number;
  /** Whether to watch the folder for changes between polls. */
  watch?: boolean;
}

interface Backend {
  state: AgentState;
  agent?: string;
  at: number;
}
interface Proof {
  /** The Claude Code session the pane was proven to run, or null for none. */
  claude: string | null;
  at: number;
  pending: boolean;
  /** Proofs in a row that found no session a live report names. */
  misses: number;
  /** After a lookup that failed, not tried again before this. */
  retryAt?: number;
  /** The terminal said the pane's conversation may have changed: proved again at once. */
  changed?: boolean;
  /** The lookup just after such a change proved nothing: the next one, once due, is believed. */
  soon?: boolean;
}
interface Shown {
  state: AgentState;
  /** Whether the state came from the hook rather than the terminal. */
  hook: boolean;
  /** The hook's report the state came from. */
  record?: ClaudeHookRecord;
}
type ProcessStart =
  | { state: "pending" }
  | { state: "known"; started: number; at: number; pending: boolean }
  | { state: "unknown"; at: number; pending: boolean };

const GRACE_MS = 3000;
const WORKING_MS = 10 * 60_000;
const BLOCKED_MS = 30 * 60_000;
const POLL_MS = 1000;
/** How long a done or idle hook must be silent before a terminal calling Claude working wins. */
const QUIET_HOOK_MS = 5 * 60_000;
/** Screen reads for an open question: after a change, while it stays up, after a failed read. */
const SCREEN_GAP_MS = 1000;
const DIALOG_CHECK_MS = 15_000;
/** The same for a question not yet seen on the screen, whose dialog may still be being drawn. */
const UNSEEN_GAP_MS = 250;
/** How long Claude's input box must stay, its draft unchanged, to prove a question gone. */
const INPUT_BOX_MS = 3000;
/**
 * How long the screen is still read after a question closed: Claude asks queued questions one
 * after another, and the next one is drawn only once the last is answered.
 */
const NEXT_QUESTION_MS = 10_000;
/** How long after an answer from a phone the screen is read again without waiting for a redraw. */
const ANSWERED_MS = 10_000;
const RETRY_MS = 2000;
/** The least time between two proofs of one pane while hook reports name another session. */
const PROVE_GAP_MS = 2000;
/**
 * How long a proof that the pane runs a session stands before it is proved again: the pane may
 * have moved on without a hook saying so, such as Claude suspended to the shell.
 */
const PROVEN_MS = 20_000;
/**
 * While a live report names the pane but no proof found its session (or the proof failed), it is
 * tried again after this long, doubling each time up to `UNPROVEN_MAX_MS`.
 */
const UNPROVEN_GAP_MS = 2000;
const UNPROVEN_MAX_MS = 60_000;
const PROVE_MS = 5000;
/** How long past its last success a proof stands through lookups that fail or time out. */
const KEPT_MS = 60_000;
/** How long a failed process-start read stands before `ps` is tried again. */
const STARTED_MS = 20_000;
/** How long a start time that was read stands before it is read again. */
const STARTED_AGAIN_MS = 5 * 60_000;
/** How many questions each pane remembers having shown. */
const ASKED = 16;

/**
 * Claude Code's state from its own hooks, ahead of what the terminal reads off the screen.
 *
 * Every agent state a terminal reports passes through here on its way to the dialog watch. For a
 * pane running Claude Code whose hook has reported, the hook's state is the one delivered: it
 * says a question is open the moment Claude asks it, and a turn is over when Claude says so, even
 * where the screen reads otherwise (Herdr can call a multi-select question done, or stay done
 * through a whole new turn). The screen is still read for the question's options, by the dialog
 * watch and by answers from the phone.
 *
 * A hook report counts for a pane only when all of these hold:
 * - its pane markers name the pane;
 * - the pane's own conversation, proved natively (Herdr's report, or the Claude process on the
 *   pane's terminal), is that very session: a nested `claude -p` or another window's session
 *   inherits the markers but not the proof;
 * - the Claude process that ran the hook still runs;
 * - its process is that very Claude, not another that took its ID since. Every state stands
 *   while it runs, however long a tool call or a question lasts. Only when its start time can't
 *   be read is a report stale with time: `working` after `workingMs`, `blocked` after `blockedMs`
 *   since the hook last ran.
 *
 * Otherwise the terminal's own report is delivered unchanged, so a dead or removed hook can't pin
 * a state. A terminal report made after the hook's last event wins once the hook has stayed
 * silent for `graceMs`, as Claude runs no hook when interrupted; except that a terminal still
 * calling a pane working never closes a question the hook says is open.
 */
export class ClaudeHookStates {
  private readonly now: () => number;
  private readonly alive: (pid: number) => boolean;
  private readonly startedAt: (
    pid: number,
    signal?: AbortSignal,
  ) => number | null | Promise<number | null>;
  private readonly starts = new Map<number, ProcessStart>();
  private readonly graceMs: number;
  private readonly workingMs: number;
  private readonly blockedMs: number;
  private records: readonly ClaudeHookRecord[] = [];
  private readonly folder: HookStateFolder<ClaudeHookRecord>;
  private readonly backend = new Map<string, Backend>();
  private readonly proofs = new Map<string, Proof>();
  private readonly shown = new Map<string, Shown>();
  private readonly timers = new Map<
    string,
    { timer: ReturnType<typeof setTimeout>; due: number }
  >();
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
  /**
   * When each pane was first considered, to tell a question asked since from an old one, until
   * the hook first spoke for it.
   */
  private readonly firstSeen = new Map<string, number>();
  /**
   * The questions each pane last showed from the hook, which rang or were taken as history, as
   * `session:since`, newest last.
   */
  private readonly asked = new Map<string, string[]>();
  /** The finished turns each pane's session had counted when last seen. */
  private readonly completions = new Map<string, { session: string; done: number }>();
  private stopped = false;
  private readonly aborts = new Set<AbortController>();

  constructor(private readonly o: ClaudeHookStatesOptions) {
    this.now = o.now ?? (() => Date.now());
    this.alive = o.alive ?? processExists;
    this.startedAt = o.startedAt ?? processStartedAt;
    this.graceMs = o.graceMs ?? GRACE_MS;
    this.workingMs = o.workingMs ?? WORKING_MS;
    this.blockedMs = o.blockedMs ?? BLOCKED_MS;
    this.folder = new HookStateFolder(o.dir, FILE, parseClaudeHookRecord, RECORD_BYTES);
  }

  start(): void {
    this.stopped = false;
    this.refresh();
  }

  stop(): void {
    this.stopped = true;
    this.folder.close();
    for (const { timer } of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    this.checks.clear();
    this.starts.clear();
    for (const abort of this.aborts) abort.abort();
    this.aborts.clear();
  }

  /** A terminal's report of an agent's state. */
  onBackendState(event: AgentStateEvent): void {
    if (this.stopped) return;
    this.backend.set(event.sessionId, {
      state: event.state,
      ...(event.agent !== undefined && { agent: event.agent }),
      at: this.now(),
    });
    this.resolve(event.sessionId, event);
  }

  /** The pane may run another conversation now: prove it again before believing a hook. */
  onConversationChanged(sessionId: string): void {
    const proof = this.proofs.get(sessionId);
    if (this.stopped || !proof) return;
    // Herdr says this of every pane whenever any tab opens or closes, and names no conversation
    // until it settles: what was proven stands, to its usual expiry, until a lookup says
    // otherwise. A new proof also drops one still in flight, which may predate the change.
    this.proofs.set(sessionId, {
      claude: proof.claude,
      at: proof.at,
      pending: false,
      misses: 0,
      changed: true,
    });
    this.resolve(sessionId);
  }

  forget(sessionId: string): void {
    this.backend.delete(sessionId);
    this.proofs.delete(sessionId);
    this.shown.delete(sessionId);
    this.checks.delete(sessionId);
    this.dismissed.delete(sessionId);
    this.saw.delete(sessionId);
    this.seenAt.delete(sessionId);
    this.answeredAt.delete(sessionId);
    this.completions.delete(sessionId);
    this.asked.delete(sessionId);
    this.firstSeen.delete(sessionId);
    const held = this.timers.get(sessionId);
    if (held) clearTimeout(held.timer);
    this.timers.delete(sessionId);
  }

  /** The hook state now in charge of a session, if any. For tests and diagnostics. */
  hookState(sessionId: string): ClaudeHookState | null {
    return this.hookFor(sessionId)?.state ?? null;
  }

  /** Reads the folder again, then settles every pane a report names or the hook spoke for. */
  refresh(): void {
    if (this.stopped) return;
    this.records = this.load();
    this.follow();
    this.settleLoaded();
  }

  /** Settles the panes again from what was last read: for when the list of sessions changed. */
  settle(): void {
    if (!this.stopped) this.settleLoaded();
  }

  /** Watches the folder, and the processes behind the records while there are any. */
  private follow(): void {
    this.folder.follow({
      changed: () => this.refresh(),
      watch: this.o.watch !== false,
      pollMs: this.o.pollMs ?? POLL_MS,
      ...(this.records.length && {
        exited: () => this.records.some((record) => !this.alive(record.pid)),
      }),
    });
  }

  private settleLoaded(): void {
    const ids = new Set<string>();
    for (const [id, shown] of this.shown) if (shown.hook) ids.add(id);
    if (this.records.length)
      for (const id of this.o.sessions()) {
        const markers = this.o.markers(id);
        if (markers && this.records.some((record) => onPane(record, markers))) ids.add(id);
      }
    for (const id of ids) this.resolve(id);
  }

  private load(): readonly ClaudeHookRecord[] {
    const records = [...this.folder.read().values()];
    // One Claude process runs one session at a time: an older file of the same process is a
    // session it has left, such as before `/clear` or `/resume`. Which is older goes by when
    // each turn last started or ended, by the hook's clock, then by when the file was written:
    // a background hook of the left session can land, and write, after the new one started.
    // A process that has exited leaves its files behind when Claude can't run its last hook.
    records.sort((a, b) => b.time - a.time);
    const current = new Map<number, ClaudeHookRecord>();
    for (const record of records) {
      const best = current.get(record.pid);
      if (!best || record.turnAt > best.turnAt) current.set(record.pid, record);
    }
    const kept: ClaudeHookRecord[] = [];
    const livePids = new Set<number>();
    for (const record of records) {
      const alive = this.alive(record.pid);
      if (!alive) this.starts.delete(record.pid);
      const known = this.starts.get(record.pid);
      const reused = known?.state === "known" && known.started > record.time + 1000;
      const gone = current.get(record.pid) !== record || !alive || reused;
      if (gone || kept.length >= RECORDS) {
        this.folder.remove(`${record.session}.state`);
        continue;
      }
      kept.push(record);
      livePids.add(record.pid);
      // Also for a pane that is gone, which nothing else asks about: its process may be too.
      this.processStart(record.pid);
    }
    // Forget PIDs with no live record so a recycled PID later is always checked afresh.
    for (const pid of this.starts.keys()) {
      if (!livePids.has(pid)) this.starts.delete(pid);
    }
    return kept;
  }

  private live(record: ClaudeHookRecord): boolean {
    if (!this.alive(record.pid)) {
      this.starts.delete(record.pid);
      return false;
    }
    // Another process that took the ID since; `ps` gives start times to the second.
    // Until `ps` answers for a newly seen PID, never trust the record synchronously.
    const started = this.processStart(record.pid);
    if (started === "pending") return false;
    if (started !== null && started > record.time + 1000) return false;
    // The very Claude process that ran the hook still runs: its word stands however long a tool
    // call or a question lasts, as no hook runs until it ends. Claude runs one when the owner
    // interrupts it, and when it exits; a crash leaves no process. Only when the process can't
    // be told from another that took its ID does a turn or a question go stale with time.
    if (started !== null) return true;
    const age = this.now() - record.time;
    if (record.state === "working" && age >= this.workingMs) return false;
    if (record.state === "blocked" && age >= this.blockedMs) return false;
    return true;
  }

  /**
   * A live process's start time never changes, so what `ps` reads for a PID is kept until that
   * PID exits or leaves `records`. It is read again now and then all the same, as another process
   * can take the PID unseen, such as while the computer sleeps. A failed read is retried sooner.
   */
  private processStart(pid: number): number | null | "pending" {
    const known = this.starts.get(pid);
    if (!known) {
      this.lookupStart(pid);
      return "pending";
    }
    if (known.state === "pending") return "pending";
    if (known.state === "known") {
      if (!known.pending && this.now() - known.at >= STARTED_AGAIN_MS) {
        known.pending = true;
        this.lookupStart(pid, known);
      }
      return known.started;
    }
    if (!known.pending && this.now() - known.at >= STARTED_MS) {
      known.pending = true;
      this.lookupStart(pid, known);
    }
    return null;
  }

  private lookupStart(pid: number, retry?: Exclude<ProcessStart, { state: "pending" }>): void {
    const entry: ProcessStart = retry ?? { state: "pending" };
    if (!retry) {
      this.starts.set(pid, entry);
      if (this.starts.size > RECORDS) this.starts.delete(this.starts.keys().next().value!);
    }
    const abort = new AbortController();
    this.aborts.add(abort);
    const finish = (value: number | null) => {
      this.aborts.delete(abort);
      if (this.stopped || this.starts.get(pid) !== entry) return;
      if (!this.alive(pid)) {
        this.starts.delete(pid);
        this.settleLoaded();
        return;
      }
      const started = typeof value === "number" && Number.isFinite(value) ? value : null;
      if (started !== null) {
        this.starts.set(pid, { state: "known", started, at: this.now(), pending: false });
        let dropped = false;
        for (const record of this.records) {
          if (record.pid === pid && started > record.time + 1000) {
            this.folder.remove(`${record.session}.state`);
            dropped = true;
          }
        }
        if (dropped) {
          this.records = this.records.filter(
            (record) => !(record.pid === pid && started > record.time + 1000),
          );
          if (!this.records.some((record) => record.pid === pid)) this.starts.delete(pid);
          if (!this.records.length) this.follow();
        }
      } else if (entry.state === "known") {
        entry.at = this.now();
        entry.pending = false;
      } else {
        this.starts.set(pid, { state: "unknown", at: this.now(), pending: false });
      }
      this.settleLoaded();
    };
    let pending: Promise<number | null>;
    try {
      pending = Promise.resolve(this.startedAt(pid, abort.signal));
    } catch {
      pending = Promise.resolve(null);
    }
    void pending.then(
      (started) => finish(started),
      () => finish(null),
    );
  }

  private startPending(sessionId: string): boolean {
    const markers = this.o.markers(sessionId);
    return (
      !!markers &&
      this.records.some(
        (record) =>
          onPane(record, markers) &&
          this.alive(record.pid) &&
          this.starts.get(record.pid)?.state === "pending",
      )
    );
  }

  /** The live report of the session this pane is proven to run, or null. */
  private hookFor(sessionId: string): ClaudeHookRecord | null {
    const markers = this.o.markers(sessionId);
    if (!markers) return null;
    const candidates = this.records.filter(
      (record) => onPane(record, markers) && this.live(record),
    );
    if (!candidates.length) return null;
    const proof = this.proofs.get(sessionId);
    const proven = proof?.claude
      ? candidates.find((record) => record.session === proof.claude)
      : undefined;
    if (proven && this.starts.get(proven.pid)?.state === "unknown") {
      // When `ps` couldn't vouch for the PID, arm the age-out deadline rather than waiting for a poll.
      if (proven.state === "working")
        this.recheck(sessionId, proven.time + this.workingMs - this.now());
      else if (proven.state === "blocked")
        this.recheck(sessionId, proven.time + this.blockedMs - this.now());
    }
    if (!proof) this.prove(sessionId);
    else if (!proof.pending && proof.retryAt !== undefined && this.now() < proof.retryAt)
      this.recheck(sessionId, proof.retryAt - this.now());
    else if (!proof.pending) {
      const newest = candidates[0]!;
      // A proof stands only so long: the pane may have moved on without a hook to say so.
      // Sooner when the newest report names another session than the one proven: a new session,
      // `/clear`, `/resume`, or someone else's, such as a nested `claude -p`. A pane proven to
      // run none is tried again, less and less often, while a live report names it.
      const due =
        proof.changed || proof.soon
          ? 0
          : proof.claude
            ? proof.at +
              (newest.session !== proof.claude && newest.time > proof.at ? PROVE_GAP_MS : PROVEN_MS)
            : proof.at +
              Math.min(UNPROVEN_GAP_MS * 2 ** Math.max(0, proof.misses - 1), UNPROVEN_MAX_MS);
      const now = this.now();
      if (now >= due) this.prove(sessionId);
      else this.recheck(sessionId, due - now);
    }
    return proven ?? null;
  }

  private prove(sessionId: string): void {
    const was = this.proofs.get(sessionId);
    const proof: Proof = {
      claude: was?.claude ?? null,
      at: was?.at ?? 0,
      pending: true,
      misses: was?.misses ?? 0,
    };
    this.proofs.set(sessionId, proof);
    const abort = new AbortController();
    const signal = abort.signal;
    this.aborts.add(abort);
    const timer = setTimeout(() => abort.abort(), PROVE_MS);
    timer.unref?.();
    const finish = (reference: ConversationReference | null, failed: boolean) => {
      clearTimeout(timer);
      this.aborts.delete(abort);
      if (this.stopped || this.proofs.get(sessionId) !== proof) return;
      proof.pending = false;
      // A lookup that failed or timed out proves nothing either way: the session last proved
      // stands, at its old time, for a while. Dropping it would tell the pane "unknown" or the
      // terminal's guess mid-turn, and lose that turn's finish ring. The registry answers a
      // lookup that failed or timed out with none, and Herdr names none while it rebuilds its
      // stream, so none stands for no proof either just after a change or mid-turn.
      const unsure =
        failed ||
        signal.aborted ||
        (reference === null && (was?.changed || this.midTurn(sessionId, was?.claude)));
      if (unsure && was?.claude && this.now() - was.at < KEPT_MS) {
        if (was.changed) proof.soon = true;
        proof.at = was.at;
        proof.retryAt = this.now() + PROVE_GAP_MS;
        this.resolve(sessionId);
        return;
      }
      proof.claude = claudeSession(reference);
      proof.at = this.now();
      proof.misses = proof.claude ? 0 : proof.misses + 1;
      this.resolve(sessionId);
    };
    void this.o.reference(sessionId, signal).then(
      (reference) => finish(reference, false),
      () => finish(null, true),
    );
  }

  /** Whether the session's live report on this pane says a turn is going on. */
  private midTurn(sessionId: string, session: string | null | undefined): boolean {
    const markers = this.o.markers(sessionId);
    return (
      !!session &&
      !!markers &&
      this.records.some(
        (record) =>
          record.session === session &&
          (record.state === "working" || record.state === "blocked") &&
          onPane(record, markers) &&
          this.live(record),
      )
    );
  }

  /** The state to show for a session, and whether it is the hook's. */
  private effective(sessionId: string): Shown | null {
    const backend = this.backend.get(sessionId);
    const hook = this.hookFor(sessionId);
    if (!hook) {
      // While a new session or PID is proved, such as after `/clear`, the hook's last word stands.
      const was = this.shown.get(sessionId);
      if (was?.hook && (this.proofs.get(sessionId)?.pending || this.startPending(sessionId)))
        return was;
      return backend ? { state: backend.state, hook: false } : null;
    }
    const state = hook.state;
    const now = this.now();
    const newer = backend && backend.at > hook.time && backend.state !== state ? backend : null;
    if (state === "blocked") {
      // A question the screen showed gone, as when the owner turned it down: no hook says so.
      // The turn behind it shows, still the hook's word, unless the terminal reported since.
      // Only questions read off the screen, and only the session's own.
      const gone = this.closed(sessionId, hook);
      if (gone) {
        if (now - gone.at < NEXT_QUESTION_MS) this.askScreen(sessionId, hook);
        return newer && newer.state !== "blocked" && newer.state !== hook.turn
          ? { state: newer.state, hook: false }
          : { state: hook.turn, hook: true };
      }
      // A terminal that reports the dialog itself will report its end too. Otherwise the screen
      // says whether it's still up: a question once seen on it is gone when it no longer shows.
      // Herdr reporting the dialog counts as having seen it.
      if (backend?.state === "blocked" && backend.at >= hook.since)
        this.saw.set(sessionId, hook.since);
      else this.askScreen(sessionId, hook);
      return { state, hook: true, record: hook };
    }
    if (newer) {
      // Claude runs no hook when it stops for some reasons, such as a crash: a later report that
      // it stopped, or that its agent is gone, is believed once the hook has stayed silent for a
      // moment. A done or idle Claude starts its next turn with a hook, so a terminal calling it
      // working is believed only once the hook has said nothing for long, as when hooks were
      // turned off while it ran.
      // Claude stopping with subagents still running in the background said so itself: the
      // terminal's done is believed only after as long.
      const wait =
        newer.state === "working" || (hook.event === "Stop" && state === "working")
          ? QUIET_HOOK_MS
          : this.graceMs;
      if (now - hook.time >= wait) return { state: newer.state, hook: false };
      this.recheck(sessionId, hook.time + wait - now);
    }
    return { state, hook: true, record: hook };
  }

  /**
   * Reads the screen to see whether an open question is still on it. A question once seen there is
   * gone when it no longer shows. One never seen may be a dialog Shellbell can't read, such as one
   * too tall for its pane, so its absence proves nothing: only Claude's input box, back in its
   * place and staying, does.
   */
  private askScreen(sessionId: string, hook: ClaudeHookRecord): void {
    const dialogShown = this.o.dialogShown;
    if (!dialogShown || !screenRead(hook)) return;
    const now = this.now();
    const last = this.checks.get(sessionId);
    const same = last?.asked === hook.since ? last : undefined;
    if (same?.reading) return;
    const gap = !same
      ? 0
      : same.shown === null
        ? RETRY_MS
        : typeof same.shown === "object" && !same.seen
          ? INPUT_BOX_MS
          : same.changed ||
              this.closed(sessionId, hook) ||
              now - (this.answeredAt.get(sessionId) ?? -ANSWERED_MS) < ANSWERED_MS
            ? same.seen
              ? SCREEN_GAP_MS
              : UNSEEN_GAP_MS
            : DIALOG_CHECK_MS;
    const at = same?.at ?? 0;
    if (now - at < gap) {
      this.recheck(sessionId, at + gap - now);
      return;
    }
    const check = {
      asked: hook.since,
      at: now,
      shown: null as ClaudeScreen | null,
      seen: same?.seen || this.saw.get(sessionId) === hook.since || this.wasSeen(sessionId, hook),
      reading: true,
      changed: false,
    };
    this.checks.set(sessionId, check);
    const finish = (shown: ClaudeScreen | null) => {
      if (this.stopped || this.checks.get(sessionId) !== check) return;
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
      // Never seen, such as one too tall to read or answered at once: Claude's input box back in
      // its place says so too. Not at the first sight of it, as the question may still be about to
      // be drawn, nor while its draft changes, as Claude can hold a question back from a typist.
      const input =
        typeof shown === "object" &&
        typeof same?.shown === "object" &&
        shown?.draft !== undefined &&
        shown.draft === same.shown?.draft;
      if (shown !== null && shown !== "dialog" && (check.seen || input)) {
        const gone = this.dismissed.get(sessionId);
        this.dismissed.set(sessionId, {
          session: hook.session,
          since: gone?.session === hook.session ? Math.max(gone.since, hook.since) : hook.since,
          at: gone && gone.since >= hook.since ? gone.at : check.at,
        });
      }
      this.resolve(sessionId);
    };
    void dialogShown(sessionId).then(
      (shown) => finish(shown),
      () => finish(null),
    );
  }

  /** When the screen showed this question gone, if it has. */
  private closed(sessionId: string, hook: ClaudeHookRecord): { at: number } | null {
    const gone = this.dismissed.get(sessionId);
    return screenRead(hook) && gone?.session === hook.session && gone.since >= hook.since
      ? gone
      : null;
  }

  private wasSeen(sessionId: string, hook: ClaudeHookRecord): boolean {
    const seen = this.seenAt.get(sessionId);
    return seen?.session === hook.session && seen.at >= hook.since;
  }

  /**
   * A phone is answering the question on the pane's screen, which was just read and matched. No
   * hook says a permission was given until the approved call ends, which can take many minutes, so
   * the screen is read until the question has gone.
   */
  onAnswered(sessionId: string): void {
    const hook = this.stopped ? null : this.hookFor(sessionId);
    if (!hook) return;
    this.seenAt.set(sessionId, { session: hook.session, at: this.now() });
    this.answeredAt.set(sessionId, this.now());
    this.onScreenChanged(sessionId);
  }

  /** The pane's screen changed: a question shown may have gone. */
  onScreenChanged(sessionId: string): void {
    const check = this.checks.get(sessionId);
    if (this.stopped || !check || check.changed) return;
    check.changed = true;
    this.resolve(sessionId);
  }

  private recheck(sessionId: string, delayMs: number): void {
    if (this.stopped) return;
    const wait = Math.ceil(Math.max(0, delayMs));
    const due = this.now() + wait;
    const held = this.timers.get(sessionId);
    if (held && held.due <= due) return;
    if (held) clearTimeout(held.timer);
    const timer = setTimeout(() => {
      this.timers.delete(sessionId);
      this.resolve(sessionId);
    }, wait);
    timer.unref?.();
    this.timers.set(sessionId, { timer, due });
  }

  private resolve(sessionId: string, event?: AgentStateEvent): void {
    if (this.stopped) return;
    if (!this.firstSeen.has(sessionId)) this.firstSeen.set(sessionId, this.now());
    const next = this.effective(sessionId);
    const was = this.shown.get(sessionId);
    if (!next) {
      // The hook spoke for a pane the terminal reports nothing about (tmux, iTerm2), and has
      // gone quiet: the pane's state is no longer known.
      if (was?.hook) {
        this.shown.delete(sessionId);
        this.o.deliver({ type: "agent-state", sessionId, state: "unknown", at: this.now() });
      }
      return;
    }
    this.shown.set(sessionId, next);
    const record = next.record;
    // A turn that finished between two reads, such as one a queued prompt followed at once:
    // the session counted it done, so it finishes on the phone too before the next one starts.
    let finished = false;
    if (record) {
      const seen = this.completions.get(sessionId);
      this.completions.set(sessionId, { session: record.session, done: record.done });
      finished =
        seen?.session === record.session &&
        record.done > seen.done &&
        next.state !== "done" &&
        was?.state === "working";
    }
    // The terminal's own report, with no hook in charge before or now, goes on exactly as it
    // came, as it did before there were hooks.
    if (event && !next.hook && !was?.hook) {
      this.o.deliver(event);
      return;
    }
    // The hook's own states are Claude's, even in a pane whose terminal last reported another agent.
    const agent = next.hook ? "claude" : (this.backend.get(sessionId)?.agent ?? "claude");
    // The first state a pane gets is taken as history and never rings. A question asked since
    // Shellbell first saw the pane, such as before its conversation could be proved in a terminal
    // with no agent state of its own, is new: it comes after the turn that asked it. Only the
    // hook's first word for the pane: a question it already showed doesn't ring again.
    const first = this.firstSeen.get(sessionId) ?? Number.POSITIVE_INFINITY;
    if (next.hook) this.firstSeen.set(sessionId, Number.POSITIVE_INFINITY);
    if (!was && next.state === "blocked" && record && record.since > first)
      this.o.deliver({ type: "agent-state", sessionId, state: "working", agent, at: this.now() });
    if (finished)
      this.o.deliver({
        type: "agent-state",
        sessionId,
        state: "done",
        agent,
        finished: true,
        at: this.now(),
      });
    // A new question in place of one shown, such as the next call's permission read together
    // with the last one's answer: still waiting, but it rings. So does one read straight after a
    // turn that stopped, or after another session in the pane, with no work read in between.
    // A question shown before, such as an older one open under a newer one that closed, doesn't.
    const shownBefore = this.asked.get(sessionId) ?? [];
    const key = record && `${record.session}:${record.since}`;
    const renew =
      next.state === "blocked" &&
      key !== undefined &&
      !shownBefore.includes(key) &&
      (was?.state === "blocked" ? was.record !== undefined : shownBefore.length > 0);
    if (next.state === "blocked" && key !== undefined && !shownBefore.includes(key))
      this.asked.set(sessionId, [...shownBefore, key].slice(-ASKED));
    if (!finished && !renew && was && was.state === next.state) return;
    this.o.deliver({
      type: "agent-state",
      sessionId,
      state: next.state,
      agent,
      ...(renew && { renew: true as const }),
      // Claude itself said the turn finished: no screen read can hold it back or lose it.
      ...(next.state === "done" && record?.state === "done" && { finished: true as const }),
      // The owner stopped the turn: it ends without a ring, and a dialog the screen may still
      // show as Claude tears it down asks nothing.
      ...(next.state === "idle" &&
        record?.state === "idle" &&
        record.event === "Interrupt" && { quiet: true as const, finished: true as const }),
      at: this.now(),
    });
  }
}
