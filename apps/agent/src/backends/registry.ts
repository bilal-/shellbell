import {
  type BackendDescriptor,
  BackendDescriptorSchema,
  type BackendName,
  BackendNameSchema,
  BUILTIN_BACKEND_LABELS,
  BuiltinBackendNameSchema,
  type Capabilities,
  type CreateWhere,
  type InitialTerminalSize,
  InputRefusalSchema,
  type Line,
  MAX_PAIRINGS,
  MAX_TERMINAL_ADAPTERS,
  preferredLaunchTarget,
  type SessionInfo,
  type SessionLaunchIssue,
  SessionLaunchIssuesSchema,
  type SessionLaunchTarget,
  SessionLaunchTargetSchema,
  type SessionPlacement,
  TERMINAL_SETUP_MAX,
  type TerminalMouseClick,
  type TerminalSetup,
} from "@shellbell/protocol";
import type { LocalBackendStatus } from "../local-status.js";
import { type Logger, safeErrorName } from "../log.js";
import { assertHistoryReadRequest } from "./history.js";
import {
  type BackendEvent,
  BackendUnavailable,
  BadWindow,
  type HistoryReadRequest,
  type HistoryReadResult,
  NotShownOnComputer,
  type Screen,
  type ScreenReadOptions,
  SessionGone,
  type TerminalBackend,
  TerminalInputError,
  type TerminalOperations,
  type TerminalSetupReport,
  type TerminalSetupReporter,
  Unsupported,
  type VtSource,
} from "./types.js";

interface SessionStartup {
  backend: TerminalBackend;
  sessionId?: string;
}

export interface SessionLauncher {
  available: () => boolean;
  start: (initialSize?: InitialTerminalSize) => Promise<SessionStartup>;
}
export interface HostedSessionLauncher {
  available(): boolean;
  /** While unavailable: a sentence for the phone saying why, if the user can fix it. */
  unavailableReason?(): string | undefined;
  create(
    backend: TerminalBackend,
    firstSessionId?: string,
    initialSize?: InitialTerminalSize,
    /** Open in a tab of the host app's focused window when it has one, not a new window. */
    options?: { tab: true },
  ): Promise<{ sessionId: string; opened: "tab" | "window" }>;
}
/** A session made for the phone, and where it opened. */
export interface CreatedSession {
  sessionId: string;
  opened: SessionPlacement;
  /** The host app's label, when one opened it for another engine. */
  openedIn?: string;
}

async function boundedBackendCall<T>(operation: () => Promise<T>, timeoutMs: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      Promise.resolve().then(operation),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("Terminal adapter deadline exceeded")),
          timeoutMs,
        );
        timer.unref();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function prefixId(name: BackendName, native: string): string {
  return `${name}:${native}`;
}

/** ordering: iTerm2 first, then tmux, then herdr. */
export const BACKEND_ORDER = BuiltinBackendNameSchema.options;

/** Engines whose own new tabs and splits are desktop windows on this computer. */
const DESKTOP_ENGINES: ReadonlySet<string> = new Set(["iterm2"]);

export function splitId(id: string): { name: BackendName; native: string } | null {
  const i = id.indexOf(":");
  if (i <= 0) return null;
  // Validated against the schema rather than a hard-coded list: adding a backend name to the
  // protocol must never silently leave its ids unroutable here.
  const name = BackendNameSchema.safeParse(id.slice(0, i));
  if (!name.success) return null;
  return { name: name.data, native: id.slice(i + 1) };
}

/** Sessions with a native identity probe in flight or waiting, and callers per session. */
const CONVERSATION_PROBE_SESSIONS = MAX_PAIRINGS * 2;
const CONVERSATION_PROBE_WAITERS = MAX_PAIRINGS + 2;

/**
 * Runs inside a session's input queue right before input is typed, and throws a
 * {@link TerminalInputError} to refuse it, such as input from Chat whose conversation changed.
 */
export type InputCheck = () => Promise<void>;

export class BackendRegistry implements TerminalOperations {
  /**
   * Native identity probes in flight, one at a time per session. Callers for the same session,
   * such as a chat reader, the chat status and a check before input, wait their turn rather than
   * being refused, so one never makes another's proof fail. Both counts are bounded.
   */
  private readonly conversationPermits = new Map<string, { tail: Promise<void>; count: number }>();
  /** Whether this session's terminal can name the agent conversation it runs. */
  conversationSupported(sessionId: string): boolean {
    const target = splitId(sessionId);
    const backend = target ? this.members.get(target.name) : undefined;
    return !!backend && backend.isConnected !== false && !!backend.conversationReference;
  }
  async conversationReference(
    sessionId: string,
    signal: AbortSignal,
  ): Promise<import("../conversation/reference.js").ConversationReference | null> {
    const target = splitId(sessionId);
    if (!target || signal.aborted) return null;
    const first = this.members.get(target.name);
    if (!first || first.isConnected === false || !first.conversationReference) return null;
    const held = this.conversationPermits.get(sessionId);
    if (
      held
        ? held.count >= CONVERSATION_PROBE_WAITERS
        : this.conversationPermits.size >= CONVERSATION_PROBE_SESSIONS
    )
      return null;
    let release!: () => void;
    const turn = new Promise<void>((resolve) => {
      release = resolve;
    });
    const permit = held ?? { tail: Promise.resolve(), count: 0 };
    const before = permit.tail;
    permit.tail = before.then(() => turn);
    permit.count++;
    this.conversationPermits.set(sessionId, permit);
    let off = () => {};
    try {
      if (held) {
        let stop = () => {};
        const aborted = new Promise<void>((resolve) => {
          stop = resolve;
          signal.addEventListener("abort", stop, { once: true });
        });
        await Promise.race([before, aborted]);
        signal.removeEventListener("abort", stop);
        if (signal.aborted) return null;
      }
      // Membership is sampled once this probe's turn starts; a change while it waited is
      // already visible to the native lookup itself.
      const backend = this.members.get(target.name);
      if (!backend || backend.isConnected === false || !backend.conversationReference) return null;
      const membership = this.historyMembership.get(target.name);
      let valid = true;
      off = this.on((event) => {
        if (
          backend.isConnected === false ||
          ((event.type === "session-removed" || event.type === "conversation-changed") &&
            event.sessionId === sessionId)
        )
          valid = false;
      });
      const reference = await backend.conversationReference(target.native, signal);
      return reference &&
        valid &&
        !signal.aborted &&
        this.historyMembership.get(target.name) === membership &&
        this.members.get(target.name) === backend &&
        this.members.get(target.name)?.isConnected !== false
        ? reference
        : null;
    } catch {
      return null;
    } finally {
      off();
      release();
      if (--permit.count === 0 && this.conversationPermits.get(sessionId) === permit)
        this.conversationPermits.delete(sessionId);
    }
  }
  private notificationRevision = 0;

