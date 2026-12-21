import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import type {
  Capabilities,
  CreateWhere,
  Line,
  SessionInfo,
  TerminalMouseClick,
} from "@shellbell/protocol";
import { canonicalAgent } from "../../agents.js";
import { AntigravityParents } from "../../conversation/antigravity-parent.js";
import { resolveClaudeBackgroundIn } from "../../conversation/claude-background.js";
import { claudeConfigDirs } from "../../conversation/claude-dirs.js";
import {
  antigravityHeld,
  type ProcessBindingOptions,
  runProcessCommand,
} from "../../conversation/process-binding.js";
import {
  type AgentTranscriptReference,
  type ConversationReference,
  sameTranscriptReference,
} from "../../conversation/reference.js";
import { type Logger, safeErrorName } from "../../log.js";
import { cleanLabel, makeNotificationFacts } from "../../notification-context.js";
import { herdrNaming, PROJECT_MAX, type SessionNaming, sameNaming } from "../../session-naming.js";
import { assertHistoryReadRequest } from "../history.js";
import { type ProcessEntry, readProcessTable } from "../host-app.js";
import {
  type AgentState,
  type BackendEvent,
  BackendUnavailable,
  BadWindow,
  type HistoryCapture,
  type HistoryReadRequest,
  type HistoryReadResult,
  type Screen,
  type ScreenReadOptions,
  SessionGone,
  type TerminalBackend,
  Unsupported,
  type VtSource,
} from "../types.js";
import {
  GONE_CODES,
  type HerdrClient,
  HerdrError,
  type HerdrStream,
  INSTALL_HINT,
  semverAtLeast,
  UNSUPPORTED_CODES,
  UPGRADE_HINT,
} from "./client.js";
import { herdrPaneReference } from "./conversation.js";
import { herdrScreen } from "./convert.js";
import {
  alignRecentRows,
  exactPhysicalRows,
  type HerdrHistoryFacts,
  parseHistoryFacts,
  readRecentRows,
  TranscriptReads,
} from "./history.js";
import { herdrAttachShown, readHerdrHostApps } from "./host-apps.js";
import { herdrKeyForBytes } from "./keys.js";
import { HerdrMouseController } from "./mouse.js";
import { HerdrScreenObserver } from "./screen-observer.js";
import type {
  HerdrEvent,
  HerdrSubscription,
  PaneInfo,
  PaneInfoResult,
  PaneLayoutSnapshot,
  PaneProcessInfoResult,
  PaneReadResult,
  PaneScroll,
  SessionSnapshot,
  SessionSnapshotResult,
  TabCreatedResult,
  WorkspaceCreatedResult,
} from "./types.js";
import { HerdrVtSource } from "./vt-source.js";

/** Herdr caps a single `pane.read` at 1000 lines (`line_limit = lines.min(1000)`). */
const MAX_READ_LINES = 1000;
/** Herdr's report moves on with every subagent turn; one proof covers a burst of them. */
const ANTIGRAVITY_REPROVE_MS = 300;
/** How often a pane whose Antigravity report is still unresolved is proved again. */
const ANTIGRAVITY_RETRY_MS = 2000;
/**
 * How long a reported Antigravity conversation no parent claims stays unresolved before it counts
 * as a new top-level one, when no presence lock says. Antigravity records a subagent's id in its
 * parent once the subagent has started, which may come just after the subagent's own hook.
 */
const ANTIGRAVITY_UNLINKED_MS = 30_000;
/** Cap on events buffered during a bootstrap, so a storm cannot grow without bound. */
const MAX_BUFFERED_EVENTS = 1000;

/**
 * The lifecycle subscriptions we always want, plus the two per-pane ones. Herdr has no incremental
 * "add subscription" method, so this list is fixed for the life of a stream and the pane set
 * changing means opening a new stream (two-phase, see `openStream`).
 */
export function herdrSubscriptions(paneIds: string[]): HerdrSubscription[] {
  const subs: HerdrSubscription[] = [
    { type: "pane.created" },
    { type: "pane.closed" },
    { type: "pane.exited" },
    { type: "pane.updated" },
    { type: "pane.focused" },
    { type: "pane.moved" },
    { type: "pane.agent_detected" },
    { type: "tab.created" },
    { type: "tab.closed" },
    { type: "tab.focused" },
    { type: "tab.renamed" },
    { type: "tab.moved" },
    { type: "workspace.created" },
    { type: "workspace.updated" },
    { type: "workspace.closed" },
    { type: "workspace.focused" },
    { type: "workspace.renamed" },
    { type: "workspace.moved" },
    { type: "workspace.reordered" },
    { type: "layout.updated" },
  ];
  for (const paneId of paneIds) {
    subs.push({ type: "pane.agent_status_changed", pane_id: paneId });
    subs.push({ type: "pane.scroll_changed", pane_id: paneId });
  }
  return subs;
}

const AGENT_STATES = new Set<string>(["working", "blocked", "idle", "done", "unknown"]);

function agentStateOf(v: unknown): AgentState {
  return typeof v === "string" && AGENT_STATES.has(v) ? (v as AgentState) : "unknown";
}

/**
 * `working` -> running, `idle`/`done` -> finished, `blocked` -> the new state. Herdr's
 * `done` is "idle and not yet seen in the Herdr UI"; the phone cannot observe that, so both map to
 * `finished` on purpose.
 */
const SESSION_STATE: Record<AgentState, SessionInfo["state"]> = {
  working: "running",
  blocked: "blocked",
  idle: "finished",
  done: "finished",
  unknown: "unknown",
};

/** agent name, else pane title, else cwd basename, else "Pane". */
function titleOf(pane: PaneInfo): string {
  const cwd = pane.foreground_cwd ?? pane.cwd;
  const base = cwd ? cwd.split("/").filter(Boolean).pop() : undefined;
  return (
    pane.display_agent || pane.agent || pane.title || pane.terminal_title_stripped || base || "Pane"
  );
}

function errName(err: unknown): string {
  return safeErrorName(err);
}

function str(v: unknown): string | undefined {
  return typeof v === "string" ? v : undefined;
}

function scrollOf(v: unknown): PaneScroll | undefined {
  return v && typeof v === "object" ? (v as PaneScroll) : undefined;
}

function sameSet(a: string[], b: Set<string>): boolean {
  return a.length === b.size && a.every((x) => b.has(x));
}

/** What an Antigravity pane's process proves about its conversation; see `antigravityForeground`. */
type AntigravityProof =
  | { status: "unchanged" | "unavailable" }
  | {
      status: "resolved";
      session: string;
      owner: string;
      /** The lock this proof found, remembered only once the proof stands. */
      held?: { process: string; session: string };
      /** Herdr's report is unresolved: the pane's conversation is kept and proved again. */
      unsettled?: boolean;
    };

interface Pane {
  /** The pane's proven conversation; for Antigravity, not necessarily Herdr's last report. */
  conversation: AgentTranscriptReference | null;
  /** Herdr's own last report, which for Antigravity may name a subagent's conversation. */
  reported?: AgentTranscriptReference | null;
  /** The Antigravity conversation has been proved since Herdr's report last changed. */
  agyProven?: boolean;
  conversationOwner: string;
  conversationSeq: number;
  conversationRevision: number;
  terminalId: string;
  paneId: string;
  workspaceId: string;
  tabId: string;
  title: string;
  cwd?: string;
  /** Project, agent and task for the phone's row (`herdrNaming`); written only by a snapshot. */
  naming: SessionNaming;
  /** The workspace's label, shown as the phone's group header. */
  windowLabel?: string;
  /** Layout rect width in cells, else 80. */
  cols: number;
  /** Latest buffer viewport height when reported, else layout rect height, else 24. */
  rows: number;
  windowNumber: number;
  tabIndex: number;
  paneIndex: number;
  focused: boolean;
  agentStatus: AgentState;
  /** `scroll.max_offset_from_bottom`: rows above the viewport = our `scrollbackTotal`. */
  scrollMax: number;
  scrollOffset?: number;
  /** Set when a `pane.scroll_changed` event carried no usable numbers. */
  scrollStale: boolean;
  scrollFetchedAt: number;
  scrollEventSeq: number;
  /** Stamped only when a layout event has applied pane geometry directly. */
  layoutEventSeq: number;
  /**
   * `eventSeq` value stamped when a live, revision-ordered `pane_updated` last updated
   * `agentStatus`. Guards against an in-flight `session.snapshot` reverting a status a fresher
   * event already applied while the RPC was outstanding (race, review fix 4).
   * `pane_agent_status_changed` no longer stamps this: it is a
   * hint, not a mutation, so there is nothing of its own to protect from being reverted.
   */
  statusSeq: number;
  /**
   * `pane_updated.pane.revision`, a monotonic content counter. `screen-changed`
   * fires whenever a `pane_updated` event or a post-reconnect snapshot carries a different value.
   */
  revision: number;
}

interface StreamState {
  cancelled: boolean;
  live: boolean;
  buffer: HerdrEvent[];
  stream: HerdrStream | null;
  /** M-6: set once this bootstrap has already logged an overflow, so a storm logs only once. */
  overflowed: boolean;
}

/** One current epoch per captured pane. Old tokens retain evidence only through the WeakMap. */
interface HistoryEpoch {
  readonly sessionId: string;
  readonly paneId: string;
  readonly stream: StreamState;
  readonly revision: number;
  readonly cols: number;
  readonly rows: number;
  certified?: HerdrHistoryFacts;
}

interface HistoryEvidence {
  readonly epoch: HistoryEpoch;
  readonly facts: HerdrHistoryFacts;
  readonly visible: readonly Line[];
}

type FactsResult = { facts: HerdrHistoryFacts } | { reason: "changed" | "busy" };

function sameFacts(a: HerdrHistoryFacts, b: HerdrHistoryFacts): boolean {
  return (
    a.paneId === b.paneId &&
    a.terminalId === b.terminalId &&
    a.revision === b.revision &&
    a.history === b.history &&
    a.viewportRows === b.viewportRows &&
    a.offset === b.offset
  );
}

export interface HerdrBackendOptions {
  client: HerdrClient;
  log: Logger;
  /** poll for the socket every 2 s after the server goes away. */
  reconnectMs?: number;
  /** Debounce before a lifecycle-hint snapshot refresh / stream rebuild. */
  syncDebounceMs?: number;
  /** Minimum gap between `pane.get` scroll refreshes for one pane. */
  scrollRefreshMs?: number;
  /** Native content observation cadence; JSON pane revisions do not track screen output. */
  screenPollMs?: number;
  backgroundScreenPollMs?: number;
  mouse?: Pick<HerdrMouseController, "configure" | "close" | "available" | "click"> &
    Partial<Pick<HerdrMouseController, "verifiedExecutable" | "unavailableReason">>;
  /** Desktop apps running a Herdr client; undefined when they cannot be determined. */
  hostApps?: (socketPath: string) => Promise<string[] | undefined>;
  /** Herdr announces no client attach or detach, so the host apps are polled. */
  hostAppPollMs?: number;
  /** For `waitForVisibleAttach`; macOS's process table by default. */
  processTable?: () => Promise<ReadonlyMap<number, ProcessEntry> | undefined>;
  /**
   * Claude's process-owned registry resolves conversations moved into a background agent, and
   * Antigravity's presence locks the conversation its process has open.
   */
  processBinding?: Pick<ProcessBindingOptions, "claudeDirs" | "run" | "antigravityDir">;
  platform?: string;
  /** See `ANTIGRAVITY_UNLINKED_MS`. */
  antigravityUnlinkedMs?: number;
}

