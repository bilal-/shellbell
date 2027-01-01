import {
  CONVERSATION_FEATURE,
  type Identity,
  type InnerMessageLoose,
  randomBytes,
  type StreamMessage,
  toBase64Url,
} from "@shellbell/protocol";
import { AppState, type AppStateStatus, Platform } from "react-native";
import type { ReadingPlace } from "../conversation/reading-place";
import { loadPairSecret, upgradePairProtocolFloor } from "../identity/keys";
import { agentName } from "../input/agentPrompt";
import type { PushToken } from "../notifications/native-token";
import {
  type SessionLike,
  saveSessionTitles,
  type TitleStorage,
} from "../notifications/sessionTitles";
import type { BoundedHistoryWindow } from "../store/bounded-history";
import { useChosenModes } from "../store/chosen-modes";
import { useComputersStore } from "../store/computers";
import type { Status } from "../store/connections";
import { useConnectionsStore } from "../store/connections";
import { useDrafts } from "../store/drafts";
import type { VtSource } from "../terminal/vt-bridge";
import { VtReplayLog } from "../terminal/vt-replay-log";
import type { VtRenderError } from "../terminal/vt-wire";
import { sessionTitle } from "../util/session-label";
import { Absence } from "./absence";
import type { ConnectionOptions, StatusExtra } from "./connection";
import { ComputerConnection, type PushTokenInfo } from "./connection";
import { conversationCache } from "./conversation-cache";
import { KeyRetries } from "./key-retries";
import { type CarriedConversation, MobileConversation, withoutGap } from "./mobile-conversation";
import { MobileScreenStream, type MobileStreamError } from "./mobile-screen-stream";
import {
  knownNetwork,
  type NetworkSnapshot,
  type NetworkSource,
  networkPathChanged,
  UNKNOWN_NETWORK,
} from "./network-monitor";
import { RetainedTerminal } from "./retained-terminal";
import { LOST_INPUT_TOAST, SESSION_GONE_TOAST, TERMINAL_REPLACED_TOAST } from "./toasts";
import { VIEW_RETRY_DELAYS_MS, ViewRetries, type ViewRetryOwner } from "./view-retry";

export { LOST_INPUT_TOAST };

/** How long connections and the open chat outlive the app leaving the screen (spec 11.3), so a
 *  look at another app comes back to the same place. Pushes resume at once meanwhile. */
export const BACKGROUND_GRACE_MS = 60_000;
/** The computer ends a terminal stream whose output goes unacknowledged for five seconds, as when
 *  the phone suspends the app: a view suspended this long starts again on return. */
export const STREAM_STALLED_MS = 4000;
/** The computer drops a route silent for thirty seconds, as when the phone suspends the app. */
export const ROUTE_LOST_MS = 25_000;
/** Signal lost for less than this, as in a lift or between cells, leaves the connections be. */
export const NETWORK_LOSS_MS = 1500;
/** Longer than a route change goes unreported: the endpoint says so every 100 ms. */
const ROUTE_SETTLE_MS = 250;

/** A view started from a tap that no screen claims within this long is let go. */
export const PREOPEN_MS = 3000;
/** Closes a fresh subscription can heal: the agent sends a full snapshot to every new viewer.
 *  Session-gone, screen-too-large and unsupported are answers, not delivery failures. */
const RETRYABLE_STREAM_ERRORS: ReadonlySet<MobileStreamError> = new Set(["stalled"]);

export interface ManagerDeps {
  directFactory?: ConnectionOptions["directFactory"];
  network?: NetworkSource;
  notificationNative?: ConnectionOptions["notificationNative"];
  identity: Identity;
  phoneFp: string;
  phoneName: string;
  appVersion: string;
  pushToken: (computerFp: string) => Promise<PushTokenInfo | null>;
  /** Spec 10.8 foreground path. Injected by `_layout.tsx` so this module stays native-free:
   *  importing `src/notifications` here would pull `expo-notifications` into `manager.test.ts`. */
  onForegroundEvent?: (
    computerFp: string,
    sessionTitle: string,
    kind: string,
    sessionId: string,
  ) => void;
  /** Spec 2026-09-20 §5: the on-device title store (`kvTitleStorage`), injected by `_layout.tsx`
   *  for the same reason as `onForegroundEvent` above — `sessionTitles.ts` itself stays free of
   *  Expo imports so node tests can import it, and its real backend lives in `src/notifications`,
   *  which this module must not import at module scope. */
  titleStorage?: TitleStorage;
  /** Platform capability supplied by the native entry point. */
  pagesEnabled?: boolean;
}

export interface FocusedViewLease {
  release(): void;
  /**
   * Reads where the owner is in the chat, to keep with its rows. Asked for when they are kept,
   * which for a session opened from the sidebar is before this screen lets go of it.
   */
  readPlace(read: () => ReadingPlace | null): void;
  /** Opaque active subscription/handshake identity for a rendered callback. */
  revision(): object | null;
  conversationRevision(): object | null;
  setConversation(enabled: boolean): void;
  requestOlderConversation(expectedRevision?: object | null): boolean;
  refreshConversation(expectedRevision?: object | null): boolean;
  requestOlder(expectedRevision?: object | null): boolean;
  skipOversized(expectedRevision?: object | null): boolean;
  refreshHistory(expectedRevision?: object | null): boolean;
  retryOutput(expectedRevision?: object | null): boolean;
  /**
   * Whether to ask for the terminal's own bytes (true by default). Reading view turns it off,
   * since it lays out snapshot rows; the view resubscribes when the choice changes.
   */
  setRawStream(enabled: boolean): void;
  rendererError(source: VtSource, reason: VtRenderError, expectedRevision?: object | null): void;
  rendererReady(source: VtSource, expectedRevision?: object | null): void;
  protectHistory(key: string | null, expectedRevision?: object | null): boolean;
}

interface DesiredView {
  token: object;
  fp: string;
  sessionId: string;
  /** Ask for raw bytes; the screen turns this off for Reading view. */
  raw: boolean;
  conversationWanted: boolean;
  terminal: RetainedTerminal;
  blocked?: "invalid-transfer" | "screen-too-large";
  ended?: "session" | "access";
  /**
   * Which terminal holds the session id, once a list says (`SessionInfo.instance`). A list that
   * gives the id to another terminal ends this view; it never reopens on that terminal.
   */
  instance?: string;
  /** The computer could not stream this session's bytes; snapshots until the view changes. */
  rawUnsupported?: boolean;
  /** Rows Chat showed when its subscription ended, for the next one to carry on from. */
  carried?: CarriedConversation;
  place?: () => ReadingPlace | null;
}
interface ActiveView {
  desired: DesiredView;
  connection: ComputerConnection;
  generation: number;
  subscriptionId?: string;
  stream?: MobileScreenStream;
  /** This subscription asked for raw bytes. */
  raw?: boolean;
  timer?: ReturnType<typeof setTimeout>;
  /** Stream traffic for this subscription arrived while the transport was paused. */
  missed?: boolean;
  closeLogged?: boolean;
}
const retryOwner = (owner: ActiveView): ViewRetryOwner => ({
  token: owner.desired.token,
  connection: owner.connection,
  generation: owner.generation,
});

interface ConversationOwner {
  desired: DesiredView;
  connection: ComputerConnection;
  generation: number;
  ownerEnabled: boolean;
  subscriptionId: string;
  view: MobileConversation;
  retryAt?: number;
  attempts: number;
  timer?: ReturnType<typeof setTimeout>;
}

/**
 * Spec 2026-09-20 §5: titles must outlive the in-memory store, or a backgrounded app cannot name
 * the session a ring came from. Exported for tests; `storage` is injectable for the same reason.
 * A missing storage (no deps configured yet, or a test that doesn't care) is a silent no-op
 * rather than a throw — titles are a notification nicety, never load-bearing for the socket.
 */
export function onSessionsMessage(
  fp: string,
  list: readonly SessionLike[],
  storage?: TitleStorage,
): void {
  if (storage === undefined) return;
  saveSessionTitles(fp, list, storage);
}

