#!/usr/bin/env node
import { createReadStream, fstatSync, realpathSync } from "node:fs";
import { userInfo } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import pkg from "../package.json" with { type: "json" };
import { paths } from "./config.js";
import { createLogger, type Logger, nativeServiceLogger, safeErrorName } from "./log.js";
import { inspectBundleRuntime } from "./native/bundle-runtime.js";
import { NativeExecutionKindSchema } from "./native/protocol.js";
import { runNativeService, sanitizeNativeEnvironment } from "./native/service-entry.js";
import { failureCode } from "./native/start-diagnostics.js";

/** Where startup got to, for the one line written to stderr if it fails. */
let stage = "arguments";
async function main() {
  if (process.argv.length === 3 && ["--help", "--version"].includes(process.argv[2]!)) {
    process.stdout.write(
      process.argv[2] === "--version" ? `${pkg.version}\n` : "Shellbell native service\n",
    );
    return;
  }
  const mode = NativeExecutionKindSchema.parse(process.argv[2]);
  if (
    process.argv.length !== 3 ||
    process.execArgv.length ||
    process.env.NODE_OPTIONS ||
    process.env.NODE_PATH
  )
    throw new Error();
  const account = userInfo();
  if (process.platform !== "darwin" || account.uid <= 0) throw new Error();
  // Set once the service knows its state folder, so the reason it stops is on record.
  let serviceLog: Logger | undefined;
  const bundlePath = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
  stage = "bundle-check";
  const bundleCheckStarted = performance.now();
  const runtime = await inspectBundleRuntime(bundlePath);
  const bundleCheckMs = Math.round(performance.now() - bundleCheckStarted);
  if (runtime.agentVersion !== pkg.version) throw new Error();
  stage = "owner";
  const root = join(account.homedir, "Library/Application Support/Shellbell");
  const owner = await runNativeService(mode, {
    ...(mode === "desktop"
      ? {
          ownerInput: (() => {
            const stat = fstatSync(3);
            if (!stat.isFIFO() && !stat.isSocket()) throw new Error("invalid owner channel");
            return createReadStream("", { fd: 3, autoClose: true });
          })(),
          onOwnerLost: (error: unknown | null) => {
            serviceLog?.warn(
              error === null
                ? "app connection closed; stopping"
                : "app connection failed; stopping",
            );
            process.exit(error === null ? 0 : 1);
          },
        }
      : {}),
    bundlePath,
    root,
    uid: account.uid,
    async start(selection) {
      stage = "start";
      if (selection.agentVersion !== runtime.agentVersion) throw new Error();
      const environment = sanitizeNativeEnvironment(selection, account.homedir, process.env);
      for (const key of Object.keys(process.env)) delete process.env[key];
      Object.assign(process.env, environment);
      // Dynamic URL keeps the CLI in its own module: its direct-entry guard must never
      // be inlined into this entry bundle and mistake the native process for CLI start.
      const engineUrl = new URL("./cli.js", import.meta.url).href;
      const { buildAgent, shutdown } = (await import(engineUrl)) as typeof import("./cli.js");
      const p = paths(selection.stateDir),
        sink = createLogger({ file: p.log, stdout: false });
      const log = nativeServiceLogger(sink);
      serviceLog = log;
      // Numbers only, so straight to the file: the filtered logger keeps no fields but `err`.
      sink.info("service starting", { bundleCheckMs });
      const engine = await buildAgent(log, undefined, false, {
        paths: p,
        serviceInstance: selection.serviceInstance,
        nativeService: true,
      });
      try {
        await engine.control.start();
        engine.agent.start();
      } catch (error) {
        engine.stopBackendDetectors();
        engine.agent.stop();
        await engine.agent.closePages();
        await engine.control.stop();
        throw error;
      }
      let stopping: Promise<void> | undefined;
      return {
        stop() {
          stopping ??= shutdown(
            engine.agent,
            engine.control,
            (code) => {
              if (code) process.exit(1);
            },
            engine.stopBackendDetectors,
          );
          return stopping;
        },
      };
    },
  });
  const stop = () => {
    serviceLog?.info("asked to stop");
    void owner.stop().then(
      () => process.exit(0),
      () => process.exit(1),
    );
  };
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
}
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url))
  void main().catch((error: unknown) => {
    // Read by the controller for a failed start's record: a stage and a code, never a message.
    process.stderr.write(
      `Shellbell service unavailable: stage=${stage} code=${failureCode(error)} error=${safeErrorName(error)}\n`,
    );
    process.exitCode = 1;
  });
