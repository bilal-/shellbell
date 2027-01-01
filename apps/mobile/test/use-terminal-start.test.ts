import { act, createElement } from "react";
import { createRoot } from "test-renderer";
import { expect, it, vi } from "vitest";
import { useTerminalStart } from "../src/screen/useTerminalStart";

vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

let read: ReturnType<typeof useTerminalStart>;
function Probe({
  sessionId,
  looked,
  down,
}: {
  sessionId: string;
  looked: boolean;
  down?: boolean;
}) {
  read = useTerminalStart(sessionId, looked, down);
  return null;
}

it("keeps a terminal from when it is first looked at, per session, until it is let go", async () => {
  const root = createRoot();
  const draw = (sessionId: string, looked: boolean, down = false) =>
    act(async () => root.render(createElement(Probe, { sessionId, looked, down })));
  try {
    await draw("a", false);
    expect(read.kept).toBe(false);
    await draw("a", true);
    expect(read.kept).toBe(true);
    // Covered by something else, it stays.
    await draw("a", false);
    expect(read.kept).toBe(true);
    // Another session on the same screen starts none until its own is looked at.
    await draw("b", false);
    expect(read.kept).toBe(false);
    await draw("a", false);
    expect(read.kept).toBe(false);
    await draw("a", true);
    await draw("a", false);
    await act(async () => read.letGo());
    expect(read.kept).toBe(false);
    await draw("a", true);
    expect(read.kept).toBe(true);
    // Taken down by something else, as Reading view does: not started again under what follows.
    await draw("a", false, true);
    expect(read.kept).toBe(false);
    await draw("a", false);
    expect(read.kept).toBe(false);
  } finally {
    await act(async () => root.unmount());
  }
});
