import type {
  BackendName,
  Capabilities,
  CreateWhere,
  Cursor,
  InputRefusal,
  Line,
  SessionInfo,
  TerminalMouseClick,
} from "@shellbell/protocol";

export type { Capabilities, CreateWhere, SessionInfo };

/**
 * In-process identity only. The producing backend owns and validates it, for example with a
 * WeakMap keyed by a frozen token. Never serialize or infer its contents.
 */
export type HistoryCapture = Readonly<object>;

export interface HistoryReadRequest {
  readonly capture: HistoryCapture;
  /** Origin of capture in an acknowledged snapshot, not the latest frame. */
  readonly reported: number;
  readonly before: number;
  readonly count: number;
  readonly signal: AbortSignal;
}

export type HistoryReadResult =
  | { status: "page"; from: number; to: number; oldestAvailable: number; lines: Line[] }
  | { status: "boundary"; reason: "end" | "truncated"; oldestAvailable: number }
  | {
      status: "unavailable";
      reason: "unsupported" | "unanchored" | "busy" | "changed" | "fetch-window";
    }
  | { status: "reset" }
  | { status: "cancelled" };

export interface Screen {
  cols: number;
  rows: number;
  cursor: Cursor;
  lines: Line[];
  scrollbackTotal: number;
  historyCapture?: HistoryCapture;
}

/** Optional acquisition only; ordinary live screen reads retain their legacy path. */
export interface ScreenReadOptions {
  readonly history?: boolean;
}

/** the semantic state Herdr reports per pane. Shared with the `agent-state` event. */
export type AgentState = "working" | "blocked" | "idle" | "done" | "unknown";

export type BackendEvent =
  | { type: "conversation-changed"; sessionId: string }
  /**
   * Native conversation proofs the backend withheld while it resynchronised, such as during a
   * Herdr re-subscribe, can be asked for again. A hint to retry now; it proves nothing itself.
   */
  | { type: "conversation-settled" }
  | { type: "screen-changed"; sessionId: string }
  /** Capture wake-up only; accepted input is not evidence of terminal output. */
  | { type: "input-accepted"; sessionId: string }
  | { type: "layout-changed" }
  | { type: "session-added"; sessionId: string }
  | { type: "session-removed"; sessionId: string }
  | { type: "focus-changed" }
  | { type: "title-changed"; sessionId: string }
  | { type: "command-start"; sessionId: string; command: string; at: number }
  | { type: "command-end"; sessionId: string; exitCode: number; at: number }
  | { type: "prompt"; sessionId: string; at: number }
  /**
   * Herdr's semantic per-pane agent state. Only the herdr backend emits it; the
   * `EventEngine` turns it into `blocked` and `prompt` rings. Herdr has no command
   * lifecycle, so this replaces `command-start`/`command-end` rather than supplementing them.
   */
  | {
      type: "agent-state";
      sessionId: string;
      state: AgentState;
      agent?: string;
      /**
       * Set only by the dialog watch: this `blocked` is another question than the last one, asked
       * in a new turn the terminal never reported as work, so it rings even without `working`
       * between.
       */
      renew?: true;
      /**
       * Set only by Claude Code's hook states: Claude itself said this turn finished, or was
       * stopped, so the dialog watch passes it on without reading the screen first.
       */
      finished?: true;
      /** Set only by Claude Code's hook states: the owner stopped the turn, so its end doesn't ring. */
      quiet?: true;
      at: number;
    };

export class BackendUnavailable extends Error {
  constructor(
    message: string,
    public readonly hint: string,
  ) {
    super(message);
    this.name = "BackendUnavailable";
  }
}
export class SessionGone extends Error {
  constructor(id: string) {
    super(`session gone: ${id}`);
    this.name = "SessionGone";
  }
}

export class TerminalInputError extends Error {
  /** An `InputRefusal` refuses input from Chat after its check; nothing was typed. */
  constructor(readonly code: "busy" | "cancelled" | "delivery-unknown" | InputRefusal) {
    super(`Terminal input ${code}`);
    this.name = "TerminalInputError";
  }
}
export class Unsupported extends Error {
  constructor(what: string) {
    super(`unsupported: ${what}`);
    this.name = "Unsupported";
  }
}
/**
 * A phone asked for a session that no desktop app on this computer would show. Phones must not
 * create sessions the computer's user cannot see, so creation is refused before anything starts.
 * The message is plain text the phone shows as it is; it never contains terminal content.
 */
