import { homedir } from "node:os";
import { join } from "node:path";
import {
  CONVERSATION_LIMITS,
  type ConversationMessage,
  ConversationMessageSchema,
  MAX_PAIRINGS,
  randomBytes,
  toBase64Url,
} from "@shellbell/protocol";
import type { BackendRegistry } from "../backends/registry.js";
import type { ServiceViewLease } from "../service-view-coordinator.js";
import { AgentConversationStream } from "./agent-conversation-stream.js";
import { claudeFolders } from "./claude-dirs.js";
import type { ConversationReference } from "./reference.js";
import { createTranscriptIdentityProbe } from "./transcript-binding.js";
import type { TranscriptAgent, TranscriptFileOptions } from "./transcript-file.js";
import {
  type AgentActivity,
  type TranscriptFollower,
  TranscriptFollowers,
} from "./transcript-follower.js";
import { TranscriptLocator } from "./transcript-locator.js";

export interface ConversationLease {
  focus(sessionId: string): void;
  receive(message: ConversationMessage, envelopeBytes: number): void;
  close(): void;
}
interface Entry {
  focused: string | null;
  source: AgentConversationStream | null;
  current(): boolean;
  send(message: ConversationMessage): boolean;
  lane: ReturnType<ServiceViewLease["background"]>;
}
export interface ConversationCoordinatorOptions {
  backend: BackendRegistry;
  enabled(): boolean;
  roots?: TranscriptFileOptions["roots"];
  followers?: Pick<TranscriptFollowers, "create" | "close">;
  locator?: Pick<TranscriptLocator, "locate">;
  now?: () => number;
  newId?: () => string;
  /** Each agent version a followed transcript names; unused when `followers` is given. */
  onAgentVersion?: (agent: TranscriptAgent, version: string) => void;
  /**
   * `SessionInfo.chat.id` for the conversation a reader's rows were proved from: `idFor` adopts it
   * as the session's chat, `knownId` only reads the id the status already gives it.
   */
  chat?: {
    idFor(sessionId: string, reference: ConversationReference): string | undefined;
    knownId(sessionId: string, reference: ConversationReference): string | undefined;
  };
}

/** One shared reader pool/locator and fair work queue for all paired-phone routes. */
export class ConversationCoordinator {
  private readonly options: ConversationCoordinatorOptions;
  private readonly roots: TranscriptFileOptions["roots"];
  private readonly followers: Pick<TranscriptFollowers, "create" | "close">;
  private readonly locator: Pick<TranscriptLocator, "locate">;
  private readonly entries = new Set<Entry>();
  /** Each session's agent state, as its terminal last reported it, such as Herdr's. */
  private readonly agentStates = new Map<string, AgentActivity>();
  private readonly off: () => void;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private working: object | null = null;
  private closed = false;
  private readonly pairingKey = randomBytes(32);

  constructor(options: ConversationCoordinatorOptions) {
    this.options = { ...options };
    this.roots = options.roots ?? {
      claude: claudeFolders().projects,
      codex: [join(process.env.CODEX_HOME || join(homedir(), ".codex"), "sessions")],
      agy: [join(homedir(), ".gemini", "antigravity-cli", "conversations")],
      gemini: [join(process.env.GEMINI_CLI_HOME || homedir(), ".gemini", "tmp")],
    };
    this.followers =
      options.followers ?? new TranscriptFollowers({ onVersion: options.onAgentVersion });
    this.locator =
      options.locator ??
      new TranscriptLocator({
        roots: this.roots,
        enabled: () => !this.closed && this.options.enabled(),
      });
    this.off = options.backend.on((event) => {
      if (event.type === "agent-state") {
        if (event.state === "unknown") {
          this.agentStates.delete(event.sessionId);
          return;
        }
        // Idle and done are both idle, working and blocked both busy; only a change between
        // the two moves `since`, the wall-clock time the terminal reported it.
        const idle = event.state === "idle" || event.state === "done";
        const since = Number.isFinite(event.at) ? event.at : Date.now();
        if (this.agentStates.get(event.sessionId)?.idle !== idle)
          this.agentStates.set(event.sessionId, Object.freeze({ idle, since }));
        return;
      }
      if (event.type === "session-removed") this.agentStates.delete(event.sessionId);
      if (event.type === "conversation-settled") {
        for (const entry of this.entries) entry.source?.retry();
        return;
      }
      if (event.type !== "conversation-changed" && event.type !== "session-removed") return;
      for (const entry of this.entries) {
        if (entry.source?.sessionId !== event.sessionId) continue;
        if (event.type === "session-removed") entry.source.invalidate("ended");
        else entry.source.reprove();
      }
      this.schedule();
    });
  }

  /** The one locator every reader and the chat status share, with its one-scan admission. */
  get sharedLocator(): Pick<TranscriptLocator, "locate"> {
    return this.locator;
  }