  async notificationFacts(
    sessionId: string,
  ): Promise<import("../notification-context.js").NotificationFacts | undefined> {
    const p = splitId(sessionId);
    if (!p) return undefined;
    const backend = this.members.get(p.name);
    if (!backend || backend.isConnected === false) return undefined;
    const revision = this.notificationRevision;
    const facts = await backend.notificationFacts?.(p.native);
    if (
      !facts ||
      facts.sessionId !== p.native ||
      this.members.get(p.name) !== backend ||
      revision !== this.notificationRevision ||
      !this.connected().some((b) => b.name === p.name)
    )
      return undefined;
    return { ...facts, sessionId, revision: JSON.stringify([revision, facts.revision]) };
  }
  private readonly members = new Map<BackendName, TerminalBackend>();
  private readonly labels = new Map<BackendName, string>();
  private readonly hostCommands = new Map<BackendName, readonly string[]>();
  private readonly hostedLaunchers = new Map<
    string,
    { target: SessionLaunchTarget; launcher: HostedSessionLauncher }
  >();
  private hostedPending = 0;
  private readonly sessionLaunchers = new Map<BackendName, SessionLauncher>();
  private readonly setupReporters = new Map<BackendName, TerminalSetupReporter>();
  private readonly setupListeners = new Set<() => void>();
  private readonly sessionStartups = new Map<BackendName, Promise<SessionStartup>>();
  private readonly startupWaiters = new Map<BackendName, number>();
  private readonly unsubs = new Map<BackendName, () => void>();
  private readonly historyMembership = new Map<BackendName, object>();
  private readonly historyPermits = new Map<string, object>();
  private inputCount = 0;
  private inputBytes = 0;
  private readonly inputQueues = new Map<
    string,
    {
      backend: TerminalBackend;
      membership: object | undefined;
      tail: Promise<void>;
      pending: number;
      valid: boolean;
    }
  >();
  private readonly handlers = new Set<(e: BackendEvent) => void>();

  constructor(
    private readonly log: Logger,
    private readonly listTimeoutMs = 8000,
  ) {}

  private orderedNames(): BackendName[] {
    const names = new Set([...this.members.keys(), ...this.sessionLaunchers.keys()]);
    for (const name of BACKEND_ORDER) names.delete(name);
    return [...BACKEND_ORDER, ...[...names].sort()];
  }

  private defaultLabel(name: BackendName): string {
    const builtin = BuiltinBackendNameSchema.safeParse(name);
    return builtin.success ? BUILTIN_BACKEND_LABELS[builtin.data] : name;
  }

  catalog(): BackendDescriptor[] {
    return this.orderedNames().map((name) => {
      const connected = this.memberConnected(name);
      return {
        name,
        label: this.labels.get(name) ?? this.defaultLabel(name),
        capabilities: this.members.get(name)?.capabilities ?? {
          subscribe: false,
          prompts: false,
          createSession: false,
          focus: false,
          history: false,
          absoluteLines: false,
        },
        connected,
        launchable: !connected && (this.sessionLaunchers.get(name)?.available() ?? false),
      };
    });
  }

  registerHostedLauncher(target: SessionLaunchTarget, launcher: HostedSessionLauncher): () => void {
    const validated = SessionLaunchTargetSchema.parse(target);
    const key = `${validated.backend}:${validated.host}`;
    if (!this.hostedLaunchers.has(key) && this.hostedLaunchers.size >= 64)
      throw new BackendUnavailable(
        "Too many terminal launch targets",
        "Disable a launch target first.",
      );
    const entry = { target: validated, launcher };
    this.hostedLaunchers.set(key, entry);
    this.emit({ type: "layout-changed" });
    return () => {
      if (this.hostedLaunchers.get(key) !== entry) return;
      this.hostedLaunchers.delete(key);
      this.emit({ type: "layout-changed" });
    };
  }

  launchTargets(): SessionLaunchTarget[] {
    return [...this.hostedLaunchers.values()]
      .filter(
        ({ target, launcher }) =>
          launcher.available() &&
          (this.memberConnected(target.backend) ||
            this.sessionLaunchers.get(target.backend)?.available()),
      )
      .map(({ target }) => ({ ...target }))
      .sort((a, b) => `${a.backend}:${a.host}`.localeCompare(`${b.backend}:${b.host}`));
  }

