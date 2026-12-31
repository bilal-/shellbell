import { preferredLaunchTarget, stringCells } from "@shellbell/protocol";
import { describe, expect, it } from "vitest";
import {
  asBackendName,
  backendLabel,
  creationErrorText,
  cursorIsInferred,
  newSessionLabel,
  noDesktopSessionText,
  sessionCreationGroups,
  sessionCreationOptions,
} from "../src/util/backends.js";
import { cjkLines } from "../src/util/fixtures.js";
import { cursorBlinks, sessionPresence, statePill, wantsReply } from "../src/util/session-state.js";

describe("cjk fixture", () => {
  it("declares cell widths that match stringCells", () => {
    for (const line of cjkLines()) {
      for (const r of line.r) {
        expect(r.n ?? Array.from(r.t).length).toBe(stringCells(r.t));
      }
    }
  });
});

describe("backend vocabulary", () => {
  it("groups each engine once and deduplicates its launch hosts", () => {
    const backends = ["iterm2", "herdr", "tmux"].map((name) => ({
      name,
      capabilities: { createSession: true },
    }));
    const groups = sessionCreationGroups(backends, [], undefined, [
      { backend: "herdr", host: "ghostty", label: "Ghostty" },
      { backend: "herdr", host: "iterm2", label: "iTerm2" },
      { backend: "herdr", host: "ghostty", label: "Ghostty" },
    ]);
    expect(groups.map((group) => group.label)).toEqual(["iTerm2", "tmux", "Herdr"]);
    expect(
      groups.find((group) => group.backend === "herdr")?.launches.map((entry) => entry.hostLabel),
    ).toEqual(["iTerm2", "Ghostty"]);
    expect(groups.find((group) => group.backend === "tmux")?.available).toBe(false);
  });
  it("labels every shipped backend and passes unknown ones through", () => {
    expect(backendLabel("iterm2")).toBe("iTerm2");
    expect(backendLabel("tmux")).toBe("tmux");
    expect(backendLabel("herdr")).toBe("Herdr");
    expect(backendLabel("kitty")).toBe("kitty");
    expect(newSessionLabel("iterm2")).toBe("New iTerm2 tab");
    expect(newSessionLabel("herdr")).toBe("New Herdr session");
    expect(newSessionLabel("kitty")).toBe("New kitty session");
  });

  it("offers only sessions that open on the computer, iTerm2 first", () => {
    const connected = ["iterm2", "tmux", "herdr"].map((name) => ({
      name,
      capabilities: { createSession: true },
    }));
    const targets = [
      { backend: "herdr", host: "ghostty", label: "Ghostty" },
      { backend: "herdr", host: "iterm2", label: "iTerm2" },
      { backend: "tmux", host: "ghostty", label: "Ghostty" },
      { backend: "tmux", host: "iterm2", label: "iTerm2" },
    ] as const;
    const options = sessionCreationOptions(connected, [], undefined, targets);
    expect(options.map(({ label, backend, host }) => ({ label, backend, host }))).toEqual([
      { label: "New iTerm2 tab", backend: "iterm2", host: undefined },
      { label: "tmux in iTerm2", backend: "tmux", host: "iterm2" },
      { label: "tmux in Ghostty", backend: "tmux", host: "ghostty" },
      { label: "Herdr in iTerm2", backend: "herdr", host: "iterm2" },
      { label: "Herdr in Ghostty", backend: "herdr", host: "ghostty" },
    ]);
    expect(options.map((option) => option.detail)).toEqual([
      "Opens in iTerm2 on your computer.",
      "Opens in iTerm2 on your computer.",
      "Opens in Ghostty on your computer.",
      "Opens in iTerm2 on your computer.",
      "Opens in Ghostty on your computer.",
    ]);
    expect(options.every((option) => option.available)).toBe(true);
  });

  it("shows a backend the computer cannot open, with the computer's reason", () => {
    const connected = ["iterm2", "tmux", "herdr"].map((name) => ({
      name,
      capabilities: { createSession: true },
    }));
    const reason =
      "The herdr program (0.9.4) and the running Herdr (0.9.5) are different versions. Quit Herdr and open it again.";
    const options = sessionCreationOptions(
      connected,
      [],
      undefined,
      [{ backend: "tmux", host: "iterm2", label: "iTerm2" }],
      [
        { backend: "herdr", reason },
        // An issue for a backend that can open anyway is ignored.
        { backend: "tmux", reason: "ignored" },
      ],
    );
    expect(options.map(({ label, available, detail }) => ({ label, available, detail }))).toEqual([
      { label: "New iTerm2 tab", available: true, detail: "Opens in iTerm2 on your computer." },
      { label: "tmux in iTerm2", available: true, detail: "Opens in iTerm2 on your computer." },
      { label: "New Herdr session", available: false, detail: reason },
    ]);
  });

  it("offers nothing that would run only on the phone", () => {
    const options = sessionCreationOptions(
      [{ name: "tmux", capabilities: { createSession: true } }],
      ["herdr"],
    );
    expect(options.map((option) => option.label)).toEqual(["New iTerm2 tab"]);
    expect(options[0]?.available).toBe(false);
    // A launch target needs its engine to be connected or startable.
    expect(
      sessionCreationOptions([], [], undefined, [
        { backend: "tmux", host: "iterm2", label: "iTerm2" },
      ]).map((option) => option.label),
    ).toEqual(["New iTerm2 tab"]);
  });

  it("picks iTerm2, then Ghostty, for a session action that names no app", () => {
    const targets = [
      { backend: "tmux", host: "ghostty", label: "Ghostty" },
      { backend: "tmux", host: "iterm2", label: "iTerm2" },
      { backend: "herdr", host: "ghostty", label: "Ghostty" },
    ];
    expect(preferredLaunchTarget("tmux", targets)?.host).toBe("iterm2");
    expect(preferredLaunchTarget("herdr", targets)?.host).toBe("ghostty");
    expect(preferredLaunchTarget("example", targets)).toBeUndefined();
  });

  it("shows the computer's own refusal text, but not bare error codes", () => {
    expect(creationErrorText("No terminal app on this computer can show a new session.")).toBe(
      "No terminal app on this computer can show a new session.",
    );
    expect(creationErrorText("failed")).toBeUndefined();
    // Codes a tab beside a session can fail with get plain words of their own.
    expect(creationErrorText("bad-window")).toBe(
      "That window isn’t open on your computer any more. Open a new window instead.",
    );
    expect(creationErrorText("session-gone")).toBe(
      "That session has closed on your computer, so the new one couldn’t open beside it.",
    );
    expect(creationErrorText(undefined)).toBeUndefined();
  });

  it("only offers create/focus actions for strictly-known backends", () => {
    expect(asBackendName("herdr")).toBe("herdr");
    expect(asBackendName("kitty")).toBeNull();
  });

  it("dims the cursor only for herdr", () => {
    expect(cursorIsInferred("herdr")).toBe(true);
    expect(cursorIsInferred("tmux")).toBe(false);
  });
});

