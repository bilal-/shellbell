import { timingSafeEqual } from "node:crypto";
import { realpathSync } from "node:fs";
import {
  ALIVE_ECHO_FEATURE,
  ALIVE_FEATURE,
  ALIVE_INTERVAL_MS,
  answerFits,
  asksForSecret,
  blockedPrompt,
  bytesForKey,
  CONVERSATION_FEATURE,
  type ConversationMessage,
  type CtrlMessage,
  dialogQuestion,
  fromBase64Url,
  type Identity,
  type InnerMessage,
  type InnerMessageOf,
  lineText,
  MAX_PAIRINGS,
  type NativeDirectFactory,
  NOTIFICATION_FEATURE,
  type PairRevocationV2,
  type PromptAnswer,
  PromptAnswerError,
  type PromptDialog,
  type PromptScreen,
  pairRevocationIdV2,
  promptDialog,
  promptEvidence,
  QUESTION_BYTES,
  QUESTION_ROWS,
  ROUTE_MOVE_FEATURE,
  type RoutableEnvelope,
  randomBytes,
  type SessionInfo,
  type TerminalSetup,
  toBase64Url,
  typeAnswer,
  verifyPairRevocationV2,
  WEB_FEATURE,
  type WebMessage,
} from "@shellbell/protocol";
import { AgyHookStates } from "./agy-hook-state.js";
import { BACKEND_ORDER, type BackendRegistry } from "./backends/registry.js";
import {
  type BackendEvent,
  BadWindow,
  NotShownOnComputer,
  type Screen,
  SessionGone,
  TerminalInputError,
  Unsupported,
} from "./backends/types.js";
import { ClaudeHookStates } from "./claude-hook-state.js";
import {
  type AgentConfig,
  AgentConfigSchema,
  agentHelperDir,
  inspectConfig,
  loadPairings,
  type Pairing,
  type Paths,
  savePairings,
} from "./config.js";
import { configRevision } from "./config-values.js";
import { QuestionWatch } from "./conversation/question-watch.js";
import { DialogWatch } from "./dialog-watch.js";
import { EventEngine } from "./events.js";
import { FileReads, ReadSlots } from "./file-read.js";
import { hostPlatform } from "./host-platform.js";
import { LOCAL_CONTROL_VERSION, type LocalRuntime, type LocalStatus } from "./local-status.js";
import { type Logger, safeErrorName } from "./log.js";
import { createGitContextReader } from "./notification-context.js";
import { NotificationDispatcher } from "./notification-dispatch.js";
import { NotificationState } from "./notification-state.js";
import { Notifier } from "./notifier.js";
import { isPairedRequest, PairedRequestLedger } from "./paired-requests.js";
import { type PairingCloseReason, PairingManager } from "./pairing.js";
import { claudeScreen } from "./question-screen.js";
import { ScreenAgentStates, type ScreenStateTrace } from "./screen-agent-states.js";
import { ScreenQuestions } from "./screen-questions.js";
import { V2PhoneLink } from "./v2-phone-link.js";
import { PageHost } from "./web/page-host.js";

type ConnectedPhoneLink = V2PhoneLink;

import { menuWaiting } from "./agent-busy.js";
import { chatNames } from "./conversation/chat-names.js";
import { ChatStatus } from "./conversation/chat-status.js";
import {
  ConversationCoordinator,
  type ConversationLease,
} from "./conversation/conversation-coordinator.js";
import type { TranscriptRoots } from "./conversation/transcript-file.js";
import {
  newerTranscriptVersions,
  reportTranscriptVersion,
} from "./conversation/transcript-formats.js";
import { RelayClient } from "./relay-client.js";
import { ServiceViewCoordinator, type ServiceViewLease } from "./service-view-coordinator.js";
import { fitSessionList, ProjectNames } from "./session-naming.js";
import { preservePairProtocolFloor } from "./state-schema.js";
import { CookieJars } from "./web/cookie-jar.js";
import { WebHost } from "./web/web-host.js";

/**
 * Whether a screen shows its agent waiting for an answer: a question, whole or not, or a menu
 * with its top cut off. Nothing is said of a screen that couldn't be read, or of one asking for
 * a password, where a menu left above is no question; the phone's own reading decides those.
 */
function questionWaiting(screen: PromptScreen | null): { waiting?: boolean } {
  if (screen === null || screen.lines.length === 0 || asksForSecret(screen)) return {};
  return { waiting: promptEvidence(blockedPrompt(screen)) !== null || menuWaiting(screen) };
}

/** A screen with a whole question on it, as text; none for any other, or one asking for a password. */
function questionScreen(screen: PromptScreen | null) {
  if (screen === null || promptDialog(screen) === null) return null;
  const rows = screen.lines.map(lineText);
  // Each row costs up to three bytes more in the message than its text.
  const bytes = rows.reduce((sum, row) => sum + Buffer.byteLength(row) + 3, 0);
  if (rows.length > QUESTION_ROWS || bytes > QUESTION_BYTES) return null;
  return { cursorY: screen.cursor.y, rows };
}

/** Minimum interval between `pairings.json` writes triggered purely by `lastSeenAt` churn. */
const LAST_SEEN_SAVE_THROTTLE_MS = 60_000;

export interface AgentOptions {
  /** Production supplies the account home; unit fixtures opt in with an isolated home. */
  pagesHome?: string;
  paths: Paths;
  config: AgentConfig;
  identity: Identity;
  fp: string;
  registry: BackendRegistry;
  log: Logger;
  confirm: (phoneFp: string, name: string) => Promise<boolean>;
  appVersion: string;
  serviceInstance?: string | null;
  relay?: RelayClient;
  directFactory?: NativeDirectFactory;
  relayUrlOverride?: string;
  /** "old exits with a message" when a newer agent process supersedes this one. */
  onSuperseded?: () => void;
  /** Where agents keep their conversations; the usual folders when absent. Tests only. */
  conversationRoots?: TranscriptRoots;
  /**
   * Where Shellbell's Claude Code hook writes each session's state (`claudeStateDir`). Absent:
   * agent states come from terminals alone.
   */
  claudeStateDir?: string;
  /**
   * Where Shellbell's Antigravity hook writes each conversation's state (`agyStateDir`). Absent:
   * Antigravity's work is read off its screen alone.
   */
  agyStateDir?: string;
  /** Fires whenever the pairing window closes (expiry, explicit close, a completed pairing, or
   * too many bad codes) -- lets a control-socket client watching `pair-open` learn the window is
   * gone instead of idling out its own timer. */
  onPairingClosed?: (reason: PairingCloseReason) => void;
}

/** The deadline in the text always matches the link's own timeout. */
export function helloOverdueWarning(timeoutMs: number): string {
  return `no conn.hello within ${timeoutMs / 1000}s; ignoring this link until one arrives`;
}

/** How often screen activity alone republishes the session list, for phones' activity times. */
const ACTIVITY_PUBLISH_MS = 60_000;
/** Shortest gap between session lists sent only because a terminal title changed. */
const TITLE_REFRESH_MS = 1_000;
/** Shortest gap between session lists sent only because a chat status changed. */
const CHAT_REFRESH_MS = 1_000;
/** Longest wait for the native proof that input from Chat still goes to its conversation. */
const CHAT_INPUT_PROOF_MS = 5_000;
/** Longest wait for the screen read that shows whether an agent without fresh state waits. */
const CHAT_INPUT_SCREEN_MS = 300;
/** Longest wait for the screen read that shows an answer's question is still on screen. */
const ANSWER_SCREEN_MS = 1_000;
/** How long the dialog watch waits for one screen read before keeping the terminal's state. */
const DIALOG_SCREEN_MS = 500;
/**
 * How long a read of an agent's screen for its state may take. Nothing waits on it, unlike the
 * dialog watch's read before a stop is passed on, so a terminal slow to answer, such as iTerm2
 * busy with other tabs, still gets read rather than leaving the agent's state unknown.
 */
