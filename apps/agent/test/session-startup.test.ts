import type { ChildProcess, spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { homedir } from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HerdrBackend } from "../src/backends/herdr/backend.js";
import type { HerdrClient } from "../src/backends/herdr/client.js";
import { BackendRegistry } from "../src/backends/registry.js";
import {
  herdrServerLauncher,
  macApplicationInstalled,
  macApplicationLauncher,
  waitForBackend,
  waitForITerm,
} from "../src/backends/session-startup.js";
import { NotShownOnComputer, type TerminalBackend } from "../src/backends/types.js";
import { createLogger } from "../src/log.js";

const log = createLogger({ stdout: false });
// iTerm2 is the engine whose own new tabs are desktop windows, so a cold start may create one
// directly; tmux and Herdr cold starts go through a desktop window host instead.
function fakeBackend() {
  let id = 1;
  return {
    name: "iterm2" as const,
    isConnected: false,
    capabilities: {
      subscribe: true,
      prompts: false,
      createSession: true,
      focus: false,
      history: false,
      absoluteLines: false,
    },
    on: () => () => undefined,
    createSession: vi.fn(async () => `%${++id}`),
    close: vi.fn(async () => undefined),
  };
}

describe("explicit terminal startup", () => {
  afterEach(() => vi.useRealTimers());

  it("advertises startup separately and starts a cold backend once for concurrent creation requests", async () => {
    const registry = new BackendRegistry(log);
    const backend = fakeBackend();
    registry.add(backend as unknown as TerminalBackend);
    let ready!: (result: { backend: TerminalBackend; sessionId: string }) => void;
    const start = vi.fn(
      () =>
        new Promise<{ backend: TerminalBackend; sessionId: string }>((resolve) => {
          ready = resolve;
        }),
    );
    registry.registerSessionLauncher("iterm2", { available: () => true, start });
    expect(registry.connected()).toEqual([]);
    expect(registry.launchable()).toEqual(["iterm2"]);
    expect(registry.capabilities.subscribe).toBe(false);
    expect(registry.capabilities.createSession).toBe(true);
    const first = registry.createSession({ kind: "tab", backend: "iterm2" });
    const second = registry.createSession({ kind: "tab", backend: "iterm2" });
    await vi.waitFor(() => expect(start).toHaveBeenCalledOnce());
    backend.isConnected = true;
    ready({ backend: backend as unknown as TerminalBackend, sessionId: "%1" });
    expect((await Promise.all([first, second])).map((created) => created.sessionId)).toEqual([
      "iterm2:%1",
      "iterm2:%2",
    ]);
    expect(backend.createSession).toHaveBeenCalledOnce();
    expect(registry.launchable()).toEqual([]);
  });

  it("bounds callers waiting for a startup and retires a removed launcher's result", async () => {
    const registry = new BackendRegistry(log);
    const backend = fakeBackend();
    registry.add(backend as unknown as TerminalBackend);
    let ready!: (result: { backend: TerminalBackend }) => void;
    const start = vi.fn(
      () =>
        new Promise<{ backend: TerminalBackend }>((resolve) => {
          ready = resolve;
        }),
    );
    const remove = registry.registerSessionLauncher("iterm2", { available: () => true, start });
    const pending = Array.from({ length: 8 }, () =>
      registry.createSession({ kind: "tab", backend: "iterm2" }),
    );
    const settled = Promise.allSettled(pending);
    await expect(registry.createSession({ kind: "tab", backend: "iterm2" })).rejects.toThrow(
      "startup is busy",
    );
    await vi.waitFor(() => expect(start).toHaveBeenCalledOnce());
    remove();
    backend.isConnected = true;
    ready({ backend: backend as unknown as TerminalBackend });
    expect((await settled).every((result) => result.status === "rejected")).toBe(true);
    expect(backend.createSession).not.toHaveBeenCalled();
  });

  it("never substitutes a new terminal for an existing window whose backend is gone", async () => {
    const registry = new BackendRegistry(log);
    const start = vi.fn();
    registry.registerSessionLauncher("tmux", { available: () => true, start });
    await expect(
      registry.createSession({ kind: "tab", backend: "tmux", windowId: "tmux:$1" }),
    ).rejects.toThrow();
    expect(start).not.toHaveBeenCalled();
  });

  it("launches an installed iTerm application in the background using fixed executable arguments", async () => {
    const execute = vi.fn(async () => undefined);
    const launcher = macApplicationLauncher("iterm2", {
      platform: "darwin",
      roots: ["/test/apps"],
      exists: (path) => path === "/test/apps/iTerm.app",
      execute,
    });
    expect(launcher?.available()).toBe(true);
    await launcher?.start();
    expect(execute).toHaveBeenCalledWith("/usr/bin/open", ["-g", "-a", "/test/apps/iTerm.app"]);
    expect(macApplicationLauncher("iterm2", { platform: "linux" })).toBeNull();
  });

  it("starts Herdr as a detached headless server, leaving its terminal lifecycle independent", async () => {
    const child = new EventEmitter() as ChildProcess;
    child.unref = vi.fn();
    const spawnImpl = vi.fn(() => {
      queueMicrotask(() => child.emit("spawn"));
      return child;
    });
    const launcher = herdrServerLauncher({
      env: { PATH: "/test/bin" },
      executable: (path) => path === "/test/bin/herdr",
      spawnImpl: spawnImpl as unknown as typeof spawn,
    });
    expect(launcher.available()).toBe(true);
    await launcher.start();
    expect(spawnImpl).toHaveBeenCalledWith("/test/bin/herdr", ["server"], {
      detached: true,
      stdio: "ignore",
      env: { PATH: "/test/bin" },
    });
    expect(child.unref).toHaveBeenCalledOnce();
  });

  it("waits for a backend event and cleans up a failed readiness deadline", async () => {
    const registry = new BackendRegistry(log);
    const ready = waitForBackend(registry, "iterm2");
    const backend = fakeBackend();
    backend.isConnected = true;
    registry.add(backend as unknown as TerminalBackend);
    await ready;
    vi.useFakeTimers();
    const remove = vi.fn();
    const unavailable = waitForBackend({ connected: () => [], on: () => remove }, "iterm2", 50);
    const rejected = expect(unavailable).rejects.toThrow("did not become ready");
    await vi.advanceTimersByTimeAsync(50);
    await rejected;
    expect(remove).toHaveBeenCalledOnce();
  });

  it("creates Herdr's first workspace and returns its root terminal when no workspace exists", async () => {
    const request = vi.fn(async () => ({ root_pane: { terminal_id: "first-terminal" } }));
    const backend = new HerdrBackend({ client: { request } as unknown as HerdrClient, log });
    expect(await backend.createSession({ kind: "tab", backend: "herdr" })).toBe("first-terminal");
    expect(request).toHaveBeenCalledWith("workspace.create", { cwd: homedir(), focus: false });
    expect(request).toHaveBeenCalledOnce();
  });
});

