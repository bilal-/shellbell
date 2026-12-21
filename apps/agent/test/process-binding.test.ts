import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { processConversationReference, processCwd } from "../src/conversation/process-binding.js";

const CLAUDE_ID = "751d88e5-1e9c-437f-92d4-27fa084a5c0c";
const AGY_ID = "ac41fdcd-1d9a-4a5c-9a5f-4d8aad79650d";
const START = "Sat Oct 24 04:16:59 2026";
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function setup(
  ps: string,
  files: (presence: string) => Record<number, readonly string[]> = () => ({}),
) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "shellbell-bind-")));
  dirs.push(root);
  const claudeDir = join(root, "claude");
  const antigravityDir = join(root, "agy");
  mkdirSync(join(claudeDir, "sessions"), { recursive: true });
  const calls: string[][] = [];
  const run = async (file: string, args: readonly string[]) => {
    calls.push([file, ...args]);
    if (file === "ps") return ps;
    const pid = Number(args[args.indexOf("-p") + 1]);
    return (files(join(antigravityDir, "presence"))[pid] ?? [])
      .map((path) => `p${pid}\nn${path}`)
      .join("\n");
  };
  const bind = (tty = "/dev/ttys003") =>
    processConversationReference(tty, new AbortController().signal, {
      run,
      claudeDirs: [claudeDir],
      antigravityDir,
      platform: "darwin",
    });
  const session = (pid: number, value: Record<string, unknown>) =>
    writeFileSync(join(claudeDir, "sessions", `${pid}.json`), JSON.stringify(value));
  return { bind, session, calls, presence: join(antigravityDir, "presence") };
}