const SCREEN_STATE_MS = 2000;
/** Sessions whose last screen-state read the debug log remembers. */
const SCREEN_TRACES = 256;
/** An answered question can't be answered again from a phone for this long. */
const ANSWERED_MS = 2_000;
export class Agent {
  readonly relay: RelayClient;
  private readonly views: ServiceViewCoordinator;
  private readonly conversations: ConversationCoordinator;
  /** Each agent session's chat status, published with the session list. */
  private readonly chat: ChatStatus;
  private chatDebounce: NodeJS.Timeout | null = null;
  private chatSentAt = 0;
  /** Every page cookie, in memory only, per phone and cookie host. */
  private readonly webJars = new CookieJars();
  private readonly pages?: PageHost;
  private pagesClosing?: Promise<void>;
  private readonly viewLeases = new Map<
    ConnectedPhoneLink,
    { generation: number; lease: ServiceViewLease; conversation?: ConversationLease; web?: WebHost }
  >();
  readonly events: EventEngine;
  /** Shows an agent as waiting when its screen shows a dialog its terminal reports as done. */
  private readonly dialogs: DialogWatch;
  /** Agent states read off the screen for terminals that report none (tmux, iTerm2). */
  private readonly screenStates: ScreenAgentStates;
  private readonly screenQuestions: ScreenQuestions;
  /** Tells the dialog watch when an agent's transcript says a question may be on screen. */
  private readonly questions: QuestionWatch;
  /** Claude Code's own word on its state, from its hooks, ahead of the terminal's screen reads. */
  private readonly claudeHooks: ClaudeHookStates | null;
  /** Antigravity's own word on whether it still works, from its hooks, for the dialog watch. */
  private readonly agyHooks: AgyHookStates | null;
  readonly notifier: Notifier;
  private readonly notificationState: NotificationState;
  private notificationRelayCapable = false;
  /** Whether the relay withheld TURN from this computer's phones at the last sign-in. */
  private relayWithheldTurn = false;
  readonly pairing: PairingManager;
  /** Keyed by relay connId: a stale socket can never be confused with the live one. */
  private links = new Map<string, ConnectedPhoneLink>();
  /** phoneFp -> connId of that phone's live socket; e2e envelopes only carry the fp. */
  private connByFp = new Map<string, string>();
  private pairings: Pairing[];
  private readonly pairRequests = new Map<string, PairedRequestLedger>();
  private sessions: SessionInfo[] = [];
  /** The last screen-state read logged per session, so the debug log says only what changed. */
  private readonly screenTraces = new Map<string, string>();
  /** Why the last screen read for a session's state failed, for that log. */
  private readonly screenFailures = new Map<string, string>();
  /** Each paired phone's file reads, bounded per phone across its links. */
  private readonly fileReads = new Map<string, FileReads>();
  /** The capture under way for each session whose question a phone asked to read. */
  private readonly questionCaptures = new Map<string, Promise<Screen | null>>();
  /** Every phone's file reads share these, so they can't take all of Node's file threads. */
  private readonly fileSlots = new ReadSlots();
  /** When screen activity last caused a session list, so activity times stay roughly current. */
  private activityPublished = 0;
  /** When phones on the direct route were last told this computer still answers. */
  private aliveSent = 0;
  /** Each listed session's state when last published, and since when it has held it. */
  private stateSeen = new Map<string, { state: SessionInfo["state"]; since?: number }>();
  private tick: NodeJS.Timeout | null = null;
  private sessionsDebounce: NodeJS.Timeout | null = null;
  private sessionsDueAt = 0;
  private sessionsRefreshedAt = 0;
  /** Refreshes overlap; a list older than the one already published must not replace it. */
  private sessionsRefreshes = 0;
  private sessionsPublished = 0;
  /** Last time each phone's `lastSeenAt` was actually persisted (ms epoch); throttles the
   * `savePairings` disk write in `attach()` so a phone stuck in a reconnect loop cannot rewrite
   * `pairings.json` on every attempt. */
  private readonly lastSeenSavedAt = new Map<string, number>();
  private readonly log: Logger;
  private readonly localProcess: LocalRuntime;
  /** Git repository names for local session folders; never delays a session list. */
  private readonly projects: ProjectNames;
  private stopped = false;
  private conversationsEnabled: boolean;
  /** Local owner consent only; a phone cannot change it. Collection must also prove its source. */
  get agentConversationsEnabled(): boolean {
    return !this.stopped && this.conversationsEnabled;
  }
  get configurationRevision(): string {
    return configRevision({ ...this.o.config, showAgentConversations: this.conversationsEnabled });
  }
  /** Apply only the saved consent field, under the config writer's guard. Never accepts a value. */
  applyConversationSetting(expectedRevision: string): string | null {
    if (this.stopped) throw new Error("Agent stopped");
    try {
      return inspectConfig(this.o.paths, (saved) => {
        // A persisted opt-out closes the gate even if an unrelated edit made this request stale.
        // Still reject the stale request: its caller must not mistake a newer opt-out for enable.
        if (saved.showAgentConversations === false) this.setConversationConsent(false);
        if (configRevision(saved) !== expectedRevision) return null;
        this.setConversationConsent(saved.showAgentConversations !== false);
        return this.configurationRevision;
      });
    } catch (error) {
      // Unreadable or busy config cannot confirm continuing consent. A later explicit
      // matching request can enable it again; never retry an uncertain request here.
      this.setConversationConsent(false);
      throw error;
    }
  }

  private setConversationConsent(enabled: boolean): void {
    const changed = this.conversationsEnabled !== enabled;
    this.conversationsEnabled = enabled;
    if (!enabled || changed) {
      this.conversations.consentChanged();
      this.chat.wake();
      this.questions.onEnabledChanged();
      this.broadcast(this.helloMessage());
      if (changed) this.scheduleChat();
    }
  }
  /** Last `hello.backends` fingerprint sent, so a backend appearing or dying re-announces itself. */
  private backendsKey: string | null = null;