describe("session state vocabulary", () => {
  it("gives blocked its own alert pill", () => {
    expect(statePill("blocked")).toEqual({ label: "waiting for you", tone: "alert" });
    expect(statePill("running")?.tone).toBe("active");
    expect(statePill("unknown")).toBeNull();
    expect(statePill("compiling")).toEqual({ label: "compiling", tone: "muted" });
  });

  it("shows reply chips while running, blocked, or after an idle/blocked event", () => {
    expect(wantsReply("running", undefined)).toBe(true);
    expect(wantsReply("blocked", undefined)).toBe(true);
    expect(wantsReply("finished", "idle")).toBe(true);
    expect(wantsReply("finished", "blocked")).toBe(true);
    expect(wantsReply("finished", "exit")).toBe(false);
  });

  it("blinks the cursor only while the session is doing something", () => {
    expect(cursorBlinks("running")).toBe(true);
    expect(cursorBlinks("blocked")).toBe(true);
    expect(cursorBlinks("finished")).toBe(false);
  });

  it("calls a session gone or ended only on a whole list that named it, or the computer's word", () => {
    const here = {
      inList: true,
      named: true,
      listed: true,
      online: true,
      shown: true,
      outputEnded: false,
    };
    expect(sessionPresence(here)).toEqual({ gone: false, ended: false });
    // Dropped from the list after being shown: gone.
    expect(sessionPresence({ ...here, inList: false })).toEqual({ gone: true, ended: true });
    // Dropped before anything was shown: ended while online, with nothing to stop asking for.
    const unseen = { ...here, inList: false, shown: false };
    expect(sessionPresence(unseen)).toEqual({ gone: false, ended: true });
    expect(sessionPresence({ ...unseen, online: false })).toEqual({ gone: false, ended: false });
    // Never named, as one just made or opened from a notification: the list proves nothing.
    expect(sessionPresence({ ...here, inList: false, named: false })).toEqual({
      gone: false,
      ended: false,
    });
    // Nor does a list that hasn't come, or came cut short.
    expect(sessionPresence({ ...here, inList: false, listed: false })).toEqual({
      gone: false,
      ended: false,
    });
    // The computer ending its output settles it whatever the list says.
    expect(sessionPresence({ ...here, named: false, outputEnded: true })).toEqual({
      gone: true,
      ended: true,
    });
  });
});

describe("a new session on a Linux computer", () => {
  const linux = [{ name: "tmux", connected: true }] as const;
  const mac = [
    { name: "iterm2", connected: false, issue: "not-installed" },
    { name: "tmux", connected: true },
  ] as const;

  it("doesn't offer iTerm2, which a Linux computer can't have", () => {
    const options = sessionCreationOptions([], [], undefined, [], [], linux);
    expect(options.map((option) => option.backend)).toEqual([]);
    expect(JSON.stringify(sessionCreationGroups([], [], undefined, [], [], linux))).not.toContain(
      "iTerm2",
    );
  });

  it("still offers iTerm2, with what to do, on a Mac or a computer it knows nothing about", () => {
    for (const setup of [mac, []])
      expect(sessionCreationOptions([], [], undefined, [], [], setup)[0]).toMatchObject({
        backend: "iterm2",
        available: false,
        detail:
          "Open iTerm2 on your Mac, then turn on Settings → General → Magic → Enable Python API.",
      });
  });

  it("says how sessions do show, not to install a Mac app", () => {
    expect(noDesktopSessionText(linux)).toBe(
      "New sessions can't be opened from your phone on a Linux computer yet. Start tmux in a terminal there and it shows here.",
    );
    expect(noDesktopSessionText([])).toContain("Install iTerm2 or Ghostty there");
    // Without tmux there is nothing to start.
    expect(noDesktopSessionText([{ name: "tmux", connected: false, issue: "not-installed" }])).toBe(
      "New sessions can't be opened from your phone on a Linux computer yet. Install tmux there, start it in a terminal, and it shows here.",
    );
  });
});