export class HerdrBackend implements TerminalBackend {
  readonly name = "herdr" as const;
  get capabilities(): Capabilities {
    return {
      subscribe: true,
      // Herdr has no prompt/command lifecycle and no exit codes at all: the idle heuristic (8.8) and
      // `agent-state` carry the whole notification story.
      prompts: false,
      createSession: true,
      terminalInput: true,
      terminalPaste: true,
      focus: true,
      history: true,
      // `pane.read` has no stable absolute line numbering, so the tracker must use `lineKey` overlap.
      absoluteLines: false,
      vtStream: true,
      ...(this.mouse.available ? { mouseClick: true } : {}),
    };
  }
  private readonly mouse: NonNullable<HerdrBackendOptions["mouse"]>;

  private panes = new Map<string, Pane>();
  private historyEpochs = new Map<string, HistoryEpoch>();
  private historyCaptures = new WeakMap<HistoryCapture, HistoryEvidence>();
  private byPaneId = new Map<string, string>();
  private order: string[] = [];
  private workspaces = new Set<string>();
  private focusedWorkspace: string | null = null;
  /**
   * Bumped every time a live, revision-ordered `pane_updated` event applies a status to a pane;
   * captured just before each `session.snapshot` request so the (later) response can tell whether
   * a per-pane status it is about to apply has since gone stale (review fix 4). Not touched by
   * `pane_agent_status_changed`: that event is a hint, so it has
   * nothing of its own to protect from reversion.
   */
  private eventSeq = 0;
  private conversationEpoch = randomUUID();
  private conversationSupported = false;
  private conversationPending = true;
  private conversationHintRevision = 0;

  private readonly handlers = new Set<(e: BackendEvent) => void>();
  private readonly log: Logger;
  private readonly client: HerdrClient;
  private readonly screenObserver: HerdrScreenObserver;

  private active: StreamState | null = null;
  private subscribedPaneIds = new Set<string>();

  private closed = true;
  private retryTimer: NodeJS.Timeout | null = null;
  private syncTimer: NodeJS.Timeout | null = null;
  private syncBusy = false;
  private wantSnapshot = false;
  private wantResubscribe = false;
  private shownIn: string[] = [];
  /** Tabs this service made for a phone, by their root terminal, so one not shown can close. */
  private createdTabs = new Map<string, string>();
  private hostAppTimer: NodeJS.Timeout | null = null;
  private hostAppGeneration = 0;

  constructor(private readonly opts: HerdrBackendOptions) {
    this.client = opts.client;
    this.mouse = opts.mouse ?? new HerdrMouseController({ socketPath: this.client.socketPath });
    this.log = opts.log.child({ backend: "herdr" });
    this.screenObserver = new HerdrScreenObserver({
      watchedMs: opts.screenPollMs,
      backgroundMs: opts.backgroundScreenPollMs,
      targets: () => {
        const stream = this.active;
        if (this.closed || !stream?.live) return [];
        return [...this.panes].map(([id, pane]) => ({
          id,
          identity: pane.paneId,
          current: () => {
            const current = this.panes.get(id);
            return (
              !this.closed &&
              this.active === stream &&
              current?.paneId === pane.paneId &&
              current.rows === pane.rows &&
              current.cols === pane.cols
            );
          },
          read: () => this.getScreen(id),
        }));
      },
      changed: (id) => {
        this.historyEpochs.delete(id);
        this.emit({ type: "screen-changed", sessionId: id });
      },
      failed: () => this.log.warn("herdr screen observation failed"),
    });
  }

  /** `false` while the socket is down, so the registry drops us from `hello`. */
  get isConnected(): boolean {
    return !this.closed && this.active !== null;
  }

  // ---- lifecycle ----

  async connect(): Promise<void> {
    this.closed = false;
    this.conversationSupported = false;
    // Gate 1: semver (throws BackendUnavailable). Gate 2: the discovery snapshot doubles as the
    // `session.snapshot` feature probe -- it landed in 0.7.2 -- and tells us which panes exist, so
    // the very first subscription already covers all of them.
    const pong = await this.client.ping();
    // This native version admits session reports against the current agent owner.
    // Recognizing an optional JSON field in an older server is not sufficient proof.
    this.conversationSupported =
      typeof pong.version === "string" &&
      /^v?\d+\.\d+\.\d+$/.test(pong.version.trim()) &&
      semverAtLeast(pong.version, [0, 9, 5]) === true;
    await this.mouse.configure(pong.version);
    let discovered: string[] = [];
    try {
      const res = await this.client.request<SessionSnapshotResult>("session.snapshot", {});
      discovered = assertSnapshot(res?.snapshot).panes.map((p) => p.pane_id);
    } catch (err) {
      throw this.unavailable(err);
    }
    try {
      await this.openStream(discovered);
    } catch (err) {
      if (err instanceof BackendUnavailable) throw err;
      throw this.unavailable(err);
    }
    // A reconnect replaces the previous connection's poll rather than adding a second one.
    if (this.hostAppTimer) clearTimeout(this.hostAppTimer);
    this.hostAppGeneration++;
    void this.refreshHostApps();
  }

