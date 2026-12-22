import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { agentHookScript } from "../src/agent-hook.js";
import { herdrPaneReference } from "../src/backends/herdr/conversation.js";
import {
  codexIntegrationStatus,
  installCodexIntegration,
  uninstallCodexIntegration,
} from "../src/codex-integration.js";
import {
  AgentSessions,
  agentSessionsDir,
  parseAgentRecord,
} from "../src/conversation/agent-sessions.js";
import { processConversationReference } from "../src/conversation/process-binding.js";

const SESSION = "01a17402-7349-7091-a9ca-019dc9c34733";
const OTHER = "01a175cc-9142-7fc0-9da4-1c820cffbe82";
const START = "Sat Oct 24 04:16:59 2026";
const STARTED = Date.parse(`${START} UTC`) / 1000;
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function temp() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "shellbell-codex-")));
  dirs.push(dir);
  return dir;
}

/** `script` arguments that run `codex -c command` on a new terminal (BSD and util-linux differ). */
function onTerminal(codex: string, command: string): string[] {
  const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
  return process.platform === "linux"
    ? ["-q", "-c", `${quote(codex)} -c ${quote(command)}`, "/dev/null"]
    : ["-q", "/dev/null", codex, "-c", command];
}

/** A shell named `codex`, standing in for Codex running its SessionStart hook. */
function fakeCodex(root: string): string {
  const codex = join(root, "codex");
  symlinkSync("/bin/sh", codex);
  return codex;
}

/**
 * A script at `bin/gemini` that runs a shell, standing in for Gemini, which runs as
 * `node …/bin/gemini`: its name appears among the arguments, not as the command.
 */
function fakeGemini(root: string): string {
  const bin = join(root, "bin");
  mkdirSync(bin);
  const gemini = join(bin, "gemini");
  writeFileSync(gemini, '#!/bin/sh\n/bin/sh "$@"\n', { mode: 0o755 });
  return gemini;
}

/**
 * Runs the real hook script from an agent process, with a pane's environment and the agent's
 * hook input. `terminal` gives that process a terminal, as an interactive agent has; a shared
 * background agent has none.
 */
function runHook(
  records: string,
  env: Record<string, string>,
  input: object,
  terminal = true,
  agent: "codex" | "gemini" = "codex",
): string {
  const root = join(records, "..");
  const script = join(root, "hook.sh");
  const stdin = join(root, "input.json");
  writeFileSync(script, agentHookScript(agent, records));
  writeFileSync(stdin, JSON.stringify(input));
  const codex = agent === "codex" ? fakeCodex(root) : fakeGemini(root);
  const output = join(root, "output.txt");
  const command = `sh '${script}' < '${stdin}' > '${output}' 2>&1`;
  // `script` gives Codex a terminal; a new session (setsid) leaves it without one.
  execFileSync(
    terminal ? "script" : "perl",
    terminal
      ? onTerminal(codex, command)
      : ["-e", "use POSIX qw(setsid); setsid(); exec @ARGV", codex, "-c", command],
    { env: { PATH: "/usr/bin:/bin", ...env }, stdio: "ignore" },
  );
  return readFileSync(output, "utf8");
}

/** Treats every recorded Codex as still running, as it was when the hook ran. */
function stillRunning(records: string) {
  return (pid: number) => {
    for (const name of readdirSync(records)) {
      const text = readFileSync(join(records, name), "utf8");
      if (text.includes(`\npid=${pid}\n`)) return /\nstart=([^\n]+)/.exec(text)?.[1] ?? null;
    }
    return null;
  };
}

/** A record as the hook writes it, for the Codex with pid 42 on ttys003. */
const record = (time: number, panes: string, session = SESSION) =>
  `shellbell-codex-hook 1\ntime=${time}\npid=42\nstart=${START}\ntty=ttys003\n${panes}\n\n${JSON.stringify({ session_id: session })}`;
const alive = () => START;