class Manager {
  private sessionGenerations = new WeakMap<ComputerConnection, number>();
  private helloGenerations = new WeakMap<ComputerConnection, number>();
  private conns = new Map<string, ComputerConnection>();
  private starting = new Set<string>();
  private deps: ManagerDeps | null = null;
  /** Bumped by `closeAll`; a `connectAll` in flight when it changes must not resume as if
   *  still foregrounded (spec 11.3: a backgrounded phone must not hold a connection open). */
  private generation = 0;
  private readonly keyRetries = new KeyRetries(
    (fp, quiet) =>
      useConnectionsStore.getState().patch(fp, () => ({
        status: quiet ? "connecting" : "error",
        agentOnline: false,
        error: quiet ? undefined : "storage",
      })),
    () => void this.connectAll(),
  );
  /** Set while the app is off the screen with its connections kept. */
  private away: Absence | null = null;
  /** Set (R57) when a computer was skipped/bailed this round and might need a retry once the
   *  app is confirmed active again; consumed only where a `starting` lock actually releases (see
   *  `connectAll`), never eagerly, so a still-in-flight lock is never busy-polled. */
  private rerun = false;
  private sub: { remove: () => void } | null = null;
  private unsubscribeComputers: (() => void) | null = null;
  private unsubscribeNetwork: (() => void) | null = null;
  private network: NetworkSnapshot = UNKNOWN_NETWORK;
  /** The last network a reading named, kept through readings that name none. */
  private networkType: string | null = null;
  private networkLoss: ReturnType<typeof setTimeout> | null = null;
  /** Last push token the relay is known to have per computer (M1): the protocol's `push-token`
   *  requires a non-empty `token` (packages/protocol/src/ctrl.ts), so an "off" toggle after a
   *  fresh fetch fails (permission revoked, transient Expo error) has nothing valid to send
   *  unless it falls back to a token we previously registered successfully. */
  private lastToken = new Map<string, PushTokenInfo>();
  private pushTokenRevision = 0;
  /** Latest notifications toggle per computer; an older toggle's slow token fetch is dropped. */
  private pushToggles = new Map<string, object>();
  private desired: DesiredView | null = null;
  private active: ActiveView | null = null;
  private retained: { token: object; window: BoundedHistoryWindow } | null = null;
  /** Bounded automatic recovery budget for the focused view on one handshake generation. */
  private readonly viewRetry = new ViewRetries();
  private transportReady = new WeakMap<ComputerConnection, boolean>();
  private conversation: ConversationOwner | null = null;
  private preopened: {
    desired: DesiredView;
    lease: FocusedViewLease;
    timer: ReturnType<typeof setTimeout>;
  } | null = null;
  private memorySub: { remove(): void } | null = null;

  /**
   * A session row was tapped: start its view, chat included, while the screen animates in. The
   * screen's own claim adopts it; if the screen never claims it, it is let go shortly after.
   */
  preopenView(fp: string, sessionId: string): void {
    if (this.desired?.fp === fp && this.desired.sessionId === sessionId) return;
    // A found chat opens in Chat, which reads the computer's snapshots: no raw bytes for a
    // terminal that isn't drawn.
    const lease = this.claimView(fp, sessionId, { conversation: true, raw: false });
    const desired = this.desired;
    if (!desired) return;
    const timer = setTimeout(() => {
      if (this.preopened?.lease !== lease) return;
      this.preopened = null;
      lease.release();
    }, PREOPEN_MS);
    this.preopened = { desired, lease, timer };
  }

  /**
   * `raw`: whether the terminal's raw bytes are wanted from the start. Said here, not after, so
   * the first subscription is already the right kind.
   */
  claimView(
    fp: string,
    sessionId: string,
    options?: { conversation?: boolean; raw?: boolean },
  ): FocusedViewLease {
    const pre = this.preopened;
    if (pre) {
      clearTimeout(pre.timer);
      this.preopened = null;
      // The screen arrived for the tapped session: one view and one subscription, already going.
      if (
        pre.desired === this.desired &&
        pre.desired.fp === fp &&
        pre.desired.sessionId === sessionId
      ) {
        if (options?.conversation === false) pre.lease.setConversation(false);
        // The same as a view claimed afresh: raw unless told otherwise.
        pre.lease.setRawStream(options?.raw !== false);
        return pre.lease;
      }
    }
    this.keepLeftConversation();
    const desired: DesiredView = {
      token: {},
      fp,
      sessionId,
      raw: options?.raw !== false,
      conversationWanted: options?.conversation !== false,
      terminal: new RetainedTerminal(fp, sessionId),
      instance: useConnectionsStore
        .getState()
        .byComputer[fp]?.sessions.find((session) => session.id === sessionId)?.instance,
    };
    this.desired?.terminal.end();
    this.desired = desired;
    this.retireConversation();
    this.retireActive();
    this.viewRetry.forget();
    if (this.desired === desired) {
      this.retained = null;
      this.clearOtherViews(desired);
      if (this.desired === desired) this.reconcileView();
      if (this.desired === desired) this.reconcileConversation();
    }
    const isCurrent = () => this.desired === desired;
    return {
      release: () => {
        if (!isCurrent()) return;
        this.keepLeftConversation();
        desired.terminal.end();
        this.desired = null;
        this.retireConversation();
        this.retireActive();
        if (this.desired !== null) return;
        this.viewRetry.forget();
        this.retained = null;
        this.clearOtherViews(null);
      },
      revision: () => {
        const owner = this.active;
        if (!isCurrent()) return null;
        if (owner?.desired === desired && this.current(owner)) return owner;
        return desired.blocked && this.conns.get(desired.fp)?.online ? desired.token : null;
      },
      conversationRevision: () =>
        isCurrent() && this.conversation && this.currentConversation(this.conversation)
          ? this.conversation
          : null,
      readPlace: (read) => {
        desired.place = read;
      },
      setConversation: (enabled) => {
        if (!isCurrent()) return;
        desired.conversationWanted = enabled;
        this.reconcileConversation();
      },
      requestOlderConversation: (expectedRevision) =>
        isCurrent() && this.conversationAction(expectedRevision, (view) => view.requestOlder()),
      refreshConversation: (expectedRevision) =>
        isCurrent() &&
        this.conversationAction(expectedRevision, (view, owner) => {
          if (!view.subscribed) this.startConversation(owner);
          else view.refresh();
          return true;
        }),
      requestOlder: (expectedRevision) => isCurrent() && this.requestOlder(expectedRevision),
      skipOversized: (expectedRevision) =>
        isCurrent() &&
        this.matchesRevision(expectedRevision) &&
        this.runOwnedAction((s) => s.skipOversized()),
      refreshHistory: (expectedRevision) =>
        isCurrent() && this.matchesRevision(expectedRevision) && this.refreshView(true),
      retryOutput: (expectedRevision) => {
        if (!isCurrent() || !this.matchesRevision(expectedRevision)) return false;
        desired.blocked = undefined;
        if (!this.active) {
          this.reconcileView();
          return (this.active as ActiveView | null)?.desired === desired;
        }
        // A deliberate retry earns a fresh automatic budget for this view.
        const owner = this.active;
        if (owner) this.viewRetry.reset(retryOwner(owner));
        return this.refreshView(false);
      },
      protectHistory: (key, expectedRevision) =>
        isCurrent() &&
        this.matchesRevision(expectedRevision) &&
        this.runOwnedAction((s) => s.protectHistory(key)),
      rendererError: (source, reason) => {
        if (!isCurrent() || !(source instanceof VtReplayLog) || desired.terminal.log !== source)
          return;
        const owner = this.active;
        if (owner?.desired === desired && owner.stream) {
          const fresh = owner.stream.rendererError(source, reason);
          if (reason === "invalid-transfer") desired.blocked = "invalid-transfer";
          if (fresh && this.current(owner)) this.refreshView(false);
          else this.publishOwner(owner);
          return;
        }
        if (reason === "renderer") desired.terminal.rendererBlocked = true;
        else {
          desired.terminal.clear("checkpoint-lost");
          if (reason === "invalid-transfer") desired.blocked = "invalid-transfer";
        }
        useConnectionsStore.getState().patch(desired.fp, (state) => {
          const view = state.boundedView;
          if (view?.sessionId !== desired.sessionId) return {};
          return {
            boundedView: {
              ...view,
              snapshot: {
                ...view.snapshot,
                ...(reason === "renderer" ? {} : { vt: undefined }),
                output: {
                  state: "paused",
                  reason:
                    reason === "renderer"
                      ? "renderer"
                      : reason === "invalid-transfer"
                        ? "invalid-transfer"
                        : "route",
                  ...(desired.terminal.notice ? { replacement: desired.terminal.notice } : {}),
                },
              },
            },
          };
        });
      },
      rendererReady: (source) => {
        if (!isCurrent() || !(source instanceof VtReplayLog) || desired.terminal.log !== source)
          return;
        desired.terminal.rendererBlocked = false;
        const owner = this.active;
        if (owner?.desired === desired && owner.stream) {
          owner.stream.rendererReady(source);
          this.publishOwner(owner);
        } else this.reconcileView();
      },
      setRawStream: (enabled) => {
        if (!isCurrent() || desired.raw === enabled) return;
        desired.raw = enabled;
        desired.blocked = undefined;
        const owner = this.active;
        // With a subscription still feeding it, the log goes when that is replaced: one kept
        // after all, the switch taken back before it could be made, still needs it.
        if (!owner?.stream && !enabled && desired.terminal.log) desired.terminal.clear("snapshots");
        if (!owner) this.reconcileView();
        else if (owner.stream && owner.raw !== this.wantsRaw(desired) && !this.refreshView(false))
          // The route was between two paths just then, and may settle with no word of it.
          setTimeout(() => isCurrent() && this.reconcileView(), ROUTE_SETTLE_MS);
      },
    };
  }

