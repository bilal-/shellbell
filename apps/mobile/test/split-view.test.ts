import { act, createElement } from "react";
import { createRoot } from "test-renderer";
import { describe, expect, it, vi } from "vitest";
import { listView, rowsToChoose } from "../src/sessions/list-view";
import { openBesideList, sessionInPath } from "../src/sessions/open-session";
import { SessionRow } from "../src/ui/SessionRow";
import { emptyPaneText, sidebarWidth, splitView } from "../src/ui/split-view";
import { sidToRoute } from "../src/util/routes";

vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
vi.mock("expo-sqlite/kv-store", () => ({
  default: { getItemSync: () => null, setItemSync() {} },
}));
vi.mock("react-native", () => ({
  useWindowDimensions: () => ({ width: 1194, height: 834 }),
  View: "View",
  Text: "Text",
  Pressable: "Pressable",
}));

describe("the session list beside a session", () => {
  it.each([
    ["a phone", 390, 844, false, false],
    ["a phone on its side", 932, 430, false, false],
    ["an unfolded phone", 673, 829, true, false],
    ["a tablet upright", 820, 1180, true, true],
    ["a tablet on its side", 1194, 834, true, true],
  ])("on %s", (_name, width, height, available, split) => {
    expect(splitView({ width, height }, null)).toEqual({ available, split });
  });

  it("follows the owner's pick wherever both fit, and never where they don't", () => {
    expect(splitView({ width: 1194, height: 834 }, false).split).toBe(false);
    expect(splitView({ width: 673, height: 829 }, true).split).toBe(true);
    expect(splitView({ width: 390, height: 844 }, true).split).toBe(false);
  });

  it.each([
    ["ordinary text", 1194, 1, 320],
    ["smaller text", 1194, 0.85, 320],
    ["large text", 1194, 1.35, 432],
    ["the largest text", 1366, 3.1, 546],
    ["large text on a tablet upright", 820, 2, 328],
    ["large text on an unfolded phone", 673, 2, 320],
  ])("is wide enough at %s and leaves the session room", (_name, width, fontScale, list) => {
    expect(sidebarWidth({ width, fontScale })).toBe(list);
  });
});

describe("opening a session beside the list", () => {
  const path = (id: string) => `/c/mac/s/${sidToRoute(id)}`;
  const open = (from: string, id = "tmux:b") => {
    const router = { push: vi.fn(), dismissTo: vi.fn() };
    openBesideList(router, from, "mac", id);
    return router;
  };

  it("adds one session screen, then reuses it, so visited sessions never pile up", () => {
    expect(open("/c/mac").push).toHaveBeenCalledExactlyOnceWith(path("tmux:b"));
    for (const from of [path("tmux:a"), `/c/mac/file`, "/c/mac/settings"]) {
      const router = open(from);
      expect(router.dismissTo).toHaveBeenCalledExactlyOnceWith(path("tmux:b"));
      expect(router.push).not.toHaveBeenCalled();
    }
  });

  it("does nothing for the session already open", () => {
    const router = open(path("tmux:b"));
    expect(router.push).not.toHaveBeenCalled();
    expect(router.dismissTo).not.toHaveBeenCalled();
  });

  it("names the open session, only for its own computer", () => {
    expect(sessionInPath(path("tmux:a"), "mac")).toBe("tmux:a");
    expect(sessionInPath(path("tmux:a"), "other")).toBeNull();
    expect(sessionInPath("/c/mac/settings", "mac")).toBeNull();
    expect(sessionInPath("/c/mac", "mac")).toBeNull();
  });

  it("marks the open session's row, for the eye and a screen reader", async () => {
    const root = createRoot();
    await act(async () =>
      root.render(
        createElement(SessionRow, {
          session: { id: "tmux:a", backend: "tmux", state: "idle", title: "a" } as never,
          backend: "tmux",
          accent: "#fff",
          unread: false,
          onPress: () => {},
          compact: true,
          selected: true,
        }),
      ),
    );
    const row = root.container.queryAll((n) => n.type === "Pressable")[0]!;
    expect(row.props.accessibilityState).toEqual({ selected: true });
    await act(async () => root.unmount());
  });

  it("offers a row's inner buttons to a screen reader, which reads the row as one", async () => {
    const root = createRoot();
    const did: string[] = [];
    const type = (kind: string, value: string, label: string) => ({ kind, value, label }) as never;
    await act(async () =>
      root.render(
        createElement(SessionRow, {
          session: { id: "tmux:a", backend: "tmux", state: "idle", title: "a" } as never,
          backend: "tmux",
          accent: "#fff",
          unread: false,
          onPress: () => did.push("open"),
          types: {
            terminal: type("terminal", "tmux", "tmux"),
            runs: type("agent", "codex", "Codex"),
          },
          filterable: (t) => t.value !== "tmux",
          onFilter: (t) => did.push(t.label),
          onDetails: () => did.push("details"),
        }),
      ),
    );
    const row = root.container.queryAll((n) => n.type === "Pressable")[0]!;
    const actions = row.props.accessibilityActions as { name: string; label: string }[];
    expect(actions.map((action) => action.label)).toEqual(["Details", "Show only Codex"]);
    for (const { name } of actions)
      row.props.onAccessibilityAction({ nativeEvent: { actionName: name } });
    expect(did).toEqual(["details", "Codex"]);
    await act(async () => root.unmount());
  });
});

it("asks to choose a session only when the list beside it has one to choose", () => {
  expect(emptyPaneText({ status: "online", sessions: 3 })).toBe("Choose a session to open it.");
  // The list says there are none, or what is wrong; the pane beside it doesn't contradict it.
  expect(emptyPaneText({ status: "online", sessions: 0 })).toBeNull();
  expect(emptyPaneText({ status: "error", sessions: 3 })).toBeNull();
  expect(emptyPaneText({ status: "connecting", sessions: 0 })).toBeNull();
  // Away for a moment, the list still shows its rows, and they still open.
  expect(emptyPaneText({ status: "offline", sessions: 3 })).toBe("Choose a session to open it.");
  expect(emptyPaneText(undefined)).toBeNull();
});

it("counts for the pane only the rows in the tab the list shows", () => {
  const terminalOnly = { sessions: 1, agents: 0, apps: 0 };
  // Agents chosen, none running: the list says so, and a terminal in the other tab is no answer.
  expect(rowsToChoose(listView("agents", terminalOnly), terminalOnly)).toBe(0);
  expect(rowsToChoose(listView(undefined, terminalOnly), terminalOnly)).toBe(1);
  const mixed = { sessions: 3, agents: 2, apps: 1 };
  expect(listView(undefined, mixed)).toBe("agents");
  expect(rowsToChoose("agents", mixed)).toBe(2);
  expect(rowsToChoose("terminals", mixed)).toBe(3);
  expect(rowsToChoose("apps", mixed)).toBe(0);
  // Apps only by default with nothing else, and never once its apps are gone.
  expect(listView(undefined, { sessions: 0, agents: 0, apps: 2 })).toBe("apps");
  // Not while its sessions are still on their way: the list says it is loading, not Apps.
  expect(listView(undefined, { sessions: 0, agents: 0, apps: 2, listing: true })).toBe("terminals");
  expect(listView("apps", { sessions: 0, agents: 0, apps: 2, listing: true })).toBe("apps");
  expect(listView("apps", { sessions: 2, agents: 1, apps: 0 })).toBe("agents");
  expect(listView("apps", terminalOnly)).toBe("terminals");
});