describe("binding a terminal to its agent's conversation by process", () => {
  it("proves Claude Code by its session file's pid and start time", async () => {
    const f = setup(
      ` 4000 Ss   ${START}     -zsh\n 4100 S+   ${START}     /usr/local/bin/claude\n`,
    );
    f.session(4100, { pid: 4100, sessionId: CLAUDE_ID, procStart: START });
    expect(await f.bind()).toEqual({
      agent: "claude",
      kind: "id",
      value: CLAUDE_ID,
      owner: `process:/dev/ttys003:4100:${START}`,
    });
    // `ps` runs with the terminal name only, never a path from elsewhere.
    expect(f.calls[0]).toEqual(["ps", "-t", "ttys003", "-o", "pid=,stat=,lstart=,comm="]);
  });

  it("proves Claude Code by its session file whatever its process is called", async () => {
    // Claude Code can show as `node` or its own version number, depending on how it started.
    for (const command of ["node", "2.1.310", "claude-code"]) {
      const f = setup(` 4100 S+   ${START}     ${command}\n`);
      f.session(4100, { pid: 4100, sessionId: CLAUDE_ID, procStart: START });
      expect(await f.bind()).toMatchObject({ agent: "claude", value: CLAUDE_ID });
    }
  });

  it("finds Claude Code's session file in the profile folder its process uses", async () => {
    const f = setup(` 4100 S+   ${START}     claude\n`);
    const profile = join(dirname(f.presence), "..", "claude-work");
    mkdirSync(join(profile, "sessions"), { recursive: true });
    writeFileSync(
      join(profile, "sessions", "4100.json"),
      JSON.stringify({ pid: 4100, sessionId: CLAUDE_ID, procStart: START }),
    );
    const claudeDir = join(dirname(f.presence), "..", "claude");
    const found = await processConversationReference("/dev/ttys003", new AbortController().signal, {
      run: async (file) => (file === "ps" ? ` 4100 S+   ${START}     claude\n` : ""),
      claudeDirs: [claudeDir, profile],
      platform: "darwin",
    });
    expect(found).toMatchObject({ agent: "claude", value: CLAUDE_ID });
  });

  it("proves nothing when two profile folders name different sessions for one process", async () => {
    const f = setup(` 4100 S+   ${START}     claude\n`);
    const root = join(dirname(f.presence), "..");
    for (const [name, id] of [
      ["one", CLAUDE_ID],
      ["two", "8a3cbb43-2f7a-4f7e-9d2b-6f0c2c1f9e10"],
    ] as const) {
      mkdirSync(join(root, name, "sessions"), { recursive: true });
      writeFileSync(
        join(root, name, "sessions", "4100.json"),
        JSON.stringify({ pid: 4100, sessionId: id, procStart: START }),
      );
    }
    // A record that can't be read in another folder is no proof either way.
    mkdirSync(join(root, "broken", "sessions"), { recursive: true });
    writeFileSync(join(root, "broken", "sessions", "4100.json"), "{not json");
    const bind = (dirs: string[]) =>
      processConversationReference("/dev/ttys003", new AbortController().signal, {
        run: async (file) => (file === "ps" ? ` 4100 S+   ${START}     claude\n` : ""),
        claudeDirs: dirs.map((name) => join(root, name)),
        platform: "darwin",
      });
    expect(await bind(["one", "two"])).toBeNull();
    // Even one session recorded in two folders can't say which folder's transcript is live.
    writeFileSync(
      join(root, "two", "sessions", "4100.json"),
      JSON.stringify({ pid: 4100, sessionId: CLAUDE_ID, procStart: START }),
    );
    expect(await bind(["one", "two"])).toBeNull();
    expect(await bind(["broken", "one"])).toMatchObject({ agent: "claude", value: CLAUDE_ID });
  });

  it("asks lsof for numeric addresses so it never waits on name lookups", async () => {
    const f = setup(` 5000 S+   ${START}     antigravity\n`, (presence) => ({
      5000: [join(presence, `${AGY_ID}.lock`)],
    }));
    expect(await f.bind()).toMatchObject({ agent: "agy", value: AGY_ID });
    const lsof = f.calls.find(([file]) => file === "lsof")!;
    expect(lsof).toEqual(expect.arrayContaining(["-n", "-P"]));
  });

  it("proves the conversation a process holds now, not one it held before", async () => {
    let held = AGY_ID;
    const f = setup(` 5000 S+   ${START}     agy\n`, (presence) => ({
      5000: [join(presence, `${held}.lock`)],
    }));
    expect(await f.bind()).toMatchObject({ value: AGY_ID });
    held = CLAUDE_ID;
    expect(await f.bind()).toMatchObject({ value: CLAUDE_ID });
  });

  it("ignores a session file left by an earlier process with the same pid", async () => {
    const f = setup(` 4100 S+   ${START}     claude\n`);
    f.session(4100, { pid: 4100, sessionId: CLAUDE_ID, procStart: "Fri Oct 23 01:00:00 2026" });
    expect(await f.bind()).toBeNull();
  });

  it("ignores agents in the background of the terminal", async () => {
    const f = setup(` 4100 S    ${START}     claude\n`);
    f.session(4100, { pid: 4100, sessionId: CLAUDE_ID, procStart: START });
    expect(await f.bind()).toBeNull();
  });

  it("proves Antigravity by the one presence lock it holds open", async () => {
    const ps = ` 5000 S+   ${START}     agy\n`;
    const holds = (paths: (presence: string) => string[]) =>
      setup(ps, (presence) => ({ 5000: paths(presence) })).bind();
    expect(await holds((presence) => ["/dev/ttys003", join(presence, `${AGY_ID}.lock`)])).toEqual({
      agent: "agy",
      kind: "id",
      value: AGY_ID,
      owner: `process:/dev/ttys003:5000:${START}`,
    });
    expect(await holds(() => [])).toBeNull();
    // Only that tool's own presence folder counts, and only one conversation at a time.
    expect(await holds(() => [`/tmp/presence/${AGY_ID}.lock`])).toBeNull();
    expect(
      await holds((presence) => [
        join(presence, `${AGY_ID}.lock`),
        join(presence, `${CLAUDE_ID}.lock`),
      ]),
    ).toBeNull();
    expect(await holds((presence) => [join(presence, "not-an-id.lock")])).toBeNull();
  });

  it("refuses two different conversations in one terminal's foreground", async () => {
    const f = setup(` 4100 S+   ${START}     claude\n 4200 S+   ${START}     claude\n`);
    f.session(4100, { pid: 4100, sessionId: CLAUDE_ID, procStart: START });
    f.session(4200, { pid: 4200, sessionId: AGY_ID, procStart: START });
    expect(await f.bind()).toBeNull();
  });

  it("refuses anything that isn't a terminal device", async () => {
    const f = setup(` 4100 S+   ${START}     claude\n`);
    f.session(4100, { pid: 4100, sessionId: CLAUDE_ID, procStart: START });
    for (const tty of ["", "ttys003", "/dev/../etc/passwd", "/dev/ttys003; rm", "/tmp/ttys003"])
      expect(await f.bind(tty)).toBeNull();
    expect(f.calls).toEqual([]);
  });

  it("marks a conversation Claude Code moved to the background as such (r2 11)", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "shellbell-bind-")));
    dirs.push(root);
    const claudeDir = join(root, "claude");
    mkdirSync(join(claudeDir, "sessions"), { recursive: true });
    const JOB = "8a3cbb43-2f7a-4f7e-9d2b-6f0c2c1f9e10";
    const save = (pid: number, value: Record<string, unknown>) =>
      writeFileSync(join(claudeDir, "sessions", `${pid}.json`), JSON.stringify(value));
    save(4100, {
      pid: 4100,
      procStart: START,
      sessionId: CLAUDE_ID,
      kind: "interactive",
      parkedJobId: "job-one",
    });
    save(5100, { pid: 5100, procStart: START, sessionId: JOB, kind: "bg", jobId: "job-one" });
    const found = await processConversationReference("/dev/ttys003", new AbortController().signal, {
      run: async (file, args) =>
        file !== "ps"
          ? ""
          : args.includes("-t")
            ? ` 4100 S+   ${START}     claude\n`
            : `4100 ${START}\n5100 ${START}\n`,
      claudeDirs: [claudeDir],
      platform: "darwin",
    });
    // Chat follows the job, as in Herdr; the pane's own agent state is not the job's.
    expect(found).toMatchObject({ agent: "claude", value: JOB, background: true });
  });
});

describe("a process's working folder", () => {
  it("reads it from lsof's cwd entry and asks only about that process", async () => {
    const calls: string[][] = [];
    const run = async (file: string, args: readonly string[]) => {
      calls.push([file, ...args]);
      return "p1413\nfcwd\nn/private/tmp/example/sb-loop\n";
    };
    const signal = new AbortController().signal;
    expect(await processCwd(1413, signal, run, "darwin")).toBe("/private/tmp/example/sb-loop");
    expect(calls).toEqual([["lsof", "-n", "-P", "-a", "-p", "1413", "-d", "cwd", "-Fn"]]);
  });

  it("gives nothing for a bad pid, a failed or empty answer", async () => {
    const signal = new AbortController().signal;
    const never = async () => {
      throw new Error("must not run");
    };
    expect(await processCwd(0, signal, never, "darwin")).toBeUndefined();
    expect(await processCwd(1, signal, never, "darwin")).toBeUndefined();
    expect(await processCwd(Number.NaN, signal, never, "darwin")).toBeUndefined();
    expect(await processCwd(42, signal, never, "darwin")).toBeUndefined();
    expect(await processCwd(42, signal, async () => "p42\n", "darwin")).toBeUndefined();
  });
});
