import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HerdrBackend } from "../src/backends/herdr/backend.js";
import { HerdrClient } from "../src/backends/herdr/client.js";
import { herdrTranscriptReference } from "../src/backends/herdr/conversation.js";
import type {
  AgentSessionInfo,
  PaneInfo,
  SessionSnapshotResult,
} from "../src/backends/herdr/types.js";
import { BackendRegistry } from "../src/backends/registry.js";
import type { BackendEvent } from "../src/backends/types.js";
import { createLogger, type Logger } from "../src/log.js";
import { protobuf } from "./fakes/antigravity-db.js";
import { FakeHerdr } from "./fakes/fake-herdr.js";
import { waitFor } from "./fakes/wait.js";

const ref: AgentSessionInfo = {
  source: "herdr:claude",
  agent: "claude",
  kind: "id",
  value: "session-one",
};
describe("Herdr integration reference validation", () => {
  it("accepts only explicit supported agent identities", () => {
    expect(herdrTranscriptReference(ref)).toEqual({
      agent: "claude",
      kind: "id",
      value: "session-one",
    });
    expect(
      herdrTranscriptReference({
        source: "herdr:codex",
        agent: "codex",
        kind: "path",
        value: "/test/rollout.jsonl",
      }),
    ).toEqual({ agent: "codex", kind: "path", value: "/test/rollout.jsonl" });
  });
  it.each([
    null,
    undefined,
    [],
    "claude",
    {},
    { ...ref, source: "screen" },
    { ...ref, agent: "unknown" },
    { ...ref, kind: "folder" },
    { ...ref, value: "../other" },
    { ...ref, value: "" },
    { ...ref, value: "x".repeat(257) },
    { ...ref, kind: "path", value: "relative.jsonl" },
    { ...ref, kind: "path", value: "/test/config.json" },
    { ...ref, kind: "path", value: "/test/\nprivate.jsonl" },
    { ...ref, kind: "path", value: "/test/../private.jsonl" },
    { ...ref, kind: "path", value: "/test//private.jsonl" },
    { ...ref, kind: "path", value: "/test/./private.jsonl" },
    { ...ref, kind: "path", value: "/test/\u0085private.jsonl" },
    { ...ref, kind: "path", value: "/test/\ud800private.jsonl" },
  ])("rejects missing or ambiguous native metadata %#", (value) => {
    expect(herdrTranscriptReference(value)).toBeNull();
  });
});