  constructor(private readonly o: AgentOptions) {
    // Own a startup snapshot: caller changes must not change behavior or the applied digest.
    o = { ...o, config: Object.freeze(AgentConfigSchema.parse(o.config)) };
    this.o = o;
    this.conversationsEnabled = o.config.showAgentConversations !== false;
    if (o.pagesHome)
      this.pages = new PageHost({
        home: o.pagesHome,
        jars: this.webJars,
        changed: () => {
          for (const owned of this.viewLeases.values()) owned.web?.pagesChanged();
          if (!this.stopped) this.broadcast(this.helloMessage());
        },
      });
    this.log = o.log.child({ unit: "agent" });
    this.pairings = loadPairings(o.paths);
    // One bounded reader serves notification context and session names alike.
    const git = createGitContextReader();
    this.projects = new ProjectNames(git, () => {
      if (!this.stopped) this.scheduleSessions();
    });
    // A terminal's setup can change without any session changing, such as Connect iTerm2.
    o.registry.onSetupChanged(() => {
      if (!this.stopped) this.scheduleSessions();
    });
    this.localProcess = {
      pid: process.pid,
      agentVersion: o.appVersion,
      computerFp: o.fp,
      stateDir: realpathSync(o.paths.dir),
      serviceInstance: o.serviceInstance ?? null,
    };
    // `relayUrlOverride` (test-only) redirects where the agent's own socket connects, without
    // changing the relay URL the pairing QR advertises to phones -- PairingManager always uses
    // `o.config.relayUrl` below, since that is the address a real phone will actually dial.
    const socketUrl = o.relayUrlOverride ?? o.config.relayUrl;
    this.relay =
      o.relay ??
      new RelayClient({
        relayUrl: socketUrl,
        fp: o.fp,
        identity: o.identity,
        name: o.config.computerName,
        appVersion: o.appVersion,
        log: o.log,
        ...(o.config.turn === false && { turn: false }),
      });
    this.views = new ServiceViewCoordinator({
      backend: o.registry,
      log: o.log,
      now: () => Date.now(),
      newTransferId: () => toBase64Url(randomBytes(16)),
      onSessionGone: () => this.scheduleSessions(),
      onError: () => this.log.warn("terminal-view-delivery-failed"),
    });
    this.conversations = new ConversationCoordinator({
      backend: o.registry,
      ...(o.conversationRoots && { roots: o.conversationRoots }),
      enabled: () => this.agentConversationsEnabled,
      onAgentVersion: (agent, version) =>
        reportTranscriptVersion(agent, version, (message, fields) =>
          this.log.info(message, fields),
        ),
      chat: {
        idFor: (sessionId, reference) => this.chat.idFor(sessionId, reference),
        knownId: (sessionId, reference) => this.chat.knownId(sessionId, reference),
      },
    });
    this.chat = new ChatStatus({
      nameOf: chatNames(o.identity),
      enabled: () => this.agentConversationsEnabled,
      active: () => this.viewLeases.size > 0,
      viewed: (id) => [...this.viewLeases.values()].some((v) => v.lease.viewedSessionId === id),
      supported: (id) => o.registry.conversationSupported(id),
      reference: (id, signal) => o.registry.conversationReference(id, signal),
      locator: this.conversations.sharedLocator,
      changed: () => this.scheduleChat(),
      replaced: (id) => this.conversations.sessionChanged(id),
    });
    this.events = new EventEngine({
      notifyMinCommandMs: o.config.notifyMinCommandMs,
      idleQuietMs: o.config.idleQuietMs,
      idleMinActiveMs: o.config.idleMinActiveMs,
      readsAgentState: (id) => this.screenStates.tracks(id),
    });
    this.dialogs = new DialogWatch({
      read: (id) => this.screenWithin(id, DIALOG_SCREEN_MS),
      deliver: (e) =>
        this.safe("dialog-watch", () => {
          this.events.onBackendEvent(e);
          this.scheduleSessions();
        }),
      hookBusy: (id) => this.agyHooks?.busy(id) ?? null,
    });
    this.screenStates = new ScreenAgentStates({
      applies: (id) => {
        const name = o.registry.nameOf(id);
        return name === "tmux" || name === "iterm2";
      },
      read: (id) =>
        this.screenWithin(id, SCREEN_STATE_MS, (why) => this.screenFailures.set(id, why)),
      trace: (id, trace) => this.traceScreenState(id, trace),
      // As a terminal's own report, except to Antigravity's hooks, which keep their own say on a
      // pane whose terminal reports nothing: once they speak for its Antigravity, its screen
      // says nothing.
      deliver: (e) =>
        this.safe("screen-states", () => {
          if (this.claudeHooks) this.claudeHooks.onBackendState(e);
          else if (!(e.state === "unknown" && this.agyHooks?.speaks(e.sessionId)))
            this.agentState(e);
        }),
      defers: (id, agent) => agent === "agy" && !!this.agyHooks?.speaks(id),
      dialogShown: (id) => this.safe("screen-states", () => this.dialogs.onHookChanged(id)),
    });
    this.screenQuestions = new ScreenQuestions({
      applies: (id) => {
        const name = o.registry.nameOf(id);
        return name === "tmux" || name === "iterm2";
      },
      defers: (id) => this.claudeHooks?.hookState(id) != null,
      read: (id) => this.screenWithin(id, SCREEN_STATE_MS),
      deliver: (e) => this.safe("screen-questions", () => this.agentState(e)),
    });
    this.agyHooks = o.agyStateDir
      ? new AgyHookStates({
          dir: o.agyStateDir,
          sessions: () => this.sessions.map((s) => s.id),
          markers: (id) => o.registry.paneMarkers(id),
          reference: (id, signal) => o.registry.conversationReference(id, signal),
          changed: (id) => this.safe("agy-hooks", () => this.dialogs.onHookChanged(id)),
          // A pane Claude Code's hook speaks for now keeps its state when Antigravity's goes.
          // And the screen, once Antigravity's hooks fall silent on a pane it reads, or while it
          // speaks for another agent there.
          deliver: (e) =>
            this.safe("agy-hooks", () => {
              if (e.state === "unknown") {
                if (this.screenStates.speaks(e.sessionId)) return;
                this.screenStates.wake(e.sessionId);
                if (this.claudeHooks?.hookState(e.sessionId)) return;
              }
              this.agentState(e);
            }),
        })
      : null;
    this.claudeHooks = o.claudeStateDir
      ? new ClaudeHookStates({
          dir: o.claudeStateDir,
          sessions: () => this.sessions.map((s) => s.id),
          markers: (id) => o.registry.paneMarkers(id),
          reference: (id, signal) => o.registry.conversationReference(id, signal),
          dialogShown: async (id) => {
            const screen = await this.screenWithin(id, DIALOG_SCREEN_MS);
            return screen === null ? null : claudeScreen(screen);
          },
          // And the other way round.
          deliver: (e) =>
            this.safe("claude-hooks", () => {
              if (
                e.state === "unknown" &&
                (this.agyHooks?.busy(e.sessionId) != null ||
                  this.agyHooks?.speaks(e.sessionId) ||
                  this.screenStates.speaks(e.sessionId))
              )
                return;
              this.agentState(e);
              this.screenQuestions.onHookState(e.sessionId, e.state);
            }),
        })
      : null;
    this.questions = new QuestionWatch({
      enabled: () => this.agentConversationsEnabled,
      reference: (id, signal) => o.registry.conversationReference(id, signal),
      locator: this.conversations.sharedLocator,
      activity: (id) => this.safe("question-watch", () => this.dialogs.onTranscriptActivity(id)),
      question: (id, open) =>
        this.safe("question-watch", () => this.dialogs.onTranscriptQuestion(id, open)),
    });
    this.notificationState = new NotificationState(o.paths);
    // Counters are only usable with a pairing's key; rows for removed phones only hold capacity.
    this.notificationState.retain(new Set(this.pairings.map((p) => p.phoneFp)));
    const notifications = new NotificationDispatcher({
      state: this.notificationState,
      computerFp: o.fp,
      computerName: () => o.config.computerName,
      capable: () => this.notificationRelayCapable,
      pairings: () => this.pairings,
      facts: (id) => o.registry.notificationFacts(id),
      git,
    });
    this.notifier = new Notifier(
      (m) => this.relay.sendCtrl(m),
      o.log,
      Date.now,
      (r) => notifications.prepare(r),
    );
    this.pairing = new PairingManager({
      identity: o.identity,
      fp: o.fp,
      computerName: o.config.computerName,
      accent: o.config.accent,
      relayUrl: o.config.relayUrl,
      sendCtrl: (m) => this.relay.sendCtrl(m),
      savePairing: (p) => this.addPairing(p),
      relayOnline: () => this.relay.online,
      confirm: o.confirm,
      pairingCount: () => this.pairings.length,
      log: o.log,
      onClose: (reason) => this.o.onPairingClosed?.(reason),
    });
    this.relay.on("auth-ok", (m) => {
      this.notificationRelayCapable = m.features?.includes(NOTIFICATION_FEATURE) ?? false;
      this.safe("auth-ok", () => {
        // the relay advertises its minimum frame interval; the flush loop must
        // honour it.
        this.views.setIntervalMs(Math.max(125, m.minFrameMs));
        // A phone's peer keeps the TURN servers it was built with. Once the relay starts
        // withholding them, retire direct links that outlived the sign-in before, so the
        // phone rebuilds them without TURN.
        const withheld = m.turnOff === true;
        if (withheld && !this.relayWithheldTurn)
          for (const link of [...this.links.values()]) this.dropLinkFor(link.phoneFp);
        this.relayWithheldTurn = withheld;
        // C1/I1: the relay's own pairing-window row does not survive a fresh connection (first
        // run: this socket was never authenticated when `openPairing()` first sent it) or a
        // reconnect mid-window (the relay drops the row when the agent socket closes). Re-send it
        // every time we (re-)authenticate so the printed QR never silently goes stale.
        this.pairing.readvertise();
      });
    });
    this.relay.on("ctrl", (m) => this.safe("ctrl", () => this.onCtrl(m)));
    this.relay.on("e2e", (env) => this.safe("e2e", () => this.onE2E(env)));
    this.relay.on("down", () => {
      this.notificationRelayCapable = false;
      this.safe("down", () => {
        for (const link of [...this.links.values()]) {
          link.relayLost();
          if (link.activeRoute === "direct") continue;
          this.dropLinkFor(link.phoneFp);
        }
      });
    });
    // "Duplicate agent process: New wins; old exits with a message." The relay closed us
    // with 4005 (superseded by a newer agent) -- there is no reconnect coming (RelayClient itself
    // stops retrying), so shut everything down and let the CLI print the message
    // and exit. `down` above already tore down the phone links.
    this.relay.on("superseded", () => {
      this.safe("superseded", () => {
        this.log.warn("relay connection superseded by a newer agent instance; stopping");
        this.stop();
        this.o.onSuperseded?.();
      });
    });
    o.registry.on((e) => this.safe("backend-event", () => this.onBackendEvent(e)));
    this.events.on("event", (ev) => this.safe("events-event", () => this.broadcast(ev)));
    this.events.on("ring", (r) =>
      this.safe("events-ring", () => {
        this.notifier.ring(r);
      }),
    );
  }

  /**
   * Runs a fire-and-forget event handler (sync or async) so neither a synchronous throw nor a
   * rejected promise ever escapes uncaught -- a disk write failing mid-handler (e.g. `savePairings`
   * during `unpaired`) must be logged and leave the agent running, never crash the process or
   * surface as an unhandled rejection.
   */
  private safe(where: string, fn: () => void | Promise<void>): void {
    try {
      const result = fn();
      if (result && typeof result.then === "function") {
        result.catch((err: unknown) => this.logHandlerFailure(where, err));
      }
    } catch (err) {
      this.logHandlerFailure(where, err);
    }
  }

  private logHandlerFailure(where: string, err: unknown): void {
    this.log.error("handler failed", { where, error: safeErrorName(err) });
  }

  // ---- lifecycle ----

  start(): void {
    this.stopped = false;
    this.views.start();
    void this.pages?.start().catch(() => this.log.warn("page registrations could not be loaded"));
    this.relay.start();
    this.claudeHooks?.start();
    this.agyHooks?.start();
    this.tick = setInterval(() => {
      this.safe("tick", () => {
        this.events.tick();
        this.pairing.tick();
        this.sweepHandshakes();
        this.sendAlive();
      });
    }, 1000);
    this.safe("refresh-sessions", () => this.refreshSessions());
  }

  closePages(): Promise<void> {
    this.pagesClosing ??= this.pages?.close() ?? Promise.resolve();
    return this.pagesClosing;
  }