  /** The conversation of the session being left stays in memory for a while, never on disk. */
  private keepLeftConversation(): void {
    const owner = this.conversation;
    if (!owner || !this.currentConversation(owner)) return;
    const snapshot = owner.view.snapshot;
    if (snapshot.state !== "ready" || snapshot.entries.length === 0) return;
    const { fp, sessionId } = owner.desired;
    const session = useConnectionsStore
      .getState()
      .read(fp)
      .sessions.find((entry) => entry.id === sessionId);
    conversationCache.keep(fp, sessionId, {
      snapshot: { ...snapshot, entries: withoutGap(snapshot.entries) },
      // The chat these rows' own stream named, never a newer one the list already shows.
      // Rows kept from before a reconnect name theirs apart, until the stream does.
      chat: snapshot.chat ?? snapshot.heldChat ?? undefined,
      agent: session?.agent?.kind ?? session?.chat?.agent,
      place: owner.desired.place?.() ?? undefined,
    });
  }

  /** Nothing covers the app, or only for a moment, such as Control Center or a system sheet. */
  private get foreground(): boolean {
    const state = AppState.currentState;
    return this.away ? state === "active" : state === "active" || state === "inactive";
  }

  /** The open chat still follows its agent. */
  private get following(): boolean {
    return this.foreground || this.away !== null;
  }

  private wantsRaw(desired: DesiredView): boolean {
    return desired.raw && !desired.rawUnsupported;
  }

  private matchesRevision(expectedRevision?: object | null): boolean {
    if (expectedRevision === undefined) return true;
    const owner = this.active;
    if (!owner && this.desired?.blocked && expectedRevision === this.desired.token)
      return this.conns.get(this.desired.fp)?.online === true && this.following;
    return (
      owner !== null &&
      expectedRevision !== null &&
      expectedRevision === owner &&
      this.current(owner)
    );
  }

  private requestOlder(expectedRevision?: object | null): boolean {
    const owner = this.active;
    if (
      !owner ||
      !this.current(owner) ||
      (expectedRevision !== undefined && expectedRevision !== owner)
    )
      return false;
    return this.runOwnedAction(
      (stream) => stream.snapshot.historyStatus !== "loading" && stream.requestOlder(),
    );
  }

  private clearOtherViews(desired: DesiredView | null): void {
    if (this.desired !== desired) return;
    const store = useConnectionsStore.getState();
    for (const [fp, connection] of Object.entries(store.byComputer)) {
      const keep = desired?.fp === fp && connection.boundedView?.sessionId === desired.sessionId;
      const keepConversation =
        desired?.fp === fp && connection.conversationView?.sessionId === desired.sessionId;
      if ((!connection.boundedView || keep) && (!connection.conversationView || keepConversation))
        continue;
      store.patch(fp, () => ({
        ...(!keep ? { boundedView: undefined } : {}),
        ...(!keepConversation ? { conversationView: undefined } : {}),
      }));
      if (this.desired !== desired) return;
    }
  }

  private currentConversation(owner: ConversationOwner): boolean {
    return (
      this.conversation === owner &&
      this.desired === owner.desired &&
      !owner.desired.ended &&
      owner.desired.conversationWanted &&
      this.conns.get(owner.desired.fp) === owner.connection &&
      owner.connection.handshakeGeneration === owner.generation &&
      this.helloGenerations.get(owner.connection) === owner.generation &&
      owner.connection.online &&
      this.transportReady.get(owner.connection) !== false &&
      this.following
    );
  }

  private conversationAction(
    expected: object | null | undefined,
    action: (view: MobileConversation, owner: ConversationOwner) => boolean,
  ): boolean {
    const owner = this.conversation;
    if (
      !owner ||
      !this.currentConversation(owner) ||
      (expected !== undefined && expected !== owner)
    )
      return false;
    const result = action(owner.view, owner);
    this.publishConversation(owner);
    return result;
  }

  private retireConversation(): void {
    const old = this.conversation;
    this.conversation = null;
    if (!old) return;
    if (old.timer) clearTimeout(old.timer);
    const carried = old.view.carry();
    if (carried) old.desired.carried = carried;
    old.view.close();
    useConnectionsStore
      .getState()
      .patch(old.desired.fp, (state) =>
        state.conversationView?.subscriptionId === old.subscriptionId
          ? { conversationView: undefined }
          : {},
      );
    if (
      this.conns.get(old.desired.fp) === old.connection &&
      old.connection.online &&
      old.connection.handshakeGeneration === old.generation
    )
      old.connection.sendForHandshake(old.generation, {
        type: "conversation.cancel",
        subscriptionId: old.subscriptionId,
      });
  }

  private startConversation(owner: ConversationOwner): void {
    if (!this.currentConversation(owner)) return;
    owner.retryAt = undefined;
    const sent = owner.view.start();
    if (!this.currentConversation(owner)) return;
    if (!sent)
      owner.retryAt =
        Date.now() +
        VIEW_RETRY_DELAYS_MS[Math.min(owner.attempts++, VIEW_RETRY_DELAYS_MS.length - 1)]!;
  }

