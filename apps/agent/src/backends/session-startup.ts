import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import {
  type BackendName,
  type TerminalSetup,
  terminalNeedsAttention,
  terminalSetupText,
  terminalsToSetUp,
} from "@shellbell/protocol";
import { findHerdrExecutable } from "./herdr/executable.js";
import type { BackendRegistry } from "./registry.js";
import { BackendUnavailable, NotShownOnComputer } from "./types.js";

const APPLICATIONS = {
  iterm2: { bundle: "iTerm.app", label: "iTerm2" },
} as const;
const run = promisify(execFile);

export function macApplicationLauncher(
  name: keyof typeof APPLICATIONS,
  options: {
    platform?: string;
    roots?: readonly string[];
    exists?: (path: string) => boolean;
    execute?: (file: string, args: string[]) => Promise<unknown>;
  } = {},
) {
  if ((options.platform ?? process.platform) !== "darwin") return null;
  const roots = options.roots ?? ["/Applications", join(homedir(), "Applications")];
  const exists = options.exists ?? existsSync;
  const definition = APPLICATIONS[name];
  const application = () => roots.map((root) => join(root, definition.bundle)).find(exists);
  return {
    available: () => application() !== undefined,
    start: async () => {
      const path = application();
      if (!path)
        throw new BackendUnavailable(
          `${definition.label} is not installed`,
          `Install ${definition.label} on your computer.`,
        );
      try {
        await (
          options.execute ?? ((file, args) => run(file, args, { timeout: 5000, maxBuffer: 4096 }))
        )("/usr/bin/open", ["-g", "-a", path]);
      } catch {
        throw new BackendUnavailable(
          `Could not launch ${definition.label}`,
          `Open ${definition.label} on your computer and check its local API.`,
        );
      }
    },
  };
}

/**
 * Asks Launch Services for an app's location by bundle ID; it neither opens nor controls it. The
 * framework name arrives as an argument, so the bundle check does not read it as a package import.
 * Finder is looked up too: where the registry cannot answer, it is missing as well, and the
 * script prints "?" so that is not mistaken for the app being absent.
 */
const FIND_APPLICATION = `function run(argv) {
  ObjC.import(argv[1]);
  const find = (id) => $.NSWorkspace.sharedWorkspace.URLForApplicationWithBundleIdentifier(id);
  if (find("com.apple.finder").isNil()) return "?";
  const url = find(argv[0]);
  return url.isNil() ? "" : ObjC.unwrap(url.path);
}`;

/**
 * Whether a Mac application is installed anywhere, for saying it is missing. Its usual folders
 * answer at once; otherwise macOS's own app registry, which the Mac app's Open button also uses,
 * is asked in the background at most once a minute. Until it answers, or when it cannot (even
 * silently), the answer is undefined, which callers treat as installed-but-closed.
 */
export function macApplicationInstalled(
  bundleId: string,
  inUsualFolder: () => boolean,
  options: {
    execute?: (file: string, args: string[]) => Promise<{ stdout: string }>;
    exists?: (path: string) => boolean;
    now?: () => number;
    onChange?: () => void;
  } = {},
): () => boolean | undefined {
  const execute =
    options.execute ??
    ((file: string, args: string[]) =>
      run(file, args, { timeout: 2000, maxBuffer: 64 * 1024, encoding: "utf8" }));
  const exists = options.exists ?? existsSync;
  const now = options.now ?? Date.now;
  let known: boolean | undefined;
  let checkedAt = Number.NEGATIVE_INFINITY;
  let checking = false;
  const check = async () => {
    let found: boolean | undefined;
    try {
      const { stdout } = await execute("/usr/bin/osascript", [
        "-l",
        "JavaScript",
        "-e",
        FIND_APPLICATION,
        bundleId,
        "AppKit",
      ]);
      const path = stdout.replace(/\n$/, "");
      found = path === "?" ? undefined : path === "" ? false : exists(path) ? true : undefined;
    } catch {
      found = undefined;
    }
    checkedAt = now();
    checking = false;
    if (found !== known) {
      known = found;
      options.onChange?.();
    }
  };
  return () => {
    if (inUsualFolder()) return true;
    if (!checking && now() - checkedAt >= 60_000) {
      checking = true;
      void check();
    }
    return known;
  };
}

export function herdrServerLauncher(
  options: {
    env?: NodeJS.ProcessEnv;
    executable?: (path: string) => boolean;
    spawnImpl?: typeof spawn;
  } = {},
) {
  const binary = () => findHerdrExecutable(options.env, options.executable);
  return {
    available: () => binary() !== undefined,
    start: async (): Promise<void> => {
      const file = binary();
      if (!file)
        throw new BackendUnavailable("Herdr is not installed", "Install Herdr on your computer.");
      await new Promise<void>((resolve, reject) => {
        const child = (options.spawnImpl ?? spawn)(file, ["server"], {
          detached: true,
          stdio: "ignore",
          env: options.env ?? process.env,
        });
        child.once("error", () =>
          reject(new BackendUnavailable("Could not start Herdr", "Check your Herdr installation.")),
        );
        child.once("spawn", () => {
          child.unref();
          resolve();
        });
      });
    },
  };
}

export function waitForBackend(
  registry: Pick<BackendRegistry, "connected" | "on">,
  name: BackendName,
  timeoutMs = 20_000,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      unsubscribe();
      reject(
        new BackendUnavailable(
          `${name} did not become ready`,
          "Check the terminal application's local API on your computer.",
        ),
      );
    }, timeoutMs);
    timeout.unref();
    const check = () => {
      if (!registry.connected().some((backend) => backend.name === name)) return;
      clearTimeout(timeout);
      unsubscribe();
      resolve();
    };
    const unsubscribe = registry.on(check);
    check();
  });
}

/**
 * Waits for iTerm2 to connect. When it needs a person at the computer, the phone hears that in
 * plain words: at once, or, for an API that reads as off, after the wait, because an iTerm2 that
 * has only just opened reports that for a moment.
 */
export async function waitForITerm(
  registry: Pick<BackendRegistry, "connected" | "on">,
  issue: () => TerminalSetup["issue"],
  timeoutMs?: number,
): Promise<void> {
  const connected = () => registry.connected().some((backend) => backend.name === "iterm2");
  const step = (): TerminalSetup | null => {
    const setup = { name: "iterm2", connected: false, issue: issue() };
    return !connected() && terminalsToSetUp([setup]).length > 0 ? setup : null;
  };
  const refusal = (setup: TerminalSetup) => {
    const { status, fix } = terminalSetupText(setup, "phone");
    return new NotShownOnComputer(`${status} ${fix ?? ""}`.trim());
  };
  const now = step();
  if (now && terminalNeedsAttention(now)) throw refusal(now);
  try {
    await waitForBackend(registry, "iterm2", timeoutMs);
  } catch (error) {
    const left = step();
    throw left ? refusal(left) : error;
  }
}
