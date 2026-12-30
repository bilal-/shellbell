import { act, createElement } from "react";
import { createRoot } from "test-renderer";
import { expect, it, vi } from "vitest";

const read = vi.hoisted(() => vi.fn());
vi.mock("../src/conversation/agentStatus", () => ({ readRunningTray: read }));
const { useRunningTray } = await import("../src/conversation/useRunningTray");

it("keeps the same list while the tray reads the same, and none without rows", async () => {
  const seen: unknown[] = [];
  const Probe = ({ rows }: { rows: readonly string[] | null }) => {
    seen.push(useRunningTray("agy", rows));
    return null;
  };
  const root = createRoot();
  const show = (rows: readonly string[] | null) =>
    act(async () => root.render(createElement(Probe, { rows })));
  read.mockImplementation(() => [{ title: "Subagent", match: "a", seconds: 3 }]);
  await show(["frame one"]);
  await show(["frame two"]);
  expect(seen[1]).toBe(seen[0]);
  read.mockImplementation(() => [{ title: "Subagent", match: "a", seconds: 4 }]);
  await show(["frame three"]);
  expect(seen[2]).not.toBe(seen[0]);
  expect(seen[2]).toEqual([{ title: "Subagent", match: "a", seconds: 4 }]);
  // A private screen is passed as no rows: nothing is read from it.
  read.mockClear();
  await show(null);
  expect(seen[3]).toBeNull();
  expect(read).not.toHaveBeenCalled();
  await act(async () => root.unmount());
});
