import { textScreen } from "@shellbell/protocol";
import { act, createElement } from "react";
import { createRoot } from "test-renderer";
import { expect, it, vi } from "vitest";
import { useLiveScreen } from "../src/screen/useLiveScreen";

vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

type Props = Parameters<typeof useLiveScreen>;
let read: ReturnType<typeof useLiveScreen>;
function Probe({ own, snapshot }: { own: Props[0]; snapshot: Props[1] }) {
  read = useLiveScreen(own, snapshot);
  return null;
}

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