  private reconcileConversation(): void {
    const desired = this.desired;
    const connection = desired ? this.conns.get(desired.fp) : undefined;
    const hello = desired ? useConnectionsStore.getState().read(desired.fp).hello : undefined;
    if (
      !desired ||
      desired.ended ||
      !desired.conversationWanted ||
      !connection?.online ||
      this.helloGenerations.get(connection) !== connection.handshakeGeneration ||
      this.transportReady.get(connection) === false ||
      !this.following ||
      !hello?.features?.includes(CONVERSATION_FEATURE)
    ) {
      this.retireConversation();
      return;
    }
    const existing = this.conversation;
    if (
      existing &&
      this.currentConversation(existing) &&
      !(hello.conversationEnabled === true && !existing.ownerEnabled)
    ) {
      if (hello.conversationEnabled !== true) {
        existing.ownerEnabled = false;
        existing.retryAt = undefined;
        desired.carried = undefined;
        existing.view.disable();
      } else if (!existing.view.subscribed && existing.retryAt === undefined)
        this.startConversation(existing);
      this.publishConversation(existing);
      return;
    }
    this.retireConversation();
    const freshHello = useConnectionsStore.getState().read(desired.fp).hello;
    if (
      this.conversation ||
      this.desired !== desired ||
      desired.ended ||
      !desired.conversationWanted ||
      this.conns.get(desired.fp) !== connection ||
      !connection.online ||
      this.helloGenerations.get(connection) !== connection.handshakeGeneration ||
      this.transportReady.get(connection) === false ||
      !this.following ||
      !freshHello?.features?.includes(CONVERSATION_FEATURE) ||
      freshHello.conversationEnabled !== true
    )
      return;
    const generation = connection.handshakeGeneration;
    const subscriptionId = toBase64Url(randomBytes(16));
    let owner: ConversationOwner;
    const kept = conversationCache.peek(desired.fp, desired.sessionId);
    const carried =
      desired.carried ??
      (kept?.chat ? { entries: kept.snapshot.entries, chat: kept.chat } : undefined);
    desired.carried = undefined;
    const view = new MobileConversation({
      carried,
      subscriptionId,
      sessionId: desired.sessionId,
      now: () => Date.now(),
      newRequestId: () => toBase64Url(randomBytes(16)),
      send: (message) =>
        this.currentConversation(owner) &&
        (message.type === "conversation.cleared" ||
          message.type === "conversation.cancel" ||
          useConnectionsStore.getState().read(desired.fp).hello?.conversationEnabled === true) &&
        connection.sendForHandshake(generation, message),
    });
    owner = {
      desired,
      connection,
      generation,
      subscriptionId,
      view,
      attempts: 0,
      ownerEnabled: true,
    };
    this.conversation = owner;
    this.startConversation(owner);
    this.publishConversation(owner);
  }

  private publishConversation(owner: ConversationOwner): void {
    if (!this.currentConversation(owner)) return;
    useConnectionsStore.getState().patch(owner.desired.fp, () => ({
      conversationView: {
        sessionId: owner.desired.sessionId,
        subscriptionId: owner.subscriptionId,
        snapshot: owner.view.snapshot,
      },
    }));
    if (!this.currentConversation(owner)) return;
    if (owner.timer) clearTimeout(owner.timer);
    owner.timer = undefined;
    const deadlines = [owner.retryAt, owner.view.nextDeadline()].filter(
      (value): value is number => value !== undefined && value !== null,
    );
    if (deadlines.length === 0) return;
    owner.timer = setTimeout(
      () => {
        if (!this.currentConversation(owner)) return;
        owner.timer = undefined;
        if (owner.retryAt !== undefined && owner.retryAt <= Date.now())
          this.startConversation(owner);
        owner.view.tick();
        this.publishConversation(owner);
      },
      Math.max(0, Math.min(...deadlines) - Date.now()),
    );
  }

  private current(owner: ActiveView): boolean {
    return (
      this.active === owner &&
      this.desired === owner.desired &&
      this.conns.get(owner.desired.fp) === owner.connection &&
      owner.connection.handshakeGeneration === owner.generation &&
      owner.connection.online &&
      this.transportReady.get(owner.connection) !== false &&
      this.following
    );
  }

  private closedRetryable(owner: ActiveView): boolean {
    const snapshot = owner.stream?.snapshot;
    return (
      snapshot?.status === "closed" &&
      snapshot.error !== undefined &&
      RETRYABLE_STREAM_ERRORS.has(snapshot.error)
    );
  }

  private retryRemaining(owner: ActiveView): boolean {
    const log = owner.desired.terminal.log;
    return (
      this.closedRetryable(owner) &&
      !owner.desired.terminal.isEnded &&
      !owner.desired.terminal.rendererBlocked &&
      (!log || (log.hasRetained && !log.isRestoring))
    );
  }

  /** Spend one attempt and resubscribe now, keeping the history window like "Retry output". */
  private retryNow(owner: ActiveView): void {
    const retry = retryOwner(owner);
    // The run is this owner's from here, whether or not a try is spent.
    if (!this.viewRetry.isFor(retry)) this.viewRetry.reset(retry);
    const log = owner.desired.terminal.log;
    if (log && (!log.hasRetained || log.isRestoring)) return;
    this.viewRetry.spend(retry);
    this.refreshView(false);
  }

  private scheduleRetry(owner: ActiveView): void {
    this.viewRetry.schedule(retryOwner(owner), () => {
      if (this.active === owner && this.current(owner) && this.retryRemaining(owner))
        this.retryNow(owner);
    });
  }

  /** The computer went silent and is heard again: a wait built up by that silence ends now. */
  private answeringAgain(conn: ComputerConnection): void {
    const owner = this.active;
    if (!this.viewRetry.started || !conn.online || owner?.connection !== conn) return;
    if (!this.current(owner)) return;
    const retry = retryOwner(owner);
    const waiting = this.viewRetry.isFor(retry) && this.viewRetry.waiting;
    // Also with a try under way: if that one fails, the next must not wait as if still silent.
    this.viewRetry.reset(retry);
    if (!waiting) return;
    this.viewRetry.clearTimer();
    if (this.retryRemaining(owner)) this.retryNow(owner);
  }

  private retireActive(retain = false): void {
    const old = this.active;
    this.active = null;
    this.viewRetry.clearTimer();
    if (!old) return;
    if (old.timer) clearTimeout(old.timer);
    if (old.stream) {
      old.stream.cancel(retain && this.desired === old.desired);
      if (
        old.subscriptionId &&
        this.conns.get(old.desired.fp) === old.connection &&
        old.connection.online &&
        old.connection.handshakeGeneration === old.generation
      ) {
        old.connection.sendForHandshake(old.generation, {
          type: "stream.cancel",
          subscriptionId: old.subscriptionId,
        });
      }
      if (retain && this.desired === old.desired && old.stream.historyWindow) {
        this.retained = { token: old.desired.token, window: old.stream.historyWindow };
      }
    }
  }

  private runOwnedAction(action: (stream: MobileScreenStream) => boolean): boolean {
    const owner = this.active;
    if (!owner?.stream || !this.current(owner)) return false;
    let result = false;
    try {
      result = action(owner.stream);
    } finally {
      this.publishOwner(owner);
    }
    return result;
  }

  private publishOwner(owner: ActiveView): void {
    if (!owner.stream || !this.current(owner)) return;
    const snapshot = owner.stream.snapshot;
    if (owner.stream.awaitingMaterialization && this.retryRemaining(owner)) {
      this.viewRetry.clearTimer();
      this.retryNow(owner);
      return;
    }
    if (snapshot.error === "invalid-transfer" || snapshot.error === "screen-too-large")
      owner.desired.blocked = snapshot.error;
    if (snapshot.output?.state === "live" || (!snapshot.output && snapshot.status === "live"))
      this.viewRetry.reset(retryOwner(owner));
    const retrying = this.retryRemaining(owner);
    if (!retrying) this.viewRetry.clearTimer();
    // Raw bytes can't be had for this session: it is asked for again at once, as snapshots.
    const fallingBack =
      snapshot.status === "closed" && snapshot.error === "unsupported" && owner.raw;
    const shown = useConnectionsStore.getState().read(owner.desired.fp).boundedView;
    const prior = shown?.sessionId === owner.desired.sessionId ? shown : undefined;
    const fallbackScreen =
      snapshot.screen || snapshot.output?.state === "ended"
        ? undefined
        : (prior?.snapshot.screen ?? prior?.fallbackScreen);
    const retryingNow = retrying || fallingBack;
    // What the screens already have, said again: nothing is written, so nothing draws again.
    if (
      !prior ||
      prior.snapshot !== snapshot ||
      prior.fallbackScreen !== fallbackScreen ||
      (prior.retrying === true) !== retryingNow
    )
      useConnectionsStore.getState().patch(owner.desired.fp, () => ({
        boundedView: {
          sessionId: owner.desired.sessionId,
          snapshot,
          fallbackScreen,
          ...(retryingNow ? { retrying: true } : {}),
        },
      }));
    if (!this.current(owner)) return;
    // The computer streams raw bytes for this session no longer (or never could): use snapshots.
    if (fallingBack) {
      owner.desired.rawUnsupported = true;
      setTimeout(() => {
        if (this.active === owner && this.current(owner)) this.refreshView(false);
      }, 0);
      return;
    }
    if (snapshot.status === "closed") {
      if (snapshot.error && !owner.closeLogged) {
        owner.closeLogged = true;
        console.info("SHELLBELL_STREAM", snapshot.error);
      }
      if (retrying) this.scheduleRetry(owner);
    }
    if (owner.timer) clearTimeout(owner.timer);
    const deadline = owner.stream.nextDeadline();
    if (deadline === null) {
      owner.timer = undefined;
      return;
    }
    owner.timer = setTimeout(
      () => {
        owner.timer = undefined;
        if (this.current(owner))
          this.runOwnedAction((stream) => {
            stream.tick();
            return true;
          });
      },
      Math.max(0, deadline - Date.now()),
    );
  }