describe("the agent session hook", () => {
  it("keeps only the session and transcript, never the prompt in its input", () => {
    const records = join(temp(), "codex-sessions");
    runHook(
      records,
      { TMUX: "/tmp/t,1,0", TMUX_PANE: "%7" },
      {
        session_id: SESSION,
        transcript_path: "/x/y/rollout.jsonl",
        prompt: 'PRIVATE_PROMPT "session_id":"00000000-0000-0000-0000-000000000000"',
      },
    );
    const [name] = readdirSync(records);
    const text = readFileSync(join(records, name!), "utf8");
    expect(text).not.toContain("PRIVATE_PROMPT");
    expect(text).not.toContain("00000000-0000");
    expect(parseAgentRecord(name!, text)).toMatchObject({
      agent: "codex",
      session: SESSION,
      transcript: "/x/y/rollout.jsonl",
    });
  });

  it("drops a transcript path it can't trust", () => {
    const records = join(temp(), "codex-sessions");
    runHook(
      records,
      { TMUX: "/tmp/t,1,0", TMUX_PANE: "%7" },
      { session_id: SESSION, transcript_path: "relative/rollout.jsonl" },
    );
    const [name] = readdirSync(records);
    expect(parseAgentRecord(name!, readFileSync(join(records, name!), "utf8"))).toMatchObject({
      session: SESSION,
      transcript: "",
    });
  });

  it("recognises Gemini, which runs as node with its script as an argument", () => {
    const records = join(temp(), "gemini-sessions");
    const output = runHook(
      records,
      { TMUX: "/tmp/t,1,0", TMUX_PANE: "%3" },
      { session_id: SESSION, transcript_path: "/h/.gemini/tmp/p/chats/session-1.jsonl" },
      true,
      "gemini",
    );
    expect(output).toBe("");
    const [name] = readdirSync(records);
    expect(parseAgentRecord(name!, readFileSync(join(records, name!), "utf8"))).toMatchObject({
      agent: "gemini",
      session: SESSION,
      tmuxPane: "%3",
      transcript: "/h/.gemini/tmp/p/chats/session-1.jsonl",
    });
  });

  it("records the pane it ran in, prints nothing, and is found by that pane", () => {
    const records = join(temp(), "codex-sessions");
    const output = runHook(
      records,
      { TMUX: "/private/tmp/tmux-501/default,123,0", TMUX_PANE: "%7" },
      { session_id: SESSION, transcript_path: "/x/rollout.jsonl", hook_event_name: "SessionStart" },
    );
    // A SessionStart hook's output would become context for the model.
    expect(output).toBe("");
    expect(readdirSync(records)).toEqual([expect.stringMatching(/^\d+-\d+\.rec$/)]);
    const sessions = new AgentSessions(records, Date.now, stillRunning(records), () => true);
    const tmux = { socket: "/private/tmp/tmux-501/default", pane: "%7" };
    expect(sessions.find({ tmux })).toMatchObject({ session: SESSION });
    expect(sessions.find({ tmux: { ...tmux, pane: "%8" } })).toBeNull();
    expect(sessions.find({ tmux: { ...tmux, socket: "/private/tmp/tmux-501/other" } })).toBeNull();
    // A pane can't be named by a marker it didn't record.
    expect(sessions.find({ herdr: "w1:p1" })).toBeNull();
  });

  it("records nothing for a Codex without a terminal, such as a shared background one", () => {
    const records = join(temp(), "codex-sessions");
    runHook(records, { HERDR_PANE_ID: "w1:p1" }, { session_id: SESSION }, false);
    expect(existsSync(records)).toBe(false);
  });

  it("keeps hostile environment values out of the record's other lines", () => {
    const records = join(temp(), "codex-sessions");
    runHook(
      records,
      { ITERM_SESSION_ID: "w0t1p0:ABCD-1234\ntmux_pane=%1", HERDR_PANE_ID: "w9:p1;rm -rf" },
      { session_id: SESSION },
    );
    const [name] = readdirSync(records);
    const text = readFileSync(join(records, name!), "utf8");
    expect(
      text
        .split("\n\n")[0]!
        .split("\n")
        .filter((l) => l.startsWith("tmux_pane=")),
    ).toEqual(["tmux_pane="]);
    const sessions = new AgentSessions(records, Date.now, stillRunning(records), () => true);
    expect(sessions.find({ iterm: "abcd-1234tmux_pane=%1" })).toMatchObject({ session: SESSION });
    expect(sessions.find({ herdr: "w9:p1rm-rf" })).toMatchObject({ session: SESSION });
  });

  it("finds the newest session started in a pane, or only that of the pane's own Codex", () => {
    const records = join(temp(), "codex-sessions");
    mkdirSync(records);
    const write = (time: number, session: string, pid = 42) =>
      writeFileSync(
        join(records, `${time}-${pid}.rec`),
        record(time, "herdr_pane=w9:p1", session).replace("pid=42", `pid=${pid}`),
      );
    write(STARTED - 600, OTHER, 41);
    write(STARTED + 5, SESSION);
    let now = 0;
    const sessions = new AgentSessions(
      records,
      () => now,
      alive,
      () => true,
    );
    expect(sessions.find({ herdr: "w9:p1" })?.session).toBe(SESSION);
    // Given the pane's Codex, as tmux lists it, only that process's record counts.
    expect(sessions.find({ herdr: "w9:p1" }, { pid: 41, start: START })?.session).toBe(OTHER);
    expect(sessions.find({ herdr: "w9:p1" }, { pid: 43, start: START })).toBeNull();
    // A new record is read once the folder is next looked at, at most a second later.
    write(STARTED + 70, OTHER, 44);
    expect(sessions.find({ herdr: "w9:p1" })?.session).toBe(SESSION);
    now = 1000;
    expect(sessions.find({ herdr: "w9:p1" })?.session).toBe(OTHER);
    // A pane on another terminal isn't this Codex's.
    expect(sessions.find({ herdr: "w9:p1", tty: "ttys004" })).toBeNull();
  });

  it("ignores other formats, bad IDs and records without their Codex, and removes old ones", () => {
    const records = join(temp(), "codex-sessions");
    mkdirSync(records);
    writeFileSync(join(records, "1-1.rec"), `something else\ntime=1\nherdr_pane=a\n\n{}`);
    writeFileSync(join(records, "2-1.rec"), record(2, "herdr_pane=a", "../x"));
    writeFileSync(
      join(records, "4-1.rec"),
      `shellbell-codex-hook 1\ntime=4\nherdr_pane=a\n\n${JSON.stringify({ session_id: SESSION })}`,
    );
    const old = join(records, "3-1.rec");
    writeFileSync(old, record(3, "herdr_pane=a"));
    utimesSync(old, new Date(0), new Date(0));
    expect(new AgentSessions(records, Date.now, alive).find({ herdr: "a" })).toBeNull();
    expect(readdirSync(records).sort()).toEqual(["1-1.rec", "2-1.rec", "4-1.rec"]);
  });
});