  /**
   * One reason per backend that has launch targets registered but none available, taken from the
   * first of its launchers that gives one. Backends with an available target report nothing.
   */
  launchIssues(): SessionLaunchIssue[] {
    const available = new Set(this.launchTargets().map((target) => target.backend));
    const issues = new Map<BackendName, string>();
    for (const { target, launcher } of this.hostedLaunchers.values()) {
      if (available.has(target.backend) || issues.has(target.backend)) continue;
      const reason = launcher.unavailableReason?.();
      if (reason) issues.set(target.backend, reason);
    }
    return SessionLaunchIssuesSchema.parse(
      [...issues].map(([backend, reason]) => ({ backend, reason })),
    );
  }

  private preferredHost(backend: BackendName): string | undefined {
    return preferredLaunchTarget(backend, this.launchTargets())?.host;
  }

  private async requireShownOnComputer(backend: TerminalBackend, where: CreateWhere) {
    if (DESKTOP_ENGINES.has(backend.name)) return;
    const shown = backend.shownOnComputer
      ? await boundedBackendCall(() => backend.shownOnComputer!(where), 5_000)
      : false;
    if (!shown)
      throw new NotShownOnComputer(
        "This session is not open in a terminal window on your computer, so it cannot be split or extended from the phone.",
      );
  }

  private async createHostedSession(
    where: Extract<CreateWhere, { kind: "tab" }>,
    tab = false,
  ): Promise<CreatedSession> {
    const key = `${where.backend}:${where.host}`;
    const entry = this.hostedLaunchers.get(key);
    if (where.windowId !== undefined || !entry?.launcher.available())
      throw new BackendUnavailable(
        "Terminal launch target is unavailable",
        "Check the selected terminal app on your computer.",
      );
    if (this.hostedPending >= 8)
      throw new BackendUnavailable(
        "Terminal startup is busy",
        "Wait for the current startup to finish.",
      );
    this.hostedPending++;
    const operation = (async () => {
      if (this.hostedLaunchers.get(key) !== entry) throw new SessionGone(key);
      let backend = this.members.get(where.backend);
      let firstSessionId: string | undefined;
      if (!backend || backend.isConnected === false) {
        const started = await this.startSession(where.backend, where.initialSize);
        backend = started.backend;
        firstSessionId = started.sessionId;
      }
      if (this.hostedLaunchers.get(key) !== entry || this.members.get(where.backend) !== backend)
        throw new SessionGone(key);
      const created = where.initialSize
        ? await entry.launcher.create(backend, firstSessionId, where.initialSize)
        : tab
          ? await entry.launcher.create(backend, firstSessionId, undefined, { tab: true })
          : await entry.launcher.create(backend, firstSessionId);
      if (
        this.hostedLaunchers.get(key) !== entry ||
        this.members.get(where.backend) !== backend ||
        backend.isConnected === false
      )
        throw new SessionGone(key);
      return {
        sessionId: prefixId(where.backend, created.sessionId),
        opened: created.opened,
        openedIn: entry.target.label,
      };
    })().finally(() => {
      this.hostedPending--;
    });
    return boundedBackendCall(() => operation, 30_000);
  }

  get capabilities(): Capabilities {
    // M-8: computed only over members that are actually connected right now, the same way
    // `connected()` excludes a disconnected member from `hello.backends` -- `startHerdrBackend`
    // registers before `connect()`, so a Herdr that is not yet (or no longer) reachable
    // must not permanently degrade the aggregate for every OTHER, unrelated backend. A member whose
    // transport is down still routes calls (`target()` below does not consult `isConnected`); only
    // this AGGREGATE view treats it as absent.
    const all = [...this.members.values()]
      .filter((b) => b.isConnected !== false)
      .map((b) => b.capabilities);
    const or = (k: keyof Capabilities) => all.some((c) => c[k]);
    return {
      subscribe: or("subscribe"),
      prompts: or("prompts"),
      createSession:
        or("createSession") ||
        [...this.sessionLaunchers.values()].some((launcher) => launcher.available()),
      focus: or("focus"),
      history: or("history"),
      // `Array.every` on an empty array is vacuously true; with no backend connected there is no
      // basis to claim absolute line numbering, so an empty set must report `false` here.
      absoluteLines: all.length > 0 && all.every((c) => c.absoluteLines),
    };
  }

  add(backend: TerminalBackend, label?: string, hostCommands?: readonly string[]): void {
    const descriptor = BackendDescriptorSchema.parse({
      name: backend.name,
      label: label ?? this.defaultLabel(backend.name),
      capabilities: backend.capabilities,
      connected: false,
      launchable: false,
    });
    if (
      !this.orderedNames().includes(backend.name) &&
      this.orderedNames().length >= MAX_TERMINAL_ADAPTERS
    )
      throw new BackendUnavailable(
        "Too many terminal adapters",
        "Disable an adapter before adding another.",
      );
    const membership = {};
    const unsubscribe = backend.on((event) => {
      if (
        this.members.get(backend.name) === backend &&
        this.historyMembership.get(backend.name) === membership
      )
        this.emit(prefixEvent(backend.name, event));
    });
    if (typeof unsubscribe !== "function")
      throw new Error("Terminal adapter subscription is invalid");
    const previous = this.unsubs.get(backend.name);
    this.labels.set(backend.name, descriptor.label);
    this.hostCommands.set(
      backend.name,
      hostCommands ?? (backend.name === "tmux" || backend.name === "herdr" ? [backend.name] : []),
    );
    this.members.set(backend.name, backend);
    this.historyMembership.set(backend.name, membership);
    this.unsubs.set(backend.name, unsubscribe);
    try {
      previous?.();
    } catch (error) {
      this.log.warn("backend subscription cleanup failed", {
        backend: backend.name,
        err: safeErrorName(error),
      });
    }
    this.emit({ type: "layout-changed" });
  }

