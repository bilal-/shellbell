import {
  ALIVE_ECHO_FEATURE,
  ALIVE_FEATURE,
  ALIVE_INTERVAL_MS,
  authMessage,
  type CtrlMessageLoose,
  type CtrlMessageOf,
  createPairRevocationV2,
  type DirectIceServer,
  type DirectRouteStats,
  decodeCbor,
  decodeRoutableEnvelope,
  type Envelope,
  encodeCbor,
  encodeEnvelope,
  encodeV2RelayEnvelope,
  type FileMessageOf,
  IceServerCache,
  type Identity,
  type InnerMessage,
  type InnerMessageLoose,
  type InnerMessageLooseOf,
  type InnerMessageOf,
  isWebChargedType,
  type NativeDirectFactory,
  NOTIFICATION_FEATURE,
  parseCtrlLoose,
  parseInnerLoose,
  ROUTE_MOVE_FEATURE,
  type RoutableEnvelope,
  randomBytes,
  relayWsUrl,
  StreamIdSchema,
  sign,
  toBase64Url,
  V2PairEndpoint,
  type V2TransportState,
  WEB_FEATURE,
  type WebMessage,
} from "@shellbell/protocol";
import { NotificationEnrollment } from "../notifications/enrollment";
import type { NativeNotifications } from "../notifications/native";
import { controlLocked, isControlMessage } from "../security/control-lock";
import type { ErrorKind, Status } from "../store/connections";
import { PageIcons } from "../web/page-icons";
import { WebSession } from "../web/web-session";

export type FileReply = FileMessageOf<"file.data"> | FileMessageOf<"file.error">;
type QuestionReply = InnerMessageOf<"question.screen">;
/** A read-only request and the replies that answer it. */
type ReadRequest = InnerMessageOf<"file.read"> | InnerMessageOf<"question.read">;
type ReadReply = FileReply | QuestionReply;

export class DeliveryUnknownError extends Error {
  constructor() {
    super("delivery unknown: the connection closed before an ack arrived");
    this.name = "DeliveryUnknownError";
  }
}

/** The phone itself refused the message, so none of it left: sending it again can't run it twice. */
export class NotSentError extends Error {
  constructor() {
    super("not sent: the connection did not take the message");
    this.name = "NotSentError";
  }
}

interface PendingRequest {
  promise: Promise<InnerMessageLooseOf<"ack">>;
  resolve: (a: InnerMessageLooseOf<"ack">) => void;
  reject: (e: Error) => void;
  /** Still being handed to the route, which can go down (`dropped`) while refusing it. */
  admitting: boolean;
  dropped?: boolean;
}

type WsLike = {
  binaryType: string;
  readyState: number;
  send(data: ArrayBuffer | Uint8Array | string): void;
  close(code?: number, reason?: string): void;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev: { code: number; reason: string }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
};

export interface StatusExtra {
  transport?: V2TransportState;
  agentOnline?: boolean;
  offlineReason?: "computer" | "relay" | "network";
  error?: ErrorKind;
  closeCode?: number;
  /** reqIds retired on connection loss or a freshly accepted agent key (spec 12 toast) */
  lostReqIds?: string[];
}

// Omit from each variant so provider, platform, and environment stay correlated.
type PushTokenFields<T> = T extends unknown ? Omit<T, "type" | "features"> : never;
export type PushTokenInfo = PushTokenFields<CtrlMessageOf<"push-token">>;

export interface ConnectionOptions {
  pagesEnabled?: boolean;
  onPageIcons?: (icons: Record<string, string>) => void;
  computerFp: string;
  relayUrl: string;
  identity: Identity;
  phoneFp: string;
  phoneName: string;
  appVersion: string;
  kPair: Uint8Array;
  /** Set once this pair has completed secure v2; unpairing then sends a signed proof. */
  minProtocolVersion?: 2;
  remoteStatic?: Uint8Array;
  commitFloor?: () => Promise<void>;
  directFactory?: NativeDirectFactory;
  pushToken?: () => Promise<PushTokenInfo | null>;
  notificationNative?: Pick<
    NativeNotifications,
    "notificationReadiness" | "installNotificationKey"
  >;
  onCtrl?: (m: CtrlMessageLoose) => void;
  /** Original received CBOR byte length, not a re-encoded or decrypted payload size. */
  onInner: (m: InnerMessageLoose, envelopeBytes: number) => void;
  /** Authenticated, owned Conversation control needs recovery even when its schema is invalid. */
  onMalformedConversation?: (subscriptionId: string) => void;
  onStatus: (s: Status, extra?: StatusExtra) => void;
  onTransport?: (state: V2TransportState) => void;
  /** Whether a computer that sends `alive` has gone quiet while the route still looks open. */
  onQuiet?: (quiet: boolean) => void;
  WebSocketImpl?: new (url: string) => WsLike;
  backoffMinMs?: number;
  backoffMaxMs?: number;
}

