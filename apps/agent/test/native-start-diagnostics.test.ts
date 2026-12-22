import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import {
  controllerStartDiagnostics,
  DIAGNOSTIC_PREFIX,
  failureCode,
  StderrTail,
} from "../src/native/start-diagnostics.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

it("keeps only the last few short, clean stderr lines, without the home folder", () => {
  const tail = new StderrTail("/Users/someone/");
  tail.push("first\nsecond\n");
  tail.push(`third /Users/someone/.shellbell/x\u0007\nfourth\n${"y".repeat(500)}\n\n`);
  const lines = tail.lines();
  expect(lines).toHaveLength(4);
  expect(lines[0]).toBe("second");
  expect(lines[1]).toBe("third ~/.shellbell/x");
  expect(lines[3]).toHaveLength(201);
  tail.push("z".repeat(100_000));
  expect(tail.lines().join("").length).toBeLessThanOrEqual(4 * 201);
});

it("writes a start record to the service log and one metadata line to stderr", () => {
  const stateDir = realpathSync(mkdtempSync(join(tmpdir(), "sb-diag-")));
  dirs.push(stateDir);
  const lines: string[] = [];
  const record = controllerStartDiagnostics((line) => lines.push(line));
  record({
    stateDir,
    level: "warn",
    msg: "service start failed",
    fields: { reason: "ready-timeout", code: "unavailable", elapsedMs: 31000 },
    stderr: ["Shellbell service unavailable: stage=start code=unknown error=Error"],
  });
  const logged = JSON.parse(readFileSync(join(stateDir, "agent.log"), "utf8").trim());
  expect(logged).toMatchObject({
    level: "warn",
    msg: "service start failed",
    source: "controller",
    reason: "ready-timeout",
    stderr: ["Shellbell service unavailable: stage=start code=unknown error=Error"],
  });
  expect(lines).toHaveLength(1);
  expect(lines[0]!.startsWith(DIAGNOSTIC_PREFIX)).toBe(true);
  // The stderr tail stays in the private log file.
  expect(JSON.parse(lines[0]!.slice(DIAGNOSTIC_PREFIX.length))).toEqual({
    msg: "service start failed",
    source: "controller",
    reason: "ready-timeout",
    code: "unavailable",
    elapsedMs: 31000,
  });
});

it("without a state folder still tells the app", () => {
  const lines: string[] = [];
  controllerStartDiagnostics((line) => lines.push(line))({
    stateDir: null,
    level: "warn",
    msg: "remote access start failed",
    fields: { stage: "status", code: "unavailable" },
  });
  expect(lines).toHaveLength(1);
});

it("reports only code-shaped failure codes", () => {
  expect(failureCode(Object.assign(new Error("x"), { code: "unsafe-state" }))).toBe("unsafe-state");
  expect(failureCode(Object.assign(new Error("x"), { code: "ENOENT" }))).toBe("ENOENT");
  expect(failureCode(Object.assign(new Error("x"), { code: "/Users/someone/secret" }))).toBe(
    "unknown",
  );
  expect(failureCode("plain")).toBe("unknown");
});
