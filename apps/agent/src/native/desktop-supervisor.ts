import { type ChildProcess, spawn } from "node:child_process";
import { performance } from "node:perf_hooks";
import type { Writable } from "node:stream";
import { paths } from "../config.js";
import { controlGuardHeld } from "../control-guard.js";
import { ServiceReadiness } from "../service-readiness.js";
import { inspectBundleRuntime } from "./bundle-runtime.js";
import {
  NativeControllerError,
  type NativeExpected,
  type NativeJob,
  type NativeSelection,
  NativeSelectionSchema,
} from "./protocol.js";
import { sanitizeNativeEnvironment } from "./service-entry.js";
import {
  failureCode,
  type StartDiagnosticFields,
  type StartDiagnostics,
  StderrTail,
} from "./start-diagnostics.js";

interface OwnedChild {
  child: ChildProcess;
  pipe: Writable;
  selection: NativeSelection;
  exited: boolean;
  exitCode: number | null;
  exitSignal: string | null;
  spawnError: string | null;
  /** Resolves once the child has exited and its output pipes have closed. */
  closed: Promise<void>;
  stderr: StderrTail;
  stopping?: Promise<void>;
}
/** A start that failed, with the reason recorded for diagnostics. */
class StartFailure extends Error {
  constructor(
    readonly error: unknown,
    readonly reason: string,
    readonly fields: StartDiagnosticFields = {},
  ) {
    super(reason);
  }
}
export class DesktopSupervisor {
  private owned?: OwnedChild;
  private starting?: Promise<NativeJob>;
  private closed = false;
  private readonly readiness: ServiceReadiness;
  private readonly clock;
  constructor(
    private readonly options: {
      uid: number;
      homeDir: string;
      admitBundle?: typeof inspectBundleRuntime;
      readiness?: ServiceReadiness;
      clock?: { now(): number; sleep(ms: number): Promise<void> };
      stopTimeoutMs?: number;
      /**
       * How long a start waits for a service already on the endpoint to go, such as the one of
       * an app still quitting as this one opens. Together with the readiness wait it is held to
       * `startBudgetMs`, inside the controller's 60 s for a change.
       */
      endpointWaitMs?: number;
      /**
       * How long a spawned service has to answer on its endpoint. Before it does, the service
       * checks its own bundle again, which runs several helper programs, each allowed 10 s; just
       * after a wake that alone has to fit. With the endpoint wait, still within the controller's
       * 60 s for a change.
       */
      readyWaitMs?: number;
      /** The most a start may take from the bundle check to a ready service. */
      startBudgetMs?: number;
      /** Records why a start failed, and how long a successful one took. */
      diagnostics?: StartDiagnostics;
    },
  ) {
    this.readiness = options.readiness ?? new ServiceReadiness();
    this.clock = options.clock ?? {
      now: () => performance.now(),
      sleep: (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
    };
  }
  async inspect(selection: NativeSelection): Promise<NativeJob> {
    const owned = this.owned;
    if (
      owned &&
      !owned.exited &&
      (owned.selection.serviceInstance !== selection.serviceInstance ||
        owned.selection.bundlePath !== selection.bundlePath)
    )
      throw new NativeControllerError("conflict");
    return {
      registration: "not-registered",
      loaded: !!owned && !owned.exited,
      pid: owned && !owned.exited ? (owned.child.pid ?? null) : null,
      bundlePath: selection.bundlePath,
    };
  }
  start(selection: NativeSelection): Promise<NativeJob> {
    if (this.closed || this.starting || (this.owned && !this.owned.exited))
      return Promise.reject(new NativeControllerError("busy"));
    if (!NativeSelectionSchema.safeParse(selection).success || selection.mode !== "desktop")
      return Promise.reject(new NativeControllerError("conflict"));
    this.starting = this.launch(structuredClone(selection)).finally(() => {
      this.starting = undefined;
    });
    return this.starting;
  }
  private async launch(selection: NativeSelection): Promise<NativeJob> {
    const began = this.clock.now();
    const elapsed = () => Math.round(this.clock.now() - began);
    let stage = "stop-previous";
    let owned: OwnedChild | undefined;
    try {
      if (this.owned) await this.stopOwned(this.owned);
      stage = "bundle-check";
      const runtime = await (this.options.admitBundle ?? inspectBundleRuntime)(
        selection.bundlePath,
      );
      const bundleCheckMs = elapsed();
      if (runtime.agentVersion !== selection.agentVersion || this.closed)
        throw new StartFailure(
          new NativeControllerError("conflict"),
          this.closed ? "closed" : "version-mismatch",
        );
      stage = "endpoint-wait";
      await this.awaitFreeEndpoint(paths(selection.stateDir).sock);
      const endpointWaitMs = elapsed() - bundleCheckMs;
      stage = "spawn";
      owned = this.spawnChild(runtime.nodePath, runtime.servicePath, selection);
      const job = await this.awaitReady(owned, selection, began);
      this.options.diagnostics?.({
        stateDir: selection.stateDir,
        level: "info",
        msg: "service start ready",
        fields: {
          bundleCheckMs,
          endpointWaitMs,
          readyMs: elapsed() - bundleCheckMs - endpointWaitMs,
        },
      });
      return job;
    } catch (caught) {
      const failure =
        caught instanceof StartFailure ? caught : new StartFailure(caught, `${stage}-failed`);
      let stopError: unknown;
      if (owned) {
        try {
          await this.stopOwned(owned);
        } catch (error) {
          stopError = error;
        }
        // The exit code and the last stderr lines arrive with the child's exit.
        await Promise.race([owned.closed, this.clock.sleep(500)]);
      }
      this.options.diagnostics?.({
        stateDir: selection.stateDir,
        level: "warn",
        msg: "service start failed",
        fields: {
          reason: failure.reason,
          code: failureCode(failure.error),
          elapsedMs: elapsed(),
          ...failure.fields,
          ...(owned && {
            exitCode: owned.exitCode,
            exitSignal: owned.exitSignal,
            spawnError: owned.spawnError,
          }),
          ...(stopError !== undefined && { stopFailed: failureCode(stopError) }),
        },
        ...(owned && { stderr: owned.stderr.lines() }),
      });
      throw stopError ?? failure.error;
    }
  }
  private spawnChild(nodePath: string, servicePath: string, selection: NativeSelection) {
    const child = spawn(nodePath, [servicePath, "desktop"], {
      cwd: this.options.homeDir,
      env: sanitizeNativeEnvironment(selection, this.options.homeDir, process.env),
      stdio: ["ignore", "pipe", "pipe", "pipe"],
    });
    let exited!: () => void;
    const owned: OwnedChild = {
      child,
      pipe: child.stdio[3] as Writable,
      selection,
      exited: false,
      exitCode: null,
      exitSignal: null,
      spawnError: null,
      closed: new Promise<void>((resolve) => {
        exited = resolve;
      }),
      stderr: new StderrTail(this.options.homeDir),
    };
    this.owned = owned;
    child.once("exit", (code, signal) => {
      owned.exited = true;
      owned.exitCode = code;
      owned.exitSignal = signal;
    });
    child.once("close", () => exited());
    child.once("error", (error) => {
      owned.exited = true;
      owned.spawnError = failureCode(error);
      exited();
    });
    // Drain without forwarding child output. Only a bounded stderr tail is kept, for a failed
    // start's record; terminal content never goes to stderr.
    child.stdout?.resume();
    child.stderr?.on("data", (chunk: Buffer) => owned.stderr.push(chunk));
    owned.pipe.on("error", () => {});
    return owned;
  }
  private async awaitReady(
    owned: OwnedChild,
    selection: NativeSelection,
    began: number,
  ): Promise<NativeJob> {
    const { child } = owned;
    owned.pipe.write(`${JSON.stringify({ v: 1, instance: selection.serviceInstance })}\n`);
    // The whole start, endpoint wait included, ends well inside the controller's 60 s for a
    // change, so a slow start fails with its reason instead of an unknown outcome.
    const deadline = Math.min(
      this.clock.now() + (this.options.readyWaitMs ?? 30_000),
      began + (this.options.startBudgetMs ?? 50_000),
    );
    const waitMs = Math.round(deadline - this.clock.now());
    let lastKind = "none";
    while (this.clock.now() < deadline) {
      if (owned.exited || this.closed || !child.pid)
        throw new StartFailure(
          new NativeControllerError("unavailable"),
          this.closed ? "closed" : !child.pid ? "spawn-failed" : "exited-before-ready",
        );
      const observed = await this.readiness.observe(
        paths(selection.stateDir).sock,
        {
          stateDir: selection.stateDir,
          computerFp: selection.computerFp,
          serviceInstance: selection.serviceInstance,
          pid: child.pid,
        },
        Math.min(500, deadline - this.clock.now()),
      );
      lastKind = observed.kind;
      if (
        observed.kind === "verified" &&
        observed.local?.process.agentVersion === selection.agentVersion &&
        !owned.exited &&
        !this.closed
      )
        return this.inspect(selection);
      if (observed.kind === "foreign")
        throw new StartFailure(new NativeControllerError("conflict"), "endpoint-foreign");
      await this.clock.sleep(Math.min(25, Math.max(0, deadline - this.clock.now())));
    }
    throw new StartFailure(new NativeControllerError("unavailable"), "ready-timeout", {
      readyWaitMs: waitMs,
      lastKind,
    });
  }
  /**
   * Waits until nothing answers on the endpoint. A service still there may be an earlier app's,
   * stopping now that its app quit; one still there after `endpointWaitMs` is someone else's
   * live service, and a conflict. A socket file no process listens on counts as free: the new
   * service takes it over.
   */
  private async awaitFreeEndpoint(sock: string): Promise<void> {
    const deadline = this.clock.now() + (this.options.endpointWaitMs ?? 20_000);
    for (;;) {
      const observed = await this.readiness.observe(sock);
      if (this.closed) throw new StartFailure(new NativeControllerError("conflict"), "closed");
      // An exiting service removes its socket before it releases the endpoint's guard: a new
      // service started in between would fail to take it.
      const guardHeld = controlGuardHeld(sock);
      if (observed.kind === "absent" && !guardHeld) return;
      if (this.clock.now() >= deadline)
        throw new StartFailure(new NativeControllerError("conflict"), "endpoint-busy", {
          endpointKind: observed.kind,
          guardHeld,
        });
      await this.clock.sleep(Math.min(250, Math.max(0, deadline - this.clock.now())));
    }
  }
  async stop(expect: NativeExpected): Promise<void> {
    const owned = this.owned;
    if (!owned) {
      if (expect.runtime) throw new NativeControllerError("conflict");
      return;
    }
    const runtime = expect.runtime,
      selection = owned.selection;
    if (
      !runtime ||
      runtime.pid !== owned.child.pid ||
      runtime.stateDir !== selection.stateDir ||
      runtime.computerFp !== selection.computerFp ||
      runtime.serviceInstance !== selection.serviceInstance ||
      runtime.agentVersion !== selection.agentVersion
    )
      throw new NativeControllerError("conflict");
    await this.stopOwned(owned);
  }
  async close(): Promise<void> {
    this.closed = true;
    if (this.owned) await this.stopOwned(this.owned);
    await this.starting?.catch(() => {});
    if (this.owned) await this.stopOwned(this.owned);
  }
  private stopOwned(owned: OwnedChild): Promise<void> {
    if (owned.stopping) return owned.stopping;
    owned.stopping = this.finishStop(owned).finally(() => {
      owned.stopping = undefined;
    });
    return owned.stopping;
  }
  private async finishStop(owned: OwnedChild): Promise<void> {
    owned.pipe.end();
    const budget = this.options.stopTimeoutMs ?? 10000;
    const deadline = this.clock.now() + budget,
      escalation = deadline - budget / 2;
    let signalled = false;
    while (!owned.exited && this.clock.now() < deadline) {
      if (!signalled && this.clock.now() >= escalation) {
        const selected = owned.selection;
        const observed = await this.readiness.observe(
          paths(selected.stateDir).sock,
          {
            pid: owned.child.pid,
            stateDir: selected.stateDir,
            computerFp: selected.computerFp,
            serviceInstance: selected.serviceInstance,
          },
          Math.min(500, Math.max(1, deadline - this.clock.now())),
        );
        if (observed.kind === "foreign") throw new NativeControllerError("conflict");
        if (
          observed.kind === "verified" &&
          observed.local?.process.agentVersion === selected.agentVersion &&
          this.owned === owned &&
          !owned.exited
        ) {
          owned.child.kill("SIGTERM");
          signalled = true;
        }
      }
      await this.clock.sleep(Math.min(25, Math.max(0, deadline - this.clock.now())));
    }
    if (!owned.exited) throw new NativeControllerError("unavailable");
    const endpoint = await this.readiness.observe(paths(owned.selection.stateDir).sock);
    if (endpoint.kind !== "absent") throw new NativeControllerError("conflict");
    owned.pipe.destroy();
    if (this.owned === owned) this.owned = undefined;
  }
}
