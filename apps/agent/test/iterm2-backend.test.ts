import { create } from "@bufbuild/protobuf";
import { describe, expect, it, vi } from "vitest";
import { ITerm2Backend } from "../src/backends/iterm2/backend.js";
import type { ClientSub } from "../src/backends/iterm2/client.js";
import {
  CreateTabResponseSchema,
  FocusChangedNotificationSchema,
  LayoutChangedNotificationSchema,
  ListSessionsResponse_TabSchema,
  ListSessionsResponse_WindowSchema,
  ListSessionsResponseSchema,
  NewSessionNotificationSchema,
  NotificationSchema,
  PromptNotificationCommandEndSchema,
  PromptNotificationCommandStartSchema,
  PromptNotificationPromptSchema,
  PromptNotificationSchema,
  ScreenUpdateNotificationSchema,
  type ServerOriginatedMessage,
  ServerOriginatedMessageSchema,
  SessionSummarySchema,
  SizeSchema,
  type SplitTreeNode,
  SplitTreeNode_SplitTreeLinkSchema,
  SplitTreeNodeSchema,
  TerminateSessionNotificationSchema,
  VariableChangedNotificationSchema,
} from "../src/backends/iterm2/gen/iterm2_pb.js";
import { BackendRegistry } from "../src/backends/registry.js";
import { BackendUnavailable } from "../src/backends/types.js";
import { createLogger } from "../src/log.js";

import { FakeClient, layout } from "./fakes/fake-iterm2.js";
import { waitFor } from "./fakes/wait.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

function holdReply(client: FakeClient, matches: (sub: ClientSub) => boolean) {
  const started = deferred<void>();
  const result = deferred<ServerOriginatedMessage>();
  const original = client.request.bind(client);
  let held = false;
  let reply!: ServerOriginatedMessage;
  vi.spyOn(client, "request").mockImplementation(async (sub) => {
    if (!held && matches(sub)) {
      held = true;
      reply = await original(sub);
      started.resolve();
      return result.promise;
    }
    return original(sub);
  });
  return {
    started: started.promise,
    release: () => result.resolve(reply),
    reject: () => result.reject(new Error("obsolete RPC")),
  };
}

import { FakeBackend } from "./fakes/fake-backend.js";

const log = createLogger({ stdout: false });