it("reads a record only with its Codex's process, start time and terminal", () => {
  const full = record(1, "herdr_pane=a");
  expect(parseAgentRecord("1-1.rec", full)).toMatchObject({
    session: SESSION,
    process: { pid: 42, start: START, tty: "ttys003" },
  });
  for (const field of ["pid", "start", "tty"])
    expect(
      parseAgentRecord("1-1.rec", full.replace(new RegExp(`\\n${field}=[^\\n]*`), "")),
    ).toBeNull();
});

describe("installing the Codex integration", () => {
  function setup(hooks?: object, config?: string) {
    const root = temp();
    const stateDir = join(root, "state");
    const p = { codexHome: join(root, "codex"), stateDir, helperDir: stateDir };
    mkdirSync(p.codexHome);
    if (hooks) writeFileSync(join(p.codexHome, "hooks.json"), JSON.stringify(hooks));
    if (config !== undefined) writeFileSync(join(p.codexHome, "config.toml"), config);
    const read = () => JSON.parse(readFileSync(join(p.codexHome, "hooks.json"), "utf8"));
    return { p, read, config: () => readFileSync(join(p.codexHome, "config.toml"), "utf8") };
  }
  const herdr = { hooks: [{ type: "command", command: "bash herdr.sh session", timeout: 10 }] };

  it("adds its hook beside others, once, and removes only its own", () => {
    const f = setup(
      { hooks: { SessionStart: [herdr], Stop: [herdr] } },
      "[features]\nhooks = true\n",
    );
    expect(installCodexIntegration(f.p)).toEqual({ installed: true, hooksFeature: "on" });
    installCodexIntegration(f.p);
    const added = f.read().hooks.SessionStart;
    expect(added).toHaveLength(2);
    expect(added[0]).toEqual(herdr);
    expect(added[1].hooks[0].command).toContain("codex-session-hook.sh");
    expect(f.config()).toBe("[features]\nhooks = true\n");
    expect(uninstallCodexIntegration(f.p).installed).toBe(false);
    expect(f.read()).toEqual({ hooks: { SessionStart: [herdr], Stop: [herdr] } });
  });

  it("turns Codex hooks on only when they aren't set, never against an explicit false", () => {
    const unset = setup(undefined, 'model = "gpt"\n[features]\nother = true\n');
    installCodexIntegration(unset.p);
    expect(unset.config()).toBe('model = "gpt"\n[features]\nhooks = true\nother = true\n');
    const missing = setup(undefined, 'model = "gpt"');
    installCodexIntegration(missing.p);
    expect(missing.config()).toBe('model = "gpt"\n\n[features]\nhooks = true\n');
    const off = setup(undefined, "[features]\nhooks = false\n");
    expect(() => installCodexIntegration(off.p)).toThrow(/turned off/);
    expect(codexIntegrationStatus(off.p).installed).toBe(false);
  });

  it("installs a hook that records into the state directory the service reads", () => {
    const f = setup(undefined, "[features]\nhooks = true\n");
    installCodexIntegration(f.p);
    const command = f.read().hooks.SessionStart[0].hooks[0].command as string;
    // Run the installed command exactly as Codex would, from a Codex with a terminal.
    const stdin = join(f.p.stateDir, "input.json");
    writeFileSync(stdin, JSON.stringify({ session_id: SESSION }));
    execFileSync("script", onTerminal(fakeCodex(f.p.stateDir), `${command} < '${stdin}'`), {
      env: { PATH: "/usr/bin:/bin", HERDR_PANE_ID: "w2:p1" },
      stdio: "ignore",
    });
    const records = agentSessionsDir("codex", f.p.stateDir);
    expect(
      new AgentSessions(records, Date.now, stillRunning(records), () => true).find({
        herdr: "w2:p1",
      }),
    ).toMatchObject({ session: SESSION });
  });
});