  remove(name: BackendName): void {
    const unsubscribe = this.unsubs.get(name);
    this.unsubs.delete(name);
    this.members.delete(name);
    this.labels.delete(name);
    this.hostCommands.delete(name);
    this.historyMembership.delete(name);
    try {
      unsubscribe?.();
    } catch (error) {
      this.log.warn("backend subscription cleanup failed", {
        backend: name,
        err: safeErrorName(error),
      });
    }
    this.emit({ type: "layout-changed" });
  }

  /**
   * only the backends that can actually serve a phone right now. A member whose
   * transport is down (`connected === false`) stays registered -- it reconnects itself and its
   * sessions must keep routing -- but it is not advertised in `hello.backends`.
   *
   * Ordered by `BACKEND_ORDER`, not insertion order: `startHerdrBackend` registers synchronously
   * while iTerm2 only joins after its own `await connect()` (`cli.ts`), so insertion order alone
   * would make `hello.backends` read `[herdr, iterm2]` in production -- not spec-ordered, and not
   * deterministic across runs.
   */
  connected(): { name: BackendName; capabilities: Capabilities }[] {
    const out: { name: BackendName; capabilities: Capabilities }[] = [];
    for (const name of this.orderedNames()) {
      const b = this.members.get(name);
      if (b && b.isConnected !== false) out.push({ name: b.name, capabilities: b.capabilities });
    }
    return out;
  }

  registerSessionLauncher(name: BackendName, launcher: SessionLauncher): () => void {
    BackendNameSchema.parse(name);
    if (!this.orderedNames().includes(name) && this.orderedNames().length >= MAX_TERMINAL_ADAPTERS)
      throw new BackendUnavailable(
        "Too many terminal adapters",
        "Disable an adapter before adding another.",
      );
    this.sessionLaunchers.set(name, launcher);
    this.sessionStartups.delete(name);
    this.emit({ type: "layout-changed" });
    return () => {
      if (this.sessionLaunchers.get(name) !== launcher) return;
      this.sessionLaunchers.delete(name);
      this.sessionStartups.delete(name);
      this.emit({ type: "layout-changed" });
    };
  }

  launchable(): BackendName[] {
    return this.orderedNames().filter(
      (name) => !this.memberConnected(name) && this.sessionLaunchers.get(name)?.available(),
    );
  }

  private async startSession(
    name: BackendName,
    initialSize?: InitialTerminalSize,
  ): Promise<SessionStartup> {
    const launcher = this.sessionLaunchers.get(name);
    if (!launcher?.available()) throw new SessionGone(`backend ${name}`);
    const waiters = this.startupWaiters.get(name) ?? 0;
    if (waiters >= 8)
      throw new BackendUnavailable(
        "Terminal startup is busy",
        "Try again after the current startup finishes.",
      );
    this.startupWaiters.set(name, waiters + 1);
    try {
      let startup = this.sessionStartups.get(name);
      if (!startup) {
        const owned: Promise<SessionStartup> = Promise.resolve()
          .then(() => {
            if (this.sessionLaunchers.get(name) !== launcher)
              throw new SessionGone(`backend ${name}`);
            return initialSize ? launcher.start(initialSize) : launcher.start();
          })
          .then((result) => ({ ...result }))
          .finally(() => {
            if (this.sessionStartups.get(name) === owned) this.sessionStartups.delete(name);
          });
        startup = owned;
        this.sessionStartups.set(name, owned);
      }
      const result = await startup;
      if (
        this.sessionLaunchers.get(name) !== launcher ||
        this.members.get(name) !== result.backend ||
        result.backend.isConnected === false
      )
        throw new SessionGone(`backend ${name}`);
      const sessionId = result.sessionId;
      result.sessionId = undefined;
      return { backend: result.backend, sessionId };
    } finally {
      const remaining = (this.startupWaiters.get(name) ?? 1) - 1;
      if (remaining === 0) this.startupWaiters.delete(name);
      else this.startupWaiters.set(name, remaining);
    }
  }

  member(name: BackendName): TerminalBackend | undefined {
    return this.members.get(name);
  }

  /** Complete synchronous health snapshot; false means only "not connected right now". */
  /**
   * Reports why `name` is not fully working, and optionally how to connect it on request. The
   * returned function removes the reporter.
   */
  registerSetupReporter(name: BackendName, reporter: TerminalSetupReporter): () => void {
    this.setupReporters.set(name, reporter);
    return () => {
      if (this.setupReporters.get(name) === reporter) this.setupReporters.delete(name);
    };
  }

  onSetupChanged(listener: () => void): () => void {
    this.setupListeners.add(listener);
    return () => this.setupListeners.delete(listener);
  }

  /** Tells listeners that a reporter's answer may have changed. */
  notifySetupChanged(): void {
    for (const listener of this.setupListeners) {
      try {
        listener();
      } catch {
        /* listeners are best effort */
      }
    }
  }