const LEASE_MS = 60_000;
const KEEPALIVE_MS = 30_000;
/** The relay answers a ping at once; without an answer in this long, its socket is dead. */
export const RELAY_ANSWER_MS = 12_000;
/** Three missed `alive` messages: the computer stopped answering, say because it slept. */
const QUIET_MS = 3 * ALIVE_INTERVAL_MS;
const DIRECT_RECOVERY_MS = QUIET_MS + ALIVE_INTERVAL_MS;
const QUIET_CHECK_MS = 1000;
/** After the app comes back, a computer that sends `alive` is heard within this or the route died. */
const RESUME_PROBE_MS = ALIVE_INTERVAL_MS + 1500;
/** As above for a computer that answers when asked, with time for a phone's radio to wake up. */
const RESUME_ECHO_MS = 3000;
/** The same on a move to another network, with the app in front and the radio awake. */
const MOVED_ECHO_MS = 1500;
/** The relay's own answer to a ping sent as the app comes back. */
const RESUME_RELAY_ANSWER_MS = 4000;
/** Dialling the relay and signing in take about a second; longer than this, the path is dead. */
/** A dial not answered within this long is taken for stuck once the internet is back. */
export const STUCK_DIAL_MS = 2000;
export const SIGN_IN_MS = 12_000;
/** Signed in this long, a drop is a fault of the moment: the first retry comes soon after it. */
export const STEADY_MS = 10_000;
/** Doublings of the wait after failed secure sessions: at most 8 s, as the relay itself answers. */
const BOOTSTRAP_BACKOFF_STEPS = 3;

/** Mirrors apps/agent/src/relay-client.ts: these mean the config will never work. */
const PERMANENT_AUTH_FAIL: Record<string, ErrorKind | undefined> = {
  "bad-sig": "rejected",
  "fp-mismatch": "rejected",
  "not-paired": "unpaired",
};

/** Close codes that must never be retried. */
const PERMANENT_CLOSE: Record<number, ErrorKind> = {
  4004: "unpaired",
  4005: "superseded",
  4400: "relay",
  4403: "relay",
};

/** Transient, but reconnecting fast is what caused them: keep the backoff where it is. */
const KEEP_BACKOFF_CLOSE = new Set([4413, 4429]);

export class ComputerConnection {
  private readonly pageIcons = new PageIcons({
    session: () => this.webSession(),
    changed: (icons) => this.o.onPageIcons?.(icons),
  });
  status: Status = "idle";
  private ws: WsLike | null = null;
  private endpoint: V2PairEndpoint | null = null;
  private relayAuthed = false;
  /** TURN servers from the current relay connection; STUN only until it issues some. */
  private ice = new IceServerCache();
  private relayTestPaused = false;
  private failNextDirect = false;
  private stopped = true;
  private networkPaused = false;
  private retryNotBefore = 0;
  private attempt = 0;
  /** Secure sessions that failed since the last good one: the relay answered, the computer didn't. */
  private bootstrapFailures = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private signInTimer: ReturnType<typeof setTimeout> | null = null;
  private signedInAt = 0;
  private keepalive: ReturnType<typeof setInterval> | null = null;
  private answerTimer: ReturnType<typeof setTimeout> | null = null;
  private generation = 0;
  private minFrameMs = 125;
  private readonly pending = new Map<string, PendingRequest>();

  /** Read-only requests by id; a route change fails them like any request. */
  private readonly reads = new Map<
    string,
    { resolve: (reply: ReadReply) => void; reject: (e: Error) => void }
  >();

  private readonly notificationEnrollment: NotificationEnrollment;
  private notificationRelayCapable = false;
  private notificationHelloGeneration = -1;
  /** Whether this session's computer said it sends `alive`; older ones never do. */
  private sendsAlive = false;
  private echoesAlive = false;
  private followsMoves = false;
  private heardAt = 0;
  /** While away: when the computer was last heard from, and the longest silence before that. */
  private awayHeard = { at: 0, silentMs: 0 };
  /** When the relay last said anything on the present socket, or that socket was dialled. */
  private relayHeardAt = 0;
  /** Whether the relay has said anything on the present socket. */
  private relayHeard = false;
  /** The socket dialled in place of a stuck one when the internet came back, if any. */
  private recoveryDial: WsLike | null = null;
  private quietCheckedAt = 0;
  private quietWatch: ReturnType<typeof setInterval> | null = null;
  private quiet = false;
  /** The app is in the background: the route stays, but this phone needs its pushes. */
  private away = false;
  /** Set when the app came back: silence past this means the kept route is dead. */
  private probeBy: number | null = null;
  private web: WebSession | null = null;

  constructor(private readonly o: ConnectionOptions) {
    this.notificationEnrollment = new NotificationEnrollment({
      computerFp: o.computerFp,
      phoneFp: o.phoneFp,
      kPair: o.kPair,
      native: o.notificationNative,
    });
  }
  get relayUrl(): string {
    return this.o.relayUrl;
  }

  get activeRoute(): "relay" | "direct" | null {
    return this.endpoint?.activeRoute ?? (this.online ? "relay" : null);
  }

  /** The direct route's path and round trip, read from WebRTC; null off the direct route. */
  routeStats(): Promise<DirectRouteStats | null> {
    return this.endpoint?.routeStats() ?? Promise.resolve(null);
  }

  get transportDiagnostics() {
    return (
      this.endpoint?.diagnostics ?? {
        route: this.activeRoute,
        ready: this.online,
        relaySent: 0,
        relayReceived: 0,
        directSent: 0,
        directReceived: 0,
        directSetupMs: null,
      }
    );
  }

  get transportState(): V2TransportState {
    return (
      this.endpoint?.state ?? {
        route: this.activeRoute,
        ready: this.online,
        phase: "none",
        retryPending: false,
        lastFailure: null,
      }
    );
  }

  testTransport(
    action: "interrupt-direct" | "fail-next-direct" | "pause-relay" | "resume-relay",
  ): void {
    if (process.env.EXPO_PUBLIC_SHELLBELL_DIRECT !== "1") return;
    else if (action === "interrupt-direct") this.endpoint?.interruptDirect();
    else if (action === "fail-next-direct") this.failNextDirect = true;
    else if (action === "pause-relay") {
      this.relayTestPaused = true;
      this.ws?.close(4000, "owner relay interruption test");
    } else {
      this.relayTestPaused = false;
      if (!this.ws && !this.stopped) this.open();
    }
  }