describe("binding Codex panes", () => {
  function records(lines: string) {
    const dir = join(temp(), "codex-sessions");
    mkdirSync(dir);
    writeFileSync(join(dir, `${STARTED + 2}-1.rec`), lines);
    return new AgentSessions(dir, Date.now, alive, () => true);
  }
  const pane = (header: string) => record(STARTED + 2, header);

  it("proves a tmux pane's foreground Codex by the record of that very process", async () => {
    const sessions = records(pane("tmux=/tmp/tmux-501/default,1,0\ntmux_pane=%3"));
    const bind = (start: string) =>
      processConversationReference("/dev/ttys003", new AbortController().signal, {
        run: async () => `   42 S+   ${start}     codex\n`,
        codexPane: { tmux: { socket: "/tmp/tmux-501/default", pane: "%3" } },
        codexSessions: sessions,
        platform: "darwin",
      });
    expect(await bind(START)).toMatchObject({ agent: "codex", kind: "id", value: SESSION });
    // The record's Codex ran on ttys003; the same pane markers on another terminal don't count.
    expect(
      await processConversationReference("/dev/ttys004", new AbortController().signal, {
        run: async () => `   42 S+   ${START}     codex\n`,
        codexPane: { tmux: { socket: "/tmp/tmux-501/default", pane: "%3" } },
        codexSessions: sessions,
        platform: "darwin",
      }),
    ).toBeNull();
    // A later Codex in the same pane, even with a reused pid, isn't the one that recorded it.
    expect(await bind("Sat Oct 24 05:16:59 2026")).toBeNull();
  });

  it("proves a Gemini running as node by its hook's record of that very process", async () => {
    const dir = join(temp(), "gemini-sessions");
    mkdirSync(dir);
    writeFileSync(
      join(dir, `${STARTED + 2}-1.rec`),
      `shellbell-agent-hook 2\nagent=gemini\ntime=${STARTED + 2}\npid=42\nstart=${START}\ntty=ttys003\ntmux=/tmp/tmux-501/default,1,0\ntmux_pane=%3\nsession=${SESSION}\ntranscript=\n`,
    );
    const options = {
      run: async () => `   42 S+   ${START}     node\n`,
      codexPane: { tmux: { socket: "/tmp/tmux-501/default", pane: "%3" } },
      codexSessions: records(""),
      geminiSessions: new AgentSessions(dir, Date.now, alive, () => true),
      platform: "darwin" as const,
    };
    expect(
      await processConversationReference("/dev/ttys003", new AbortController().signal, options),
    ).toMatchObject({ agent: "gemini", kind: "id", value: SESSION });
    // Without the record, a node process is never taken for Gemini.
    expect(
      await processConversationReference("/dev/ttys003", new AbortController().signal, {
        ...options,
        geminiSessions: records(""),
        claudeDirs: [join(temp(), "no-claude")],
      }),
    ).toBeNull();
  });

  it("keeps the same owner across prompts, which each write a new record", async () => {
    const dir = join(temp(), "gemini-sessions");
    mkdirSync(dir);
    const write = (time: number) =>
      writeFileSync(
        join(dir, `${time}-1.rec`),
        `shellbell-agent-hook 2\nagent=gemini\ntime=${time}\npid=42\nstart=${START}\ntty=ttys003\ntmux=/tmp/tmux-501/default,1,0\ntmux_pane=%3\nsession=${SESSION}\ntranscript=\n`,
      );
    let now = (STARTED + 2) * 1000;
    const sessions = new AgentSessions(
      dir,
      () => now,
      alive,
      () => true,
    );
    const bind = () =>
      processConversationReference("/dev/ttys003", new AbortController().signal, {
        run: async () => `   42 S+   ${START}     node\n`,
        codexPane: { tmux: { socket: "/tmp/tmux-501/default", pane: "%3" } },
        codexSessions: records(""),
        geminiSessions: sessions,
        platform: "darwin",
      });
    write(STARTED + 2);
    const first = await bind();
    // Gemini's BeforeAgent hook runs again for the next prompt in the same session.
    write(STARTED + 5);
    now += 5000;
    const second = await bind();
    expect(second?.value).toBe(SESSION);
    expect(second?.owner).toBe(first?.owner);
  });

  it("falls back to the hook's record for a Herdr Codex pane Herdr didn't report", () => {
    const sessions = records(pane("herdr_pane=wB:p1"));
    expect(herdrPaneReference({ agent: "codex", pane_id: "wB:p1" }, sessions)).toEqual({
      agent: "codex",
      kind: "id",
      value: SESSION,
    });
    // Herdr's own report wins, and other agents never use Codex records.
    const reported = { agent: "codex", kind: "id", source: "herdr:codex", value: OTHER };
    expect(
      herdrPaneReference({ agent: "codex", pane_id: "wB:p1", agent_session: reported }, sessions),
    ).toMatchObject({ value: OTHER });
    expect(herdrPaneReference({ agent: "claude", pane_id: "wB:p1" }, sessions)).toBeNull();
  });
});

