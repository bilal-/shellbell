import { paths } from "../config.js";
import { createLogger } from "../log.js";

/** Metadata only: codes, stages, durations, exit codes and signals. Never content or paths. */
export type StartDiagnosticFields = Record<string, string | number | boolean | null>;

export interface StartDiagnostic {
  /** The service's state folder; its agent.log keeps the record. Null when not yet known. */
  stateDir: string | null;
  level: "info" | "warn";
  msg: string;
  fields: StartDiagnosticFields;
  /** The last lines the service wrote to stderr, already bounded and sanitized. Log file only. */
  stderr?: string[];
}

export type StartDiagnostics = (entry: StartDiagnostic) => void;

/** Prefix of the controller's stderr lines that the Mac app copies into the unified log. */
export const DIAGNOSTIC_PREFIX = "shellbell-diag ";

const MAX_LINES = 4;
const MAX_LINE = 200;
const MAX_TAIL = 4096;

/**
 * Keeps the last bytes a child wrote to stderr so a failed start can say why. Bounded in memory;
 * {@link lines} drops control characters, shortens each line and replaces the home folder.
 */
export class StderrTail {
  private buffer = "";
  constructor(private readonly homeDir: string) {}
  push(chunk: Buffer | string): void {
    this.buffer = (this.buffer + chunk.toString()).slice(-MAX_TAIL);
  }
  lines(): string[] {
    const home = this.homeDir.replace(/\/+$/, "");
    return this.buffer
      .split("\n")
      .map((line) => {
        let clean = [...line]
          .map((char) => (char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127 ? " " : char))
          .join("")
          .trim();
        if (home.length > 1) clean = clean.split(home).join("~");
        return clean.length > MAX_LINE ? `${clean.slice(0, MAX_LINE)}…` : clean;
      })
      .filter((line) => line.length > 0)
      .slice(-MAX_LINES);
  }
}

/**
 * The controller's record of a start: the service's agent.log in its state folder keeps it, and a
 * one-line metadata copy goes to stderr, which the Mac app logs (stderr tail excluded).
 */
export function controllerStartDiagnostics(
  writeStderr: (line: string) => void = (line) => process.stderr.write(line),
): StartDiagnostics {
  return (entry) => {
    const fields = { source: "controller", ...entry.fields };
    try {
      if (entry.stateDir) {
        const log = createLogger({ file: paths(entry.stateDir).log, stdout: false });
        log[entry.level](
          entry.msg,
          entry.stderr?.length ? { ...fields, stderr: entry.stderr } : fields,
        );
      }
      writeStderr(`${DIAGNOSTIC_PREFIX}${JSON.stringify({ msg: entry.msg, ...fields })}\n`);
    } catch {
      // Diagnostics never change the outcome of a start.
    }
  };
}

export function failureCode(error: unknown): string {
  if (
    error &&
    typeof error === "object" &&
    "code" in error &&
    typeof error.code === "string" &&
    /^[a-z][a-z-]{0,40}$/.test(error.code)
  )
    return error.code;
  if (
    error &&
    typeof error === "object" &&
    "code" in error &&
    typeof error.code === "string" &&
    /^E[A-Z]{1,20}$/.test(error.code)
  )
    return error.code;
  return "unknown";
}