describe("Herdr conversation identity lifetime", () => {
  let server: FakeHerdr;
  let backend: HerdrBackend;
  let snapshot: SessionSnapshotResult;
  let pane: PaneInfo;
  let processProof: (file?: string, args?: readonly string[]) => Promise<string>;
  const events: BackendEvent[] = [];
  const signal = () => new AbortController().signal;
  const proof = () => backend.conversationReference("term_a", signal());
  beforeEach(async () => {
    snapshot = JSON.parse(
      readFileSync(join(import.meta.dirname, "fixtures/herdr-session-snapshot.json"), "utf8"),
    ).result;
    pane = snapshot.snapshot.panes.find((p) => p.terminal_id === "term_a")!;
    pane.agent_session = { ...ref };
    server = new FakeHerdr();
    server.reply("ping", () => ({ type: "pong", version: "0.9.5", protocol: 20 }));
    server.reply("session.snapshot", () => structuredClone(snapshot));
    server.reply("pane.get", () => ({ type: "pane_info", pane: structuredClone(pane) }));
    await server.start();
    processProof = async () => "4100 Sat Oct 24 04:16:59 2026\n5100 Sat Oct 24 04:16:59 2026\n";
    const log = createLogger({ stdout: false });
    backend = new HerdrBackend({
      client: new HerdrClient({ log, socketPath: server.path, requestTimeoutMs: 500 }),
      log,
      syncDebounceMs: 10,
      reconnectMs: 10,
      hostAppPollMs: 0,
      hostApps: async () => [],
      processBinding: {
        claudeDirs: [join(server.dir, "claude")],
        antigravityDir: join(server.dir, "agy"),
        run: async (file, args) => processProof(file, args),
      },
      mouse: {
        available: false,
        configure: async () => {},
        close: () => {},
        click: async () => {},
      },
    });
    events.length = 0;
    backend.on((event) => events.push(event));
    await backend.connect();
  });
  afterEach(async () => {
    await backend?.close();
    await server?.stop();
  });

  async function update(reference: AgentSessionInfo | null) {
    const before = events.filter((e) => e.type === "conversation-changed").length;
    pane.agent_session = reference;
    pane.revision++;
    server.pushEvent("pane_updated", { pane: structuredClone(pane) });
    await waitFor(() => events.filter((e) => e.type === "conversation-changed").length > before);
  }

  function backgroundConversation() {
    const original = "751d88e5-1e9c-437f-92d4-27fa084a5c0c";
    const current = "ac41fdcd-1d9a-4a5c-9a5f-4d8aad79650d";
    const directory = join(server.dir, "claude", "sessions");
    mkdirSync(directory, { recursive: true });
    writeFileSync(
      join(directory, "4100.json"),
      JSON.stringify({
        pid: 4100,
        procStart: "Sat Oct 24 04:16:59 2026",
        sessionId: original,
        kind: "interactive",
        parkedJobId: "job-one",
      }),
    );
    writeFileSync(
      join(directory, "5100.json"),
      JSON.stringify({
        pid: 5100,
        procStart: "Sat Oct 24 04:16:59 2026",
        sessionId: current,
        kind: "bg",
        jobId: "job-one",
      }),
    );
    pane.agent_session = { ...ref, value: original };
    server.reply("pane.process_info", () => ({
      type: "pane_process_info",
      process_info: { pane_id: pane.pane_id, foreground_processes: [{ pid: 4100 }] },
    }));
    return { original, current };
  }

  it("follows the Antigravity conversation the pane's agent holds open, not a background task's", async () => {
    const interactive = "0a000000-0000-4000-8000-000000000001";
    const background = "9eaa690c-0000-4000-8000-000000000002";
    const presence = join(server.dir, "agy", "presence");
    // Herdr's hook names the background task's conversation, which holds no presence lock.
    pane.agent = "agy";
    pane.agent_session = {
      source: "herdr:antigravity_cli",
      agent: "agy",
      kind: "id",
      value: background,
    };
    server.reply("pane.process_info", () => ({
      type: "pane_process_info",
      process_info: {
        pane_id: pane.pane_id,
        foreground_processes: [
          { pid: 4100, name: "agy" },
          { pid: 4101, name: "node" },
        ],
      },
    }));
    const lsof: string[] = [];
    let held = [interactive];
    processProof = async (file, args) => {
      if (file !== "lsof") return "";
      lsof.push(args?.at(-2) ?? "");
      return held.map((id) => `p4100\nn${presence}/${id}.lock\n`).join("");
    };
    const first = await proof();
    expect(first).toMatchObject({ agent: "agy", kind: "id", value: interactive });
    // Only the agent's own process is listed, not its helpers.
    expect(lsof).toEqual(["4100"]);
    expect(JSON.stringify(await backend.listSessions())).not.toContain(interactive);
    // Herdr's report is kept as the native identity; a lock on that conversation agrees with it.
    held = [background];
    expect((await proof())?.value).toBe(background);
    // Two locks can't say which conversation is on screen: Herdr's report stands.
    held = [interactive, background];
    expect((await proof())?.value).toBe(background);
    // The same process between turns, holding no lock for a moment: the one it last held.
    held = [interactive];
    expect((await proof())?.value).toBe(interactive);
    held = [];
    expect((await proof())?.value).toBe(interactive);
    // Another process that holds none, such as an older Antigravity: Herdr's report stands once
    // no parent has claimed it for a while, as a subagent's parent would.
    server.reply("pane.process_info", () => ({
      type: "pane_process_info",
      process_info: { pane_id: pane.pane_id, foreground_processes: [{ pid: 4200, name: "agy" }] },
    }));
    expect((await proof())?.value).toBe(interactive);
    Reflect.get(Reflect.get(backend, "antigravity"), "opts").unlinkedMs = 0;
    expect((await proof())?.value).toBe(background);
  });

  describe("Antigravity subagents", () => {
    const main = "0a000000-0000-4000-8000-000000000001";
    const children = [
      "0b000000-0000-4000-8000-000000000002",
      "0c000000-0000-4000-8000-000000000003",
      "0d000000-0000-4000-8000-000000000004",
    ];
    const reports = (value: string): AgentSessionInfo => ({
      source: "herdr:antigravity_cli",
      agent: "agy",
      kind: "id",
      value,
    });
    let held: string[];
    let lsof: number;
    const changes = () => events.filter((e) => e.type === "conversation-changed").length;
    function agyPane(pid = 4100) {
      pane.agent = "agy";
      server.reply("pane.process_info", () => ({
        type: "pane_process_info",
        process_info: { pane_id: pane.pane_id, foreground_processes: [{ pid, name: "agy" }] },
      }));
    }
    beforeEach(() => {
      held = [main];
      lsof = 0;
      const presence = join(server.dir, "agy", "presence");
      processProof = async (file) => {
        if (file !== "lsof") return "";
        lsof++;
        return held.map((id) => `p4100\nn${presence}/${id}.lock\n`).join("");
      };
    });
    /** Herdr names another conversation, as its hook does for each subagent turn. */
    async function names(value: string) {
      const before = lsof;
      pane.agent_session = reports(value);
      pane.revision++;
      server.pushEvent("pane_updated", { pane: structuredClone(pane) });
      // The report only asks for new proof; the proof itself reads the agent's locks again.
      await waitFor(() => lsof > before);
      await waitFor(() => !Reflect.get(backend, "antigravityReproving").size);
    }

    it("keeps the conversation the agent holds while Herdr names its subagents", async () => {
      agyPane();
      pane.agent_session = reports(children[0]!);
      const first = await proof();
      expect(first).toMatchObject({ agent: "agy", kind: "id", value: main });
      expect(first?.background).toBeUndefined();
      const before = changes();
      for (let turn = 0; turn < 9; turn++) {
        // Now and then the agent holds no lock for a moment, or Herdr names the main one.
        held = turn % 3 === 1 ? [] : [main];
        await names(turn % 4 === 3 ? main : children[turn % children.length]!);
        expect(await proof()).toEqual(first);
      }
      expect(changes()).toBe(before);
    });

    it("keeps the proven conversation across a resync while Herdr names a subagent", async () => {
      agyPane();
      pane.agent_session = reports(children[0]!);
      expect((await proof())?.value).toBe(main);
      const stored = () => Reflect.get(backend, "panes").get("term_a").conversation?.value;
      const settled = () => events.filter((e) => e.type === "conversation-settled").length;
      const before = settled();
      pane.agent_session = reports(children[1]!);
      server.pushEvent("pane_moved", { pane_id: pane.pane_id });
      await waitFor(() => settled() > before);
      expect(stored()).toBe(main);
      expect((await proof())?.value).toBe(main);
    });

    it("proves a report that comes in while an earlier proof is under way", async () => {
      agyPane();
      pane.agent_session = reports(children[0]!);
      expect((await proof())?.value).toBe(main);
      const before = changes();
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const presence = join(server.dir, "agy", "presence");
      let reads = 0;
      processProof = async (file) => {
        if (file !== "lsof") return "";
        // The first proof reads the locks before `/new`, then waits.
        const now = held;
        if (++reads === 1) await gate;
        return now.map((id) => `p4100\nn${presence}/${id}.lock\n`).join("");
      };
      pane.agent_session = reports(children[1]!);
      pane.revision++;
      server.pushEvent("pane_updated", { pane: structuredClone(pane) });
      await waitFor(() => reads === 1);
      const fresh = "0e000000-0000-4000-8000-000000000005";
      held = [fresh];
      pane.agent_session = reports(fresh);
      pane.revision++;
      server.pushEvent("pane_updated", { pane: structuredClone(pane) });
      await new Promise((resolve) => setTimeout(resolve, 50));
      release();
      await waitFor(() => changes() > before);
      expect((await proof())?.value).toBe(fresh);
    });

    it("rebinds when the pane's agent starts a new top-level conversation", async () => {
      agyPane();
      pane.agent_session = reports(children[0]!);
      const first = await proof();
      expect(first?.value).toBe(main);
      const before = changes();
      // `/new`: the agent releases its lock and takes the new conversation's.
      const fresh = "0e000000-0000-4000-8000-000000000005";
      held = [fresh];
      await names(fresh);
      await waitFor(() => changes() > before);
      const next = await proof();
      expect(next?.value).toBe(fresh);
      expect(next?.owner).not.toBe(first?.owner);
    });

    it("follows a subagent's conversation to its top-level parent when no lock proves one", async () => {
      // No process holds a lock, such as an older Antigravity: only Herdr's report is evidence.
      agyPane(4200);
      held = [];
      const conversations = join(server.dir, "agy", "conversations");
      mkdirSync(conversations, { recursive: true });
      const middle = children[1]!;
      const invoke = (child: string) =>
        protobuf([
          [5, [[4, [[2, "invoke_subagent"]]]]],
          [140, [[2, [[6, [[2, [[2, [[1, child]]]]]]]]]]],
        ]);
      const write = (id: string, child: string) => {
        const db = new DatabaseSync(join(conversations, `${id}.db`));
        db.exec(
          "CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_payload BLOB)",
        );
        db.prepare("INSERT INTO steps VALUES (?, ?, ?, ?)").run(1, 132, 3, invoke(child));
        db.close();
      };
      // A subagent of a subagent: the child's parent is itself a child of the main one.
      write(main, middle);
      write(middle, children[2]!);
      pane.agent_session = reports(children[2]!);
      expect((await proof())?.value).toBe(main);
      pane.agent_session = reports(middle);
      expect((await proof())?.value).toBe(main);
      // A top-level conversation is its own.
      pane.agent_session = reports(main);
      expect((await proof())?.value).toBe(main);
      // One no conversation created is a new top-level one, once no parent has claimed it for a
      // while: a parent may record its subagent's id only just after the subagent starts.
      Reflect.get(Reflect.get(backend, "antigravity"), "opts").unlinkedMs = 150;
      pane.agent_session = reports(children[0]!);
      expect((await proof())?.value).toBe(main);
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect((await proof())?.value).toBe(children[0]);
    });

    function conversations() {
      const dir = join(server.dir, "agy", "conversations");
      mkdirSync(dir, { recursive: true });
      const invoke = (child: string) =>
        protobuf([
          [5, [[4, [[2, "invoke_subagent"]]]]],
          [140, [[2, [[6, [[2, [[2, [[1, child]]]]]]]]]]],
        ]);
      return (id: string, ...kids: string[]) => {
        const db = new DatabaseSync(join(dir, `${id}.db`));
        db.exec(
          "CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_payload BLOB)",
        );
        db.exec("DELETE FROM steps");
        for (const [index, kid] of kids.entries())
          db.prepare("INSERT INTO steps VALUES (?, ?, ?, ?)").run(index + 1, 132, 3, invoke(kid));
        db.close();
      };
    }

    it("keeps the bound conversation while a reported subagent's parent hasn't recorded it yet", async () => {
      agyPane(4200);
      held = [];
      const write = conversations();
      write(main);
      pane.agent_session = reports(main);
      const first = await proof();
      expect(first?.value).toBe(main);
      const before = changes();
      // Herdr hears the subagent's hook before its parent commits the step that names it.
      pane.agent_session = reports(children[0]!);
      pane.revision++;
      server.pushEvent("pane_updated", { pane: structuredClone(pane) });
      expect((await proof())?.value).toBe(main);
      // The parent commits a moment later: found at once, not after a cached "no parent".
      write(main, children[0]!);
      expect((await proof())?.value).toBe(main);
      await waitFor(() => !Reflect.get(backend, "antigravityReproving").size);
      expect(changes()).toBe(before);
      expect((await proof())?.owner).toBe(first?.owner);
    });

    it("never adopts an intermediate subagent when the parent chain is deeper than it follows", async () => {
      agyPane(4200);
      held = [];
      const write = conversations();
      const chain = Array.from(
        { length: 6 },
        (_, index) => `0f000000-0000-4000-8000-00000000001${index}`,
      );
      write(main, chain[0]!);
      for (let index = 0; index < chain.length - 1; index++)
        write(chain[index]!, chain[index + 1]!);
      write(chain.at(-1)!);
      pane.agent_session = reports(main);
      expect((await proof())?.value).toBe(main);
      pane.agent_session = reports(chain.at(-1)!);
      expect((await proof())?.value).toBe(main);
      // Nothing bound yet: no ancestor four links up is taken for the top-level conversation.
      const parents = Reflect.get(Reflect.get(backend, "antigravity"), "parents");
      expect(await parents.topLevel(chain.at(-1)!)).toEqual({ kind: "unknown" });
      expect(await parents.topLevel(chain[0]!)).toEqual({ kind: "parent", id: main });
      expect(await parents.topLevel(main)).toEqual({ kind: "own" });
    });

    it("doesn't let a proof finished after a newer /new bring the older conversation back", async () => {
      agyPane();
      pane.agent_session = reports(main);
      expect((await proof())?.value).toBe(main);
      const presence = join(server.dir, "agy", "presence");
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let reads = 0;
      processProof = async (file) => {
        if (file !== "lsof") return "";
        const now = held;
        // The slow proof read the main conversation's lock, then waits.
        if (++reads === 1) await gate;
        return now.map((id) => `p4100\nn${presence}/${id}.lock\n`).join("");
      };
      const slow = proof();
      await waitFor(() => reads === 1);
      // `/new` meanwhile, proved by a newer proof.
      const fresh = "0e000000-0000-4000-8000-000000000005";
      held = [fresh];
      pane.agent_session = reports(fresh);
      expect((await proof())?.value).toBe(fresh);
      release();
      expect(await slow).toBeNull();
      // Between turns the agent holds no lock: the conversation it last proved is the new one.
      held = [];
      expect((await proof())?.value).toBe(fresh);
    });

    it("lets no older proof stand after a newer one, even one that changed nothing", async () => {
      agyPane();
      pane.agent_session = reports(main);
      const first = await proof();
      expect(first?.value).toBe(main);
      const presence = join(server.dir, "agy", "presence");
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let reads = 0;
      processProof = async (file) => {
        if (file !== "lsof") return "";
        const now = held;
        if (++reads === 1) await gate;
        return now.map((id) => `p4100\nn${presence}/${id}.lock\n`).join("");
      };
      // The slow proof sees another conversation's lock for a moment.
      held = [children[0]!];
      const slow = proof();
      await waitFor(() => reads === 1);
      held = [main];
      expect((await proof())?.owner).toBe(first?.owner);
      release();
      expect(await slow).toBeNull();
      expect((await proof())?.owner).toBe(first?.owner);
    });
  });

  it("resolves a parked Claude conversation without replacing Herdr's native identity", async () => {
    const { original, current } = backgroundConversation();
    const first = await proof();
    expect(first).toMatchObject({ agent: "claude", kind: "id", value: current });
    expect(first?.owner).toContain("claude-background:4100:");
    expect(await proof()).toEqual(first);
    // A native update still names the original interactive session.
    const screens = events.filter((event) => event.type === "screen-changed").length;
    pane.revision++;
    server.pushEvent("pane_updated", { pane: structuredClone(pane) });
    await waitFor(() => events.filter((event) => event.type === "screen-changed").length > screens);
    expect((await proof())?.value).toBe(current);
    expect(pane.agent_session?.value).toBe(original);
    expect(JSON.stringify(await backend.listSessions())).not.toContain(current);
  });

  it("rejects background process proof completed after the native pane was replaced", async () => {
    backgroundConversation();
    let release!: (value: string) => void;
    let started = false;
    processProof = () => {
      started = true;
      return new Promise((resolve) => {
        release = resolve;
      });
    };
    const pending = proof();
    await waitFor(() => started);
    const changes = events.filter((event) => event.type === "conversation-changed").length;
    pane.agent_session = { ...ref, value: "replacement-session" };
    pane.revision++;
    server.pushEvent("pane_updated", { pane: structuredClone(pane) });
    await waitFor(
      () => events.filter((event) => event.type === "conversation-changed").length > changes,
    );
    release("4100 Sat Oct 24 04:16:59 2026\n5100 Sat Oct 24 04:16:59 2026\n");
    expect(await pending).toBeNull();
  });

  it("rechecks the exact pane while keeping private identities out of session lists", async () => {
    const first = await proof();
    expect(first).toMatchObject({ agent: "claude", kind: "id", value: "session-one" });
    expect(await proof()).toEqual(first);
    expect(server.called("pane.get").at(-1)?.params).toEqual({ pane_id: pane.pane_id });
    expect(JSON.stringify(await backend.listSessions())).not.toContain("session-one");
    expect(JSON.stringify(events)).not.toContain("session-one");
  });

  it("reports whether the agent waits from the same fresh read, ahead of any event", async () => {
    pane.agent_status = "working";
    expect(await proof()).toMatchObject({ value: "session-one", waiting: false });
    const states = events.filter((e) => e.type === "agent-state").length;
    // A permission prompt appears; no event has reached Shellbell yet.
    pane.agent_status = "blocked";
    expect(await proof()).toMatchObject({ value: "session-one", waiting: true });
    expect(events.filter((e) => e.type === "agent-state")).toHaveLength(states);
    // A state Herdr can't name says nothing either way, so the screen is checked instead.
    pane.agent_status = "unknown";
    expect((await proof())?.waiting).toBeUndefined();
    pane.agent_status = "something-new";
    expect((await proof())?.waiting).toBeUndefined();
  });

  it("does not let ordinary output invalidate an in-flight identity check", async () => {
    const first = await proof();
    const frozen = structuredClone(pane);
    server.reply("pane.get", () => ({ type: "pane_info", pane: frozen }));
    const count = server.called("pane.get").length;
    const release = server.gate("pane.get");
    const pending = proof();
    await waitFor(() => server.called("pane.get").length > count);
    pane.revision++;
    server.pushEvent("pane_updated", { pane: structuredClone(pane) });
    await waitFor(() => events.some((e) => e.type === "screen-changed"));
    release();
    expect(await pending).toEqual(first);
  });

  it("changes ownership across clear/resume even when the explicit session returns to the same id", async () => {
    const first = await proof();
    await update(null);
    expect(await proof()).toBeNull();
    await update({ ...ref });
    const resumed = await proof();
    expect(resumed?.value).toBe(first?.value);
    expect(resumed?.owner).not.toBe(first?.owner);
  });

  it("drops a late pane response after a newer explicit identity event", async () => {
    const frozen = structuredClone(pane);
    server.reply("pane.get", () => ({ type: "pane_info", pane: frozen }));
    const release = server.gate("pane.get");
    const pending = proof();
    await waitFor(() => server.called("pane.get").length === 1);
    await update({ ...ref, value: "session-two" });
    release();
    expect(await pending).toBeNull();
    server.reply("pane.get", () => ({ type: "pane_info", pane: structuredClone(pane) }));
    expect(await proof()).toMatchObject({ value: "session-two" });
  });

  it("does not let an old snapshot revert a freshly verified identity", async () => {
    const before = server.called("session.snapshot").length;
    const titleEvents = events.filter((e) => e.type === "title-changed").length;
    pane.foreground_cwd = "/test/held-snapshot";
    const frozen = structuredClone(snapshot);
    server.reply("session.snapshot", () => frozen);
    const release = server.gate("session.snapshot");
    server.pushEvent("workspace_renamed", { workspace_id: pane.workspace_id });
    await waitFor(() => server.called("session.snapshot").length > before);
    pane.agent_session = { ...ref, value: "session-two" };
    const current = await proof();
    expect(current?.value).toBe("session-two");
    release();
    await waitFor(() => events.filter((e) => e.type === "title-changed").length > titleEvents);
    expect(await proof()).toEqual(current);
  });

  it("ends the transport generation across reconnect even for an identical session id", async () => {
    const first = await proof();
    server.dropStreams();
    await waitFor(() => events.some((e) => e.type === "session-removed"));
    await vi.waitFor(async () => expect(await proof()).not.toBeNull());
    const next = await proof();
    expect(next?.value).toBe(first?.value);
    expect(next?.owner).not.toBe(first?.owner);
  });

  it("withholds proof after a lifecycle hint until its fresh snapshot settles", async () => {
    const first = await proof();
    const reads = server.called("pane.get").length;
    const changes = events.filter((e) => e.type === "conversation-changed").length;
    const releaseRead = server.gate("pane.get");
    const pending = proof();
    await waitFor(() => server.called("pane.get").length > reads);
    const releaseSnapshot = server.gate("session.snapshot");
    server.pushEvent("pane_moved", { pane_id: pane.pane_id });
    await waitFor(() => events.filter((e) => e.type === "conversation-changed").length > changes);
    releaseRead();
    expect(await pending).toBeNull();
    expect(await proof()).toBeNull();
    expect(server.called("pane.get").length).toBe(reads + 1);
    releaseSnapshot();
    await vi.waitFor(async () => expect(await proof()).not.toBeNull());
    expect((await proof())?.owner).not.toBe(first?.owner);
  });

  it.each(["hint", "reconnect"])(
    "says proofs are available again once the snapshot and replay settle (%s)",
    async (mode) => {
      await proof();
      const settled = () => events.filter((e) => e.type === "conversation-settled").length;
      const before = settled();
      const release = server.gate("session.snapshot");
      if (mode === "hint") server.pushEvent("pane_moved", { pane_id: pane.pane_id });
      else server.dropStreams();
      await waitFor(() =>
        events.some(
          (e) => e.type === (mode === "hint" ? "conversation-changed" : "session-removed"),
        ),
      );
      expect(await proof()).toBeNull();
      expect(settled()).toBe(before);
      release();
      await waitFor(() => settled() > before);
      // At the moment it says so, a fresh proof succeeds: no fixed retry wait is needed.
      expect(await proof()).not.toBeNull();
    },
  );

  it("settles a new tab's resync once, after the stream it needs is rebuilt", async () => {
    await proof();
    const count = (type: BackendEvent["type"]) => events.filter((e) => e.type === type).length;
    const settled = count("conversation-settled");
    const changed = count("conversation-changed");
    const subscribes = server.called("events.subscribe").length;
    // A tab opens with a pane of its own: the snapshot shows it, so the stream must be rebuilt.
    const added = structuredClone(pane);
    added.pane_id = "pane-new";
    added.terminal_id = "term_new";
    added.agent_session = null;
    snapshot.snapshot.panes.push(added);
    server.pushEvent("tab_created", { tab_id: added.tab_id });
    await waitFor(() => server.called("events.subscribe").length > subscribes);
    await waitFor(() => count("conversation-settled") > settled);
    await new Promise((resolve) => setTimeout(resolve, 100));
    // Said once, when proofs work again: not between the snapshot and the rebuild, which would
    // let every reader re-read its chat only to lose it again.
    expect(count("conversation-settled") - settled).toBe(1);
    expect(await proof()).not.toBeNull();
    expect(count("conversation-changed")).toBeGreaterThan(changed);
  });

  it("proves conversations again after a reconnect that drops a queued stream rebuild", async () => {
    await proof();
    // A new pane shows in a snapshot, queuing a rebuild; the connection drops before it runs.
    const added = structuredClone(pane);
    added.pane_id = "pane-new";
    added.terminal_id = "term_new";
    added.agent_session = null;
    snapshot.snapshot.panes.push(added);
    let dropped = false;
    server.reply("session.snapshot", () => {
      // Drop just after this answer, inside the rebuild's debounce.
      if (!dropped) {
        dropped = true;
        setTimeout(() => server.dropStreams(), 2);
      }
      return structuredClone(snapshot);
    });
    server.pushEvent("workspace_renamed", { workspace_id: pane.workspace_id });
    await waitFor(() => events.some((e) => e.type === "session-removed"));
    // Reconnected, with the same panes in every snapshot: nothing else is coming to rebuild.
    await vi.waitFor(async () => expect(await proof()).not.toBeNull(), { timeout: 3000 });
  });

  it("publishes an invalidation when a fresh snapshot changes the explicit identity", async () => {
    const first = await proof();
    pane.agent_session = { ...ref, value: "session-two" };
    server.pushEvent("workspace_renamed", { workspace_id: pane.workspace_id });
    await waitFor(() => events.some((e) => e.type === "conversation-changed"));
    const next = await proof();
    expect(next?.value).toBe("session-two");
    expect(next?.owner).not.toBe(first?.owner);
  });

  it.each([0, 2])(
    "keeps verified identity when an event revision is %s behind its probe",
    async (behind) => {
      const old = structuredClone(pane);
      pane.revision += 4;
      pane.agent_session = { ...ref, value: "session-two" };
      const current = await proof();
      const changes = events.filter((event) => event.type === "conversation-changed").length;
      server.pushEvent("pane_updated", { pane: { ...old, revision: pane.revision - behind } });
      await waitFor(() => events.some((event) => event.type === "screen-changed"));
      expect(events.filter((event) => event.type === "conversation-changed")).toHaveLength(changes);
      expect(await proof()).toEqual(current);
    },
  );

  it("ignores equal-revision identity replay, but still discovers a change in a fresh probe", async () => {
    const first = await proof();
    const changes = events.filter((event) => event.type === "conversation-changed").length;
    const screens = events.filter((event) => event.type === "screen-changed").length;
    pane.agent_session = { ...ref, value: "session-two" };
    server.pushEvent("pane_updated", { pane: structuredClone(pane) });
    server.pushEvent("pane.scroll_changed", {
      pane_id: pane.pane_id,
      scroll: { offset_from_bottom: 1, max_offset_from_bottom: 2 },
    });
    await waitFor(() => events.filter((event) => event.type === "screen-changed").length > screens);
    expect(events.filter((event) => event.type === "conversation-changed")).toHaveLength(changes);
    const next = await proof();
    expect(next?.value).toBe("session-two");
    expect(next?.owner).not.toBe(first?.owner);
  });

  it("lets the registry invalidate a discovery once, then returns its fresh ownership", async () => {
    const registry = new BackendRegistry(createLogger({ stdout: false }));
    registry.add(backend);
    expect(await registry.conversationReference("herdr:term_a", signal())).toMatchObject({
      value: "session-one",
    });
    pane.agent_session = { ...ref, value: "session-two" };
    expect(await registry.conversationReference("herdr:term_a", signal())).toBeNull();
    expect(await registry.conversationReference("herdr:term_a", signal())).toMatchObject({
      value: "session-two",
    });
  });

  it("drops an older response when two native probes finish out of order", async () => {
    const old = structuredClone(pane);
    const reads = server.called("pane.get").length;
    const release = server.gate("pane.get", true);
    const slow = proof();
    await waitFor(() => server.called("pane.get").length > reads);
    pane.agent_session = { ...ref, value: "session-two" };
    pane.revision++;
    expect(await proof()).toMatchObject({ value: "session-two" });
    server.reply("pane.get", () => ({ type: "pane_info", pane: old }));
    release();
    expect(await slow).toBeNull();
  });

  it("keeps dropped bootstrap events uncertain until a newer snapshot settles", async () => {
    await backend.close();
    backend.on((event) => events.push(event));
    const warn = vi.spyOn(Reflect.get(backend, "log") as Logger, "warn");
    const subscriptions = server.called("events.subscribe").length;
    const releaseSubscribe = server.gate("events.subscribe", true);
    const connecting = backend.connect();
    await waitFor(() => server.called("events.subscribe").length > subscriptions);
    const snapshots = server.called("session.snapshot").length;
    const releaseBootstrap = server.gate("session.snapshot", true);
    releaseSubscribe();
    await waitFor(() => server.called("session.snapshot").length > snapshots);
    const releaseNext = server.gate("session.snapshot");
    const ordinary = `${JSON.stringify({ event: "pane_updated", data: { pane: structuredClone(pane) } })}\n`;
    server.pushRaw(
      ordinary.repeat(1000) +
        JSON.stringify({ event: "pane_exited", data: { pane_id: pane.pane_id } }) +
        "\n",
    );
    await waitFor(() =>
      warn.mock.calls.some(([message]) => message.includes("bootstrap event buffer overflowed")),
    );
    releaseBootstrap();
    await connecting;
    expect(await proof()).toBeNull();
    releaseNext();
    await vi.waitFor(async () => expect(await proof()).not.toBeNull());
    warn.mockRestore();
  });

  it.each(["0.9.4", "dev-unknown", "0.9.5-rc.1", "0.9.5-dev", "0.9.5+unknown"])(
    "does not accept identities from an unqualified %s server",
    async (version) => {
      await backend.close();
      server.reply("ping", () => ({ type: "pong", version, protocol: 20 }));
      await backend.connect();
      expect(await proof()).toBeNull();
    },
  );

  it("discards a pending native response after its stream disconnects", async () => {
    const release = server.gate("pane.get");
    const pending = proof();
    await waitFor(() => server.called("pane.get").length > 0);
    server.dropStreams();
    await waitFor(() => events.some((event) => event.type === "session-removed"));
    release();
    expect(await pending).toBeNull();
  });

  it("changes owner when a pane disappears and reappears with the same ids", async () => {
    const first = await proof();
    const panes = snapshot.snapshot.panes;
    snapshot.snapshot.panes = panes.filter((p) => p.terminal_id !== "term_a");
    server.pushEvent("pane_closed", { pane_id: pane.pane_id });
    await waitFor(() =>
      events.some((event) => event.type === "session-removed" && event.sessionId === "term_a"),
    );
    snapshot.snapshot.panes = panes;
    server.pushEvent("pane_created", { pane_id: pane.pane_id });
    await vi.waitFor(async () => expect(await proof()).toMatchObject({ value: "session-one" }));
    expect((await proof())?.owner).not.toBe(first?.owner);
  });

  it("allows a native revision reset after a possibly replacing lifecycle event", async () => {
    const first = await proof();
    pane.revision = 0;
    pane.agent_session = { ...ref, value: "replacement-session" };
    server.pushEvent("pane_exited", { pane_id: pane.pane_id });
    await waitFor(() => events.some((event) => event.type === "conversation-changed"));
    await vi.waitFor(async () =>
      expect(await proof()).toMatchObject({ value: "replacement-session" }),
    );
    expect((await proof())?.owner).not.toBe(first?.owner);
  });

  it("does not let a held snapshot undo a probe that confirmed the unchanged identity", async () => {
    const first = await proof();
    const frozen = structuredClone(snapshot);
    const entry = frozen.snapshot.panes.find((p) => p.terminal_id === "term_a")!;
    entry.agent_session = { ...ref, value: "intermediate-session" };
    entry.foreground_cwd = "/test/intermediate-snapshot";
    server.reply("session.snapshot", () => frozen);
    const snapshots = server.called("session.snapshot").length;
    const titles = events.filter((event) => event.type === "title-changed").length;
    const release = server.gate("session.snapshot");
    server.pushEvent("workspace_renamed", { workspace_id: pane.workspace_id });
    await waitFor(() => server.called("session.snapshot").length > snapshots);
    expect(await proof()).toEqual(first);
    release();
    await waitFor(() => events.filter((event) => event.type === "title-changed").length > titles);
    expect(await proof()).toEqual(first);
  });

  it("accepts a reset identity even if a late old event raises the general screen revision", async () => {
    const old = structuredClone(pane);
    pane.revision = 0;
    pane.agent_session = { ...ref, value: "reset-session" };
    const snapshots = server.called("session.snapshot").length;
    const screens = events.filter((event) => event.type === "screen-changed").length;
    const release = server.gate("session.snapshot");
    server.pushEvent("pane_exited", { pane_id: pane.pane_id });
    await waitFor(() => server.called("session.snapshot").length > snapshots);
    server.pushEvent("pane_updated", { pane: { ...old, revision: old.revision + 1 } });
    await waitFor(() => events.filter((event) => event.type === "screen-changed").length > screens);
    release();
    await vi.waitFor(async () => expect(await proof()).toMatchObject({ value: "reset-session" }));
  });

  it.each(["pane", "terminal", "revision"])(
    "refuses mismatching %s identity in the reply",
    async (part) => {
      server.reply("pane.get", () => ({
        type: "pane_info",
        pane: {
          ...pane,
          ...(part === "pane"
            ? { pane_id: "other" }
            : part === "terminal"
              ? { terminal_id: "other" }
              : { revision: -1 }),
        },
      }));
      expect(await proof()).toBeNull();
    },
  );

  it("cancels an outstanding native proof and never guesses from title/cwd", async () => {
    server.silence("pane.get");
    const controller = new AbortController();
    const pending = backend.conversationReference("term_a", controller.signal);
    await waitFor(() => server.called("pane.get").length > 0);
    controller.abort();
    expect(await pending).toBeNull();
    server.reply("pane.get", () => ({
      type: "pane_info",
      pane: {
        ...pane,
        agent_session: undefined,
        agent: "claude",
        title: "Claude Code",
        cwd: "/test/same-folder",
      },
    }));
    expect(await proof()).toBeNull();
  });
});