describe("Codex records that outlive their Codex", () => {
  it("records the Codex process that ran the hook, and drops it once that process exits", () => {
    const records = join(temp(), "codex-sessions");
    runHook(records, { HERDR_PANE_ID: "w1:p1" }, { session_id: SESSION });
    const [name] = readdirSync(records);
    const text = readFileSync(join(records, name!), "utf8");
    expect(text).toMatch(/\npid=\d+\nstart=\w{3} \w{3} +\d+ \d\d:\d\d:\d\d \d{4}\ntty=\w/);
    // The process has exited, so its record no longer names the pane's session.
    expect(new AgentSessions(records).find({ herdr: "w1:p1" })).toBeNull();
  });

  it("checks a record's process cheaply each time, and its start time once a minute", () => {
    const records = join(temp(), "codex-sessions");
    mkdirSync(records);
    writeFileSync(join(records, "100-1.rec"), record(100, "herdr_pane=w1:p1"));
    let start: string | null = START;
    const running = true;
    let checks = 0;
    let now = 0;
    const sessions = new AgentSessions(
      records,
      () => now,
      () => {
        checks++;
        return start;
      },
      () => running,
    );
    expect(sessions.find({ herdr: "w1:p1" })?.session).toBe(SESSION);
    now = 30_000;
    expect(sessions.find({ herdr: "w1:p1" })?.session).toBe(SESSION);
    expect(checks).toBe(1);
    // A pid reused without the process being seen gone is caught when the start time is next
    // confirmed.
    start = "Sun Oct 25 09:00:00 2026";
    now = 61_000;
    expect(sessions.find({ herdr: "w1:p1" })).toBeNull();
    expect(checks).toBe(2);
  });

  it("treats a record's exited process as gone for good, even if its pid comes back", () => {
    const records = join(temp(), "codex-sessions");
    mkdirSync(records);
    writeFileSync(join(records, "100-1.rec"), record(100, "herdr_pane=w1:p1"));
    let running = true;
    let checks = 0;
    const sessions = new AgentSessions(
      records,
      () => 0,
      () => {
        checks++;
        return START;
      },
      () => running,
    );
    expect(sessions.find({ herdr: "w1:p1" })?.session).toBe(SESSION);
    running = false;
    expect(sessions.find({ herdr: "w1:p1" })).toBeNull();
    // Another process now has the same pid, within the minute the start time was trusted.
    running = true;
    expect(sessions.find({ herdr: "w1:p1" })).toBeNull();
    expect(checks).toBe(1);
  });

  it("tries the start time again after ps fails, but not on every lookup", () => {
    const records = join(temp(), "codex-sessions");
    mkdirSync(records);
    writeFileSync(join(records, "100-1.rec"), record(100, "herdr_pane=w1:p1"));
    let start: string | null = null;
    let checks = 0;
    let now = 0;
    const sessions = new AgentSessions(
      records,
      () => now,
      () => {
        checks++;
        return start;
      },
      () => true,
    );
    for (let i = 0; i < 10; i++) expect(sessions.find({ herdr: "w1:p1" })).toBeNull();
    expect(checks).toBe(1);
    start = START;
    now = 10_000;
    expect(sessions.find({ herdr: "w1:p1" })?.session).toBe(SESSION);
    expect(checks).toBe(2);
  });

  it("keeps only the newest record of each Codex process", () => {
    const records = join(temp(), "codex-sessions");
    mkdirSync(records);
    // One Codex started three sessions (resume, clear, new) in its pane.
    for (const time of [100, 200, 300])
      writeFileSync(join(records, `${time}-1.rec`), record(time, "herdr_pane=w1:p1"));
    const sessions = new AgentSessions(records, Date.now, alive, () => true);
    expect(sessions.find({ herdr: "w1:p1" })).not.toBeNull();
    expect(readdirSync(records)).toEqual(["300-1.rec"]);
  });

  it("keeps an old record while its Codex still runs, and removes it once it exits", () => {
    const records = join(temp(), "codex-sessions");
    mkdirSync(records);
    const old = join(records, "100-1.rec");
    writeFileSync(old, record(100, "herdr_pane=w1:p1"));
    utimesSync(old, new Date(0), new Date(0));
    let running = true;
    let now = Date.now();
    const sessions = new AgentSessions(
      records,
      () => now,
      alive,
      () => running,
    );
    expect(sessions.find({ herdr: "w1:p1" })?.session).toBe(SESSION);
    expect(existsSync(old)).toBe(true);
    running = false;
    now += 2000;
    // The folder's names haven't changed; a new record makes it look again.
    writeFileSync(join(records, "200-2.rec"), record(200, "herdr_pane=w2:p1"));
    sessions.find({ herdr: "w1:p1" });
    expect(existsSync(old)).toBe(false);
  });

  it("removes its records with the hook", () => {
    const root = temp();
    const stateDir = join(root, "state");
    const p = { codexHome: join(root, "codex"), stateDir, helperDir: stateDir };
    mkdirSync(p.codexHome);
    writeFileSync(join(p.codexHome, "config.toml"), "[features]\nhooks = true\n");
    installCodexIntegration(p);
    mkdirSync(agentSessionsDir("codex", p.stateDir), { recursive: true });
    writeFileSync(join(agentSessionsDir("codex", p.stateDir), "1-1.rec"), "x");
    uninstallCodexIntegration(p);
    expect(() => readdirSync(agentSessionsDir("codex", p.stateDir))).toThrow();
  });
});

