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
}

/**
 * What the hook says of one main conversation and its subagents:
 * - `busy`: one of them is still at work (its last event isn't Stop);
 * - `idle`: all stopped and the newest Stop says Antigravity is fully idle;
 * - `unknown`: all stopped, but the newest Stop isn't fully idle: the screen decides.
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
  });
}

/**
 * The verdict for the records of one main conversation and its subagents.
 *
 * Antigravity's main loop stops (Stop, not fully idle) while subagents it started still run, and
 * a subagent can stop while a command it backgrounded still runs, so no single Stop means done.
 * A subagent's Stop can even say fully idle while the main loop still has work to do (seen live),
 * so only the main conversation's own Stop that says fully idle, with nothing newer, is idle:
 * Antigravity's word that nothing else runs, as a subagent interrupted with its turn never reports
 * its end. A subagent's file from before such a Stop (`done`, when the main conversation's file
 * has since been written again) belongs to a finished turn. Otherwise it is
 * busy while any conversation's last event isn't Stop, and unknown, for the screen to decide, once
 * all have stopped.
 */
export function agyHookVerdict(records: readonly AgyHookRecord[], done = -1): AgyHookVerdict {
  // When the main conversation last said all its work was done.
  for (const record of records)
    if (record.conversation === record.root && record.event === "Stop" && record.idle)
      done = Math.max(done, record.time);
  let newest: AgyHookRecord | undefined;
  let stopped = true;
  // Of two events at the same time, the one that says less is taken as the newer.
  const rank = (record: AgyHookRecord) => (record.event !== "Stop" ? 0 : record.idle ? 2 : 1);
  for (const record of records) {
    if (record.conversation !== record.root && record.time < done) continue;
    if (
      !newest ||
      record.time > newest.time ||
      (record.time === newest.time && rank(record) < rank(newest))
    )
      newest = record;
    if (record.event !== "Stop") stopped = false;
  }
  if (!newest) return "unknown";
  if (newest.conversation === newest.root && newest.event === "Stop" && newest.idle) return "idle";
  return stopped ? "unknown" : "busy";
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
  /** How long a busy verdict stands with no further hook event. */
  busyMs?: number;
  /**
   * How long a busy verdict stands against a terminal report, made after the hook's last event,
   * that the agent stopped: Antigravity runs no hook when the owner interrupts it.
   */
  graceMs?: number;
  /** How long a proof that the pane runs a conversation stands before it is checked again. */
  proofMs?: number;
  /** How often the folder is read again. 0 turns the timer off. */
  pollMs?: number;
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
}

const BUSY_MS = 60_000;
const GRACE_MS = 3000;
const PROOF_MS = 30_000;
/** How soon a pane proven to run no Antigravity conversation is proved again. */
const UNPROVEN_MS = 15_000;
/** The least time between two proofs while the newest report names another conversation. */
const PROVE_GAP_MS = 2000;
const PROVE_MS = 5000;
const POLL_MS = 1000;

/**
 * Antigravity's state from its own hooks, as a hint to the dialog watch.
 *
 * Herdr reports an Antigravity pane idle whenever its main loop stops, even with subagents still
 * running, and tmux and iTerm2 report no agent state at all. The dialog watch already reads the
 * screen whenever a terminal reports an agent stopped; `busy` tells it what the hook says first:
 * `true`, still at work, whatever the screen shows (a question on screen still makes it waiting);
 * `false`, really finished; `null`, nothing the hook can vouch for, so the screen's own signs of
 * work decide (`agentBusy`), as before there were hooks. Terminal reports themselves pass through
 * unchanged; for a pane whose terminal reports none, a proven hook report makes it `done` through
 * the dialog watch, which turns it into working or waiting as the hint and the screen say.
 *
 * A record counts for a pane only when its markers name the pane, the pane's own Antigravity
 * conversation, proved natively and checked again every `proofMs`, is its root (so a nested `agy`
 * or another window's conversation that inherited the markers changes nothing), and its
 * Antigravity process still runs. A busy verdict stands only while the hook spoke in the last
 * `busyMs`, and for `graceMs` after a terminal report made after it that the agent stopped:
 * Antigravity runs no hook when the owner presses Esc or quits.
 */
export class AgyHookStates {
  private readonly now: () => number;
  private readonly alive: (pid: number) => boolean;
  private readonly busyMs: number;
  private readonly graceMs: number;
  private readonly proofMs: number;
  private readonly folder: HookStateFolder<AgyHookRecord>;
  private records: readonly AgyHookRecord[] = [];
  /** When each main conversation last said all its work was done, as seen by this service. */
  private readonly done = new Map<string, number>();
  /** When each terminal last reported an agent's state, and whether it said it stopped. */
  private readonly backend = new Map<string, { stopped: boolean; at: number; workingAt: number }>();
  private readonly proofs = new Map<string, Proof>();
  /** The verdict last made known per session; null when the hook had nothing to say. */
  private readonly shown = new Map<string, AgyHookVerdict | null>();
  /** Sessions with no terminal state of their own that this made `done`. */
  private readonly spoken = new Set<string>();
  private readonly timers = new Map<
    string,
    { timer: ReturnType<typeof setTimeout>; due: number }
  >();
  private readonly aborts = new Set<AbortController>();
  private poll: ReturnType<typeof setInterval> | null = null;
  private stopped = false;