  /**
   * Waits until a window on this computer shows the terminal, as tmux's `waitForVisibleClient`
   * does. Starting the app is not proof: a locked or sleeping Mac opens no window, which would
   * leave a new workspace only the phone can see. Without a process table (other systems) the
   * launch is trusted; on macOS a missing table counts as not shown.
   */
  async waitForVisibleAttach(
    terminalId: string,
    { timeoutMs = 15_000, intervalMs = 250 }: { timeoutMs?: number; intervalMs?: number } = {},
  ): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const table = await (this.opts.processTable ?? readProcessTable)().catch(() => undefined);
      if (!table && (this.opts.platform ?? process.platform) !== "darwin") return true;
      if (table && herdrAttachShown(table, terminalId)) return true;
      if (this.closed || Date.now() >= deadline) return false;
      await new Promise((resolve) => setTimeout(resolve, intervalMs));
    }
  }

  private async refreshHostApps(): Promise<void> {
    this.hostAppTimer = null;
    const generation = this.hostAppGeneration;
    const read = this.opts.hostApps ?? readHerdrHostApps;
    const apps = (await read(this.client.socketPath).catch(() => undefined)) ?? [];
    // A close, or a close and reconnect, while `ps` ran owns the timer from here.
    if (this.closed || generation !== this.hostAppGeneration) return;
    if (apps.join("\n") !== this.shownIn.join("\n")) {
      this.shownIn = apps;
      this.emit({ type: "layout-changed" });
    }
    this.hostAppTimer = setTimeout(
      () => void this.refreshHostApps(),
      this.opts.hostAppPollMs ?? 10_000,
    );
    this.hostAppTimer.unref?.();
  }

  private unavailable(err: unknown): BackendUnavailable {
    if (err instanceof BackendUnavailable) return err;
    const detail = err instanceof Error ? err.message : String(err);
    if (err instanceof HerdrError && UNSUPPORTED_CODES.has(err.code))
      return new BackendUnavailable(
        `herdr does not support session.snapshot (${detail})`,
        UPGRADE_HINT,
      );
    if (err instanceof HerdrError && err.code === "malformed")
      return new BackendUnavailable(
        `herdr answered session.snapshot with junk (${detail})`,
        UPGRADE_HINT,
      );
    return new BackendUnavailable(detail, INSTALL_HINT);
  }

  async close(): Promise<void> {
    this.closed = true;
    this.mouse.close();
    this.screenObserver.stop();
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    for (const timer of this.antigravityRetries.values()) clearTimeout(timer);
    this.antigravityRetries.clear();
    if (this.syncTimer) clearTimeout(this.syncTimer);
    this.syncTimer = null;
    if (this.hostAppTimer) clearTimeout(this.hostAppTimer);
    this.hostAppTimer = null;
    this.hostAppGeneration++;
    this.shownIn = [];
    const active = this.active;
    this.active = null;
    if (active) {
      active.cancelled = true;
      active.stream?.close();
    }
    this.panes.clear();
    this.historyEpochs.clear();
    this.byPaneId.clear();
    this.order = [];
    // Review fix 5: leaving any of these set would surface as one spurious sync/rebuild on a
    // future `connect()` of the SAME instance, and a handler left registered after `close()`
    // would keep firing for an owner that thinks it long since unsubscribed.
    this.wantSnapshot = false;
    this.wantResubscribe = false;
    this.syncBusy = false;
    this.subscribedPaneIds.clear();
    this.handlers.clear();
  }

  on(handler: (e: BackendEvent) => void): () => void {
    this.handlers.add(handler);
    return () => this.handlers.delete(handler);
  }

  // ---- sessions ----

  paneMarkers(sessionId: string) {
    const paneId = this.panes.get(sessionId)?.paneId;
    return paneId ? { herdr: paneId } : undefined;
  }

  async conversationReference(
    sessionId: string,
    signal: AbortSignal,
  ): Promise<ConversationReference | null> {
    const pane = this.panes.get(sessionId);
    const active = this.active;
    if (
      signal.aborted ||
      !pane ||
      !this.isConnected ||
      !active?.live ||
      this.conversationPending ||
      !this.conversationSupported
    )
      return null;
    const owner = pane.conversationOwner;
    const reported = pane.reported;
    const bound = pane.conversation?.agent === "agy" ? pane.conversation.value.toLowerCase() : null;
    const order = ++this.antigravityProofs;
    const revision = pane.conversationRevision;
    const epoch = this.conversationEpoch;
    try {
      const result = await this.client.request<PaneInfoResult>(
        "pane.get",
        { pane_id: pane.paneId },
        { signal },
      );
      if (result?.pane?.pane_id !== pane.paneId || result.pane.terminal_id !== sessionId)
        return null;
      const nativeReference = herdrPaneReference(result.pane);
      let listed: Promise<readonly { pid: number; name?: string }[]> | null = null;
      const processes = () =>
        (listed ??= (async () => {
          let processes: PaneProcessInfoResult;
          try {
            processes = await this.client.request<PaneProcessInfoResult>(
              "pane.process_info",
              { pane_id: pane.paneId },
              { signal },
            );
          } catch (error) {
            if (error instanceof HerdrError && UNSUPPORTED_CODES.has(error.code)) return [];
            throw error;
          }
          if (
            processes?.process_info?.pane_id !== pane.paneId ||
            !Array.isArray(processes.process_info.foreground_processes)
          )
            throw new Error("Missing native process evidence");
          return processes.process_info.foreground_processes;
        })());
      const foreground = async () => (await processes()).map((process) => process.pid);
      const run = this.opts.processBinding?.run ?? runProcessCommand;
      const agy = nativeReference?.agent === "agy";
      const background = agy
        ? await this.antigravityForeground(
            pane.paneId,
            nativeReference,
            bound,
            processes,
            signal,
            run,
          )
        : await resolveClaudeBackgroundIn(
            this.opts.processBinding?.claudeDirs ?? claudeConfigDirs(),
            nativeReference,
            foreground,
            signal,
            run,
          );
      if (background.status === "unavailable") return null;
      const reference =
        background.status === "resolved" && nativeReference
          ? Object.freeze({ ...nativeReference, value: background.session })
          : nativeReference;
      // Antigravity's own conversation is the pane's: the one its process proves it holds, not
      // whichever subagent's hook Herdr heard last. Only a different proven one is a change.
      const identity = agy ? reference : nativeReference;
      const current = this.panes.get(sessionId);
      if (
        signal.aborted ||
        this.closed ||
        this.active !== active ||
        this.conversationPending ||
        this.conversationEpoch !== epoch ||
        !current ||
        current.paneId !== pane.paneId ||
        current.conversationOwner !== owner ||
        result?.pane?.pane_id !== pane.paneId ||
        result.pane.terminal_id !== sessionId ||
        !Number.isSafeInteger(result.pane.revision) ||
        result.pane.revision < revision
      )
        return null;
      // Only a proof still current may say which conversation the agent last held: a slower,
      // older one must not bring back a conversation a newer proof has moved on from.
      const proved = agy ? (background as AntigravityProof) : null;
      if (agy) {
        if ((this.antigravityStood.get(pane.paneId) ?? 0) > order) return null;
        this.antigravityStood.set(pane.paneId, order);
      }
      if (proved?.status === "resolved" && proved.held)
        this.antigravityHeld.set(pane.paneId, proved.held);
      this.setConversationReference(current, identity, result.pane.revision);
      // A report that came in meanwhile is proved by the next proof, not this one. One this proof
      // couldn't resolve is proved again shortly, the pane's conversation kept meanwhile.
      const unsettled = proved?.status === "resolved" && !!proved.unsettled;
      if (agy && !unsettled && sameTranscriptReference(current.reported ?? null, reported ?? null))
        current.agyProven = true;
      if (unsettled) this.retryAntigravity(sessionId);
      // Even an unchanged proof is newer than any snapshot already in flight.
      // Native session identity changes need not advance the pane revision.
      current.conversationSeq = ++this.eventSeq;
      if (
        signal.aborted ||
        this.closed ||
        this.active !== active ||
        this.conversationPending ||
        this.conversationEpoch !== epoch ||
        this.panes.get(sessionId) !== current ||
        !sameTranscriptReference(identity, current.conversation)
      )
        return null;
      // The agent state from this same read, fresher than any event already handled. A state
      // Herdr can't name proves nothing, so it is left out and the caller reads the screen.
      const state = agentStateOf(result.pane.agent_status);
      return reference
        ? Object.freeze({
            ...reference,
            owner: `${epoch}:${current.conversationOwner}${!agy && background.status === "resolved" ? `:${background.owner}` : ""}`,
            ...(state !== "unknown" && { waiting: state === "blocked" }),
            ...(!agy && background.status === "resolved" && { background: true as const }),
          })
        : null;
    } catch (error) {
      // Native errors can contain paths or private process metadata. Missing proof stays private.
      if (error instanceof HerdrError && GONE_CODES.has(error.code)) {
        this.invalidateConversations();
        this.scheduleSync("snapshot");
      }
      return null;
    }
  }

  /**
   * Antigravity's Herdr integration names the conversation whose hook ran last, which is often a
   * subagent's or a background task's own conversation. The pane's agent holds one presence
   * lock, for the conversation on screen: that one is followed. While the same process holds no
   * lock for a moment, or more than one, the conversation it last proved stands. With no lock at
   * all, such as an older Antigravity, a subagent's conversation leads to its top-level parent.
   *
   * Only evidence of another top-level conversation moves the pane off the one `bound`: a report
   * nothing resolves keeps it, `unsettled`, and is proved again. One no parent claims becomes the
   * pane's after `ANTIGRAVITY_UNLINKED_MS`. `held` is the lock to remember once the proof stands.
   */
  private async antigravityForeground(
    paneId: string,
    reference: AgentTranscriptReference,
    bound: string | null,
    foreground: () => Promise<readonly { pid: number; name?: string }[]>,
    signal: AbortSignal,
    run: NonNullable<ProcessBindingOptions["run"]>,
  ): Promise<AntigravityProof> {
    try {
      const listed = await foreground();
      if (listed.length > 256 || listed.some(({ pid }) => !Number.isSafeInteger(pid) || pid < 1))
        return { status: "unavailable" };
      // Only the agent's own process holds the lock; its helpers needn't be listed one by one.
      const named = listed.filter(
        ({ name }) => typeof name === "string" && canonicalAgent(name) === "agy",
      );
      const pids = [...new Set((named.length ? named : listed).map(({ pid }) => pid))];
      const dir =
        this.opts.processBinding?.antigravityDir ?? join(homedir(), ".gemini", "antigravity-cli");
      const held = await antigravityHeld(
        pids,
        dir,
        signal,
        run,
        (this.opts.platform as NodeJS.Platform | undefined) ?? process.platform,
      );
      const value = reference.value.toLowerCase();
      const holder = pids.join(",");
      const last = this.antigravityHeld.get(paneId);
      const same = last?.process === holder;
      const resolved = (
        session: string,
        extra?: { held?: { process: string; session: string }; unsettled?: boolean },
      ): AntigravityProof => {
        // Anything but waiting for a parent to claim the report ends that wait.
        if (!extra?.unsettled) this.antigravityUnlinked.delete(paneId);
        return session === value && !extra
          ? { status: "unchanged" }
          : { status: "resolved", session, owner: `agy-presence:${session}`, ...extra };
      };
      /**
       * Nothing says which conversation is the agent's: the one shown stands until something does,
       * proved again shortly when time may tell.
       */
      const unresolved = (retry = true): AntigravityProof =>
        !bound
          ? { status: "unavailable" }
          : bound === value || !retry
            ? resolved(bound)
            : resolved(bound, { unsettled: true });
      if (held.size === 1) {
        const session = [...held][0]!;
        return resolved(session, { held: { process: holder, session } });
      }
      if (same && (held.size === 0 || held.has(last.session))) return resolved(last.session);
      if (held.size > 1) {
        if (bound && held.has(bound)) return resolved(bound);
        return held.has(value) ? resolved(value) : unresolved();
      }
      this.antigravityParents ??= new AntigravityParents(join(dir, "conversations"));
      const lineage = await this.antigravityParents.topLevel(
        value,
        [last?.session, bound].filter((id): id is string => !!id),
      );
      if (lineage.kind === "parent") return resolved(lineage.id);
      // A parent chain doesn't change: proving it again wouldn't tell more.
      if (lineage.kind === "unknown") return unresolved(false);
      // No parent has recorded it, yet: a subagent only just started, or a new top-level one.
      if (!bound || bound === value) return resolved(value);
      const pending = this.antigravityUnlinked.get(paneId);
      const since = pending?.value === value ? pending.since : Date.now();
      if (Date.now() - since < (this.opts.antigravityUnlinkedMs ?? ANTIGRAVITY_UNLINKED_MS)) {
        this.antigravityUnlinked.set(paneId, { value, since });
        return unresolved();
      }
      return resolved(value);
    } catch {
      return { status: "unavailable" };
    }
  }

  /** A report no proof has resolved yet: proved again shortly while the pane still names it. */
  private retryAntigravity(sessionId: string): void {
    if (this.closed || this.antigravityRetries.has(sessionId)) return;
    const timer = setTimeout(() => {
      this.antigravityRetries.delete(sessionId);
      const pane = this.panes.get(sessionId);
      if (pane?.conversation?.agent === "agy" && !pane.agyProven)
        this.reproveAntigravity(sessionId);
    }, ANTIGRAVITY_RETRY_MS);
    timer.unref?.();
    this.antigravityRetries.set(sessionId, timer);
  }
  private readonly antigravityRetries = new Map<string, ReturnType<typeof setTimeout>>();
  /** Per pane, a reported conversation no parent has claimed, and since when. */
  private readonly antigravityUnlinked = new Map<string, { value: string; since: number }>();
  /** Antigravity proofs in the order they started, and per pane the newest that has stood. */
  private antigravityProofs = 0;
  private readonly antigravityStood = new Map<string, number>();

  /** The conversation each pane's `agy` process last held a presence lock for. */
  private readonly antigravityHeld = new Map<string, { process: string; session: string }>();
  private antigravityParents: AntigravityParents | null = null;
  /** Panes whose Antigravity conversation is being proved again, after Herdr named another. */
  private readonly antigravityReproving = new Map<string, { again: boolean }>();

  /**
   * Herdr named another Antigravity conversation for this pane. That is no proof by itself: it
   * may be one of the agent's subagents. Prove the pane's conversation again; only a different
   * proven one changes it.
   */
  private reproveAntigravity(sessionId: string): void {
    if (this.closed) return;
    const running = this.antigravityReproving.get(sessionId);
    if (running) {
      // A proof under way may have read the locks before this report: prove once more after it.
      running.again = true;
      return;
    }
    const state = { again: false };
    this.antigravityReproving.set(sessionId, state);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    setTimeout(() => {
      void this.conversationReference(sessionId, controller.signal)
        .catch(() => null)
        .finally(() => {
          clearTimeout(timer);
          this.antigravityReproving.delete(sessionId);
          if (state.again && this.panes.has(sessionId)) this.reproveAntigravity(sessionId);
        });
    }, ANTIGRAVITY_REPROVE_MS);
  }

  /** Proves each Antigravity pane's conversation Herdr's report alone names so far. */
  private proveAntigravity(): void {
    for (const pane of this.panes.values())
      if (pane.conversation?.agent === "agy" && !pane.agyProven)
        this.reproveAntigravity(pane.terminalId);
  }

  /**
   * What a Herdr report makes a pane's conversation. A report naming another Antigravity
   * conversation of the same agent keeps the one already shown, and only asks for new proof.
   */
  private reportedConversation(
    pane: Pick<Pane, "conversation" | "reported" | "terminalId" | "agyProven"> | undefined,
    reported: AgentTranscriptReference | null,
  ): AgentTranscriptReference | null {
    if (pane?.conversation?.agent !== "agy" || reported?.agent !== "agy") return reported;
    if (!pane.agyProven || !sameTranscriptReference(pane.reported ?? null, reported))
      this.reproveAntigravity(pane.terminalId);
    return pane.conversation;
  }

  /** Idle agent transcript sizes Herdr last read in full; see `HerdrVtSourceOptions`. */
  private readonly transcripts = new TranscriptReads();

  private setConversationReference(
    pane: Pane,
    reference: AgentTranscriptReference | null,
    revision: number,
  ): void {
    if (revision < pane.conversationRevision) return;
    if (revision > pane.conversationRevision) {
      pane.conversationRevision = revision;
      pane.conversationSeq = ++this.eventSeq;
    }
    if (sameTranscriptReference(pane.conversation, reference)) return;
    pane.conversation = reference;
    pane.conversationOwner = randomUUID();
    pane.conversationSeq = ++this.eventSeq;
    this.emit({ type: "conversation-changed", sessionId: pane.terminalId });
  }

  private invalidateConversations(): void {
    this.conversationHintRevision++;
    if (this.conversationPending) return;
    this.conversationPending = true;
    this.conversationEpoch = randomUUID();
    for (const pane of this.panes.values())
      this.emit({ type: "conversation-changed", sessionId: pane.terminalId });
  }

  async notificationFacts(sessionId: string) {
    const p = this.panes.get(sessionId);
    if (!p || !this.isConnected) return undefined;
    // Herdr names a pane's agent from the process it runs on this computer, so that pane's folder
    // is this computer's. Any other pane could be running ssh, which Herdr doesn't say.
    const agent = p.naming.agent?.kind;
    return makeNotificationFacts(
      {
        sessionId,
        cwd: p.cwd,
        title: p.title,
        sessionLabel: "Herdr",
      },
      agent,
      agent ? "local-process" : "reported",
    );
  }

  async listSessions(): Promise<SessionInfo[]> {
    return this.order
      .map((id) => this.panes.get(id))
      .filter((p): p is Pane => p !== undefined)
      .map((p) => this.toInfo(p));
  }

  async getScreen(sessionId: string, options?: ScreenReadOptions): Promise<Screen> {
    const pane = this.pane(sessionId);
    const epoch = options?.history ? this.captureEpoch(pane) : undefined;
    if (pane.scrollStale) await this.refreshScroll(pane);
    const before = epoch && this.ownsHistory(epoch) ? await this.historyFacts(epoch) : undefined;
    // `visible` follows the Mac client's scroll position. `detection` reads
    // Herdr's live bottom buffer independently, though it has no ANSI styles.
    let source: "visible" | "detection" =
      !pane.scrollStale &&
      pane.scrollOffset === 0 &&
      (!before || !("facts" in before) || before.facts.offset === 0)
        ? "visible"
        : "detection";
    const read = (selected: "visible" | "detection") =>
      this.call<PaneReadResult>(sessionId, "pane.read", {
        pane_id: pane.paneId,
        source: selected,
        format: selected === "visible" ? "ansi" : "text",
      });
    let res = await read(source);
    if (source === "visible" && (pane.scrollStale || pane.scrollOffset !== 0)) {
      source = "detection";
      res = await read(source);
    }
    if (
      source === "detection" &&
      (res?.type !== "pane_read" ||
        res.read?.pane_id !== pane.paneId ||
        res.read.source !== "detection" ||
        res.read.format !== "text" ||
        res.read.truncated ||
        typeof res.read.text !== "string")
    )
      throw new Error("Herdr live bottom screen unavailable");
    const screen = herdrScreen({
      text: res?.read?.text ?? "",
      rows: pane.rows,
      cols: pane.cols,
      scrollMax: pane.scrollMax,
    });
    if (
      source === "detection" ||
      !epoch ||
      !this.ownsHistory(epoch) ||
      !before ||
      !("facts" in before)
    )
      return screen;
    const raw = exactPhysicalRows(res, {
      paneId: epoch.paneId,
      source: "visible",
      rows: epoch.rows,
      cols: epoch.cols,
      minRows: 0,
    });
    if (!raw || before.facts.offset !== 0) return screen;
    const after = await this.historyFacts(epoch);
    if (!this.ownsHistory(epoch) || !("facts" in after)) return screen;
    if (!sameFacts(before.facts, after.facts)) {
      this.revokeHistory(epoch);
      return screen;
    }
    epoch.certified = after.facts;
    const token = Object.freeze({});
    this.historyCaptures.set(token, {
      epoch,
      facts: after.facts,
      visible: raw,
    });
    // The event/snapshot scroll cache can lag pane.get. The reported boundary
    // must describe the same native facts as this certified capture token.
    screen.scrollbackTotal = after.facts.history;
    const current = this.pane(sessionId);
    current.scrollMax = after.facts.history;
    current.scrollOffset = after.facts.offset;
    // Preserve these newer native facts against a snapshot requested before
    // certification, and keep uncaptured/observer reads on the same boundary.
    current.scrollEventSeq = ++this.eventSeq;
    screen.historyCapture = token;
    return screen;
  }

  async getHistoryPage(sessionId: string, request: HistoryReadRequest): Promise<HistoryReadResult> {
    assertHistoryReadRequest(request);
    if (request.signal.aborted) return { status: "cancelled" };
    this.pane(sessionId);
    const evidence = this.historyCaptures.get(request.capture);
    if (!evidence || evidence.epoch.sessionId !== sessionId) {
      return { status: "unavailable", reason: "unanchored" };
    }
    const { epoch, facts } = evidence;
    const stopped = (): HistoryReadResult | undefined =>
      request.signal.aborted
        ? { status: "cancelled" }
        : !this.ownsHistory(epoch)
          ? { status: "reset" }
          : undefined;
    const initialStop = stopped();
    if (initialStop) return initialStop;
    if (
      request.reported < facts.history ||
      request.reported > Number.MAX_SAFE_INTEGER - facts.viewportRows
    ) {
      return { status: "unavailable", reason: "unanchored" };
    }
    const first = await this.historyFacts(epoch);
    const firstStop = stopped();
    if (firstStop) return firstStop;
    if (!("facts" in first)) return { status: "unavailable", reason: first.reason };
    if (!sameFacts(facts, first.facts)) {
      this.revokeHistory(epoch);
      return { status: "reset" };
    }
    const oldest = request.reported - facts.history;
    let candidate: HistoryReadResult;
    if (request.before <= oldest) {
      candidate = {
        status: "boundary",
        reason: request.before === oldest ? "end" : "truncated",
        oldestAvailable: oldest,
      };
    } else {
      const desiredFrom = Math.max(request.before - request.count, oldest);
      const earliest = request.reported + evidence.visible.length - MAX_READ_LINES;
      if (request.before <= earliest) return { status: "unavailable", reason: "fetch-window" };
      const want = Math.min(MAX_READ_LINES, facts.viewportRows + (request.reported - desiredFrom));
      if (!Number.isSafeInteger(want) || want < 1 || want > MAX_READ_LINES) {
        return { status: "unavailable", reason: "fetch-window" };
      }
      let read: Awaited<ReturnType<typeof readRecentRows>>;
      try {
        // One transcript read at a time per terminal (see `TranscriptReads.exclusive`).
        read = await this.transcripts.exclusive(epoch.sessionId, () =>
          readRecentRows((method, params) => this.client.request(method, params), {
            paneId: epoch.paneId,
            cols: epoch.cols,
            viewportRows: facts.viewportRows,
            lines: want,
            anchorRows: evidence.visible.length,
            expect: facts.history + evidence.visible.length,
            // A page needs every row it asks for: no smaller read can align, so one read only.
            maxReads: 1,
            // A page cancelled while it waited for the queue reads nothing.
            budget: {
              now: Date.now,
              deadline: Number.POSITIVE_INFINITY,
              stopped: () => stopped() !== undefined,
            },
          }),
        );
      } catch (err) {
        return (
          stopped() ?? {
            status: "unavailable",
            reason: err instanceof HerdrError && err.code === "agent_not_idle" ? "busy" : "changed",
          }
        );
      }
      const readStop = stopped();
      if (readStop) return readStop;
      const aligned =
        read &&
        alignRecentRows(read.rows, {
          viewportRows: facts.viewportRows,
          historyRows: facts.history,
          requestedRows: want,
          visible: evidence.visible,
        });
      if (!aligned) return { status: "unavailable", reason: "changed" };
      const availableFrom = oldest + aligned.from;
      const from = Math.max(desiredFrom, availableFrom);
      if (from >= request.before) return { status: "unavailable", reason: "fetch-window" };
      candidate = {
        status: "page",
        from,
        to: request.before,
        oldestAvailable: oldest,
        lines: aligned.lines.slice(from - availableFrom, request.before - availableFrom),
      };
    }
    const last = await this.historyFacts(epoch);
    const finalStop = stopped();
    if (finalStop) return finalStop;
    if (!("facts" in last)) return { status: "unavailable", reason: last.reason };
    if (!sameFacts(facts, last.facts)) {
      this.revokeHistory(epoch);
      return { status: "reset" };
    }
    epoch.certified = last.facts;
    return candidate;
  }

  private captureEpoch(pane: Pane): HistoryEpoch | undefined {
    if (this.closed || !this.active || this.active.cancelled) return undefined;
    if (pane.scrollOffset !== undefined && pane.scrollOffset !== 0) return undefined;
    const existing = this.historyEpochs.get(pane.terminalId);
    if (existing && this.ownsHistory(existing)) return existing;
    const epoch: HistoryEpoch = {
      sessionId: pane.terminalId,
      paneId: pane.paneId,
      stream: this.active,
      revision: pane.revision,
      cols: pane.cols,
      rows: pane.rows,
    };
    this.historyEpochs.set(pane.terminalId, epoch);
    return epoch;
  }

  private ownsHistory(epoch: HistoryEpoch): boolean {
    const pane = this.panes.get(epoch.sessionId);
    return (
      !this.closed &&
      this.active === epoch.stream &&
      !epoch.stream.cancelled &&
      this.historyEpochs.get(epoch.sessionId) === epoch &&
      pane?.paneId === epoch.paneId &&
      pane.cols === epoch.cols &&
      pane.rows === epoch.rows &&
      pane.revision === epoch.revision
    );
  }

  private revokeHistory(epoch: HistoryEpoch): void {
    if (this.historyEpochs.get(epoch.sessionId) === epoch)
      this.historyEpochs.delete(epoch.sessionId);
  }

  private async historyFacts(epoch: HistoryEpoch): Promise<FactsResult> {
    try {
      const result = await this.client.request<PaneInfoResult>("pane.get", {
        pane_id: epoch.paneId,
      });
      // Validate against the response's own native IDs first: a well-formed different identity
      // is a contradiction, not merely a malformed response from the requested pane.
      const facts = parseHistoryFacts(result, result?.pane?.pane_id, result?.pane?.terminal_id);
      if (!facts) return { reason: "changed" };
      if (
        this.ownsHistory(epoch) &&
        (facts.paneId !== epoch.paneId ||
          facts.terminalId !== epoch.sessionId ||
          facts.viewportRows !== epoch.rows ||
          (epoch.certified && !sameFacts(epoch.certified, facts)))
      ) {
        this.revokeHistory(epoch);
      }
      return { facts };
    } catch (err) {
      return {
        reason: err instanceof HerdrError && err.code === "agent_not_idle" ? "busy" : "changed",
      };
    }
  }

  /**
   * best-effort, styled, bounded. `source:"recent"` returns the **last** N lines of the
   * buffer (screen included), N <= 1000. `before` is in the same coordinate system as the
   * `scrollbackTotal` we emit (`scroll.max_offset_from_bottom` = the index of the screen's first
   * row), so `depth` is how far above our own screen top the requested page ends. There is no
   * stable absolute numbering (`absoluteLines: false`), so a short page plus `oldestAvailable` is
   * how the phone learns it has reached the top.
   */
  async getHistory(
    sessionId: string,
    before: number,
    count: number,
  ): Promise<{ lines: Line[]; oldestAvailable: number }> {
    const pane = this.pane(sessionId);
    const stream = this.active;
    const { scrollMax, rows, cols } = pane;
    const depth = Math.max(0, scrollMax - before);
    const want = Math.min(MAX_READ_LINES, depth + count + rows);
    // Let temporary failures reach the legacy request handler as retryable
    // errors. An empty successful page would permanently mark history ended.
    const res = await this.call<PaneReadResult>(sessionId, "pane.read", {
      pane_id: pane.paneId,
      source: "recent",
      format: "ansi",
      lines: want,
    });
    const unavailable = () =>
      new BackendUnavailable(
        "History temporarily unavailable",
        "Retry history after output settles.",
      );
    const visible = await this.call<PaneReadResult>(sessionId, "pane.read", {
      pane_id: pane.paneId,
      source: "visible",
      format: "ansi",
    });
    const tail = exactPhysicalRows(visible, {
      paneId: pane.paneId,
      source: "visible",
      rows,
      cols,
      minRows: 0,
    });
    if (!tail) throw unavailable();
    const read = await this.transcripts.exclusive(pane.terminalId, () =>
      readRecentRows((method, params) => this.call(sessionId, method, params), {
        paneId: pane.paneId,
        cols,
        viewportRows: rows,
        lines: want,
        anchorRows: tail.length,
        expect: scrollMax + tail.length,
        ansi: res,
        maxReads: 1,
      }),
    );
    const aligned =
      read &&
      alignRecentRows(read.rows, {
        viewportRows: rows,
        historyRows: scrollMax,
        requestedRows: want,
        visible: tail,
      });
    if (!aligned || (before > 0 && aligned.from >= before)) throw unavailable();
    if (
      this.closed ||
      this.active !== stream ||
      stream?.cancelled ||
      this.panes.get(sessionId) !== pane ||
      pane.rows !== rows ||
      pane.cols !== cols ||
      pane.scrollMax !== scrollMax
    )
      throw unavailable();
    const end = Math.max(0, scrollMax - depth - aligned.from);
    const start = Math.max(0, end - count);
    const lines = aligned.lines.slice(start, end);
    const oldestAvailable =
      aligned.from === 0 && start === 0 ? Math.max(0, before - lines.length) : 0;
    return { lines, oldestAvailable };
  }

  /**
   * `pane.send_text` writes literal bytes and never submits, so anything that ends in a
   * newline is split into text + a real `enter` key, and a payload that is exactly one named key's
   * bytes goes out as that key.
   */
  async sendText(sessionId: string, text: string): Promise<void> {
    const pane = this.pane(sessionId);
    const whole = herdrKeyForBytes(text);
    if (whole) {
      // Never log keys. A key name is still a keystroke, so this
      // records only that one key was sent -- not which one.
      this.log.debug("herdr key");
      await this.call(sessionId, "pane.send_keys", { pane_id: pane.paneId, keys: [whole] });
      return;
    }
    // Never log the text itself -- only its length.
    this.log.debug("herdr text", { len: text.length });
    if (text.endsWith("\r") || text.endsWith("\n")) {
      const body = text.slice(0, -1);
      if (body) await this.call(sessionId, "pane.send_text", { pane_id: pane.paneId, text: body });
      await this.call(sessionId, "pane.send_keys", { pane_id: pane.paneId, keys: ["enter"] });
      return;
    }
    await this.call(sessionId, "pane.send_text", { pane_id: pane.paneId, text });
  }

  async clickMouse(sessionId: string, click: TerminalMouseClick): Promise<void> {
    const pane = this.pane(sessionId);
    const active = this.active;
    const current = () => {
      const now = this.panes.get(sessionId);
      return (
        !this.closed &&
        this.active === active &&
        active?.live === true &&
        now?.paneId === pane.paneId &&
        now.cols === click.cols &&
        now.rows === click.rows &&
        (now.scrollOffset ?? 0) === 0
      );
    };
    if (!this.mouse.available || !current()) throw new Unsupported("mouse input unavailable");
    // A fresh authoritative layout prevents a stale phone grid from resizing the laptop pane.
    const snapshot = assertSnapshot(
      (await this.client.request<SessionSnapshotResult>("session.snapshot", {}))?.snapshot,
    );
    const identity = snapshot.panes.find((entry) => entry.terminal_id === sessionId);
    const rect = snapshot.layouts
      .flatMap((layout) => layout.panes)
      .find((entry) => entry.pane_id === pane.paneId)?.rect;
    if (
      !current() ||
      identity?.pane_id !== pane.paneId ||
      identity.scroll?.offset_from_bottom !== 0 ||
      rect?.width !== click.cols ||
      rect.height !== click.rows
    )
      throw new Unsupported("mouse grid changed");
    await this.mouse.click(sessionId, click, current);
  }

  async sendInput(sessionId: string, data: string): Promise<void> {
    const pane = this.pane(sessionId);
    await this.call(sessionId, "pane.send_text", { pane_id: pane.paneId, text: data });
  }

  async paste(sessionId: string, text: string, submit: boolean): Promise<void> {
    const pane = this.pane(sessionId);
    await this.call(sessionId, "pane.send_input", {
      pane_id: pane.paneId,
      text,
      keys: submit ? ["Enter"] : [],
    });
  }

  async createSession(where: CreateWhere): Promise<string> {
    if (where.kind === "split") {
      const pane = this.pane(where.sessionId);
      // Shellbell's axis names the DIVIDER (like iTerm2's SplitPane.VERTICAL): "vertical" puts the
      // new pane to the right. Herdr's "down" is a horizontal divider. It has no left/up split.
      const res = await this.client.request<PaneInfoResult>("pane.split", {
        target_pane_id: pane.paneId,
        direction: where.direction === "vertical" ? "right" : "down",
        focus: false,
      });
      const id = str(res?.pane?.terminal_id);
      if (!id) throw new Error("herdr pane.split returned no terminal_id");
      // The snapshot is the only writer of the map: ask for one and return the new id now.
      this.scheduleSync("snapshot");
      return id;
    }
    if (where.windowId !== undefined && !this.workspaces.has(where.windowId))
      throw new BadWindow(where.windowId);
    const workspaceId = where.windowId ?? this.focusedWorkspace ?? [...this.workspaces][0];
    if (!workspaceId) {
      return this.createWorkspaceSession();
    }
    const res = await this.client.request<TabCreatedResult>("tab.create", {
      workspace_id: workspaceId,
      focus: false,
    });
    const id = str(res?.root_pane?.terminal_id);
    if (!id) throw new Error("herdr tab.create returned no terminal_id");
    const tabId = str(res?.tab?.tab_id);
    if (tabId) {
      this.createdTabs.set(id, tabId);
      if (this.createdTabs.size > 16)
        this.createdTabs.delete(this.createdTabs.keys().next().value!);
    }
    this.scheduleSync("snapshot");
    return id;
  }

  /**
   * A tab or split lands in a workspace every Herdr client can reach: shown on this computer
   * while a desktop app runs a client of this server, read afresh, not from the cached list.
   * A pane or workspace that has gone is reported as gone.
   */
  async shownOnComputer(where: CreateWhere): Promise<boolean> {
    if (where.kind === "split") this.pane(where.sessionId);
    else if (where.windowId !== undefined && !this.workspaces.has(where.windowId))
      throw new SessionGone(where.windowId);
    const read = this.opts.hostApps ?? readHerdrHostApps;
    const apps = await read(this.client.socketPath).catch(() => undefined);
    return !this.closed && this.isConnected && (apps?.length ?? 0) > 0;
  }

  /** The focused workspace, while a desktop client shows this server. */
  async focusedWindow(): Promise<string | undefined> {
    const workspace = this.focusedWorkspace ?? [...this.workspaces][0];
    if (!workspace) return undefined;
    return (await this.shownOnComputer({ kind: "tab", backend: "herdr", windowId: workspace }))
      ? workspace
      : undefined;
  }

  /** Closes a tab this service just made for a phone, when no client showed it after all. */
  async discardSession(sessionId: string): Promise<void> {
    const tabId = this.createdTabs.get(sessionId);
    if (!tabId) throw new SessionGone(sessionId);
    this.createdTabs.delete(sessionId);
    await this.client.request("tab.close", { tab_id: tabId });
    this.scheduleSync("snapshot");
  }

  /** only ever from an explicit user action — this marks a `done` agent as seen. */
  async createWorkspaceSession(): Promise<string> {
    return (await this.createWorkspace()).terminalId;
  }

  /** A new workspace's root terminal, with the workspace id needed to close it again. */
  async createWorkspace(): Promise<{ terminalId: string; workspaceId?: string }> {
    const created = await this.client.request<WorkspaceCreatedResult>("workspace.create", {
      cwd: homedir(),
      focus: false,
    });
    const id = str(created?.root_pane?.terminal_id);
    if (!id) throw new Error("herdr workspace.create returned no terminal_id");
    this.scheduleSync("snapshot");
    const workspaceId =
      str(created?.workspace?.workspace_id) ?? str(created?.root_pane?.workspace_id);
    return workspaceId ? { terminalId: id, workspaceId } : { terminalId: id };
  }

  /** Close a workspace this service just created when its desktop window could not open. */
  async closeWorkspace(workspaceId: string): Promise<void> {
    await this.client.request("workspace.close", { workspace_id: workspaceId });
    this.scheduleSync("snapshot");
  }

  get terminalSocketPath(): string {
    return this.client.socketPath;
  }
  get terminalAttachExecutable(): string | undefined {
    return this.isConnected ? this.mouse.verifiedExecutable : undefined;
  }

  /** Why `terminalAttachExecutable` is missing while Herdr runs, for the phone to show. */
  get terminalAttachIssue(): string | undefined {
    return this.isConnected && this.terminalAttachExecutable === undefined
      ? this.mouse.unavailableReason
      : undefined;
  }

  async focus(sessionId: string): Promise<void> {
    const pane = this.pane(sessionId);
    await this.call(sessionId, "pane.focus", { pane_id: pane.paneId });
  }

  setWatched(ids: string[]): void {
    this.screenObserver.setWatched(ids);
  }

  private emit(e: BackendEvent): void {
    for (const h of this.handlers) {
      try {
        h(e);
      } catch (err) {
        this.log.warn("event handler failed", { error: errName(err) });
      }
    }
  }

  /** Herdr's pane redrawn as a raw stream, polled; see `HerdrVtSource`. */
  openVtStream(sessionId: string): VtSource {
    this.pane(sessionId);
    return new HerdrVtSource({
      request: (method, params) => this.call(sessionId, method, params),
      pane: () => {
        const pane = this.closed ? undefined : this.panes.get(sessionId);
        return (
          pane && {
            paneId: pane.paneId,
            terminalId: pane.terminalId,
            cols: pane.cols,
            rows: pane.rows,
            agentStatus: pane.agentStatus,
            agent: pane.naming.agent !== undefined,
          }
        );
      },
      log: this.opts.log,
      transcripts: this.transcripts,
    });
  }

  private pane(sessionId: string): Pane {
    const pane = this.panes.get(sessionId);
    if (!pane) throw new SessionGone(sessionId);
    return pane;
  }

  /**
   * Every pane-targeted call goes through here so a stale pane target does two things: tell the
   * caller (`SessionGone`) and ask the snapshot -- the only authority -- to reconcile, which is
   * what actually emits `session-removed` if the pane is really gone.
   */
  private async call<T>(
    sessionId: string,
    method: string,
    params: Record<string, unknown>,
  ): Promise<T> {
    try {
      return await this.client.request<T>(method, params);
    } catch (err) {
      if (err instanceof HerdrError && GONE_CODES.has(err.code)) {
        this.scheduleSync("snapshot");
        throw new SessionGone(sessionId);
      }
      throw err;
    }
  }

  private toInfo(p: Pane): SessionInfo {
    return {
      id: p.terminalId,
      backend: "herdr",
      title: p.title,
      cwd: p.cwd,
      ...p.naming,
      ...(p.windowLabel ? { windowLabel: p.windowLabel } : {}),
      cols: Math.max(1, p.cols),
      rows: Math.max(1, p.rows),
      windowId: p.workspaceId,
      windowNumber: p.windowNumber,
      tabId: p.tabId,
      tabIndex: p.tabIndex,
      paneIndex: p.paneIndex,
      // Herdr has no "my window is frontmost" signal; pane focus is the closest thing.
      isFocusedOnMac: p.focused,
      state: SESSION_STATE[p.agentStatus],
      ...(this.shownIn.length > 0 ? { shownIn: [...this.shownIn] } : {}),
    };
  }

  private sortOrder(): void {
    this.order = [...this.panes.values()]
      .sort(
        (a, b) =>
          a.windowNumber - b.windowNumber ||
          a.tabIndex - b.tabIndex ||
          a.paneIndex - b.paneIndex ||
          a.paneId.localeCompare(b.paneId),
      )
      .map((p) => p.terminalId);
  }

  // ---- stream / sync ----

  /**
   * Two-phase: the new subscription connection is opened and **acked** — and is already
   * buffering events — before it replaces the current one, so the handover loses nothing. The
   * snapshot that follows is the only writer of the pane map; if it fails, the new stream is closed
   * and the reconnect poll takes over.
   */
  private async openStream(paneIds?: string[]): Promise<void> {
    const ids = paneIds ?? [...this.byPaneId.keys()];
    const state: StreamState = {
      cancelled: false,
      live: false,
      buffer: [],
      stream: null,
      overflowed: false,
    };
    const stream = await this.client.subscribe(herdrSubscriptions(ids), {
      onEvent: (e) => {
        if (state.cancelled) return;
        if (state.live) {
          this.onEvent(e);
          return;
        }
        if (state.buffer.length < MAX_BUFFERED_EVENTS) {
          state.buffer.push(e);
          return;
        }
        // M-6: a storm past the cap drops events with no compensating action; log once (count
        // only, never event content) and make sure the round ends with a fresh snapshot so
        // whatever a dropped hint would have told us gets picked up anyway.
        if (!state.overflowed) {
          state.overflowed = true;
          this.log.warn("herdr bootstrap event buffer overflowed; dropping events", {
            max: MAX_BUFFERED_EVENTS,
          });
        }
        if (this.active === state) this.invalidateConversations();
        this.scheduleSync("snapshot");
      },
      onEnd: (reason) => {
        if (!state.cancelled && this.active === state) this.onStreamEnd(reason);
      },
    });
    state.stream = stream;
    if (this.closed) {
      state.cancelled = true;
      stream.close();
      return;
    }
    const previous = this.active;
    this.active = state;
    this.conversationEpoch = randomUUID();
    this.conversationPending = true;
    this.conversationHintRevision++;
    for (const pane of this.panes.values())
      this.emit({ type: "conversation-changed", sessionId: pane.terminalId });
    this.historyEpochs.clear();
    this.subscribedPaneIds = new Set(ids);
    if (previous) {
      previous.cancelled = true;
      previous.stream?.close();
    }
    try {
      await this.refreshSnapshot();
    } catch (err) {
      state.cancelled = true;
      stream.close();
      if (this.active === state) this.active = null;
      throw err;
    }
    // A superseded snapshot can settle harmlessly; its bootstrap still owns no live event replay.
    if (state.cancelled || this.closed || this.active !== state) return;
    // Only now do buffered events run — against a map the snapshot has already installed.
    state.live = true;
    const buffered = state.buffer;
    state.buffer = [];
    for (const e of buffered) this.onEvent(e);
    this.screenObserver.start();
    this.emit({ type: "layout-changed" });
    // Proofs resume once both the snapshot and the buffered-event replay have settled.
    if (!this.conversationPending && this.active === state) {
      this.proveAntigravity();
      this.emit({ type: "conversation-settled" });
    }
  }

  private async refreshSnapshot(): Promise<void> {
    // Captured BEFORE the round-trip: any live, revision-ordered `pane_updated` event that bumps a
    // pane's `statusSeq` past this value while the request is outstanding is fresher than the
    // response about to arrive (review fix 4).
    const requestSeq = this.eventSeq;
    const stream = this.active;
    const conversationHint = this.conversationHintRevision;
    try {
      const res = await this.client.request<SessionSnapshotResult>("session.snapshot", {});
      if (this.closed || this.active !== stream) return;
      this.applySnapshot(assertSnapshot(res?.snapshot), requestSeq);
      // A snapshot that showed the pane set changed has a stream rebuild queued; that rebuild
      // starts a new generation and settles itself. Settling here would let every reader re-read
      // its chat only to lose it again a moment later.
      if (
        this.conversationHintRevision === conversationHint &&
        this.conversationPending &&
        !this.wantResubscribe
      ) {
        this.conversationPending = false;
        if (stream?.live) {
          this.proveAntigravity();
          this.emit({ type: "conversation-settled" });
        }
      }
    } catch (err) {
      // An old reconciliation failure must not tear down a replacement stream.
      if (this.closed || this.active !== stream) return;
      throw err;
    }
  }

  /**
   * every lifecycle event is a hint. They coalesce into one debounced, single-flight
   * snapshot (and, when the pane set changed, one stream rebuild). Nothing here can be scheduled by
   * the work it triggers, so there is no loop.
   */
  private scheduleSync(reason: "snapshot" | "resubscribe"): void {
    if (this.closed) return;
    if (reason === "resubscribe") this.wantResubscribe = true;
    else this.wantSnapshot = true;
    if (this.syncTimer) return;
    this.syncTimer = setTimeout(() => {
      this.syncTimer = null;
      void this.runSync().catch((err) => {
        this.log.warn("herdr sync crashed", { error: errName(err) });
      });
    }, this.opts.syncDebounceMs ?? 250);
    this.syncTimer.unref?.();
  }

  private async runSync(): Promise<void> {
    if (this.syncBusy || this.closed) return;
    this.syncBusy = true;
    try {
      while ((this.wantResubscribe || this.wantSnapshot) && !this.closed && this.active) {
        const resubscribe = this.wantResubscribe;
        this.wantResubscribe = false;
        this.wantSnapshot = false;
        if (resubscribe) await this.openStream();
        else await this.refreshSnapshot();
      }
    } catch (err) {
      // The socket is the only thing that can fail here; treat it as a disconnect so the normal
      // reconnect path (and its `session-removed` storm) runs exactly once.
      this.log.warn("herdr sync failed", { error: errName(err) });
      this.onStreamEnd("sync-failed");
    } finally {
      this.syncBusy = false;
    }
  }

  /** the server exiting removes the socket file; poll for it every 2 s. */
  private onStreamEnd(reason: string): void {
    if (this.closed) return;
    this.screenObserver.stop();
    // A rebuild or snapshot queued for this stream is obsolete: the reconnect builds both
    // afresh. Left set, a rebuild flag would hold proofs back with nothing left to clear it.
    if (this.syncTimer) clearTimeout(this.syncTimer);
    this.syncTimer = null;
    this.wantSnapshot = false;
    this.wantResubscribe = false;
    const active = this.active;
    this.active = null;
    this.historyEpochs.clear();
    if (active) {
      active.cancelled = true;
      active.stream?.close();
    }
    this.log.info("herdr stream ended", { reason });
    // Loudly: the tracker drops its viewers, the EventEngine forgets each session (so a pane that
    // comes back blocked counts as a first sighting, not a transition), and `isConnected` is false.
    const ids = [...this.order];
    this.panes.clear();
    this.byPaneId.clear();
    this.order = [];
    this.subscribedPaneIds.clear();
    for (const id of ids) this.emit({ type: "session-removed", sessionId: id });
    this.emit({ type: "layout-changed" });
    this.scheduleReconnect();
  }

  private scheduleReconnect(): void {
    if (this.closed || this.retryTimer) return;
    const delay = this.opts.reconnectMs ?? 2000;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      void this.connect().catch((err) => {
        this.log.debug("herdr reconnect failed", { error: errName(err) });
        this.scheduleReconnect();
      });
    }, delay);
    this.retryTimer.unref?.();
  }

  // ---- snapshot ----

  private applySnapshot(snap: SessionSnapshot, requestSeq = 0): void {
    const workspaceNumbers = new Map<string, number>();
    const workspaceLabels = new Map<string, string>();
    const workspaces = new Set<string>();
    for (const w of snap.workspaces ?? []) {
      workspaces.add(w.workspace_id);
      workspaceNumbers.set(w.workspace_id, w.number ?? 0);
      const label = cleanLabel(typeof w.label === "string" ? w.label : undefined, PROJECT_MAX);
      if (label) workspaceLabels.set(w.workspace_id, label);
    }
    const tabNumbers = new Map<string, number>();
    for (const t of snap.tabs ?? []) tabNumbers.set(t.tab_id, t.number ?? 0);
    const rects = rectIndex(snap.layouts ?? []);

    const prev = this.panes;
    const next = new Map<string, Pane>();
    const byPaneId = new Map<string, string>();
    const changed: { id: string; state: AgentState; agent?: string }[] = [];
    // I-1: the snapshot is the sole writer of `title`/`cwd`, so it is the only place that can
    // notice one changed on a pane that merely got renamed/`cd`ed -- the event path already emits
    // `title-changed` for its own title updates (`pane.agent_status_changed`), this closes the gap
    // for `tab.renamed`/`pane.moved` (which only ever schedule a snapshot) and for a KNOWN pane's
    // `pane.updated` once that handler's own title/cwd check (below) has scheduled one too --
    // `pane.updated` carries no `agent`/`display_agent` name, so this snapshot pass is what
    // actually applies a shell pane's new title/cwd and emits `title-changed` for it.
    const titleChanged = new Set<string>();
    const conversationChanged = new Set<string>();
    // a pane that already existed with a different numeric `revision` missed
    // its `pane_updated` event while the stream was down (reconnect gap) -- emit `screen-changed`
    // so a stale phone screen gets refreshed. First sight of a pane stores its revision silently.
    const revisionChanged = new Set<string>();
    for (const info of snap.panes) {
      const id = info.terminal_id ?? info.pane_id;
      const was = prev.get(id);
      // A lifecycle/transport gap can reset native revisions while reusing ids.
      // Only a continuously observed pane may carry its identity watermark forward.
      const priorConversation =
        !this.conversationPending && was?.paneId === info.pane_id ? was : undefined;
      const fresh =
        !priorConversation ||
        (priorConversation.conversationSeq <= requestSeq &&
          info.revision >= priorConversation.conversationRevision);
      const reported = fresh ? herdrPaneReference(info) : priorConversation.reported;
      const conversation = fresh
        ? // Across a resynchronisation too, Herdr naming a subagent is no proof of a change.
          this.reportedConversation(
            priorConversation ?? (was?.paneId === info.pane_id ? was : undefined),
            reported ?? null,
          )
        : priorConversation.conversation;
      const agyProven =
        !!priorConversation?.agyProven &&
        sameTranscriptReference(priorConversation.reported ?? null, reported ?? null);
      const sameConversation =
        priorConversation && sameTranscriptReference(priorConversation.conversation, conversation);
      const conversationOwner = sameConversation
        ? priorConversation.conversationOwner
        : randomUUID();
      const conversationSeq = sameConversation
        ? priorConversation.conversationSeq
        : ++this.eventSeq;
      const conversationRevision = Math.max(
        priorConversation?.conversationRevision ?? 0,
        Number.isSafeInteger(info.revision) ? info.revision : 0,
      );
      if (was && !sameConversation) conversationChanged.add(id);
      const rect = rects.get(info.pane_id);
      const snapshotState = agentStateOf(info.agent_status);
      // Review fix 4: a live, revision-ordered `pane_updated` event applied to this pane AFTER the
      // `session.snapshot` request was issued is fresher than the value this response carries —
      // keep it rather than reverting (and never emit a stale `agent-state` for the revert).
      const statusSeq = was?.statusSeq ?? 0;
      const staleStatus = statusSeq > requestSeq;
      const staleScroll = was?.paneId === info.pane_id && was.scrollEventSeq > requestSeq;
      const staleLayout = was?.paneId === info.pane_id && was.layoutEventSeq > requestSeq;
      const state = staleStatus ? (was?.agentStatus ?? snapshotState) : snapshotState;
      const viewportRows = info.scroll?.viewport_rows;
      const title = titleOf(info);
      const cwd = info.foreground_cwd ?? info.cwd;
      const windowLabel = workspaceLabels.get(info.workspace_id);
      const naming = herdrNaming(info, windowLabel);
      if (
        was &&
        (was.title !== title ||
          was.cwd !== cwd ||
          was.windowLabel !== windowLabel ||
          !sameNaming(was.naming, naming))
      )
        titleChanged.add(id);
      // Same freshness rule as `statusSeq` above: a live `pane_updated` that landed after this
      // `session.snapshot` request was issued already applied a `revision` at least this fresh, so
      // the (older) snapshot answer must not rewind it or emit a spurious `screen-changed` for the
      // "revert". `staleStatus` is driven entirely by `pane_updated`'s own `statusSeq` stamp now
      // (`pane_agent_status_changed` no longer stamps it), so this stays correct even when the
      // fresher event never touched `revision` at all -- `was.revision` is simply left untouched in
      // that case.
      const revision = staleStatus
        ? (was?.revision ?? (typeof info.revision === "number" ? info.revision : 0))
        : typeof info.revision === "number"
          ? info.revision
          : (was?.revision ?? 0);
      if (
        !staleStatus &&
        was &&
        typeof info.revision === "number" &&
        typeof was.revision === "number" &&
        info.revision !== was.revision
      )
        revisionChanged.add(id);
      next.set(id, {
        conversation,
        reported,
        agyProven,
        conversationOwner,
        conversationSeq,
        conversationRevision,
        terminalId: id,
        paneId: info.pane_id,
        workspaceId: info.workspace_id,
        tabId: info.tab_id,
        title,
        cwd,
        naming,
        windowLabel,
        cols: staleLayout ? was!.cols : (rect?.cols ?? was?.cols ?? 80),
        rows: staleScroll ? was!.rows : Math.max(1, viewportRows ?? rect?.rows ?? was?.rows ?? 24),
        windowNumber: workspaceNumbers.get(info.workspace_id) ?? 0,
        tabIndex: tabNumbers.get(info.tab_id) ?? 0,
        paneIndex: staleLayout ? was!.paneIndex : (rect?.order ?? 0),
        focused: info.focused === true || info.pane_id === snap.focused_pane_id,
        agentStatus: state,
        scrollMax: staleScroll
          ? was!.scrollMax
          : (info.scroll?.max_offset_from_bottom ?? was?.scrollMax ?? 0),
        scrollOffset: staleScroll
          ? was!.scrollOffset
          : (info.scroll?.offset_from_bottom ?? was?.scrollOffset),
        scrollStale: staleScroll
          ? was!.scrollStale
          : (was?.scrollStale ?? false) ||
            (rect !== undefined && (viewportRows === undefined || viewportRows !== rect.rows)),
        scrollFetchedAt: staleScroll
          ? was!.scrollFetchedAt
          : rect !== undefined && (viewportRows === undefined || viewportRows !== rect.rows)
            ? 0
            : (was?.scrollFetchedAt ?? 0),
        scrollEventSeq: was?.scrollEventSeq ?? 0,
        layoutEventSeq: was?.layoutEventSeq ?? 0,
        statusSeq,
        revision,
      });
      byPaneId.set(info.pane_id, id);
      workspaces.add(info.workspace_id);
      if (!staleStatus && was?.agentStatus !== state)
        changed.push({ id, state, agent: info.display_agent ?? info.agent });
    }
    const removed = [...prev.keys()].filter((id) => !next.has(id));
    const addedSet = new Set([...next.keys()].filter((id) => !prev.has(id)));
    const changedById = new Map(changed.map((c) => [c.id, c]));

    for (const [id, epoch] of this.historyEpochs) {
      const before = prev.get(id);
      const after = next.get(id);
      if (
        !after ||
        after.paneId !== epoch.paneId ||
        after.cols !== epoch.cols ||
        after.rows !== epoch.rows ||
        after.revision !== epoch.revision ||
        after.scrollMax !== before?.scrollMax ||
        after.scrollOffset !== before?.scrollOffset
      ) {
        this.revokeHistory(epoch);
      }
    }
    this.panes = next;
    this.byPaneId = byPaneId;
    for (const paneId of this.antigravityHeld.keys())
      if (!byPaneId.has(paneId)) this.antigravityHeld.delete(paneId);
    for (const map of [this.antigravityUnlinked, this.antigravityStood])
      for (const paneId of map.keys()) if (!byPaneId.has(paneId)) map.delete(paneId);
    this.workspaces = workspaces;
    this.focusedWorkspace = snap.focused_workspace_id ?? null;
    this.sortOrder();

    // Order matters: the agent must learn a session exists before it hears about its state, and
    // both must follow the sorted display order (window/tab/rect) rather than the snapshot's raw
    // pane array order, which the fixtures deliberately scramble (rect-order rule coverage).
    for (const id of removed) this.emit({ type: "session-removed", sessionId: id });
    for (const id of this.order)
      if (addedSet.has(id)) this.emit({ type: "session-added", sessionId: id });
    for (const id of this.order)
      if (conversationChanged.has(id)) this.emit({ type: "conversation-changed", sessionId: id });
    const at = Date.now();
    for (const id of this.order) {
      const c = changedById.get(id);
      if (c)
        this.emit({ type: "agent-state", sessionId: c.id, state: c.state, agent: c.agent, at });
    }
    // I-1: a retained pane whose title or cwd moved gets the same event the event path emits for
    // its own title updates, so `Agent.onBackendEvent` re-broadcasts `sessions` either way.
    for (const id of this.order)
      if (titleChanged.has(id)) this.emit({ type: "title-changed", sessionId: id });
    for (const id of this.order)
      if (revisionChanged.has(id)) this.emit({ type: "screen-changed", sessionId: id });
    if (removed.length > 0 || addedSet.size > 0) this.emit({ type: "layout-changed" });

    // Herdr has no incremental subscription call, so a changed pane set means a new stream.
    // This is the ONLY place that asks for one, and after it runs the sets match -- no loop.
    if (!sameSet([...byPaneId.keys()], this.subscribedPaneIds)) this.scheduleSync("resubscribe");
  }

  // ---- events ----

  private onEvent(e: HerdrEvent): void {
    try {
      this.handleEvent(e);
    } catch (err) {
      this.log.warn("herdr event handling failed", { error: errName(err) });
    }
  }

  /**
   * Lifecycle events arrive snake_case (`pane_created`) while the three subscription-driven ones
   * keep their dotted subscription name (`pane.agent_status_changed`). Normalising the separator
   * makes the table tolerant of both.
   */
  private handleEvent(e: HerdrEvent): void {
    const kind = e.event.replaceAll(".", "_");
    const data = e.data;
    if (
      [
        "pane_created",
        "pane_closed",
        "pane_exited",
        "pane_moved",
        "pane_agent_detected",
        "tab_created",
        "tab_closed",
        "tab_moved",
        "workspace_created",
        "workspace_closed",
      ].includes(kind)
    )
      this.invalidateConversations();
    switch (kind) {
      // --- hints: the snapshot decides what actually changed ---
      case "pane_created":
      case "pane_closed":
      case "pane_exited":
      case "pane_moved":
      case "pane_agent_detected":
      case "tab_created":
      case "tab_closed":
      case "tab_renamed":
      case "tab_moved":
      case "workspace_created":
      case "workspace_updated":
      case "workspace_closed":
      case "workspace_renamed":
      case "workspace_moved":
      case "workspace_reordered":
        // A closed pane, or a new agent in it: no remembered transcript size or rows apply.
        if (kind === "pane_closed" || kind === "pane_exited" || kind === "pane_agent_detected") {
          const pane = this.paneByPaneId(str(data.pane_id));
          if (pane) this.transcripts.forget(pane.terminalId);
        }
        // Lifecycle hints can replace identities or move geometry before the snapshot arrives.
        this.historyEpochs.clear();
        this.scheduleSync("snapshot");
        return;

      // --- values on a pane that already exists ---
      // `pane_updated.pane` is a full `PaneInfo`, not a
      // hint. An unknown `pane_id` means a pane appeared and only the snapshot can add it; a known
      // pane is updated in place -- scroll, agent status (latest-wins; `agent` may appear but no display name, so the
      // title itself is never WRITTEN from this payload), and its metadata `revision`.
      // Revisions order these events; screen observation detects output independently.
      // A plain shell pane's title/cwd only ever change via this event,
      // though, so a moved `titleOf(info)`/`cwd` still schedules the debounced snapshot refresh --
      // the only thing that actually writes `title`/`cwd` (I-1) -- so `title-changed` keeps firing.
      case "pane_updated": {
        const info = data.pane as Partial<PaneInfo> | undefined;
        const paneId = str(info?.pane_id);
        if (!paneId) return;
        const pane = this.paneByPaneId(paneId);
        if (!pane) {
          this.scheduleSync("snapshot");
          return;
        }
        // `events.subscribe` replays a bounded backlog of recent
        // events -- including old `pane_updated` revisions -- right after its ack, at a 100 ms
        // cadence, before any live event. A `revision` that is
        // not strictly newer than the stored one is that replay (or a reorder) and is ignored
        // entirely: no scroll, no status, no title/cwd sync, no `screen-changed`. The stored
        // revision never moves backwards; only a snapshot (`applySnapshot`) is allowed to do that,
        // and only because it is authoritative.
        if (
          typeof info?.revision === "number" &&
          typeof pane.revision === "number" &&
          info.revision <= pane.revision
        )
          return;

        this.historyEpochs.delete(pane.terminalId);
        if (Number.isSafeInteger(info?.revision) && info!.revision! > pane.conversationRevision) {
          const reported = herdrPaneReference(info);
          const conversation = this.reportedConversation(pane, reported);
          if (!sameTranscriptReference(pane.reported ?? null, reported)) pane.agyProven = false;
          pane.reported = reported;
          this.setConversationReference(pane, conversation, info!.revision!);
        }
        // The task label moves while the agent name and legacy title stay put, so compare the
        // derived naming as well; the snapshot remains the only writer of all of them.
        if (
          titleOf(info as PaneInfo) !== pane.title ||
          (info?.foreground_cwd ?? info?.cwd) !== pane.cwd ||
          !sameNaming(herdrNaming(info as PaneInfo, pane.windowLabel), pane.naming)
        )
          this.scheduleSync("snapshot");
        const scroll = scrollOf(info?.scroll);
        if (typeof scroll?.offset_from_bottom === "number")
          pane.scrollOffset = scroll.offset_from_bottom;
        if (scroll && typeof scroll.max_offset_from_bottom === "number") {
          pane.scrollMax = scroll.max_offset_from_bottom;
          if (typeof scroll.viewport_rows === "number")
            pane.rows = Math.max(1, scroll.viewport_rows);
          pane.scrollStale = false;
        }
        // Review fix 4's freshness stamp applies here too: this event's payload is at least as
        // fresh as anything a `session.snapshot` requested earlier could answer with.
        pane.statusSeq = ++this.eventSeq;
        if (scroll) pane.scrollEventSeq = pane.statusSeq;
        const state = agentStateOf(info?.agent_status);
        if (pane.agentStatus !== state) {
          pane.agentStatus = state;
          // Named as the snapshot names it, so a pane whose agent started after the snapshot that
          // first listed it is still known by its agent (the dialog watch reads screens by it).
          const agent = info?.display_agent ?? info?.agent;
          this.emit({
            type: "agent-state",
            sessionId: pane.terminalId,
            state,
            ...(agent && { agent }),
            at: Date.now(),
          });
        }
        if (typeof info?.revision === "number" && info.revision !== pane.revision) {
          pane.revision = info.revision;
          this.emit({ type: "screen-changed", sessionId: pane.terminalId });
        }
        return;
      }
      case "pane_agent_status_changed": {
        const pane = this.paneByPaneId(str(data.pane_id));
        if (!pane) return;
        // a hint, not a mutation. It carries no revision, and the
        // subscription replay re-delivers stale ones, so
        // applying it directly could flip a pane back to a status it left seconds ago. Schedule
        // the same debounced snapshot refresh as every other hint; `applySnapshot` is
        // authoritative for `agent_status` and already emits `agent-state` on a transition and
        // `title-changed` on a title change (it reads the snapshot's own `agent`/`display_agent`
        // fields), so there is nothing left to apply here directly. No `statusSeq` stamp either --
        // that freshness rule now belongs only to `pane_updated`, which is revision-ordered. The
        // live `pane_updated` Herdr emits for the same transition (measured ~0.6 s later, spec
        // 8.13) carries a revision and needs no round trip, so it usually applies first; `blocked`
        // rings otherwise trail the transition by the debounce plus one snapshot (~350 ms).
        this.scheduleSync("snapshot");
        return;
      }
      case "pane_scroll_changed": {
        // The research documents this event as `{ pane_id }` only, so the `pane.get` refresh
        // below is the PRIMARY path and the payload branch is an opportunistic shortcut for a
        // build that does send numbers. Both are cheap; neither is load-bearing on the other.
        const pane = this.paneByPaneId(str(data.pane_id));
        if (!pane) return;
        pane.scrollEventSeq = ++this.eventSeq;
        this.historyEpochs.delete(pane.terminalId);
        const scroll = scrollOf(data.scroll);
        if (typeof scroll?.offset_from_bottom === "number")
          pane.scrollOffset = scroll.offset_from_bottom;
        if (scroll && typeof scroll.max_offset_from_bottom === "number") {
          pane.scrollMax = scroll.max_offset_from_bottom;
          if (typeof scroll.viewport_rows === "number")
            pane.rows = Math.max(1, scroll.viewport_rows);
          pane.scrollStale = false;
          this.emit({ type: "screen-changed", sessionId: pane.terminalId });
          return;
        }
        // The payload shape is a spike item: mark it stale and let `getScreen` refresh it, at most
        // once a second, rather than firing a `pane.get` per scrolled line.
        pane.scrollStale = true;
        this.emit({ type: "screen-changed", sessionId: pane.terminalId });
        return;
      }
      case "layout_updated": {
        this.historyEpochs.clear();
        const layout = data.layout as PaneLayoutSnapshot | undefined;
        if (layout) {
          for (const [paneId, rect] of rectIndex([layout])) {
            const pane = this.paneByPaneId(paneId);
            if (!pane) continue;
            pane.cols = rect.cols;
            pane.rows = Math.max(1, rect.rows);
            // A rect can describe the client layout before Herdr has resized its
            // terminal buffer. Reconcile against pane.get before the next read.
            pane.scrollStale = true;
            pane.scrollFetchedAt = 0;
            pane.scrollEventSeq = ++this.eventSeq;
            pane.layoutEventSeq = pane.scrollEventSeq;
            pane.paneIndex = rect.order;
          }
          this.sortOrder();
        }
        this.emit({ type: "layout-changed" });
        return;
      }
      case "pane_focused": {
        const pane = this.paneByPaneId(str(data.pane_id));
        if (pane) for (const p of this.panes.values()) p.focused = p === pane;
        // A pane we have never seen means our map is behind: ask the only authority there is.
        else this.scheduleSync("snapshot");
        this.emit({ type: "focus-changed" });
        return;
      }
      case "tab_focused":
      case "workspace_focused":
        this.emit({ type: "focus-changed" });
        return;
      default:
        this.log.debug("unhandled herdr event");
        return;
    }
  }

  private paneByPaneId(paneId: string | undefined): Pane | undefined {
    const id = paneId ? this.byPaneId.get(paneId) : undefined;
    return id ? this.panes.get(id) : undefined;
  }

  private async refreshScroll(pane: Pane): Promise<void> {
    const now = Date.now();
    const gap = this.opts.scrollRefreshMs ?? 1000;
    if (now - pane.scrollFetchedAt < gap) return;
    pane.scrollFetchedAt = now;
    const scrollEventSeq = pane.scrollEventSeq;
    try {
      const res = await this.client.request<PaneInfoResult>("pane.get", { pane_id: pane.paneId });
      if (this.panes.get(pane.terminalId) !== pane) return;
      if (pane.scrollEventSeq !== scrollEventSeq) {
        // The response predates a live event. Leave its data untouched and let
        // the next capture retry immediately if that event needs fresh facts.
        if (pane.scrollStale) {
          pane.scrollFetchedAt = 0;
          this.emit({ type: "screen-changed", sessionId: pane.terminalId });
        }
        return;
      }
      const scroll = res?.pane?.scroll;
      if (
        this.panes.get(pane.terminalId) === pane &&
        scroll &&
        (scroll.max_offset_from_bottom !== pane.scrollMax ||
          scroll.viewport_rows !== pane.rows ||
          scroll.offset_from_bottom !== pane.scrollOffset)
      ) {
        this.historyEpochs.delete(pane.terminalId);
      }
      if (typeof scroll?.offset_from_bottom === "number")
        pane.scrollOffset = scroll.offset_from_bottom;
      if (scroll && typeof scroll.max_offset_from_bottom === "number") {
        pane.scrollMax = scroll.max_offset_from_bottom;
        if (typeof scroll.viewport_rows === "number") pane.rows = Math.max(1, scroll.viewport_rows);
      }
      pane.scrollStale = false;
    } catch (err) {
      this.log.debug("herdr scroll refresh failed", { error: errName(err) });
    }
  }
}

/**
 * `session.snapshot` must actually be a snapshot; anything else is a broken/incompatible herdr.
 * Connecting and `shellbell doctor` both apply it, so the check never passes what connect refuses.
 */
export function assertSnapshot(snap: unknown): SessionSnapshot {
  const s = snap as SessionSnapshot | undefined;
  if (!s || typeof s !== "object" || !Array.isArray(s.panes))
    throw new HerdrError("malformed", "session.snapshot returned no panes array");
  return s;
}

function rectIndex(
  layouts: PaneLayoutSnapshot[],
): Map<string, { cols: number; rows: number; order: number }> {
  const out = new Map<string, { cols: number; rows: number; order: number }>();
  for (const layout of layouts) {
    const panes = [...(layout.panes ?? [])].sort(
      (a, b) => (a.rect?.y ?? 0) - (b.rect?.y ?? 0) || (a.rect?.x ?? 0) - (b.rect?.x ?? 0),
    );
    panes.forEach((p, order) => {
      out.set(p.pane_id, {
        cols: Math.max(1, p.rect?.width ?? 80),
        rows: Math.max(1, p.rect?.height ?? 24),
        order,
      });
    });
  }
  return out;
}