describe("reading Codex's config without damaging it", () => {
  const install = (config: string) => {
    const root = temp();
    const stateDir = join(root, "state");
    const p = { codexHome: join(root, "codex"), stateDir, helperDir: stateDir };
    mkdirSync(p.codexHome);
    writeFileSync(join(p.codexHome, "config.toml"), config);
    return { p, read: () => readFileSync(join(p.codexHome, "config.toml"), "utf8") };
  };
  it("follows commented and quoted table headers and dotted keys", () => {
    const off = install('[ "features" ] # flags\nhooks = false # not now\n');
    expect(() => installCodexIntegration(off.p)).toThrow(/turned off/);
    expect(off.read()).toBe('[ "features" ] # flags\nhooks = false # not now\n');
    const commented = install("[features] # flags\nother = 1\n");
    installCodexIntegration(commented.p);
    expect(commented.read()).toBe("[features] # flags\nhooks = true\nother = 1\n");
    const dotted = install("features.hooks = true\n");
    expect(installCodexIntegration(dotted.p).hooksFeature).toBe("on");
    expect(dotted.read()).toBe("features.hooks = true\n");
  });
  it("follows single-quoted headers and refuses features it can't read", () => {
    const quoted = install("['features']\nhooks = false\n");
    expect(() => installCodexIntegration(quoted.p)).toThrow(/turned off/);
    for (const config of ["'features' = { hooks = false }\n", "[features.extra]\nx = 1\n"]) {
      const odd = install(config);
      expect(() => installCodexIntegration(odd.p)).toThrow(/won't edit/);
      expect(odd.read()).toBe(config);
    }
  });
  it("won't edit features written as an inline table", () => {
    const inline = install("features = { other = true }\n");
    expect(() => installCodexIntegration(inline.p)).toThrow(/won't edit/);
    expect(inline.read()).toBe("features = { other = true }\n");
  });
});

describe("the service's record folder", () => {
  it("follows the state folder the service names, as on Linux where it isn't the default", async () => {
    const { useAgentStateDir, agentSessions, agentHelperDir } = await import(
      "../src/conversation/agent-sessions.js"
    );
    const state = join(temp(), "hosts", "scope");
    const records = join(agentHelperDir(state), "codex-sessions");
    mkdirSync(records, { recursive: true });
    writeFileSync(join(records, `${STARTED + 2}-1.rec`), record(STARTED + 2, "herdr_pane=wZ:p1"));
    useAgentStateDir(state);
    // The pid in the record is not running here; finding it at all proves the folder.
    const found = agentSessions("codex").find({ herdr: "wZ:p1" }, { pid: 42, start: START });
    expect(found?.session).toBe(SESSION);
  });
});

describe("agent session hook: review r2", () => {
  for (const agent of ["codex", "gemini"] as const)
    it(`reads a ${agent} input of any size whole, so the agent never writes into a closed pipe (r2 12)`, () => {
      const root = temp();
      const script = join(root, "hook.sh");
      writeFileSync(script, agentHookScript(agent, join(root, "records")));
      // Gemini's BeforeAgent carries the prompt, which can be a pasted log of megabytes.
      const input = JSON.stringify({
        session_id: SESSION,
        hook_event_name: "BeforeAgent",
        prompt: "x".repeat(4 * 1024 * 1024),
      });
      const result = spawnSync("sh", [script], {
        input,
        encoding: "utf8",
        timeout: 10_000,
        env: { PATH: "/usr/bin:/bin" },
      });
      expect(result.error).toBeUndefined();
      expect(result).toMatchObject({ status: 0, stdout: "", stderr: "" });
    });
});