  stop(): void {
    this.stopped = true;
    this.conversations.close();
    this.chat.close();
    if (this.chatDebounce) clearTimeout(this.chatDebounce);
    this.chatDebounce = null;
    if (this.tick) clearInterval(this.tick);
    this.tick = null;
    if (this.sessionsDebounce) clearTimeout(this.sessionsDebounce);
    this.sessionsDebounce = null;
    this.pairing.closeWindow();
    for (const link of this.links.values()) {
      this.closeLease(link);
      link.close();
    }
    this.links.clear();
    this.connByFp.clear();
    this.views.stop();
    void this.closePages();
    this.pairRequests.clear();
    this.relay.stop();
    this.dialogs.stop();
    this.screenStates.stop();
    this.screenQuestions.stop();
    this.questions.stop();
    this.claudeHooks?.stop();
    this.agyHooks?.stop();
  }

  /**
   * a phone must send conn.hello within its link's deadline. We do not close the socket
   * (the relay owns it) — we log once and leave the link dormant until a hello actually arrives.
   */
  private sweepHandshakes(): void {
    const now = Date.now();
    for (const link of this.links.values()) {
      if (!link.helloOverdue(now)) continue;
      link.dormant = true;
      this.log.warn(helloOverdueWarning(link.helloTimeoutMs), {
        phone: link.phoneFp.slice(0, 8),
        conn: link.connId.slice(0, 6),
      });
    }
  }

  get relayOnline(): boolean {
    return this.relay.online;
  }
  get localStatus(): Pick<
    LocalStatus,
    "controlVersion" | "process" | "backends" | "terminalReady" | "newerAgents"
  > {
    const backends = this.o.registry.status();
    const newerAgents = newerTranscriptVersions();
    return {
      controlVersion: LOCAL_CONTROL_VERSION,
      process: this.localProcess,
      backends,
      terminalReady: backends.some((backend) => backend.connected),
      ...(newerAgents.length && { newerAgents }),
    };
  }
  /** Each supported terminal's setup state, for the Terminals settings and `doctor`. */
  terminalSetup(): TerminalSetup[] {
    return this.o.registry.terminalSetup();
  }

  /** Starts a connection the user asked for, such as Connect iTerm2. */
  connectTerminal(name: string): boolean {
    const started = this.o.registry.connectTerminal(name);
    if (started) this.o.registry.notifySetupChanged();
    return started;
  }

  get pairingList(): Pairing[] {
    return this.pairings;
  }
  get sessionList(): SessionInfo[] {
    return this.sessions;
  }
  get connectedPhones(): LocalStatus["connected"] {
    return [...this.links.values()].map((l) => ({
      phoneFp: l.phoneFp,
      name: l.name,
      viewed: this.viewLeases.get(l)?.lease.viewedSessionId ?? null,
      transport: l.transportDiagnostics,
    }));
  }

  /** Test seam: the live link for a phone fp, or undefined. */
  linkForPhone(phoneFp: string): ConnectedPhoneLink | undefined {
    const connId = this.connByFp.get(phoneFp);
    return connId ? this.links.get(connId) : undefined;
  }

  openPairing(): { qrText: string; expiresAt: number } {
    return this.pairing.openWindow();
  }
  closePairing(): void {
    this.pairing.closeWindow();
  }

  get pairingOpen(): boolean {
    this.pairing.tick();
    return this.pairing.isOpen;
  }

  unpair(fpOrName: string): boolean {
    if (!fpOrName) return false; // guard: `startsWith("")` would otherwise match the first pairing
    const matches = this.pairings.filter(
      (x) => x.phoneFp.startsWith(fpOrName) || x.name === fpOrName,
    );
    if (matches.length > 1)
      throw new Error("Ambiguous phone target; use a longer or complete fingerprint");
    const p = matches[0];
    return p ? this.removePairing(p) : false;
  }

  /** Removes one pairing only when its complete fingerprint matches. */
  unpairExact(phoneFp: string): boolean {
    const p = this.pairings.find((x) => x.phoneFp === phoneFp);
    return p ? this.removePairing(p) : false;
  }

  /** Called only after this exact pair has completed an authenticated v2 session. */
  raisePairProtocolFloor(phoneFp: string, expectedKPair: Uint8Array, preserve?: V2PhoneLink): void {
    const pairing = this.pairings.find((p) => p.phoneFp === phoneFp);
    const stored = loadPairings(this.o.paths).find((p) => p.phoneFp === phoneFp);
    if (!pairing || !stored || expectedKPair.length !== 32) {
      throw new Error("shellbell: pairing changed before protocol upgrade");
    }
    const actual = fromBase64Url(stored.kPair);
    if (
      actual.length !== 32 ||
      pairing.kPair !== stored.kPair ||
      pairing.ed25519Pub !== stored.ed25519Pub ||
      pairing.x25519Pub !== stored.x25519Pub ||
      !timingSafeEqual(Buffer.from(actual), Buffer.from(expectedKPair))
    ) {
      throw new Error("shellbell: pairing changed before protocol upgrade");
    }
    const next = this.pairings.map((p) =>
      p.phoneFp === phoneFp ? { ...p, minProtocolVersion: 2 as const } : p,
    );
    this.pairings = savePairings(this.o.paths, next);
    if (preserve !== this.linkForPhone(phoneFp)) this.dropLinkFor(phoneFp);
  }

  /** Saves replacement state before publishing revocation side effects. */
  private removePairing(p: Pairing): boolean {
    const next = this.pairings.filter((x) => x !== p);
    this.pairings = savePairings(this.o.paths, next);
    this.relay.sendCtrl({ type: "unpair", phoneFp: p.phoneFp });
    this.retirePhone(p.phoneFp);
    return true;
  }

  /**
   * Everything the computer keeps for a phone beyond its saved pairing. Call only once the
   * pairing list without it (or with its replacement keys) is saved, so a failed save keeps
   * the phone's counters and link. Per-phone state added later belongs here.
   */
  private retirePhone(phoneFp: string): void {
    this.webJars.dropPhone(phoneFp);
    this.notificationState.forget(phoneFp);
    this.pairRequests.delete(phoneFp);
    this.fileReads.delete(phoneFp);
    this.dropLinkFor(phoneFp);
    this.lastSeenSavedAt.delete(phoneFp);
  }

  private dropLinkFor(phoneFp: string): void {
    const connId = this.connByFp.get(phoneFp);
    if (connId === undefined) return;
    const link = this.links.get(connId);
    if (link) {
      this.closeLease(link);
      link.close();
    }
    this.links.delete(connId);
    this.connByFp.delete(phoneFp);
  }

  private addPairing(p: Pairing): void {
    const previous = this.pairings.find((x) => x.phoneFp === p.phoneFp);
    const next = preservePairProtocolFloor(previous, p);
    const replacements = [...this.pairings.filter((x) => x.phoneFp !== p.phoneFp), next];
    this.pairings = savePairings(this.o.paths, replacements);
    // Only once the pairing is saved: a failed save keeps the old pairing, so its
    // notification counters must survive too.
    if (
      previous?.kPair !== p.kPair ||
      previous?.ed25519Pub !== p.ed25519Pub ||
      previous?.x25519Pub !== p.x25519Pub
    )
      this.retirePhone(p.phoneFp);
    else this.notificationState.forget(p.phoneFp);
  }

  /** Local-only removal, for an `unpair` the relay has already applied. */
  private acceptsRelayUnpair(pairing: Pairing, proof?: PairRevocationV2): boolean {
    if (pairing.minProtocolVersion !== 2) return true;
    if (!proof) return false;
    try {
      return verifyPairRevocationV2(proof, {
        computerFp: this.o.fp,
        phoneFp: pairing.phoneFp,
        kPair: fromBase64Url(pairing.kPair),
        phoneEd25519Pub: fromBase64Url(pairing.ed25519Pub),
      });
    } catch {
      return false;
    }
  }

  private forgetPairing(phoneFp: string, proof?: PairRevocationV2): boolean {
    const pairing = this.pairings.find((p) => p.phoneFp === phoneFp);
    if (pairing && !this.acceptsRelayUnpair(pairing, proof)) {
      this.log.warn("ignored unsigned or invalid relay unpair for upgraded pairing", {
        phone: phoneFp.slice(0, 8),
      });
      return false;
    }
    const before = this.pairings.length;
    const remaining = this.pairings.filter((x) => x.phoneFp !== phoneFp);
    if (remaining.length !== before) this.pairings = savePairings(this.o.paths, remaining);
    this.retirePhone(phoneFp);
    return true;
  }

  // ---- relay ctrl ----

