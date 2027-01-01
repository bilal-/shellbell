import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { create } from "@bufbuild/protobuf";
import {
  ALIVE_ECHO_FEATURE,
  ALIVE_FEATURE,
  ALIVE_INTERVAL_MS,
  applyStreamScreen,
  authMessage,
  type CtrlMessage,
  createPairRevocationV2,
  decodeCbor,
  decodeRoutableEnvelope,
  decodeStreamScreen,
  derivePairKey,
  derivePskKey,
  type Envelope,
  encodeCbor,
  encodeEnvelope,
  encodeV2RelayEnvelope,
  fingerprint,
  fromBase64Url,
  generateIdentity,
  helloAd,
  type InnerMessage,
  MAX_PAIRINGS,
  open,
  type PromptAnswer,
  pairingAd,
  pairingKeyBindingMessage,
  parseCtrl,
  parseQr,
  pastedAnswer,
  promptDialog,
  ROUTE_MOVE_FEATURE,
  type RoutableEnvelope,
  randomBytes,
  type ScreenSnapshot,
  StreamReceiver,
  seal,
  sign,
  textScreen,
  WEB_FEATURE,
} from "@shellbell/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import { Agent } from "../src/agent.js";
import { startHerdrBackend } from "../src/backends/herdr/start.js";
import { ITerm2Backend } from "../src/backends/iterm2/backend.js";
import {
  ListSessionsResponseSchema,
  NotificationSchema,
  ScreenUpdateNotificationSchema,
  type ServerOriginatedMessage,
  ServerOriginatedMessageSchema,
} from "../src/backends/iterm2/gen/iterm2_pb.js";
import { startTerminalPlugins } from "../src/backends/plugin.js";
import { BackendRegistry } from "../src/backends/registry.js";
import { SessionGone } from "../src/backends/types.js";
import * as configModule from "../src/config.js";
import { loadConfig, loadPairings, type Paths, paths } from "../src/config.js";
import { ControlLineDecoder, ControlServer } from "../src/control.js";
import { TranscriptLocator } from "../src/conversation/transcript-locator.js";
import { loadOrCreateIdentity } from "../src/identity.js";
import type { Logger } from "../src/log.js";
import { createLogger } from "../src/log.js";
import { RelayClient } from "../src/relay-client.js";
import { FakeBackend } from "./fakes/fake-backend.js";
import { FakeHerdr } from "./fakes/fake-herdr.js";
import { FakeClient } from "./fakes/fake-iterm2.js";
import { FakeRelay } from "./fakes/fake-relay.js";
import { FakeV2Phone } from "./fakes/fake-v2-phone.js";
import { fakeNativeDirectHub } from "./fakes/native-direct-hub.js";
import { waitFor } from "./fakes/wait.js";

const log = createLogger({ stdout: false });

it("refreshes capabilities for unchanged backend names without losing hello metadata", async () => {
  const phone = await pairAndConnect();
  try {
    await waitFor(() => typeof Reflect.get(agent, "backendsKey") === "string");
    const hellos = () => phone.inner.filter((message) => message.type === "hello");
    const initial = hellos().at(-1)!;
    const before = hellos().length;
    backend.capabilities = { ...backend.capabilities, mouseClick: true };
    backend.emit({ type: "layout-changed" });
    await waitFor(() => hellos().length > before);
    expect(hellos().at(-1)).toMatchObject({
      features: initial.features,
      launchableBackends: initial.launchableBackends,
      backends: [{ name: "iterm2", capabilities: { mouseClick: true } }],
    });
    const stable = hellos().length;
    const sessions = phone.inner.filter((message) => message.type === "sessions").length;
    backend.capabilities = Object.fromEntries(
      Object.entries(backend.capabilities).reverse(),
    ) as typeof backend.capabilities;
    backend.emit({ type: "layout-changed" });
    await waitFor(
      () => phone.inner.filter((message) => message.type === "sessions").length > sessions,
    );
    expect(hellos()).toHaveLength(stable);
  } finally {
    phone.ws.close();
  }
});