describe("ITerm2Backend", () => {
  it("uses the phone's preferred grid only for new native or hosted windows", async () => {
    const client = new FakeClient();
    const backend = new ITerm2Backend(client as never, log);
    await backend.connect();
    const request = vi.spyOn(client, "request").mockResolvedValue(
      create(ServerOriginatedMessageSchema, {
        submessage: {
          case: "createTabResponse",
          value: create(CreateTabResponseSchema, { status: 0, sessionId: "new-session" }),
        },
      }),
    );
    const profile = () => {
      const sub = request.mock.calls.at(-1)![0];
      if (sub.case !== "createTabRequest") throw new Error("wrong request");
      return Object.fromEntries(
        sub.value.customProfileProperties.map((p) => [p.key, JSON.parse(p.jsonValue)]),
      );
    };
    try {
      const initialSize = { cols: 54, rows: 40 };
      await backend.createCommandSession("'/tools/tmux'", initialSize);
      expect(profile()).toMatchObject({ Columns: 54, Rows: 40, Command: "'/tools/tmux'" });
      await backend.createSession({ kind: "tab", backend: "iterm2", initialSize });
      expect(profile()).toEqual({ Columns: 54, Rows: 40 });
      await backend.createSession({
        kind: "tab",
        backend: "iterm2",
        windowId: "existing",
        initialSize,
      });
      expect(profile()).toEqual({});
      request.mockClear();
      await expect(
        backend.createCommandSession("'/tools/tmux'", { cols: 0, rows: 40 }),
      ).rejects.toThrow();
      expect(request).not.toHaveBeenCalled();
    } finally {
      await backend.close();
    }
  });

  it("opens a fixed command in a new window using session-only profile overrides", async () => {
    const client = new FakeClient();
    const backend = new ITerm2Backend(client as never, log);
    await backend.connect();
    try {
      const request = vi.spyOn(client, "request").mockResolvedValue(
        create(ServerOriginatedMessageSchema, {
          submessage: {
            case: "createTabResponse",
            value: create(CreateTabResponseSchema, { status: 0, sessionId: "new-session" }),
          },
        }),
      );
      const command = "'/tools/tmux' 'attach-session' '-t' '$12'";
      expect(await backend.createCommandSession(command)).toBe("new-session");
      expect(request.mock.calls[0]?.[0]).toMatchObject({
        case: "createTabRequest",
        value: {
          selectTab: false,
          customProfileProperties: expect.arrayContaining([
            expect.objectContaining({ key: "Custom Command", jsonValue: '"Yes"' }),
            expect.objectContaining({ key: "Command", jsonValue: JSON.stringify(command) }),
          ]),
        },
      });
      const sub = request.mock.calls[0]![0];
      if (sub.case !== "createTabRequest") throw new Error("wrong request");
      // The proto3 empty default encodes no existing-window target.
      expect(sub.value.windowId).toBe("");
      request.mockResolvedValue(
        create(ServerOriginatedMessageSchema, {
          submessage: {
            case: "createTabResponse",
            value: create(CreateTabResponseSchema, { status: 1, sessionId: "rejected" }),
          },
        }),
      );
      await expect(backend.createCommandSession(command)).rejects.toThrow(/could not create/);
      request.mockClear();
      await expect(backend.createCommandSession("bad\0command")).rejects.toThrow(/Invalid/);
      expect(request).not.toHaveBeenCalled();
    } finally {
      await backend.close();
    }
  });
  it("opens a fixed command as a tab of an existing window, keeping that window's size", async () => {
    const client = new FakeClient();
    const backend = new ITerm2Backend(client as never, log);
    await backend.connect();
    try {
      const request = vi.spyOn(client, "request").mockResolvedValue(
        create(ServerOriginatedMessageSchema, {
          submessage: {
            case: "createTabResponse",
            value: create(CreateTabResponseSchema, { status: 0, sessionId: "new-tab" }),
          },
        }),
      );
      expect(await backend.createCommandSession("'/tools/tmux'", undefined, "window-1")).toBe(
        "new-tab",
      );
      const sub = request.mock.calls[0]![0];
      if (sub.case !== "createTabRequest") throw new Error("wrong request");
      expect(sub.value.windowId).toBe("window-1");
      expect(sub.value.customProfileProperties.map((p) => p.key)).toEqual([
        "Custom Command",
        "Command",
      ]);
    } finally {
      await backend.close();
    }
  });
  it("sizes a hosted window like the user's current iTerm2 window", async () => {
    const sess = (id: string, width: number, height: number) =>
      create(SplitTreeNode_SplitTreeLinkSchema, {
        child: {
          case: "session",
          value: create(SessionSummarySchema, {
            uniqueIdentifier: id,
            gridSize: create(SizeSchema, { width, height }),
          }),
        },
      });
    const window = (windowId: string, number: number, root: SplitTreeNode) =>
      create(ListSessionsResponse_WindowSchema, {
        windowId,
        number,
        tabs: [create(ListSessionsResponse_TabSchema, { tabId: `t-${windowId}`, root })],
      });
    const client = new FakeClient();
    client.layout = () =>
      create(ListSessionsResponseSchema, {
        windows: [
          // Two panes side by side, separated by a one-cell divider: 100 + 1 + 99 columns.
          window(
            "w1",
            1,
            create(SplitTreeNodeSchema, {
              vertical: true,
              links: [sess("S1", 100, 40), sess("S2", 99, 40)],
            }),
          ),
          window("w2", 2, create(SplitTreeNodeSchema, { links: [sess("S3", 90, 30)] })),
        ],
      });
    client.focused = "S2";
    const backend = new ITerm2Backend(client as never, log);
    await backend.connect();
    const created = () => {
      const sub = request.mock.calls.at(-1)![0];
      if (sub.case !== "createTabRequest") throw new Error("wrong request");
      return Object.fromEntries(
        sub.value.customProfileProperties.map((p) => [p.key, JSON.parse(p.jsonValue)]),
      );
    };
    const request = vi.spyOn(client, "request");
    try {
      request.mockResolvedValue(
        create(ServerOriginatedMessageSchema, {
          submessage: {
            case: "createTabResponse",
            value: create(CreateTabResponseSchema, { status: 0, sessionId: "new-session" }),
          },
        }),
      );
      await backend.createCommandSession("'/tools/tmux' 'attach-session'");
      expect(created()).toMatchObject({
        Columns: 200,
        Rows: 40,
        Command: "'/tools/tmux' 'attach-session'",
      });
      const sub = request.mock.calls.at(-1)![0];
      if (sub.case !== "createTabRequest") throw new Error("wrong request");
      expect(sub.value.selectTab).toBe(false);
    } finally {
      await backend.close();
    }
  });

  it("leaves a hosted window at the profile's size when iTerm2 has no windows", async () => {
    const client = new FakeClient();
    client.layout = () => create(ListSessionsResponseSchema, { windows: [] });
    const backend = new ITerm2Backend(client as never, log);
    await backend.connect();
    const request = vi.spyOn(client, "request").mockResolvedValue(
      create(ServerOriginatedMessageSchema, {
        submessage: {
          case: "createTabResponse",
          value: create(CreateTabResponseSchema, { status: 0, sessionId: "new-session" }),
        },
      }),
    );
    try {
      await backend.createCommandSession("'/tools/tmux'");
      const sub = request.mock.calls.at(-1)![0];
      if (sub.case !== "createTabRequest") throw new Error("wrong request");
      expect(sub.value.customProfileProperties.map((p) => p.key)).toEqual([
        "Custom Command",
        "Command",
      ]);
    } finally {
      await backend.close();
    }
  });

  it("does not treat a reported session path as proven host-local", async () => {
    const b = new ITerm2Backend(new FakeClient() as never, log);
    await b.connect();
    try {
      const sessions = await b.listSessions();
      const session = sessions[0]!;
      const facts = await b.notificationFacts(session.id);
      expect(facts).toMatchObject({
        sessionId: session.id,
        locality: "unknown",
        title: session.title,
      });
      expect(facts?.sessionLabel).toContain("iTerm2");
      expect(await b.notificationFacts("missing")).toBeUndefined();
    } finally {
      await b.close();
    }
  });
  it("disconnect discards old focus after reconnect reuses native IDs", async () => {
    const client = new FakeClient();
    const gate = holdReply(client, (sub) => sub.case === "focusRequest");
    const b = new ITerm2Backend(client as never, log, { minMs: 60_000 });
    const oldBoot = b.connect();
    try {
      await gate.started;
      client.connected = false;
      client.emit("close");
      client.focused = "S1";
      await b.connect();
      gate.release();
      await oldBoot;
      expect((await b.listSessions()).filter((s) => s.isFocusedOnMac).map((s) => s.id)).toEqual([
        "S1",
      ]);
    } finally {
      gate.release();
      await b.close();
      await oldBoot;
    }
  });
  it("disconnect keeps the new layout drain owned while an obsolete metadata drain finishes", async () => {
    const client = new FakeClient();
    const metadata = (sub: ClientSub) =>
      sub.case === "variableRequest" &&
      sub.value.get[0] === "session.name" &&
      sub.value.scope.value === "S1";
    const oldGate = holdReply(client, metadata);
    const b = new ITerm2Backend(client as never, log, { minMs: 60_000 });
    const oldBoot = b.connect();
    let newGate: ReturnType<typeof holdReply> | undefined;
    let newBoot: Promise<void> | undefined;
    try {
      await oldGate.started;
      client.connected = false;
      client.emit("close");
      client.titles.S1 = "current title";
      vi.mocked(client.request).mockRestore();
      newGate = holdReply(client, metadata);
      newBoot = b.connect();
      await newGate.started;
      const resize = (width: number) => {
        const next = layout();
        const first = next.windows[0]!.tabs[0]!.root!.links[0]!.child;
        if (first.case !== "session") throw new Error("expected fixture session");
        first.value.gridSize!.width = width;
        client.emit(
          "notification",
          create(NotificationSchema, {
            layoutChangedNotification: create(LayoutChangedNotificationSchema, {
              listSessionsResponse: next,
            }),
          }),
        );
      };
      resize(200);
      oldGate.release();
      await oldBoot;
      // An old while/finally must neither consume pending work nor unlock the new drain.
      expect((await b.listSessions())[0]?.cols).toBe(80);
      resize(300);
      expect((await b.listSessions())[0]?.cols).toBe(80);
      newGate.release();
      await newBoot;
      expect((await b.listSessions())[0]).toMatchObject({ cols: 300, title: "current title" });
    } finally {
      oldGate.release();
      newGate?.release();
      await b.close();
      await Promise.all([oldBoot, newBoot]);
    }
  });

  it.each(["resolve", "reject"] as const)(
    "close during a pending reconnect ignores its late %s and never retries",
    async (settle) => {
      vi.useFakeTimers();
      const client = new FakeClient();
      const b = new ITerm2Backend(client as never, log, { minMs: 10 });
      const gate = deferred<void>();
      try {
        await b.connect();
        vi.spyOn(client, "connect").mockImplementation(async () => {
          await gate.promise;
          client.connected = true;
        });
        client.connected = false;
        client.emit("close");
        await vi.advanceTimersByTimeAsync(10);
        await b.close();
        const events: string[] = [];
        b.on((e) => events.push(e.type));
        const requests = client.calls.length;
        if (settle === "resolve") gate.resolve();
        else gate.reject(new Error("old connect failed"));
        await vi.advanceTimersByTimeAsync(60_000);
        expect(b.isConnected).toBe(false);
        expect(client.connected).toBe(false);
        expect(await b.listSessions()).toEqual([]);
        expect(client.calls).toHaveLength(requests);
        expect(client.connect).toHaveBeenCalledTimes(1);
        expect(events).toEqual([]);
      } finally {
        gate.resolve();
        await b.close();
        vi.useRealTimers();
      }
    },
  );

  it("disconnect discards an obsolete bootstrap rejection after a newer bootstrap succeeds", async () => {
    const client = new FakeClient();
    const gate = holdReply(client, (sub) => sub.case === "listSessionsRequest");
    const b = new ITerm2Backend(client as never, log, { minMs: 60_000 });
    const oldBoot = b.connect();
    try {
      await gate.started;
      client.connected = false;
      client.emit("close");
      await b.connect();
      gate.reject();
      await expect(oldBoot).resolves.toBeUndefined();
      expect(b.isConnected).toBe(true);
      expect(await b.listSessions()).toHaveLength(3);
    } finally {
      gate.release();
      await b.close();
      await oldBoot;
    }
  });
  it.each(["notificationRequest", "listSessionsRequest"] as const)(
    "disconnect discards an obsolete bootstrap %s response",
    async (rpc) => {
      const client = new FakeClient();
      const gate = holdReply(client, (sub) => sub.case === rpc);
      const b = new ITerm2Backend(client as never, log, { minMs: 60_000 });
      const boot = b.connect();
      try {
        await gate.started;
        client.connected = false;
        client.emit("close");
        const events: string[] = [];
        b.on((e) => events.push(e.type));
        const calls = client.calls.length;
        gate.release();
        await boot;
        expect(await b.listSessions()).toEqual([]);
        expect(events).toEqual([]);
        expect(client.calls).toHaveLength(calls);
      } finally {
        gate.release();
        await b.close();
        await boot;
      }
    },
  );

  it.each(["release", "reject"] as const)(
    "disconnect allows reused IDs to bootstrap while old metadata waits, then ignores its %s",
    async (settle) => {
      const client = new FakeClient();
      const gate = holdReply(
        client,
        (sub) =>
          sub.case === "variableRequest" &&
          sub.value.get[0] === "session.name" &&
          sub.value.scope.value === "S1",
      );
      const b = new ITerm2Backend(client as never, log, { minMs: 60_000 });
      const boot = b.connect();
      let reconnect: Promise<void> | undefined;
      try {
        await gate.started;
        client.connected = false;
        client.emit("close");
        client.titles.S1 = "new title";
        client.paths.S1 = "/new/path";
        client.jobNames.S1 = "new-job";
        let recovered = false;
        reconnect = b.connect().then(() => {
          recovered = true;
        });
        await waitFor(() => recovered);
        const events: string[] = [];
        b.on((e) => events.push(e.type));
        gate[settle]();
        await boot;
        expect((await b.listSessions())[0]).toMatchObject({
          id: "S1",
          title: "new title",
          cwd: "/new/path",
        });
        expect(b.hostJob("S1")).toBe("new-job");
        expect(events).toEqual([]);
      } finally {
        gate.release();
        await b.close();
        await Promise.all([boot, reconnect]);
      }
    },
  );

  it.each(["release", "reject"] as const)(
    "disconnect ignores the %s of an obsolete new-session layout query",
    async (settle) => {
      const client = new FakeClient();
      const b = new ITerm2Backend(client as never, log, { minMs: 60_000 });
      try {
        await b.connect();
        const gate = holdReply(client, (sub) => sub.case === "listSessionsRequest");
        client.emit(
          "notification",
          create(NotificationSchema, {
            newSessionNotification: create(NewSessionNotificationSchema, { sessionId: "old" }),
          }),
        );
        await gate.started;
        client.connected = false;
        client.emit("close");
        vi.spyOn(client, "request").mockImplementation(async (sub) => {
          if (sub.case === "listSessionsRequest")
            return create(ServerOriginatedMessageSchema, {
              submessage: {
                case: "listSessionsResponse",
                value: create(ListSessionsResponseSchema, {}),
              },
            });
          return FakeClient.prototype.request.call(client, sub);
        });
        await b.connect();
        const events: string[] = [];
        b.on((e) => events.push(e.type));
        gate[settle]();
        // Drain the finite RPC continuation chain, including its rejection handler.
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(await b.listSessions()).toEqual([]);
        expect(events).toEqual([]);
      } finally {
        await b.close();
      }
    },
  );
  it.each(["transport", "intentional"])(
    "%s disconnect invalidates health and removes only its sessions before notifying observers",
    async (kind) => {
      const client = new FakeClient();
      const b = new ITerm2Backend(client as never, log, { minMs: 60_000 });
      const registry = new BackendRegistry(log);
      registry.add(b);
      const other = new FakeBackend("tmux");
      other.addSession("other", {});
      registry.add(other);
      try {
        await b.connect();
        expect(registry.connected().map((x) => x.name)).toEqual(["iterm2", "tmux"]);
        const removed: string[] = [];
        const observations: { connected: string[]; sessions: Promise<unknown> }[] = [];
        b.on((e) => {
          if (e.type !== "session-removed") return;
          removed.push(e.sessionId);
          observations.push({
            connected: registry.connected().map((x) => x.name),
            sessions: b.listSessions(),
          });
        });
        if (kind === "transport") {
          client.connected = false;
          client.emit("close");
          client.emit("close");
        } else await b.close();
        expect(registry.connected().map((x) => x.name)).toEqual(["tmux"]);
        expect(removed.sort()).toEqual(["S1", "S2", "S3"]);
        for (const observation of observations) {
          expect(observation.connected).toEqual(["tmux"]);
          expect(await observation.sessions).toEqual([]);
        }
        expect((await registry.listSessions()).map((s) => s.id)).toEqual(["tmux:other"]);
        await b.close();
        expect(removed).toHaveLength(3);
      } finally {
        await b.close();
      }
    },
  );
  it("names sessions by folder and recognised agent task, offering Git only local folders", async () => {
    const client = new FakeClient();
    client.titles.S1 = "✳ Relay security for mobile and laptop (claude)";
    client.jobNames.S1 = "claude";
    client.paths.S1 = "/Users/example/code/shellbell";
    client.titles.S2 = "zsh";
    client.paths.S2 = "/Users/example/code/notes";
    client.jobNames.S3 = "ssh";
    client.paths.S3 = "/srv/remote";
    const b = new ITerm2Backend(client as never, log);
    try {
      await b.connect();
      const list = await b.listSessions();
      expect(list.map(({ id, title, project, agent }) => ({ id, title, project, agent }))).toEqual([
        {
          id: "S1",
          title: "✳ Relay security for mobile and laptop (claude)",
          project: "shellbell",
          agent: { kind: "claude", task: "Relay security for mobile and laptop" },
        },
        { id: "S2", title: "zsh", project: "notes", agent: undefined },
        { id: "S3", title: "title-S3", project: "remote", agent: undefined },
      ]);
      expect(["S1", "S2", "S3"].map((id) => b.projectFolder(id))).toEqual([
        "/Users/example/code/shellbell",
        "/Users/example/code/notes",
        undefined,
      ]);
    } finally {
      await b.close();
    }
  });

  describe("folder of an agent iTerm2 reports stale", () => {
    // Observed in iTerm2 with no shell integration: each tab opened in the home folder, then
    // `cd <folder>; unset ...; clear; <agent>` was typed. Personal paths are placeholders.
    const HOME = "/Users/example";
    const FOLDER = "/private/tmp/example/sb-loop";
    function threeTabs() {
      const sess = (id: string) =>
        create(SessionSummarySchema, {
          uniqueIdentifier: id,
          title: `t-${id}`,
          gridSize: create(SizeSchema, { width: 80, height: 24 }),
        });
      const tab = (tabId: string, id: string) =>
        create(ListSessionsResponse_TabSchema, {
          tabId,
          root: create(SplitTreeNodeSchema, {
            links: [
              create(SplitTreeNode_SplitTreeLinkSchema, {
                child: { case: "session", value: sess(id) },
              }),
            ],
          }),
        });
      return create(ListSessionsResponseSchema, {
        windows: [
          create(ListSessionsResponse_WindowSchema, {
            windowId: "w1",
            number: 1,
            tabs: [
              tab("t1", "CLAUDE"),
              tab("t2", "CODEX"),
              tab("t3", "AGY"),
              tab("t4", "SHELL"),
              tab("t5", "INTEGRATED"),
            ],
          }),
        ],
      });
    }
    function observedClient() {
      const client = new FakeClient();
      client.layout = threeTabs;
      client.titles = {
        CLAUDE: "✳ Claude Code (claude)",
        CODEX: "sb-loop (codex)",
        AGY: "cd (agy)",
        SHELL: "zsh",
        INTEGRATED: "✳ Fix the login (claude)",
      };
      client.jobNames = {
        CLAUDE: "claude",
        CODEX: "codex",
        AGY: "agy",
        SHELL: "zsh",
        INTEGRATED: "claude",
      };
      client.paths = {
        CLAUDE: HOME,
        CODEX: HOME,
        AGY: FOLDER,
        SHELL: `${HOME}/notes`,
        // Shell integration reports the folder of the last prompt: `cd` ran in the same line.
        INTEGRATED: HOME,
      };
      client.vars = {
        CLAUDE: { jobPid: 101 },
        CODEX: { jobPid: 102 },
        AGY: { jobPid: 103 },
        SHELL: { jobPid: 104 },
        // Shell integration records the last command: `cd ~/code/shellbell && claude`.
        INTEGRATED: { jobPid: 105, lastCommand: "cd ~/code/shellbell && claude" },
      };
      return client;
    }
    const cwds: Record<number, string> = {
      101: FOLDER,
      102: FOLDER,
      103: FOLDER,
      104: "/elsewhere",
      105: `${HOME}/code/shellbell`,
    };

    it("names each agent's row by the folder its process runs in, with no stale task", async () => {
      const client = observedClient();
      const asked: number[] = [];
      const b = new ITerm2Backend(
        client as never,
        log,
        {},
        {
          processCwd: async (pid) => {
            asked.push(pid);
            return cwds[pid];
          },
        },
      );
      try {
        await b.connect();
        const named = async () =>
          (await b.listSessions()).map(({ id, cwd, project, agent }) => ({
            id,
            cwd,
            project,
            agent,
          }));
        await vi.waitFor(async () =>
          expect(
            (await named()).filter((s) => s.id !== "SHELL").map((s) => s.cwd !== HOME),
          ).toEqual([true, true, true, true]),
        );
        expect(await named()).toEqual([
          { id: "CLAUDE", cwd: FOLDER, project: "sb-loop", agent: { kind: "claude" } },
          { id: "CODEX", cwd: FOLDER, project: "sb-loop", agent: { kind: "codex" } },
          { id: "AGY", cwd: FOLDER, project: "sb-loop", agent: { kind: "agy" } },
          // Must not fire: a plain shell keeps iTerm2's folder, and its process isn't asked.
          { id: "SHELL", cwd: `${HOME}/notes`, project: "notes", agent: undefined },
          // With shell integration too, the agent's own folder: iTerm2's is the prompt's, before `cd`.
          {
            id: "INTEGRATED",
            cwd: `${HOME}/code/shellbell`,
            project: "shellbell",
            agent: { kind: "claude", task: "Fix the login" },
          },
        ]);
        expect(asked.sort()).toEqual([101, 102, 103, 105]);
        expect(b.projectFolder("CLAUDE")).toBe(FOLDER);
        expect(b.projectFolder("SHELL")).toBe(`${HOME}/notes`);
        expect((await b.notificationFacts("CODEX"))?.cwd).toBe(FOLDER);
      } finally {
        await b.close();
      }
    });

    it("reads the folder again when the job changes, and drops it when the agent exits", async () => {
      const client = observedClient();
      client.jobNames.CLAUDE = "zsh";
      client.vars.CLAUDE = { jobPid: 200 };
      const pids: Record<number, string> = { 200: "/elsewhere", 201: FOLDER };
      const b = new ITerm2Backend(
        client as never,
        log,
        {},
        {
          processCwd: async (pid) => pids[pid],
        },
      );
      try {
        await b.connect();
        const cwdOf = async () => (await b.listSessions()).find((s) => s.id === "CLAUDE")?.cwd;
        expect(await cwdOf()).toBe(HOME);
        const events: string[] = [];
        b.on((e) => events.push(e.type + ("sessionId" in e ? `:${e.sessionId}` : "")));
        client.vars.CLAUDE = { jobPid: 201 };
        const job = (value: string) => {
          client.jobNames.CLAUDE = value;
          client.emit(
            "notification",
            create(NotificationSchema, {
              variableChangedNotification: create(VariableChangedNotificationSchema, {
                identifier: "CLAUDE",
                name: "jobName",
                jsonNewValue: JSON.stringify(value),
              }),
            }),
          );
        };
        job("claude");
        await vi.waitFor(async () => expect(await cwdOf()).toBe(FOLDER));
        expect(events.filter((e) => e === "title-changed:CLAUDE").length).toBeGreaterThanOrEqual(2);
        // The agent exits to the shell: iTerm2's own folder is shown again.
        job("zsh");
        expect(await cwdOf()).toBe(HOME);
      } finally {
        await b.close();
      }
    });

    const pidChanged = (client: FakeClient, id: string, pid: number) => {
      client.vars[id] = { ...client.vars[id], jobPid: pid };
      client.emit(
        "notification",
        create(NotificationSchema, {
          variableChangedNotification: create(VariableChangedNotificationSchema, {
            identifier: id,
            name: "jobPid",
            jsonNewValue: JSON.stringify(pid),
          }),
        }),
      );
    };

    it("reads the folder again when the same agent restarts elsewhere", async () => {
      const client = observedClient();
      const pids: Record<number, string> = { ...cwds, 300: "/private/tmp/example/other" };
      const b = new ITerm2Backend(
        client as never,
        log,
        {},
        { processCwd: async (pid) => pids[pid] },
      );
      try {
        await b.connect();
        const cwdOf = async () => (await b.listSessions()).find((s) => s.id === "CLAUDE")?.cwd;
        await vi.waitFor(async () => expect(await cwdOf()).toBe(FOLDER));
        pidChanged(client, "CLAUDE", 300);
        await vi.waitFor(async () => expect(await cwdOf()).toBe("/private/tmp/example/other"));
      } finally {
        await b.close();
      }
    });

    it("stops a folder read still running once a newer one starts, so only one runs", async () => {
      const client = observedClient();
      const signals: AbortSignal[] = [];
      const b = new ITerm2Backend(
        client as never,
        log,
        {},
        {
          processCwd: (pid, signal) => {
            if (pid < 400) return Promise.resolve(cwds[pid]);
            signals.push(signal);
            return new Promise((done) => signal.addEventListener("abort", () => done(undefined)));
          },
        },
      );
      try {
        await b.connect();
        await vi.waitFor(async () =>
          expect((await b.listSessions()).find((s) => s.id === "CLAUDE")?.cwd).toBe(FOLDER),
        );
        // A `node` job coming and going: each new process starts a read.
        pidChanged(client, "CLAUDE", 401);
        await vi.waitFor(() => expect(signals).toHaveLength(1));
        pidChanged(client, "CLAUDE", 402);
        await vi.waitFor(() => expect(signals).toHaveLength(2));
        expect(signals.map((signal) => signal.aborted)).toEqual([true, false]);
      } finally {
        await b.close();
      }
      // Closing stops the one left.
      expect(signals[1]!.aborted).toBe(true);
    });

    it("must not read a local folder for a job iTerm2 says runs on another host", async () => {
      const client = observedClient();
      // `it2ssh`: iTerm2's SSH integration can name the remote job, whose pid isn't this Mac's.
      client.vars.CLAUDE = { jobPid: 101, sshIntegrationLevel: 2 };
      client.vars.CODEX = { jobPid: 102, isLocalhost: false };
      const asked: number[] = [];
      const b = new ITerm2Backend(
        client as never,
        log,
        {},
        {
          processCwd: async (pid) => {
            asked.push(pid);
            return cwds[pid];
          },
        },
      );
      try {
        await b.connect();
        await vi.waitFor(async () =>
          expect((await b.listSessions()).find((s) => s.id === "AGY")?.cwd).toBe(FOLDER),
        );
        const list = await b.listSessions();
        expect(list.find((s) => s.id === "CLAUDE")?.cwd).toBe(HOME);
        expect(list.find((s) => s.id === "CODEX")?.cwd).toBe(HOME);
        expect(asked).not.toContain(101);
        expect(asked).not.toContain(102);
        expect((await b.notificationFacts("CLAUDE"))?.cwd).toBe(HOME);
      } finally {
        await b.close();
      }
    });

    it("drops the folder of a job whose new process can't be read", async () => {
      const client = observedClient();
      const b = new ITerm2Backend(
        client as never,
        log,
        {},
        // Pid 500 on this Mac is some other process.
        { processCwd: async (pid) => (pid === 500 ? "/unrelated" : cwds[pid]) },
      );
      try {
        await b.connect();
        const cwdOf = async () => (await b.listSessions()).find((s) => s.id === "CLAUDE")?.cwd;
        await vi.waitFor(async () => expect(await cwdOf()).toBe(FOLDER));
        // The same agent, now over SSH integration: its earlier folder is no longer its own.
        client.vars.CLAUDE = { jobPid: 500, sshIntegrationLevel: 2 };
        pidChanged(client, "CLAUDE", 500);
        await vi.waitFor(async () => expect(await cwdOf()).toBe(HOME));
      } finally {
        await b.close();
      }
    });

    it("keeps no folder read for a process replaced while it was read", async () => {
      const client = observedClient();
      let release!: () => void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      const b = new ITerm2Backend(
        client as never,
        log,
        {},
        {
          processCwd: async (pid) => {
            if (pid === 101) await held;
            return cwds[pid];
          },
        },
      );
      try {
        await b.connect();
        // Same job name, another process, with no notification yet.
        client.vars.CLAUDE = { jobPid: 999 };
        release();
        await vi.waitFor(async () =>
          expect((await b.listSessions()).find((s) => s.id === "CODEX")?.cwd).toBe(FOLDER),
        );
        await new Promise((r) => setTimeout(r, 20));
        expect((await b.listSessions()).find((s) => s.id === "CLAUDE")?.cwd).toBe(HOME);
      } finally {
        await b.close();
      }
    });

    it("keeps no folder read for a job that ended while it was read", async () => {
      const client = observedClient();
      let release!: () => void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      const b = new ITerm2Backend(
        client as never,
        log,
        {},
        {
          processCwd: async (pid) => {
            if (pid === 101) await held;
            return cwds[pid];
          },
        },
      );
      try {
        await b.connect();
        // Claude exits while its folder is being read; iTerm2 now names the shell, whose
        // pid the read may have been given.
        client.jobNames.CLAUDE = "zsh";
        release();
        await vi.waitFor(async () =>
          expect((await b.listSessions()).find((s) => s.id === "CODEX")?.cwd).toBe(FOLDER),
        );
        await new Promise((r) => setTimeout(r, 20));
        expect((await b.listSessions()).find((s) => s.id === "CLAUDE")?.cwd).toBe(HOME);
      } finally {
        await b.close();
      }
    });

    it("keeps a folder read still running when shell integration shows itself", async () => {
      const client = observedClient();
      let release!: () => void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      let started = false;
      const b = new ITerm2Backend(
        client as never,
        log,
        {},
        {
          processCwd: async (pid) => {
            if (pid === 102) {
              started = true;
              await held;
            }
            return cwds[pid];
          },
        },
      );
      try {
        await b.connect();
        await vi.waitFor(() => expect(started).toBe(true));
        const events: string[] = [];
        b.on((e) => events.push(e.type + ("sessionId" in e ? `:${e.sessionId}` : "")));
        client.emit(
          "notification",
          create(NotificationSchema, {
            promptNotification: create(PromptNotificationSchema, {
              session: "CODEX",
              event: { case: "prompt", value: create(PromptNotificationPromptSchema, {}) },
            }),
          }),
        );
        release();
        // A prompt says nothing of the agent's folder: the one read from its process stands.
        await vi.waitFor(async () =>
          expect((await b.listSessions()).find((s) => s.id === "CODEX")?.cwd).toBe(FOLDER),
        );
      } finally {
        await b.close();
      }
    });

    it("takes no task from the folder name the tab started in", async () => {
      const client = observedClient();
      client.paths.AGY = `${HOME}/work`;
      client.titles.AGY = "work (agy)";
      const b = new ITerm2Backend(
        client as never,
        log,
        {},
        { processCwd: async (pid) => cwds[pid] },
      );
      try {
        await b.connect();
        const agy = async () => (await b.listSessions()).find((s) => s.id === "AGY");
        await vi.waitFor(async () => expect((await agy())?.cwd).toBe(FOLDER));
        expect((await agy())?.agent).toEqual({ kind: "agy" });
      } finally {
        await b.close();
      }
    });

    it("keeps the agent's own folder once shell integration reports a prompt", async () => {
      const client = observedClient();
      const b = new ITerm2Backend(
        client as never,
        log,
        {},
        {
          processCwd: async (pid) => cwds[pid],
        },
      );
      try {
        await b.connect();
        const cwdOf = async () => (await b.listSessions()).find((s) => s.id === "CODEX")?.cwd;
        await vi.waitFor(async () => expect(await cwdOf()).toBe(FOLDER));
        client.emit(
          "notification",
          create(NotificationSchema, {
            promptNotification: create(PromptNotificationSchema, {
              session: "CODEX",
              event: { case: "prompt", value: create(PromptNotificationPromptSchema, {}) },
            }),
          }),
        );
        expect(await cwdOf()).toBe(FOLDER);
      } finally {
        await b.close();
      }
    });
  });

  it("lists sessions with titles, cwd, layout positions and focus; exposes tmux window ids", async () => {
    const client = new FakeClient();
    const b = new ITerm2Backend(client as never, log);
    await b.connect();
    const list = await b.listSessions();
    expect(
      list.map((s) => [s.id, s.title, s.cwd, s.tabIndex, s.paneIndex, s.isFocusedOnMac]),
    ).toEqual([
      ["S1", "title-S1", "/home/S1", 0, 0, false],
      ["S2", "title-S2", "/home/S2", 0, 1, true],
      ["S3", "title-S3", "/home/S3", 1, 0, false],
    ]);
    expect(list[2]?.cols).toBe(100);
    expect(b.tmuxWindowIds?.()).toEqual(new Set(["@5"]));
    // Adoption fetches `jobName` too (default "zsh" from the fake) -- but S3 is a `-CC`
    // integration tab (it has a `tmuxWindowId`), so `hostJob` reports it as `undefined`: the
    // existing tmux-side rule de-dupes it instead.
    expect(b.hostJob("S1")).toBe("zsh");
    expect(b.hostJob("S3")).toBeUndefined();

    const notifs = client.calls.filter((c) => c.case === "notificationRequest");
    expect(notifs.length).toBeGreaterThanOrEqual(4 + 3 * 5); // 4 global + per session: screen, prompt, 3 variables

    const jobNameSub = notifs.find(
      (c) =>
        c.case === "notificationRequest" &&
        c.value.session === "S1" &&
        c.value.arguments.case === "variableMonitorRequest" &&
        c.value.arguments.value.name === "jobName",
    );
    expect(
      jobNameSub?.case === "notificationRequest" &&
        jobNameSub.value.arguments.case === "variableMonitorRequest"
        ? [jobNameSub.value.arguments.value.scope, jobNameSub.value.arguments.value.identifier]
        : undefined,
    ).toEqual([1, "S1"]); // VariableScope.SESSION, session id

    const promptSub = notifs.find(
      (c) =>
        c.case === "notificationRequest" &&
        c.value.session === "S1" &&
        c.value.arguments.case === "promptMonitorRequest",
    );
    expect(
      promptSub?.case === "notificationRequest" &&
        promptSub.value.arguments.case === "promptMonitorRequest"
        ? promptSub.value.arguments.value.modes
        : undefined,
    ).toEqual([0, 1, 2].map((i) => i + 1)); // PROMPT, COMMAND_START, COMMAND_END

    const nameSub = notifs.find(
      (c) =>
        c.case === "notificationRequest" &&
        c.value.session === "S1" &&
        c.value.arguments.case === "variableMonitorRequest" &&
        c.value.arguments.value.name === "session.name",
    );
    expect(
      nameSub?.case === "notificationRequest" &&
        nameSub.value.arguments.case === "variableMonitorRequest"
        ? [nameSub.value.arguments.value.scope, nameSub.value.arguments.value.identifier]
        : undefined,
    ).toEqual([1, "S1"]); // VariableScope.SESSION, session id

    // Re-listing (a second LayoutChange for the same sessions) must not re-issue variable
    // requests for sessions already subscribed -- only the initial per-session requests exist.
    const variableReqsBefore = client.calls.filter((c) => c.case === "variableRequest").length;
    client.emit(
      "notification",
      create(NotificationSchema, { layoutChangedNotification: { listSessionsResponse: layout() } }),
    );
    await new Promise((r) => setTimeout(r, 0));
    const variableReqsAfter = client.calls.filter((c) => c.case === "variableRequest").length;
    expect(variableReqsAfter).toBe(variableReqsBefore);
  });

  it("getScreen requests screen-only contents with styles and converts with absolute scrollback and screen-relative cursor", async () => {
    const client = new FakeClient();
    const b = new ITerm2Backend(client as never, log);
    await b.connect();
    const s = await b.getScreen("S1");
    expect(s.rows).toBe(24);
    expect(s.lines[0]).toEqual({ r: [{ t: "hello" }] });
    expect(s.scrollbackTotal).toBe(100);
    expect(s.cursor).toEqual({ x: 5, y: 1 });

    const req = client.calls.find((c) => c.case === "getBufferRequest");
    expect(
      req?.case === "getBufferRequest" ? req.value.lineRange?.screenContentsOnly : undefined,
    ).toBe(true);
    expect(req?.case === "getBufferRequest" ? req.value.includeStyles : undefined).toBe(true);
  });

  it("maps notifications to backend events", async () => {
    const client = new FakeClient();
    const b = new ITerm2Backend(client as never, log);
    await b.connect();
    const events: string[] = [];
    b.on((e) => events.push(e.type + ("sessionId" in e ? `:${e.sessionId}` : "")));

    client.emit(
      "notification",
      create(NotificationSchema, {
        screenUpdateNotification: create(ScreenUpdateNotificationSchema, { session: "S1" }),
      }),
    );
    client.emit(
      "notification",
      create(NotificationSchema, {
        promptNotification: create(PromptNotificationSchema, {
          session: "S1",
          event: {
            case: "commandStart",
            value: create(PromptNotificationCommandStartSchema, { command: "ls" }),
          },
        }),
      }),
    );
    client.emit(
      "notification",
      create(NotificationSchema, {
        promptNotification: create(PromptNotificationSchema, {
          session: "S1",
          event: {
            case: "commandEnd",
            value: create(PromptNotificationCommandEndSchema, { status: 0 }),
          },
        }),
      }),
    );
    client.emit(
      "notification",
      create(NotificationSchema, {
        promptNotification: create(PromptNotificationSchema, {
          session: "S1",
          event: { case: "prompt", value: create(PromptNotificationPromptSchema, {}) },
        }),
      }),
    );
    client.emit(
      "notification",
      create(NotificationSchema, {
        focusChangedNotification: create(FocusChangedNotificationSchema, {
          event: { case: "session", value: "S3" },
        }),
      }),
    );
    client.emit(
      "notification",
      create(NotificationSchema, {
        variableChangedNotification: create(VariableChangedNotificationSchema, {
          identifier: "S1",
          name: "session.name",
          jsonNewValue: JSON.stringify("renamed"),
        }),
      }),
    );
    client.emit(
      "notification",
      create(NotificationSchema, {
        terminateSessionNotification: create(TerminateSessionNotificationSchema, {
          sessionId: "S2",
        }),
      }),
    );
    client.emit(
      "notification",
      create(NotificationSchema, {
        newSessionNotification: create(NewSessionNotificationSchema, { sessionId: "S9" }),
      }),
    );

    expect(events).toEqual([
      "screen-changed:S1",
      "command-start:S1",
      "command-end:S1",
      "prompt:S1",
      "focus-changed",
      "title-changed:S1",
      "session-removed:S2",
      "layout-changed",
      "session-added:S9",
    ]);

    const list = await b.listSessions();
    expect(list.find((s) => s.id === "S1")?.title).toBe("renamed");

    // Let the new_session-triggered ListSessions refresh (fire-and-forget) settle before the
    // test ends, so it can't leak a pending timer/rejection into the next test.
    await new Promise((r) => setTimeout(r, 0));
  });

  it("a jobName variable-change notification updates hostJob (spec 8.12)", async () => {
    const client = new FakeClient();
    client.jobNames = { S1: "herdr" };
    const b = new ITerm2Backend(client as never, log);
    await b.connect();
    expect(b.hostJob("S1")).toBe("herdr"); // adoption fetched it
    expect(b.hostJob("S2")).toBe("zsh");

    const events: string[] = [];
    b.on((e) => events.push(e.type + ("sessionId" in e ? `:${e.sessionId}` : "")));
    client.emit(
      "notification",
      create(NotificationSchema, {
        variableChangedNotification: create(VariableChangedNotificationSchema, {
          identifier: "S2",
          name: "jobName",
          jsonNewValue: JSON.stringify("tmux"),
        }),
      }),
    );
    expect(b.hostJob("S2")).toBe("tmux");
    expect(events).toEqual(["title-changed:S2"]);

    // Unknown session id: no-op, does not throw.
    client.emit(
      "notification",
      create(NotificationSchema, {
        variableChangedNotification: create(VariableChangedNotificationSchema, {
          identifier: "bogus",
          name: "jobName",
          jsonNewValue: JSON.stringify("herdr"),
        }),
      }),
    );
    expect(b.hostJob("bogus")).toBeUndefined();
  });

  it("a layout-change notification for an already-subscribed session keeps hostJob (fix round 1)", async () => {
    const client = new FakeClient();
    client.jobNames = { S1: "herdr" };
    const b = new ITerm2Backend(client as never, log);
    await b.connect();
    expect(b.hostJob("S1")).toBe("herdr");

    // A layout-change notification that keeps the same sessions (e.g. a focus/size ripple)
    // rebuilds each Native record from scratch -- `runApplyLayout` must carry `job` forward from
    // the previous record the same way it already carries `cwd`, or the host session's hostJob is
    // wiped back to `undefined` and it reappears in `listSessions()` for good.
    client.emit(
      "notification",
      create(NotificationSchema, { layoutChangedNotification: { listSessionsResponse: layout() } }),
    );
    await new Promise((r) => setTimeout(r, 0));
    expect(b.hostJob("S1")).toBe("herdr");
  });

  it("a failing new_session ListSessions refresh never produces an unhandled rejection, and the backend stays connected", async () => {
    const client = new FakeClient();
    const b = new ITerm2Backend(client as never, log);
    await b.connect();

    let unhandled: unknown;
    const onUnhandled = (err: unknown) => {
      unhandled = err;
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      client.failListSessions = 1;
      const events: string[] = [];
      b.on((e) => events.push(e.type));
      client.emit(
        "notification",
        create(NotificationSchema, {
          newSessionNotification: create(NewSessionNotificationSchema, { sessionId: "S9" }),
        }),
      );
      // session-added is emitted synchronously, before the failing ListSessions settles.
      expect(events).toEqual(["session-added"]);
      await new Promise((r) => setTimeout(r, 20));
      expect(unhandled).toBeUndefined();
      expect(client.connected).toBe(true);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it(
    "reconnects with exponential backoff while retries fail, resets after a successful connect, " +
      "and stops after close()",
    async () => {
      vi.useFakeTimers();
      const client = new FakeClient();
      const b = new ITerm2Backend(client as never, log, { minMs: 10, maxMs: 40 });
      await b.connect();
      expect(client.connects).toBe(1);

      // Drop the connection; the next three retries (10 ms, 20 ms, 40 ms backoff) all fail.
      client.connected = false;
      client.failConnects = 3;
      client.emit("close");

      await vi.advanceTimersByTimeAsync(15);
      expect(client.connects).toBe(2); // retry #1 at +10 ms (fails)

      await vi.advanceTimersByTimeAsync(10); // elapsed 25 ms; retry #2 due at +30 ms, not yet
      expect(client.connects).toBe(2);

      await vi.advanceTimersByTimeAsync(10); // elapsed 35 ms; retry #2 fired at +30 ms (fails)
      expect(client.connects).toBe(3);

      await vi.advanceTimersByTimeAsync(30); // elapsed 65 ms; retry #3 due at +70 ms, not yet
      expect(client.connects).toBe(3);

      await vi.advanceTimersByTimeAsync(10); // elapsed 75 ms; retry #3 fired at +70 ms (fails, capped at 40 ms backoff)
      expect(client.connects).toBe(4);

      // Let the next retry (+40 ms, still capped) succeed.
      client.failConnects = 0;
      await vi.advanceTimersByTimeAsync(45); // elapsed 120 ms; retry #4 fired at +110 ms (succeeds)
      expect(client.connects).toBe(5);
      expect(client.connected).toBe(true);

      // Reset-on-success: one more drop retries at the base 10 ms again, not a longer delay.
      client.connected = false;
      client.emit("close");
      await vi.advanceTimersByTimeAsync(15);
      expect(client.connects).toBe(6); // back to the base 10 ms delay

      // close() cancels any pending/future retry.
      client.connected = false;
      await b.close();
      client.emit("close");
      await vi.advanceTimersByTimeAsync(200);
      expect(client.connects).toBe(6); // close() cancels the retry loop
      vi.useRealTimers();
    },
  );

  it("connect() rejects with BackendUnavailable when the post-handshake ListSessions fails", async () => {
    const client = new FakeClient();
    client.failListSessions = 1;
    const b = new ITerm2Backend(client as never, log);
    await expect(b.connect()).rejects.toThrow(BackendUnavailable);
  });

  it(
    "a post-handshake failure (socket connects, ListSessions fails) does not reset the backoff " +
      "attempt -- the retry delay keeps growing",
    async () => {
      vi.useFakeTimers();
      const client = new FakeClient();
      const b = new ITerm2Backend(client as never, log, { minMs: 10, maxMs: 1000 });
      await b.connect();
      const lsAttempts = () => client.calls.filter((c) => c.case === "listSessionsRequest").length;
      expect(lsAttempts()).toBe(1);

      // The socket-level connect succeeds and stays connected throughout (a post-handshake RPC
      // failure does not necessarily close the socket); only the post-handshake ListSessions
      // fails, twice. `client.calls` (not `client.connects`, which only counts socket-level
      // connects) is the reliable per-attempt counter here, since `ITerm2Backend.connect()`
      // skips re-dialing a socket that's already open. If `attempt` were wrongly reset as soon
      // as the post-handshake sequence started (the bug this test guards against), the retry
      // delay would flatten back to 10 ms each time instead of growing 10 ms -> 20 ms.
      client.connected = false;
      client.failListSessions = 2;
      client.emit("close");

      await vi.advanceTimersByTimeAsync(15);
      expect(lsAttempts()).toBe(2); // retry #1 at +10 ms: ListSessions fails

      await vi.advanceTimersByTimeAsync(10); // elapsed 25 ms; retry #2 due at +30 ms, not yet
      expect(lsAttempts()).toBe(2);

      await vi.advanceTimersByTimeAsync(10); // elapsed 35 ms; retry #2 fires at +30 ms (fails again)
      expect(lsAttempts()).toBe(3);

      client.failListSessions = 0;
      await vi.advanceTimersByTimeAsync(45); // retry #3 at +40 ms more succeeds
      expect(lsAttempts()).toBe(4);
      expect(client.connected).toBe(true);
      vi.useRealTimers();
    },
  );

  it("sendText maps SESSION_NOT_FOUND to SessionGone, and suppresses broadcast", async () => {
    const client = new FakeClient();
    const b = new ITerm2Backend(client as never, log);
    await b.connect();
    await b.sendText("S1", "ls\r");
    await expect(b.sendText("gone", "x")).rejects.toThrow(/session gone/);

    const req = client.calls.find((c) => c.case === "sendTextRequest" && c.value.session === "S1");
    expect(req?.case === "sendTextRequest" ? req.value.suppressBroadcast : undefined).toBe(true);
  });
});