  private async onCtrl(m: CtrlMessage): Promise<void> {
    switch (m.type) {
      case "unpaired": {
        if (m.phoneFps.length) {
          const proofs = new Map(m.proofs?.map((proof) => [proof.phoneFp, proof]));
          const acknowledgements = (m.proofs ?? []).filter((proof) => {
            if (!m.phoneFps.includes(proof.phoneFp)) return false;
            const pairing = this.pairings.find((p) => p.phoneFp === proof.phoneFp);
            return !pairing || this.acceptsRelayUnpair(pairing, proof);
          });
          const removable = m.phoneFps.filter((fp) =>
            this.pairings.some(
              (p) => p.phoneFp === fp && this.acceptsRelayUnpair(p, proofs.get(fp)),
            ),
          );
          if (removable.length) {
            const remaining = this.pairings.filter((p) => !removable.includes(p.phoneFp));
            this.pairings = savePairings(this.o.paths, remaining);
            for (const fp of removable) this.retirePhone(fp);
            this.log.info("applied verified or legacy unpair tombstones", {
              count: removable.length,
            });
          }
          for (const proof of acknowledgements) {
            this.relay.sendCtrl({
              type: "revocation-ack",
              phoneFp: proof.phoneFp,
              pairId: proof.pairId,
            });
          }
        }
        // Sync acknowledges legacy tombstones; signed proofs require the pair-ID
        // acknowledgement above after local persistence succeeds.
        this.relay.sendCtrl({
          type: "pairings-sync",
          phones: this.pairings.slice(0, MAX_PAIRINGS).map((p) => ({
            phoneFp: p.phoneFp,
            ed25519Pub: fromBase64Url(p.ed25519Pub),
            name: p.name,
            pairId: pairRevocationIdV2(fromBase64Url(p.kPair)),
          })),
        });
        return;
      }
      case "phones":
        for (const p of m.connected) this.attach(p.phoneFp, p.connId, p.name);
        return;
      case "phone-connected":
        this.attach(m.phoneFp, m.connId, m.name);
        return;
      case "phone-disconnected": {
        // Remove by connId: a superseded socket's disconnect must not evict the live one.
        const link = [...this.links.values()].find((l) => l.relayConnId === m.connId);
        if (!link) return;
        link.relayLost();
        if (link.activeRoute === "direct") return;
        link.close();
        this.closeLease(link);
        this.links.delete(link.connId);
        if (this.connByFp.get(link.phoneFp) === link.connId) this.connByFp.delete(link.phoneFp);
        return;
      }
      case "pairing-request":
        await this.pairing.handleRequest(m);
        return;
      case "unpair":
        // The relay already removed its row before forwarding this; just drop our local state.
        // Do NOT call unpair(), which would echo a redundant `unpair` back to the relay.
        if (this.forgetPairing(m.phoneFp, m.proof) && m.proof) {
          this.relay.sendCtrl({
            type: "revocation-ack",
            phoneFp: m.phoneFp,
            pairId: m.proof.pairId,
          });
        }
        return;
      case "error":
        this.log.warn("relay error", {
          code: m.code === "too-many-pairings" ? m.code : "unknown",
        });
        return;
      default:
        return;
    }
  }

  private attach(phoneFp: string, connId: string, name: string): void {
    const pairing = this.pairings.find((p) => p.phoneFp === phoneFp);
    if (!pairing) {
      this.log.warn("relay announced an unknown phone; ignoring", { phone: phoneFp.slice(0, 8) });
      return;
    }
    const existing = this.linkForPhone(phoneFp);
    if (existing && !existing.broken) {
      existing.relayConnId = connId;
      return;
    }
    this.dropLinkFor(phoneFp);
    // Secure v2 only: an old phone's v1 handshake is never answered, so terminal data cannot
    // travel over the relay. A pairing without the v2 floor records it on its first v2 hello.
    const link = this.newV2Link(pairing, connId, name);
    this.links.set(connId, link);
    this.connByFp.set(phoneFp, connId);
    pairing.lastSeenAt = new Date().toISOString();
    // Minor: a phone stuck reconnecting would otherwise rewrite pairings.json on every attempt.
    // `lastSeenAt` is best-effort telemetry, not correctness-critical, so throttling its persist
    // is safe -- the in-memory value above is always fresh even when the write is skipped.
    const now = Date.now();
    const lastSaved = this.lastSeenSavedAt.get(phoneFp) ?? 0;
    if (now - lastSaved >= LAST_SEEN_SAVE_THROTTLE_MS) {
      this.lastSeenSavedAt.set(phoneFp, now);
      this.pairings = savePairings(this.o.paths, this.pairings);
    }
  }

  private newV2Link(pairing: Pairing, connId: string, name: string): V2PhoneLink {
    const key = fromBase64Url(pairing.kPair);
    let link: V2PhoneLink;
    link = new V2PhoneLink({
      phoneFp: pairing.phoneFp,
      connId,
      name,
      computerFp: this.o.fp,
      identity: this.o.identity,
      native: this.o.directFactory,
      iceServers: () => this.relay.iceServers(),
      turn: this.o.config.turn !== false,
      kPair: key,
      remoteStatic: fromBase64Url(pairing.x25519Pub),
      send: (env) => this.relay.sendBoundedEnvelope(env),
      commitFloor: async () => this.raisePairProtocolFloor(pairing.phoneFp, key, link),
      prepareReady: () => this.pairRequests.get(pairing.phoneFp)?.idle !== false,
      terminal: (source, msg, bytes, innerBytes) =>
        this.safe("v2-terminal", () => this.onInner(source, msg, bytes, innerBytes)),
      webUndecodable: (source, innerBytes) => {
        const owned = this.viewLeases.get(source);
        if (owned?.generation === source.handshakeGeneration) owned.web?.undecodable(innerBytes);
      },
      ready: (source) => this.onLinkReady(source),
      log: this.o.log,
    });
    return link;
  }

  private onLinkReady(link: ConnectedPhoneLink): void {
    this.closeLease(link);
    if (!this.ownsHandshake(link, link.handshakeGeneration)) return;
    this.installLease(link, link.handshakeGeneration);
    if (!this.ownsHandshake(link, link.handshakeGeneration)) return;
    link.send(this.helloMessage());
    if (this.ownsHandshake(link, link.handshakeGeneration)) link.send(this.phoneSessionList());
  }

  private helloMessage(backends = this.o.registry.connected()): InnerMessageOf<"hello"> {
    return {
      type: "hello",
      features: [
        NOTIFICATION_FEATURE,
        CONVERSATION_FEATURE,
        ALIVE_FEATURE,
        ALIVE_ECHO_FEATURE,
        // With TURN off a route may use only the addresses the phone announced at its start.
        ...(this.o.config.turn === false ? [] : [ROUTE_MOVE_FEATURE]),
        WEB_FEATURE,
      ],
      conversationEnabled: this.agentConversationsEnabled,
      agentVersion: this.o.appVersion,
      hostPlatform: hostPlatform(process.platform),
      backends: backends.filter((backend) =>
        BACKEND_ORDER.includes(backend.name as (typeof BACKEND_ORDER)[number]),
      ),
      launchableBackends: this.o.registry
        .launchable()
        .filter((name) => BACKEND_ORDER.includes(name as (typeof BACKEND_ORDER)[number])),
      ...(this.pages && { pages: [...this.pages.entries] }),
      backendCatalog: this.o.registry.catalog(),
      sessionLaunchTargets: this.o.registry.launchTargets(),
      sessionLaunchIssues: this.o.registry.launchIssues(),
      terminalSetup: this.o.registry.terminalSetup(),
      computerName: this.o.config.computerName,
      accent: this.o.config.accent,
    };
  }

  // ---- e2e ----

  private onE2E(env: RoutableEnvelope): void | Promise<void> {
    // Envelopes carry the phone's fp, so resolve the live connId through the side index.
    const connId = this.connByFp.get(env.from);
    const link = connId === undefined ? undefined : this.links.get(connId);
    return link?.handleEnvelope(env);
  }

  private closeLease(link: ConnectedPhoneLink): void {
    const owned = this.viewLeases.get(link);
    if (!owned) return;
    this.viewLeases.delete(link);
    owned.web?.close();
    owned.conversation?.close();
    owned.lease.close();
  }

  private installLease(link: ConnectedPhoneLink, generation: number): void {
    let lease: ServiceViewLease | null = null;
    const owns = () =>
      this.ownsHandshake(link, generation) && this.viewLeases.get(link)?.lease === lease;
    lease = this.views.attach(link.connId, {
      sendChunk: (message) => owns() && link.send(message),
      sendControl: (message) => owns() && link.send(message),
    });
    if (!this.ownsHandshake(link, generation)) {
      lease.close();
      return;
    }
    this.viewLeases.set(link, { generation, lease });
    const conversation = this.conversations.attach({
      current: owns,
      send: (message) => owns() && link.send(message),
      background: (sendOne, fair) => lease!.background(sendOne, fair),
    });
    const installed = this.viewLeases.get(link);
    if (installed?.lease === lease && owns()) {
      installed.conversation = conversation;
      installed.web = new WebHost({
        fault: () => {
          if (owns()) link.interruptDirect();
        },
        phoneFp: link.phoneFp,
        send: (message) => owns() && link.send(message),
        jars: this.webJars,
        pages: this.pages,
        log: this.log,
      });
    } else conversation.close();
    this.chat.wake();
  }

  private ownsHandshake(link: ConnectedPhoneLink, generation: number): boolean {
    return (
      this.links.get(link.connId) === link &&
      link.handshaken &&
      !link.broken &&
      link.handshakeGeneration === generation
    );
  }