  constructor(private readonly o: AgyHookStatesOptions) {
    this.now = o.now ?? (() => Date.now());
    this.alive = o.alive ?? processExists;
    this.busyMs = o.busyMs ?? BUSY_MS;
    this.graceMs = o.graceMs ?? GRACE_MS;
    this.proofMs = o.proofMs ?? PROOF_MS;
    this.folder = new HookStateFolder(o.dir, FILE, parseAgyHookRecord, 4096);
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

  /** A terminal's report of an agent's state; it goes on unchanged, this only notes it. */
  onBackendState(event: AgentStateEvent): void {
    if (this.stopped) return;
    const stopped = event.state === "idle" || event.state === "done";
    const at = this.now();
    const workingAt = this.backend.get(event.sessionId)?.workingAt ?? 0;
    this.backend.set(event.sessionId, {
      stopped,
      at,
      workingAt: event.state === "working" || event.state === "blocked" ? at : workingAt,
    });
    // The terminal speaks for this pane now.
    this.spoken.delete(event.sessionId);
    this.resolve(event.sessionId);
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
    this.spoken.delete(sessionId);
    const held = this.timers.get(sessionId);
    if (held) clearTimeout(held.timer);
    this.timers.delete(sessionId);
  }

  /** Reads the folder again, then settles every pane a record names or the hook spoke for. */
  refresh(): void {
    if (this.stopped) return;
    this.records = this.load();
    if (this.o.watch !== false) this.folder.watch(() => this.refresh());
    const ids = new Set<string>();
    for (const [id, verdict] of this.shown) if (verdict !== null) ids.add(id);
    if (this.records.length)
      for (const id of this.o.sessions()) {
        const markers = this.o.markers(id);
        if (markers && this.records.some((record) => onPane(record, markers))) ids.add(id);
      }
    for (const id of ids) this.resolve(id);
  }

  private load(): readonly AgyHookRecord[] {
    const records = [...this.folder.read()].sort(([, a], [, b]) => b.time - a.time);
    const kept: AgyHookRecord[] = [];
    // Files of an Antigravity that has exited go; so do the oldest stopped ones past a few
    // hundred. A conversation still at work is never dropped, as that could make its root idle.
    for (const [name, record] of records)
      if (!this.alive(record.pid) || (kept.length >= RECORDS && record.event === "Stop"))
        this.folder.remove(name);
      else kept.push(record);
    for (const record of kept)
      if (record.conversation === record.root && record.event === "Stop" && record.idle)
        this.done.set(record.root, Math.max(this.done.get(record.root) ?? -1, record.time));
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
    if (proof && !proof.pending && proof.retryAt !== undefined && now < proof.retryAt)
      this.recheck(sessionId, proof.retryAt - now);
    else if (
      !proof ||
      (!proof.pending &&
        (now - proof.at >= (proof.root ? this.proofMs : UNPROVEN_MS) ||
          (newest.root !== proof.root && newest.time > proof.at && now - proof.at >= PROVE_GAP_MS)))
    )
      this.prove(sessionId);
    else if (!proof.pending)
      this.recheck(sessionId, proof.at + (proof.root ? this.proofMs : UNPROVEN_MS) - now);
    // A proof still being made again stands only a little past its time.
    const root =
      proof && now - proof.at < (proof.root ? this.proofMs : UNPROVEN_MS) + PROVE_MS
        ? proof.root
        : null;
    const mine = root ? candidates.filter((record) => record.root === root) : [];
    if (!mine.length) return null;
    const verdict = agyHookVerdict(mine, this.done.get(root!) ?? -1);
    const last = mine.reduce((time, record) => Math.max(time, record.time), 0);
    const backend = this.backend.get(sessionId);
    // The terminal saw the agent at work after the hook last said it finished: a hook missed.
    if (verdict === "idle") return backend && backend.workingAt > last ? "unknown" : "idle";
    if (verdict !== "busy") return verdict;
    // Antigravity runs no hook when interrupted: a busy word goes stale a while after the last
    // start of work (a Stop since doesn't renew it), and a terminal that reports the agent
    // stopped after the hook's last event is believed once that report stands for a moment.
    const started = mine.reduce(
      (time, record) => (record.event === "Stop" ? time : Math.max(time, record.time)),
      0,
    );
    if (now - started >= this.busyMs) return "unknown";
    if (backend?.stopped && backend.at > last) {
      if (now - backend.at >= this.graceMs) return "unknown";
      this.recheck(sessionId, backend.at + this.graceMs - now);
    }
    this.recheck(sessionId, started + this.busyMs - now);
    return "busy";
  }

  private prove(sessionId: string): void {
    const proof: Proof = {
      root: this.proofs.get(sessionId)?.root ?? null,
      at: this.proofs.get(sessionId)?.at ?? 0,
      pending: true,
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
        if ((failed || signal.aborted) && proof.root) {
          proof.pending = false;
          proof.retryAt = this.now() + PROVE_GAP_MS;
          this.resolve(sessionId);
          return;
        }
        proof.root = ID.test(value) ? value : null;
        proof.at = this.now();
        proof.pending = false;
        delete proof.retryAt;
        this.resolve(sessionId);
      });
  }

  private recheck(sessionId: string, delayMs: number): void {
    if (this.stopped) return;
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

  private resolve(sessionId: string): void {
    if (this.stopped) return;
    const next = this.verdict(sessionId);
    const was = this.shown.get(sessionId) ?? null;
    if (next === null) this.shown.delete(sessionId);
    else this.shown.set(sessionId, next);
    const at = this.now();
    if (!this.backend.has(sessionId)) {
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
    }
    if (next !== was) this.o.changed(sessionId);
  }
}
