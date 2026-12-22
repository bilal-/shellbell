import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { herdrPaneReference } from "../src/backends/herdr/conversation.js";
import { AgentSessions } from "../src/conversation/agent-sessions.js";
import { CodexThreads, codexTitleParts } from "../src/conversation/codex-threads.js";
import { processConversationReference } from "../src/conversation/process-binding.js";

// UUIDv7s: the first twelve hex digits are the start time, 2026-10-30T01:24:34.533Z.
const LOGIN = "01a18a68-9ce5-7df3-9ce8-f7b4c927f5d5";
const OTHER = "01a18a68-9ce5-7aaa-9ce8-f7b4c927f5d6";
const STARTED = 0x01a18a689ce5;
const START = "Sat Oct 24 04:16:59 2026";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function codexHome() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "shellbell-codex-")));
  dirs.push(home);
  const day = new Date(STARTED);
  const pad = (n: number) => String(n).padStart(2, "0");
  const sessions = join(
    home,
    "sessions",
    String(day.getFullYear()),
    pad(day.getMonth() + 1),
    pad(day.getDate()),
  );
  mkdirSync(sessions, { recursive: true });
  let now = 0;
  return {
    home,
    tick: () => (now += 5000),
    threads: new CodexThreads(home, { now: () => now }),
    /** A session's file, as Codex writes it: its folder in the first record. */
    session(id: string, cwd: string, firstLine?: string) {
      const meta = {
        type: "session_meta",
        payload: { id, cwd, base_instructions: "x".repeat(70_000) },
      };
      writeFileSync(
        join(sessions, `rollout-2026-10-29T21-24-34-${id}.jsonl`),
        `${firstLine ?? JSON.stringify(meta)}\n{"type":"event_msg"}\n`,
      );
    },
    name(id: string, thread_name: string) {
      appendFileSync(
        join(home, "session_index.jsonl"),
        `${JSON.stringify({ id, thread_name, updated_at: "2026-10-30T01:25:28Z" })}\n`,
      );
    },
  };
}

describe("Codex window titles", () => {
  it("reads the session name and project from Codex's default title", () => {
    const parts = { name: "Fix the login", project: "shellbell" };
    expect(codexTitleParts("Fix the login | shellbell")).toEqual(parts);
    // Working, listening, and waiting for the owner each add a mark first.
    expect(codexTitleParts("⠹ Fix the login | shellbell")).toEqual(parts);
    expect(codexTitleParts("● ⠹ Fix the login | shellbell")).toEqual(parts);
    expect(codexTitleParts("[ ! ] Action Required | Fix the login | shellbell")).toEqual(parts);
    expect(codexTitleParts("[ . ] Action Required | Fix the login | shellbell")).toEqual(parts);
    expect(codexTitleParts("[ ⠋ ] Action Required | Fix the login | shellbell")).toEqual(parts);
    // A name may itself hold the separator; the project never does.
    expect(codexTitleParts("A | B | shellbell")).toEqual({ name: "A | B", project: "shellbell" });
  });

  it("finds no name in a title without one", () => {
    // A session not named yet shows only its project.
    expect(codexTitleParts("shellbell")).toBeNull();
    expect(codexTitleParts("⠹ shellbell")).toBeNull();
    expect(codexTitleParts("●")).toBeNull();
    expect(codexTitleParts(" | shellbell")).toBeNull();
    expect(codexTitleParts("[ ! ] Action Required | shellbell")).toBeNull();
    expect(codexTitleParts("[ . ] Action Required")).toBeNull();
    expect(codexTitleParts("[ ⠹ ] Action Required | shellbell")).toBeNull();
    // Must not fire: only Codex's own status label is dropped.
    expect(codexTitleParts("[ ! ] Recheck | Fix crash | shellbell")).toEqual({
      name: "[ ! ] Recheck | Fix crash",
      project: "shellbell",
    });
    // Must not fire: the owner's own brackets are part of the name.
    expect(codexTitleParts("[WIP] fix login | shellbell")).toEqual({
      name: "[WIP] fix login",
      project: "shellbell",
    });
  });
});