  /** Reserve IDs before execution. Pair-scoped side effects survive link
   * replacement; view-bound work is retired with its owning handshake. */
  private async onInner(
    link: ConnectedPhoneLink,
    msg: InnerMessage,
    envelopeBytes: number,
    innerBytes = envelopeBytes,
  ): Promise<void> {
    const generation = link.handshakeGeneration;
    if (!this.ownsHandshake(link, generation)) return;
    if (msg.type.startsWith("web.")) {
      const owned = this.viewLeases.get(link);
      if (owned?.generation === generation) owned.web?.receive(msg as WebMessage, innerBytes);
      return;
    }
    if (msg.type === "file.read") {
      // Read-only and stateless: answered on the route that asked, never logged with its path.
      let reads = this.fileReads.get(link.phoneFp);
      if (!reads) {
        reads = new FileReads({
          slots: this.fileSlots,
          // Its keys, pairings and agent hook scripts: never shown on a phone.
          refused: [this.o.paths.dir, agentHelperDir(this.o.paths.dir)],
        });
        this.fileReads.set(link.phoneFp, reads);
      }
      const cwd = this.sessions.find((session) => session.id === msg.sessionId)?.cwd;
      const reply = await reads.read(msg, cwd);
      if (reply.type === "file.error" && reply.error === "failed")
        this.log.warn("file read failed", { error: reply.error });
      if (this.ownsHandshake(link, generation)) link.send(reply);
      return;
    }
    if (msg.type === "question.read") {
      const known = this.sessions.some((session) => session.id === msg.sessionId);
      const screen = known ? await this.questionScreen(msg.sessionId) : null;
      if (!this.ownsHandshake(link, generation)) return;
      link.send({
        type: "question.screen",
        reqId: msg.reqId,
        screen: questionScreen(screen),
        ...questionWaiting(screen),
      });
      return;
    }
    if (msg.type === "alive") {
      if (this.ownsHandshake(link, generation) && link.activeRoute === "direct")
        link.send({ type: "alive" });
      return;
    }
    if (msg.type.startsWith("conversation.")) {
      const owned = this.viewLeases.get(link);
      if (owned?.generation === generation)
        owned.conversation?.receive(msg as ConversationMessage, envelopeBytes);
      return;
    }
    if (msg.type === "notification.enroll") {
      if (
        this.notificationState.enroll(link.phoneFp, msg.generation, msg.features) &&
        this.ownsHandshake(link, generation)
      )
        link.send({ type: "notification.enrolled", generation: msg.generation });
      return;
    }
    if (
      msg.type === "stream.subscribe" ||
      msg.type === "stream.ack" ||
      msg.type === "stream.applied" ||
      msg.type === "stream.accepted" ||
      msg.type === "stream.status" ||
      msg.type === "stream.history.get" ||
      msg.type === "stream.cancel" ||
      msg.type === "stream.refresh" ||
      msg.type === "stream.chunk" ||
      msg.type === "stream.error"
    ) {
      const owned = this.viewLeases.get(link);
      if (owned?.generation === generation) {
        if (msg.type === "stream.subscribe") owned.conversation?.focus(msg.sessionId);
        owned.lease.receive(msg, envelopeBytes);
      }
      return;
    }
    if (!("reqId" in msg)) {
      await this.execute(link, msg, generation);
      return;
    }
    if (isPairedRequest(msg)) {
      let requests = this.pairRequests.get(link.phoneFp);
      if (!requests) {
        requests = new PairedRequestLedger();
        this.pairRequests.set(link.phoneFp, requests);
      }
      const ack = await requests.run(msg.reqId, async () => {
        const result = await this.execute(link, msg, generation);
        if (!result) throw new Error("paired request produced no outcome");
        return result;
      });
      // Only a caller on the current route receives the outcome; replacement
      // callers join the same operation even if its original handler has retired.
      if (this.ownsHandshake(link, generation)) link.send(ack);
    }
    // Every acknowledged request is paired; any other request, such as the old snapshot.get
    // and history.get, is ignored.
  }

  /** Runs one inner message's side effect and returns the ack to send, or null for no reply. */
  private async execute(
    link: ConnectedPhoneLink,
    msg: InnerMessage,
    generation: number,
  ): Promise<InnerMessageOf<"ack"> | null> {
    const reg = this.o.registry;
    const canInput = () => this.ownsHandshake(link, generation);
    const fromChat = (sessionId: string, expect: { chat: string } | undefined) =>
      expect && (() => this.checkChatInput(sessionId, expect.chat));
    const okAck = (
      reqId: string,
      extra: Pick<InnerMessageOf<"ack">, "sessionId" | "opened" | "openedIn"> = {},
    ): InnerMessageOf<"ack"> => ({
      type: "ack",
      reqId,
      ok: true,
      ...extra,
    });
    const errAck = (reqId: string, error: string): InnerMessageOf<"ack"> => ({
      type: "ack",
      reqId,
      ok: false,
      error,
    });
    try {
      switch (msg.type) {
        case "input.line":
          this.log.info("input", { kind: "line", len: msg.text.length });
          await reg.sendText(
            msg.sessionId,
            `${msg.text}\r`,
            canInput,
            fromChat(msg.sessionId, msg.expect),
          );
          return okAck(msg.reqId);
        case "input.text":
          this.log.info("input", { kind: "text", len: msg.text.length });
          await reg.sendText(msg.sessionId, msg.text, canInput);
          return okAck(msg.reqId);
        case "input.key":
          await reg.sendText(msg.sessionId, bytesForKey(msg.key), canInput);
          return okAck(msg.reqId);
        case "input.terminal":
          await reg.sendInput(
            msg.sessionId,
            msg.data,
            canInput,
            fromChat(msg.sessionId, msg.expect),
          );
          return okAck(msg.reqId);
        case "input.paste":
          await reg.paste(
            msg.sessionId,
            msg.text,
            msg.submit,
            canInput,
            fromChat(msg.sessionId, msg.expect),
          );
          return okAck(msg.reqId);
        case "input.answer": {
          this.log.info("input", { kind: "answer", answer: msg.answer.kind });
          // The dialog the check has just read, which the keys are worked out from.
          let start: PromptDialog | null = null;
          await reg.sendSteps(
            msg.sessionId,
            "text" in msg.answer ? (msg.answer.text ?? "") : "",
            async (send) => {
              let typed = false;
              try {
                await typeAnswer(start!, msg.answer, {
                  send: async (keys) => {
                    // Still the chat the phone answered, before every key.
                    if (!this.chat.holds(msg.sessionId, msg.expect.chat))
                      throw new TerminalInputError("conversation-changed");
                    typed = true;
                    await send(keys);
                  },
                  read: () => this.screenWithin(msg.sessionId, ANSWER_SCREEN_MS),
                  // Words typed as a message: a fresh native proof that the same agent still
                  // runs there, not the cached status, as a shell it quit to would run them.
                  agentStillThere: () => this.chatStillHeld(msg.sessionId, msg.expect.chat),
                });
              } catch (err) {
                this.log.warn("answer stopped", {
                  why: err instanceof PromptAnswerError ? err.message : safeErrorName(err),
                  typed,
                });
                // Keys already typed: what the agent made of them is unknown.
                if (typed) throw new TerminalInputError("delivery-unknown");
                if (err instanceof PromptAnswerError)
                  throw new TerminalInputError("prompt-changed");
                throw err;
              }
            },
            canInput,
            async () => {
              start = await this.checkAnswer(msg.sessionId, msg.expect, msg.answer);
            },
          );
          this.safe("claude-hooks", () => this.claudeHooks?.onAnswered(msg.sessionId));
          return okAck(msg.reqId);
        }
        case "input.mouse":
          await reg.clickMouse(msg.sessionId, msg, canInput);
          return okAck(msg.reqId);
        case "session.create": {
          const created = await reg.createSession(msg.in);
          // Debounced, not an immediate `refreshSessions()`: a real backend (iTerm2) already emits
          // `session-added` for this same creation, so an unconditional immediate refresh here would
          // broadcast `sessions` twice. `scheduleSessions()` coalesces with that event if it lands in
          // the same 100 ms window, and still fires exactly once if the backend never emits one.
          this.scheduleSessions();
          return okAck(msg.reqId, created);
        }
        case "session.focus": {
          const caps = reg.capabilitiesOf(msg.sessionId);
          // an unknown/gone session id is `session-gone`; `unsupported` is reserved for a
          // real session on a backend that just doesn't implement focus (e.g. tmux).
          if (caps === null) throw new SessionGone(msg.sessionId);
          if (!caps.focus) return errAck(msg.reqId, "unsupported");
          await reg.focus(msg.sessionId);
          return okAck(msg.reqId);
        }
        default:
          return null;
      }
    } catch (err) {
      // a mismatched windowId must reach the phone as error:"bad-window", not "failed".
      // A refused or undone phone creation carries fixed, human-readable text for the phone.
      const error =
        err instanceof NotShownOnComputer
          ? err.message
          : err instanceof SessionGone
            ? "session-gone"
            : err instanceof Unsupported
              ? "unsupported"
              : err instanceof BadWindow
                ? "bad-window"
                : err instanceof TerminalInputError
                  ? err.code
                  : "failed";
      // `error` is one of a fixed set of codes, so it can go in the message the log keeps.
      this.log.warn(`inner message failed: ${error}`, {
        type: msg.type,
        error,
        err: safeErrorName(err),
      });
      return "reqId" in msg ? errAck(msg.reqId, error) : null;
    }
  }