  private reconcileView(): void {
    const desired = this.desired;
    if (!desired || desired.terminal.isEnded || desired.blocked || !this.following) return;
    const connection = this.conns.get(desired.fp);
    if (!connection?.online) return;
    const generation = connection.handshakeGeneration;
    const existing = this.active;
    if (existing && this.current(existing)) {
      // Asked for the other kind of output while the computer couldn't be told: it can be now.
      if (existing.stream && existing.raw !== this.wantsRaw(desired)) {
        this.refreshView(false);
        return;
      }
      // A transiently closed stream is not a view; rebuild it while the budget lasts.
      if (this.retryRemaining(existing)) this.scheduleRetry(existing);
      return;
    }
    this.retireActive(true);
    if (
      this.active ||
      this.desired !== desired ||
      this.conns.get(desired.fp) !== connection ||
      !connection.online
    )
      return;
    if (connection.handshakeGeneration !== generation) {
      this.reconcileView();
      return;
    }
    // A raw log kept from a view that was to become snapshots, and couldn't be told so in time.
    if (!this.wantsRaw(desired) && desired.terminal.log) desired.terminal.clear("snapshots");
    const owner: ActiveView = { desired, connection, generation };
    this.active = owner;
    const retainedHistory =
      this.retained?.token === desired.token ? this.retained.window : undefined;
    this.retained = null;
    const subscriptionId = toBase64Url(randomBytes(16));
    owner.subscriptionId = subscriptionId;
    owner.raw = this.wantsRaw(desired);
    const stream = new MobileScreenStream({
      subscriptionId,
      sessionId: desired.sessionId,
      now: () => Date.now(),
      retainedHistory,
      vt: owner.raw,
      terminal: desired.terminal,
      onChange: () => this.publishOwner(owner),
      sendControl: (message: StreamMessage) =>
        this.current(owner) && connection.sendForHandshake(generation, message),
    });
    owner.stream = stream;
    try {
      stream.start();
    } finally {
      this.publishOwner(owner);
    }
  }

  private refreshView(refreshHistory: boolean): boolean {
    const old = this.active;
    if (!old?.stream || !this.current(old)) return false;
    if (refreshHistory && old.raw && old.stream.nativeHistory)
      return this.runOwnedAction((stream) => stream.refreshNativeHistory());
    const desired = old.desired;
    if (old.raw && !this.wantsRaw(desired) && desired.terminal.log)
      desired.terminal.clear("snapshots");
    const retainedHistory = old.stream.historyWindow;
    this.retireActive(true);
    if (
      this.active ||
      this.desired !== desired ||
      this.conns.get(desired.fp) !== old.connection ||
      !old.connection.online ||
      old.connection.handshakeGeneration !== old.generation
    )
      return false;
    const connection = old.connection;
    const generation = connection.handshakeGeneration;
    const owner: ActiveView = { desired, connection, generation };
    this.active = owner;
    const subscriptionId = toBase64Url(randomBytes(16));
    owner.subscriptionId = subscriptionId;
    owner.raw = this.wantsRaw(desired);
    const stream = new MobileScreenStream({
      subscriptionId,
      sessionId: desired.sessionId,
      now: () => Date.now(),
      retainedHistory,
      refreshHistory,
      vt: owner.raw,
      terminal: desired.terminal,
      onChange: () => this.publishOwner(owner),
      sendControl: (message: StreamMessage) =>
        this.current(owner) && connection.sendForHandshake(generation, message),
    });
    owner.stream = stream;
    try {
      stream.start();
    } finally {
      this.publishOwner(owner);
    }
    return this.current(owner);
  }

  start(deps: ManagerDeps): void {
    this.deps = deps;
    this.network = deps.network?.current() ?? UNKNOWN_NETWORK;
    this.networkType = knownNetwork(this.network.type) ? this.network.type : null;
    this.unsubscribeNetwork =
      deps.network?.subscribe((snapshot) => this.onNetwork(snapshot)) ?? null;
    this.sub = AppState.addEventListener("change", (s) => this.onAppState(s));
    // Kept conversations are the first thing to go when the phone runs short of memory.
    this.memorySub = AppState.addEventListener("memoryWarning", () => conversationCache.clear());
    this.unsubscribeComputers = useComputersStore.subscribe((s, prev) => {
      if (s.computers !== prev.computers && AppState.currentState === "active") {
        void this.connectAll();
      }
    });
    if (AppState.currentState === "active") void this.connectAll();
  }

  stop(): void {
    this.endAbsence();
    if (this.networkLoss) clearTimeout(this.networkLoss);
    this.networkLoss = null;
    this.sub?.remove();
    this.memorySub?.remove();
    this.memorySub = null;
    conversationCache.clear();
    if (this.preopened) clearTimeout(this.preopened.timer);
    this.preopened = null;
    this.unsubscribeComputers?.();
    this.unsubscribeNetwork?.();
    this.sub = null;
    this.unsubscribeComputers = null;
    this.unsubscribeNetwork = null;
    this.desired?.terminal.end();
    this.desired = null;
    this.retireConversation();
    this.retireActive();
    this.viewRetry.forget();
    this.retained = null;
    this.clearOtherViews(null);
    this.closeAll("user");
    this.deps = null;
  }

  get(fp: string): ComputerConnection | undefined {
    return this.conns.get(fp);
  }

  sessionInstance(fp: string, sessionId: string): string | undefined {
    return useConnectionsStore
      .getState()
      .byComputer[fp]?.sessions.find((session) => session.id === sessionId)?.instance;
  }

  /** A notification's terminal is gone; say so on the computer's session list. */
  terminalReplaced(fp: string): void {
    useConnectionsStore.getState().patch(fp, () => ({ toast: TERMINAL_REPLACED_TOAST }));
  }

  /** A notification's session never showed in the computer's list. */
  sessionGone(fp: string): void {
    // A list too long for one message leaves some out: the session may still be there.
    if (useConnectionsStore.getState().read(fp).sessionsComplete === false) return;
    useConnectionsStore.getState().patch(fp, () => ({ toast: SESSION_GONE_TOAST }));
  }

  isSessionCurrent(fp: string, sessionId: string): boolean {
    return (
      this.hasList(fp) &&
      useConnectionsStore
        .getState()
        .read(fp)
        .sessions.some((session) => session.id === sessionId)
    );
  }

  /**
   * Whether the computer has sent its sessions over the connection it has now, and that connection
   * still answers: just back from the background, both can be from before.
   */
  isListed(fp: string): boolean {
    return this.hasList(fp) && this.conns.get(fp)?.confirming === false;
  }

  private hasList(fp: string): boolean {
    if (!useComputersStore.getState().computers.some((c) => c.fp === fp && !c.removing))
      return false;
    const conn = this.conns.get(fp);
    const state = useConnectionsStore.getState().byComputer[fp];
    return (
      !!conn &&
      state?.status === "online" &&
      this.sessionGenerations.get(conn) === conn.handshakeGeneration
    );
  }