  attach(route: {
    current(): boolean;
    send(message: ConversationMessage): boolean;
    background: ServiceViewLease["background"];
  }): ConversationLease {
    if (this.closed || this.entries.size >= MAX_PAIRINGS)
      return { focus() {}, receive() {}, close() {} };
    const entry: Entry = {
      focused: null,
      source: null,
      current: route.current,
      send: route.send,
      lane: route.background(
        () => (this.current(entry) ? (entry.source?.offer() ?? false) : false),
        // The phone subscribes only while it shows Chat: its chat then takes fair turns with
        // terminal output instead of waiting behind it.
        () => this.current(entry) && entry.source !== null,
      ),
    };
    this.entries.add(entry);
    return {
      focus: (sessionId) => {
        if (!this.current(entry) || entry.focused === sessionId) return;
        entry.focused = sessionId;
        entry.source?.close();
        entry.source = null;
      },
      receive: (message, envelopeBytes) => {
        if (!this.current(entry)) return;
        const parsed = ConversationMessageSchema.safeParse(message);
        if (
          !parsed.success ||
          !Number.isSafeInteger(envelopeBytes) ||
          envelopeBytes < 1 ||
          envelopeBytes > CONVERSATION_LIMITS.envelopeBytes
        )
          return;
        message = parsed.data;
        if (message.type === "conversation.subscribe") {
          if (entry.source?.subscriptionId === message.subscriptionId) return;
          entry.source?.close();
          entry.source = null;
          const sessionId = message.sessionId;
          // Conversation remains usable when the terminal renderer cannot subscribe.
          // This authenticated request owns the route's one focused conversation.
          entry.focused = sessionId;
          let source: AgentConversationStream;
          /** The reader of this subscription's current generation. */
          let follower: TranscriptFollower | null = null;
          const enabled = () =>
            this.current(entry) &&
            entry.source === source &&
            entry.focused === sessionId &&
            this.options.enabled();
          source = new AgentConversationStream({
            subscriptionId: message.subscriptionId,
            sessionId,
            pairingKey: this.pairingKey,
            now: () => this.now(),
            newId: () => this.options.newId?.() ?? toBase64Url(randomBytes(16)),
            enabled,
            follow: () => {
              follower = this.followers.create({
                enabled,
                roots: this.roots,
                // A job Claude Code moved to the background runs on while the pane's own state
                // says idle, so it is never judged by that state.
                agentState: () =>
                  follower?.reference?.background ? undefined : this.agentStates.get(sessionId),
                identity: createTranscriptIdentityProbe({
                  enabled,
                  locator: this.locator,
                  reference: (signal) =>
                    this.options.backend.conversationReference(sessionId, signal),
                }),
              });
              return follower;
            },
            // The reference the open file was proved from: every validation of the rows it
            // delivers names that same reference, or the generation ends.
            chat: {
              adopt: () => {
                const proved = follower?.reference;
                return proved ? this.options.chat?.idFor(sessionId, proved) : undefined;
              },
              known: () => {
                const proved = follower?.reference;
                return proved ? this.options.chat?.knownId(sessionId, proved) : undefined;
              },
            },
            send: (frame) => this.current(entry) && entry.source === source && entry.send(frame),
            wake: () => entry.lane.wake(),
            due: () => this.schedule(true),
          });
          entry.source = source;
          if (!this.options.enabled()) source.invalidate("disabled");
          entry.lane.wake();
        } else {
          entry.source?.receive(message, envelopeBytes);
          if (
            message.type === "conversation.cancel" &&
            entry.source?.subscriptionId === message.subscriptionId
          )
            entry.source = null;
        }
        this.schedule();
      },
      close: () => this.retire(entry),
    };
  }

  /** Another conversation now owns this session, found by a fresh proof outside any reader. */
  sessionChanged(sessionId: string): void {
    if (this.closed) return;
    for (const entry of this.entries)
      if (entry.source?.sessionId === sessionId) entry.source.invalidate("changed");
    this.schedule();
  }

  /** Called synchronously for every local opt-out path, including stale or unreadable config. */
  consentChanged(): void {
    if (this.closed) return;
    for (const entry of this.entries)
      if (entry.source) entry.source.invalidate(this.options.enabled() ? "changed" : "disabled");
    this.schedule();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.off();
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    for (const entry of this.entries) this.retire(entry);
    this.followers.close();
  }

  private now(): number {
    return this.options.now?.() ?? performance.now();
  }
  private current(entry: Entry): boolean {
    return !this.closed && this.entries.has(entry) && entry.current();
  }
  private retire(entry: Entry): void {
    if (!this.entries.delete(entry)) return;
    entry.source?.close();
    entry.source = null;
    entry.lane.close();
  }
  /** Work that is already due, such as a reader catching up, runs on the next turn. */
  private schedule(soon = false): void {
    if (this.closed || ![...this.entries].some((entry) => entry.source)) return;
    if (this.timer) {
      if (!soon) return;
      clearTimeout(this.timer);
    }
    this.timer = setTimeout(
      () => {
        this.timer = null;
        this.pump();
      },
      soon ? 0 : 200,
    );
    this.timer.unref?.();
  }
  private pump(): void {
    if (this.closed) return;
    for (const entry of this.entries) {
      if (!entry.current()) this.retire(entry);
      else entry.source?.tick();
    }
    if (!this.working) {
      const entry = [...this.entries].find((value) => value.source?.needsWork);
      if (entry?.source) {
        this.entries.delete(entry);
        this.entries.add(entry);
        const operation = {};
        this.working = operation;
        void entry.source.work().finally(() => {
          if (this.working === operation) this.working = null;
          this.schedule([...this.entries].some((value) => value.source?.needsWork));
        });
      }
    }
    this.schedule();
  }
}