  /** A computer that sleeps stops this; the phone then says it isn't answering. */
  private sendAlive(now = Date.now()): void {
    if (now - this.aliveSent < ALIVE_INTERVAL_MS) return;
    this.aliveSent = now;
    for (const link of this.links.values())
      if (link.activeRoute === "direct") link.send({ type: "alive" });
  }

  private broadcast(msg: InnerMessage): void {
    for (const l of this.links.values()) l.send(msg);
  }

  // ---- backend ----

  private onBackendEvent(e: BackendEvent): void {
    // An agent's state reaches the engine through the dialog watch, which may read its screen
    // first; everything else goes straight there.
    if (e.type === "agent-state") {
      // Antigravity's hook keeps a stop it ended quietly, as a cancel, quiet when said again.
      const event = this.agyHooks?.onBackendState(e) ?? e;
      if (this.claudeHooks) this.claudeHooks.onBackendState(event);
      // A pane Antigravity's hook speaks for keeps its state through the terminal's `unknown`.
      else if (!(event.state === "unknown" && this.agyHooks?.speaks(event.sessionId)))
        this.agentState(event);
      this.screenQuestions.onTerminalState(event.sessionId, event.state);
      return;
    }
    this.events.onBackendEvent(e);
    // NB: the ScreenTracker subscribes to the registry itself and owns `markDirty` /
    // `sessionRemoved`. Do not mirror those calls here.
    switch (e.type) {
      case "screen-changed":
        this.screenStates.onScreenChanged(e.sessionId);
        this.screenQuestions.onScreenChanged(e.sessionId);
        this.dialogs.onScreenChanged(e.sessionId);
        this.claudeHooks?.onScreenChanged(e.sessionId);
        // Phones sort agents by their last activity; refresh it now and then, not per frame.
        if (Date.now() - this.activityPublished >= ACTIVITY_PUBLISH_MS) {
          this.activityPublished = Date.now();
          this.scheduleSessions();
        }
        return;
      case "conversation-changed":
        this.claudeHooks?.onConversationChanged(e.sessionId);
        this.agyHooks?.onConversationChanged(e.sessionId);
        this.chat.recheck(e.sessionId);
        this.questions.onConversationChanged(e.sessionId);
        return;
      case "conversation-settled":
        this.chat.settled();
        return;
      case "session-removed":
        this.chat.remove(e.sessionId);
        this.answered.delete(e.sessionId);
        // The notifier's rate-limit state and the event engine's per-session prompt state must not
        // leak forever once a session is gone (events.onBackendEvent already dropped its own state
        // above for "session-removed", but forget() is idempotent -- call it explicitly here too so
        // the contract holds even if that internal handling ever changes).
        this.notifier.forget(e.sessionId);
        this.events.forget(e.sessionId);
        this.dialogs.forget(e.sessionId);
        this.screenStates.forget(e.sessionId);
        this.screenQuestions.forget(e.sessionId);
        this.screenTraces.delete(e.sessionId);
        this.screenFailures.delete(e.sessionId);
        this.questions.forget(e.sessionId);
        this.claudeHooks?.forget(e.sessionId);
        this.agyHooks?.forget(e.sessionId);
        this.scheduleSessions();
        return;
      case "title-changed":
        // Coding agents animate a spinner in the title several times a second; phones get the
        // newest title at most once a second rather than a whole list per frame.
        this.scheduleSessions(TITLE_REFRESH_MS);
        return;
      case "layout-changed":
      case "session-added":
      case "focus-changed":
      // `SessionInfo.state` comes from `EventEngine.stateOf`; state and structural
      // events changed by `this.events.onBackendEvent(e)` need a fresh list on phones.
      case "command-start":
      case "command-end":
      case "prompt":
        this.scheduleSessions();
        return;
      default:
        return;
    }
  }

  /** An agent's state, once Claude Code's hooks had their say: on to the dialog watch. */
  private agentState(e: Extract<BackendEvent, { type: "agent-state" }>): void {
    this.dialogs.onAgentState(e);
    this.questions.onAgentState(e);
  }

  /** Refreshes the session list soon, and no sooner than `gapMs` after the last refresh. A
   * pending refresh that is due later is brought forward, never pushed back. */
  private scheduleSessions(gapMs = 0): void {
    const now = Date.now();
    const due = Math.max(now + 100, this.sessionsRefreshedAt + gapMs);
    if (this.sessionsDebounce && this.sessionsDueAt <= due) return;
    if (this.sessionsDebounce) clearTimeout(this.sessionsDebounce);
    this.sessionsDueAt = due;
    this.sessionsDebounce = setTimeout(() => {
      this.sessionsDebounce = null;
      this.sessionsRefreshedAt = Date.now();
      void this.refreshSessions();
    }, due - now);
  }