  /** Supersede older acquisitions and cache rotation before forwarding to paired computers. */
  registerNativePushToken(token: PushToken): void {
    this.pushTokenRevision += 1;
    for (const computer of useComputersStore.getState().computers) {
      if (computer.removing) continue;
      const info = { ...token, enabled: computer.pushEnabled };
      this.lastToken.set(computer.fp, info);
      this.conns.get(computer.fp)?.sendPushToken(info);
    }
  }

  /** Forward a notifications-toggle change, falling back to the most recent destination. */
  notifyPushToggle(fp: string, enabled: boolean): void {
    const conn = this.conns.get(fp);
    const deps = this.deps;
    if (!conn || !deps) return;
    const toggle = {};
    this.pushToggles.set(fp, toggle);
    this.fetchToken(fp)
      .then((t) => {
        if (this.pushToggles.get(fp) !== toggle || this.conns.get(fp) !== conn) return;
        if (t) {
          conn.sendPushToken({ ...t, enabled });
          return;
        }
        // M1: a fresh fetch failing must not silently strand `enabled: false` -- the protocol requires a
        // non-empty token, so re-send the last token we know the relay already has with the
        // new `enabled` value. If we have never registered a token for this computer there is
        // genuinely nothing valid to send; this is a documented no-op, not a bug (the relay was
        // never told push was on in the first place, so "off" needs no message).
        const cached = this.lastToken.get(fp);
        if (cached) conn.sendPushToken({ ...cached, enabled });
      })
      .catch(() => undefined);
  }

  /** Wraps `deps.pushToken` to remember the last non-null result per computer (M1), so a later
   *  failed fetch (e.g. toggling push off) can still fall back to a token the relay already has. */
  private fetchToken(fp: string): Promise<PushTokenInfo | null> {
    const deps = this.deps;
    if (!deps) return Promise.resolve(null);
    const revision = this.pushTokenRevision;
    return deps.pushToken(fp).then((t) => {
      if (revision !== this.pushTokenRevision) return null;
      if (t) this.lastToken.set(fp, t);
      return t;
    });
  }

  /** The route under the focused view paused or went: Chat's rows are kept for the next one. */
  private pauseView(): void {
    this.retireConversation();
    this.pauseTerminal();
  }

  private pauseTerminal(): void {
    const owner = this.active;
    if (!owner?.stream || this.desired !== owner.desired) return;
    this.viewRetry.clearTimer();
    if (owner.timer) clearTimeout(owner.timer);
    owner.timer = undefined;
    owner.stream.pauseForRoute();
    useConnectionsStore.getState().patch(owner.desired.fp, (state) => ({
      boundedView:
        state.boundedView?.sessionId === owner.desired.sessionId
          ? { ...state.boundedView, snapshot: owner.stream!.snapshot, retrying: undefined }
          : state.boundedView,
    }));
  }

  private endView(reason: "session" | "access" = "access"): void {
    const desired = this.desired;
    if (!desired) return;
    if (reason === "access") conversationCache.forgetComputer(desired.fp);
    else conversationCache.forgetSession(desired.fp, desired.sessionId);
    desired.ended = reason;
    this.retireConversation();
    desired.carried = undefined;
    this.active?.stream?.end();
    desired.terminal.end();
    this.retireActive();
    this.retained = null;
    useConnectionsStore.getState().patch(desired.fp, () => ({
      boundedView: {
        sessionId: desired.sessionId,
        snapshot: {
          status: "closed",
          error: "session-gone",
          historyStatus: "reset",
          output: { state: "ended" },
        },
      },
    }));
  }

  private onAppState(s: AppStateStatus): void {
    if (s === "active") {
      this.keyRetries.forgetAll();
      const kept = this.away !== null;
      const suspended = this.away?.suspended ?? 0;
      const long = (this.away?.lasted ?? 0) >= ROUTE_LOST_MS;
      this.endAbsence();
      if (kept) {
        for (const [fp, connection] of this.conns) {
          const silent = connection.silentWhileAway ?? suspended;
          // The computer has let go of a route this silent: start over now, not after a probe.
          if (long && silent >= ROUTE_LOST_MS && !connection.failed) this.closeOne(fp, connection);
          else connection.setAway(false);
        }
      }
      void this.connectAll();
      if (!kept) return;
      if (suspended >= STREAM_STALLED_MS || this.active?.stream?.snapshot.status === "closed")
        this.resumeView();
      else this.reconcileConversation();
      return;
    }
    // iOS reports inactive for Control Center, a banner or the app switcher: still in front.
    if (s === "inactive" || this.away) return;
    if (this.conns.size === 0) {
      // Nothing to keep; still fence any in-flight `connectAll` at once.
      this.pauseView();
      this.closeAll("background");
      return;
    }
    this.away = new Absence(BACKGROUND_GRACE_MS, () => {
      this.pauseView();
      this.closeAll("background");
    });
    for (const connection of this.conns.values()) connection.setAway(true);
  }

  private endAbsence(): void {
    this.away?.end();
    this.away = null;
  }

  /** Output and deadline ticks skipped while away leave the focused stream behind or closed. */
  private resumeView(): void {
    this.reconcileConversation();
    const owner = this.active;
    if (!owner || !this.current(owner)) {
      this.reconcileView();
      return;
    }
    if (!owner.stream) return;
    // One that can't be shown stays so, unless the other kind of output was asked for meanwhile.
    if (
      owner.raw === this.wantsRaw(owner.desired) &&
      (owner.stream.snapshot.error === "invalid-transfer" ||
        owner.stream.snapshot.error === "screen-too-large")
    ) {
      this.publishOwner(owner);
      return;
    }
    this.refreshView(false);
  }

  private onNetwork(snapshot: NetworkSnapshot): void {
    const momentary = this.networkLoss !== null;
    if (this.networkLoss) clearTimeout(this.networkLoss);
    this.networkLoss = null;
    // The signal can go for a moment and come back on the same path with every route still good.
    if (snapshot.disconnected && !this.network.disconnected && this.conns.size > 0) {
      // Nothing new starts meanwhile, a pairing still being read included.
      this.generation += 1;
      this.networkLoss = setTimeout(() => this.applyNetwork(snapshot), NETWORK_LOSS_MS);
      return;
    }
    this.applyNetwork(snapshot);
    // Back within the moment: a connection that was already waiting to try again, or lost its
    // socket to the gap, tries now rather than after a wait built up without a signal.
    if (momentary && !snapshot.disconnected && AppState.currentState === "active")
      for (const connection of this.conns.values()) connection.internetBack();
  }

  private applyNetwork(snapshot: NetworkSnapshot): void {
    this.networkLoss = null;
    const previous = { ...this.network, type: this.networkType };
    this.network = snapshot;
    // Readings in between can name no network at all; Wi-Fi to nothing known to cellular still
    // left the Wi-Fi path.
    if (knownNetwork(snapshot.type)) this.networkType = snapshot.type;
    // The routes over the old path are gone: the signal came or went, or the network is another.
    const pathChanged =
      snapshot.disconnected !== previous.disconnected || networkPathChanged(previous, snapshot);
    // Under Control Center the app is still in front: what changes there counts at once.
    const state = AppState.currentState;
    if (state !== "active" && (this.away || state !== "inactive")) {
      // A path change while away leaves stale sockets; finish the grace period now.
      if (this.away && pathChanged) {
        this.endAbsence();
        this.closeAll("background");
      }
      return;
    }
    if (pathChanged) {
      // Fence in-flight secure-storage reads as well as obsolete transport callbacks.
      this.generation += 1;
      // Only this way round does the old network outlive the change; leaving Wi-Fi, it is gone.
      const follows =
        Platform.OS === "android" &&
        !previous.disconnected &&
        previous.type === "CELLULAR" &&
        snapshot.type === "WIFI";
      for (const connection of this.conns.values()) {
        if (follows && connection.networkMoved()) continue;
        if (this.active?.connection === connection) this.retireActive(true);
        if (this.conversation?.connection === connection) this.retireConversation();
        connection.networkChanged(!snapshot.disconnected);
      }
    } else if (snapshot.internet === "online" && previous.internet !== "online")
      for (const connection of this.conns.values()) connection.internetBack();
    if (!snapshot.disconnected) void this.connectAll();
  }

