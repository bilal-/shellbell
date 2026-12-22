import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { create } from "@bufbuild/protobuf";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Agent } from "../src/agent.js";
import { ITerm2Backend } from "../src/backends/iterm2/backend.js";
import type { ClientSub } from "../src/backends/iterm2/client.js";
import {
  CoordRangeSchema,
  CoordSchema,
  GetBufferResponseSchema,
  LineContentsSchema,
  NotificationSchema,
  ScreenUpdateNotificationSchema,
  ServerOriginatedMessageSchema,
  WindowedCoordRangeSchema,
} from "../src/backends/iterm2/gen/iterm2_pb.js";
import { BackendRegistry } from "../src/backends/registry.js";
import { loadConfig, paths } from "../src/config.js";
import { loadOrCreateIdentity } from "../src/identity.js";
import { createLogger } from "../src/log.js";
import { FakeClient } from "./fakes/fake-iterm2.js";
import { FakeRelay } from "./fakes/fake-relay.js";
import { fakeNativeDirectHub } from "./fakes/native-direct-hub.js";
import { waitFor } from "./fakes/wait.js";

/** Codex 0.173 idle in an 80x24 iTerm2 tab, as iTerm2 showed it: its last 24 rows. */
const CODEX_IDLE = readFileSync(
  join(import.meta.dirname, "fixtures/agent-screens/codex-0.173-idle-80col.txt"),
  "utf8",
)
  .replace(/\n$/, "")
  .split("\n")
  .map((row) => row.trimEnd())
  .slice(-24);

/** iTerm2 answering screen reads with set rows, or failing them, per session. */
class ScreenClient extends FakeClient {
  screens: Record<string, readonly string[] | "fail"> = {};

  override async request(sub: ClientSub) {
    if (sub.case !== "getBufferRequest") return super.request(sub);
    this.calls.push(sub);
    const rows = this.screens[sub.value.session ?? ""];
    if (rows === "fail") throw new Error("iTerm2 request timeout (getBufferRequest)");
    const lines = rows ?? ["user@host ~ % "];
    return create(ServerOriginatedMessageSchema, {
      id: 1n,
      submessage: {
        case: "getBufferResponse",
        value: create(GetBufferResponseSchema, {
          contents: lines.map((text) => create(LineContentsSchema, { text })),
          cursor: create(CoordSchema, { x: 2, y: 100n + BigInt(lines.length - 1) }),
          windowedCoordRange: create(WindowedCoordRangeSchema, {
            coordRange: create(CoordRangeSchema, { start: create(CoordSchema, { x: 0, y: 100n }) }),
          }),
        }),
      },
    });
  }

  redraw(session: string): void {
    this.emit(
      "notification",
      create(NotificationSchema, {
        screenUpdateNotification: create(ScreenUpdateNotificationSchema, { session }),
      }),
    );
  }
}

describe("Agent: Codex in an iTerm2 tab, its state read off its screen", () => {
  let dir: string;
  let relay: FakeRelay;
  let client: ScreenClient;
  let agent: Agent;
  let logFile: string;
  let rings: string[];

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "sb-iterm-state-"));
    const p = paths(dir);
    const { identity, fp } = loadOrCreateIdentity(p);
    relay = new FakeRelay(fp);
    await relay.start();
    client = new ScreenClient();
    // Codex was already running, idle, when the service started; S2 is a plain shell.
    client.jobNames.S1 = "codex";
    client.titles.S1 = "sb-loop (codex)";
    client.screens.S1 = CODEX_IDLE;
    logFile = join(dir, "agent.log");
    const log = createLogger({ file: logFile, stdout: false, verbose: true });
    const iterm = new ITerm2Backend(client as never, log, { minMs: 60_000 });
    const registry = new BackendRegistry(log);
    registry.add(iterm);
    await iterm.connect();
    // As the service runs: with Claude Code's and Antigravity's hook folders, both empty here.
    for (const sub of ["claude", "agy"]) mkdirSync(join(dir, sub));
    agent = new Agent({
      paths: p,
      config: { ...loadConfig(p), notifyMinCommandMs: 1, idleQuietMs: 300, idleMinActiveMs: 50 },
      identity,
      fp,
      registry,
      log,
      confirm: async () => true,
      appVersion: "test",
      relayUrlOverride: relay.url,
      directFactory: fakeNativeDirectHub().computer,
      claudeStateDir: join(dir, "claude"),
      agyStateDir: join(dir, "agy"),
      conversationRoots: { claude: [join(dir, "cp")], codex: [join(dir, "cs")] },
    });
    rings = [];
    agent.events.on("ring", (ring) => rings.push(`${ring.kind}:${ring.sessionId}`));
    agent.start();
  });

  afterEach(async () => {
    agent.stop();
    await relay.stop();
    rmSync(dir, { recursive: true, force: true });
  });

  const logged = () =>
    readFileSync(logFile, "utf8")
      .split("\n")
      .filter((line) => line.includes('"msg":"screen state"'))
      .map((line) => JSON.parse(line) as Record<string, unknown>);

  it("reads an idle Codex that was running before the service started as idle", async () => {
    await waitFor(() => agent.events.stateOf("iterm2:S1") === "finished");
    // Typing at it and stopping is no quiet spell to ring for.
    client.redraw("S1");
    await new Promise((resolve) => setTimeout(resolve, 100));
    client.redraw("S1");
    await new Promise((resolve) => setTimeout(resolve, 1500));
    expect(rings).toEqual([]);
    expect(agent.events.stateOf("iterm2:S1")).toBe("finished");
    // The debug log says what the screen showed and why, but none of its text.
    await waitFor(() => logged().some((line) => line.verdict === "idle"));
    expect(logged()[0]).toMatchObject({ step: "track", agent: "codex" });
    expect(logged().find((line) => line.verdict === "idle")).toMatchObject({
      read: "ok",
      why: "history-item",
      shown: "idle",
      rows: 24,
    });
    expect(readFileSync(logFile, "utf8")).not.toMatch(/Ask Codex|sb-loop/);
  });

  it("must not ring 'went quiet' for Codex whose screen can't be read, but must for a shell", async () => {
    client.screens.S1 = "fail";
    await waitFor(() => logged().some((line) => line.failure === "error"));
    expect(agent.events.stateOf("iterm2:S1")).toBe("unknown");
    // The owner types at both tabs, then stops.
    for (const session of ["S1", "S2"]) client.redraw(session);
    await new Promise((resolve) => setTimeout(resolve, 100));
    for (const session of ["S1", "S2"]) client.redraw(session);
    await waitFor(() => rings.length > 0);
    await new Promise((resolve) => setTimeout(resolve, 1500));
    expect(rings).toEqual(["idle:iterm2:S2"]);
    // A failed read after a redraw is tried again: once iTerm2 answers, Codex shows idle.
    client.screens.S1 = CODEX_IDLE;
    await waitFor(() => agent.events.stateOf("iterm2:S1") === "finished", 8000);
  }, 15_000);
});
