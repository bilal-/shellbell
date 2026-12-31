import { textScreen } from "@shellbell/protocol";
import { act, createElement } from "react";
import { createRoot } from "test-renderer";
import { expect, it, vi } from "vitest";
import { useLiveScreen } from "../src/screen/useLiveScreen";

vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

type Props = Parameters<typeof useLiveScreen>;
let read: ReturnType<typeof useLiveScreen>;
function Probe({ own, snapshot, kept }: { own: Props[0]; snapshot: Props[1]; kept?: Props[2] }) {
  read = useLiveScreen(own, snapshot, kept);
  return null;
}

it("stands a kept snapshot in until the terminal has read its screen, and never after", async () => {
  const root = createRoot();
  const draw = (own: Props[0], snapshot: Props[1], kept?: Props[2]) =>
    act(async () => root.render(createElement(Probe, { own, snapshot, kept })));
  try {
    const asked = textScreen(["Do you want to proceed?", "> 1. Yes"], 1);
    // The raw stream has begun and the terminal hasn't drawn: the last snapshot still shows.
    await draw(null, undefined, asked);
    expect(read.screen).toBe(asked);
    const own = { rows: ["working"], cursorY: 0 };
    await draw(own, undefined, asked);
    expect(read.rows).toBe(own.rows);
    // The terminal stops, as when the system takes its memory: the old question isn't back.
    await draw(null, undefined, asked);
    expect(read).toEqual({ screen: undefined, rows: null });
    // A snapshot kept since then is a new one, and stands in again.
    const later = textScreen(["$ "], 0);
    await draw(null, undefined, later);
    expect(read.screen).toBe(later);
    await draw(null, asked, undefined);
    expect(read.screen).toBe(asked);
  } finally {
    await act(async () => root.unmount());
  }
});

it("reads the phone's own terminal first, then the snapshot, and keeps the screen until either changes", async () => {
  const root = createRoot();
  const draw = (own: Props[0], snapshot: Props[1]) =>
    act(async () => root.render(createElement(Probe, { own, snapshot })));
  try {
    const snapshot = textScreen(["from the computer", "$ "], 1);
    await draw(null, undefined);
    expect(read).toEqual({ screen: undefined, rows: null });
    await draw(null, snapshot);
    expect(read.screen).toBe(snapshot);
    expect(read.rows).toEqual(["from the computer", "$ "]);
    const own = { rows: ["from the phone", "> "], cursorY: 1 };
    await draw(own, snapshot);
    expect(read.screen).toEqual(textScreen(own.rows, 1));
    expect(read.rows).toBe(own.rows);
    // Drawn again with nothing new, it is the same screen: nothing reads it over.
    const before = read;
    await draw(own, snapshot);
    expect(read.screen).toBe(before.screen);
    await draw({ ...own }, snapshot);
    expect(read.screen).not.toBe(before.screen);
  } finally {
    await act(async () => root.unmount());
  }
});
