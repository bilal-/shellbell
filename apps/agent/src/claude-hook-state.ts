import { execFileSync } from "node:child_process";
import { type FSWatcher, readdirSync, readFileSync, statSync, unlinkSync, watch } from "node:fs";
import { basename, join } from "node:path";
import type { AgentState, BackendEvent } from "./backends/types.js";
import { CLAUDE_HOOK_FORMAT } from "./claude-hook.js";
import type { ConversationReference } from "./conversation/reference.js";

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
    tmuxPane: text(fields.tmux_pane),
    // `$ITERM_SESSION_ID` is `w0t1p0:UUID`; the API names a session by the UUID.
    iterm: text(fields.iterm).split(":").pop()!.toLowerCase(),
    herdr: text(fields.herdr_pane),
  });
}

function onPane(record: ClaudeHookRecord, markers: ClaudePaneMarkers): boolean {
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

function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** When a process started, to the second, or null when `ps` can't say. */
function processStartedAt(pid: number): number | null {
  try {
    const started = execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], {
      encoding: "utf8",
      timeout: 1000,
      env: { ...process.env, PATH: "/usr/bin:/bin", TZ: "UTC", LC_ALL: "C" },
    })
      .trim()
      .replace(/\s+/g, " ");
    const at = started ? Date.parse(`${started} UTC`) : Number.NaN;
    return Number.isFinite(at) ? at : null;
  } catch {
    return null;
  }
}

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
  startedAt?: (pid: number) => number | null;
  /**
   * How long the hook's word stands against a terminal report that came after it. Claude Code
   * runs no hook when the owner interrupts it or turns down a permission, so a terminal that
   * then reports the agent stopped is believed once the hook has said nothing for this long.
   */
  graceMs?: number;
  /** How long a `working` report stands with no further hook event. */
  workingMs?: number;
  /** How long a `blocked` report stands with no further hook event. */
  blockedMs?: number;
  /**
   * Whether the pane's screen shows a question Shellbell can read, or null when unread. Claude
   * runs no hook when the owner turns a question down; the screen showing it gone closes it.
   */
  dialogShown?(sessionId: string): Promise<boolean | null>;
  /** How often the folder is read again, and stale reports dropped. 0 turns the timer off. */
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
}
interface Shown {
  state: AgentState;
  /** Whether the state came from the hook rather than the terminal. */
  hook: boolean;
  /** The hook's report the state came from. */
  record?: ClaudeHookRecord;
}

const GRACE_MS = 3000;
const WORKING_MS = 10 * 60_000;
const BLOCKED_MS = 30 * 60_000;
const POLL_MS = 1000;
/** How long a done or idle hook must be silent before a terminal calling Claude working wins. */
const QUIET_HOOK_MS = 5 * 60_000;
/** Screen reads for an open question: after a change, while it stays up, after a failed read. */
const SCREEN_GAP_MS = 1000;
const DIALOG_CHECK_MS = 15_000;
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
/** How long a process's start time, once read, stands. */
const STARTED_MS = 20_000;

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
 * - it isn't stale: `working` for `workingMs`, `blocked` for `blockedMs` after the hook last ran.
 *   Idle and done stand while Claude runs.
 *
 * Otherwise the terminal's own report is delivered unchanged, so a dead or removed hook can't pin
 * a state. A terminal report made after the hook's last event wins once the hook has stayed
 * silent for `graceMs`, as Claude runs no hook when interrupted; except that a terminal still
 * calling a pane working never closes a question the hook says is open.
 */