  /**
   * Input from Chat, inside the session's input queue: a fresh native proof that the session
   * still holds the conversation the phone shows, and that its agent isn't waiting for an answer.
   */
  private async checkChatInput(sessionId: string, chat: string): Promise<void> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), CHAT_INPUT_PROOF_MS);
    let checked: Awaited<ReturnType<ChatStatus["check"]>>;
    try {
      checked = await this.chat.check(sessionId, chat, controller.signal);
    } finally {
      clearTimeout(timer);
    }
    if (checked.result !== "ok") throw new TerminalInputError(checked.result);
    // Any evidence that the agent waits refuses: the fresh native state, a fresh screen showing a
    // prompt, or the state this computer already heard. Waiting events or lists alone may lag
    // behind a prompt, so they are never the only check.
    const waiting = () => {
      const known = this.events.stateOf(sessionId);
      const state =
        known === "unknown" ? this.sessions.find((s) => s.id === sessionId)?.state : known;
      return state === "blocked";
    };
    if (checked.waiting === true || waiting()) throw new TerminalInputError("waiting-for-you");
    if (checked.waiting === false) {
      // Herdr calls some dialogs done, and the dialog watch may not have read the screen yet:
      // a whole answerable dialog on screen refuses too. A numbered list alone does not.
      const screen = await this.screenWithin(sessionId, CHAT_INPUT_SCREEN_MS);
      if ((screen !== null && promptDialog(screen)) || waiting())
        throw new TerminalInputError("waiting-for-you");
    }
    if (checked.waiting === undefined) {
      // No fresh agent state from this terminal: read its screen once, briefly.
      const screen = await this.screenWithin(sessionId, CHAT_INPUT_SCREEN_MS);
      if (screen !== null && promptEvidence(blockedPrompt(screen)))
        throw new TerminalInputError("waiting-for-you");
      if (waiting()) throw new TerminalInputError("waiting-for-you");
      // No screen, no evidence: fail closed rather than let a Return pick a prompt's choice.
      if (screen === null) {
        this.log.warn("chat-input-screen-unread");
        throw new TerminalInputError("unchecked");
      }
      if (!this.chat.holds(sessionId, chat)) throw new TerminalInputError("conversation-changed");
    }
  }

  /** A fresh native proof that the session still holds `chat`'s agent; false when it can't say. */
  private async chatStillHeld(sessionId: string, chat: string): Promise<boolean> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), CHAT_INPUT_PROOF_MS);
    try {
      const checked = await this.chat.check(sessionId, chat, controller.signal);
      return checked.result === "ok";
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  /** Questions answered from a phone a moment ago, by session: the dialog and when. */
  private answered = new Map<string, { key: string; at: number }>();

  /**
   * An answer from Chat, inside the session's input queue, right before it is typed: the session
   * still holds the chat, and its screen shows the very dialog the phone answered, read fresh and
   * whole (the command or file being approved, not just "Yes"), with that choice on it. A dialog
   * answered a moment ago is refused, so a second tap or a second phone can't answer again.
   */
  private async checkAnswer(
    sessionId: string,
    expect: { chat: string; prompt: string },
    answer: PromptAnswer,
  ): Promise<PromptDialog> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), CHAT_INPUT_PROOF_MS);
    let checked: Awaited<ReturnType<ChatStatus["check"]>>;
    try {
      checked = await this.chat.check(sessionId, expect.chat, controller.signal);
    } finally {
      clearTimeout(timer);
    }
    if (checked.result !== "ok") throw new TerminalInputError(checked.result);
    // The backend's own waiting flag doesn't decide: Herdr reports some of Claude Code's
    // dialogs (a multi-select question) as done. The whole dialog, read fresh below and matched
    // word for word, is the proof the agent waits.
    // Read last, so nothing older than this screen decides.
    const screen = await this.screenWithin(sessionId, ANSWER_SCREEN_MS);
    if (screen === null) throw new TerminalInputError("unchecked");
    if (!this.chat.holds(sessionId, expect.chat))
      throw new TerminalInputError("conversation-changed");
    const dialog = promptDialog(screen);
    const now = Date.now();
    // Forget answers older than the window: they hold the dialog's words.
    for (const [id, entry] of this.answered)
      if (now - entry.at >= ANSWERED_MS) this.answered.delete(id);
    const recent = this.answered.get(sessionId);
    // Locked by the question, not the screen: moving the highlight or ticking a box while an
    // answer is typed doesn't make it a new question to answer again.
    const question = dialog ? dialogQuestion(dialog) : null;
    if (!dialog || dialog.key !== expect.prompt) {
      if (recent && recent.key !== question) this.answered.delete(sessionId);
      throw new TerminalInputError("prompt-changed");
    }
    if (recent?.key === question && now - recent.at < ANSWERED_MS)
      throw new TerminalInputError("prompt-changed");
    if (!answerFits(dialog, answer)) throw new TerminalInputError("prompt-changed");
    // Nothing awaits between here and typing the answer.
    this.answered.set(sessionId, { key: question!, at: now });
    // Forgotten when the window ends: it holds the dialog's words.
    setTimeout(() => {
      if (this.answered.get(sessionId)?.at === now) this.answered.delete(sessionId);
    }, ANSWERED_MS).unref();
    return dialog;
  }

  /** One screen read within `ms`, or null when it fails or takes longer, which `failed` hears. */
  /**
   * A session's screen for a phone that asks what its agent's question says. One capture of a
   * session at a time: a request that arrives while one is under way waits for that one, so a
   * phone that asks faster than a slow terminal answers can't pile captures up.
   */
  private async questionScreen(sessionId: string): Promise<Screen | null> {
    let capture = this.questionCaptures.get(sessionId);
    if (!capture) {
      const started = Promise.resolve()
        .then(() => this.o.registry.getScreen(sessionId))
        .catch(() => null)
        .finally(() => {
          if (this.questionCaptures.get(sessionId) === started)
            this.questionCaptures.delete(sessionId);
        });
      capture = started;
      this.questionCaptures.set(sessionId, started);
    }
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        capture,
        new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), ANSWER_SCREEN_MS);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  private async screenWithin(
    sessionId: string,
    ms: number,
    failed?: (why: "timeout" | "gone" | "error") => void,
  ): Promise<Screen | null> {
    let timer: NodeJS.Timeout | undefined;
    try {
      const screen = await Promise.race([
        this.o.registry.getScreen(sessionId),
        new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), ms);
        }),
      ]);
      if (screen === null) failed?.("timeout");
      return screen;
    } catch (err) {
      failed?.(err instanceof SessionGone ? "gone" : "error");
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * An info line for each read of an agent's screen whose outcome differs from the last one logged
   * for the session, and when reading starts or stops: what the screen showed and why, never its
   * text. A live run then says why an agent shows as it does.
   */
  private traceScreenState(sessionId: string, trace: ScreenStateTrace): void {
    const failure = trace.read === "failed" ? this.screenFailures.get(sessionId) : undefined;
    this.screenFailures.delete(sessionId);
    if (trace.step === "leave") this.screenTraces.delete(sessionId);
    const key = [trace.step, trace.read, failure, trace.verdict, trace.why, trace.shown].join("|");
    if (trace.step === "read") {
      if (this.screenTraces.get(sessionId) === key) return;
      this.screenTraces.delete(sessionId);
      // Bounded by the sessions shown; the oldest goes first should that ever be exceeded.
      if (this.screenTraces.size >= SCREEN_TRACES)
        this.screenTraces.delete(this.screenTraces.keys().next().value!);
      this.screenTraces.set(sessionId, key);
    }
    this.o.log.info("screen state", {
      session: sessionId.slice(0, 16),
      ...trace,
      ...(trace.cursorLead && {
        cursorLead: undefined,
        cursorLead0: trace.cursorLead[0],
        cursorLead1: trace.cursorLead[1],
        cursorRuns: trace.cursorLead[2],
      }),
      ...(failure && { failure }),
    });
  }

  /** The session list as phones get it, with each agent's chat status. */
  private phoneSessionList(): InnerMessageOf<"sessions"> {
    return fitSessionList(
      this.sessions.map((session) => {
        const chat = this.chat.status(session.id);
        return chat ? { ...session, chat } : session;
      }),
    );
  }

  private broadcastSessions(): void {
    if (this.chatDebounce) clearTimeout(this.chatDebounce);
    this.chatDebounce = null;
    this.chatSentAt = Date.now();
    this.broadcast(this.phoneSessionList());
  }

  /** A change to chat status alone resends the list at most once a second. */
  private scheduleChat(): void {
    if (this.stopped || this.chatDebounce) return;
    const wait = Math.max(0, this.chatSentAt + CHAT_REFRESH_MS - Date.now());
    this.chatDebounce = setTimeout(() => {
      this.chatDebounce = null;
      if (!this.stopped) this.broadcastSessions();
    }, wait);
  }

  /**
   * `hello.backends` lists the CONNECTED backends, and a change to that set must reach
   * every phone. Herdr makes the set genuinely dynamic (it appears when the user starts herdr and
   * disappears when the socket dies), so this runs on every debounced refresh.
   */
  private broadcastHelloIfBackendProfilesChanged(): void {
    const backends = this.o.registry.connected();
    const key = JSON.stringify([
      this.o.registry.catalog().map(({ capabilities, ...descriptor }) => ({
        ...descriptor,
        capabilities: Object.entries(capabilities).sort(([a], [b]) => a.localeCompare(b)),
      })),
      this.o.registry.launchTargets(),
      this.o.registry.launchIssues(),
      this.o.registry.terminalSetup(),
    ]);
    if (key === this.backendsKey) return;
    const first = this.backendsKey === null;
    this.backendsKey = key;
    if (first) return; // the per-phone `hello` sent at handshake already carries this set
    this.broadcast(this.helloMessage(backends));
  }

  private async refreshSessions(): Promise<void> {
    // M-2: this used to sit inside the `try` below, after `listSessions()`. `registry.listSessions`
    // already isolates every member's own failure (`registry.ts` `safeListSessions`), so this needs
    // the registry facade itself to throw -- unlikely, but if it ever does on exactly the refresh
    // where Herdr appeared or died, skipping the hello here silently defers it to "whenever
    // something else happens to schedule another refresh", which may be never. Running it in a
    // `finally` means a failing member can never suppress the one signal that actually matters.
    const refresh = ++this.sessionsRefreshes;
    try {
      const list = await this.o.registry.listSessions();
      if (refresh < this.sessionsPublished) return;
      this.sessionsPublished = refresh;
      // An agent that left its pane is unknown in this very list, not the next.
      this.screenStates.onSessions(list);
      this.screenQuestions.onSessions(list);
      // a backend can know a session's state before any event has been processed
      // (herdr's first snapshot reports `blocked` outright). The EventEngine is authoritative once
      // it has an opinion; `"unknown"` is not an opinion.
      const now = Date.now();
      const seen = new Map<string, { state: SessionInfo["state"]; since?: number }>();
      this.sessions = list.map((listed) => {
        const folder = this.o.registry.projectFolder(listed.id);
        const project = folder ? this.projects.lookup(folder) : undefined;
        const s = project ? { ...listed, project } : listed;
        const known = this.events.stateOf(s.id);
        const state = known === "unknown" ? s.state : known;
        // A state first seen has no known start; only a change the computer saw has a time.
        const { activeAt, stateSince, reportsAgentState } = this.events.activityOf(s.id);
        // The engine times every change it handles, even ones between two lists; otherwise a
        // state is timed when a list first shows it changed.
        const before = this.stateSeen.get(s.id);
        const shown =
          before === undefined ? undefined : before.state === state ? before.since : now;
        const since = stateSince ?? shown;
        seen.set(s.id, { state, ...(since !== undefined ? { since } : {}) });
        return {
          ...s,
          state,
          ...(s.agent && reportsAgentState ? { agent: { ...s.agent, reportsState: true } } : {}),
          ...(since !== undefined ? { stateSince: since } : {}),
          ...(activeAt !== undefined ? { activeAt } : {}),
        } satisfies SessionInfo;
      });
      this.stateSeen = seen;
      this.chat.update(this.sessions);
      this.broadcastSessions();
      // A hook can report on a pane before it is in the list; nothing else would tell them.
      this.claudeHooks?.settle();
      this.agyHooks?.settle();
    } catch (err) {
      // Retain only fixed error categories: messages and custom names may contain
      // session titles, command lines or credentials.
      this.log.warn("listSessions failed", { err: safeErrorName(err) });
    } finally {
      this.broadcastHelloIfBackendProfilesChanged();
    }
  }
}