  get online(): boolean {
    return this.status === "online" && (!this.endpoint || this.endpoint.ready);
  }

  get handshakeGeneration(): number {
    return this.generation;
  }

  /** The relay's advertised minimum frame interval; surfaced for Plan 06 perf work. */
  get frameIntervalMs(): number {
    return this.minFrameMs;
  }

  newReqId(): string {
    return toBase64Url(randomBytes(8));
  }

  pendingReqIds(): string[] {
    return [...this.pending].filter(([, p]) => !p.admitting).map(([id]) => id);
  }

  connect(): void {
    // Mirrors relay-client.ts's `start()`: a no-op while a socket already exists / is dialling.
    if (!this.stopped) return;
    this.stopped = false;
    this.attempt = this.bootstrapFailures = 0;
    this.open();
  }

  /** Retire the old path and key epoch; delivery-unknown requests are never replayed. */
  networkChanged(available: boolean): void {
    if (this.stopped || this.status === "error") return;
    this.networkPaused = !available;
    const lostReqIds = this.pendingReqIds();
    this.clearTimers();
    const socket = this.ws;
    this.ws = null;
    this.relayAuthed = false;
    this.endpoint?.close();
    this.endpoint = null;
    this.failPending();
    this.resetSession();
    socket?.close(1000, "network changed");
    this.setStatus("offline", { offlineReason: "network", lostReqIds });
    if (available) {
      if (Date.now() >= this.retryNotBefore) this.attempt = this.bootstrapFailures = 0;
      this.open();
    }
  }

  /**
   * The phone came back to Wi-Fi with the direct route up. Mobile data stays for a while, and
   * WebRTC moves the route across before it goes. So keep it and check that it answers, with a
   * relay connection on the new network ready to recover it. False when there is no such route
   * to keep.
   */
  networkMoved(): boolean {
    if (this.stopped || this.networkPaused || this.status !== "online") return false;
    if (this.activeRoute !== "direct" || !this.echoesAlive || !this.followsMoves) return false;
    if (!this.send({ type: "alive" })) return false;
    this.probeBy = Date.now() + MOVED_ECHO_MS;
    this.clearTimers();
    const socket = this.ws;
    this.ws = null;
    this.relayAuthed = false;
    this.endpoint?.relayLost();
    socket?.close(1000, "network changed");
    if (Date.now() >= this.retryNotBefore) this.attempt = this.bootstrapFailures = 0;
    this.open();
    return true;
  }

  /** The internet is back on the same network: the waits its absence built up no longer apply. */
  internetBack(): void {
    if (this.stopped || Date.now() < this.retryNotBefore) return;
    this.attempt = this.bootstrapFailures = 0;
    const socket = this.ws;
    if (socket) {
      // Dialled while the internet was away and not heard from since: on that dead path it
      // would sit out the rest of the sign-in wait. One just dialled is left to finish.
      // One dial in place of a stuck one, and that one is left its whole time to sign in:
      // a signal that comes and goes would otherwise cut off every dial to a slow relay.
      if (this.relayHeard || socket === this.recoveryDial) return;
      if (Date.now() - this.relayHeardAt < STUCK_DIAL_MS) return;
      this.ws = null;
      socket.close(4000, "internet back");
      this.open();
      this.recoveryDial = this.ws;
      return;
    }
    if (!this.reconnectTimer) return;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.open();
  }

  /** Away, or back but not yet heard from: what is known may be from before. */
  get confirming(): boolean {
    return this.away || this.probeBy !== null;
  }

  /**
   * The app left the screen or came back, with the connection kept. Away, the phone gives up its
   * relay lease at once so pushes reach it; back, it checks that the kept route still answers.
   */
  setAway(away: boolean): void {
    if (this.away === away) return;
    this.away = away;
    if (away) this.awayHeard = { at: Date.now(), silentMs: 0 };
    this.probeBy = null;
    if (away) {
      if (this.relayAuthed) this.sendLease();
      return;
    }
    // Recovering a lost direct route needs the relay, so find out about both at once.
    if (this.relayAuthed) this.pingRelay(RESUME_RELAY_ANSWER_MS);
    if (this.status !== "online") return;
    const asked = this.echoesAlive && this.send({ type: "alive" });
    this.probeBy = Date.now() + (asked ? RESUME_ECHO_MS : RESUME_PROBE_MS);
  }

  /**
   * The longest the computer went unheard since the app left the screen, or null when that can't
   * tell. Android stops timers for an app in the background but can still deliver messages, so
   * this, not the timers, shows whether it lived. iOS runs the app for up to a second before it
   * says it is active, long enough to be recovering already: then the relay's last word counts.
   */
  get silentWhileAway(): number | null {
    if (!this.away) return null;
    if (this.status !== "online") {
      if (!this.ws) return null;
      const silent = Date.now() - this.relayHeardAt;
      // Dialled before the app was suspended again and never answered: that socket is dead.
      return this.relayHeard || silent < RESUME_RELAY_ANSWER_MS ? silent : Number.POSITIVE_INFINITY;
    }
    if (!this.sendsAlive) return null;
    return Math.max(this.awayHeard.silentMs, Date.now() - this.awayHeard.at);
  }

  /** Stopped for good, as when unpaired: starting over would only lose the reason. */
  get failed(): boolean {
    return this.status === "error";
  }

