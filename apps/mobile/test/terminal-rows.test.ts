import { describe, expect, it } from "vitest";
import { terminalRows } from "../src/util/terminal-rows";

const session = (id: string, windowId: string, extra: Record<string, unknown> = {}) => ({
  id,
  backend: id.split(":")[0]!,
  title: id,
  windowId,
  windowNumber: 1,
  ...extra,
});
const shown = (sessions: ReturnType<typeof session>[]) =>
  terminalRows(sessions, (backend) => backend).map((row) =>
    row.kind === "session"
      ? row.s.id
      : `[${[row.backend, row.name, row.shownIn].filter(Boolean).join(" · ")}]`,
  );

describe("Terminals rows", () => {
  it("spends no headings on a list of windows with one session each", () => {
    expect(shown([session("tmux:a", "0"), session("tmux:b", "1"), session("tmux:c", "2")])).toEqual(
      ["tmux:a", "tmux:b", "tmux:c"],
    );
  });
  it("names the terminal once for neighbouring windows of one session each", () => {
    expect(
      shown([
        session("tmux:a", "0"),
        session("tmux:b", "1"),
        session("iTerm2:c", "0"),
        session("iTerm2:d", "1"),
      ]),
    ).toEqual(["[TMUX]", "tmux:a", "tmux:b", "[ITERM2]", "iTerm2:c", "iTerm2:d"]);
  });
  it("never leaves a lone session under another window's heading", () => {
    expect(
      shown([
        session("herdr:a", "1", { windowLabel: "books" }),
        session("herdr:b", "1", { windowLabel: "books" }),
        session("herdr:c", "2", { project: "web", windowLabel: "web" }),
        session("herdr:d", "3"),
      ]),
    ).toEqual(["[HERDR · books]", "herdr:a", "herdr:b", "[HERDR]", "herdr:c", "herdr:d"]);
  });
  it("keeps the heading of a lone session when it says something its row does not", () => {
    expect(
      shown([
        session("herdr:a", "1", { project: "notes", windowLabel: "writing" }),
        session("tmux:b", "0", { shownIn: ["Ghostty"] }),
      ]),
    ).toEqual(["[HERDR · writing]", "herdr:a", "[TMUX · WINDOW 1 · in Ghostty]", "tmux:b"]);
  });
  it("gives every row its own key when a terminal's lone windows come apart", () => {
    const keys = terminalRows(
      [session("tmux:a", "0"), session("herdr:b", "0"), session("tmux:c", "1")],
      (backend) => backend,
    ).map((row) => row.key);
    expect(new Set(keys).size).toBe(keys.length);
    expect(keys).toHaveLength(6);
  });
});