  /** Each terminal this computer supports, whether it is connected and what to fix. */
  /** Built-in terminals first, then plugins, up to what one hello may carry. */
  terminalSetup(): TerminalSetup[] {
    return this.orderedNames()
      .flatMap((name): TerminalSetup[] => {
        const reporter = this.setupReporters.get(name);
        const connected = this.memberConnected(name);
        if (!reporter && !this.members.has(name)) return [];
        let report: TerminalSetupReport = {};
        try {
          report = reporter?.(connected) ?? {};
        } catch {
          report = connected ? {} : { issue: "failed" };
        }
        return [
          {
            name,
            connected,
            ...(report.issue ? { issue: report.issue } : {}),
            ...(report.issue && report.detail ? { detail: report.detail } : {}),
          },
        ];
      })
      .slice(0, TERMINAL_SETUP_MAX);
  }

  /** Starts the user-requested connection `name` supports, such as Connect iTerm2. */
  connectTerminal(name: BackendName): boolean {
    const connect = this.setupReporters.get(name)?.connect;
    if (!connect) return false;
    // Called directly, so the reporter already says "connecting" when this returns.
    try {
      void connect().catch((error) =>
        this.log.debug("terminal connect failed", { error: safeErrorName(error) }),
      );
    } catch (error) {
      this.log.debug("terminal connect failed", { error: safeErrorName(error) });
    }
    return true;
  }

  status(): LocalBackendStatus[] {
    return this.orderedNames().map((name) => ({
      name,
      connected: this.memberConnected(name),
    }));
  }

  nameOf(id: string): BackendName | null {
    return splitId(id)?.name ?? null;
  }

  capabilitiesOf(id: string): Capabilities | null {
    const n = this.nameOf(id);
    return n ? (this.members.get(n)?.capabilities ?? null) : null;
  }

  async connect(): Promise<void> {}
  async close(): Promise<void> {
    const members = [...this.members.values()];
    const unsubs = [...this.unsubs.values()];
    this.sessionLaunchers.clear();
    this.hostedLaunchers.clear();
    this.sessionStartups.clear();
    this.historyMembership.clear();
    this.unsubs.clear();
    this.members.clear();
    this.labels.clear();
    this.hostCommands.clear();
    for (const unsub of unsubs) {
      try {
        unsub();
      } catch (error) {
        this.log.warn("backend subscription cleanup failed", { err: safeErrorName(error) });
      }
    }
    await Promise.all(
      members.map(async (backend) => {
        try {
          await boundedBackendCall(() => backend.close(), this.listTimeoutMs);
        } catch (error) {
          this.log.warn("backend close failed", {
            backend: backend.name,
            err: safeErrorName(error),
          });
        }
      }),
    );
  }

  async listSessions(): Promise<SessionInfo[]> {
    const snapshot = this.orderedNames().map((name) => ({
      name,
      backend: this.members.get(name),
      membership: this.historyMembership.get(name),
    }));
    const lists = await Promise.all(
      snapshot.map(async (entry) => ({
        ...entry,
        sessions: await this.safeListSessions(entry.backend, entry.name),
      })),
    );
    const live = lists.filter(
      ({ name, backend, membership }) =>
        backend &&
        this.members.get(name) === backend &&
        this.historyMembership.get(name) === membership,
    );
    const represented = new Set<string>();
    for (const { name, backend } of live) {
      try {
        for (const window of backend?.representedWindows?.() ?? [])
          represented.add(JSON.stringify([window.backend, window.windowId]));
      } catch (error) {
        this.log.warn("terminal window relationships unavailable", {
          backend: name,
          err: safeErrorName(error),
        });
      }
    }
    const out: SessionInfo[] = [];
    for (const { name, backend, sessions } of live) {
      for (const session of sessions) {
        try {
          const windowId = backend?.nativeWindowIdOf?.(session.id);
          if (windowId && represented.has(JSON.stringify([name, windowId]))) continue;
          const process = backend?.hostedProcess?.(session.id);
          if (
            process &&
            live.some(
              (other) =>
                other.name !== name &&
                this.memberConnected(other.name) &&
                this.hostCommands.get(other.name)?.includes(process),
            )
          )
            continue;
        } catch (error) {
          this.log.warn("terminal host relationship unavailable", {
            backend: name,
            err: safeErrorName(error),
          });
        }
        out.push(withPrefix(name, session));
      }
    }
    return out;
  }
  /** What an agent in this session's pane can name it by (`TerminalBackend.paneMarkers`). */
  paneMarkers(id: string): import("../claude-hook-state.js").ClaudePaneMarkers | undefined {
    const p = splitId(id);
    const backend = p ? this.members.get(p.name) : undefined;
    if (!p || !backend?.paneMarkers || backend.isConnected === false) return undefined;
    try {
      return backend.paneMarkers(p.native);
    } catch {
      return undefined;
    }
  }
  /** A local folder whose Git top level may name this session (`TerminalBackend.projectFolder`). */
  projectFolder(id: string): string | undefined {
    const p = splitId(id);
    const backend = p ? this.members.get(p.name) : undefined;
    if (!p || !backend?.projectFolder) return undefined;
    try {
      return backend.projectFolder(p.native);
    } catch (error) {
      this.log.warn("session project folder unavailable", {
        backend: p.name,
        err: safeErrorName(error),
      });
      return undefined;
    }
  }
  private memberConnected(name: BackendName): boolean {
    const b = this.members.get(name);
    return !!b && b.isConnected !== false;
  }

  private async safeListSessions(
    backend: TerminalBackend | undefined,
    name: BackendName,
  ): Promise<SessionInfo[]> {
    if (!backend) return [];
    const membership = this.historyMembership.get(name);
    try {
      const sessions = await boundedBackendCall(() => backend.listSessions(), this.listTimeoutMs);
      if (this.members.get(name) !== backend || this.historyMembership.get(name) !== membership)
        return [];
      return sessions;
    } catch (err) {
      this.log.warn("listSessions failed for backend; returning the other backends' sessions", {
        backend: name,
        err: safeErrorName(err),
      });
      return [];
    }
  }