  private async connectAll(): Promise<void> {
    const deps = this.deps;
    if (!deps || AppState.currentState !== "active" || this.network.disconnected) return;
    const gen = this.generation;
    for (const [fp, conn] of this.conns) {
      const current = useComputersStore.getState().computers.find((c) => c.fp === fp);
      if (!current || current.removing || current.relayUrl !== conn.relayUrl) {
        if (this.conversation?.connection === conn) this.retireConversation();
        if (!current || current.removing) conversationCache.forgetComputer(fp);
        if (this.desired?.fp === fp && (!current || current.removing)) this.endView();
        else if (this.active?.connection === conn) this.retireActive(true);
        this.drop(fp, conn, "user");
        this.clearOtherViews(this.desired);
      }
    }
    for (const c of useComputersStore.getState().computers) {
      if (c.removing) continue;
      if (this.conns.has(c.fp)) continue;
      if (this.starting.has(c.fp)) {
        // Another connectAll is already handling this fp (mid-`loadPairSecret`); that call may
        // bail below without ever creating a connection if a background/foreground flap changed
        // the generation out from under it (R57). Flag a rerun -- it is only ever consumed once
        // *some* call's own lock below actually releases, never eagerly here: this path never
        // awaits, so eagerly retrying here would busy-loop against a lock that hasn't had a
        // chance to clear yet.
        this.rerun = true;
        continue;
      }
      this.starting.add(c.fp);
      try {
        let secret: Awaited<ReturnType<typeof loadPairSecret>>;
        try {
          secret = await loadPairSecret(c.fp);
        } catch {
          // Corrupt or temporarily unavailable secure storage is local to this
          // computer. Never interpret it as a legacy pair or strand other pairs.
          if (this.generation === gen && AppState.currentState === "active")
            this.keyRetries.missed(c.fp);
          continue;
        }
        // Never create a socket for a stale generation -- but the app may be active again by the
        // time this settles, so flag a rerun rather than stranding this computer until the next
        // AppState/store trigger (R57).
        if (this.generation !== gen || AppState.currentState !== "active") {
          this.rerun = true;
          continue;
        }
        this.keyRetries.forget(c.fp);
        if (!secret) continue;
        const current = useComputersStore.getState().computers.find((item) => item.fp === c.fp);
        if (current?.relayUrl !== c.relayUrl) {
          this.rerun = true;
          continue;
        }
        if (
          !useComputersStore
            .getState()
            .computers.some((current) => current.fp === c.fp && !current.removing)
        )
          continue;
        if (this.conns.has(c.fp)) continue;
        const conn = new ComputerConnection({
          computerFp: c.fp,
          relayUrl: c.relayUrl,
          identity: deps.identity,
          phoneFp: deps.phoneFp,
          phoneName: deps.phoneName,
          appVersion: deps.appVersion,
          kPair: secret.kPair,
          minProtocolVersion: secret.minProtocolVersion,
          directFactory: deps.directFactory,
          remoteStatic: secret.computerX25519Pub,
          commitFloor: () => upgradePairProtocolFloor(c.fp, secret.kPair),
          notificationNative: deps.notificationNative,
          pushToken: () => this.fetchToken(c.fp),
          onStatus: (status, extra) => this.onStatus(c.fp, conn, status, extra),
          onTransport: (transport) => {
            if (this.conns.get(c.fp) !== conn) return;
            useConnectionsStore.getState().patch(c.fp, () => ({ transport }));
            this.onTransportReady(conn, transport.ready);
          },
          onQuiet: (quiet) => {
            if (this.conns.get(c.fp) !== conn) return;
            useConnectionsStore.getState().patch(c.fp, () => ({ quiet }));
            if (!quiet) this.answeringAgain(conn);
          },
          pagesEnabled: this.deps?.pagesEnabled === true,
          onPageIcons: (icons) => {
            if (this.conns.get(c.fp) === conn)
              useConnectionsStore.getState().patch(c.fp, () => ({ pageIcons: icons }));
          },
          onInner: (m, envelopeBytes) => this.onInner(c.fp, conn, m, envelopeBytes),
          onMalformedConversation: (subscriptionId) => {
            const owner = this.conversation;
            if (
              owner?.connection === conn &&
              owner.subscriptionId === subscriptionId &&
              this.currentConversation(owner) &&
              useConnectionsStore.getState().read(c.fp).hello?.conversationEnabled === true
            ) {
              owner.view.malformed();
              this.publishConversation(owner);
            }
          },
        });
        this.conns.set(c.fp, conn);
        conn.connect();
      } finally {
        this.starting.delete(c.fp);
        // Self-healing (R57): a lock just released, which guarantees real async progress was
        // made (this path only runs after an `await`) -- if anything was flagged as missed while
        // this or another call was in flight, re-scan once. Loop-safe: clear before recursing so
        // a rerun that itself needs another rerun isn't silently swallowed by this call clearing
        // it afterwards.
        if (this.rerun && AppState.currentState === "active") {
          this.rerun = false;
          void this.connectAll();
        }
      }
    }
    if (this.generation !== gen) return;
    for (const [fp, conn] of this.conns) {
      if (!useComputersStore.getState().computers.some((c) => c.fp === fp && !c.removing)) {
        if (this.desired?.fp === fp) this.endView();
        conn.close("user");
        this.conns.delete(fp);
        this.clearOtherViews(this.desired);
      }
    }
  }

  private closeAll(reason: "background" | "user"): void {
    this.endAbsence();
    this.keyRetries.forgetAll();
    this.generation++;
    this.retireConversation();
    this.retireActive(reason === "background");
    for (const [fp, conn] of this.conns) this.drop(fp, conn, reason);
  }

  /** Closes a connection for good, and tells the owner if typing it never confirmed was lost. */
  private drop(fp: string, connection: ComputerConnection, reason: "background" | "user"): void {
    const lost = connection.pendingReqIds();
    connection.close(reason);
    this.conns.delete(fp);
    this.noteLostInputs(fp, lost);
  }

  /** The owner asks again for a computer whose saved keys couldn't be read: a fresh run of tries. */
  readKeysAgain(fp: string): void {
    // A press that lands late, once a try of its own got through, must not touch what came after.
    if (this.conns.has(fp) || useConnectionsStore.getState().read(fp).error !== "storage") return;
    // The error stays up until a try says otherwise: a key that is simply gone changes nothing.
    this.keyRetries.forget(fp);
    void this.connectAll();
  }

  /** Closes one computer's connection for `connectAll` to start again; the others stay. */
  private closeOne(fp: string, connection: ComputerConnection): void {
    if (this.conversation?.connection === connection) this.retireConversation();
    if (this.active?.connection === connection) {
      this.pauseTerminal();
      this.retireActive(true);
    }
    this.drop(fp, connection, "background");
  }

  /** Spec 12: any close with un-acked input raises the toast — not only a deliberate background. */
  private noteLostInputs(fp: string, lost: string[]): void {
    if (lost.length === 0) return;
    useConnectionsStore.getState().patch(fp, (c) => {
      const rest = { ...c.pendingInputs };
      let lostInput = false;
      for (const id of lost) {
        if (!Object.hasOwn(rest, id)) continue;
        delete rest[id];
        lostInput = true;
      }
      return lostInput ? { pendingInputs: rest, toast: LOST_INPUT_TOAST } : {};
    });
  }

