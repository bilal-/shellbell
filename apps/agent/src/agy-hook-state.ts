import { AGY_HOOK_FORMAT } from "./agy-hook.js";
import type { BackendEvent } from "./backends/types.js";
import { type ClaudePaneMarkers, onPane, processExists } from "./claude-hook-state.js";
import type { ConversationReference } from "./conversation/reference.js";
import { HookStateFolder } from "./hook-state-folder.js";

type AgentStateEvent = Extract<BackendEvent, { type: "agent-state" }>;

/** One conversation's file, as Shellbell's Antigravity hook (`agy-hook.ts`) last wrote it. */
export interface AgyHookRecord {
  /** The conversation the event was for, lower case: the main one or a subagent's. */
  readonly conversation: string;
  /** The main conversation it belongs to; the same as `conversation` for the main one. */
  readonly root: string;
  readonly event: "PreInvocation" | "Stop";
  /** A Stop Antigravity said left it fully idle (`fullyIdle`), read from a whole input. */
  readonly idle: boolean;
  /** The Antigravity process that ran the hook. */
  readonly pid: number;
  /** When the hook wrote the file, in milliseconds. */
  readonly time: number;
  readonly tmuxPane: string;
  /** iTerm2's session UUID, lower case. */
  readonly iterm: string;
  readonly herdr: string;
  /** The main conversation's count of fully idle Stops so far; 0 for a subagent. */
  readonly done: number;
  /** When the main conversation last stopped fully idle, by the hook's clock; 0 for never. */
  readonly doneAt: number;
}

/**
 * What the hook says of one main conversation and its subagents:
 * - `busy`: one of them is at work (it started lately), or stopped lately with work still pending;
 * - `idle`: all stopped fully idle, the main conversation's own Stop no older than any of them;
 * - `unknown`: anything else, such as work pending too long ago: the screen decides.
 */
export type AgyHookVerdict = "busy" | "idle" | "unknown";

const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const FILE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.state$/i;
const RECORDS = 256;

export function parseAgyHookRecord(name: string, text: string, time: number): AgyHookRecord | null {
  if (!FILE.test(name)) return null;
  const [format, ...lines] = text.replace(/\n+$/, "").split("\n");
  if (format !== AGY_HOOK_FORMAT) return null;
  const fields = new Map(
    lines.map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
  );
  const conversation = name.slice(0, -".state".length).toLowerCase();
  const root = (fields.get("root") ?? "").toLowerCase();
  const event = fields.get("event");
  const pid = fields.get("pid") ?? "";
  if (
    !ID.test(root) ||
    (event !== "PreInvocation" && event !== "Stop") ||
    !/^\d{1,9}$/.test(pid) ||
    Number(pid) <= 1
  )
    return null;
  return Object.freeze({
    conversation,
    root,
    event,
    idle: event === "Stop" && fields.get("idle") === "1",
    pid: Number(pid),
    time,
    tmuxPane: fields.get("tmux_pane") ?? "",
    // `$ITERM_SESSION_ID` is `w0t1p0:UUID`; the API names a session by the UUID.
    iterm: (fields.get("iterm") ?? "").split(":").pop()!.toLowerCase(),
    herdr: fields.get("herdr_pane") ?? "",
    done: count(fields.get("done"), 9),
    doneAt: count(fields.get("done_at"), 15),
  });
}

function count(value: string | undefined, digits: number): number {
  return value !== undefined && new RegExp(`^\\d{1,${digits}}$`).test(value) ? Number(value) : 0;
}

/** How long a start of work (PreInvocation) stands with no later event from its conversation. */
export const AGY_BUSY_MS = 60_000;
/**
 * How long a Stop that says work is still pending (not fully idle) stands. Live runs resumed
 * within 21 s of such a Stop: the main loop waiting on its subagents (14, 17, 18 and 21 s) and
 * a subagent waiting on a command it backgrounded (under 1 s to 16 s). 45 s is about twice the
 * longest, and below `AGY_BUSY_MS`, so a main Stop that wrongly says not idle at the true end
 * (seen once in four runs) leaves it to the screen within 45 s.
 */
export const AGY_PENDING_MS = 45_000;
/**
 * How long all must stay quiet after the main loop's not-fully-idle Stop is outlived by its last
 * subagent's fully idle one before the turn counts as over. Antigravity's main loop decides
 * whether it is fully idle while its last subagent is still closing (2 of ~5 live runs), so its
 * final Stop says work is pending and the subagent's fully idle Stop lands a second later, with
 * nothing after. When work really is pending, the main loop wakes on a subagent's result within
 * about 0.1 s in every logged run, so 5 s leaves wide room. A main loop that wakes later than
 * this anyway works on as a new piece of work, and its end rings again.
 */