  private target(id: string): { backend: TerminalBackend; native: string } {
    const p = splitId(id);
    const backend = p ? this.members.get(p.name) : undefined;
    if (!p || !backend) throw new SessionGone(id);
    return { backend, native: p.native };
  }

  // NB: these must be `async` (not a bare function returning the callee's promise) so that a
  // synchronous throw from `target()` (unknown/gone session) becomes a rejected promise rather
  // than an exception thrown at call time -- callers always get a Promise to `.catch`/`await`.
  async getScreen(id: string, options?: ScreenReadOptions): Promise<Screen> {
    const { backend, native } = this.target(id);
    return options === undefined ? backend.getScreen(native) : backend.getScreen(native, options);
  }
  async getHistory(
    id: string,
    before: number,
    count: number,
  ): Promise<{ lines: Line[]; oldestAvailable: number }> {
    const { backend, native } = this.target(id);
    return backend.getHistory(native, before, count);
  }

  async getHistoryPage(id: string, request: HistoryReadRequest): Promise<HistoryReadResult> {
    const { backend, native } = this.target(id);
    assertHistoryReadRequest(request);
    if (request.signal.aborted) return { status: "cancelled" };
    const read = backend.getHistoryPage;
    if (!read) return { status: "unavailable", reason: "unsupported" };
    if (this.historyPermits.has(id) || this.historyPermits.size >= MAX_PAIRINGS) {
      return { status: "unavailable", reason: "busy" };
    }
    const permit = {};
    this.historyPermits.set(id, permit);
    const ownership = this.historyMembership.get(backend.name);
    try {
      const result = await read.call(backend, native, request);
      if (request.signal.aborted) return { status: "cancelled" };
      if (this.historyMembership.get(backend.name) !== ownership) return { status: "reset" };
      return result;
    } catch (error) {
      if (request.signal.aborted) return { status: "cancelled" };
      if (this.historyMembership.get(backend.name) !== ownership) return { status: "reset" };
      throw error;
    } finally {
      if (this.historyPermits.get(id) === permit) this.historyPermits.delete(id);
    }
  }
  async sendText(
    id: string,
    text: string,
    canExecute?: () => boolean,
    beforeInput?: InputCheck,
  ): Promise<void> {
    const { backend, native } = this.target(id);
    return this.enqueueInput(
      id,
      backend,
      text,
      () => backend.sendText(native, text),
      canExecute,
      beforeInput,
    );
  }
  /**
   * Several keys typed as one input, such as an answer that moves a menu's highlight and reads
   * the screen between keys: nothing else is typed into the session until `operation` ends.
   */
  async sendSteps(
    id: string,
    /** What the steps will type, about: it counts against the input queue's budget. */
    typed: string,
    operation: (send: (text: string) => Promise<void>) => Promise<void>,
    canExecute?: () => boolean,
    beforeInput?: InputCheck,
  ): Promise<void> {
    const { backend, native } = this.target(id);
    const membership = this.historyMembership.get(backend.name);
    return this.enqueueInput(
      id,
      backend,
      typed,
      () =>
        operation(async (text) => {
          // Each step waits on the screen, so the session, its backend and the phone's right to
          // type are checked again before every key, not only before the first.
          if (canExecute?.() === false) throw new TerminalInputError("cancelled");
          if (
            this.members.get(backend.name) !== backend ||
            backend.isConnected === false ||
            this.historyMembership.get(backend.name) !== membership
          )
            throw new SessionGone(id);
          await backend.sendText(native, text);
        }),
      canExecute,
      beforeInput,
    );
  }
  async clickMouse(
    id: string,
    click: TerminalMouseClick,
    canExecute?: () => boolean,
  ): Promise<void> {
    const { backend, native } = this.target(id);
    if (!backend.capabilities.mouseClick || !backend.clickMouse)
      throw new Unsupported("mouse input");
    return this.enqueueInput(id, backend, "", () => backend.clickMouse!(native, click), canExecute);
  }
  async sendInput(
    id: string,
    data: string,
    canExecute?: () => boolean,
    beforeInput?: InputCheck,
  ): Promise<void> {
    const { backend, native } = this.target(id);
    if (!backend.capabilities.terminalInput || !backend.sendInput)
      throw new Unsupported("terminal input");
    return this.enqueueInput(
      id,
      backend,
      data,
      () => backend.sendInput!(native, data),
      canExecute,
      beforeInput,
    );
  }
  /** A raw terminal stream for a session whose backend reports `vtStream`. */
  openVtStream(id: string): VtSource {
    const { backend, native } = this.target(id);
    if (!backend.capabilities.vtStream || !backend.openVtStream) throw new Unsupported("vt stream");
    return backend.openVtStream(native);
  }

  async paste(
    id: string,
    text: string,
    submit: boolean,
    canExecute?: () => boolean,
    beforeInput?: InputCheck,
  ): Promise<void> {
    const { backend, native } = this.target(id);
    if (!backend.capabilities.terminalPaste || !backend.paste)
      throw new Unsupported("terminal paste");
    return this.enqueueInput(
      id,
      backend,
      text,
      () => backend.paste!(native, text, submit),
      canExecute,
      beforeInput,
    );
  }