  private onStatus(
    fp: string,
    conn: ComputerConnection,
    status: Status,
    extra?: StatusExtra,
  ): void {
    if (this.conns.get(fp) !== conn) return;
    const ended =
      extra?.error === "unpaired" ||
      extra?.error === "re-pair" ||
      extra?.error === "superseded" ||
      extra?.error === "rejected";
    if (ended) conversationCache.forgetComputer(fp);
    if (ended && this.desired?.fp === fp) this.endView();
    else if (status !== "online" && this.active?.connection === conn) this.pauseView();
    if (
      this.active?.connection === conn &&
      (status !== "online" || this.active.generation !== conn.handshakeGeneration)
    )
      this.retireActive(!ended);
    if (
      this.conversation?.connection === conn &&
      (status !== "online" || this.conversation.generation !== conn.handshakeGeneration)
    )
      this.retireConversation();
    useConnectionsStore.getState().patch(fp, () => ({
      status,
      agentOnline: extra?.agentOnline ?? status === "online",
      offlineReason: extra?.offlineReason,
      error: extra?.error,
      transport: extra?.transport,
    }));
    // Spec 12: any close with un-acked input raises the toast, not only a deliberate background.
    if (extra?.lostReqIds?.length) this.noteLostInputs(fp, extra.lostReqIds);
    if (status === "online") {
      this.reconcileView();
      this.reconcileConversation();
    }
  }

  /** A paused transport can resume on the same handshake without any status change. Chunks and
   *  deadline ticks skipped meanwhile leave the stream closed or behind; resubscribe it. */
  private onTransportReady(conn: ComputerConnection, ready: boolean): void {
    const was = this.transportReady.get(conn);
    this.transportReady.set(conn, ready);
    if (!ready) {
      if (this.active?.connection === conn) this.pauseView();
      else if (this.conversation?.connection === conn) this.retireConversation();
      return;
    }
    this.reconcileConversation();
    if (was !== false) return;
    const owner = this.active;
    if (owner?.connection !== conn || !this.current(owner)) {
      this.reconcileView();
      return;
    }
    if (!owner.stream) return;
    // One that can't be shown stays so, unless the other kind of output was asked for meanwhile.
    if (
      owner.raw === this.wantsRaw(owner.desired) &&
      (owner.stream.snapshot.error === "invalid-transfer" ||
        owner.stream.snapshot.error === "screen-too-large")
    ) {
      this.publishOwner(owner);
      return;
    }
    this.refreshView(false);
  }

  private onInner(
    fp: string,
    conn: ComputerConnection,
    m: InnerMessageLoose,
    envelopeBytes: number,
  ): void {
    if (this.conns.get(fp) !== conn) return;
    const store = useConnectionsStore.getState();
    if (m.type.startsWith("conversation.")) {
      const owner = this.conversation;
      if (
        owner?.connection === conn &&
        "subscriptionId" in m &&
        m.subscriptionId === owner.subscriptionId &&
        this.currentConversation(owner)
      ) {
        const allowed = store.read(fp).hello?.conversationEnabled === true;
        if (allowed || m.type !== "conversation.batch") owner.view.receive(m, envelopeBytes);
        if (!allowed && this.currentConversation(owner)) owner.view.disable();
        this.publishConversation(owner);
      }
      return;
    }
    if (m.type.startsWith("stream.")) {
      const owner = this.active;
      if (
        owner?.connection === conn &&
        owner.stream &&
        "subscriptionId" in m &&
        m.subscriptionId === owner.subscriptionId
      ) {
        if (!this.current(owner)) {
          owner.missed = true;
          return;
        }
        try {
          if (owner.missed) {
            owner.missed = false;
            if (!owner.desired.blocked) this.refreshView(false);
            return;
          }
          owner.stream.receive(m as StreamMessage, envelopeBytes);
        } finally {
          this.publishOwner(owner);
        }
      }
      return;
    }
    switch (m.type) {
      case "hello": {
        const priorVersion = store.read(fp).hello?.agentVersion;
        const versionChanged = priorVersion !== undefined && priorVersion !== m.agentVersion;
        this.helloGenerations.set(conn, conn.handshakeGeneration);
        // The list follows; one from before the reconnect says nothing about now.
        store.patch(fp, () => ({ hello: m, sessionsListed: undefined }));
        if (m.conversationEnabled !== true) {
          conversationCache.forgetComputer(fp);
          if (this.desired?.fp === fp) this.desired.carried = undefined;
        }
        this.reconcileConversation();
        useComputersStore.getState().update(fp, {
          name: m.computerName,
          accent: m.accent,
          lastSeenAt: new Date().toISOString(),
        });
        if (
          versionChanged &&
          this.desired?.fp === fp &&
          this.desired.blocked === "invalid-transfer"
        ) {
          this.desired.blocked = undefined;
          if (this.active?.connection === conn && this.current(this.active))
            this.refreshView(false);
          else this.reconcileView();
        }
        return;
      }
      case "sessions": {
        const prior =
          this.desired?.fp === fp
            ? store.read(fp).sessions.find((session) => session.id === this.desired?.sessionId)
            : undefined;
        this.sessionGenerations.set(conn, conn.handshakeGeneration);
        store.patch(fp, () => ({
          sessions: m.list,
          sessionsListed: true,
          sessionsComplete: m.complete ?? null,
        }));
        // Only a complete list shows a session left, so only it forgets that session's view.
        if (m.complete !== false) {
          useChosenModes.getState().pruneSessions(fp, m.list);
          useDrafts.getState().pruneSessions(fp, m.list);
          conversationCache.keepListed(
            fp,
            m.list.map((session) => session.id),
          );
        }
        onSessionsMessage(fp, m.list, this.deps?.titleStorage);
        const next =
          this.desired?.fp === fp
            ? m.list.find((session) => session.id === this.desired?.sessionId)
            : undefined;
        const replaced =
          next?.instance !== undefined &&
          this.desired?.instance !== undefined &&
          next.instance !== this.desired.instance;
        // A list that had to leave sessions out can't show that the focused one ended.
        if (this.desired?.fp === fp && ((m.complete !== false && !next) || replaced)) {
          this.endView("session");
        } else if (this.desired?.fp === fp) {
          if (next?.instance !== undefined) this.desired.instance = next.instance;
          if (this.desired.ended === "session" && conn.online) {
            this.desired.terminal = new RetainedTerminal(fp, this.desired.sessionId);
            this.desired.ended = undefined;
            this.desired.blocked = undefined;
          }
          if (
            this.desired.blocked === "screen-too-large" &&
            prior &&
            next &&
            (prior.cols !== next.cols || prior.rows !== next.rows)
          ) {
            this.desired.blocked = undefined;
            if (this.active) this.refreshView(false);
            else this.reconcileView();
          } else this.reconcileView();
        }
        this.reconcileConversation();
        return;
      }
      case "event": {
        const session = store.read(fp).sessions.find((s) => s.id === m.sessionId);
        // An agent's session is named by the agent and its project, as several can run at once
        // ("Claude · api"), others by project or title.
        const agent = session?.agent && agentName(session.agent.kind);
        const title = session
          ? agent
            ? [agent, session.project].filter(Boolean).join(" · ")
            : sessionTitle(session)
          : "Session";
        // Spec §6: if you are looking at it, it is not waiting for you.
        const onScreen =
          this.desired?.fp === fp && this.desired.sessionId === m.sessionId && this.foreground;
        store.patch(fp, (c) => ({
          events: {
            ...c.events,
            [m.sessionId]: [...(c.events[m.sessionId] ?? []).slice(-19), m],
          },
          ...(onScreen
            ? {}
            : { unread: { ...c.unread, [m.sessionId]: (c.unread[m.sessionId] ?? 0) + 1 } }),
        }));
        // Away, the relay's push says it.
        if (!onScreen && this.foreground)
          this.deps?.onForegroundEvent?.(fp, title, m.kind, m.sessionId);
        return;
      }
      case "ack":
        store.patch(fp, (c) => {
          const rest = { ...c.pendingInputs };
          delete rest[m.reqId];
          return { pendingInputs: rest };
        });
        return;
      default:
        return;
    }
  }
}

export const connectionManager = new Manager();