describe("waiting for iTerm2 on a phone's request", () => {
  afterEach(() => vi.useRealTimers());
  const registry = (connected: { name: string }[] = []) =>
    ({ connected: () => connected, on: () => () => {} }) as unknown as BackendRegistry;

  it("says at once when it needs approval on the computer", async () => {
    await expect(waitForITerm(registry(), () => "needs-consent", 50)).rejects.toThrow(
      NotShownOnComputer,
    );
  });

  it("waits out an API that reads as off, then says how to turn it on", async () => {
    vi.useFakeTimers();
    let settled = false;
    const waiting = waitForITerm(registry(), () => "api-off", 50).finally(() => {
      settled = true;
    });
    const rejected = expect(waiting).rejects.toThrow("Enable Python API");
    await vi.advanceTimersByTimeAsync(40);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(10);
    await rejected;
  });

  it("keeps the plain timeout when nothing explains it, and passes once connected", async () => {
    await expect(waitForITerm(registry(), () => undefined, 5)).rejects.toThrow(
      "did not become ready",
    );
    await expect(
      waitForITerm(registry([{ name: "iterm2" }]), () => "api-off", 5),
    ).resolves.toBeUndefined();
  });
});

describe("whether a Mac application is installed anywhere", () => {
  const registry = (path: string) => vi.fn(async () => ({ stdout: `${path}\n` }));
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

  it("answers from the usual folders without asking macOS", () => {
    const execute = registry("");
    expect(macApplicationInstalled("com.example.app", () => true, { execute })()).toBe(true);
    expect(execute).not.toHaveBeenCalled();
  });

  it("finds an app outside the usual folders through macOS's app registry", async () => {
    const execute = registry("/Volumes/Tools/iTerm.app");
    const onChange = vi.fn();
    const installed = macApplicationInstalled("com.googlecode.iterm2", () => false, {
      execute,
      exists: (path) => path === "/Volumes/Tools/iTerm.app",
      onChange,
    });
    expect(installed()).toBeUndefined();
    await settle();
    expect(installed()).toBe(true);
    expect(onChange).toHaveBeenCalledOnce();
    const [file, args] = execute.mock.calls[0]! as unknown as [string, string[]];
    // Launch Services lookup through osascript's Objective-C bridge: no Apple Events, no launch.
    expect(file).toBe("/usr/bin/osascript");
    expect(args.slice(0, 2)).toEqual(["-l", "JavaScript"]);
    expect(args[3]).toContain("URLForApplicationWithBundleIdentifier");
    expect(args[3]).toContain('find("com.apple.finder").isNil()) return "?"');
    expect(args[3]).not.toMatch(/Application\(|tell /);
    expect(args.slice(-2)).toEqual(["com.googlecode.iterm2", "AppKit"]);
  });

  it("counts an app as missing only when macOS's app registry has no such app", async () => {
    for (const [execute, expected] of [
      [registry(""), false],
      [registry("/gone/iTerm.app"), undefined],
      // The registry cannot answer at all here: Finder was missing too.
      [registry("?"), undefined],
      [
        vi.fn(async () => {
          throw new Error("osascript failed");
        }),
        undefined,
      ],
    ] as const) {
      const installed = macApplicationInstalled("com.example.app", () => false, {
        execute,
        exists: () => false,
      });
      installed();
      await settle();
      expect(installed()).toBe(expected);
    }
  });

  it("asks macOS at most once a minute", async () => {
    let clock = 0;
    const execute = registry("");
    const installed = macApplicationInstalled("com.example.app", () => false, {
      execute,
      now: () => clock,
    });
    installed();
    await settle();
    installed();
    clock = 59_000;
    installed();
    expect(execute).toHaveBeenCalledTimes(1);
    clock = 60_000;
    installed();
    await settle();
    expect(execute).toHaveBeenCalledTimes(2);
  });
});