export class NotShownOnComputer extends Error {
  constructor(message = "No terminal app on this computer can show a new session.") {
    super(message);
    this.name = "NotShownOnComputer";
  }
}
/** a `session.create` whose windowId prefix does not match `where.backend`. */
export class BadWindow extends Error {
  constructor(windowId: string) {
    super(`bad-window: ${windowId}`);
    this.name = "BadWindow";
  }
}

/** Why a raw terminal source stopped; it never restarts itself. */
export type VtSourceEnd = "pane-gone" | "exited" | "unsettled" | "failed" | "herdr-unreadable";

/**
 * A terminal as a seed (the bytes that recreate it in an xterm of its size) and then its own
 * output. Every seed starts a new generation; output always continues the latest seed.
 */
export interface VtSource {
  /** Opt-in native capture, owned by this source's seed rather than a separate screen read. */
  readonly history?: {
    enable(): void;
    read(request: HistoryReadRequest): Promise<HistoryReadResult>;
  };
  /** Present only when seeds and bounded probes implement the whole continuation contract. */
  readonly continuation?: {
    cursor: "real" | "guessed" | "unknown";
    alternate: "real" | "unknown";
    probe: () => Promise<{ generation: number; quiescent: boolean }>;
  };
  on(event: "seed", listener: (seed: VtSeed) => void): this;
  on(event: "bytes", listener: (data: Uint8Array, generation: number) => void): this;
  on(event: "end", listener: (reason: VtSourceEnd) => void): this;
  /** `historyLines` bounds the history in this and later seeds. */
  start(historyLines?: number): Promise<void>;
  reseed(historyLines?: number): Promise<void>;
  close(): void;
}

export interface VtSeed {
  generation: number;
  cols: number;
  rows: number;
  data: string;
  /**
   * Computer-only evidence. A receiver must prove that these physical rows exactly match
   * the seed's normal-buffer history before paging. Neither the token nor native coordinates
   * establish that mapping by themselves. Absent across a continuation/divider.
   */
  nativeHistory?: {
    capture: HistoryCapture;
    from: number;
    to: number;
    lines: readonly Line[];
    /** Same complete seed, but safe to replay after an older history prefix. */
    replay: string;
  };
  /** Screen-only redraw: no terminal reset or imported source history. */
  continuation?: {
    data: string;
    reason: "resize" | "refresh" | "herdr-idle" | "source-gap";
  };
}

