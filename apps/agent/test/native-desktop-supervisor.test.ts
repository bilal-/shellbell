import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { processAlive } from "../src/control-guard.js";
import { NativeCoordinator } from "../src/native/coordinator.js";
import { DesktopSupervisor } from "../src/native/desktop-supervisor.js";
import type { StartDiagnostic } from "../src/native/start-diagnostics.js";
import { nativeFixture } from "./native-fixture.js";

const fixtures: ReturnType<typeof nativeFixture>[] = [];
const owners: DesktopSupervisor[] = [];
afterEach(async () => {
  for (const owner of owners.splice(0)) await owner.close();
  for (const f of fixtures.splice(0)) f.close();
});
function fixture(
  behavior = "normal",
  extra: Partial<ConstructorParameters<typeof DesktopSupervisor>[0]> = {},
) {
  const f = nativeFixture();
  fixtures.push(f);
  f.selection.mode = "desktop";
  writeFileSync(
    join(f.stateDir, "desktop-fixture.json"),
    JSON.stringify({ fp: f.identity.fp, behavior }),
    { mode: 0o600 },
  );
  const supervisor = new DesktopSupervisor({
    uid: process.getuid!(),
    homeDir: f.dir,
    admitBundle: async () => ({
      ...(await f.inspectBundle()),
      nodePath: process.execPath,
      servicePath: fileURLToPath(new URL("./fakes/desktop-child.ts", import.meta.url)),
    }),
    stopTimeoutMs: 1000,
    ...extra,
  });
  owners.push(supervisor);
  return { ...f, supervisor };
}
/** A second app's supervisor on the same state folder, as when a new build opens. */
function nextApp(f: ReturnType<typeof fixture>, endpointWaitMs?: number) {
  const supervisor = new DesktopSupervisor({
    uid: process.getuid!(),
    homeDir: f.dir,
    admitBundle: async () => ({
      ...(await f.inspectBundle()),
      nodePath: process.execPath,
      servicePath: fileURLToPath(new URL("./fakes/desktop-child.ts", import.meta.url)),
    }),
    stopTimeoutMs: 1000,
    ...(endpointWaitMs !== undefined && { endpointWaitMs }),
  });
  owners.push(supervisor);
  const selection = { ...f.selection, serviceInstance: randomUUID() };
  selection.environment = {
    ...selection.environment,
    SHELLBELL_SERVICE_INSTANCE: selection.serviceInstance,
  };
  return { supervisor, selection };
}
it("starts once an earlier app's service, still stopping as the new app opens, has gone", async () => {
  const f = fixture();
  const old = await f.supervisor.start(f.selection);
  const next = nextApp(f);
  const starting = next.supervisor.start(next.selection);
  // The earlier app finishes quitting 5 s later; its service stops with it.
  await new Promise((resolve) => setTimeout(resolve, 5000));
  await f.supervisor.close();
  const job = await starting;
  expect(job.loaded).toBe(true);
  expect(job.pid).not.toBe(old.pid);
  expect(processAlive(old.pid!)).toBe(false);
}, 20_000);
it("still refuses a live service that doesn't go", async () => {
  const f = fixture();
  const old = await f.supervisor.start(f.selection);
  const next = nextApp(f, 1500);
  await expect(next.supervisor.start(next.selection)).rejects.toMatchObject({ code: "conflict" });
  expect((await f.supervisor.inspect(f.selection)).pid).toBe(old.pid);
  expect(processAlive(old.pid!)).toBe(true);
});
it("closing while a start waits for the endpoint to go ends the wait at once", async () => {
  // Quitting the new app mid-wait must not hold its quit for the 20 s wait.
  const f = fixture();
  const old = await f.supervisor.start(f.selection);
  const next = nextApp(f);
  const starting = next.supervisor.start(next.selection);
  const refused = expect(starting).rejects.toMatchObject({ code: "conflict" });
  await new Promise((resolve) => setTimeout(resolve, 300));
  const closing = Date.now();
  await next.supervisor.close();
  await refused;
  expect(Date.now() - closing).toBeLessThan(2000);
  expect(processAlive(old.pid!)).toBe(true);
});
it("takes over a socket file left by a service that died", async () => {
  const f = fixture();
  const old = await f.supervisor.start(f.selection);
  process.kill(old.pid!, "SIGKILL");
  await vi.waitFor(() => expect(processAlive(old.pid!)).toBe(false));
  expect(existsSync(join(f.stateDir, "agent.sock"))).toBe(true);
  const next = nextApp(f, 1500);
  const job = await next.supervisor.start(next.selection);
  expect(job.loaded).toBe(true);
  // The new service goes first: the earlier supervisor's own stop checks the endpoint is free.
  await next.supervisor.close();
});
it("waits for an exiting service to let go of the endpoint's guard before starting", async () => {
  // The exiting service removes its socket first, then closes its listener and releases the
  // guard; a new service that tried to take the guard meanwhile would fail at once.
  const f = fixture();
  const guard = join(f.stateDir, "agent.sock.lock");
  mkdirSync(guard, { mode: 0o700 });
  writeFileSync(join(guard, `owner-${process.pid}-${randomUUID()}`), "");
  const released = Date.now() + 1500;
  setTimeout(() => rmSync(guard, { recursive: true, force: true }), 1500);
  const job = await f.supervisor.start(f.selection);
  expect(job.loaded).toBe(true);
  expect(Date.now()).toBeGreaterThanOrEqual(released - 50);
});
it("certifies a real child then stops it by closing only the private owner pipe", async () => {
  const f = fixture();
  const job = await f.supervisor.start(f.selection);
  expect(job.loaded).toBe(true);
  expect(job.pid).toBeGreaterThan(0);
  expect(existsSync(join(f.stateDir, "desktop-exit.json"))).toBe(false);
  await f.supervisor.stop({ revision: null, runtime: f.runtime(f.selection, job.pid!).process });
  expect(JSON.parse(readFileSync(join(f.stateDir, "desktop-exit.json"), "utf8"))).toEqual({
    pid: job.pid,
    reason: "owner-eof",
  });
  expect((await f.supervisor.inspect(f.selection)).loaded).toBe(false);
});
it("refuses a stale runtime without interrupting the owned child", async () => {
  const f = fixture();
  const job = await f.supervisor.start(f.selection);
  await expect(
    f.supervisor.stop({ revision: null, runtime: f.runtime(f.selection, job.pid! + 1).process }),
  ).rejects.toMatchObject({ code: "conflict" });
  expect((await f.supervisor.inspect(f.selection)).pid).toBe(job.pid);
});
it("does not report a child that exits early as ready", async () => {
  const f = fixture("early");
  await expect(f.supervisor.start(f.selection)).rejects.toThrow();
  expect((await f.supervisor.inspect(f.selection)).loaded).toBe(false);
});
it.each(["inspect", "start"])("recovers an unexpectedly exited child through %s", async (entry) => {
  const f = fixture();
  const job = await f.supervisor.start(f.selection);
  process.kill(job.pid!, "SIGKILL");
  await vi.waitFor(() => expect(processAlive(job.pid!)).toBe(false));
  // This minimal child uses net.Server, not the real ControlEndpoint's stale-socket reclaim.
  rmSync(join(f.stateDir, "agent.sock"), { force: true });
  const next = { ...f.selection, serviceInstance: randomUUID() };
  next.environment = { ...next.environment, SHELLBELL_SERVICE_INSTANCE: next.serviceInstance };
  if (entry === "inspect") expect((await f.supervisor.inspect(next)).loaded).toBe(false);
  const restarted = await f.supervisor.start(next);
  expect(restarted.loaded).toBe(true);
  expect(restarted.pid).not.toBe(job.pid);
  await f.supervisor.stop({ revision: null, runtime: f.runtime(next, restarted.pid!).process });
});
it.each(["inspect", "status"])(
  "keeps a foreign endpoint observable after child exit through %s",
  async (entry) => {
    const f = fixture();
    const job = await f.supervisor.start(f.selection);
    process.kill(job.pid!, "SIGKILL");
    await vi.waitFor(() => expect(processAlive(job.pid!)).toBe(false));
    const next = { ...f.selection, serviceInstance: randomUUID() };
    rmSync(join(f.stateDir, "agent.sock"), { force: true });
    const foreign = createServer((socket) => {
      socket.once("data", () => {
        socket.end(`${JSON.stringify({ ok: true, data: f.runtime(next, process.pid) })}\n`);
      });
    });
    foreign.listen(join(f.stateDir, "agent.sock"));
    await once(foreign, "listening");
    chmodSync(join(f.stateDir, "agent.sock"), 0o600);
    const coordinator = new NativeCoordinator({
      store: f.store,
      platform: f.platform,
      desktop: f.supervisor,
      bundlePath: f.bundle,
      uid: process.getuid!(),
      homeDir: f.dir,
      agentVersion: "1.0.0",
      defaultStateDir: f.stateDir,
    });
    try {
      if (entry === "inspect") {
        expect(await f.supervisor.inspect(next)).toMatchObject({ loaded: false, pid: null });
      } else {
        await f.store.mutate(null, async (tx) => {
          tx.publish({ v: 1, selection: f.selection, transition: null, recovery: null });
        });
        expect(await coordinator.status()).toMatchObject({
          desktop: { loaded: false, pid: null },
          local: { kind: "foreign" },
        });
        await expect(
          coordinator.execute({ v: 1, id: 1, cmd: "settings.get" }),
        ).resolves.toBeDefined();
      }
      await expect(f.supervisor.start(next)).rejects.toMatchObject({ code: "conflict" });
      expect(foreign.listening).toBe(true);
    } finally {
      await new Promise<void>((resolve, reject) =>
        foreign.close((error) => (error ? reject(error) : resolve())),
      );
      await coordinator.close();
    }
  },
);
it("closes the owner channel while startup is still waiting for readiness", async () => {
  const f = fixture("unready");
  const starting = f.supervisor.start(f.selection);
  const rejected = expect(starting).rejects.toMatchObject({ code: "unavailable" });
  await vi.waitFor(async () => expect((await f.supervisor.inspect(f.selection)).loaded).toBe(true));
  await f.supervisor.close();
  await rejected;
  expect(JSON.parse(readFileSync(join(f.stateDir, "desktop-exit.json"), "utf8")).reason).toBe(
    "owner-eof",
  );
});
it("escalates a hung verified child using its owned handle and verifies its exit", async () => {
  const f = fixture("hung");
  const job = await f.supervisor.start(f.selection);
  await f.supervisor.stop({ revision: null, runtime: f.runtime(f.selection, job.pid!).process });
  expect(JSON.parse(readFileSync(join(f.stateDir, "desktop-exit.json"), "utf8")).reason).toBe(
    "sigterm",
  );
});
it("never launches a legacy selection through the desktop supervisor", async () => {
  const f = fixture();
  await expect(f.supervisor.start({ ...f.selection, mode: "manual" })).rejects.toMatchObject({
    code: "conflict",
  });
  expect(existsSync(join(f.stateDir, "desktop-exit.json"))).toBe(false);
});
it("fails closed after actual controller death without killing a terminal process", async () => {
  const f = fixture();
  writeFileSync(
    join(f.stateDir, "desktop-fixture.json"),
    JSON.stringify({ fp: f.identity.fp, slowExit: true }),
    { mode: 0o600 },
  );
  writeFileSync(join(f.stateDir, "desktop-selection.json"), JSON.stringify(f.selection), {
    mode: 0o600,
  });
  const bridge = spawn(
    process.execPath,
    [
      "--import",
      import.meta.resolve("tsx"),
      fileURLToPath(new URL("./fakes/desktop-bridge.ts", import.meta.url)),
      f.stateDir,
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  const lines = createInterface({ input: bridge.stdout });
  bridge.stderr.resume();
  try {
    const [line] = await once(lines, "line");
    const job = JSON.parse(line);
    expect(job.loaded).toBe(true);
    const exited = once(bridge, "exit");
    bridge.kill("SIGKILL");
    await exited;
    await vi.waitFor(() => {
      expect(JSON.parse(readFileSync(join(f.stateDir, "desktop-exit.json"), "utf8"))).toEqual({
        pid: job.pid,
        reason: "owner-eof",
      });
      expect(processAlive(job.pid)).toBe(false);
    });
  } finally {
    lines.close();
    if (bridge.exitCode === null && bridge.signalCode === null) bridge.kill("SIGKILL");
  }
});
it("does not signal an owned hung child when the endpoint identity has changed", async () => {
  const f = fixture("hung");
  const job = await f.supervisor.start(f.selection);
  const settings = join(f.stateDir, "desktop-fixture.json");
  writeFileSync(settings, JSON.stringify({ fp: f.identity.fp, behavior: "hung", foreign: true }), {
    mode: 0o600,
  });
  try {
    await expect(
      f.supervisor.stop({ revision: null, runtime: f.runtime(f.selection, job.pid!).process }),
    ).rejects.toMatchObject({ code: "conflict" });
    expect(existsSync(join(f.stateDir, "desktop-exit.json"))).toBe(false);
  } finally {
    writeFileSync(settings, JSON.stringify({ fp: f.identity.fp, behavior: "hung" }), {
      mode: 0o600,
    });
  }
});

describe("start diagnostics", () => {
  it("records a service that exits before it is ready, with its exit code and stderr", async () => {
    const records: StartDiagnostic[] = [];
    const f = fixture("early", { diagnostics: (entry) => records.push(entry) });
    await expect(f.supervisor.start(f.selection)).rejects.toMatchObject({ code: "unavailable" });
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      stateDir: f.selection.stateDir,
      level: "warn",
      msg: "service start failed",
      fields: {
        reason: "exited-before-ready",
        code: "unavailable",
        exitCode: 2,
        exitSignal: null,
        spawnError: null,
      },
    });
    // The home folder never appears; the service's own line does.
    expect(records[0]!.stderr).toEqual([
      "Shellbell service unavailable: stage=bundle-check code=unsafe-state",
      "~/state/x",
    ]);
    expect(JSON.stringify({ ...records[0], stateDir: null })).not.toContain(f.dir);
  });
  it("records a service that never answers in time", async () => {
    const records: StartDiagnostic[] = [];
    const f = fixture("unready", {
      readyWaitMs: 300,
      diagnostics: (entry) => records.push(entry),
    });
    await expect(f.supervisor.start(f.selection)).rejects.toMatchObject({ code: "unavailable" });
    expect(records.at(-1)?.fields).toMatchObject({
      reason: "ready-timeout",
      code: "unavailable",
      lastKind: "absent",
    });
    expect(records.at(-1)?.fields.readyWaitMs).toBeLessThanOrEqual(300);
  });
  it("holds the ready wait inside the start's overall budget", async () => {
    const records: StartDiagnostic[] = [];
    const f = fixture("unready", {
      readyWaitMs: 30_000,
      startBudgetMs: 400,
      diagnostics: (entry) => records.push(entry),
    });
    const began = Date.now();
    await expect(f.supervisor.start(f.selection)).rejects.toMatchObject({ code: "unavailable" });
    expect(Date.now() - began).toBeLessThan(5000);
    expect(records.at(-1)?.fields.reason).toBe("ready-timeout");
  });
  it("records an endpoint another service keeps", async () => {
    const records: StartDiagnostic[] = [];
    const f = fixture();
    await f.supervisor.start(f.selection);
    const next = new DesktopSupervisor({
      uid: process.getuid!(),
      homeDir: f.dir,
      admitBundle: async () => ({
        ...(await f.inspectBundle()),
        nodePath: process.execPath,
        servicePath: fileURLToPath(new URL("./fakes/desktop-child.ts", import.meta.url)),
      }),
      endpointWaitMs: 300,
      diagnostics: (entry) => records.push(entry),
    });
    owners.push(next);
    const selection = { ...f.selection, serviceInstance: randomUUID() };
    selection.environment = {
      ...selection.environment,
      SHELLBELL_SERVICE_INSTANCE: selection.serviceInstance,
    };
    await expect(next.start(selection)).rejects.toMatchObject({ code: "conflict" });
    expect(records).toEqual([
      expect.objectContaining({
        fields: expect.objectContaining({
          reason: "endpoint-busy",
          code: "conflict",
          endpointKind: "verified",
        }),
      }),
    ]);
    expect(records[0]!.stderr).toBeUndefined();
  });
  it("records how long a start that worked took", async () => {
    const records: StartDiagnostic[] = [];
    const f = fixture("normal", { diagnostics: (entry) => records.push(entry) });
    await f.supervisor.start(f.selection);
    expect(records).toEqual([
      {
        stateDir: f.selection.stateDir,
        level: "info",
        msg: "service start ready",
        fields: {
          bundleCheckMs: expect.any(Number),
          endpointWaitMs: expect.any(Number),
          readyMs: expect.any(Number),
        },
      },
    ]);
  });
});