export const AGY_QUIET_MS = 5000;

export interface AgyHookVerdictOptions {
  /** When the main conversation last said all its work was done, as seen before. */
  done?: number;
  /** The time to judge at; the newest record's time when not given. */
  now?: number;
  busyMs?: number;
  pendingMs?: number;
  quietMs?: number;
}

/**
 * The records of a root that belong to the current turn: the main conversation's own, and its
 * subagents' since the main conversation last said all its work was done (`done`, or its own
 * fully idle Stop): an older one, such as a subagent interrupted with its turn that never
 * reported its end, belongs to a finished turn.
 */
function currentTurn(records: readonly AgyHookRecord[], done: number): AgyHookRecord[] {
  for (const record of records)
    if (record.conversation === record.root && record.event === "Stop" && record.idle)
      done = Math.max(done, record.time);
  return records.filter((record) => record.conversation === record.root || record.time >= done);
}

/**
 * The verdict for the records of one main conversation and its subagents.
 *
 * Antigravity's main loop stops (Stop, not fully idle) while subagents it started still run, and
 * a subagent stops (not fully idle) while a command it backgrounded still runs; each resumes
 * later, so such a Stop means work is still pending. At a turn's true end every conversation's
 * last Stop said fully idle (seen live). Of the current turn's records:
 * - busy when any conversation's last event is a start of work (PreInvocation) younger than
 *   `busyMs`, or a Stop that says work is pending younger than `pendingMs`: neither can hold it
 *   busy longer than that, as Antigravity runs no hook when interrupted;
 * - idle when every conversation's last event is a Stop that says fully idle and the main
 *   conversation's own is no older than any (a subagent's fully idle Stop alone never idles the
 *   turn: the main loop may still wake to use its result; and a subagent's event in the same
 *   millisecond as the main's Stop must say fully idle too); or when the main loop's last Stop
 *   said work is pending but every subagent has since stopped fully idle, one after the main's
 *   Stop, and all stayed quiet for `quietMs` (`agyQuietUntil`), busy until then;
 * - unknown otherwise, for the screen to decide, such as a pending Stop older than `pendingMs`
 *   (once in four runs the main's last Stop said not idle though nothing ran after it).
 */
export function agyHookVerdict(
  records: readonly AgyHookRecord[],
  o: AgyHookVerdictOptions = {},
): AgyHookVerdict {
  const current = currentTurn(records, o.done ?? -1);
  if (!current.length) return "unknown";
  const now = o.now ?? Math.max(...current.map((record) => record.time));
  const quietUntil = agyQuietUntil(current, o, now);
  if (now >= quietUntil)
    // A subagent whose start lapsed with no Stop may have been cancelled in an earlier turn, or
    // still be at work on something long: the screen, whose tray shows it, decides.
    return current.some((record) => lapsedSubagent(record, o, now)) ? "unknown" : "idle";
  // The quiet spell itself is busy, even once the main loop's pending Stop has run out, as when
  // it waited on a subagent longer than `pendingMs`: the main loop may yet wake within it.
  if (quietUntil !== Infinity || current.some((record) => now < agyBusyUntil(record, o)))
    return "busy";
  const main = current.find((record) => record.conversation === record.root);
  if (
    main?.event === "Stop" &&
    current.every((record) => record.event === "Stop" && record.idle && record.time <= main.time)
  )
    return "idle";
  return "unknown";
}

/**
 * When the current turn's records count as over though the main loop's last Stop said work was
 * pending: every subagent's last event is a fully idle Stop, one of them newer than the main
 * loop's Stop, and nothing came for `quietMs` (`AGY_QUIET_MS`) after the newest. Infinity when
 * that doesn't hold.
 */
export function agyQuietUntil(
  current: readonly AgyHookRecord[],
  o: AgyHookVerdictOptions,
  now = -Infinity,
): number {
  current = current.filter((record) => !lapsedSubagent(record, o, now));
  const main = current.find((record) => record.conversation === record.root);
  const subagents = current.filter((record) => record.conversation !== record.root);
  if (
    main?.event !== "Stop" ||
    main.idle ||
    !subagents.length ||
    !subagents.every((record) => record.event === "Stop" && record.idle) ||
    !subagents.some((record) => record.time > main.time)
  )
    return Infinity;
  return Math.max(...current.map((record) => record.time)) + (o.quietMs ?? AGY_QUIET_MS);
}

/** A subagent's record, not a fully idle Stop, whose hold on its root has run out by `now`. */
function lapsedSubagent(record: AgyHookRecord, o: AgyHookVerdictOptions, now: number): boolean {
  return (
    record.conversation !== record.root &&
    !(record.event === "Stop" && record.idle) &&
    now >= agyBusyUntil(record, o)
  );
}