export class ClaudeHookStates {
  private readonly now: () => number;
  private readonly alive: (pid: number) => boolean;
  private readonly startedAt: (pid: number) => number | null;
  private readonly starts = new Map<number, { started: number | null; at: number }>();
  private readonly graceMs: number;
  private readonly workingMs: number;
  private readonly blockedMs: number;
  private records: readonly ClaudeHookRecord[] = [];
  private cache = new Map<string, { stamp: string; record: ClaudeHookRecord | null }>();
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
      shown: boolean | null;
      /** Whether any read of this question found it on the screen. */
      seen: boolean;
      reading: boolean;
      changed: boolean;
    }
  >();
  /** A question the terminal itself reported, by when it was asked. */
  private readonly saw = new Map<string, number>();
  /** A question the screen showed gone, by when it was asked. */
  private readonly dismissed = new Map<string, number>();
  /** The finished turns each pane's session had counted when last seen. */
  private readonly completions = new Map<string, { session: string; done: number }>();
  private poll: ReturnType<typeof setInterval> | null = null;
  private watcher: FSWatcher | null = null;
  private pending: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;
  private readonly aborts = new Set<AbortController>();

  constructor(private readonly o: ClaudeHookStatesOptions) {
    this.now = o.now ?? (() => Date.now());
    this.alive = o.alive ?? processExists;
    this.startedAt = o.startedAt ?? processStartedAt;
    this.graceMs = o.graceMs ?? GRACE_MS;
    this.workingMs = o.workingMs ?? WORKING_MS;
    this.blockedMs = o.blockedMs ?? BLOCKED_MS;
  }

  start(): void {
    this.stopped = false;
    this.refresh();
    const pollMs = this.o.pollMs ?? POLL_MS;
    if (pollMs > 0) {
      this.poll = setInterval(() => this.refresh(), pollMs);
      this.poll.unref?.();
    }
  }

  stop(): void {
    this.stopped = true;
    if (this.poll) clearInterval(this.poll);
    this.poll = null;
    if (this.pending) clearTimeout(this.pending);
    this.pending = null;
    this.watcher?.close();
    this.watcher = null;
    for (const { timer } of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    this.checks.clear();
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
    if (this.stopped || !this.proofs.delete(sessionId)) return;
    this.resolve(sessionId);
  }

  forget(sessionId: string): void {
    this.backend.delete(sessionId);
    this.proofs.delete(sessionId);
    this.shown.delete(sessionId);
    this.checks.delete(sessionId);
    this.dismissed.delete(sessionId);
    this.saw.delete(sessionId);
    this.completions.delete(sessionId);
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
    this.ensureWatch();
    const ids = new Set<string>();
    for (const [id, shown] of this.shown) if (shown.hook) ids.add(id);
    if (this.records.length)
      for (const id of this.o.sessions()) {
        const markers = this.o.markers(id);
        if (markers && this.records.some((record) => onPane(record, markers))) ids.add(id);
      }
    for (const id of ids) this.resolve(id);
  }

  private ensureWatch(): void {
    if (this.watcher || this.o.watch === false || this.stopped) return;
    try {
      this.watcher = watch(this.o.dir, { persistent: false }, () => this.soon());
      this.watcher.on("error", () => {
        this.watcher?.close();
        this.watcher = null;
      });
    } catch {
      // No folder yet: the hook isn't set up. The next poll looks again.
      this.watcher = null;
    }
  }

  /** One read for a burst of changes. */
  private soon(): void {
    if (this.pending || this.stopped) return;
    this.pending = setTimeout(() => {
      this.pending = null;
      this.refresh();
    }, 25);
    this.pending.unref?.();
  }

  private load(): readonly ClaudeHookRecord[] {
    let names: string[];
    try {
      const stat = statSync(this.o.dir);
      if (!stat.isDirectory() || (process.getuid && stat.uid !== process.getuid())) return [];
      names = readdirSync(this.o.dir).filter((name) => FILE.test(name));
    } catch {
      // Removed, such as by `shellbell agents remove claude`: a watch on it sees no new folder.
      this.watcher?.close();
      this.watcher = null;
      this.cache.clear();
      return [];
    }
    const cache = new Map<string, { stamp: string; record: ClaudeHookRecord | null }>();
    const records: ClaudeHookRecord[] = [];
    for (const name of names.slice(0, RECORDS * 4)) {
      const path = join(this.o.dir, name);
      try {
        const stat = statSync(path);
        if (!stat.isFile() || stat.size > RECORD_BYTES) continue;
        if (process.getuid && stat.uid !== process.getuid()) continue;
        const stamp = `${stat.mtimeMs}:${stat.size}:${stat.ino}`;
        const known = this.cache.get(name);
        const record =
          known?.stamp === stamp
            ? known.record
            : parseClaudeHookRecord(name, readFileSync(path, "utf8"), stat.mtimeMs);
        cache.set(name, { stamp, record });
        if (record) records.push(record);
      } catch {
        // A file removed or replaced while reading is simply not a record.
      }
    }
    // One Claude process runs one session at a time: an older file of the same process is a
    // session it has left, such as before `/clear` or `/resume`. A process that has exited
    // leaves its files behind when Claude can't run its last hook.
    records.sort((a, b) => b.time - a.time);
    const latest = new Set<number>();
    const kept: ClaudeHookRecord[] = [];
    for (const record of records) {
      const gone = latest.has(record.pid) || !this.alive(record.pid);
      latest.add(record.pid);
      if (gone || kept.length >= RECORDS) {
        try {
          unlinkSync(join(this.o.dir, `${record.session}.state`));
        } catch {
          // Already gone.
        }
        cache.delete(`${record.session}.state`);
        continue;
      }
      kept.push(record);
    }
    this.cache = cache;
    return kept;
  }

  private live(record: ClaudeHookRecord): boolean {
    const age = this.now() - record.time;
    if (record.state === "working" && age >= this.workingMs) return false;
    if (record.state === "blocked" && age >= this.blockedMs) return false;
    if (!this.alive(record.pid)) return false;
    // Another process that took the ID since; `ps` gives start times to the second.
    const started = this.started(record.pid);
    return started === null || started <= record.time + 1000;
  }

  private started(pid: number): number | null {
    const now = this.now();
    const known = this.starts.get(pid);
    if (known && now - known.at < STARTED_MS) return known.started;
    const started = this.startedAt(pid);
    this.starts.set(pid, { started, at: now });
    if (this.starts.size > RECORDS) this.starts.delete(this.starts.keys().next().value!);
    return started;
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
    if (!proof) this.prove(sessionId);
    else if (!proof.pending) {
      const newest = candidates[0]!;
      // A proof stands only so long: the pane may have moved on without a hook to say so.
      // Sooner when the newest report names another session than the one proven: a new session,
      // `/clear`, `/resume`, or someone else's, such as a nested `claude -p`. A pane proven to
      // run none is tried again, less and less often, while a live report names it.
      const due = proof.claude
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
      at: 0,
      pending: true,
      misses: was?.misses ?? 0,
    };
    this.proofs.set(sessionId, proof);
    const abort = new AbortController();
    this.aborts.add(abort);
    const timer = setTimeout(() => abort.abort(), PROVE_MS);
    timer.unref?.();
    void this.o
      .reference(sessionId, abort.signal)
      .catch(() => null)
      .then((reference) => {
        clearTimeout(timer);
        this.aborts.delete(abort);
        if (this.stopped || this.proofs.get(sessionId) !== proof) return;
        proof.claude = claudeSession(reference);
        proof.at = this.now();
        proof.pending = false;
        proof.misses = proof.claude ? 0 : proof.misses + 1;
        this.resolve(sessionId);
      });
  }

  /** The state to show for a session, and whether it is the hook's. */
  private effective(sessionId: string): Shown | null {
    const backend = this.backend.get(sessionId);
    const hook = this.hookFor(sessionId);
    if (!hook) {
      // While a new session is proved, such as after `/clear`, the hook's last word stands.
      const was = this.shown.get(sessionId);
      if (was?.hook && this.proofs.get(sessionId)?.pending) return was;
      return backend ? { state: backend.state, hook: false } : null;
    }
    const state = hook.state;
    const now = this.now();
    const newer = backend && backend.at > hook.time && backend.state !== state ? backend : null;
    if (state === "blocked") {
      // A question the screen showed gone, as when the owner turned it down: no hook says so.
      if (this.dismissed.get(sessionId) === hook.since)
        return {
          state: backend && backend.state !== "blocked" ? backend.state : hook.turn,
          hook: false,
        };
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
   * Reads the screen to see whether the question the hook reported is still up, once the hook
   * has been silent for `graceMs`, then on screen changes at most once a second, and every
   * `DIALOG_CHECK_MS` while it stays. Only questions Shellbell reads off the screen are checked,
   * and only one the screen has shown closes by its absence: a dialog Shellbell can't read, such
   * as one too tall for the pane, must not pass for gone.
   */
  private askScreen(sessionId: string, hook: ClaudeHookRecord): void {
    const dialogShown = this.o.dialogShown;
    if (!dialogShown || (hook.event !== "PermissionRequest" && hook.event !== "PreToolUse")) return;
    const now = this.now();
    const due = hook.time + this.graceMs;
    if (now < due) {
      this.recheck(sessionId, due - now);
      return;
    }
    const last = this.checks.get(sessionId);
    const same = last?.asked === hook.since ? last : undefined;
    if (same?.reading) return;
    const gap = !same
      ? 0
      : same.shown === null
        ? RETRY_MS
        : same.changed
          ? SCREEN_GAP_MS
          : DIALOG_CHECK_MS;
    const at = same?.at ?? 0;
    if (now - at < gap) {
      this.recheck(sessionId, at + gap - now);
      return;
    }
    const check = {
      asked: hook.since,
      at: now,
      shown: null as boolean | null,
      seen: same?.seen || this.saw.get(sessionId) === hook.since,
      reading: true,
      changed: false,
    };
    this.checks.set(sessionId, check);
    void dialogShown(sessionId)
      .catch(() => null)
      .then((shown) => {
        if (this.stopped || this.checks.get(sessionId) !== check) return;
        check.reading = false;
        check.shown = shown;
        if (shown) check.seen = true;
        if (shown === false && check.seen) this.dismissed.set(sessionId, hook.since);
        this.resolve(sessionId);
      });
  }

  /** The pane's screen changed: a question shown may have gone. */
  onScreenChanged(sessionId: string): void {
    const check = this.checks.get(sessionId);
    if (this.stopped || !check || check.changed) return;
    check.changed = true;
    this.resolve(sessionId);
  }

  private recheck(sessionId: string, delayMs: number): void {
    const due = this.now() + Math.max(0, delayMs) + 1;
    const held = this.timers.get(sessionId);
    if (held && held.due <= due) return;
    if (held) clearTimeout(held.timer);
    const timer = setTimeout(() => {
      this.timers.delete(sessionId);
      this.resolve(sessionId);
    }, due - this.now());
    timer.unref?.();
    this.timers.set(sessionId, { timer, due });
  }

  private resolve(sessionId: string, event?: AgentStateEvent): void {
    if (this.stopped) return;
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
    const agent = this.backend.get(sessionId)?.agent ?? "claude";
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
    // with the last one's answer: still waiting, but it rings.
    const renew =
      next.state === "blocked" &&
      was?.state === "blocked" &&
      record !== undefined &&
      was.record !== undefined &&
      record.since !== was.record.since;
    if (!finished && !renew && was && was.state === next.state) return;
    this.o.deliver({
      type: "agent-state",
      sessionId,
      state: next.state,
      agent,
      ...(renew && { renew: true as const }),
      // Claude itself said the turn finished: no screen read can hold it back or lose it.
      ...(next.state === "done" && record?.state === "done" && { finished: true as const }),
      // The owner stopped the turn: it ends without a ring.
      ...(next.state === "idle" && record?.event === "Interrupt" && { quiet: true as const }),
      at: this.now(),
    });
  }
}