export interface TerminalBackend {
  /** Host/guest deduplication metadata; it never changes input routing. */
  hostedProcess?(nativeId: string): string | undefined;
  representedWindows?(): readonly { backend: string; windowId: string }[];
  nativeWindowIdOf?(nativeId: string): string | undefined;
  /**
   * A folder on this computer whose Git top level may replace the session's folder-derived
   * `project`; omitted for manual names and for remote, container or unknown foregrounds.
   */
  projectFolder?(nativeId: string): string | undefined;
  /**
   * What an agent running in this pane finds in its environment to name the pane by: Herdr's pane
   * ID, tmux's pane ID or iTerm2's session UUID. A hint for matching agent hook reports to panes;
   * never proof of which agent runs there.
   */
  paneMarkers?(nativeId: string): import("../claude-hook-state.js").ClaudePaneMarkers | undefined;
  /** Fresh, explicit native identity only. Unsupported/uncertain panes return null, never a guess. */
  conversationReference?(
    nativeId: string,
    signal: AbortSignal,
  ): Promise<import("../conversation/reference.js").ConversationReference | null>;
  notificationFacts?(
    sessionId: string,
  ): Promise<import("../notification-context.js").NotificationFacts | undefined>;
  readonly name: BackendName;
  readonly capabilities: Capabilities;
  connect(): Promise<void>;
  close(): Promise<void>;
  listSessions(): Promise<SessionInfo[]>;
  getScreen(sessionId: string, options?: ScreenReadOptions): Promise<Screen>;
  getHistory(
    sessionId: string,
    before: number,
    count: number,
  ): Promise<{ lines: Line[]; oldestAvailable: number }>;
  getHistoryPage?(sessionId: string, request: HistoryReadRequest): Promise<HistoryReadResult>;
  sendText(sessionId: string, text: string): Promise<void>;
  sendInput?(sessionId: string, data: string): Promise<void>;
  paste?(sessionId: string, text: string, submit: boolean): Promise<void>;
  clickMouse?(sessionId: string, click: TerminalMouseClick): Promise<void>;
  createSession(where: CreateWhere): Promise<string>;
  /**
   * Whether a split or a new window in an existing session (`where` uses native ids) would appear
   * in a desktop client on this computer. An engine that omits this cannot add to existing
   * sessions from a phone; the registry refuses instead.
   */
  shownOnComputer?(where: CreateWhere): Promise<boolean>;
  /**
   * The native window or workspace where a new tab next to the focused session would be shown
   * on this computer right now, or undefined when none is: tmux's most recently used session
   * with a desktop client, Herdr's focused workspace while a desktop client shows the server,
   * iTerm2's focused window.
   */
  focusedWindow?(): Promise<string | undefined>;
  /** Closes a session this service just created that turned out not to be shown. */
  discardSession?(sessionId: string): Promise<void>;
  focus(sessionId: string): Promise<void>;
  on(handler: (e: BackendEvent) => void): () => void;
  tmuxWindowIds?(): Set<string>;
  tmuxWindowIdOf?(nativeId: string): string | undefined;
  /**
   * Host-session deduplication: the executable name of the job running inside this
   * iTerm2 session (its `jobName` variable) -- `"herdr"` or `"tmux"` when a multiplexer client
   * runs there, `undefined` otherwise. Also `undefined` for a `-CC` integration tab (it already
   * has a `tmux_window_id`, so the existing `tmuxWindowIds()` rule de-dupes it on the tmux side
   * instead): callers only need to check `hostJob === "herdr"` / `"tmux"`, not re-derive the
   * `-CC` exception themselves. Never log the raw value (it can name a private tool).
   */
  hostJob?(sessionId: string): string | undefined;
  /** A raw terminal stream for backends reporting `vtStream`; nothing is started yet. */
  openVtStream?(sessionId: string): VtSource;
  /** SHIPPED — do not remove. Per-session capabilities, when this backend can distinguish (e.g.
   * `BackendRegistry` fanning out to distinct member backends by id prefix). Optional: a
   * single-backend implementation can omit it, and callers fall back to the aggregate
   * `capabilities` getter above. `ScreenTracker.processScreen` already consults this for its
   * per-session `absoluteLines` decision. */
  capabilitiesOf?(sessionId: string): Capabilities | null;
  /**
   * the complete set of native session ids at least one phone is currently viewing.
   * A backend with no screen-change push (herdr) polls only these. `ScreenTracker` calls it
   * through the registry on every viewer change, always with the full set (never a delta), and
   * with `[]` when nothing is viewed. Backends that push screen changes ignore it.
   */
  setWatched?(nativeIds: string[]): void;
  /**
   * Tmux history: the tracker's monotonic `scrollbackTotal` for one session. A backend
   * whose native scrollback counter is NOT monotonic (tmux's `history_size` saturates at
   * `history-limit` and can shrink) needs this value to turn the phone's absolute `before` into a
   * `capture-pane -S/-E` range. `ScreenTracker.processScreen` pushes it once per processed frame,
   * through the registry, which strips the id prefix. Backends with absolute line numbers ignore it.
   */
  setReported?(nativeId: string, reported: number): void;
  /**
   * `false` while the backend's transport is down. The registry keeps such a
   * member registered (it reconnects itself) but leaves it out of `hello.backends`. A backend
   * that omits this property is always considered connected. Named `isConnected` (not
   * `connected`) because `BackendRegistry.connected()` is a pre-existing, unrelated aggregate
   * method (returns the list of connected member backends) and the two must not collide.
   */
  readonly isConnected?: boolean;
}

/**
 * The session router is an aggregate, not a named native terminal adapter. It also says where a
 * session it created opened (see `BackendRegistry.createSession`).
 */
export type TerminalOperations = Omit<TerminalBackend, "name" | "createSession">;

export interface TerminalSetupReport {
  issue?: import("@shellbell/protocol").TerminalSetupIssue;
  /** One plain sentence, at most 240 characters. */
  detail?: string;
}

/** Called with whether the terminal is connected; `connect` runs a user-requested connection. */
export type TerminalSetupReporter = ((connected: boolean) => TerminalSetupReport) & {
  connect?: () => Promise<void>;
};