it("sends title-only changes, such as an agent's spinner, to phones at most once a second", async () => {
  const phone = await pairAndConnect();
  try {
    const lists = () => phone.inner.filter((message) => message.type === "sessions").length;
    await waitFor(() => lists() > 0);
    const before = lists();
    // Coding agents animate a spinner in the terminal title several times a second.
    for (let frame = 0; frame < 20; frame++) {
      backend.emit({ type: "title-changed", sessionId: `s${frame % 2}` });
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    await new Promise((resolve) => setTimeout(resolve, 1100));
    const sent = lists() - before;
    expect(sent).toBeGreaterThan(0);
    expect(sent).toBeLessThanOrEqual(3);
    // A structural change still goes out promptly.
    const settled = lists();
    backend.emit({ type: "layout-changed" });
    await waitFor(() => lists() > settled, 500);
  } finally {
    phone.ws.close();
  }
});

it("retains full hello metadata when connected backend membership changes", async () => {
  const phone = await pairAndConnect();
  try {
    await waitFor(() => typeof Reflect.get(agent, "backendsKey") === "string");
    const hellos = () => phone.inner.filter((message) => message.type === "hello");
    const initial = hellos().at(-1)!;
    const before = hellos().length;
    backend.isConnected = false;
    backend.emit({ type: "layout-changed" });
    await waitFor(() => hellos().length > before);
    expect(hellos().at(-1)).toMatchObject({
      features: initial.features,
      launchableBackends: [],
      backends: [],
    });
  } finally {
    phone.ws.close();
  }
});

it("routes one encrypted ring through the real agent after capability and enrollment", async () => {
  const phone = await pairAndConnect();
  // This is the wiring success case. The separate dispatch deadline test proves
  // generic fallback at 250 ms; unrelated suite CPU load must not choose that path here.
  // Frozen rather than reset to zero: the secure-v2 route clocks must never run backwards.
  const budgetClock = vi.spyOn(performance, "now").mockReturnValue(performance.now());
  try {
    Object.assign(backend, {
      notificationFacts: async (sessionId: string) => ({
        sessionId,
        revision: "1",
        locality: "unknown" as const,
        title: "Private work",
        sessionLabel: "Pane 1",
      }),
    });
    const generation = "AAAAAAAAAAAAAAAAAAAAAA";
    phone.send(phone.phone.seal({ type: "notification.enroll", generation }));
    await waitFor(() => phone.inner.some((m) => m.type === "notification.enrolled"));
    const authenticated = new Promise((resolve) => agent.relay.once("auth-ok", resolve));
    relay.sendToAgent({
      type: "auth-ok",
      role: "agent",
      agentOnline: true,
      computerName: "MBP",
      serverTime: Date.now(),
      minFrameMs: 125,
      features: ["notify-context-v1"],
    });
    await authenticated;
    agent.notifier.ring({ sessionId: "iterm2:S1", kind: "blocked", reason: "agent-blocked" });
    await waitFor(() =>
      relay.ctrlFromAgent.some((m) => m.type === "notify-context" || m.type === "notify"),
    );
    const messages = relay.ctrlFromAgent.filter(
      (m) => m.type === "notify-context" || m.type === "notify",
    );
    expect(messages).toHaveLength(1);
    const message = messages[0];
    if (message?.type !== "notify-context") throw new Error("missing private notification");
    const box = message.boxes[0]!;
    const pairing = loadPairings(agentPaths).find((p) => p.phoneFp === phone.fp)!;
    const { deriveNotificationKey, openNotification } = await import("@shellbell/protocol");
    expect(
      openNotification(deriveNotificationKey(fromBase64Url(pairing.kPair), box), box),
    ).toMatchObject({
      reason: "agent-blocked",
      context: { title: "Private work", sessionLabel: "Pane 1" },
    });
    expect(JSON.stringify(messages)).not.toContain("Private work");
  } finally {
    budgetClock.mockRestore();
    phone.ws.close();
  }
});

it("acknowledges notification enrollment only after durable installation", async () => {
  const phone = await pairAndConnect();
  const generation = "AAAAAAAAAAAAAAAAAAAAAA";
  phone.send(phone.phone.seal({ type: "notification.enroll", generation }));
  await waitFor(() => phone.inner.some((m) => m.type === "notification.enrolled"));
  expect(phone.inner.find((m) => m.type === "notification.enrolled")).toEqual({
    type: "notification.enrolled",
    generation,
  });
  const { NotificationState } = await import("../src/notification-state.js");
  expect(new NotificationState(agentPaths).reserve(phone.fp)).toMatchObject({
    generation,
    sequence: "1",
  });
  expect(agent.unpairExact(phone.fp)).toBe(true);
  expect(new NotificationState(agentPaths).reserve(phone.fp)).toBeUndefined();
  phone.ws.close();
});

it.each(["re-pairing", "unpairing"] as const)(
  "keeps notification enrollment when %s cannot save the pairings",
  async (change) => {
    const phone = await pairAndConnect();
    const generation = "AAAAAAAAAAAAAAAAAAAAAA";
    phone.send(phone.phone.seal({ type: "notification.enroll", generation }));
    await waitFor(() => phone.inner.some((m) => m.type === "notification.enrolled"));
    // The pairings write fails, as on a full disk.
    const save = vi.spyOn(configModule, "savePairings").mockImplementation(() => {
      throw new Error("disk full");
    });
    const internals = agent as unknown as {
      addPairing(pairing: unknown): void;
      forgetPairing(phoneFp: string): boolean;
      acceptsRelayUnpair(): boolean;
    };
    try {
      if (change === "re-pairing") {
        const pairing = loadPairings(agentPaths).find((p) => p.phoneFp === phone.fp);
        expect(() => internals.addPairing(pairing)).toThrow();
      } else {
        vi.spyOn(internals, "acceptsRelayUnpair").mockReturnValue(true);
        expect(() => internals.forgetPairing(phone.fp)).toThrow();
      }
    } finally {
      save.mockRestore();
    }
    expect(loadPairings(agentPaths).some((p) => p.phoneFp === phone.fp)).toBe(true);
    const { NotificationState } = await import("../src/notification-state.js");
    expect(new NotificationState(agentPaths).reserve(phone.fp)).toMatchObject({ generation });
    phone.ws.close();
  },
);
let startupConfig: configModule.AgentConfig;

/** A `Logger` that records every call instead of writing anywhere, for white-box assertions. */
function capturingLogger(): {
  log: Logger;
  calls: { level: string; msg: string; fields?: Record<string, unknown> }[];
} {
  const calls: { level: string; msg: string; fields?: Record<string, unknown> }[] = [];
  const mk = (): Logger => ({
    debug: (msg, fields) => calls.push({ level: "debug", msg, fields }),
    info: (msg, fields) => calls.push({ level: "info", msg, fields }),
    warn: (msg, fields) => calls.push({ level: "warn", msg, fields }),
    error: (msg, fields) => calls.push({ level: "error", msg, fields }),
    child: () => mk(),
  });
  return { log: mk(), calls };
}

/** A phone-side WebSocket client speaking the relay protocol. */
class PhoneSocket {
  ws!: WebSocket;
  ctrl: CtrlMessage[] = [];
  e2e: Envelope[] = [];
  inner: InnerMessage[] = [];
  /** Every screen a bounded view displayed, in order; see `watch`. */
  screens: ScreenSnapshot[] = [];
  private readonly receivers = new Map<string, StreamReceiver>();
  phone: FakeV2Phone | null = null;
  constructor(readonly identity = generateIdentity()) {}
  get fp() {
    return fingerprint(this.identity.ed25519.pub);
  }
  private target: { url: string; computerFp: string } | null = null;
  connect(
    url: string,
    computerFp: string,
    role: "phone" | "pairing",
    gate?: Uint8Array,
  ): Promise<void> {
    this.target = { url, computerFp };
    this.ws = new WebSocket(`${url}/ws/${computerFp}`);
    return new Promise((resolve) => {
      this.ws.on("message", (data, isBinary) => {
        if (!isBinary) return;
        const env = decodeRoutableEnvelope(new Uint8Array(data as Buffer));
        if (env.t === "e2e") {
          if (env.v === 1) this.e2e.push(env);
          this.phone?.receive(env);
          return;
        }
        const m = parseCtrl(env.body);
        this.ctrl.push(m);
        if (m.type === "challenge") {
          const sig = sign(
            this.identity.ed25519.priv,
            authMessage(m.connId, role, this.fp, m.nonce),
          );
          this.sendCtrl({
            type: "auth",
            role,
            fp: this.fp,
            ed25519Pub: this.identity.ed25519.pub,
            sig,
            name: "iPhone",
            appVersion: "t",
            gate,
          });
        }
        if (m.type === "auth-ok") resolve();
      });
    });
  }
  sendCtrl(body: CtrlMessage) {
    this.ws.send(encodeEnvelope({ v: 1, t: "ctrl", from: this.fp, seq: 0, body }), {
      binary: true,
    });
  }
  send(env: Envelope) {
    if (this.phone?.sendSealed(env) !== undefined) return;
    this.ws.send(encodeEnvelope(env), { binary: true });
  }
  sendRelay(env: RoutableEnvelope): boolean {
    if (this.ws.readyState !== WebSocket.OPEN) return false;
    this.ws.send(env.v === 2 ? encodeV2RelayEnvelope(env) : encodeEnvelope(env), { binary: true });
    return true;
  }
  /** A fresh handshake, as when the app restarts: a new relay socket and secure session. The
   *  computer starts a new terminal generation and bootstraps again. */
  async rehandshake(agentUnderTest: Agent = agent): Promise<void> {
    const phone = this.phone!;
    phone.close();
    await waitFor(() => agentUnderTest.linkForPhone(this.fp)?.activeRoute !== "direct");
    const old = this.ws;
    await new Promise((resolve) => {
      old.once("close", resolve);
      old.close();
    });
    await this.connect(this.target!.url, this.target!.computerFp, "phone");
    phone.begin();
  }
  /** Pairs this socket with a secure-v2 phone; terminal messages land in `inner`. */
  usePhone(computerFp: string, kPair: Uint8Array, computerX25519Pub: Uint8Array) {
    this.phone?.close();
    this.phone = new FakeV2Phone(
      this.identity,
      computerFp,
      kPair,
      computerX25519Pub,
      native.phone,
      (env) => this.sendRelay(env),
      (message) => {
        this.inner.push(message);
        if (message.type === "stream.chunk")
          this.receivers.get(message.subscriptionId)?.receive(message, 128);
      },
    );
    return this.phone;
  }
  /** Decodes and acknowledges a bounded view's screens into `screens`, as the app does. */
  watch(subscriptionId: string, sessionId: string) {
    let displayed: ScreenSnapshot | undefined;
    this.receivers.set(
      subscriptionId,
      new StreamReceiver({
        subscriptionId,
        sessionId,
        now: () => performance.now(),
        accept: (meta, bytes) => {
          if (meta.kind === "history") return;
          const applied = applyStreamScreen(displayed, decodeStreamScreen(meta, bytes));
          if (!applied.ok) throw new Error(applied.code);
          displayed = applied.screen;
          this.screens.push(applied.screen);
        },
        acknowledge: (through) =>
          this.phone?.sendSealed(
            this.phone.seal({ type: "stream.ack", subscriptionId, through }),
          ) === true,
      }),
    );
  }
}

let relay: FakeRelay;
let native: ReturnType<typeof fakeNativeDirectHub>;
let backend: FakeBackend;
let agent: Agent;
let computerFp: string;
let agentPaths: Paths;
let testRegistry: BackendRegistry;

/** A PhoneSocket that has completed conn.hello, so `phone` is non-null. */
type ConnectedPhone = PhoneSocket & { phone: FakeV2Phone };

interface PairTarget {
  agent: Agent;
  relay: FakeRelay;
  computerFp: string;
}

/**
 * Runs the whole pairing dance for one phone and returns a connected, handshaken phone socket.
 * Used by every test below so the flow is written exactly once. Defaults to the shared
 * `agent`/`relay`/`computerFp` from `beforeEach`; a test that stands up its own second agent
 * (e.g. the `superseded` and fire-and-forget-guard tests) passes its own instead.
 */
async function pairAndConnect(
  target: PairTarget = { agent, relay, computerFp },
  /** When given, pair against this already-opened window instead of calling `openPairing()`
   * again -- lets a test prove that a window opened earlier (e.g. before auth, or before a
   * reconnect) is the one a phone actually pairs against. */
  preOpened?: { qrText: string },
): Promise<ConnectedPhone> {
  const { qrText } = preOpened ?? target.agent.openPairing();
  const qr = parseQr(qrText, { allowInsecure: true });
  const pairSock = new PhoneSocket();
  await pairSock.connect(target.relay.url, target.computerFp, "pairing", fromBase64Url(qr.g));
  const code = fromBase64Url(qr.p);
  const kPsk = derivePskKey(code, target.computerFp);
  const box = seal(
    kPsk,
    encodeCbor({
      ed25519Pub: pairSock.identity.ed25519.pub,
      x25519Pub: pairSock.identity.x25519.pub,
      name: "iPhone",
      platform: "ios",
      bind: sign(
        pairSock.identity.ed25519.priv,
        pairingKeyBindingMessage(
          "phone",
          target.computerFp,
          pairSock.fp,
          pairSock.identity.x25519.pub,
        ),
      ),
    }),
    pairingAd("request", target.computerFp, pairSock.fp),
  );
  pairSock.sendCtrl({ type: "pairing-request", phoneFp: pairSock.fp, box });
  await waitFor(() => pairSock.ctrl.some((m) => m.type === "pairing-response"));
  const resp = pairSock.ctrl.find((m) => m.type === "pairing-response");
  if (resp?.type !== "pairing-response") throw new Error("no pairing-response");
  const inner = decodeCbor(
    open(kPsk, resp.box, pairingAd("response", target.computerFp, pairSock.fp)),
  ) as { x25519Pub: Uint8Array };
  const kPair = derivePairKey(
    pairSock.identity.x25519.priv,
    inner.x25519Pub,
    code,
    target.computerFp,
    pairSock.fp,
  );
  pairSock.ws.close();

  const ph = new PhoneSocket(pairSock.identity);
  ph.usePhone(target.computerFp, kPair, inner.x25519Pub);
  await ph.connect(target.relay.url, target.computerFp, "phone");
  ph.phone!.begin();
  await waitFor(() => ph.inner.some((m) => m.type === "sessions"));
  return ph as ConnectedPhone;
}

/** Opens a bounded view, as current phones do, and waits for its first chunk. */
async function viewSession(
  ph: PhoneSocket,
  sessionId: string,
  subscriptionId = "AAAAAAAAAAAAAAAAAAAAAA",
) {
  const before = ph.screens.length;
  ph.watch(subscriptionId, sessionId);
  ph.send(ph.phone!.seal({ type: "stream.subscribe", subscriptionId, sessionId }));
  await waitFor(() => ph.screens.length > before);
}

/** The relay's offline-unpair tombstone for a connected phone, which secure v2 requires the
 *  phone to have signed. */
function signedTombstone(
  target: Agent,
  fp: string,
  identity: PhoneSocket["identity"],
  at = computerFp,
) {
  const pairing = target.pairingList.find((p) => p.phoneFp === fp)!;
  const proof = createPairRevocationV2({
    computerFp: at,
    phoneFp: fp,
    kPair: fromBase64Url(pairing.kPair),
    phoneEd25519Priv: identity.ed25519.priv,
    phoneEd25519Pub: identity.ed25519.pub,
  });
  return { type: "unpaired" as const, phoneFps: [fp], proofs: [proof] };
}

/** The same phone on a new relay socket and secure session, optionally with a new pair key. */
async function reconnectAs(ph: ConnectedPhone, kPair = ph.phone.kPair): Promise<ConnectedPhone> {
  ph.phone.close();
  await waitFor(() => agent.linkForPhone(ph.fp)?.activeRoute !== "direct");
  const replacement = new PhoneSocket(ph.identity);
  replacement.usePhone(computerFp, kPair, ph.phone.computerX25519Pub);
  await replacement.connect(relay.url, computerFp, "phone");
  replacement.phone!.begin();
  return replacement as ConnectedPhone;
}

beforeEach(async () => {
  const p = paths(mkdtempSync(join(tmpdir(), "sb-agent-")));
  agentPaths = p;
  const { identity, fp } = loadOrCreateIdentity(p);
  computerFp = fp;
  native = fakeNativeDirectHub();
  relay = new FakeRelay(fp);
  await relay.start();
  backend = new FakeBackend();
  backend.addSession("S1", { rows: 3, lines: ["one", "two", "three"], scrollbackTotal: 5 });
  const registry = new BackendRegistry(log);
  testRegistry = registry;
  registry.add(backend);
  // NB: config.relayUrl is deliberately left at its default (a wss:// URL) rather than set to
  // FakeRelay's ws://127.0.0.1 address: PairingManager round-trips the QR text through parseQr(),
  // which requires wss:// (spec-correct: a real phone must never be told to dial plaintext ws://).
  // relayUrlOverride below redirects only the agent's own relay *socket* to the fake server;
  // pairAndConnect() likewise dials `relay.url` directly rather than the (unreachable) `qr.r`.
  const config = { ...loadConfig(p), computerName: "MBP" };
  startupConfig = config;
  agent = new Agent({
    paths: p,
    config,
    identity,
    fp,
    registry,
    log,
    confirm: async () => true,
    appVersion: "0.0.1-test",
    relayUrlOverride: relay.url,
    directFactory: native.computer,
    // Never this computer's own transcripts.
    conversationRoots: {
      claude: [join(p.dir, "claude-projects")],
      codex: [join(p.dir, "codex-sessions")],
    },
  });
  agent.start();
  await waitFor(() => agent.relayOnline);
});
afterEach(async () => {
  agent.stop();
  await relay.stop();
});

// Opt in only with a stage created for experiments/tabby and its disposable marker.
it.skipIf(!process.env.SHELLBELL_TABBY_PROBE_ADAPTER)(
  "mirrors the staged Tabby fixture to a paired protocol client",
  async () => {
    const marker = process.env.SHELLBELL_TABBY_PROBE_MARKER;
    if (!marker || !/^sbfixture_[\w-]+$/.test(marker)) throw new Error("Missing fixture marker");
    const handle = startTerminalPlugins({
      paths: [process.env.SHELLBELL_TABBY_PROBE_ADAPTER!],
      registry: testRegistry,
      log,
      retryMs: 100,
    });
    let phone: ConnectedPhone | undefined;
    try {
      await handle.ready;
      await waitFor(
        () => testRegistry.catalog().some((b) => b.name === "tabby" && b.connected),
        8000,
      );
      const sessions = (await testRegistry.listSessions()).filter((s) => s.backend === "tabby");
      const firstLine = (screen: Pick<ScreenSnapshot, "lines">) =>
        screen.lines[0]?.r
          .map((r) => r.t)
          .join("")
          .trimEnd();
      let target: string | undefined;
      for (const session of sessions) {
        if (
          session.alternateScreen &&
          firstLine(await testRegistry.getScreen(session.id)) === marker
        )
          target = session.id;
      }
      if (!target) throw new Error("Disposable fixture missing");
      phone = await pairAndConnect();
      const client = phone;
      await viewSession(client, target);
      expect(firstLine(client.screens.at(-1)!)).toBe(marker);
      expect(client.screens.at(-1)?.cursor).toEqual({ x: 4, y: 2 });
      client.send(
        client.phone.seal({
          type: "input.terminal",
          sessionId: target,
          reqId: "fixture-input",
          data: "x",
        }),
      );
      await waitFor(() =>
        client.inner.some((m) => m.type === "ack" && m.reqId === "fixture-input" && m.ok),
      );
      await waitFor(() =>
        client.screens.some(
          (s) =>
            s.lines[2]?.r
              .map((r) => r.t)
              .join("")
              .trim() === "RECEIVED",
        ),
      );
    } finally {
      phone?.ws.close();
      handle.stop();
    }
  },
  20000,
);

it("upgrades a local folder name to its Git repository without delaying the list", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "sb-project-")));
  try {
    const repo = join(root, "shellbell-repo");
    mkdirSync(join(repo, "apps", "agent"), { recursive: true });
    execFileSync("git", ["init", "-q", repo]);
    backend.addSession("S2", { rows: 3 });
    backend.addSession("S3", { rows: 3 });
    backend.naming.set("S1", { project: "agent", agent: { kind: "claude", task: "Fix it" } });
    backend.naming.set("S2", { project: "manual" });
    backend.naming.set("S3", { project: "agent" });
    // S2 has a manual name and S3 runs a remote session: neither offers a folder for Git.
    backend.projectFolder = (id) => (id === "S1" ? join(repo, "apps", "agent") : undefined);
    const phone = await pairAndConnect();
    try {
      backend.emit({ type: "layout-changed" });
      const latest = () => phone.inner.filter((m) => m.type === "sessions").at(-1);
      await waitFor(() => {
        const list = latest();
        return list?.type === "sessions" && list.list[0]?.project === "shellbell-repo";
      }, 3000);
      const list = latest();
      if (list?.type !== "sessions") throw new Error("no sessions");
      expect(list.list.map((s) => [s.id, s.project, s.agent])).toEqual([
        ["iterm2:S1", "shellbell-repo", { kind: "claude", task: "Fix it" }],
        ["iterm2:S2", "manual", undefined],
        ["iterm2:S3", "agent", undefined],
      ]);
    } finally {
      phone.ws.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("lists when a session's state changed and whether its agent reports its state", async () => {
  backend.naming.set("S1", { project: "agent", agent: { kind: "claude" } });
  const phone = await pairAndConnect();
  try {
    const latest = () => phone.inner.filter((m) => m.type === "sessions").at(-1);
    backend.emit({ type: "layout-changed" });
    await waitFor(() => {
      const list = latest();
      return list?.type === "sessions" && list.list[0]?.agent !== undefined;
    }, 3000);
    const first = latest();
    if (first?.type !== "sessions") throw new Error("no sessions");
    expect(first.complete).toBe(true);
    // A state first seen has no known start, and the terminal hasn't spoken for the agent yet.
    expect(first.list[0]).not.toHaveProperty("stateSince");
    expect(first.list[0]?.agent).toEqual({ kind: "claude" });
    const before = Date.now();
    backend.emit({ type: "agent-state", sessionId: "S1", state: "blocked", at: before });
    backend.emit({ type: "layout-changed" });
    await waitFor(() => {
      const list = latest();
      return list?.type === "sessions" && list.list[0]?.state === "blocked";
    }, 3000);
    const next = latest();
    if (next?.type !== "sessions") throw new Error("no sessions");
    expect(next.list[0]?.agent).toEqual({ kind: "claude", reportsState: true });
    expect(next.list[0]?.stateSince).toBeGreaterThanOrEqual(before);
  } finally {
    phone.ws.close();
  }
});

it("publishes each agent's chat status with the sessions, and none while conversations are off", async () => {
  // The terminal names no conversation, so no lookup ever starts.
  const reference = vi.fn(async (_sessionId: string) => null);
  Object.assign(backend, { conversationReference: reference });
  backend.addSession("S2", { rows: 3 });
  backend.naming.set("S1", { project: "agent", agent: { kind: "claude" } });
  backend.naming.set("S2", { project: "other", agent: { kind: "cursor" } });
  const phone = await pairAndConnect();
  try {
    const lists = () =>
      phone.inner.filter(
        (m): m is Extract<typeof m, { type: "sessions" }> => m.type === "sessions",
      );
    const chatOf = (id: string) =>
      lists()
        .at(-1)
        ?.list.find((s) => s.id === id)?.chat;
    backend.emit({ type: "layout-changed" });
    await waitFor(() => chatOf("iterm2:S1")?.reason === "no-history", 5000);
    expect(chatOf("iterm2:S1")).toEqual({ state: "none", agent: "claude", reason: "no-history" });
    expect(chatOf("iterm2:S2")).toEqual({
      state: "none",
      agent: "cursor",
      reason: "not-supported",
    });
    expect(reference.mock.calls.every(([id]) => id === "S1")).toBe(true);

    // A saved opt-out closes the gate whatever revision the request names.
    configModule.saveConfig(agentPaths, { ...startupConfig, showAgentConversations: false });
    agent.applyConversationSetting(agent.configurationRevision);
    backend.emit({ type: "layout-changed" });
    await waitFor(
      () =>
        lists()
          .at(-1)
          ?.list.every((s) => s.chat === undefined) === true,
      3000,
    );
  } finally {
    phone.ws.close();
  }
});

it("types input from Chat only into the conversation it names, and not while the agent waits", async () => {
  let session = "11111111-1111-4111-8111-111111111111";
  let owner = "pane-generation-1";
  let waiting = false;
  const reference = vi.fn(async (_sessionId: string) => ({
    agent: "claude" as const,
    kind: "id" as const,
    value: session,
    owner,
    waiting,
  }));
  Object.assign(backend, { conversationReference: reference });
  // Stands in for the lookup so the test never scans this computer's own transcripts.
  const locate = vi
    .spyOn(TranscriptLocator.prototype, "locate")
    .mockImplementation(async (named) => ({
      status: "candidate",
      candidate: { agent: "claude", path: `/test/${named.value}.jsonl`, session: named.value },
    }));
  backend.naming.set("S1", { project: "agent", agent: { kind: "claude" } });
  const phone = await pairAndConnect();
  try {
    const chatOf = () =>
      phone.inner
        .filter((m): m is Extract<typeof m, { type: "sessions" }> => m.type === "sessions")
        .at(-1)
        ?.list.find((s) => s.id === "iterm2:S1")?.chat;
    backend.emit({ type: "layout-changed" });
    await waitFor(() => chatOf()?.state === "found", 5000);
    const first = chatOf()!.id!;
    const send = async (reqId: string, chat: string) => {
      phone.send(
        phone.phone.seal({
          type: "input.line",
          reqId,
          sessionId: "iterm2:S1",
          text: reqId,
          expect: { chat },
        }),
      );
      await waitFor(() => phone.inner.some((m) => m.type === "ack" && m.reqId === reqId));
      return phone.inner.find((m) => m.type === "ack" && m.reqId === reqId);
    };

    const proofs = reference.mock.calls.length;
    expect(await send("ok", first)).toMatchObject({ ok: true });
    expect(reference.mock.calls.length).toBe(proofs + 1);
    expect(backend.sentText).toEqual([{ id: "S1", text: "ok\r" }]);
    expect(await send("stale", "another-chat")).toMatchObject({
      ok: false,
      error: "conversation-changed",
    });

    // A native watch renewed, as when a Herdr tab opens: the same conversation, still the chat.
    owner = "pane-generation-2";
    expect(await send("renewed", first)).toMatchObject({ ok: true });
    // A /resume the terminal reports without any event: the fresh proof names another session.
    session = "33333333-3333-4333-8333-333333333333";
    expect(await send("silent", first)).toMatchObject({ ok: false, error: "conversation-changed" });
    await waitFor(() => chatOf()?.state === "found" && chatOf()?.id !== first, 5000);
    const second = chatOf()!.id!;

    // The fresh native read says the agent waits for an answer.
    waiting = true;
    expect(await send("prompt", second)).toMatchObject({ ok: false, error: "waiting-for-you" });
    // Input from the terminal is unchanged.
    phone.send(
      phone.phone.seal({ type: "input.line", reqId: "plain", sessionId: "iterm2:S1", text: "1" }),
    );
    await waitFor(() => phone.inner.some((m) => m.type === "ack" && m.reqId === "plain"));
    expect(backend.sentText.map((sent) => sent.text)).toEqual(["ok\r", "renewed\r", "1\r"]);
  } finally {
    phone.ws.close();
    locate.mockRestore();
  }
});

it("refuses input from Chat on fresh evidence that the agent waits, not on cached state", async () => {
  const session = "11111111-1111-4111-8111-111111111111";
  let waiting: boolean | undefined = true;
  const reference = vi.fn(async (_sessionId: string) => ({
    agent: "claude" as const,
    kind: "id" as const,
    value: session,
    owner: "pane-generation-1",
    ...(waiting !== undefined && { waiting }),
  }));
  Object.assign(backend, { conversationReference: reference });
  const locate = vi.spyOn(TranscriptLocator.prototype, "locate").mockResolvedValue({
    status: "candidate",
    candidate: { agent: "claude", path: `/test/${session}.jsonl`, session },
  });
  const menu = [
    " Do you want to proceed?",
    " ❯ 1. Yes",
    "   2. Yes, and don't ask again",
    "   3. No, and tell Claude what to do differently (esc)",
    "",
  ];
  backend.addSession("S3", { rows: 5, lines: menu });
  backend.naming.set("S3", { project: "agent", agent: { kind: "claude" } });
  const phone = await pairAndConnect();
  try {
    const chatOf = () =>
      phone.inner
        .filter((m): m is Extract<typeof m, { type: "sessions" }> => m.type === "sessions")
        .at(-1)
        ?.list.find((s) => s.id === "iterm2:S3")?.chat;
    backend.emit({ type: "layout-changed" });
    await waitFor(() => chatOf()?.state === "found", 5000);
    const id = chatOf()!.id!;
    const send = async (reqId: string) => {
      phone.send(
        phone.phone.seal({
          type: "input.line",
          reqId,
          sessionId: "iterm2:S3",
          text: reqId,
          expect: { chat: id },
        }),
      );
      await waitFor(() => phone.inner.some((m) => m.type === "ack" && m.reqId === reqId));
      return phone.inner.find((m) => m.type === "ack" && m.reqId === reqId);
    };
    // Every cached state says the agent is working; only the fresh native read says it waits.
    expect(agent.events.stateOf("iterm2:S3")).not.toBe("blocked");
    expect(await send("fresh-state")).toMatchObject({ ok: false, error: "waiting-for-you" });
    // A terminal with no fresh agent state: the screen read inside the check shows the menu.
    waiting = undefined;
    expect(await send("fresh-screen")).toMatchObject({ ok: false, error: "waiting-for-you" });
    backend.setLines("S3", ["⏺ Done.", "", "> ", "", ""]);
    expect(await send("answered")).toMatchObject({ ok: true });
    expect(backend.sentText.map((sent) => sent.text)).toEqual(["answered\r"]);
    // A screen read that doesn't answer in time proves nothing: refused, never typed.
    let release!: () => void;
    backend.getScreenGate = new Promise((resolve) => {
      release = resolve;
    });
    expect(agent.events.stateOf("iterm2:S3")).not.toBe("blocked");
    expect(await send("slow-screen")).toMatchObject({ ok: false, error: "unchecked" });
    // The same failed read, while what the computer already heard says the agent waits.
    backend.emit({ type: "agent-state", sessionId: "S3", state: "blocked", at: Date.now() });
    await waitFor(() => agent.events.stateOf("iterm2:S3") === "blocked");
    expect(await send("known-blocked")).toMatchObject({ ok: false, error: "waiting-for-you" });
    release();
    expect(backend.sentText.map((sent) => sent.text)).toEqual(["answered\r"]);
  } finally {
    phone.ws.close();
    locate.mockRestore();
  }
});

it("shows a dialog the terminal calls done as waiting, and refuses Chat input on it", async () => {
  const session = "11111111-1111-4111-8111-111111111111";
  const reference = vi.fn(async (_sessionId: string) => ({
    agent: "claude" as const,
    kind: "id" as const,
    value: session,
    owner: "pane-generation-1",
    // Herdr's fresh word for Claude Code's multi-select question.
    waiting: false,
  }));
  Object.assign(backend, { conversationReference: reference });
  const locate = vi.spyOn(TranscriptLocator.prototype, "locate").mockResolvedValue({
    status: "candidate",
    candidate: { agent: "claude", path: `/test/${session}.jsonl`, session },
  });
  const dialog = readFileSync(
    join(
      import.meta.dirname,
      "../../../packages/protocol/test/fixtures/prompt-screens/claude-2.1.353-ask-multi.txt",
    ),
    "utf8",
  )
    .replace(/\n$/, "")
    .split("\n");
  backend.addSession("S4", { rows: dialog.length, lines: dialog });
  backend.naming.set("S4", { project: "agent", agent: { kind: "claude" } });
  const phone = await pairAndConnect();
  try {
    const listed = () =>
      phone.inner
        .filter((m): m is Extract<typeof m, { type: "sessions" }> => m.type === "sessions")
        .at(-1)
        ?.list.find((s) => s.id === "iterm2:S4");
    backend.emit({ type: "layout-changed" });
    await waitFor(() => listed()?.chat?.state === "found", 5000);
    backend.emit({ type: "agent-state", sessionId: "S4", state: "working", at: Date.now() });
    backend.emit({ type: "agent-state", sessionId: "S4", state: "done", at: Date.now() });
    await waitFor(() => listed()?.state === "blocked", 5000);
    const send = async (reqId: string) => {
      phone.send(
        phone.phone.seal({
          type: "input.line",
          reqId,
          sessionId: "iterm2:S4",
          text: reqId,
          expect: { chat: listed()!.chat!.id! },
        }),
      );
      await waitFor(() => phone.inner.some((m) => m.type === "ack" && m.reqId === reqId));
      return phone.inner.find((m) => m.type === "ack" && m.reqId === reqId);
    };
    expect(await send("on-dialog")).toMatchObject({ ok: false, error: "waiting-for-you" });
    // Dismissed in the terminal: back to the terminal's own state, and Chat types again.
    backend.setLines("S4", ["⏺ Done.", "", "> ", "", ""]);
    await waitFor(() => listed()?.state === "finished", 5000);
    expect(await send("after")).toMatchObject({ ok: true });
    expect(backend.sentText.map((sent) => sent.text)).toEqual(["after\r"]);
  } finally {
    phone.ws.close();
    locate.mockRestore();
  }
});

it("types an answer from Chat only while the same whole dialog is on screen", async () => {
  const session = "11111111-1111-4111-8111-111111111111";
  let waiting: boolean | undefined = true;
  const reference = vi.fn(async (_sessionId: string) => ({
    agent: "claude" as const,
    kind: "id" as const,
    value: session,
    owner: "pane-generation-1",
    ...(waiting !== undefined && { waiting }),
  }));
  Object.assign(backend, { conversationReference: reference });
  const locate = vi.spyOn(TranscriptLocator.prototype, "locate").mockResolvedValue({
    status: "candidate",
    candidate: { agent: "claude", path: `/test/${session}.jsonl`, session },
  });
  const dialog = (command: string) => [
    "────────────────────────────────────────",
    " Bash command",
    `   ${command}`,
    " Do you want to proceed?",
    " ❯ 1. Yes",
    "   2. No",
    " Esc to cancel",
  ];
  backend.addSession("S4", { rows: 7, lines: dialog("npm test") });
  backend.naming.set("S4", { project: "agent", agent: { kind: "claude" } });
  const phone = await pairAndConnect();
  try {
    const chatOf = () =>
      phone.inner
        .filter((m): m is Extract<typeof m, { type: "sessions" }> => m.type === "sessions")
        .at(-1)
        ?.list.find((s) => s.id === "iterm2:S4")?.chat;
    backend.emit({ type: "layout-changed" });
    await waitFor(() => chatOf()?.state === "found", 5000);
    const chat = chatOf()!.id!;
    const seen = " Bash command\n   npm test\n Do you want to proceed?\n ❯ 1. Yes\n   2. No";
    const answer = async (reqId: string, choice: string | PromptAnswer, prompt = seen) => {
      phone.send(
        phone.phone.seal({
          type: "input.answer",
          reqId,
          sessionId: "iterm2:S4",
          answer:
            typeof choice !== "string"
              ? choice
              : choice === "esc"
                ? { kind: "esc" }
                : { kind: "choose", digit: choice },
          expect: { chat, prompt },
        }),
      );
      await waitFor(() => phone.inner.some((m) => m.type === "ack" && m.reqId === reqId));
      return phone.inner.find((m) => m.type === "ack" && m.reqId === reqId);
    };
    // Another command behind the same question and choices is another dialog.
    expect(await answer("other", "1", seen.replace("npm test", "rm -rf build"))).toMatchObject({
      ok: false,
      error: "prompt-changed",
    });
    // A choice the menu doesn't have.
    expect(await answer("no-such", "7")).toMatchObject({ ok: false, error: "prompt-changed" });
    expect(backend.sentText).toEqual([]);
    // The backend's waiting flag may miss a dialog (Herdr calls a multi-select "done"); the
    // dialog on screen decides.
    waiting = false;
    expect(await answer("yes", "1")).toMatchObject({ ok: true });
    waiting = true;
    expect(backend.sentText).toEqual([{ id: "S4", text: "1" }]);
    // A second tap, or a second phone, can't answer the same dialog again at once.
    expect(await answer("again", "2")).toMatchObject({ ok: false, error: "prompt-changed" });
    // The next dialog shows another command; an answer to the old one is refused.
    backend.setLines("S4", dialog("rm -rf build"));
    expect(await answer("stale", "1")).toMatchObject({ ok: false, error: "prompt-changed" });
    // Esc answers it only while it is the one on screen.
    expect(await answer("esc", "esc", seen.replace("npm test", "rm -rf build"))).toMatchObject({
      ok: true,
    });
    expect(backend.sentText.map((sent) => sent.text)).toEqual(["1", "\x1b"]);
    // A screen that can't be read in time answers nothing.
    backend.setLines("S4", dialog("make"));
    backend.getScreenGate = new Promise(() => {});
    expect(await answer("slow", "1", seen.replace("npm test", "make"))).toMatchObject({
      ok: false,
      error: "unchecked",
    });
    expect(backend.sentText).toHaveLength(2);
    backend.getScreenGate = null;
    // A menu that takes several choices: never a digit, and never Next unless each box ticked.
    const boxes = [
      "────────────────────────────────────────",
      "  Which fruits?",
      "  ❯ 1. [ ] Apple",
      "    2. [ ] Banana",
      "       Next",
      "  space to toggle · esc to cancel",
    ];
    backend.setLines("S4", boxes);
    const boxesSeen = boxes.slice(1, 5).join("\n");
    expect(await answer("digit", "1", boxesSeen)).toMatchObject({
      ok: false,
      error: "prompt-changed",
    });
    // This terminal never ticks the box: the answer stops after Space, before any Enter.
    expect(await answer("multi", { kind: "multi", digits: ["1"] }, boxesSeen)).toMatchObject({
      ok: false,
      error: "delivery-unknown",
    });
    expect(backend.sentText.slice(2).map((sent) => sent.text)).toEqual([" "]);
  } finally {
    backend.getScreenGate = null;
    phone.ws.close();
    locate.mockRestore();
  }
});

it("reads a waiting agent's question for Chat, and no other screen", async () => {
  const dialog = readFileSync(
    join(
      import.meta.dirname,
      "../../../packages/protocol/test/fixtures/prompt-screens/claude-2.1.353-bash.txt",
    ),
    "utf8",
  )
    .replace(/\n$/, "")
    .split("\n");
  backend.addSession("Q1", { rows: dialog.length, cols: 140, lines: dialog });
  // A menu left above a password prompt, as when a command it allowed asks for one.
  const secret = [...dialog, "[sudo] password for me: "];
  backend.addSession("Q3", { rows: secret.length, cols: 140, lines: secret });
  // More than one message holds.
  const huge = [...Array.from({ length: 400 }, () => "x".repeat(139)), ...dialog];
  backend.addSession("Q4", { rows: huge.length, cols: 140, lines: huge });
  backend.addSession("Q2", { rows: 2, cols: 80, lines: ["$ sudo ls", "Password: hunter2"] });
  const phone = await pairAndConnect();
  try {
    backend.emit({ type: "layout-changed" });
    await waitFor(() =>
      phone.inner.some((m) => m.type === "sessions" && m.list.some((s) => s.id === "iterm2:Q2")),
    );
    const read = async (reqId: string, sessionId: string) => {
      phone.send(phone.phone.seal({ type: "question.read", reqId, sessionId }));
      const reply = () =>
        phone.inner.find((m) => m.type === "question.screen" && m.reqId === reqId) as
          | { screen: { cursorY: number; rows: string[] } | null; waiting?: boolean }
          | undefined;
      await waitFor(() => reply() !== undefined);
      said.set(reqId, reply()!.waiting);
      return reply()!.screen;
    };
    const said = new Map<string, boolean | undefined>();
    const asked = (await read("asks", "iterm2:Q1"))!;
    expect(promptDialog(textScreen(asked.rows, asked.cursorY))?.key).toBe(
      promptDialog((await backend.getScreen("Q1")) as never)!.key,
    );
    expect(await read("secret", "iterm2:Q2")).toBeNull();
    expect(await read("menu-secret", "iterm2:Q3")).toBeNull();
    expect(await read("huge", "iterm2:Q4")).toBeNull();
    expect(await read("gone", "iterm2:Q9")).toBeNull();
    // A question too long to send is a question all the same, and Chat keeps its card for it.
    expect(said.get("asks")).toBe(true);
    expect(said.get("huge")).toBe(true);
    // Under a password prompt the menu left above is no question: nothing is said of it.
    expect(said.get("menu-secret")).toBeUndefined();
    // No screen was read for a session that isn't there: nothing is said either way.
    expect(said.get("gone")).toBeUndefined();
    backend.addSession("Q5", { rows: 2, cols: 80, lines: ["$ ls", "$ "] });
    backend.emit({ type: "layout-changed" });
    await waitFor(() =>
      phone.inner.some((m) => m.type === "sessions" && m.list.some((s) => s.id === "iterm2:Q5")),
    );
    expect(await read("idle", "iterm2:Q5")).toBeNull();
    expect(said.get("idle")).toBe(false);
    // A terminal slow to answer is asked once, however many times the phone asks meanwhile.
    const real = backend.getScreen.bind(backend);
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let captures = 0;
    const slow = vi.spyOn(backend, "getScreen").mockImplementation(async (id: string) => {
      if (id === "Q1") {
        captures++;
        await held;
      }
      return real(id);
    });
    try {
      const before = captures;
      for (let n = 0; n < 6; n++)
        phone.send(
          phone.phone.seal({ type: "question.read", reqId: `pile-${n}`, sessionId: "iterm2:Q1" }),
        );
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(captures - before).toBe(1);
    } finally {
      release();
      slow.mockRestore();
    }
  } finally {
    phone.ws.close();
  }
});

it("types words after Codex's No only while Codex itself still runs there", async () => {
  const session = "22222222-2222-4222-8222-222222222222";
  let running = true;
  let quitOnEsc = true;
  const reference = vi.fn(async (_sessionId: string) =>
    running
      ? {
          agent: "codex" as const,
          kind: "id" as const,
          value: session,
          owner: "pane-generation-1",
          waiting: true,
        }
      : null,
  );
  Object.assign(backend, { conversationReference: reference });
  const locate = vi.spyOn(TranscriptLocator.prototype, "locate").mockResolvedValue({
    status: "candidate",
    candidate: { agent: "codex", path: `/test/${session}.jsonl`, session },
  });
  const fixture = (name: string) =>
    readFileSync(
      join(import.meta.dirname, "../../../packages/protocol/test/fixtures/prompt-screens", name),
      "utf8",
    )
      .replace(/\n$/, "")
      .split("\n");
  const dialog = fixture("codex-0.173-exec-curl.txt");
  const cancelled = fixture("codex-0.173-exec-curl-cancelled.txt");
  const promptY =
    cancelled.length - 1 - [...cancelled].reverse().findIndex((row) => row.startsWith("›"));
  const rows = Math.max(dialog.length, cancelled.length);
  backend.addSession("S5", { rows, cols: 100, lines: dialog });
  backend.naming.set("S5", { project: "agent", agent: { kind: "codex" } });
  const dialogY = dialog.findIndex((row) => /^\s*› 1\./.test(row));
  backend.cursorRow.set("S5", dialogY);
  // Esc cancels the dialog and Codex's message prompt comes back, showing what is pasted.
  const sendText = backend.sendText.bind(backend);
  backend.sendText = async (id, text) => {
    await sendText(id, text);
    if (text === "\x1b") {
      backend.cursorRow.set("S5", promptY);
      backend.setLines("S5", cancelled);
      if (quitOnEsc) running = false;
    } else if (text.startsWith("\x1b[200~")) {
      const lines = [...cancelled];
      lines[promptY] = `› ${text.slice(6, -6)}`;
      backend.setLines("S5", lines);
    }
  };
  const phone = await pairAndConnect();
  try {
    const chatOf = () =>
      phone.inner
        .filter((m): m is Extract<typeof m, { type: "sessions" }> => m.type === "sessions")
        .at(-1)
        ?.list.find((s) => s.id === "iterm2:S5")?.chat;
    backend.emit({ type: "layout-changed" });
    await waitFor(() => chatOf()?.state === "found", 5000);
    const chat = chatOf()!.id!;
    const shown = async () => promptDialog((await backend.getScreen("S5")) as never)!.key;
    const answer = async (reqId: string, prompt: string) => {
      phone.send(
        phone.phone.seal({
          type: "input.answer",
          reqId,
          sessionId: "iterm2:S5",
          answer: { kind: "instead", digit: "3", text: "rm -rf build" },
          expect: { chat, prompt },
        }),
      );
      await waitFor(() => phone.inner.some((m) => m.type === "ack" && m.reqId === reqId));
      return phone.inner.find((m) => m.type === "ack" && m.reqId === reqId);
    };
    // Codex quit right after Esc: its prompt still shows, but nothing of the words is typed.
    expect(await answer("quit", await shown())).toMatchObject({
      ok: false,
      error: "delivery-unknown",
    });
    expect(backend.sentText.map((sent) => sent.text)).toEqual(["\x1b"]);
    // Codex back with the next command's approval, and staying: the words go in and are sent.
    running = true;
    quitOnEsc = false;
    backend.cursorRow.set("S5", dialogY);
    backend.setLines(
      "S5",
      dialog.map((row) => row.replaceAll("example.com", "example.org")),
    );
    expect(await answer("stays", await shown())).toMatchObject({ ok: true });
    expect(backend.sentText.map((sent) => sent.text)).toEqual([
      "\x1b",
      "\x1b",
      pastedAnswer("rm -rf build"),
      "\r",
    ]);
  } finally {
    phone.ws.close();
    locate.mockRestore();
  }
});

it("names the chat of a conversation's rows", async () => {
  const session = "11111111-1111-4111-8111-111111111111";
  const folder = join(agentPaths.dir, "claude-projects", "project");
  mkdirSync(folder, { recursive: true });
  const record = (uuid: string, parentUuid: string | null, role: string, content: string) =>
    `${JSON.stringify({ type: role, uuid, parentUuid, sessionId: session, message: { role, content } })}\n`;
  writeFileSync(
    join(folder, `${session}.jsonl`),
    record("q", null, "user", "Question") + record("a", "q", "assistant", "Answer"),
  );
  Object.assign(backend, {
    conversationReference: async () => ({
      agent: "claude" as const,
      kind: "id" as const,
      value: session,
      owner: "pane-generation-1",
    }),
  });
  backend.naming.set("S1", { project: "agent", agent: { kind: "claude" } });
  const phone = await pairAndConnect();
  try {
    const listed = () =>
      phone.inner
        .filter((m): m is Extract<typeof m, { type: "sessions" }> => m.type === "sessions")
        .at(-1)
        ?.list.find((s) => s.id === "iterm2:S1")?.chat;
    phone.send(
      phone.phone.seal({
        type: "conversation.subscribe",
        subscriptionId: "SUBSCRIPTIONAAAAAAAAAA",
        sessionId: "iterm2:S1",
      }),
    );
    const ready = () =>
      phone.inner.filter(
        (m): m is Extract<typeof m, { type: "conversation.status" }> =>
          m.type === "conversation.status" && m.state === "ready",
      );
    await waitFor(() => phone.inner.some((m) => m.type === "conversation.batch"), 5000);
    await waitFor(() => ready().length > 0, 5000);
    // Like the app: apply the first page and say so.
    const batch = phone.inner.find(
      (m): m is Extract<typeof m, { type: "conversation.batch" }> =>
        m.type === "conversation.batch",
    )!;
    phone.send(
      phone.phone.seal({
        type: "conversation.applied",
        subscriptionId: "SUBSCRIPTIONAAAAAAAAAA",
        generation: batch.generation,
        batchId: batch.batchId,
        revision: batch.revision,
        oldestId: batch.entries[0]?.id ?? null,
        newestId: batch.entries.at(-1)?.id ?? null,
        retainedCount: batch.entries.length,
      }),
    );
    backend.emit({ type: "layout-changed" });
    await waitFor(() => listed()?.state === "found", 5000);
    // Once the list names the chat, the rows say it is theirs, by the same id.
    await waitFor(() => ready().at(-1)?.chat !== undefined, 5000);
    expect(ready().at(-1)!.chat).toBe(listed()!.id);
  } finally {
    phone.ws.close();
  }
});

it("lets Chat send a new agent's first message before it has a transcript", async () => {
  const session = "11111111-1111-4111-8111-111111111111";
  let owner = "incarnation-1";
  let value = session;
  let waiting = false;
  Object.assign(backend, {
    conversationReference: async () => ({
      agent: "claude" as const,
      kind: "id" as const,
      value,
      owner,
      waiting,
    }),
  });
  backend.naming.set("S1", { project: "agent", agent: { kind: "claude" } });
  const phone = await pairAndConnect();
  try {
    const chatOf = () =>
      phone.inner
        .filter((m): m is Extract<typeof m, { type: "sessions" }> => m.type === "sessions")
        .at(-1)
        ?.list.find((s) => s.id === "iterm2:S1")?.chat;
    backend.emit({ type: "layout-changed" });
    await waitFor(() => chatOf()?.reason === "not-started", 5000);
    const start = chatOf()!.id!;
    expect(chatOf()).toEqual({ state: "none", agent: "claude", reason: "not-started", id: start });
    const send = async (reqId: string, chat: string) => {
      phone.send(
        phone.phone.seal({
          type: "input.line",
          reqId,
          sessionId: "iterm2:S1",
          text: reqId,
          expect: { chat },
        }),
      );
      await waitFor(() => phone.inner.some((m) => m.type === "ack" && m.reqId === reqId));
      return phone.inner.find((m) => m.type === "ack" && m.reqId === reqId);
    };
    waiting = true;
    expect(await send("waiting", start)).toMatchObject({ ok: false, error: "waiting-for-you" });
    waiting = false;
    expect(await send("first", start)).toMatchObject({ ok: true });
    expect(backend.sentText.map((sent) => sent.text)).toEqual(["first\r"]);

    // The first message wrote the transcript: the status moves to found, with a new id.
    const folder = join(agentPaths.dir, "claude-projects", "project");
    mkdirSync(folder, { recursive: true });
    writeFileSync(
      join(folder, `${session}.jsonl`),
      `${JSON.stringify({ type: "user", uuid: "q", parentUuid: null, sessionId: session, message: { role: "user", content: "first" } })}\n`,
    );
    backend.emit({ type: "conversation-changed", sessionId: "S1" });
    await waitFor(() => chatOf()?.state === "found", 5000);
    expect(chatOf()!.id).not.toBe(start);

    // Another agent in the pane, with a session of its own: the old start id no longer sends.
    owner = "incarnation-2";
    value = "33333333-3333-4333-8333-333333333333";
    expect(await send("replaced", start)).toMatchObject({
      ok: false,
      error: "conversation-changed",
    });
    expect(backend.sentText).toHaveLength(1);
  } finally {
    phone.ws.close();
  }
});

it("republishes sessions for screen activity at most once a minute", async () => {
  const phone = await pairAndConnect();
  try {
    const lists = () => phone.inner.filter((m) => m.type === "sessions").length;
    await waitFor(() => lists() > 0);
    const before = lists();
    backend.emit({ type: "screen-changed", sessionId: "S1" });
    await waitFor(() => lists() === before + 1, 3000);
    const latest = phone.inner.filter((m) => m.type === "sessions").at(-1);
    if (latest?.type !== "sessions") throw new Error("no sessions");
    expect(latest.list[0]?.activeAt).toBeGreaterThan(0);
    // More output right after doesn't send another list.
    backend.emit({ type: "screen-changed", sessionId: "S1" });
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(lists()).toBe(before + 1);
  } finally {
    phone.ws.close();
  }
});

it("tells phones on the direct route it still answers, and says so in its hello", async () => {
  const phone = await pairAndConnect();
  try {
    expect(phone.inner.find((m) => m.type === "hello")).toMatchObject({
      features: expect.arrayContaining([ALIVE_FEATURE, ALIVE_ECHO_FEATURE, ROUTE_MOVE_FEATURE]),
    });
    const alive = () => phone.inner.filter((m) => m.type === "alive").length;
    const before = alive();
    const sendAlive = (now: number) =>
      (agent as unknown as { sendAlive(now: number): void }).sendAlive(now);
    const now = Date.now() + 60_000;
    sendAlive(now);
    await waitFor(() => alive() === before + 1);
    // At most once an interval, however often the clock ticks.
    sendAlive(now + ALIVE_INTERVAL_MS - 1);
    sendAlive(now + ALIVE_INTERVAL_MS);
    await waitFor(() => alive() === before + 2);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(alive()).toBe(before + 2);
    // A phone back from the background asks, and is answered at once.
    phone.send(phone.phone.seal({ type: "alive" }));
    await waitFor(() => alive() === before + 3);
  } finally {
    phone.ws.close();
  }
});

it("keeps the applied digest and encrypted hello on an owned startup snapshot", async () => {
  const revision = agent.configurationRevision;
  startupConfig.computerName = "Caller changed";
  startupConfig.accent = "rose";
  configModule.saveConfig(paths(agent.localStatus.process.stateDir), {
    ...startupConfig,
    relayUrl: "wss://saved.invalid",
  });
  const phone = await pairAndConnect();
  try {
    expect(phone.inner.find((m) => m.type === "hello")).toMatchObject({
      hostPlatform: process.platform,
      computerName: "MBP",
      accent: "emerald",
    });
    expect(agent.configurationRevision).toBe(revision);
  } finally {
    phone.ws.close();
  }
});

describe("Agent end to end (fake relay, fake backend)", () => {
  it("finishes a fresh handshake only after the pairing's in-flight input completes", async () => {
    const ph = await pairAndConnect();
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const calls: string[] = [];
    backend.sendText = async (_id, text) => {
      calls.push(text);
      await blocked;
    };
    const request = {
      type: "input.text",
      reqId: "held-across-handshake",
      sessionId: "iterm2:S1",
      text: "first",
    } as const;
    try {
      ph.send(ph.phone.seal(request));
      await waitFor(() => calls.length === 1);
      await ph.rehandshake();
      // Secure v2 commits a new route only once this pair has no request in flight.
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(ph.inner.filter((m) => m.type === "sessions")).toHaveLength(1);
      release();
      await waitFor(() => ph.inner.filter((m) => m.type === "sessions").length === 2);
      ph.send(ph.phone.seal(request));
      await waitFor(() => ph.inner.some((m) => m.type === "ack" && m.reqId === request.reqId));
      expect(ph.inner.find((m) => m.type === "ack" && m.reqId === request.reqId)).toMatchObject({
        ok: true,
      });
      expect(calls).toEqual(["first"]);
    } finally {
      release();
      ph.ws.close();
    }
  });

  it("delivers exact xterm input and host-native paste through encryption without duplicate submission", async () => {
    const input = vi.fn(async (_id: string, _data: string) => {});
    const paste = vi.fn(async (_id: string, _text: string, _submit: boolean) => {});
    Object.assign(backend, { sendInput: input, paste });
    backend.capabilities = { ...backend.capabilities, terminalInput: true, terminalPaste: true };
    const phone = await pairAndConnect();
    try {
      expect(phone.inner.find((message) => message.type === "hello")).toMatchObject({
        backends: [{ capabilities: { terminalInput: true, terminalPaste: true } }],
      });
      const data = "\x1b[1;2D\x03é\0\r\n";
      phone.send(
        phone.phone.seal({
          type: "input.terminal",
          reqId: "xterm-exact",
          sessionId: "iterm2:S1",
          data,
        }),
      );
      await waitFor(() =>
        phone.inner.some((message) => message.type === "ack" && message.reqId === "xterm-exact"),
      );
      expect(input).toHaveBeenCalledExactlyOnceWith("S1", data);
      const message = {
        type: "input.paste" as const,
        reqId: "xterm-paste",
        sessionId: "iterm2:S1",
        text: "first\nsecond",
        submit: true,
      };
      phone.send(phone.phone.seal(message));
      phone.send(phone.phone.seal(message));
      await waitFor(
        () =>
          phone.inner.filter((value) => value.type === "ack" && value.reqId === message.reqId)
            .length === 2,
      );
      expect(paste).toHaveBeenCalledExactlyOnceWith("S1", message.text, true);
      expect(backend.sentText).toEqual([]);
    } finally {
      phone.ws.close();
    }
  });

  it("rejects xterm input for a backend that has not advertised support", async () => {
    const input = vi.fn(async () => {});
    Object.assign(backend, { sendInput: input });
    const phone = await pairAndConnect();
    try {
      phone.send(
        phone.phone.seal({
          type: "input.terminal",
          reqId: "old-backend",
          sessionId: "iterm2:S1",
          data: "x",
        }),
      );
      await waitFor(() =>
        phone.inner.some((message) => message.type === "ack" && message.reqId === "old-backend"),
      );
      expect(
        phone.inner.find((message) => message.type === "ack" && message.reqId === "old-backend"),
      ).toMatchObject({ ok: false, error: "unsupported" });
      expect(input).not.toHaveBeenCalled();
    } finally {
      phone.ws.close();
    }
  });
  it("reports only the view accepted by the active service lease", async () => {
    const ph = await pairAndConnect();
    try {
      const subscriptionId = "AAAAAAAAAAAAAAAAAAAAAA";
      expect(agent.connectedPhones[0]?.viewed).toBeNull();
      ph.send(ph.phone.seal({ type: "stream.subscribe", subscriptionId, sessionId: "iterm2:S1" }));
      await waitFor(() => agent.connectedPhones[0]?.viewed === "iterm2:S1");
      ph.send(ph.phone.seal({ type: "stream.cancel", subscriptionId }));
      await waitFor(() => agent.connectedPhones[0]?.viewed === null);

      ph.send(ph.phone.seal({ type: "stream.subscribe", subscriptionId, sessionId: "iterm2:S1" }));
      await waitFor(() => agent.connectedPhones[0]?.viewed === "iterm2:S1");
      await waitFor(() => ph.inner.some((message) => message.type === "stream.chunk"));
      const bootstraps = ph.inner.filter((message) => message.type === "sessions").length;
      await ph.rehandshake();
      await waitFor(() => agent.connectedPhones[0]?.viewed === null);
      await waitFor(
        () => ph.inner.filter((message) => message.type === "sessions").length > bootstraps,
      );
      expect(ph.phone.handshaken).toBe(true);
      ph.send(
        ph.phone.seal({
          type: "input.text",
          reqId: "input-after-rehello",
          sessionId: "iterm2:S1",
          text: "still-connected",
        }),
      );
      await waitFor(() =>
        ph.inner.some(
          (message) => message.type === "ack" && message.reqId === "input-after-rehello",
        ),
      );
      expect(backend.sentText.at(-1)?.text).toBe("still-connected");
    } finally {
      ph.ws.close();
    }
  });

  it("routes a negotiated view through bounded chunks and releases backend demand on cancel", async () => {
    const ph = await pairAndConnect();
    const link = agent.linkForPhone(ph.fp);
    expect(link?.activeRoute).toBe("direct");
    const subscriptionId = "AAAAAAAAAAAAAAAAAAAAAA";
    ph.send(ph.phone.seal({ type: "stream.subscribe", subscriptionId, sessionId: "iterm2:S1" }));
    await waitFor(() => ph.inner.some((m) => m.type === "stream.chunk"));
    expect(ph.inner.some((m) => m.type === "screen.snapshot" || m.type === "history")).toBe(false);
    expect(backend.watched.at(-1)).toContain("S1");
    ph.send(ph.phone.seal({ type: "stream.cancel", subscriptionId }));
    await waitFor(() => !backend.watched.at(-1)?.includes("S1"));
    ph.ws.close();
  });

  it("holds bounded native history until a snapshot is ACKed and history is requested", async () => {
    const capture = Object.freeze({ native: "S1" });
    const getScreen = backend.getScreen.bind(backend);
    vi.spyOn(backend, "getScreen").mockImplementation(async (id) => ({
      ...(await getScreen(id)),
      historyCapture: capture,
    }));
    const read = vi.fn(async () => ({
      status: "page" as const,
      from: 4,
      to: 5,
      oldestAvailable: 0,
      lines: [{ r: [{ t: "older" }] }],
    }));
    Object.assign(backend, { getHistoryPage: read });
    const ph = await pairAndConnect();
    try {
      const subscriptionId = "AAAAAAAAAAAAAAAAAAAAAA";
      ph.send(ph.phone.seal({ type: "stream.subscribe", subscriptionId, sessionId: "iterm2:S1" }));
      await waitFor(() => ph.inner.some((m) => m.type === "stream.chunk"));
      expect(read).not.toHaveBeenCalled();
      const snapshot = ph.inner.find((m) => m.type === "stream.chunk");
      if (snapshot?.type !== "stream.chunk") throw new Error("missing snapshot");
      expect(snapshot.meta.kind).toBe("snapshot");
      ph.send(ph.phone.seal({ type: "stream.ack", subscriptionId, through: snapshot.sequence }));
      ph.send(
        ph.phone.seal({
          type: "stream.history.get",
          subscriptionId,
          requestId: "BBBBBBBBBBBBBBBBBBBBBB",
          before: 5,
          count: 1,
        }),
      );
      await waitFor(() => read.mock.calls.length === 1);
      await waitFor(() =>
        ph.inner.some((m) => m.type === "stream.chunk" && m.meta.kind === "history"),
      );
      expect(read.mock.calls).toHaveLength(1);
    } finally {
      ph.ws.close();
    }
  });

  it("routes bounded refresh to a new viewport capture", async () => {
    const ph = await pairAndConnect();
    try {
      const subscriptionId = "AAAAAAAAAAAAAAAAAAAAAA";
      ph.send(ph.phone.seal({ type: "stream.subscribe", subscriptionId, sessionId: "iterm2:S1" }));
      await waitFor(() => ph.inner.some((m) => m.type === "stream.chunk"));
      const first = ph.inner.find((m) => m.type === "stream.chunk");
      if (first?.type !== "stream.chunk") throw new Error("missing first viewport");
      ph.send(ph.phone.seal({ type: "stream.ack", subscriptionId, through: first.sequence }));
      const captures = backend.getScreenCalls;
      ph.send(ph.phone.seal({ type: "stream.refresh", subscriptionId }));
      await waitFor(() => backend.getScreenCalls > captures);
      await waitFor(() => ph.inner.filter((m) => m.type === "stream.chunk").length > 1);
    } finally {
      ph.ws.close();
    }
  });

  it("passes the original encrypted envelope size into the bounded lease", async () => {
    const ph = await pairAndConnect();
    try {
      const link = agent.linkForPhone(ph.fp);
      if (!link) throw new Error("missing link");
      const leases = Reflect.get(agent, "viewLeases") as Map<
        typeof link,
        { lease: { receive(message: InnerMessage, envelopeBytes: number): void } }
      >;
      const lease = leases.get(link)?.lease;
      if (!lease) throw new Error("missing lease");
      const receive = vi.spyOn(lease, "receive");
      const message = { type: "stream.cancel" as const, subscriptionId: "AAAAAAAAAAAAAAAAAAAAAA" };
      ph.send(ph.phone.seal(message));
      await waitFor(() => receive.mock.calls.length === 1);
      // The encrypted direct frame, not the decoded message.
      expect(receive.mock.calls[0]?.[1]).toBe(native.toComputer.at(-1));
      expect(receive.mock.calls[0]?.[1]).toBeGreaterThan(encodeCbor(message).byteLength);
    } finally {
      ph.ws.close();
    }
  });

  it("retires a bounded view before a held native capture settles after re-handshake", async () => {
    let release!: () => void;
    backend.getScreenGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const ph = await pairAndConnect();
    try {
      ph.send(
        ph.phone.seal({
          type: "stream.subscribe",
          subscriptionId: "AAAAAAAAAAAAAAAAAAAAAA",
          sessionId: "iterm2:S1",
        }),
      );
      await waitFor(() => backend.getScreenCalls > 0);
      const before = ph.inner.length;
      const helloCount = ph.e2e.filter((env) => env.seq === 0).length;
      await ph.rehandshake();
      await waitFor(() => ph.e2e.filter((env) => env.seq === 0).length > helloCount);
      await waitFor(() => backend.watched.at(-1)?.includes("S1") !== true);
      release();
      await new Promise<void>((done) => setImmediate(done));
      expect(ph.inner.slice(before).some((m) => m.type === "stream.chunk")).toBe(false);
    } finally {
      release();
      ph.ws.close();
    }
  });

  it.each(["disconnect", "replacement", "relay down", "unpair", "stop"] as const)(
    "does not publish held bounded capture after %s",
    async (teardown) => {
      let release!: () => void;
      backend.getScreenGate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const ph = await pairAndConnect();
      let replacement: ConnectedPhone | undefined;
      try {
        ph.send(
          ph.phone.seal({
            type: "stream.subscribe",
            subscriptionId: "AAAAAAAAAAAAAAAAAAAAAA",
            sessionId: "iterm2:S1",
          }),
        );
        await waitFor(() => backend.getScreenCalls > 0);
        const oldLink = agent.linkForPhone(ph.fp);
        if (!oldLink) throw new Error("missing owned link");
        // A working direct route survives relay changes, so those teardowns first lose it.
        if (teardown === "disconnect" || teardown === "replacement" || teardown === "relay down") {
          ph.phone.close();
          await waitFor(() => oldLink.activeRoute !== "direct");
        }
        if (teardown === "disconnect") {
          ph.ws.close();
          await waitFor(() => agent.linkForPhone(ph.fp) !== oldLink);
        } else if (teardown === "replacement") {
          const oldConnId = oldLink.relayConnId;
          replacement = await reconnectAs(ph);
          await waitFor(() => agent.linkForPhone(ph.fp)?.relayConnId !== oldConnId);
        } else if (teardown === "relay down") {
          relay.dropAgent();
          await waitFor(() => agent.linkForPhone(ph.fp) === undefined);
        } else if (teardown === "unpair") {
          expect(agent.unpairExact(ph.fp)).toBe(true);
        } else {
          agent.stop();
        }
        await waitFor(() => backend.watched.at(-1)?.includes("S1") !== true);
        const sentBefore = native.toPhone.length;
        release();
        await new Promise<void>((done) => setImmediate(done));
        expect(native.toPhone).toHaveLength(sentBefore);
      } finally {
        release();
        ph.ws.close();
        replacement?.ws.close();
      }
    },
  );
  it("unpairExact ignores a colliding friendly name and publishes nothing when persistence fails", async () => {
    const first = await pairAndConnect();
    const second = await pairAndConnect();
    await waitFor(() => agent.pairingList.length === 2);
    (agent as unknown as { pairings: { phoneFp: string; name: string }[] }).pairings[0]!.name =
      second.fp;
    const savedBefore = loadPairings(agentPaths);
    const firstLink = agent.linkForPhone(first.fp);
    const secondLink = agent.linkForPhone(second.fp);
    const lastSeen = (agent as unknown as { lastSeenSavedAt: Map<string, number> }).lastSeenSavedAt;
    const lastSeenBefore = new Map(lastSeen);
    expect(firstLink).toBeDefined();
    expect(secondLink).toBeDefined();
    expect(lastSeenBefore.has(first.fp)).toBe(true);
    expect(lastSeenBefore.has(second.fp)).toBe(true);
    const outbound = vi.spyOn(agent.relay, "sendCtrl");
    const server = new ControlServer(join(agentPaths.dir, "agent.sock"), agent, log);
    await server.start();
    const socket = createConnection(join(agentPaths.dir, "agent.sock"));
    const frames: unknown[] = [];
    const decoder = new ControlLineDecoder({
      onLine: (line) => frames.push(JSON.parse(line)),
      onError: () => {
        throw new Error("invalid control frame");
      },
    });
    socket.on("data", (chunk: Buffer) => decoder.push(chunk));
    await new Promise<void>((resolve, reject) => {
      socket.once("connect", resolve);
      socket.once("error", reject);
    });
    socket.write(`${JSON.stringify({ v: 2, id: 1, cmd: "hello" })}\n`);
    await waitFor(() => frames.length === 1);
    const revoke = (id: number) =>
      socket.write(
        `${JSON.stringify({ v: 2, id, cmd: "devices.revoke", expect: agent.localStatus.process, args: { phoneFp: second.fp } })}\n`,
      );
    relay.ctrlFromAgent.length = 0;
    const spy = vi.spyOn(configModule, "savePairings").mockImplementationOnce(() => {
      throw new Error("disk full");
    });
    try {
      revoke(2);
      await waitFor(() => frames.length === 2);
      expect(frames[1]).toEqual({ v: 2, id: 2, ok: false, error: { code: "operation-failed" } });
      expect(agent.pairingList.map((p) => p.phoneFp)).toEqual([first.fp, second.fp]);
      expect(loadPairings(agentPaths)).toEqual(savedBefore);
      expect(agent.linkForPhone(first.fp)).toBe(firstLink);
      expect(agent.linkForPhone(second.fp)).toBe(secondLink);
      expect(lastSeen).toEqual(lastSeenBefore);
      expect(outbound.mock.calls.some(([message]) => message.type === "unpair")).toBe(false);
      expect(relay.ctrlFromAgent.some((m) => m.type === "unpair")).toBe(false);
      expect(agent.connectedPhones.map((p) => p.phoneFp)).toContain(second.fp);
      spy.mockRestore();
      revoke(3);
      await waitFor(() => frames.length === 3);
      expect(frames[2]).toMatchObject({ ok: true, data: { removed: true } });
      expect(agent.pairingList.map((p) => p.phoneFp)).toEqual([first.fp]);
      expect(loadPairings(agentPaths).map((p) => p.phoneFp)).toEqual([first.fp]);
      expect(agent.linkForPhone(first.fp)).toBe(firstLink);
      expect(agent.linkForPhone(second.fp)).toBeUndefined();
      expect(lastSeen.has(second.fp)).toBe(false);
      expect(lastSeen.get(first.fp)).toBe(lastSeenBefore.get(first.fp));
      await waitFor(() => relay.ctrlFromAgent.some((m) => m.type === "unpair"));
      expect(relay.ctrlFromAgent.filter((m) => m.type === "unpair")).toEqual([
        { type: "unpair", phoneFp: second.fp },
      ]);
    } finally {
      spy.mockRestore();
      socket.destroy();
      await server.stop();
      outbound.mockRestore();
      first.ws.close();
      second.ws.close();
    }
  });
  it.each(["resolve", "reject"] as const)(
    "iTerm2 disconnect removes phone health, idle work and viewers; reused IDs survive obsolete capture %s",
    async (settle) => {
      const p = paths(mkdtempSync(join(tmpdir(), "sb-iterm-disconnect-")));
      const { identity, fp } = loadOrCreateIdentity(p);
      const localRelay = new FakeRelay(fp);
      const client = new FakeClient();
      const iterm = new ITerm2Backend(client as never, log, { minMs: 60_000 });
      const other = new FakeBackend("tmux");
      other.addSession("other", { lines: ["other screen"] });
      const registry = new BackendRegistry(log);
      registry.add(iterm);
      registry.add(other);
      let localAgent: Agent | undefined;
      let ph: ConnectedPhone | undefined;
      let otherPhone: ConnectedPhone | undefined;
      let release: (() => void) | undefined;
      try {
        await localRelay.start();
        await iterm.connect();
        const a = new Agent({
          paths: p,
          config: { ...loadConfig(p), notifyMinCommandMs: 1, idleQuietMs: 20, idleMinActiveMs: 10 },
          identity,
          fp,
          registry,
          log,
          confirm: async () => true,
          appVersion: "test",
          relayUrlOverride: localRelay.url,
          directFactory: native.computer,
        });
        localAgent = a;
        a.start();
        await waitFor(() => a.relayOnline);
        const target = { agent: a, relay: localRelay, computerFp: fp };
        const phone = await pairAndConnect(target);
        ph = phone;
        otherPhone = await pairAndConnect(target);
        const initialHello = phone.inner.find((m) => m.type === "hello");
        expect(initialHello?.type === "hello" && initialHello.backends.map((b) => b.name)).toEqual([
          "iterm2",
          "tmux",
        ]);
        await viewSession(phone, "iterm2:S1");
        await viewSession(otherPhone, "tmux:other", "BBBBBBBBBBBBBBBBBBBBBB");
        await waitFor(() => other.watched.at(-1)?.includes("other") === true);

        const now = Date.now();
        const at = (time: number, fn: () => void) => {
          const clock = vi.spyOn(Date, "now").mockReturnValue(time);
          try {
            fn();
          } finally {
            clock.mockRestore();
          }
        };
        const rings: { sessionId: string; kind: string }[] = [];
        a.events.on("ring", (ring) => rings.push(ring));
        at(now - 10, () => {
          a.events.onBackendEvent({
            type: "command-start",
            sessionId: "iterm2:S1",
            command: "old",
            at: now - 10,
          });
        });
        at(now, () => {
          a.events.onBackendEvent({
            type: "command-end",
            sessionId: "iterm2:S1",
            exitCode: 0,
            at: now,
          });
        });
        await waitFor(
          () => localRelay.ctrlFromAgent.filter((m) => m.type === "notify").length === 1,
        );
        expect(a.notifier.size).toBe(1);

        let captured = false;
        let reject!: (error: Error) => void;
        let resolve!: (reply: ServerOriginatedMessage) => void;
        const held = new Promise<ServerOriginatedMessage>((yes, no) => {
          resolve = yes;
          reject = no;
        });
        const request = client.request.bind(client);
        let oldReply!: ServerOriginatedMessage;
        vi.spyOn(client, "request").mockImplementation(async (sub) => {
          const reply = await request(sub);
          if (sub.case !== "getBufferRequest" || sub.value.session !== "S1") return reply;
          if (!captured) {
            oldReply = reply;
            if (reply.submessage.case === "getBufferResponse")
              reply.submessage.value.contents[0]!.text = "obsolete capture";
            captured = true;
            return held;
          }
          if (reply.submessage.case === "getBufferResponse")
            reply.submessage.value.contents[0]!.text = "fresh capture";
          return reply;
        });
        release = () => resolve(oldReply);
        client.emit(
          "notification",
          create(NotificationSchema, {
            screenUpdateNotification: create(ScreenUpdateNotificationSchema, { session: "S1" }),
          }),
        );
        await waitFor(() => captured);
        at(now + 1, () => {
          a.events.onBackendEvent({ type: "screen-changed", sessionId: "iterm2:S1" });
          // S2 has no recent prompt ring: its idle ring would not be hidden by deduplication.
          a.events.onBackendEvent({ type: "screen-changed", sessionId: "iterm2:S2" });
          other.emit({ type: "command-start", sessionId: "other", command: "running", at: now });
          other.emit({ type: "screen-changed", sessionId: "other" });
        });
        at(now + 11, () => {
          a.events.onBackendEvent({ type: "screen-changed", sessionId: "iterm2:S1" });
          a.events.onBackendEvent({ type: "screen-changed", sessionId: "iterm2:S2" });
          other.emit({ type: "screen-changed", sessionId: "other" });
          client.connected = false;
          client.emit("close");
        });
        expect(a.events.stateOf("iterm2:S1")).toBe("unknown");
        expect(a.events.stateOf("tmux:other")).toBe("running");
        expect(a.notifier.size).toBe(0);
        expect(other.watched.at(-1)).toContain("other");
        at(now + 40, () => a.events.tick());
        expect(rings.map((r) => [r.sessionId, r.kind])).toEqual([
          ["iterm2:S1", "prompt"],
          ["tmux:other", "idle"],
        ]);
        await waitFor(() =>
          phone.inner.some(
            (m) => m.type === "hello" && m.backends.length === 1 && m.backends[0]?.name === "tmux",
          ),
        );
        await waitFor(() =>
          phone.inner.some(
            (m) => m.type === "sessions" && m.list.length === 1 && m.list[0]?.id === "tmux:other",
          ),
        );
        await waitFor(
          () => localRelay.ctrlFromAgent.filter((m) => m.type === "notify").length === 2,
        );

        client.titles.S1 = "fresh title";
        client.paths.S1 = "/fresh/path";
        client.jobNames.S1 = "fresh-job";
        await iterm.connect();
        await waitFor(() =>
          phone.inner.some(
            (m) =>
              m.type === "sessions" &&
              m.list.some(
                (s) => s.id === "iterm2:S1" && s.title === "fresh title" && s.cwd === "/fresh/path",
              ),
          ),
        );
        expect(iterm.hostJob("S1")).toBe("fresh-job");
        expect(rings).toHaveLength(2);
        await viewSession(phone, "iterm2:S1", "CCCCCCCCCCCCCCCCCCCCCC");
        await waitFor(() =>
          phone.screens.some((screen) => screen.lines[0]?.r[0]?.t === "fresh capture"),
        );
        if (settle === "reject") reject(new SessionGone("S1"));
        else release();
        await new Promise<void>((done) => setImmediate(done));
        expect(phone.screens.some((screen) => screen.lines[0]?.r[0]?.t === "fresh capture")).toBe(
          true,
        );
        // A subsequent capture plus an acknowledged input is a phone-observed barrier.
        client.emit(
          "notification",
          create(NotificationSchema, {
            screenUpdateNotification: create(ScreenUpdateNotificationSchema, { session: "S1" }),
          }),
        );
        phone.send(
          phone.phone.seal({
            type: "input.line",
            reqId: "after-reconnect",
            sessionId: "iterm2:S1",
            text: "echo ok",
          }),
        );
        await waitFor(() =>
          phone.inner.some((m) => m.type === "ack" && m.reqId === "after-reconnect"),
        );
        for (const screen of phone.screens)
          expect(
            screen.lines.some((line) => line.r.some((run) => run.t === "obsolete capture")),
          ).toBe(false);
        at(now + 40, () => {
          a.events.onBackendEvent({
            type: "command-start",
            sessionId: "iterm2:S1",
            command: "new",
            at: now + 40,
          });
        });
        at(now + 50, () => {
          a.events.onBackendEvent({
            type: "command-end",
            sessionId: "iterm2:S1",
            exitCode: 0,
            at: now + 50,
          });
        });
        await waitFor(
          () => localRelay.ctrlFromAgent.filter((m) => m.type === "notify").length === 3,
        );
        expect(rings.map((r) => [r.sessionId, r.kind])).toEqual([
          ["iterm2:S1", "prompt"],
          ["tmux:other", "idle"],
          ["iterm2:S1", "prompt"],
        ]);
        // A healthy reconnect must be advertised even when iTerm2 has no terminal panes.
        const helloCount = () => phone.inner.filter((m) => m.type === "hello").length;
        const beforeDrop = helloCount();
        client.connected = false;
        client.emit("close");
        await waitFor(() => helloCount() > beforeDrop);
        const beforeEmptyReconnect = helloCount();
        vi.mocked(client.request).mockImplementation(async (sub) =>
          sub.case === "listSessionsRequest"
            ? create(ServerOriginatedMessageSchema, {
                submessage: {
                  case: "listSessionsResponse",
                  value: create(ListSessionsResponseSchema, {}),
                },
              })
            : request(sub),
        );
        await iterm.connect();
        await waitFor(() => helloCount() > beforeEmptyReconnect);
        const lastHello = phone.inner.filter((m) => m.type === "hello").at(-1);
        expect(lastHello?.hostPlatform).toBe(process.platform);
        expect(lastHello?.backends.map((b) => b.name)).toEqual(["iterm2", "tmux"]);
        const lastSessions = phone.inner.filter((m) => m.type === "sessions").at(-1);
        expect(lastSessions?.list.map((s) => s.id)).toEqual(["tmux:other"]);
        expect(rings).toHaveLength(3);
      } finally {
        release?.();
        ph?.ws.close();
        otherPhone?.ws.close();
        localAgent?.stop();
        await iterm.close();
        await localRelay.stop();
      }
    },
  );
  it("pairs, handshakes, receives hello+sessions, views a session, types with ack, gets diffs and events", async () => {
    // --- pair, reconnect as a phone, run conn.hello (the dance lives in pairAndConnect) ---
    const ph = await pairAndConnect();
    expect(agent.pairingList).toHaveLength(1);
    expect(ph.inner[0]).toMatchObject({
      type: "hello",
      computerName: "MBP",
      backends: [{ name: "iterm2" }],
    });
    const sessions = ph.inner.find((m) => m.type === "sessions");
    if (sessions?.type !== "sessions") throw new Error();
    expect(sessions.list.map((s) => s.id)).toEqual(["iterm2:S1"]);

    // --- view + snapshot, decoded from the bounded stream as the app does ---
    await viewSession(ph, "iterm2:S1");
    expect(ph.screens.at(-1)?.lines.map((l) => l.r[0]?.t)).toEqual(["one", "two", "three"]);

    // --- input with ack, duplicate reqId not re-executed ---
    ph.send(ph.phone.seal({ type: "input.line", reqId: "r1", sessionId: "iterm2:S1", text: "y" }));
    await waitFor(() => ph.inner.some((m) => m.type === "ack"));
    expect(backend.sentText).toEqual([{ id: "S1", text: "y\r" }]);
    ph.send(ph.phone.seal({ type: "input.line", reqId: "r1", sessionId: "iterm2:S1", text: "y" }));
    await waitFor(() => ph.inner.filter((m) => m.type === "ack").length === 2);
    expect(backend.sentText).toHaveLength(1);

    // --- output → screen update; command-end → event to the phone; ring to the relay ---
    backend.appendLine("S1", "four");
    // The applied screens are the phone's reconstruction of what the backend now shows.
    await waitFor(
      () =>
        ph.screens
          .at(-1)
          ?.lines.map((l) => l.r[0]?.t)
          .join() === "two,three,four",
    );

    backend.emit({
      type: "command-start",
      sessionId: "S1",
      command: "make",
      at: Date.now() - 20_000,
    });
    backend.emit({ type: "command-end", sessionId: "S1", exitCode: 0, at: Date.now() });
    await waitFor(() => ph.inner.some((m) => m.type === "event"));
    expect(ph.inner.find((m) => m.type === "event")).toMatchObject({
      kind: "prompt",
      sessionId: "iterm2:S1",
      exitCode: 0,
    });
    // durationMs is 0 here because command-start was only just observed; ring requires ≥10 s → none expected
    expect(relay.ctrlFromAgent.filter((m) => m.type === "notify")).toHaveLength(0);

    // --- unsupported focus is acked with an error ---
    backend.capabilities = { ...backend.capabilities, focus: false };
    ph.send(ph.phone.seal({ type: "session.focus", reqId: "r2", sessionId: "iterm2:S1" }));
    await waitFor(() => ph.inner.some((m) => m.type === "ack" && m.reqId === "r2"));
    expect(ph.inner.find((m) => m.type === "ack" && m.reqId === "r2")).toMatchObject({
      ok: false,
      error: "unsupported",
    });

    // --- a file the agent named is read for the phone's viewer, and a folder is refused ---
    const files = realpathSync(mkdtempSync(join(tmpdir(), "shellbell-file-")));
    writeFileSync(join(files, "notes.md"), "# notes\n");
    ph.send(
      ph.phone.seal({
        type: "file.read",
        reqId: "f1",
        sessionId: "iterm2:S1",
        path: join(files, "notes.md"),
        offset: 0,
        length: 1024,
      }),
    );
    ph.send(
      ph.phone.seal({
        type: "file.read",
        reqId: "f2",
        sessionId: "iterm2:S1",
        path: files,
        offset: 0,
        length: 1024,
      }),
    );
    await waitFor(() => ph.inner.some((m) => m.type === "file.error" && m.reqId === "f2"));
    await waitFor(() => ph.inner.some((m) => m.type === "file.data" && m.reqId === "f1"));
    expect(ph.inner.find((m) => m.type === "file.data")).toMatchObject({
      kind: "text",
      size: 8,
      path: join(files, "notes.md"),
    });
    expect(ph.inner.find((m) => m.type === "file.error")).toMatchObject({ error: "directory" });
    // Shellbell's own keys and pairings are never shown, even through a link that looks harmless.
    symlinkSync(join(agentPaths.dir, "identity.json"), join(files, "arch.md"));
    ph.send(
      ph.phone.seal({
        type: "file.read",
        reqId: "f3",
        sessionId: "iterm2:S1",
        path: join(files, "arch.md"),
        offset: 0,
        length: 1024,
      }),
    );
    const f3 = () => ph.inner.find((m) => "reqId" in m && m.reqId === "f3");
    await waitFor(() => !!f3());
    expect(f3()).toMatchObject({
      type: "file.error",
      error: "denied",
    });
    rmSync(files, { recursive: true, force: true });

    // --- a mismatched windowId is acked bad-window, not "failed" ---
    ph.send(
      ph.phone.seal({
        type: "session.create",
        reqId: "r3",
        in: { kind: "tab", backend: "tmux", windowId: "iterm2:w1" },
      }),
    );
    await waitFor(() => ph.inner.some((m) => m.type === "ack" && m.reqId === "r3"));
    expect(ph.inner.find((m) => m.type === "ack" && m.reqId === "r3")).toMatchObject({
      ok: false,
      error: "bad-window",
    });

    // --- a session no desktop app could show is refused with text the phone shows ---
    ph.send(
      ph.phone.seal({
        type: "session.create",
        reqId: "r4",
        in: { kind: "tab", backend: "tmux" },
      }),
    );
    await waitFor(() => ph.inner.some((m) => m.type === "ack" && m.reqId === "r4"));
    expect(ph.inner.find((m) => m.type === "ack" && m.reqId === "r4")).toMatchObject({
      ok: false,
      error: "No terminal app on this computer can show a new session.",
    });
    ph.ws.close();
  });

  it("serves a local web page over the direct route, and aborts it when the route changes", async () => {
    const closed = vi.fn();
    const server = http.createServer((req, res) => {
      if (req.url === "/hang") {
        req.on("close", closed);
        return;
      }
      res.setHeader("Set-Cookie", "session=1");
      res.end(`hello ${req.headers.host}`);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as import("node:net").AddressInfo).port;
    try {
      const ph = await pairAndConnect();
      const hello = ph.inner.find((m) => m.type === "hello");
      expect(hello?.type === "hello" && hello.features).toContain(WEB_FEATURE);
      const request = (stream: number, path: string) =>
        ph.send(
          ph.phone.seal({
            type: "web.open",
            stream,
            target: { origin: `http://127.0.0.1:${port}` },
            method: "GET",
            path,
            headers: [["Host", new TextEncoder().encode("127.0.0.1:40000")]],
            body: false,
            upgrade: false,
          }),
        );
      request(1, "/");
      await waitFor(() => ph.inner.some((m) => m.type === "web.end" && m.stream === 1), 5000);
      const head = ph.inner.find((m) => m.type === "web.head");
      expect(head?.type === "web.head" && head.status).toBe(200);
      expect(
        head?.type === "web.head" && head.headers.some(([n]) => n.toLowerCase() === "set-cookie"),
      ).toBe(false);
      const body = ph.inner.find((m) => m.type === "web.data");
      expect(body?.type === "web.data" && new TextDecoder().decode(body.bytes)).toBe(
        `hello 127.0.0.1:${port}`,
      );
      // Connection credit comes back for the open.
      await waitFor(() => ph.inner.some((m) => m.type === "web.credit" && m.stream === 0), 5000);

      request(3, "/hang");
      await new Promise((r) => setTimeout(r, 200));
      expect(closed).not.toHaveBeenCalled();
      const replacement = await reconnectAs(ph);
      await waitFor(() => closed.mock.calls.length > 0, 5000);
      replacement.phone.close();
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it("refreshes session state after command lifecycle events", async () => {
    const ph = await pairAndConnect();
    try {
      const transitions = [
        {
          event: {
            type: "command-start" as const,
            sessionId: "S1",
            command: "fake",
            at: Date.now(),
          },
          state: "running",
        },
        {
          event: { type: "command-end" as const, sessionId: "S1", exitCode: 0, at: Date.now() },
          state: "finished",
        },
        { event: { type: "prompt" as const, sessionId: "S1", at: Date.now() }, state: "editing" },
      ];
      for (const { event, state } of transitions) {
        const before = ph.inner.length;
        backend.emit(event);
        await waitFor(() =>
          ph.inner
            .slice(before)
            .some(
              (m) =>
                m.type === "sessions" &&
                m.list.some((session) => session.id === "iterm2:S1" && session.state === state),
            ),
        );
        expect(agent.sessionList.find((session) => session.id === "iterm2:S1")?.state).toBe(state);
      }
    } finally {
      ph.ws.close();
    }
  });

  it("drops a direct link made before the relay began withholding TURN from its phones", async () => {
    const ph = await pairAndConnect();
    const link = agent.linkForPhone(ph.fp);
    expect(link?.activeRoute).toBe("direct");
    const authOk = (turnOff: boolean) =>
      agent.relay.emit("auth-ok", {
        type: "auth-ok",
        role: "agent",
        agentOnline: true,
        computerName: "FakeMac",
        serverTime: Date.now(),
        minFrameMs: 125,
        ...(turnOff && { turnOff: true as const }),
      });
    // A relay that still hands phones TURN servers: the phone's peer may hold an allocation.
    authOk(false);
    expect(agent.linkForPhone(ph.fp)).toBe(link);
    // The relay now withholds TURN, but only from peers the phone builds from here on.
    authOk(true);
    expect(agent.linkForPhone(ph.fp)).toBeUndefined();
    ph.ws.close();
  });

  it("keeps a direct link across sign-ins to a relay that already withheld TURN", async () => {
    const authOk = {
      type: "auth-ok" as const,
      role: "agent" as const,
      agentOnline: true,
      computerName: "FakeMac",
      serverTime: Date.now(),
      minFrameMs: 125,
      turnOff: true as const,
    };
    agent.relay.emit("auth-ok", authOk);
    const ph = await pairAndConnect();
    const link = agent.linkForPhone(ph.fp);
    expect(link?.activeRoute).toBe("direct");
    agent.relay.emit("auth-ok", authOk);
    expect(agent.linkForPhone(ph.fp)).toBe(link);
    ph.ws.close();
  });

  it("applies the relay's minFrameMs to the flush interval", async () => {
    // FakeRelay advertises minFrameMs 125 in auth-ok; the agent must have applied it.
    const spy = vi.spyOn(
      Reflect.get(agent, "views") as { setIntervalMs(ms: number): void },
      "setIntervalMs",
    );
    agent.relay.emit("auth-ok", {
      type: "auth-ok",
      role: "agent",
      agentOnline: true,
      computerName: "FakeMac",
      serverTime: Date.now(),
      minFrameMs: 400,
    });
    expect(spy).toHaveBeenCalledWith(400);
    agent.relay.emit("auth-ok", {
      type: "auth-ok",
      role: "agent",
      agentOnline: true,
      computerName: "FakeMac",
      serverTime: Date.now(),
      minFrameMs: 50,
    });
    expect(spy).toHaveBeenLastCalledWith(125); // never below the 125 ms floor
    spy.mockRestore();
  });

  it("applies unpaired tombstones BEFORE sending pairings-sync (Plan 02 parked item)", async () => {
    // The relay clears every tombstone when it handles pairings-sync, so a sync that still lists a
    // tombstoned phone would resurrect it. Order is the whole contract.
    const ph = await pairAndConnect();
    const removedFp = ph.fp;
    expect(agent.pairingList.map((p) => p.phoneFp)).toEqual([removedFp]);
    ph.ws.close();

    relay.ctrlFromAgent.length = 0;
    relay.sendToAgent(signedTombstone(agent, removedFp, ph.identity));
    await waitFor(() => relay.ctrlFromAgent.some((m) => m.type === "pairings-sync"));
    const sync = relay.ctrlFromAgent.find((m) => m.type === "pairings-sync");
    if (sync?.type !== "pairings-sync") throw new Error("no pairings-sync");
    // The tombstone was applied first: the sync must NOT re-register the removed phone.
    expect(sync.phones.map((p) => p.phoneFp)).not.toContain(removedFp);
    expect(agent.pairingList).toHaveLength(0);
    // And it is written through to disk, not just held in memory.
    expect(loadPairings(agentPaths)).toHaveLength(0);
  });

  it("forgets notification counters for phones removed by an offline unpair tombstone", async () => {
    const ph = await pairAndConnect();
    const generation = "AAAAAAAAAAAAAAAAAAAAAA";
    ph.send(ph.phone.seal({ type: "notification.enroll", generation }));
    await waitFor(() => ph.inner.some((m) => m.type === "notification.enrolled"));
    ph.ws.close();
    const { NotificationState } = await import("../src/notification-state.js");
    expect(new NotificationState(agentPaths).owns(ph.fp, generation)).toBe(true);

    relay.sendToAgent(signedTombstone(agent, ph.fp, ph.identity));
    await waitFor(() => agent.pairingList.length === 0);
    // A retired phone's row would otherwise count against the enrollment limit forever.
    expect(new NotificationState(agentPaths).owns(ph.fp, generation)).toBe(false);
  });

  it("drops notification counters left behind for phones that are no longer paired", async () => {
    const { NotificationState } = await import("../src/notification-state.js");
    const generation = "AAAAAAAAAAAAAAAAAAAAAA";
    const stale = new NotificationState(agentPaths);
    for (let i = 0; i < MAX_PAIRINGS; i++)
      expect(stale.enroll(String.fromCharCode(97 + i).repeat(26), generation)).toBe(true);
    const restarted = new Agent({
      paths: agentPaths,
      config: startupConfig,
      identity: loadOrCreateIdentity(agentPaths).identity,
      fp: computerFp,
      registry: new BackendRegistry(log),
      log,
      confirm: async () => true,
      appVersion: "0.0.1-test",
      relayUrlOverride: relay.url,
      directFactory: native.computer,
    });
    try {
      const reloaded = new NotificationState(agentPaths);
      expect(reloaded.owns("a".repeat(26), generation)).toBe(false);
      expect(reloaded.enroll("z".repeat(26), generation)).toBe(true);
    } finally {
      restarted.stop();
    }
  });

  it("keeps a v2 local pairing when relay sends unsigned unpair notices", async () => {
    const ph = await pairAndConnect();
    const pairKey = fromBase64Url(agent.pairingList[0]!.kPair);
    expect(() => agent.raisePairProtocolFloor(ph.fp, new Uint8Array(32))).toThrow();
    // The first secure-v2 handshake recorded the floor; raising it again keeps it.
    expect(agent.pairingList[0]?.minProtocolVersion).toBe(2);
    agent.raisePairProtocolFloor(ph.fp, pairKey);
    expect(agent.pairingList[0]?.minProtocolVersion).toBe(2);
    expect(loadPairings(agentPaths)[0]?.minProtocolVersion).toBe(2);

    relay.ctrlFromAgent.length = 0;
    relay.sendToAgent({ type: "unpair", phoneFp: ph.fp });
    relay.sendToAgent({ type: "unpaired", phoneFps: [ph.fp] });
    await waitFor(() => relay.ctrlFromAgent.some((m) => m.type === "pairings-sync"));
    expect(agent.pairingList[0]?.phoneFp).toBe(ph.fp);
    expect(loadPairings(agentPaths)[0]?.minProtocolVersion).toBe(2);
    expect(agent.unpairExact(ph.fp)).toBe(true);
    expect(loadPairings(agentPaths)).toHaveLength(0);
    ph.ws.close();
  });

  it("accepts only the current phone-signed proof to delete a v2 local pair", async () => {
    const ph = await pairAndConnect();
    const pairKey = fromBase64Url(agent.pairingList[0]!.kPair);
    agent.raisePairProtocolFloor(ph.fp, pairKey);
    const proof = createPairRevocationV2({
      computerFp,
      phoneFp: ph.fp,
      kPair: pairKey,
      phoneEd25519Priv: ph.identity.ed25519.priv,
      phoneEd25519Pub: ph.identity.ed25519.pub,
    });
    relay.sendToAgent({ type: "unpair", phoneFp: ph.fp, proof });
    await waitFor(() => agent.pairingList.length === 0);
    expect(loadPairings(agentPaths)).toHaveLength(0);
    await waitFor(() => relay.ctrlFromAgent.some((m) => m.type === "revocation-ack"));
    expect(relay.ctrlFromAgent.find((m) => m.type === "revocation-ack")).toMatchObject({
      phoneFp: ph.fp,
      pairId: proof.pairId,
    });
    ph.ws.close();
  });

  it("checks a retained signed proof before applying an offline v2 tombstone", async () => {
    const ph = await pairAndConnect();
    const pairKey = fromBase64Url(agent.pairingList[0]!.kPair);
    agent.raisePairProtocolFloor(ph.fp, pairKey);
    const proof = createPairRevocationV2({
      computerFp,
      phoneFp: ph.fp,
      kPair: pairKey,
      phoneEd25519Priv: ph.identity.ed25519.priv,
      phoneEd25519Pub: ph.identity.ed25519.pub,
    });
    relay.ctrlFromAgent.length = 0;
    relay.sendToAgent({
      type: "unpaired",
      phoneFps: [ph.fp],
      proofs: [{ ...proof, pairId: new Uint8Array(32) }],
    });
    await waitFor(() => relay.ctrlFromAgent.some((m) => m.type === "pairings-sync"));
    expect(agent.pairingList).toHaveLength(1);
    expect(relay.ctrlFromAgent.some((m) => m.type === "revocation-ack")).toBe(false);
    relay.sendToAgent({ type: "unpaired", phoneFps: [ph.fp], proofs: [proof] });
    await waitFor(() => agent.pairingList.length === 0);
    expect(loadPairings(agentPaths)).toHaveLength(0);
    await waitFor(() => relay.ctrlFromAgent.some((m) => m.type === "revocation-ack"));
    ph.ws.close();
  });

  it.each(["name", "prefix-with-name"])(
    "refuses an ambiguous unpair %s without revoking either phone",
    async (kind) => {
      const first = await pairAndConnect();
      const second = await pairAndConnect();
      await waitFor(() => agent.connectedPhones.length === 2);
      const records = Reflect.get(agent, "pairings") as ReturnType<typeof loadPairings>;
      const target = kind === "name" ? "Shared phone" : second.fp.slice(0, 6);
      records[0]!.name = target;
      records[1]!.name = kind === "name" ? target : "Other phone";
      const persisted = loadPairings(agentPaths);
      const paired = agent.pairingList;
      relay.ctrlFromAgent.length = 0;
      expect(() => agent.unpair(target)).toThrow(/ambiguous.*fingerprint/i);
      expect(agent.pairingList).toEqual(paired);
      expect(loadPairings(agentPaths)).toEqual(persisted);
      expect(agent.connectedPhones).toHaveLength(2);
      expect(relay.ctrlFromAgent.some((message) => message.type === "unpair")).toBe(false);
      expect(agent.unpairExact(second.fp)).toBe(true);
      expect(agent.pairingList.map((phone) => phone.phoneFp)).toEqual([first.fp]);
      first.ws.close();
      second.ws.close();
    },
  );

  it("unpair removes the pairing, persists it, drops the link and tells the relay", async () => {
    const ph = await pairAndConnect();
    const fp = ph.fp;
    expect(agent.pairingList.map((p) => p.phoneFp)).toEqual([fp]);
    await waitFor(() => agent.connectedPhones.length === 1);
    relay.ctrlFromAgent.length = 0;

    expect(agent.unpair("nobody")).toBe(false);
    expect(agent.unpair("")).toBe(false); // guard: `"".startsWith("")` must not match the first pairing
    expect(agent.unpair(fp.slice(0, 6))).toBe(true); // fp prefix, per spec 8.1

    expect(agent.pairingList).toHaveLength(0);
    expect(loadPairings(agentPaths)).toHaveLength(0); // persisted
    expect(agent.connectedPhones).toHaveLength(0); // link dropped
    await waitFor(() => relay.ctrlFromAgent.some((m) => m.type === "unpair"));
    expect(relay.ctrlFromAgent.find((m) => m.type === "unpair")).toMatchObject({
      type: "unpair",
      phoneFp: fp,
    });
    ph.ws.close();
  });

  it("sends `event` to every handshaken phone, not just the viewer (spec 4.4, 7.4)", async () => {
    const a = await pairAndConnect();
    const b = await pairAndConnect();
    expect(agent.pairingList).toHaveLength(2);
    // Only `a` is viewing anything.
    await viewSession(a, "iterm2:S1");

    backend.emit({ type: "command-start", sessionId: "S1", command: "make", at: Date.now() });
    backend.emit({ type: "command-end", sessionId: "S1", exitCode: 3, at: Date.now() });
    await waitFor(
      () => a.inner.some((m) => m.type === "event") && b.inner.some((m) => m.type === "event"),
    );
    for (const p of [a, b]) {
      expect(p.inner.find((m) => m.type === "event")).toMatchObject({
        kind: "prompt",
        sessionId: "iterm2:S1",
        exitCode: 3,
      });
    }
    // `b` never subscribed, so it got no screen frames at all.
    expect(b.inner.filter((m) => m.type === "stream.chunk")).toHaveLength(0);
    a.ws.close();
    b.ws.close();
  });

  it("session.focus on an unknown/unregistered-backend session id acks session-gone, not unsupported (spec 7.4)", async () => {
    const ph = await pairAndConnect();
    // The registry in this suite only ever has an "iterm2" backend added -- "tmux:nope" names a
    // backend that isn't registered, so `capabilitiesOf()` returns null.
    ph.send(ph.phone.seal({ type: "session.focus", reqId: "rfocus", sessionId: "tmux:nope" }));
    await waitFor(() => ph.inner.some((m) => m.type === "ack" && m.reqId === "rfocus"));
    expect(ph.inner.find((m) => m.type === "ack" && m.reqId === "rfocus")).toMatchObject({
      ok: false,
      error: "session-gone",
    });
    ph.ws.close();
  });

  it("input to a session on an unregistered backend acks session-gone", async () => {
    const ph = await pairAndConnect();
    ph.send(ph.phone.seal({ type: "input.line", reqId: "rin", sessionId: "tmux:nope", text: "x" }));
    await waitFor(() => ph.inner.some((m) => m.type === "ack" && m.reqId === "rin"));
    expect(ph.inner.find((m) => m.type === "ack" && m.reqId === "rin")).toMatchObject({
      ok: false,
      error: "session-gone",
    });
    ph.ws.close();
  });

  it("never answers a legacy v1 hello, even for a pairing without the secure-v2 floor", async () => {
    const ph = await pairAndConnect();
    const kPair = ph.phone.kPair;
    ph.phone.close();
    await waitFor(() => agent.linkForPhone(ph.fp)?.activeRoute !== "direct");
    await new Promise((resolve) => {
      ph.ws.once("close", resolve);
      ph.ws.close();
    });
    // A pairing that never completed secure v2, as an old app's would be.
    const pairing = (
      Reflect.get(agent, "pairings") as { phoneFp: string; minProtocolVersion?: 2 }[]
    ).find((p) => p.phoneFp === ph.fp)!;
    delete pairing.minProtocolVersion;
    const legacy = new PhoneSocket(ph.identity);
    await legacy.connect(relay.url, computerFp, "phone");
    try {
      legacy.send({
        v: 1,
        t: "e2e",
        from: ph.fp,
        to: computerFp,
        seq: 0,
        body: seal(
          kPair,
          encodeCbor({ type: "conn.hello", n: randomBytes(16), features: ["bounded-stream-v1"] }),
          helloAd(ph.fp, computerFp),
        ),
      });
      await new Promise((resolve) => setTimeout(resolve, 300));
      // No reply means no session key, so nothing terminal can follow over the relay.
      expect(legacy.e2e).toEqual([]);
      expect(agent.linkForPhone(ph.fp)?.handshaken).toBe(false);
    } finally {
      legacy.ws.close();
    }
  });

  it("ignores the old view requests that secure v2 replaced with bounded streams", async () => {
    const ph = await pairAndConnect();
    ph.send(ph.phone.seal({ type: "subscribe", sessionId: "iterm2:S1" }));
    ph.send(ph.phone.seal({ type: "snapshot.get", reqId: "rsnap", sessionId: "iterm2:S1" }));
    ph.send(
      ph.phone.seal({
        type: "history.get",
        reqId: "rhist",
        sessionId: "iterm2:S1",
        before: 1,
        count: 1,
      }),
    );
    ph.send(
      ph.phone.seal({
        type: "session.focus",
        reqId: "rlater",
        sessionId: "iterm2:S1",
      }),
    );
    // Messages arrive in order, so by this acknowledgement the earlier requests were handled.
    await waitFor(() => ph.inner.some((m) => m.type === "ack" && m.reqId === "rlater"));
    expect(ph.inner.some((m) => m.type === "ack" && ["rsnap", "rhist"].includes(m.reqId))).toBe(
      false,
    );
    expect(agent.connectedPhones[0]?.viewed).toBeNull();
    expect(ph.inner.some((m) => m.type === "screen.snapshot")).toBe(false);
    ph.ws.close();
  });

  it("session.create broadcasts `sessions` exactly once", async () => {
    const ph = await pairAndConnect();
    const before = ph.inner.filter((m) => m.type === "sessions").length;
    ph.send(
      ph.phone.seal({
        type: "session.create",
        reqId: "rcreate",
        in: { kind: "tab", backend: "iterm2" },
      }),
    );
    await waitFor(() => ph.inner.some((m) => m.type === "ack" && m.reqId === "rcreate"));
    // The phone says where it opened from the ack, not from guessing at the list.
    expect(ph.inner.find((m) => m.type === "ack" && m.reqId === "rcreate")).toMatchObject({
      ok: true,
      sessionId: expect.stringMatching(/^iterm2:/),
      opened: "window",
    });
    // The `sessions` refresh is debounced 100 ms; give it (generously) time to land, then make
    // sure it landed exactly once rather than counting an absence as success.
    await waitFor(() => ph.inner.filter((m) => m.type === "sessions").length > before, 1000);
    await new Promise((r) => setTimeout(r, 150));
    expect(ph.inner.filter((m) => m.type === "sessions").length - before).toBe(1);
    ph.ws.close();
  });

  it("exactly-once: a duplicate reqId arriving while the first is still executing is not re-executed (spec 7.4)", async () => {
    const ph = await pairAndConnect();
    const generation = agent.linkForPhone(ph.fp)?.handshakeGeneration;
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const realSendText = backend.sendText.bind(backend);
    backend.sendText = async (id: string, text: string) => {
      await gate;
      return realSendText(id, text);
    };
    let firstEntered!: () => void;
    const first = new Promise<void>((resolve) => {
      firstEntered = resolve;
    });
    let bothEntered!: () => void;
    const entered = new Promise<void>((resolve) => {
      bothEntered = resolve;
    });
    const originalOnInner = Reflect.get(agent, "onInner") as (...args: unknown[]) => Promise<void>;
    const handlers: Promise<void>[] = [];
    Reflect.set(agent, "onInner", (...args: unknown[]) => {
      const handler = Reflect.apply(originalOnInner, agent, args) as Promise<void>;
      handlers.push(handler);
      if (handlers.length === 1) firstEntered();
      if (handlers.length === 2) bothEntered();
      return handler;
    });
    try {
      // Both frames are sent before either has any chance to finish executing.
      ph.send(
        ph.phone.seal({ type: "input.line", reqId: "dup1", sessionId: "iterm2:S1", text: "z" }),
      );
      await first;
      ph.send(
        ph.phone.seal({ type: "input.line", reqId: "dup1", sessionId: "iterm2:S1", text: "z" }),
      );
      // Both handlers have entered while the first backend operation remains gated.
      await entered;
      expect(agent.linkForPhone(ph.fp)?.handshakeGeneration).toBe(generation);
      release();
      await waitFor(
        () => ph.inner.filter((m) => m.type === "ack" && m.reqId === "dup1").length === 2,
      );
      expect(backend.sentText.filter((t) => t.text === "z\r")).toHaveLength(1);
      for (const ack of ph.inner.filter((m) => m.type === "ack" && m.reqId === "dup1")) {
        expect(ack).toMatchObject({ ok: true });
      }
    } finally {
      release();
      await Promise.allSettled(handlers);
      Reflect.set(agent, "onInner", originalOnInner);
      backend.sendText = realSendText;
      ph.ws.close();
    }
  });

  it("retains input outcomes across a fresh hello after an acknowledgement is lost", async () => {
    const ph = await pairAndConnect();
    const request = {
      type: "input.line" as const,
      reqId: "lost-input-ack",
      sessionId: "iterm2:S1",
      text: "once",
    };
    ph.send(ph.phone.seal(request));
    await waitFor(() => ph.inner.some((m) => m.type === "ack" && m.reqId === request.reqId));
    // Resubmit the same ID under a fresh key, treating the first ack as lost.
    await ph.rehandshake();
    await waitFor(() => ph.inner.filter((m) => m.type === "sessions").length === 2);
    ph.send(ph.phone.seal(request));
    await waitFor(
      () => ph.inner.filter((m) => m.type === "ack" && m.reqId === request.reqId).length === 2,
    );
    expect(backend.sentText.filter((t) => t.text === "once\r")).toHaveLength(1);
    ph.ws.close();
  });

  it("preserves outcomes through failed unpair persistence and resets them for a new pairing key", async () => {
    const ph = await pairAndConnect();
    const request = {
      type: "input.text" as const,
      reqId: "pair-lifetime",
      sessionId: "iterm2:S1",
      text: "once",
    };
    ph.send(ph.phone.seal(request));
    await waitFor(() => ph.inner.some((m) => m.type === "ack" && m.reqId === request.reqId));
    const persistence = vi.spyOn(configModule, "savePairings").mockImplementationOnce(() => {
      throw new Error("disk unavailable");
    });
    try {
      expect(() => agent.unpairExact(ph.fp)).toThrow("disk unavailable");
    } finally {
      persistence.mockRestore();
    }
    await ph.rehandshake();
    await waitFor(() => ph.inner.filter((m) => m.type === "sessions").length === 2);
    ph.send(ph.phone.seal(request));
    await waitFor(
      () => ph.inner.filter((m) => m.type === "ack" && m.reqId === request.reqId).length === 2,
    );
    expect(backend.sentText.filter((t) => t.text === "once")).toHaveLength(1);

    const previous = agent.pairingList.find((p) => p.phoneFp === ph.fp)!;
    const nextKey = fromBase64Url(previous.kPair).slice();
    nextKey[0] = nextKey[0]! ^ 1;
    const addPairing = Reflect.get(agent, "addPairing");
    Reflect.apply(addPairing, agent, [
      { ...previous, kPair: Buffer.from(nextKey).toString("base64url") },
    ]);
    expect(agent.linkForPhone(ph.fp)).toBeUndefined();
    const replacement = await reconnectAs(ph, nextKey);
    try {
      await waitFor(() => replacement.inner.some((m) => m.type === "sessions"));
      replacement.send(replacement.phone.seal(request));
      await waitFor(() =>
        replacement.inner.some((m) => m.type === "ack" && m.reqId === request.reqId),
      );
      expect(backend.sentText.filter((t) => t.text === "once")).toHaveLength(2);
    } finally {
      ph.ws.close();
      replacement.ws.close();
    }
  });

  it("retains create-session outcomes when the phone reconnects", async () => {
    const ph = await pairAndConnect();
    const request = {
      type: "session.create" as const,
      reqId: "create-once",
      in: { kind: "tab" as const, backend: "iterm2" as const },
    };
    ph.send(ph.phone.seal(request));
    await waitFor(() => ph.inner.some((m) => m.type === "ack" && m.reqId === request.reqId));
    const first = ph.inner.find((m) => m.type === "ack" && m.reqId === request.reqId);
    const oldLink = agent.linkForPhone(ph.fp)!;
    const helloCount = ph.inner.filter((m) => m.type === "hello").length;
    await ph.rehandshake();
    await waitFor(() => ph.inner.filter((m) => m.type === "hello").length > helloCount);
    expect(agent.linkForPhone(ph.fp)).not.toBe(oldLink);
    ph.send(ph.phone.seal(request));
    await waitFor(
      () => ph.inner.filter((m) => m.type === "ack" && m.reqId === request.reqId).length === 2,
    );
    expect(ph.inner.filter((m) => m.type === "ack" && m.reqId === request.reqId)).toEqual([
      first,
      first,
    ]);
    expect(await backend.listSessions()).toHaveLength(2);
    ph.ws.close();
  });

  it("keeps input request IDs independent between paired phones", async () => {
    const a = await pairAndConnect();
    const b = await pairAndConnect();
    for (const ph of [a, b]) {
      ph.send(
        ph.phone.seal({
          type: "input.key",
          reqId: "shared-id",
          sessionId: "iterm2:S1",
          key: "enter",
        }),
      );
      await waitFor(() => ph.inner.some((m) => m.type === "ack" && m.reqId === "shared-id"));
    }
    expect(backend.sentText.filter((t) => t.text === "\r")).toHaveLength(2);
    a.ws.close();
    b.ws.close();
  });

  it.each(["disconnect", "replacement", "relay down", "stop"] as const)(
    "detaches a pending input acknowledgement on %s",
    async (teardown) => {
      const ph = await pairAndConnect();
      const oldLink = agent.linkForPhone(ph.fp);
      if (!oldLink) throw new Error("missing paired link");
      const oldSend = vi.spyOn(oldLink, "send");
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let markStarted!: () => void;
      const started = new Promise<void>((resolve) => {
        markStarted = resolve;
      });
      const originalSendText = backend.sendText.bind(backend);
      backend.sendText = async (id, value) => {
        markStarted();
        await gate;
        return originalSendText(id, value);
      };
      let markHandled!: () => void;
      const handled = new Promise<void>((resolve) => {
        markHandled = resolve;
      });
      const originalOnInner = Reflect.get(agent, "onInner") as (
        ...args: unknown[]
      ) => Promise<void>;
      Reflect.set(agent, "onInner", async (...args: unknown[]) => {
        try {
          await Reflect.apply(originalOnInner, agent, args);
        } finally {
          markHandled();
        }
      });
      let entered = false;
      let replacement: ConnectedPhone | undefined;
      try {
        ph.send(
          ph.phone.seal({
            type: "input.line",
            reqId: "detached",
            sessionId: "iterm2:S1",
            text: "once",
          }),
        );
        await started;
        entered = true;
        // A working direct route survives relay changes, so each teardown first loses it.
        if (teardown !== "stop") {
          ph.phone.close();
          await waitFor(() => oldLink.activeRoute !== "direct");
        }
        if (teardown === "disconnect") {
          ph.ws.close();
          await waitFor(() => agent.linkForPhone(ph.fp) !== oldLink);
        } else if (teardown === "replacement") {
          // The computer keeps a v2 link across a replacement socket; the new socket owns it.
          const oldConnId = oldLink.relayConnId;
          replacement = await reconnectAs(ph);
          await waitFor(() => agent.linkForPhone(ph.fp)?.relayConnId !== oldConnId);
        } else if (teardown === "relay down") {
          relay.dropAgent();
          await waitFor(() => agent.linkForPhone(ph.fp) !== oldLink);
        } else {
          agent.stop();
          expect(agent.linkForPhone(ph.fp)).toBeUndefined();
        }
        release();
        await handled;
        expect(backend.sentText.filter((sent) => sent.text === "once\r")).toHaveLength(1);
        expect(
          oldSend.mock.calls.some(([msg]) => msg.type === "ack" && msg.reqId === "detached"),
        ).toBe(false);
      } finally {
        release();
        if (entered) await handled;
        Reflect.set(agent, "onInner", originalOnInner);
        backend.sendText = originalSendText;
        oldSend.mockRestore();
        ph.ws.close();
        replacement?.ws.close();
      }
    },
  );

  it("stop() closes any open pairing window and releases every phone view (Important)", async () => {
    const ph = await pairAndConnect();
    await viewSession(ph, "iterm2:S1");
    expect(agent.connectedPhones).toHaveLength(1);

    agent.openPairing(); // leave a pairing window open across stop()
    const closeWindowSpy = vi.spyOn(agent.pairing, "closeWindow");

    agent.stop();

    expect(closeWindowSpy).toHaveBeenCalled();
    expect(backend.watched.at(-1)).not.toContain("S1");
    expect(agent.connectedPhones).toHaveLength(0);
    ph.ws.close();
  });

  it("superseded (relay closes with 4005): stops the agent and calls onSuperseded (spec §12, Important)", async () => {
    const p3 = paths(mkdtempSync(join(tmpdir(), "sb-agent-superseded-")));
    const { identity: id3, fp: fp3 } = loadOrCreateIdentity(p3);
    const relay3 = new FakeRelay(fp3);
    await relay3.start();
    const registry3 = new BackendRegistry(log);
    registry3.add(new FakeBackend());
    const config3 = { ...loadConfig(p3), computerName: "MBP3" };
    let supersededCalls = 0;
    const agent3 = new Agent({
      paths: p3,
      config: config3,
      identity: id3,
      fp: fp3,
      registry: registry3,
      log,
      confirm: async () => true,
      appVersion: "0.0.1-test",
      relayUrlOverride: relay3.url,
      directFactory: native.computer,
      onSuperseded: () => {
        supersededCalls += 1;
      },
    });
    agent3.start();
    try {
      await waitFor(() => agent3.relayOnline);
      const stopSpy = vi.spyOn(agent3, "stop");

      // A second "agent" socket authenticating with the *same* fp supersedes the first, closing
      // its socket with 4005 ("Duplicate agent process: New wins; old exits").
      const impostor = new RelayClient({
        relayUrl: relay3.url,
        fp: fp3,
        identity: id3,
        name: "impostor",
        appVersion: "0.0.1-test",
        log,
      });
      impostor.start();
      try {
        await waitFor(() => supersededCalls === 1);
        expect(stopSpy).toHaveBeenCalledTimes(1);
        expect(agent3.relayOnline).toBe(false);
        expect(agent3.connectedPhones).toHaveLength(0);
      } finally {
        impostor.stop();
      }
    } finally {
      agent3.stop();
      await relay3.stop();
    }
  });

  it("guards a fire-and-forget ctrl handler: a savePairings failure during `unpaired` is logged, not thrown (Critical)", async () => {
    const rejections: unknown[] = [];
    const onRejection = (err: unknown) => rejections.push(err);
    process.on("unhandledRejection", onRejection);

    const { log: log2, calls } = capturingLogger();
    const p2 = paths(mkdtempSync(join(tmpdir(), "sb-agent-guard-")));
    const { identity: id2, fp: fp2 } = loadOrCreateIdentity(p2);
    const relay2 = new FakeRelay(fp2);
    await relay2.start();
    const registry2 = new BackendRegistry(log2);
    registry2.add(new FakeBackend());
    const config2 = { ...loadConfig(p2), computerName: "MBP2" };
    const agent2 = new Agent({
      paths: p2,
      config: config2,
      identity: id2,
      fp: fp2,
      registry: registry2,
      log: log2,
      confirm: async () => true,
      appVersion: "0.0.1-test",
      relayUrlOverride: relay2.url,
      directFactory: native.computer,
    });
    agent2.start();
    try {
      await waitFor(() => agent2.relayOnline);
      const ph2 = await pairAndConnect({ agent: agent2, relay: relay2, computerFp: fp2 });
      expect(agent2.pairingList).toHaveLength(1);

      const spy = vi.spyOn(configModule, "savePairings").mockImplementationOnce(() => {
        throw new Error("disk full");
      });
      try {
        relay2.sendToAgent(signedTombstone(agent2, ph2.fp, ph2.identity, fp2));
        await waitFor(() => calls.some((c) => c.level === "error" && c.msg === "handler failed"));
      } finally {
        spy.mockRestore();
      }

      expect(calls.find((c) => c.level === "error" && c.msg === "handler failed")).toMatchObject({
        fields: { where: "ctrl" },
      });
      // The agent survived the failure: the relay connection is still up.
      expect(agent2.relayOnline).toBe(true);
      await new Promise((r) => setTimeout(r, 30)); // let any unhandled rejection surface
      expect(rejections).toHaveLength(0);

      ph2.ws.close();
    } finally {
      process.removeListener("unhandledRejection", onRejection);
      agent2.stop();
      await relay2.stop();
    }
  });

  it(
    "C1: a window opened before the relay authenticates is silently dropped, then re-advertised " +
      "by readvertise() on auth-ok -- a phone can still pair against it",
    async () => {
      const p2 = paths(mkdtempSync(join(tmpdir(), "sb-agent-c1-")));
      const { identity: id2, fp: fp2 } = loadOrCreateIdentity(p2);
      const relay2 = new FakeRelay(fp2);
      await relay2.start();
      const registry2 = new BackendRegistry(log);
      registry2.add(new FakeBackend());
      const config2 = { ...loadConfig(p2), computerName: "MBP2" };
      const agent2 = new Agent({
        paths: p2,
        config: config2,
        identity: id2,
        fp: fp2,
        registry: registry2,
        log,
        confirm: async () => true,
        appVersion: "0.0.1-test",
        relayUrlOverride: relay2.url,
        directFactory: native.computer,
      });
      try {
        // The exact race C1 fixes: `start()` kicks off a not-yet-authenticated relay connection,
        // and `openPairing()` runs synchronously in the same tick -- its own `pairing-open` send
        // is dropped (RelayClient.sendCtrl returns false pre-auth).
        agent2.start();
        const { qrText } = agent2.openPairing();
        expect(relay2.window).toBeNull(); // proves the race: nothing has reached the relay yet

        await waitFor(() => agent2.relayOnline);
        // Agent's auth-ok handler calls pairing.readvertise(); the relay should see the window
        // without anyone calling openPairing() a second time.
        await waitFor(() => relay2.window !== null);

        const ph = await pairAndConnect(
          { agent: agent2, relay: relay2, computerFp: fp2 },
          { qrText },
        );
        expect(agent2.pairingList.map((p) => p.phoneFp)).toContain(ph.fp);
        ph.ws.close();
      } finally {
        agent2.stop();
        await relay2.stop();
      }
    },
  );

  it(
    "I1: the relay drops the agent mid-window; on reconnect the window is re-advertised and " +
      "pairing still succeeds against the original QR",
    async () => {
      const { qrText } = agent.openPairing();
      await waitFor(() => relay.window !== null);

      relay.dropAgent();
      await waitFor(() => !agent.relayOnline);
      // FakeRelay mirrors the shipped relay: an agent disconnect closes the window row.
      await waitFor(() => relay.window === null);

      // RelayClient reconnects on its own backoff (default ~1s + jitter).
      await waitFor(() => agent.relayOnline, 8000);
      await waitFor(() => relay.window !== null, 8000);

      const ph = await pairAndConnect(undefined, { qrText });
      expect(agent.pairingList.map((p) => p.phoneFp)).toContain(ph.fp);
      ph.ws.close();
    },
  );

  it("throttles the lastSeenAt-only savePairings write across a fast phone reconnect loop (minor)", async () => {
    const ph = await pairAndConnect();
    const spy = vi.spyOn(configModule, "savePairings");
    spy.mockClear();
    // Simulate a phone stuck reconnecting: the relay announces the same phoneFp connecting again
    // under a fresh connId, twice in immediate succession -- well within the throttle window that
    // the just-completed real connect above already started.
    relay.sendToAgent({
      type: "phone-connected",
      phoneFp: ph.fp,
      connId: "retry-1",
      name: "iPhone",
    });
    relay.sendToAgent({
      type: "phone-connected",
      phoneFp: ph.fp,
      connId: "retry-2",
      name: "iPhone",
    });
    // A secure-v2 link stays in place; the newest relay socket takes it over.
    await waitFor(() => agent.linkForPhone(ph.fp)?.relayConnId === "retry-2");
    expect(spy).not.toHaveBeenCalled();
    ph.ws.close();
  });

  it(
    "spec 8.12 (ruling 3): a handshaken phone gets a fresh hello when herdr connects or " +
      "disconnects -- even with zero panes -- and no hello when nothing changed",
    async () => {
      const p4 = paths(mkdtempSync(join(tmpdir(), "sb-agent-herdr-hello-")));
      const { identity: id4, fp: fp4 } = loadOrCreateIdentity(p4);
      const relay4 = new FakeRelay(fp4);
      await relay4.start();
      const registry4 = new BackendRegistry(log);
      registry4.add(new FakeBackend());
      const config4 = { ...loadConfig(p4), computerName: "MBP4" };
      const agent4 = new Agent({
        paths: p4,
        config: config4,
        identity: id4,
        fp: fp4,
        registry: registry4,
        log,
        confirm: async () => true,
        appVersion: "0.0.1-test",
        relayUrlOverride: relay4.url,
        directFactory: native.computer,
      });
      agent4.start();
      // Not started yet -- just reserves a socket path, so herdr is initially "not there".
      const herdrServer = new FakeHerdr();
      let handle: { stop(): void } | null = null;
      try {
        await waitFor(() => agent4.relayOnline);
        const ph = await pairAndConnect({ agent: agent4, relay: relay4, computerFp: fp4 });
        const hellos = () => ph.inner.filter((m) => m.type === "hello");
        expect(hellos()).toHaveLength(1);
        expect(hellos()[0]).toMatchObject({ backends: [{ name: "iterm2" }] });

        // Registered before herdr is reachable: connecting fails and retries.
        handle = startHerdrBackend({
          registry: registry4,
          log,
          socketPath: herdrServer.path,
          retryMs: 20,
          backendOptions: { reconnectMs: 60_000, syncDebounceMs: 20 },
        });
        // Registration adds known capabilities to the catalog even while disconnected.
        await waitFor(
          () =>
            hellos()
              .at(-1)
              ?.backendCatalog?.some(
                (entry) =>
                  entry.name === "herdr" && entry.capabilities.createSession && !entry.connected,
              ) ?? false,
          3000,
        );
        expect(hellos()).toHaveLength(2);
        // Retrying an unchanged disconnected adapter sends no additional hello.
        await new Promise((r) => setTimeout(r, 100));
        expect(hellos()).toHaveLength(2);

        // Herdr appears -- with a ZERO-pane snapshot, so the only signal is HerdrBackend's own
        // `layout-changed` on connect, not a `session-added`/`session-removed` side effect.
        herdrServer.reply("session.snapshot", () => ({
          type: "session_snapshot",
          snapshot: {
            version: "0.8.2",
            protocol: 22,
            workspaces: [],
            tabs: [],
            panes: [],
            layouts: [],
            agents: [],
          },
        }));
        await herdrServer.start();
        await waitFor(() => hellos().length === 3, 3000);
        expect(hellos().at(-1)).toMatchObject({
          backends: [{ name: "iterm2" }, { name: "herdr" }],
        });

        // Quiet again: no further hello while nothing changes.
        await new Promise((r) => setTimeout(r, 100));
        expect(hellos()).toHaveLength(3);

        // Herdr's socket dies -- again zero panes, so only `layout-changed` on disconnect explains
        // the phone finding out.
        await herdrServer.stop();
        await waitFor(() => hellos().length === 4, 3000);
        expect(hellos().at(-1)).toMatchObject({ backends: [{ name: "iterm2" }] });

        ph.ws.close();
      } finally {
        handle?.stop();
        await herdrServer.stop().catch(() => {});
        agent4.stop();
        await relay4.stop();
      }
    },
  );

  it(
    "M-2: the hello re-broadcast still runs on a refresh where registry.listSessions() itself " +
      "rejects, as long as the connected backend set changed",
    async () => {
      // `registry.listSessions()` already isolates every MEMBER's own failure (`safeListSessions`
      // in registry.ts), so this needs the registry FACADE itself to throw -- unlikely, but the
      // fix must not depend on it never happening: `broadcastHelloIfBackendsChanged()` must run
      // regardless, not only on the `try`'s happy path.
      const p5 = paths(mkdtempSync(join(tmpdir(), "sb-agent-m2-")));
      const { identity: id5, fp: fp5 } = loadOrCreateIdentity(p5);
      const relay5 = new FakeRelay(fp5);
      await relay5.start();
      const registry5 = new BackendRegistry(log);
      const iterm5 = new FakeBackend();
      registry5.add(iterm5);
      const config5 = { ...loadConfig(p5), computerName: "MBP5" };
      const agent5 = new Agent({
        paths: p5,
        config: config5,
        identity: id5,
        fp: fp5,
        registry: registry5,
        log,
        confirm: async () => true,
        appVersion: "0.0.1-test",
        relayUrlOverride: relay5.url,
        directFactory: native.computer,
      });
      agent5.start();
      try {
        await waitFor(() => agent5.relayOnline);
        const ph = await pairAndConnect({ agent: agent5, relay: relay5, computerFp: fp5 });
        const hellos = () => ph.inner.filter((m) => m.type === "hello");
        expect(hellos()).toHaveLength(1);

        // Make the registry facade itself reject exactly once, then adding a second backend
        // changes the connected set on that SAME refresh.
        const realListSessions = registry5.listSessions.bind(registry5);
        let thrown = false;
        registry5.listSessions = async () => {
          if (!thrown) {
            thrown = true;
            throw new Error("registry facade exploded");
          }
          return realListSessions();
        };
        const tmux5 = new FakeBackend("tmux");
        registry5.add(tmux5);

        // Despite the rejection, the phone still gets the fresh hello for the new backend set.
        await waitFor(() => hellos().length === 2, 3000);
        expect(hellos().at(-1)).toMatchObject({
          backends: [{ name: "iterm2" }, { name: "tmux" }],
        });

        ph.ws.close();
      } finally {
        agent5.stop();
        await relay5.stop();
      }
    },
  );

  it("a slow older session refresh cannot restore a session a newer refresh removed", async () => {
    const p6 = paths(mkdtempSync(join(tmpdir(), "sb-agent-refresh-order-")));
    const { identity: id6, fp: fp6 } = loadOrCreateIdentity(p6);
    const relay6 = new FakeRelay(fp6);
    await relay6.start();
    const registry6 = new BackendRegistry(log);
    const iterm6 = new FakeBackend();
    const tmux6 = new FakeBackend("tmux");
    iterm6.addSession("A", {});
    registry6.add(iterm6);
    registry6.add(tmux6);
    // The first tmux listing waits, so the start-up refresh snapshots iTerm's `A` and then stalls.
    let releaseTmux = () => {};
    const tmuxGate = new Promise<void>((r) => {
      releaseTmux = r;
    });
    const tmuxList = tmux6.listSessions.bind(tmux6);
    let tmuxCalls = 0;
    tmux6.listSessions = async () => {
      if (++tmuxCalls === 1) await tmuxGate;
      return tmuxList();
    };
    const itermList = iterm6.listSessions.bind(iterm6);
    let removed = false;
    let itermCalls = 0;
    iterm6.listSessions = async () => {
      itermCalls++;
      return removed ? [] : itermList();
    };
    const registryList = registry6.listSessions.bind(registry6);
    let listsSettled = 0;
    registry6.listSessions = async () => {
      try {
        return await registryList();
      } finally {
        listsSettled++;
      }
    };
    const agent6 = new Agent({
      paths: p6,
      config: { ...loadConfig(p6), computerName: "MBP6" },
      identity: id6,
      fp: fp6,
      registry: registry6,
      log,
      confirm: async () => true,
      appVersion: "0.0.1-test",
      relayUrlOverride: relay6.url,
      directFactory: native.computer,
    });
    agent6.start();
    try {
      await waitFor(() => itermCalls === 1 && tmuxCalls === 1);
      removed = true;
      iterm6.emit({ type: "session-removed", sessionId: "A" });
      // The newer refresh publishes the removal while the older one is still waiting on tmux.
      await waitFor(() => listsSettled === 1);
      await new Promise((r) => setImmediate(r));
      expect(agent6.sessionList.map((s) => s.id)).toEqual([]);
      releaseTmux();
      await waitFor(() => listsSettled === 2);
      await new Promise((r) => setImmediate(r));
      expect(agent6.sessionList.map((s) => s.id)).toEqual([]);
    } finally {
      releaseTmux();
      agent6.stop();
      await relay6.stop();
    }
  });
});