/** Until when a record holds its root busy: never for a fully idle Stop. */
export function agyBusyUntil(record: AgyHookRecord, o: AgyHookVerdictOptions): number {
  if (record.event === "PreInvocation") return record.time + (o.busyMs ?? AGY_BUSY_MS);
  return record.idle ? -Infinity : record.time + (o.pendingMs ?? AGY_PENDING_MS);
}

export interface AgyHookStatesOptions {
  /** The folder the hook writes to (`agyStateDir`). */
  dir: string;
  /** The sessions the terminals show now. */
  sessions(): readonly string[];
  /** What the terminal knows a session's pane by, or undefined when it can't say. */
  markers(sessionId: string): ClaudePaneMarkers | undefined;
  /** Fresh native proof of the conversation a session runs. */
  reference(sessionId: string, signal: AbortSignal): Promise<ConversationReference | null>;
  /** A session's verdict changed: the dialog watch reads its screen again. */
  changed(sessionId: string): void;
  /**
   * Where states go for a pane whose terminal reports none (tmux, iTerm2): the dialog watch,
   * which reads the screen and asks `busy` before passing it on.
   */
  deliver(event: AgentStateEvent): void;
  now?: () => number;
  alive?: (pid: number) => boolean;
  /** How long a start of work (PreInvocation) holds the root busy (`AGY_BUSY_MS`). */
  busyMs?: number;
  /** How long a Stop that says work is pending holds the root busy (`AGY_PENDING_MS`). */
  pendingMs?: number;
  /**
   * How long a busy verdict stands against a terminal report, made after the hook's last event,
   * that the agent stopped: Antigravity runs no hook when the owner interrupts it. A report that
   * follows the main conversation's own Stop saying work is pending by no more than this is that
   * Stop's echo.
   */
  graceMs?: number;
  /** How long a proof that the pane runs a conversation stands before it is checked again. */
  proofMs?: number;
  /** How often the folder is read again while no watcher is active. 0 turns the timer off. */
  pollMs?: number;
  /** How often the folder is read again while its watcher is healthy. */
  watchedPollMs?: number;
  /** Whether to watch the folder for changes between polls. */
  watch?: boolean;
}

interface Proof {
  /** The main Antigravity conversation the pane was proven to run, or null for none. */
  root: string | null;
  at: number;
  pending: boolean;
  /** After a lookup that failed, not tried again before this. */
  retryAt?: number;
  /** The terminal said the pane's conversation may have changed: proved again at once. */
  changed?: boolean;
}

const GRACE_MS = 3000;
const PROOF_MS = 30_000;
/** How soon a pane proven to run no Antigravity conversation is proved again. */
const UNPROVEN_MS = 15_000;
/** The least time between two proofs while the newest report names another conversation. */
const PROVE_GAP_MS = 2000;
const PROVE_MS = 5000;
const POLL_MS = 1000;
const WATCHED_POLL_MS = 15_000;

/**
 * Antigravity's state from its own hooks, as a hint to the dialog watch.
 *
 * Herdr reports an Antigravity pane idle whenever its main loop stops, even with subagents still
 * running, and tmux and iTerm2 report no agent state at all. The dialog watch already reads the
 * screen whenever a terminal reports an agent stopped; `busy` tells it what the hook says first:
 * `true`, still at work, whatever the screen shows (a question on screen still makes it waiting);
 * `false`, really finished; `null`, nothing the hook can vouch for, so the screen's own signs of
 * work decide (`agentBusy`), as before there were hooks. Terminal reports themselves pass through
 * unchanged; a turn cancelled with Esc that the terminal reports stopped then ends with a quiet
 * stop of the hook's own (`cancelled`), so it doesn't ring. For a pane whose terminal reports none, a proven hook report makes it `done` through the dialog
 * watch, which turns it into working or waiting as the hint and the screen say.
 *
 * A record counts for a pane only when its markers name the pane, the pane's own Antigravity
 * conversation, proved natively and checked again every `proofMs`, is its root (so a nested `agy`
 * or another window's conversation that inherited the markers changes nothing), and its
 * Antigravity process still runs. A busy verdict stands only `busyMs` after a start of work and
 * `pendingMs` after a Stop that says work is pending, and for `graceMs` after a terminal report
 * made after the hook's last event that the agent stopped, unless the report just follows the main
 * conversation's own Stop saying work is pending (Herdr calls the pane idle whenever the main loop
 * stops): Antigravity
 * runs no hook when the owner presses Esc or quits.
 */