  close(reason: "background" | "user" = "user"): void {
    this.away = false;
    this.probeBy = null;
    this.pageIcons.clear();
    this.stopped = true;
    this.clearTimers();
    if (this.ws) {
      // Spec 10.4/11.3: the relay must treat this phone as push-eligible immediately.
      if (reason === "background" && this.ws.readyState === 1) {
        this.sendCtrl({ type: "lease", ttlMs: 0 });
      }
      // Close regardless of readyState (including CONNECTING) so a still-dialling socket never
      // lingers; the socket-identity guard below stops its late onopen/onclose from acting on us.
      this.ws.close(1000, reason);
    }
    this.ws = null;
    this.endpoint?.close();
    this.endpoint = null;
    this.failPending();
    this.resetSession();
    this.setStatus("idle");
  }

  /** Local send admission only; remote delivery still requires an acknowledgement. */
  send(msg: InnerMessageLoose): boolean {
    if (controlLocked() && isControlMessage(msg)) return false;
    // Input sent to a computer that stopped answering would run whenever it wakes, unseen.
    if (this.quiet && isControlMessage(msg)) return false;
    // Secure v2 only: terminal messages travel on the direct route, never the relay.
    return this.status === "online" && this.endpoint?.sendTerminal(encodeCbor(msg)) === true;
  }

  /**
   * Page streams to this computer on the current direct route. A new session starts after the
   * previous one ended (route change, App Lock, a refused send); null while offline.
   */
  webSession(): WebSession | null {
    if (this.status !== "online" || this.activeRoute !== "direct") return null;
    if (this.web && !this.web.closed) return this.web;
    const session = new WebSession({
      admit: () => !controlLocked() && !this.quiet,
      failed: () => this.endpoint?.interruptDirect(),
      send: (message) => {
        if ((controlLocked() || this.quiet) && isControlMessage(message)) return "refused";
        return this.send(message);
      },
      closed: () => {
        if (this.web === session) this.web = null;
      },
    });
    this.web = session;
    return session;
  }

  private closeWeb(): void {
    this.pageIcons.pause();
    const web = this.web;
    this.web = null;
    web?.close();
  }

  /** Admit only work owned by the current accepted handshake. */
  sendForHandshake(generation: number, message: InnerMessage): boolean {
    return generation === this.generation && this.send(message);
  }

  request(msg: InnerMessageLoose & { reqId: string }): Promise<InnerMessageLooseOf<"ack">> {
    const reqId = msg.reqId;
    const existing = this.pending.get(reqId);
    if (existing) return existing.promise;
    let resolve!: (ack: InnerMessageLooseOf<"ack">) => void;
    let reject!: (error: Error) => void;
    const promise = new Promise<InnerMessageLooseOf<"ack">>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    const record: PendingRequest = { promise, resolve, reject, admitting: true };
    this.pending.set(reqId, record);
    let admitted = false;
    try {
      admitted = this.send(msg);
    } catch {
      // Encoding failed before anything was handed to the route.
    }
    record.admitting = false;
    if (!admitted) {
      if (this.pending.get(reqId) === record) this.pending.delete(reqId);
      reject(new NotSentError());
    } else if (record.dropped) reject(new DeliveryUnknownError());
    return promise;
  }

  /**
   * One piece of a file on the computer, for the viewer. Rejects when it can't be asked, when
   * the route changes, or after `timeoutMs` without an answer.
   */
  readFile(
    request: Omit<FileMessageOf<"file.read">, "type" | "reqId">,
    timeoutMs = 20_000,
  ): Promise<FileReply> {
    return this.read<FileReply>(
      { type: "file.read", reqId: this.newReqId(), ...request },
      timeoutMs,
    );
  }

  /** The screen of an agent that waits, as the computer reads it. Rejects like `readFile`. */
  readQuestion(sessionId: string, timeoutMs = 3000): Promise<QuestionReply> {
    return this.read<QuestionReply>(
      { type: "question.read", reqId: this.newReqId(), sessionId },
      timeoutMs,
    );
  }