  private enqueueInput(
    id: string,
    backend: TerminalBackend,
    text: string,
    operation: () => Promise<void>,
    canExecute?: () => boolean,
    beforeInput?: InputCheck,
  ): Promise<void> {
    const bytes = Buffer.byteLength(text);
    if (this.inputCount >= 256 || this.inputBytes + bytes > 1024 * 1024)
      return Promise.reject(new TerminalInputError("busy"));
    let queue = this.inputQueues.get(id);
    if (!queue) {
      queue = {
        backend,
        membership: this.historyMembership.get(backend.name),
        tail: Promise.resolve(),
        pending: 0,
        valid: true,
      };
      this.inputQueues.set(id, queue);
    }
    if (!queue.valid || queue.backend !== backend)
      return Promise.reject(new TerminalInputError("cancelled"));
    const owned = queue;
    owned.pending++;
    this.inputCount++;
    this.inputBytes += bytes;
    const ownsBackend = () =>
      this.members.get(backend.name) === backend &&
      backend.isConnected !== false &&
      this.historyMembership.get(backend.name) === owned.membership;
    const runnable = () => {
      if (!owned.valid || canExecute?.() === false) throw new TerminalInputError("cancelled");
      if (!ownsBackend()) throw new SessionGone(id);
    };
    const work = owned.tail.then(async () => {
      runnable();
      if (beforeInput) {
        // Inside the queue: earlier input has been typed, and nothing else is typed until this
        // check and its dispatch finish. Nothing may await between them.
        await beforeInput();
        runnable();
      }
      await operation();
      // Wake the existing bounded capture loop after accepted input. Herdr's
      // observer otherwise adds another polling interval before echo is read.
      if (owned.valid && ownsBackend()) this.emit({ type: "input-accepted", sessionId: id });
    });
    // A failed paste must not be followed by a queued Return against unknown content. A check
    // that refused input typed nothing, so later input still runs.
    owned.tail = work.catch((error) => {
      if (
        !(error instanceof TerminalInputError) ||
        !InputRefusalSchema.safeParse(error.code).success
      )
        owned.valid = false;
    });
    return work.finally(() => {
      this.inputCount--;
      this.inputBytes -= bytes;
      if (--owned.pending === 0 && this.inputQueues.get(id) === owned) this.inputQueues.delete(id);
    });
  }
  /**
   * Phone-requested creation. Every result must be visible in a desktop app on this computer:
   * iTerm2 shows its own tabs; any other engine's new session opens through a desktop window host,
   * and additions to an existing session need a desktop client that already shows it.
   */
  async createSession(where: CreateWhere): Promise<CreatedSession> {
    const tab = (sessionId: string): CreatedSession => ({ sessionId, opened: "tab" });
    if (where.kind === "split") {
      const { backend, native } = this.target(where.sessionId);
      const split = {
        kind: "split",
        sessionId: native,
        direction: where.direction,
      } as const;
      await this.requireShownOnComputer(backend, split);
      return {
        sessionId: prefixId(backend.name, await backend.createSession(split)),
        opened: "split",
      };
    }
    // (1) An app the owner picked, or a size other than Default: a new window, as before.
    if (where.explicit === true || where.initialSize !== undefined) {
      const { near: _near, explicit: _explicit, ...window } = where;
      return this.createWindow(window);
    }
    // (2) A tab in a named window or workspace, only while it is still shown.
    if (where.windowId !== undefined) {
      const p = splitId(where.windowId);
      // a windowId whose prefix does not match `where.backend` must reach the phone as
      // ack.ok=false, error:"bad-window" -- a typed error, so the Agent can map it exactly. Checked
      // before the backend lookup below so it fires even when `where.backend` isn't registered.
      if (!p || p.name !== where.backend) throw new BadWindow(where.windowId);
      const existing = this.members.get(where.backend);
      // An existing window must never be replaced with a fresh one after losing its backend.
      if (!existing || existing.isConnected === false) throw new SessionGone(where.windowId);
      if (DESKTOP_ENGINES.has(where.backend))
        return tab(
          prefixId(
            existing.name,
            await existing.createSession({
              kind: "tab",
              backend: where.backend,
              windowId: p.native,
            }),
          ),
        );
      const id = await this.createTab(existing, p.native, where.host);
      if (id === undefined)
        throw new NotShownOnComputer(
          "That window isn't open on your computer any more, so the tab couldn't open there. Open a new window instead.",
        );
      return id;
    }
    // (3) Next to the focused session, in its window or workspace, when one is shown.
    if (where.near === "focused") {
      const existing = this.members.get(where.backend);
      if (existing && existing.isConnected !== false && existing.focusedWindow) {
        const target = await boundedBackendCall(() => existing.focusedWindow!(), 5_000).catch(
          () => undefined,
        );
        if (target !== undefined) {
          if (DESKTOP_ENGINES.has(where.backend)) {
            try {
              return tab(
                prefixId(
                  existing.name,
                  await existing.createSession({
                    kind: "tab",
                    backend: where.backend,
                    windowId: target,
                  }),
                ),
              );
            } catch (error) {
              // The focused window can close between the answer and the tab: a new window then.
              // While it is still open the tab may yet appear, and a window would be a second one.
              const sessions = await existing.listSessions().catch(() => null);
              if (!sessions || sessions.some((session) => session.windowId === target)) throw error;
              this.log.warn("focused window closed before its tab", {
                backend: where.backend,
                err: safeErrorName(error),
              });
            }
          } else {
            const id = await this.createTab(existing, target, where.host);
            if (id !== undefined) return id;
          }
        }
      }
    }
    // (4) Nothing shown to add a tab to: a new window. A host app with a window open may still
    // take it as a tab of its focused window.
    const { near, explicit: _explicit, ...window } = where;
    return this.createWindow(window, near === "focused");
  }