export class AgyHookStates {
  private readonly now: () => number;
  private readonly alive: (pid: number) => boolean;
  private readonly busyMs: number;
  private readonly pendingMs: number;
  private readonly graceMs: number;
  private readonly proofMs: number;
  private readonly folder: HookStateFolder<AgyHookRecord>;
  private records: readonly AgyHookRecord[] = [];
  /** When each main conversation last said all its work was done, as seen by this service. */
  private readonly done = new Map<string, number>();
  /** When each terminal last reported an agent's state, and whether it said it stopped. */
  private readonly backend = new Map<
    string,
    {
      state: AgentStateEvent["state"];
      stopped: boolean;
      at: number;
      workingAt: number;
      /**
       * When it last went from another state it reported to stopped (0 for a first report, as at
       * startup): idle after done is the same stop.
       */
      stoppedAt: number;
      /** Whether that stop followed a report of work, which may be a real end yet to be read. */
      fromWork: boolean;
    }
  >();
  /** The main conversation's finished-turn count last accounted for, per session. */
  private readonly completions = new Map<string, { root: string; pid: number; done: number }>();
  private readonly proofs = new Map<string, Proof>();
  /** The verdict last made known per session; null when the hook had nothing to say. */
  private readonly shown = new Map<string, AgyHookVerdict | null>();
  /** The main conversation the verdict last made known was for, per session. */
  private readonly shownRoot = new Map<string, string | null>();
  /** When the verdict made known last turned busy, per session. */
  private readonly busySince = new Map<string, number>();
  /** Sessions with no terminal state of their own that this made `done`. */
  private readonly spoken = new Set<string>();
  /**
   * Per session, the terminal's stop and the main conversation's record last ended quietly as a
   * cancel, so that pair is said only once.
   */
  private readonly quieted = new Map<string, string>();
  private readonly timers = new Map<
    string,
    { timer: ReturnType<typeof setTimeout>; due: number }
  >();
  private readonly aborts = new Set<AbortController>();
  private poll: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;

  constructor(private readonly o: AgyHookStatesOptions) {
    this.now = o.now ?? (() => Date.now());
    this.alive = o.alive ?? processExists;
    this.busyMs = o.busyMs ?? AGY_BUSY_MS;
    this.pendingMs = o.pendingMs ?? AGY_PENDING_MS;
    this.graceMs = o.graceMs ?? GRACE_MS;
    this.proofMs = o.proofMs ?? PROOF_MS;
    this.folder = new HookStateFolder(o.dir, FILE, parseAgyHookRecord, 4096);
  }

  start(): void {
    this.stopped = false;
    this.refresh();
  }