describe("binding a Codex window to the session its title names", () => {
  it("finds the one named session in that project and folder", () => {
    const f = codexHome();
    f.session(LOGIN, "/work/shellbell");
    f.name(LOGIN, "Fix the login");
    expect(f.threads.find("⠹ Fix the login | shellbell", "/work/shellbell")).toBe(LOGIN);
    expect(f.threads.find("Fix the login | shellbell")).toBe(LOGIN);
  });

  it("matches Codex's shortened name and project", () => {
    const f = codexHome();
    const long = "Make the phone show which computer is asleep and why it stopped";
    const project = "a-project-name-longer-than-the-limit";
    f.session(LOGIN, `/work/${project}`);
    f.name(LOGIN, long);
    expect(
      f.threads.find(`${long.slice(0, 45)}... | ${project.slice(0, 21)}...`, `/work/${project}`),
    ).toBe(LOGIN);
  });

  it("names a Git checkout's folder as the project of a folder inside it", () => {
    const f = codexHome();
    const repo = join(f.home, "repo");
    mkdirSync(join(repo, ".git"), { recursive: true });
    f.session(LOGIN, join(repo, "apps", "agent"));
    f.name(LOGIN, "Fix the login");
    expect(f.threads.find("Fix the login | repo")).toBe(LOGIN);
    expect(f.threads.find("Fix the login | agent")).toBe(LOGIN);
    expect(f.threads.find("Fix the login | apps")).toBeNull();
  });

  it("refuses a session in another folder or project", () => {
    const f = codexHome();
    f.session(LOGIN, "/work/shellbell");
    f.name(LOGIN, "Fix the login");
    expect(f.threads.find("Fix the login | shellbell", "/work/other/shellbell")).toBeNull();
    expect(f.threads.find("Fix the login | sous")).toBeNull();
  });

  it("keeps an owner's bracketed name that only looks like Codex's status", () => {
    const f = codexHome();
    f.session(LOGIN, "/work/shellbell");
    f.session(OTHER, "/work/shellbell");
    f.name(LOGIN, "[ ! ] Recheck | Fix crash");
    f.name(OTHER, "Fix crash");
    // Codex's only status label is Action Required; `Recheck` is part of the name.
    expect(f.threads.find("[ ! ] Recheck | Fix crash | shellbell", "/work/shellbell")).toBe(LOGIN);
    expect(f.threads.find("Fix crash | shellbell", "/work/shellbell")).toBe(OTHER);
  });

  it("refuses a title whose status could be Codex's or part of another session's name", () => {
    const f = codexHome();
    f.session(LOGIN, "/work/shellbell");
    f.session(OTHER, "/work/shellbell");
    f.name(LOGIN, "[ ! ] Action Required | Fix crash");
    f.name(OTHER, "Fix crash");
    const title = "[ ! ] Action Required | Fix crash | shellbell";
    expect(f.threads.find(title, "/work/shellbell")).toBeNull();
    // Two sessions with the whole title as their name are no less a doubt than one.
    const two = codexHome();
    const THIRD = "01a18a68-9ce5-7bbb-9ce8-f7b4c927f5d7";
    for (const id of [LOGIN, OTHER, THIRD]) two.session(id, "/work/shellbell");
    two.name(LOGIN, "[ ! ] Action Required | Fix crash");
    two.name(THIRD, "[ ! ] Action Required | Fix crash");
    two.name(OTHER, "Fix crash");
    expect(two.threads.find(title, "/work/shellbell")).toBeNull();
    // Must not fire: with no session named like the whole title, the status is Codex's.
    const g = codexHome();
    g.session(OTHER, "/work/shellbell");
    g.name(OTHER, "Fix crash");
    expect(g.threads.find(title, "/work/shellbell")).toBe(OTHER);
  });

  it("refuses two sessions with one name in one project", () => {
    const f = codexHome();
    f.session(LOGIN, "/work/shellbell");
    f.session(OTHER, "/work/shellbell");
    f.name(LOGIN, "Run night shift");
    f.name(OTHER, "Run night shift");
    expect(f.threads.find("Run night shift | shellbell", "/work/shellbell")).toBeNull();
  });

  it("finds the main session when a side chat inside its window shares its name", () => {
    const f = codexHome();
    f.session(LOGIN, "/work/shellbell");
    const side = {
      type: "session_meta",
      payload: {
        id: OTHER,
        cwd: "/work/shellbell",
        forked_from_id: LOGIN,
        attached_thread: true,
        thread_source: "tui_side_chat",
      },
    };
    f.session(OTHER, "/work/shellbell", JSON.stringify(side));
    f.name(LOGIN, "Run night shift");
    // Codex gives the side chat its main session's name.
    f.name(OTHER, "Run night shift");
    expect(f.threads.find("Run night shift | shellbell", "/work/shellbell")).toBe(LOGIN);
  });

  it("binds a lone side chat as before, when its main session has another name", () => {
    const f = codexHome();
    f.session(LOGIN, "/work/shellbell");
    f.session(
      OTHER,
      "/work/shellbell",
      JSON.stringify({
        type: "session_meta",
        payload: {
          id: OTHER,
          cwd: "/work/shellbell",
          forked_from_id: LOGIN,
          thread_source: "tui_side_chat",
        },
      }),
    );
    f.name(LOGIN, "Renamed since");
    f.name(OTHER, "Run night shift");
    expect(f.threads.find("Run night shift | shellbell", "/work/shellbell")).toBe(OTHER);
  });

  it("refuses a name another session shares while that one's folder can't be read", () => {
    const f = codexHome();
    f.session(LOGIN, "/work/shellbell");
    f.name(LOGIN, "Run night shift");
    f.name(OTHER, "Run night shift");
    // OTHER might be the session this window shows; its file isn't there to say.
    expect(f.threads.find("Run night shift | shellbell", "/work/shellbell")).toBeNull();
  });

  it("sees a session named a moment ago, so it can't make an older one look unique", () => {
    const f = codexHome();
    f.session(LOGIN, "/work/shellbell");
    f.session(OTHER, "/work/shellbell");
    f.name(LOGIN, "Run night shift");
    expect(f.threads.find("Run night shift | shellbell")).toBe(LOGIN);
    // No clock tick: the index changed, so it's read again at once.
    f.name(OTHER, "Run night shift");
    expect(f.threads.find("Run night shift | shellbell")).toBeNull();
  });

  it("refuses everything when the index is too big to read whole", () => {
    const f = codexHome();
    f.session(LOGIN, "/work/shellbell");
    f.name(LOGIN, "Fix the login");
    appendFileSync(join(f.home, "session_index.jsonl"), `${" ".repeat(4 * 1024 * 1024)}\n`);
    expect(f.threads.find("Fix the login | shellbell")).toBeNull();
  });

  it("tells same-named sessions in different projects apart", () => {
    const f = codexHome();
    f.session(LOGIN, "/work/shellbell");
    f.session(OTHER, "/work/sous");
    f.name(LOGIN, "Run night shift");
    f.name(OTHER, "Run night shift");
    expect(f.threads.find("Run night shift | sous", "/work/sous")).toBe(OTHER);
  });

  it("follows a rename and refuses the old name", () => {
    const f = codexHome();
    f.session(LOGIN, "/work/shellbell");
    f.name(LOGIN, "Fix the login");
    expect(f.threads.find("Fix the login | shellbell")).toBe(LOGIN);
    f.name(LOGIN, "Fix sign-in");
    f.tick();
    expect(f.threads.find("Fix the login | shellbell")).toBeNull();
    expect(f.threads.find("Fix sign-in | shellbell")).toBe(LOGIN);
  });

  it("refuses a name whose session file is missing or isn't that session", () => {
    const f = codexHome();
    f.name(LOGIN, "Fix the login");
    expect(f.threads.find("Fix the login | shellbell")).toBeNull();
    f.session(
      LOGIN,
      "/work/shellbell",
      JSON.stringify({ type: "session_meta", payload: { id: OTHER, cwd: "/work/shellbell" } }),
    );
    f.tick();
    expect(f.threads.find("Fix the login | shellbell")).toBeNull();
  });

  it("finds a session whose file appears after its name", () => {
    const f = codexHome();
    f.name(LOGIN, "Fix the login");
    expect(f.threads.find("Fix the login | shellbell")).toBeNull();
    f.session(LOGIN, "/work/shellbell");
    // A missing file is looked for again after a while, not on every title change.
    expect(f.threads.find("Fix the login | shellbell")).toBeNull();
    f.tick();
    f.tick();
    expect(f.threads.find("Fix the login | shellbell")).toBe(LOGIN);
  });

  it("ignores a line Codex is still writing", () => {
    const f = codexHome();
    f.session(LOGIN, "/work/shellbell");
    f.name(LOGIN, "Fix the login");
    appendFileSync(join(f.home, "session_index.jsonl"), `{"id":"${OTHER}","thread_na`);
    expect(f.threads.find("Fix the login | shellbell")).toBe(LOGIN);
  });

  it("binds a Herdr pane running Codex without a hook record", () => {
    const f = codexHome();
    f.session(LOGIN, "/work/shellbell");
    f.name(LOGIN, "Fix the login");
    const records = new AgentSessions(join(f.home, "no-records"));
    const pane = {
      agent: "codex",
      pane_id: "w1:p1",
      terminal_title: "Fix the login | shellbell",
      foreground_cwd: "/work/shellbell",
    };
    expect(herdrPaneReference(pane, records, f.threads)).toEqual({
      agent: "codex",
      kind: "id",
      value: LOGIN,
    });
    // Only Codex names its session in its title.
    expect(herdrPaneReference({ ...pane, agent: "gemini" }, records, f.threads)).toBeNull();
    expect(
      herdrPaneReference({ ...pane, foreground_cwd: "/work/other" }, records, f.threads),
    ).toBeNull();
  });

  describe("a session Herdr names for a Codex pane", () => {
    // Codex's shared background process runs every window's sessions; its hooks carry the
    // environment of the window that started it, so Herdr can name another window's session.
    const SCRATCH = "01a18a68-9ce5-7bbb-9ce8-f7b4c927f5d7";
    const LIVE = "01a18a68-9ce5-7ccc-9ce8-f7b4c927f5d8";
    const reports = (value: string, kind: "id" | "path" = "id") => ({
      source: "herdr:codex",
      agent: "codex",
      kind,
      value,
    });
    function pane(agent_session: unknown, title = "codex") {
      return {
        agent: "codex",
        pane_id: "w1:p2",
        terminal_title: title,
        cwd: "/work/shellbell",
        foreground_cwd: "/work/shellbell",
        agent_session,
      };
    }
    const records = (f: ReturnType<typeof codexHome>) =>
      new AgentSessions(join(f.home, "no-records"));

    it("never shows a session that started in another folder", () => {
      const f = codexHome();
      f.session(SCRATCH, "/work/scratch");
      // The shared process holds many sessions open, some in this pane's folder: none is taken
      // for the pane on that alone.
      f.session(LIVE, "/work/shellbell");
      f.session(OTHER, "/work/shellbell");
      expect(herdrPaneReference(pane(reports(SCRATCH)), records(f), f.threads)).toBeNull();
      const path = join(
        f.home,
        "sessions",
        ...(() => {
          const day = new Date(STARTED);
          const pad = (n: number) => String(n).padStart(2, "0");
          return [String(day.getFullYear()), pad(day.getMonth() + 1), pad(day.getDate())];
        })(),
        `rollout-2026-10-29T21-24-34-${SCRATCH}.jsonl`,
      );
      expect(herdrPaneReference(pane(reports(path, "path")), records(f), f.threads)).toBeNull();
      // A hook record from the shared process is held to the same rule.
      const recorded = {
        find: (markers: { herdr?: string }) =>
          markers.herdr === "w1:p2" ? { session: SCRATCH } : null,
      } as unknown as AgentSessions;
      expect(herdrPaneReference(pane(null), recorded, f.threads)).toBeNull();
    });

    it("keeps a session in the pane's folder, or one whose folder can't be told yet", () => {
      const f = codexHome();
      f.session(LIVE, "/work/shellbell");
      expect(herdrPaneReference(pane(reports(LIVE)), records(f), f.threads)).toEqual({
        agent: "codex",
        kind: "id",
        value: LIVE,
      });
      // A new session's file isn't written before its first message.
      expect(herdrPaneReference(pane(reports(SCRATCH)), records(f), f.threads)?.value).toBe(
        SCRATCH,
      );
      // A pane that reports no folder can't tell either.
      f.session(OTHER, "/work/scratch");
      const { cwd: _cwd, foreground_cwd: _fg, ...bare } = pane(reports(OTHER));
      expect(herdrPaneReference(bare, records(f), f.threads)?.value).toBe(OTHER);
    });

    it("follows the session the window's title names over Herdr's report", () => {
      const f = codexHome();
      f.session(LIVE, "/work/shellbell");
      f.session(LOGIN, "/work/shellbell");
      f.name(LOGIN, "Fix the login");
      expect(
        herdrPaneReference(
          pane(reports(LIVE), "⠋ Fix the login | shellbell"),
          records(f),
          f.threads,
        )?.value,
      ).toBe(LOGIN);
    });

    it("matches the title's session when the pane names its folder through a symlink", () => {
      const f = codexHome();
      const real = realpathSync(mkdtempSync(join(tmpdir(), "shellbell-codex-real-")));
      const project = join(real, "shellbell");
      mkdirSync(project);
      const link = join(f.home, "link");
      symlinkSync(real, link);
      f.session(LOGIN, project);
      f.name(LOGIN, "Fix the login");
      const shown = {
        ...pane(null, "⠋ Fix the login | shellbell"),
        cwd: `${join(link, "shellbell")}/`,
        foreground_cwd: `${join(link, "shellbell")}/`,
      };
      expect(herdrPaneReference(shown, records(f), f.threads)?.value).toBe(LOGIN);
    });
  });

  it("binds a tmux or iTerm2 pane whose foreground Codex has no hook record", async () => {
    const f = codexHome();
    f.session(LOGIN, "/work/shellbell");
    f.name(LOGIN, "Fix the login");
    let asked = 0;
    const bind = (ps: string) =>
      processConversationReference("/dev/ttys003", new AbortController().signal, {
        run: async () => ps,
        codexPane: { iterm: "session" },
        codexSessions: new AgentSessions(join(f.home, "no-records")),
        codexThreads: f.threads,
        codexTitle: async () => {
          asked++;
          return { title: "Fix the login | shellbell", cwd: "/work/shellbell" };
        },
      });
    expect(await bind(` 4100 S+   ${START}     codex\n`)).toEqual({
      agent: "codex",
      kind: "id",
      value: LOGIN,
      owner: `process:/dev/ttys003:4100:${START}:${LOGIN}`,
    });
    // A Codex in the background, or no Codex at all, never has its title read.
    asked = 0;
    expect(await bind(` 4100 S    ${START}     codex\n 4000 S+   ${START}     zsh\n`)).toBeNull();
    expect(asked).toBe(0);
  });
});