  private read<T extends ReadReply>(request: ReadRequest, timeoutMs: number): Promise<T> {
    const { reqId } = request;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.reads.delete(reqId)) reject(new DeliveryUnknownError());
      }, timeoutMs);
      const settle =
        <T>(done: (value: T) => void) =>
        (value: T) => {
          clearTimeout(timer);
          done(value);
        };
      this.reads.set(reqId, {
        resolve: settle(resolve as (reply: ReadReply) => void),
        reject: settle(reject),
      });
      let admitted = false;
      try {
        admitted = this.send(request);
      } catch {
        // The same as not admitted.
      }
      if (!admitted && this.reads.delete(reqId)) {
        clearTimeout(timer);
        reject(new DeliveryUnknownError());
      }
    });
  }

  /** Best-effort: tells the relay/agent this phone is unpairing itself (spec 10.8 / review R60).
   *  A no-op wire-wise if the socket isn't open -- the caller wipes local state regardless. */
  unpairSelf(): void {
    // Always signed: the computer may have recorded the secure-v2 floor even when this phone
    // has not (its handshake confirmation was lost), and then refuses an unsigned unpair.
    const proof = createPairRevocationV2({
      computerFp: this.o.computerFp,
      phoneFp: this.o.phoneFp,
      kPair: this.o.kPair,
      phoneEd25519Priv: this.o.identity.ed25519.priv,
      phoneEd25519Pub: this.o.identity.ed25519.pub,
    });
    this.sendCtrl({ type: "unpair", phoneFp: this.o.phoneFp, proof });
  }

  /** Best-effort push-token update, e.g. on a notifications-toggle change (review R60). Token
   *  acquisition itself is Plan 06; this just forwards whatever the caller already has. */
  sendPushToken(info: PushTokenInfo): void {
    this.pushTokenRevision += 1;
    // The relay closes a socket whose first message is not `auth`, and that close is permanent.
    // The latest update waits for `auth-ok`: it may carry a cached token for "off" that a fresh
    // acquisition could not reproduce.
    if (!this.relayAuthed) {
      this.heldPushToken = info;
      return;
    }
    this.heldPushToken = null;
    this.sendCtrl({
      type: "push-token",
      ...info,
      ...(this.notificationRelayCapable && {
        features: this.notificationEnrollment.ready ? [NOTIFICATION_FEATURE] : [],
      }),
    });
  }

  private pushTokenRevision = 0;
  private heldPushToken: PushTokenInfo | null = null;

  // ---- internals ----
  private refreshPushToken(): void {
    const socket = this.ws;
    const generation = this.generation;
    const revision = this.pushTokenRevision;
    this.o
      .pushToken?.()
      .then((token) => {
        if (
          token &&
          !this.stopped &&
          this.ws === socket &&
          this.generation === generation &&
          revision === this.pushTokenRevision
        )
          this.sendPushToken(token);
      })
      .catch(() => undefined);
  }

  private setStatus(s: Status, extra?: StatusExtra): void {
    const wasOnline = this.status === "online";
    this.status = s;
    if (this.relayAuthed && wasOnline !== (s === "online")) this.sendLease();
    if (s !== "online") this.stopQuietWatch();
    else if (!wasOnline) this.startQuietWatch();
    this.o.onStatus(s, { ...extra, transport: this.transportState });
  }

  private startQuietWatch(): void {
    this.stopQuietWatch();
    this.heardAt = this.quietCheckedAt = Date.now();
    // A route made while away is judged from its own start.
    this.awayHeard = { at: this.heardAt, silentMs: 0 };
    this.quietWatch = setInterval(() => {
      const now = Date.now();
      // Timers stop while the phone sleeps or the app is away; that silence is the phone's own.
      if (now - this.quietCheckedAt > 3 * QUIET_CHECK_MS) this.heardAt = now;
      this.quietCheckedAt = now;
      if (this.sendsAlive && this.probeBy !== null && now >= this.probeBy) {
        this.probeBy = null;
        this.endpoint?.interruptDirect();
        return;
      }
      const silentFor = now - this.heardAt;
      if (!this.sendsAlive || this.status !== "online" || silentFor < QUIET_MS) return;
      this.setQuiet(true);
      // A network change can stop traffic without closing the native peer.
      if (silentFor >= DIRECT_RECOVERY_MS) this.endpoint?.interruptDirect();
    }, QUIET_CHECK_MS);
  }

  private stopQuietWatch(): void {
    if (this.quietWatch) clearInterval(this.quietWatch);
    this.quietWatch = null;
    this.probeBy = null;
    this.setQuiet(false);
  }

  private heard(): void {
    this.heardAt = Date.now();
    const { at, silentMs } = this.awayHeard;
    this.awayHeard = { at: this.heardAt, silentMs: Math.max(silentMs, this.heardAt - at) };
    const confirmed = this.probeBy !== null;
    this.probeBy = null;
    if (confirmed && this.relayAuthed) this.sendLease();
    this.setQuiet(false);
  }

  private setQuiet(quiet: boolean): void {
    if (this.quiet === quiet) return;
    this.quiet = quiet;
    this.o.onQuiet?.(quiet);
  }

  private stopWith(error: ErrorKind, closeCode?: number): void {
    this.stopped = true;
    this.clearTimers();
    this.setStatus("error", { error, closeCode, lostReqIds: this.pendingReqIds() });
    this.failPending();
  }

  private open(): void {
    if (this.stopped || this.networkPaused) return;
    const cooldown = this.retryNotBefore - Date.now();
    if (cooldown > 0) {
      this.reconnectTimer = setTimeout(() => this.open(), cooldown);
      return;
    }
    const Ws =
      this.o.WebSocketImpl ?? (globalThis.WebSocket as unknown as new (url: string) => WsLike);
    const ws = new Ws(relayWsUrl(this.o.relayUrl, this.o.computerFp));
    // Captured so every handler below can tell a stale (superseded/closed) socket's late events
    // apart from the live one — mirrors relay-client.ts's `const sock = ws` + `this.ws !== sock`.
    const sock = ws;
    ws.binaryType = "arraybuffer";
    this.ws = ws;
    this.relayHeardAt = Date.now();
    this.relayHeard = false;
    this.armSignIn(sock);
    if (this.activeRoute !== "direct") this.setStatus("connecting");
    ws.onopen = () => {
      if (this.ws !== sock) {
        // Android can miss a close sent before the socket was registered; one that opens after
        // it was given up is closed here, so it doesn't sit beside its replacement.
        sock.close(4000, "superseded");
        return;
      }
      if (this.activeRoute !== "direct") this.setStatus("auth");
    };
    ws.onmessage = (ev) => {
      if (this.ws !== sock) return;
      this.relayHeardAt = Date.now();
      this.relayHeard = true;
      this.relayAnswered();
      const data = ev.data;
      if (typeof data === "string") return;
      const bytes = data instanceof Uint8Array ? data : new Uint8Array(data as ArrayBuffer);
      let env: RoutableEnvelope;
      try {
        env = decodeRoutableEnvelope(bytes);
      } catch {
        return;
      }
      if (env.t === "ctrl") {
        let m: CtrlMessageLoose;
        try {
          m = parseCtrlLoose(env.body);
        } catch {
          return;
        }
        this.onCtrl(m);
      } else {
        void this.endpoint?.receiveRelay(env);
      }
    };
    ws.onclose = (ev) => {
      if (this.ws !== sock) return;
      this.onDown(ev.code);
    };
    ws.onerror = () => {
      if (this.ws !== sock) return;
      /* onclose always follows */
    };
  }

  private sendEnvelope(env: RoutableEnvelope): boolean {
    const socket = this.ws;
    if (socket?.readyState !== 1) return false;
    const bytes = env.v === 2 ? encodeV2RelayEnvelope(env) : encodeEnvelope(env);
    try {
      socket.send(bytes);
      return true;
    } catch {
      return false;
    }
  }

  /** ICE servers for a new direct attempt; asks the relay for fresh TURN servers when due. */
  iceServers(): DirectIceServer[] {
    this.refreshIceIfDue();
    return this.ice.servers(Date.now());
  }

  private refreshIceIfDue(): void {
    const now = Date.now();
    if (this.relayAuthed && this.ice.needsRefresh(now) && this.ice.takeRefresh(now))
      this.sendCtrl({ type: "ice-refresh" });
  }

  /** A positive lease cancels and suppresses this phone's pushes, so hold one only while the
   *  phone is online and can receive in-app notices; a v2 phone is online only on direct, and
   *  one whose app is in the background is not looking. A kept route not yet heard from may be
   *  dead, and a notice sent on it lost. */
  private sendLease(): void {
    const attentive = this.status === "online" && !this.confirming;
    this.sendCtrl({ type: "lease", ttlMs: attentive ? LEASE_MS : 0 });
  }

  private sendCtrl(body: CtrlMessageLoose): void {
    this.sendEnvelope({ v: 1, t: "ctrl", from: this.o.phoneFp, seq: 0, body } as Envelope);
  }

  private onCtrl(m: CtrlMessageLoose): void {
    this.o.onCtrl?.(m);
    switch (m.type) {
      case "challenge": {
        const msg = authMessage(m.connId, "phone", this.o.phoneFp, m.nonce);
        this.sendCtrl({
          type: "auth",
          role: "phone",
          fp: this.o.phoneFp,
          ed25519Pub: this.o.identity.ed25519.pub,
          sig: sign(this.o.identity.ed25519.priv, msg),
          name: this.o.phoneName,
          appVersion: this.o.appVersion,
        });
        return;
      }
      case "auth-ok": {
        this.relayAuthed = true;
        if (this.signInTimer) clearTimeout(this.signInTimer);
        this.signInTimer = null;
        this.signedInAt = Date.now();
        this.ice = new IceServerCache();
        if (m.iceServers) this.ice.update(m.iceServers, m.iceExpiresInMs ?? 0, Date.now());
        this.retryNotBefore = 0;
        // Signing in proves the relay, not the computer: without this, a computer that never
        // completes its part is dialled again every second for as long as the app is open.
        this.attempt = Math.min(this.bootstrapFailures, BOOTSTRAP_BACKOFF_STEPS);
        this.minFrameMs = m.minFrameMs;
        this.notificationRelayCapable = m.features?.includes(NOTIFICATION_FEATURE) ?? false;
        this.sendLease();
        // A held update is newer than anything acquisition would find; it supersedes the refresh.
        if (this.heldPushToken) this.sendPushToken(this.heldPushToken);
        else this.refreshPushToken();
        this.keepalive = setInterval(() => {
          if (!this.pingRelay()) return;
          this.sendLease();
          // A live TURN-relayed peer keeps its credentials; keep the next ones ready before expiry.
          this.refreshIceIfDue();
        }, KEEPALIVE_MS);
        // A working direct route does not depend on the computer's relay socket, as for presence.
        if (this.activeRoute === "direct") {
          if (!m.agentOnline) this.endpoint?.relayLost();
        } else if (m.agentOnline) this.startHandshake();
        else this.setStatus("offline", { agentOnline: false, offlineReason: "computer" });
        return;
      }
      case "auth-fail": {
        const permanent = PERMANENT_AUTH_FAIL[m.reason];
        if (permanent) {
          this.stopWith(permanent);
          this.ws?.close(1000, m.reason);
        } else {
          this.setStatus("offline", { agentOnline: false, offlineReason: "relay" });
        }
        return;
      }
      case "ice-servers":
        this.ice.update(m.iceServers, m.iceExpiresInMs, Date.now());
        return;
      case "presence": {
        if (this.activeRoute === "direct") {
          if (!m.agentOnline) this.endpoint?.relayLost();
          return;
        }
        if (m.agentOnline) {
          this.startHandshake();
          return;
        }
        // Spec 10.4: presence.agentOnline=false keeps the socket — only the handshake/session
        // state is torn down, but the socket itself must stay open for the next presence flip.
        // The unfinished secure handshake goes too, or its deadline would close the socket.
        const lost = this.pendingReqIds();
        this.endpoint?.close();
        this.endpoint = null;
        this.resetSession();
        this.failPending();
        this.setStatus("offline", {
          agentOnline: false,
          offlineReason: "computer",
          lostReqIds: lost,
        });
        return;
      }
      default:
        return;
    }
  }

  /** Secure v2 only; an old v1 `conn.hello` would let terminal data cross the relay. */
  private startHandshake(): void {
    if (!this.o.remoteStatic || !this.o.commitFloor) {
      this.setStatus("error", { error: "upgrade-required" });
      return;
    }
    if (!this.endpoint)
      this.endpoint = new V2PairEndpoint({
        role: "phone",
        computerFp: this.o.computerFp,
        phoneFp: this.o.phoneFp,
        keys: {
          staticPrivate: this.o.identity.x25519.priv,
          remoteStatic: this.o.remoteStatic,
          pairKey: this.o.kPair,
        },
        sendRelay: (envelope) => this.relayAuthed && this.sendEnvelope(envelope),
        commitFloor: async () => {
          await this.o.commitFloor!();
          this.o.minProtocolVersion = 2;
        },
        prepareReady: () => this.pending.size === 0,
        native: (events) => {
          if (this.failNextDirect) {
            this.failNextDirect = false;
            return Promise.reject(new Error("Owner-injected native negotiation failure"));
          }
          if (this.o.directFactory) return this.o.directFactory(events);
          const iceServers = this.iceServers();
          return import("./direct/peer").then((m) => m.createDirectPeer(events, iceServers));
        },
        allowDirect: true,
        stateChanged: (state) => {
          if (!this.stopped) this.o.onTransport?.(state);
        },
        terminal: (bytes, frameBytes) => {
          // Anything from the computer, even a message this phone can't read, says it answers.
          this.heard();
          let inner: InnerMessageLoose;
          let decoded: unknown;
          try {
            decoded = decodeCbor(bytes);
            inner = parseInnerLoose(decoded);
          } catch {
            if (decoded && typeof decoded === "object") {
              const value = decoded as { type?: unknown; subscriptionId?: unknown };
              // A page frame this phone can't read still spends credit, which must come back.
              if (isWebChargedType(value.type)) this.web?.undecodable(bytes.byteLength);
              if (
                typeof value.type === "string" &&
                value.type.startsWith("conversation.") &&
                StreamIdSchema.safeParse(value.subscriptionId).success
              )
                this.o.onMalformedConversation?.(value.subscriptionId as string);
            }
            // One unreadable message, such as from a newer computer, must not fail the route.
            return;
          }
          if (inner.type.startsWith("web.")) {
            this.web?.receive(inner as WebMessage, bytes.byteLength);
            return;
          }
          this.dispatchInner(inner, frameBytes);
        },
        routeChanged: (route) => {
          // The computer answers again, so a drop from here on is a first one.
          if (route) this.attempt = this.bootstrapFailures = 0;
          // Page streams don't survive a route change; the page reloads when it's back.
          this.closeWeb();
          const lost = this.pendingReqIds();
          this.failPending();
          this.resetSession();
          this.generation += 1;
          // Direct can outrun the relay commit acknowledgement. Start the service's
          // fresh application bootstrap only after this phone has committed.
          if (
            route === "direct" &&
            !this.endpoint?.sendTerminal(encodeCbor({ type: "subscribe", sessionId: null }))
          )
            return;
          // Terminal traffic only runs on the direct route; the relay carries setup only.
          this.setStatus(route ? (route === "direct" ? "online" : "waiting-direct") : "handshake", {
            lostReqIds: lost,
            agentOnline: route !== null,
          });
          console.info("SHELLBELL_ROUTE", route ?? "recovering");
        },
        failure: (stage) => {
          console.info("SHELLBELL_TRANSPORT_FAILURE", stage);
          if (stage === "direct") return;
          if (stage === "bootstrap") {
            const sock = this.ws;
            // The endpoint reports this from inside its own poll, which must finish first.
            if (sock) queueMicrotask(() => this.dropRelay(sock, "v2 bootstrap failed"));
            // Terminals don't use the relay while the direct route works.
            if (this.activeRoute === "direct") return;
            this.bootstrapFailures += 1;
          }
          const lost = this.pendingReqIds();
          this.failPending();
          this.resetSession();
          this.setStatus("handshake", { lostReqIds: lost });
          if (stage === "recovery" && this.relayAuthed) this.endpoint?.begin();
        },
      });
    if (this.activeRoute === "direct") return;
    this.resetSession();
    this.setStatus("handshake");
    this.endpoint.begin();
  }

  private dispatchInner(inner: InnerMessageLoose, envelopeBytes: number): void {
    if (inner.type === "hello") {
      this.sendsAlive = inner.features?.includes(ALIVE_FEATURE) ?? false;
      this.echoesAlive = inner.features?.includes(ALIVE_ECHO_FEATURE) ?? false;
      this.followsMoves = inner.features?.includes(ROUTE_MOVE_FEATURE) ?? false;
    }
    if (inner.type === "alive") return;
    if (inner.type === "hello" && this.notificationHelloGeneration !== this.generation) {
      this.notificationHelloGeneration = this.generation;
      const generation = this.generation;
      void this.notificationEnrollment.begin(
        {
          current: () =>
            (this.online || this.status === "waiting-direct") && this.generation === generation,
          // Notification enrollment is coordination, independent of terminal route policy.
          send: (message) =>
            generation === this.generation && this.endpoint?.ready
              ? this.endpoint.sendTerminal(encodeCbor(message))
              : this.sendForHandshake(generation, message),
        },
        inner.features ?? [],
      );
    }
    if (
      inner.type === "notification.enrolled" &&
      this.notificationEnrollment.acknowledge(inner.generation)
    )
      this.refreshPushToken();
    if (
      inner.type === "file.data" ||
      inner.type === "file.error" ||
      inner.type === "question.screen"
    ) {
      const read = this.reads.get(inner.reqId);
      if (read) {
        this.reads.delete(inner.reqId);
        read.resolve(inner);
      }
      return;
    }
    if (inner.type === "ack") {
      const p = this.pending.get(inner.reqId);
      if (p) {
        this.pending.delete(inner.reqId);
        p.resolve(inner);
      }
    }
    if (inner.type === "hello" && this.o.pagesEnabled)
      this.pageIcons.sync(inner.features?.includes(WEB_FEATURE) ? (inner.pages ?? []) : []);
    try {
      this.o.onInner(inner, envelopeBytes);
    } catch (error) {
      // An app-side failure for one message must not fail the direct route under it.
      // The message type and error class only; never terminal content.
      console.error(
        "SHELLBELL_INNER_HANDLER_FAILED",
        inner.type,
        error instanceof Error ? error.name : "unknown",
      );
    }
  }

  private onDown(code: number): void {
    this.clearTimers();
    this.ws = null;
    this.relayAuthed = false;
    this.endpoint?.relayLost();
    const directAlive = this.activeRoute === "direct";
    if (!directAlive) {
      this.endpoint?.close();
      this.endpoint = null;
    }
    const lost = directAlive ? [] : this.pendingReqIds();
    if (!directAlive) this.resetSession();
    const permanent = PERMANENT_CLOSE[code];
    if (permanent) {
      this.endpoint?.close();
      this.endpoint = null;
      this.stopped = true;
      this.setStatus("error", { error: permanent, closeCode: code, lostReqIds: lost });
      this.failPending();
      return;
    }
    if (!directAlive) this.failPending();
    if (this.stopped) return;
    if (!directAlive)
      this.setStatus("offline", { closeCode: code, offlineReason: "relay", lostReqIds: lost });
    if (this.relayTestPaused) return;
    const min = this.o.backoffMinMs ?? 1000;
    const max = this.o.backoffMaxMs ?? 30_000;
    // A connection that had been working is most likely to work again at once.
    const steady = this.attempt === 0 && Date.now() - this.signedInAt >= STEADY_MS;
    const base = steady ? min / 4 : Math.min(max, min * 2 ** this.attempt);
    // 4413/4429 mean we were too loud: advance the attempt counter but never reset it elsewhere.
    if (!KEEP_BACKOFF_CLOSE.has(code) || this.attempt === 0) {
      this.attempt = Math.min(this.attempt + 1, 10);
    }
    const wait = KEEP_BACKOFF_CLOSE.has(code) ? max : base + base * 0.2 * (Math.random() * 2 - 1);
    if (KEEP_BACKOFF_CLOSE.has(code)) this.retryNotBefore = Date.now() + wait;
    this.reconnectTimer = setTimeout(() => this.open(), wait);
  }

  private resetSession(): void {
    this.closeWeb();
    this.notificationEnrollment.cancel();
    this.notificationHelloGeneration = -1;
    this.sendsAlive = false;
    this.echoesAlive = false;
    this.followsMoves = false;
  }

  private failPending(): void {
    for (const [id, p] of this.pending) {
      this.pending.delete(id);
      // A refused send can take the route down with it; `request` then knows which error is true.
      if (p.admitting) p.dropped = true;
      else p.reject(new DeliveryUnknownError());
    }
    for (const [id, read] of this.reads) {
      this.reads.delete(id);
      read.reject(new DeliveryUnknownError());
    }
  }

  /** Bounds dialling and signing in: a socket on a dead path can otherwise hang for a minute. */
  private armSignIn(sock: WsLike): void {
    if (this.signInTimer) clearTimeout(this.signInTimer);
    this.signInTimer = setTimeout(() => {
      this.dropRelay(sock, "sign-in timeout");
    }, SIGN_IN_MS);
  }

  /** Leaves a relay socket at once: on a dead path its own close event can take minutes. */
  private dropRelay(sock: WsLike, reason: string): void {
    if (this.ws !== sock) return;
    this.ws = null;
    sock.close(4000, reason);
    this.onDown(1006);
  }

  /** False when the relay's socket isn't open. */
  private pingRelay(answerMs = RELAY_ANSWER_MS): boolean {
    const socket = this.ws;
    if (socket?.readyState !== 1) return false;
    try {
      // A wait begun before the app went away says nothing about now.
      if (answerMs !== RELAY_ANSWER_MS) this.relayAnswered();
      this.awaitAnswer(socket, answerMs);
      socket.send("ping");
    } catch {
      this.relayAnswered();
      // Best effort, like the lease; close/error owns reconnect state.
    }
    return true;
  }

  /** Closes a relay socket that takes our pings but answers nothing: its path is gone. */
  private awaitAnswer(sock: WsLike, answerMs: number): void {
    if (this.answerTimer) return;
    const due = Date.now() + answerMs;
    this.answerTimer = setTimeout(() => {
      this.answerTimer = null;
      if (this.ws !== sock) return;
      // Fired late, the phone was asleep: an answer may be waiting, so the next ping decides.
      if (Date.now() - due > 3 * QUIET_CHECK_MS) return;
      this.dropRelay(sock, "relay not answering");
    }, answerMs);
  }

  private relayAnswered(): void {
    if (this.answerTimer) clearTimeout(this.answerTimer);
    this.answerTimer = null;
  }

  private clearTimers(): void {
    this.relayAnswered();
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.keepalive) clearInterval(this.keepalive);
    if (this.signInTimer) clearTimeout(this.signInTimer);
    this.signInTimer = null;
    this.reconnectTimer = null;
    this.keepalive = null;
  }
}