  /**
   * A tab in an engine's existing window or workspace, checked to be shown on this computer
   * before and after it is made. One that a client stopped showing in between is closed again
   * and a new window opened instead; undefined when nothing showed the window to begin with.
   */
  private async createTab(
    backend: TerminalBackend,
    windowId: string,
    host: BackendName | undefined,
  ): Promise<CreatedSession | undefined> {
    const tab = { kind: "tab", backend: backend.name, windowId } as const;
    const shown = () =>
      backend.shownOnComputer
        ? boundedBackendCall(() => backend.shownOnComputer!(tab), 5_000)
        : Promise.resolve(false);
    if (!(await shown())) return undefined;
    const id = await backend.createSession(tab);
    if (await shown().catch(() => false))
      return { sessionId: prefixId(backend.name, id), opened: "tab" };
    // A tab left behind would be a second session next to the window; refuse rather than open one.
    try {
      if (!backend.discardSession) throw new Error("no discard");
      await backend.discardSession(id);
    } catch (error) {
      this.log.warn("unshown tab not closed", { backend: backend.name, err: safeErrorName(error) });
      throw new NotShownOnComputer(
        "The new tab didn't stay where your computer shows it, and it could not be closed. Check the session list.",
      );
    }
    return this.createWindow({
      kind: "tab",
      backend: backend.name,
      ...(host !== undefined && { host }),
    });
  }

  /** A new window, as every phone-created session opened before tabs. */
  private async createWindow(
    where: Omit<Extract<CreateWhere, { kind: "tab" }>, "near" | "explicit">,
    tab = false,
  ): Promise<CreatedSession> {
    if (where.host !== undefined) return this.createHostedSession(where, tab);
    if (!DESKTOP_ENGINES.has(where.backend)) {
      const host = this.preferredHost(where.backend);
      if (host === undefined) throw new NotShownOnComputer();
      return this.createHostedSession(
        {
          kind: "tab",
          backend: where.backend,
          host,
          ...(where.initialSize ? { initialSize: where.initialSize } : {}),
        },
        tab,
      );
    }
    let backend = this.members.get(where.backend);
    if (!backend || backend.isConnected === false) {
      const started = await this.startSession(where.backend, where.initialSize);
      if (started.sessionId)
        return { sessionId: prefixId(where.backend, started.sessionId), opened: "window" };
      backend = started.backend;
    }
    const id = await backend.createSession({
      kind: "tab",
      backend: where.backend,
      windowId: undefined,
      ...(where.initialSize ? { initialSize: where.initialSize } : {}),
    });
    return { sessionId: prefixId(backend.name, id), opened: "window" };
  }
  async focus(id: string): Promise<void> {
    const { backend, native } = this.target(id);
    return backend.focus(native);
  }
  /**
   * fan the tracker's watched set out to every member, each with its own native ids.
   * Every member is called on every change, including with an empty array -- that is how a backend
   * learns that its last viewer went away and it can stop polling.
   */
  setWatched(ids: string[]): void {
    const byBackend = new Map<BackendName, string[]>();
    for (const name of this.members.keys()) byBackend.set(name, []);
    for (const id of ids) {
      const p = splitId(id);
      if (!p) continue;
      byBackend.get(p.name)?.push(p.native);
    }
    for (const [name, natives] of byBackend) {
      try {
        this.members.get(name)?.setWatched?.(natives);
      } catch (err) {
        this.log.warn("setWatched failed for backend", {
          backend: name,
          err: safeErrorName(err),
        });
      }
    }
  }
  /**
   * route the tracker's monotonic `scrollbackTotal` to the owning member, stripping the
   * `"<name>:"` prefix on the way -- the same contract as `setWatched` above, but per-session
   * rather than fanned out. An unknown prefix, or a member that does not implement it, is a no-op.
   */
  setReported(id: string, reported: number): void {
    const p = splitId(id);
    if (!p) return;
    try {
      this.members.get(p.name)?.setReported?.(p.native, reported);
    } catch (err) {
      this.log.warn("setReported failed for backend", {
        backend: p.name,
        err: safeErrorName(err),
      });
    }
  }
  on(handler: (e: BackendEvent) => void): () => void {
    this.handlers.add(handler);
    return () => this.handlers.delete(handler);
  }
  private emit(e: BackendEvent): void {
    if (e.type === "session-removed") {
      const queue = this.inputQueues.get(e.sessionId);
      if (queue) queue.valid = false;
    }
    for (const queue of this.inputQueues.values()) {
      if (
        queue.backend.isConnected === false ||
        this.members.get(queue.backend.name) !== queue.backend
      )
        queue.valid = false;
    }
    if (["layout-changed", "session-added", "session-removed", "title-changed"].includes(e.type))
      this.notificationRevision++;
    for (const h of [...this.handlers]) {
      if (!this.handlers.has(h)) continue;
      try {
        h(e);
      } catch (err) {
        this.log.error("backend event handler threw", { err: safeErrorName(err) });
      }
    }
  }
}

function withPrefix(name: BackendName, s: SessionInfo): SessionInfo {
  return {
    ...s,
    id: prefixId(name, s.id),
    windowId: prefixId(name, s.windowId),
    tabId: prefixId(name, s.tabId),
    backend: name,
  };
}

function prefixEvent(name: BackendName, e: BackendEvent): BackendEvent {
  return "sessionId" in e ? { ...e, sessionId: prefixId(name, e.sessionId) } : e;
}