  stop(): void {
    this.stopped = true;
    if (this.poll) clearTimeout(this.poll);
    this.poll = null;
    this.folder.close();
    for (const { timer } of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    for (const abort of this.aborts) abort.abort();
    this.aborts.clear();
  }

  /**
   * What the hook says of a session's agent: `true` at work, `false` finished, `null` when it
   * can't say and the screen decides.
   */
  busy(sessionId: string): boolean | null {
    const verdict = this.verdict(sessionId);
    return verdict === "busy" ? true : verdict === "idle" ? false : null;
  }

  /**
   * Whether the hook makes this session's state itself, its terminal reporting none: a terminal's
   * own `unknown` for it then changes nothing and is dropped.
   */
  speaks(sessionId: string): boolean {
    return this.spoken.has(sessionId);
  }

  /**
   * A terminal's report of an agent's state, returned to go on: unchanged, except another report
   * of a stop already ended quietly as a cancel (`cancelled`), such as Herdr's idle after its
   * done, which stays quiet. An `unknown` says the terminal reports nothing for the pane (dropped
   * while `speaks`).
   */
  onBackendState(event: AgentStateEvent): AgentStateEvent {
    if (this.stopped) return event;
    if (event.state === "unknown") {
      // Herdr's word for a pane where it tracks no agent, such as a shell before agy starts:
      // as with a terminal that reports none, the hook's word makes the state (`speaks`). What
      // it has said for the pane stands: saying it again would undo a quiet stop.
      this.backend.delete(event.sessionId);
      this.resolve(event.sessionId);
      return event;
    }
    const stopped = event.state === "idle" || event.state === "done";
    const at = this.now();
    const was = this.backend.get(event.sessionId);
    this.backend.set(event.sessionId, {
      state: event.state,
      stopped,
      at,
      workingAt:
        event.state === "working" || event.state === "blocked" ? at : (was?.workingAt ?? 0),
      stoppedAt: !stopped || !was ? 0 : was.stopped ? was.stoppedAt : at,
      fromWork: !stopped || !was ? false : was.stopped ? was.fromWork : was.state === "working",
    });
    // The terminal speaks for this pane now.
    this.spoken.delete(event.sessionId);
    this.resolve(event.sessionId);
    const key = stopped && this.cancelKey(event.sessionId);
    return key && this.quieted.get(event.sessionId) === key ? { ...event, quiet: true } : event;
  }

  /** The pane may run another conversation now: prove it again before believing a hook. */
  onConversationChanged(sessionId: string): void {
    const proof = this.proofs.get(sessionId);
    if (this.stopped || !proof) return;
    // Herdr says this of every pane whenever any tab opens or closes, and names no conversation
    // until it settles: what was proven stands, to its usual expiry, until a lookup says
    // otherwise. A new proof also drops one still in flight, which may predate the change.
    this.proofs.set(sessionId, { root: proof.root, at: proof.at, pending: false, changed: true });
    this.resolve(sessionId);
  }

  forget(sessionId: string): void {
    this.backend.delete(sessionId);
    this.proofs.delete(sessionId);
    this.shown.delete(sessionId);
    this.shownRoot.delete(sessionId);
    this.busySince.delete(sessionId);
    this.spoken.delete(sessionId);
    this.completions.delete(sessionId);
    this.quieted.delete(sessionId);
    const held = this.timers.get(sessionId);
    if (held) clearTimeout(held.timer);
    this.timers.delete(sessionId);
  }

  /** Reads the folder again, then settles every pane a record names or the hook spoke for. */
  refresh(): void {
    if (this.stopped) return;
    this.records = this.load();
    if (this.o.watch !== false)
      this.folder.watch(
        () => this.refresh(),
        () => this.schedulePoll(),
      );
    this.schedulePoll();
    const ids = new Set<string>();
    for (const [id, verdict] of this.shown) if (verdict !== null) ids.add(id);
    if (this.records.length)
      for (const id of this.o.sessions()) {
        const markers = this.o.markers(id);
        if (markers && this.records.some((record) => onPane(record, markers))) ids.add(id);
      }
    for (const id of ids) this.resolve(id);
  }

  private schedulePoll(): void {
    if (this.poll) clearTimeout(this.poll);
    this.poll = null;
    const fastMs = this.o.pollMs ?? POLL_MS;
    if (this.stopped || fastMs <= 0) return;
    const slowMs = this.o.watchedPollMs ?? Math.max(fastMs, WATCHED_POLL_MS);
    const delay = this.folder.watching ? slowMs : fastMs;
    this.poll = setTimeout(() => {
      this.poll = null;
      this.refresh();
    }, delay);
    this.poll.unref?.();
  }

  private load(): readonly AgyHookRecord[] {
    const records = [...this.folder.read()].sort(([, a], [, b]) => b.time - a.time);
    const kept: AgyHookRecord[] = [];
    // Files of an Antigravity that has exited go; so do the oldest subagents' Stops past a few
    // hundred, once they hold their root busy no more (fully idle, or pending too long ago). A
    // conversation still at work, or with work pending, is never dropped, as that could make its
    // root idle; nor is a main conversation's, which holds its root's verdict and finished-turn
    // count.
    const now = this.now();
    const limits = { busyMs: this.busyMs, pendingMs: this.pendingMs };
    for (const [name, record] of records)
      if (
        !this.alive(record.pid) ||
        (kept.length >= RECORDS &&
          record.conversation !== record.root &&
          record.event === "Stop" &&
          now >= agyBusyUntil(record, limits))
      )
        this.folder.remove(name);
      else kept.push(record);
    for (const record of kept)
      if (record.conversation === record.root) {
        // Its last fully idle Stop, even when the next turn's start overwrote it before a read.
        const at = record.event === "Stop" && record.idle ? record.time : record.doneAt || -1;
        this.done.set(record.root, Math.max(this.done.get(record.root) ?? -1, at));
      }
    for (const root of this.done.keys())
      if (!kept.some((record) => record.root === root)) this.done.delete(root);
    return kept;
  }

  /** The hook's verdict for a session, or null when no live, proven record speaks for it. */
  private verdict(sessionId: string): AgyHookVerdict | null {
    const markers = this.o.markers(sessionId);
    if (!markers) return null;
    const candidates = this.records.filter(
      (record) => onPane(record, markers) && this.alive(record.pid),
    );
    if (!candidates.length) return null;
    const proof = this.proofs.get(sessionId);
    const now = this.now();
    const newest = candidates[0]!;
    // A report since the proof, or one just before a proof that found none, made as Antigravity
    // started and perhaps before it could be found, naming another conversation.
    const other =
      !!proof &&
      newest.root !== proof.root &&
      newest.time > proof.at - (proof.root ? 0 : PROVE_GAP_MS);
    if (proof && !proof.pending && proof.retryAt !== undefined && now < proof.retryAt)
      this.recheck(sessionId, proof.retryAt - now);
    else if (
      !proof ||
      (!proof.pending &&
        (proof.changed ||
          now - proof.at >= (proof.root ? this.proofMs : UNPROVEN_MS) ||
          (other && now - proof.at >= PROVE_GAP_MS)))
    )
      this.prove(sessionId);
    else if (!proof.pending)
      // Proved again when it expires, or once the gap is over for another conversation's report.
      this.recheck(
        sessionId,
        proof.at + (other ? PROVE_GAP_MS : proof.root ? this.proofMs : UNPROVEN_MS) - now,
      );
    // A proof still being made again stands only a little past its time.
    const proofLimit = proof ? (proof.root ? this.proofMs : UNPROVEN_MS) + PROVE_MS : 0;
    const root = proof && now - proof.at < proofLimit ? proof.root : null;
    if (proof?.pending && root) this.recheck(sessionId, proof.at + proofLimit - now);
    const mine = root ? candidates.filter((record) => record.root === root) : [];
    if (!mine.length) return null;
    const limits = { busyMs: this.busyMs, pendingMs: this.pendingMs };
    const verdict = agyHookVerdict(mine, { done: this.done.get(root!) ?? -1, now, ...limits });
    const last = mine.reduce((time, record) => Math.max(time, record.time), 0);
    const backend = this.backend.get(sessionId);
    // The terminal saw the agent at work after the hook last said it finished: a hook missed.
    if (verdict === "idle") return backend && backend.workingAt > last ? "unknown" : "idle";
    if (verdict === "unknown" && this.stopUnsettled(sessionId)) {
      // A stop the terminal reported just as the hook's word for the work lapsed may be a real
      // end whose fully idle Stop isn't read yet, or an Esc: busy for the moment either takes.
      this.recheck(sessionId, backend!.stoppedAt + this.graceMs - now);
      return "busy";
    }
    if (verdict !== "busy") return verdict;
    // A stop already ended quietly as a cancel, said again (Herdr's idle after its done): over.
    const cancel = backend?.stopped && this.cancelKey(sessionId);
    if (cancel && this.quieted.get(sessionId) === cancel) return "unknown";
    // Antigravity runs no hook when interrupted, so each record holds the root busy only a
    // while (`agyBusyUntil`): read the verdict again when the next one lets go.
    const until = [
      ...mine.map((record) => agyBusyUntil(record, limits)),
      agyQuietUntil(currentTurn(mine, this.done.get(root!) ?? -1), limits, now),
    ]
      .filter((time) => time > now)
      .reduce((a, b) => Math.min(a, b), Infinity);
    if (until !== Infinity) this.recheck(sessionId, until - now);
    // A terminal that reports the agent stopped after the hook's last event is believed once that
    // report stands for a moment, unless it just follows the main conversation's own Stop saying
    // work is pending, which Herdr reports as idle all the same.
    const main = mine.find((record) => record.conversation === record.root);
    const echo =
      main?.event === "Stop" && !main.idle && backend && backend.at - main.time <= this.graceMs;
    if (backend?.stopped && backend.at > last && !echo) {
      if (now - backend.at >= this.graceMs) return "unknown";
      this.recheck(sessionId, backend.at + this.graceMs - now);
    }
    return "busy";
  }

  private prove(sessionId: string): void {
    // A proof stands from when the lookup began: what it finds was so then, and a report made
    // while it runs may be of a conversation it never saw.
    const startedAt = this.now();
    const last = this.proofs.get(sessionId);
    const proof: Proof = {
      root: last?.root ?? null,
      at: last?.at ?? 0,
      pending: true,
      ...(last?.changed && { changed: true }),
    };
    this.proofs.set(sessionId, proof);
    const abort = new AbortController();
    const signal = abort.signal;
    this.aborts.add(abort);
    const timer = setTimeout(() => abort.abort(), PROVE_MS);
    timer.unref?.();
    void this.o
      .reference(sessionId, signal)
      .then(
        (reference) => ({ reference, failed: false }),
        () => ({ reference: null, failed: true }),
      )
      .then(({ reference, failed }) => {
        clearTimeout(timer);
        this.aborts.delete(abort);
        if (this.stopped || this.proofs.get(sessionId) !== proof) return;
        const value = reference?.agent === "agy" ? reference.value.toLowerCase() : "";
        // A lookup that failed or timed out proves nothing either way: the root it last proved
        // stands, at its old time, so it still expires on schedule. Overwriting it with none would
        // tell the pane "unknown" mid-turn and lose that turn's finish ring.
        // The registry also answers a lookup that failed or timed out with none, so none stands
        // for no proof either while the proven conversation's hook says a turn is going on; a
        // lookup that names another conversation is believed at once.
        const unsure =
          failed || signal.aborted || (reference === null && this.midTurn(sessionId, proof.root));
        if (unsure && proof.root) {
          proof.pending = false;
          proof.retryAt = this.now() + PROVE_GAP_MS;
          this.resolve(sessionId);
          return;
        }
        proof.root = ID.test(value) ? value : null;
        proof.at = startedAt;
        proof.pending = false;
        delete proof.retryAt;
        delete proof.changed;
        this.resolve(sessionId);
      });
  }

  /** The live record of the main conversation the session's pane was proven to run. */
  private mainRecord(sessionId: string): AgyHookRecord | undefined {
    const markers = this.o.markers(sessionId);
    const root = this.proofs.get(sessionId)?.root;
    return markers && root
      ? this.records.find(
          (record) =>
            record.conversation === root && onPane(record, markers) && this.alive(record.pid),
        )
      : undefined;
  }

  /**
   * Whether the work the hook last said went on ended with no Stop, as Esc leaves it: the main
   * conversation's own start of work, or, while the main loop waited on them, a subagent's that
   * was still pending when the main loop stopped. A main loop's Stop saying work is pending with
   * every other subagent stopped fully idle, one after it, is no such thing: that turn ended.
   */
  private lapsedStart(sessionId: string): boolean {
    const main = this.mainRecord(sessionId);
    const markers = this.o.markers(sessionId);
    if (!main || !markers) return false;
    if (main.event === "PreInvocation") return true;
    if (main.idle) return false;
    const limits = { busyMs: this.busyMs, pendingMs: this.pendingMs };
    const mine = this.records.filter(
      (record) => record.root === main.root && onPane(record, markers) && this.alive(record.pid),
    );
    const turn = currentTurn(mine, this.done.get(main.root) ?? -1);
    const now = this.now();
    // The rest ended the turn on the quiet rule, as when the main loop killed a subagent, which
    // runs no hook either: a real end.
    if (agyQuietUntil(turn, limits, now) <= now) return false;
    return turn.some(
      (record) =>
        record.conversation !== record.root &&
        !(record.event === "Stop" && record.idle) &&
        agyBusyUntil(record, limits) > main.time,
    );
  }

  /**
   * Whether the session's proven main conversation last stopped fully idle at or after `since`:
   * a turn of its own ended then, which rings, rather than one from before.
   */
  private finishedSince(sessionId: string, since: number): boolean {
    const main = this.mainRecord(sessionId);
    if (!main) return false;
    return (main.event === "Stop" && main.idle ? main.time : main.doneAt) >= since;
  }

  /** Whether the hook says a turn of this root is going on in the session's pane. */
  private midTurn(sessionId: string, root: string | null): boolean {
    const markers = this.o.markers(sessionId);
    if (!root || !markers) return false;
    const mine = this.records.filter(
      (record) => record.root === root && onPane(record, markers) && this.alive(record.pid),
    );
    const limits = { busyMs: this.busyMs, pendingMs: this.pendingMs };
    return (
      agyHookVerdict(mine, { done: this.done.get(root) ?? -1, now: this.now(), ...limits }) ===
      "busy"
    );
  }

  /**
   * Whether the session's proven main conversation counted another turn done since this last
   * looked. The first look, and an Antigravity started again, set where counting starts.
   */
  private finished(sessionId: string): boolean {
    const main = this.mainRecord(sessionId);
    if (!main) return false;
    const seen = this.completions.get(sessionId);
    this.completions.set(sessionId, { root: main.root, pid: main.pid, done: main.done });
    return seen?.root === main.root && seen.pid === main.pid && main.done > seen.done;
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

  private resolve(sessionId: string): void {
    if (this.stopped) return;
    const next = this.verdict(sessionId);
    const was = this.shown.get(sessionId) ?? null;
    const wasRoot = this.shownRoot.get(sessionId);
    const root = this.proofs.get(sessionId)?.root ?? null;
    const at = this.now();
    if (next === null) {
      this.shown.delete(sessionId);
      this.shownRoot.delete(sessionId);
    } else {
      this.shown.set(sessionId, next);
      this.shownRoot.set(sessionId, root);
    }
    if (next === "busy" && was !== "busy") this.busySince.set(sessionId, at);
    // Counted every time, so a count seen once never rings later.
    const finished = next !== null && this.finished(sessionId);
    const main = this.mainRecord(sessionId);
    if (finished && next !== "idle" && main && !main.idle) {
      // The main conversation counted a turn done since the last look and has already started
      // the next, such as a queued prompt, before the folder was read (its last event a start of
      // work, or a Stop saying work is pending, as when it waits on a subagent): the finished
      // turn ends now, before anything else is said, so it rings. The next then goes on as the terminal
      // says when it reports work, or else through the dialog watch, which the hook makes
      // working. A turn that is simply over ends the usual way, through the dialog watch,
      // which also reads a question on screen; and a subagent started just after the main
      // loop's fully idle Stop keeps the same turn going, to ring once at its end.
      const done: AgentStateEvent = {
        type: "agent-state",
        sessionId,
        state: "done",
        agent: "agy",
        at,
      };
      this.o.deliver({ ...done, finished: true });
      const terminal = this.backend.get(sessionId)?.state;
      if (terminal === "working" || terminal === "blocked")
        this.o.deliver({ ...done, state: terminal });
      else if (terminal !== undefined || this.spoken.has(sessionId)) this.o.deliver(done);
    }
    if (!this.backend.has(sessionId)) {
      // A start of work that lapsed with no Stop after it: Esc, which runs no hook. With no
      // terminal to say so, the turn ends quietly, without the finish ring a real end gets. So
      // does one the pane left for another conversation, such as one resumed after Esc: what
      // that one's hook says is of another turn.
      if (
        was === "busy" &&
        next !== null &&
        next !== "busy" &&
        this.spoken.has(sessionId) &&
        (wasRoot !== root
          ? !this.finishedSince(sessionId, this.busySince.get(sessionId) ?? 0)
          : next === "unknown" && this.lapsedStart(sessionId))
      ) {
        this.o.deliver({
          type: "agent-state",
          sessionId,
          state: "done",
          agent: "agy",
          quiet: true,
          at,
        });
        return;
      }
      // No terminal state of its own: the hook's word makes the agent `done`, which the dialog
      // watch turns into working or waiting; when the hook goes, the state is unknown again.
      if (next !== null && !this.spoken.has(sessionId)) {
        this.spoken.add(sessionId);
        this.o.deliver({ type: "agent-state", sessionId, state: "done", agent: "agy", at });
        return;
      }
      if (next === null && this.spoken.delete(sessionId)) {
        this.o.deliver({ type: "agent-state", sessionId, state: "unknown", agent: "agy", at });
        return;
      }
    } else if (next === "unknown" && this.cancelled(sessionId)) {
      // The terminal's stop ends a turn cancelled with Esc: said again quietly, so the dialog
      // watch lets it through without the finish ring.
      const { state } = this.backend.get(sessionId)!;
      this.o.deliver({ type: "agent-state", sessionId, state, agent: "agy", quiet: true, at });
      return;
    }
    if (next !== was) this.o.changed(sessionId);
  }

  /**
   * The key of a terminal's stop, made after the main conversation's last record, while the hook's
   * last word is work that ended with no Stop (`lapsedStart`); or null. Herdr reports a pane idle
   * or done after Esc like after a real end, which has a fully idle Stop, or ends on the quiet
   * rule. A stop from before the main conversation's last record, such as the turn before's that
   * Herdr never followed with working, is none.
   */
  private cancelKey(sessionId: string): string | null {
    const terminal = this.backend.get(sessionId);
    const main = this.mainRecord(sessionId);
    if (!terminal?.stopped || !main || terminal.stoppedAt <= main.time) return null;
    // Herdr's late report of the turn before's fully idle Stop, landing after a queued prompt
    // started the next, is no Esc.
    if (main.doneAt > 0 && terminal.stoppedAt - main.doneAt <= this.graceMs) return null;
    if (!this.lapsedStart(sessionId)) return null;
    return `${terminal.stoppedAt}:${main.root}:${main.time}`;
  }

  /** `cancelKey`, unless that stop already ended quietly. */
  private cancelStop(sessionId: string): string | null {
    const key = this.cancelKey(sessionId);
    return key && this.quieted.get(sessionId) !== key ? key : null;
  }

  /**
   * Whether such a stop, made from work, was reported less than `graceMs` ago: it may yet prove a
   * real end whose fully idle Stop isn't read yet.
   */
  private stopUnsettled(sessionId: string): boolean {
    const terminal = this.backend.get(sessionId);
    return (
      !!terminal?.fromWork &&
      this.now() - terminal.stoppedAt < this.graceMs &&
      !!this.cancelStop(sessionId)
    );
  }

  /**
   * Whether the hook, no longer vouching for the work, says the terminal's stop ends a turn the
   * owner cancelled with Esc (`cancelStop`), once that stop has stood `graceMs`. Said once.
   */
  private cancelled(sessionId: string): boolean {
    const key = this.cancelStop(sessionId);
    if (!key || this.stopUnsettled(sessionId)) return false;
    this.quieted.set(sessionId, key);
    return true;
  }
}
