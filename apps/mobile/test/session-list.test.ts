import { CONVERSATION_FEATURE, WEB_FEATURE } from "@shellbell/protocol";
import { act, createElement, Profiler, type ReactNode } from "react";
import { createRoot } from "test-renderer";
import { beforeEach, describe, expect, it, vi } from "vitest";
import Computer from "../app/c/[fp]/index";
import { SessionList } from "../src/sessions/SessionList";
import { useChosenModes } from "../src/store/chosen-modes";
import { useConnectionsStore } from "../src/store/connections";

vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
vi.mock("../src/web/native-door", () => ({ nativeWebDoor: {} }));
vi.mock("expo-sqlite/kv-store", () => ({
  default: { getItemSync: () => null, setItemSync() {} },
}));
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ left: 0, right: 0, bottom: 34 }),
}));
const actions = vi.hoisted(() => ({
  said: [] as string[],
  push: vi.fn(),
  connect: vi.fn(),
  again: vi.fn(),
  focused: true,
  fp: "computer",
}));
vi.mock("../src/net/manager", () => ({
  connectionManager: { get: () => ({ connect: actions.connect }), readKeysAgain: actions.again },
}));
vi.mock("../src/net/unpair-computer", () => ({ unpairComputer: vi.fn() }));
vi.mock("expo-router", async () => {
  const { useEffect } = await import("react");
  return {
    useLocalSearchParams: () => ({ fp: actions.fp }),
    useRouter: () => ({ push: actions.push }),
    router: { push: actions.push },
    useFocusEffect: (effect: () => undefined | (() => void)) => {
      const focused = actions.focused;
      useEffect(() => (focused ? effect() : undefined), [focused, effect]);
    },
  };
});
vi.mock("react-native", () => ({
  AppState: { currentState: "active", addEventListener: () => ({ remove: () => {} }) },
  useWindowDimensions: () => ({ width: 390, height: 844 }),
  Platform: { OS: "android" },
  AccessibilityInfo: {
    announceForAccessibilityWithOptions: (text: string) => actions.said.push(text),
  },
  View: "View",
  Text: "Text",
  Pressable: "Pressable",
  ScrollView: "ScrollView",
  Image: "Image",
  Modal: (props: { visible: boolean; children?: ReactNode }) =>
    props.visible ? createElement("Modal", props, props.children) : null,
}));
vi.mock("react-native-reanimated", () => ({
  default: { View: "AnimatedView" },
  Easing: { out: () => {}, ease: () => {} },
  LinearTransition: { duration: () => ({ easing: () => ({}) }) },
}));
vi.mock("@shopify/flash-list", () => ({
  FlashList: ({
    data,
    renderItem,
    contentContainerStyle,
    ListFooterComponent,
    onRefresh,
  }: {
    data: unknown[];
    renderItem: (input: { item: unknown; index: number }) => ReactNode;
    contentContainerStyle?: object;
    ListFooterComponent?: ReactNode;
    onRefresh?: () => void;
  }) =>
    createElement(
      "FlashList",
      { contentContainerStyle, onRefresh },
      ...data.map((item, index) => renderItem({ item, index })),
      ListFooterComponent ?? null,
    ),
}));
const ui = vi.hoisted(() => {
  const state = {
    sessionViews: { computer: "terminals" } as Record<string, string>,
    setSessionView: (fp: string, view: string) => {
      state.sessionViews = { ...state.sessionViews, [fp]: view };
    },
  };
  return state;
});
vi.mock("../src/store/computers", () => ({
  useComputersStore: (selector: (state: unknown) => unknown) =>
    selector({
      computers: [
        { fp: "computer", name: "Fixture", accent: "emerald" },
        { fp: "other", name: "Other", accent: "sky" },
      ],
    }),
  useUiStore: Object.assign((selector: (state: unknown) => unknown) => selector(ui), {
    getState: () => ui,
  }),
}));
vi.mock("../src/store/network", () => ({
  useNetworkStore: (selector: (state: unknown) => unknown) =>
    selector({ snapshot: { type: "WIFI", internet: "online", disconnected: false } }),
}));
vi.mock("../src/ui/NewSessionSheet", () => ({
  NewSessionSheet: (props: object) => createElement("NewSessionSheet", props),
}));
vi.mock("../src/ui/TransportStatus", () => ({
  TransportStatus: (props: object) => createElement("TransportStatus", props),
}));
vi.mock("../src/ui/EmptyState", () => ({
  EmptyState: (props: object) => createElement("EmptyState", props),
}));
vi.mock("../src/ui/StatusOverlay", () => ({
  StatusOverlay: (props: object) => createElement("StatusOverlay", props),
}));
vi.mock("../src/ui/Pill", () => ({ Pill: (props: object) => createElement("Pill", props) }));

it("offers to read a computer's saved pairing again when that failed", async () => {
  actions.again.mockClear();
  useConnectionsStore.setState({ byComputer: {} });
  useConnectionsStore.getState().patch("computer", () => ({ status: "error", error: "storage" }));
  const root = createRoot();
  try {
    await act(async () => root.render(createElement(Computer)));
    const empty = root.container.queryAll((node) => node.type === "EmptyState")[0]!;
    expect(empty.props.action.label).toBe("Retry");
    await act(async () => empty.props.action.onPress());
    expect(actions.again).toHaveBeenCalledExactlyOnceWith("computer");
  } finally {
    await act(async () => root.unmount());
  }
});

it.each(["relay", "superseded"] as const)(
  "retries %s without sending the user to pairing",
  async (error) => {
    actions.push.mockClear();
    actions.connect.mockClear();
    useConnectionsStore.setState({ byComputer: {} });
    useConnectionsStore.getState().patch("computer", () => ({ status: "error", error }));
    const root = createRoot();
    try {
      await act(async () => root.render(createElement(Computer)));
      const empty = root.container.queryAll((node) => node.type === "EmptyState")[0]!;
      expect(empty.props.action.label).toBe("Retry");
      await act(async () => empty.props.action.onPress());
      expect(actions.connect).toHaveBeenCalledExactlyOnceWith();
      expect(actions.push).not.toHaveBeenCalled();
    } finally {
      await act(async () => root.unmount());
    }
  },
);

it("tells a screen reader what the list turned into by itself, and not what was there on arrival", async () => {
  actions.said.length = 0;
  useConnectionsStore.setState({ byComputer: {} });
  useConnectionsStore
    .getState()
    .patch("computer", () => ({ status: "offline", offlineReason: "computer" }));
  const patch = (next: object) =>
    act(async () => useConnectionsStore.getState().patch("computer", () => next));
  const root = createRoot();
  try {
    await act(async () => root.render(createElement(Computer)));
    expect(actions.said).toEqual([]);
    // The banner says the connection's own state; the list adds only what it has turned into.
    await patch({ status: "online", sessionsListed: false });
    expect(actions.said).toEqual(["Loading sessions…"]);
    await patch({ sessionsListed: true });
    expect(actions.said[1]).toMatch(/^No terminal sessions yet\./);
    await patch({
      sessions: [
        {
          id: "tmux:a",
          backend: "tmux",
          title: "Work",
          cols: 80,
          rows: 24,
          windowId: "tmux:w",
          windowNumber: 1,
        },
      ],
    });
    expect(actions.said[2]).toBe("Sessions loaded.");
    // Rows that stay through a lost connection are not news.
    await patch({ status: "offline" });
    expect(actions.said).toHaveLength(3);
    await patch({ status: "error", error: "unpaired" });
    expect(actions.said[3]).toMatch(/was unpaired on the computer\.$/);
    // A tab the list moved to by itself, as agents arrived, still says the list came.
    await patch({ status: "online", error: null, sessions: [], sessionsListed: false });
    actions.said.length = 0;
    ui.sessionViews = {};
    await act(async () => root.render(createElement(Computer)));
    await patch({
      sessionsListed: true,
      sessionsComplete: true,
      sessions: [
        {
          id: "tmux:b",
          backend: "tmux",
          title: "Work",
          cols: 80,
          rows: 24,
          windowId: "tmux:w",
          windowNumber: 1,
          agent: { kind: "claude", state: "working" },
        },
      ],
    });
    expect(actions.said).toEqual(["Sessions loaded."]);
    ui.sessionViews = { computer: "terminals" };
    await act(async () => root.render(createElement(Computer)));
    // A tab the owner chose is theirs to read, not news.
    await patch({ status: "online", error: null });
    actions.said.length = 0;
    await act(async () => ui.setSessionView("computer", "agents"));
    await act(async () => root.render(createElement(Computer)));
    expect(actions.said).toEqual([]);
    ui.sessionViews = { computer: "terminals" };
    // Behind another screen it says nothing, nor on coming back to what changed meanwhile.
    actions.focused = false;
    await act(async () => root.render(createElement(Computer)));
    await patch({ sessions: [], sessionsListed: false });
    await patch({ sessionsListed: true });
    actions.focused = true;
    await act(async () => root.render(createElement(Computer)));
    expect(actions.said).toEqual([]);
  } finally {
    actions.focused = true;
    ui.sessionViews = { computer: "terminals" };
    await act(async () => root.unmount());
  }
});

it("says nothing from a list first drawn behind another screen", async () => {
  actions.said.length = 0;
  actions.focused = false;
  useConnectionsStore.setState({ byComputer: {} });
  useConnectionsStore.getState().patch("computer", () => ({ status: "online" }));
  const root = createRoot();
  try {
    await act(async () => root.render(createElement(Computer)));
    await act(async () =>
      useConnectionsStore.getState().patch("computer", () => ({ sessionsListed: true })),
    );
    expect(actions.said).toEqual([]);
  } finally {
    actions.focused = true;
    await act(async () => root.unmount());
  }
});

it("says what to do about an offline computer and a pairing too old to use", async () => {
  useConnectionsStore.setState({ byComputer: {} });
  useConnectionsStore
    .getState()
    .patch("computer", () => ({ status: "offline", offlineReason: "computer" }));
  const root = createRoot();
  try {
    await act(async () => root.render(createElement(Computer)));
    const empty = () => root.container.queryAll((node) => node.type === "EmptyState")[0]!;
    expect(empty().props.text).toMatch(/^Fixture is offline\. Wake it and check that Shellbell/);
    await act(async () =>
      useConnectionsStore.getState().patch("computer", () => ({ offlineReason: "relay" })),
    );
    expect(empty().props.text).toBe("Connecting…");
    await act(async () =>
      useConnectionsStore
        .getState()
        .patch("computer", () => ({ status: "error", error: "upgrade-required" })),
    );
    expect(empty().props.text).toMatch(/Pair it again/);
    expect(empty().props.action.label).toBe("Re-pair");
  } finally {
    await act(async () => root.unmount());
  }
});

it("uses the advertised adapter label in headers and pills, including catalog-only updates", async () => {
  useConnectionsStore.setState({ byComputer: {} });
  useConnectionsStore.getState().patch("computer", () => ({
    status: "online",
    sessions: [
      {
        id: "example:one",
        backend: "example",
        title: "Work",
        cols: 80,
        rows: 24,
        windowId: "example:window",
        windowNumber: 1,
        tabId: "example:tab",
        tabIndex: 0,
        paneIndex: 0,
        isFocusedOnMac: false,
        state: "unknown",
      },
      // A second backend, so the rows show which terminal each session is in.
      {
        id: "tmux:two",
        backend: "tmux",
        title: "Notes",
        cols: 80,
        rows: 24,
        windowId: "tmux:window",
        windowNumber: 1,
        tabId: "tmux:tab",
        tabIndex: 0,
        paneIndex: 0,
        isFocusedOnMac: false,
        state: "unknown",
      },
    ],
    hello: {
      backendCatalog: [
        { name: "example", label: "Example Terminal", connected: true, launchable: false },
      ],
    } as never,
  }));
  const root = createRoot();
  await act(async () => root.render(createElement(Computer)));
  try {
    const header = () =>
      root.container
        .queryAll((node) => node.type === "Text")
        .map((node) => node.props.children)
        .filter((value) => typeof value === "string");
    const pills = () =>
      root.container.queryAll((node) => node.type === "Pill").map((node) => node.props.text);
    expect(header()).toContain("EXAMPLE TERMINAL");
    expect(pills()).toContain("Example Terminal");
    await act(async () =>
      useConnectionsStore.getState().patch("computer", (current) => ({
        hello: {
          ...current.hello,
          backendCatalog: current.hello?.backendCatalog?.map((entry) => ({
            ...entry,
            label: "Renamed Terminal",
          })),
        } as never,
      })),
    );
    expect(header()).toContain("RENAMED TERMINAL");
    expect(pills()).toContain("Renamed Terminal");
  } finally {
    await act(async () => root.unmount());
  }
});

it("closes the new session sheet when the session list loses focus", async () => {
  useConnectionsStore.setState({ byComputer: {} });
  useConnectionsStore
    .getState()
    .patch("computer", () => ({ status: "online", sessions: [], sessionsListed: true }));
  const root = createRoot();
  const render = () => act(async () => root.render(createElement(Computer)));
  const sheet = () => root.container.queryAll((node) => node.type === "NewSessionSheet")[0]!;
  try {
    await render();
    const empty = root.container.queryAll((node) => node.type === "EmptyState")[0]!;
    await act(async () => empty.props.action.onPress());
    expect(sheet().props.visible).toBe(true);
    // A notification tap can push a session over the list while the sheet is open.
    actions.focused = false;
    await render();
    expect(sheet().props.visible).toBe(false);
    actions.focused = true;
    await render();
    expect(sheet().props.visible).toBe(false);
  } finally {
    actions.focused = true;
    await act(async () => root.unmount());
  }
});

const session = (id: string, extra: Record<string, unknown>) => ({
  id,
  backend: id.split(":")[0],
  title: "claude",
  cols: 80,
  rows: 24,
  windowId: `${id.split(":")[0]}:w1`,
  windowNumber: 1,
  tabId: "t",
  tabIndex: 0,
  paneIndex: 0,
  isFocusedOnMac: false,
  state: "running",
  ...extra,
});

it("names rows by project with the agent's task, else a home-relative folder", async () => {
  useConnectionsStore.setState({ byComputer: {} });
  useConnectionsStore.getState().patch("computer", () => ({
    status: "online",
    sessions: [
      session("herdr:a", {
        cwd: "/Users/example/code/shellbell",
        project: "shellbell",
        windowLabel: "shellbell",
        agent: { kind: "claude", task: "Relay security for mobile and laptop" },
      }),
      session("tmux:b", { title: "main:0.0", cwd: "/Users/example/code/notes", project: "notes" }),
      session("tmux:c", { title: "zsh", cwd: "/Users/example/legacy" }),
    ] as never,
  }));
  const root = createRoot();
  await act(async () => root.render(createElement(Computer)));
  try {
    const texts = (node: { queryAll: typeof root.container.queryAll }) =>
      node
        .queryAll((n) => n.type === "Text")
        .flatMap((n) => n.children)
        .filter((c): c is string => typeof c === "string");
    const rows = root.container.queryAll(
      (node) => node.type === "Pressable" && node.props.accessibilityHint === "Open terminal",
    );
    // The agent's mark is drawn text too; it isn't part of the row's name.
    expect(
      rows.map((row) =>
        texts(row)
          .filter((text) => text !== "C")
          .slice(0, 2),
      ),
    ).toEqual([
      // The Claude pill names the agent; the line under the title keeps its task.
      ["shellbell", "Relay security for mobile and laptop"],
      ["notes", "~/code/notes"],
      ["zsh", "~/legacy"],
    ]);
    // Long names truncate on one line rather than wrapping the row.
    for (const row of rows) {
      const [title, subtitle] = row.queryAll(
        (n) => n.type === "Text" && n.children.join("") !== "C",
      );
      expect(title?.props.numberOfLines).toBe(1);
      expect(subtitle?.props.numberOfLines).toBe(1);
    }
    // A known agent shows its own mark; a plain folder row shows none.
    const mark = (row: (typeof rows)[number]) =>
      row.queryAll((n) => n.type === "Text" && n.children.join("") === "C");
    expect(mark(rows[0]!)).toHaveLength(1);
    expect(mark(rows[1]!)).toHaveLength(0);
    expect(
      rows[1]!.queryAll((n) => n.type === "SymbolView" && n.props.name.ios !== "info.circle"),
    ).toHaveLength(0);
    expect(rows.map((row) => row.props.accessibilityLabel)).toEqual([
      "shellbell, Claude, Relay security for mobile and laptop, Herdr, running",
      "notes, ~/code/notes, tmux, running",
      "zsh, ~/legacy, tmux, running",
    ]);
    expect(JSON.stringify(texts(root.container))).not.toContain("/Users/example");
    expect(texts(root.container)).toEqual(expect.arrayContaining(["TMUX · WINDOW 1"]));
  } finally {
    await act(async () => root.unmount());
  }
});

it("drops a group heading that only repeats its one row's title", async () => {
  useConnectionsStore.setState({ byComputer: {} });
  useConnectionsStore.getState().patch("computer", () => ({
    status: "online",
    sessions: [
      // One session whose heading would repeat its title: only the terminal, to set it apart.
      session("herdr:a", { project: "shellbell", windowLabel: "shellbell", windowId: "herdr:w1" }),
      // One session under a different label: heading kept.
      session("herdr:b", { project: "notes", windowLabel: "writing", windowId: "herdr:w2" }),
      // Two sessions under the same label as one title: heading kept.
      session("herdr:c", { project: "books", windowLabel: "books", windowId: "herdr:w3" }),
      session("herdr:d", { project: "books", windowLabel: "books", windowId: "herdr:w3" }),
      // A window's number says nothing its one row needs.
      session("tmux:e", { project: "zsh" }),
      // A repeated title still heads its row when it names the app showing it.
      session("herdr:f", {
        project: "web",
        windowLabel: "web",
        windowId: "herdr:w4",
        shownIn: ["Ghostty"],
      }),
    ] as never,
  }));
  const root = createRoot();
  await act(async () => root.render(createElement(Computer)));
  try {
    type Node = { children: readonly (Node | string)[] };
    const flat = (node: Node): string =>
      node.children.map((c) => (typeof c === "string" ? c : flat(c))).join("");
    const nodes = root.container.queryAll(
      (n) => n.type === "Text" && n.props.style?.letterSpacing === 1,
    );
    const headings = nodes.map((n) => flat(n as unknown as Node));
    // A screen reader moves between them as headings, and hears words, not capitals spelt out.
    expect(nodes.map((n) => n.props.accessibilityRole)).toEqual(nodes.map(() => "header"));
    expect(nodes.map((n) => n.props.accessibilityLabel)).toEqual([
      "Herdr",
      "Herdr, writing",
      "Herdr, books",
      "tmux",
      "Herdr, web, in Ghostty",
    ]);
    expect(headings).toEqual([
      "HERDR",
      "HERDR · writing",
      "HERDR · books",
      "TMUX",
      "HERDR · web · in Ghostty",
    ]);
  } finally {
    await act(async () => root.unmount());
  }
});

it("shows each row's terminal app as a pill, mixed backends or not", async () => {
  useConnectionsStore.setState({ byComputer: {} });
  const pills = (root: ReturnType<typeof createRoot>) =>
    root.container.queryAll((node) => node.type === "Pill").map((node) => node.props.text);
  useConnectionsStore.getState().patch("computer", () => ({
    status: "online",
    sessions: [
      session("herdr:a", { project: "one", windowId: "herdr:w1" }),
      session("herdr:b", { project: "two", windowId: "herdr:w2" }),
    ] as never,
  }));
  const root = createRoot();
  await act(async () => root.render(createElement(Computer)));
  try {
    expect(pills(root)).toEqual(["Herdr", "running", "Herdr", "running"]);
    const rows = root.container.queryAll(
      (node) => node.type === "Pressable" && node.props.accessibilityHint === "Open terminal",
    );
    // The spoken label still names the terminal.
    expect(rows[0]!.props.accessibilityLabel).toContain("Herdr");
    await act(async () =>
      useConnectionsStore.getState().patch("computer", (current) => ({
        sessions: [...current.sessions, session("tmux:c", { project: "three" })] as never,
      })),
    );
    expect(pills(root)).toEqual(["Herdr", "running", "Herdr", "running", "tmux", "running"]);
  } finally {
    await act(async () => root.unmount());
  }
});

it("leaves room below the last row for the floating new session button", async () => {
  useConnectionsStore.setState({ byComputer: {} });
  useConnectionsStore.getState().patch("computer", () => ({
    status: "online",
    sessions: [session("herdr:a", { project: "one" })] as never,
  }));
  const root = createRoot();
  await act(async () => root.render(createElement(Computer)));
  try {
    const list = root.container.queryAll((node) => node.type === "FlashList")[0]!;
    const fab = root.container.queryAll(
      (node) => node.type === "Pressable" && node.props.accessibilityLabel === "New session",
    )[0]!;
    const { bottom, height } = fab.props.style as { bottom: number; height: number };
    // Above the button's top edge plus the bottom safe-area inset (34 in this mock).
    expect(list.props.contentContainerStyle.paddingBottom).toBeGreaterThanOrEqual(
      bottom + height + 34 + 8,
    );
  } finally {
    await act(async () => root.unmount());
  }
});

it("dims a paused list without a floating pill that repeats the banner", async () => {
  useConnectionsStore.setState({ byComputer: {} });
  useConnectionsStore.getState().patch("computer", () => ({
    status: "waiting-direct",
    sessions: [session("herdr:a", { project: "one" })] as never,
  }));
  const root = createRoot();
  await act(async () => root.render(createElement(Computer)));
  try {
    const overlays = root.container.queryAll((node) => node.type === "StatusOverlay");
    expect(overlays).toHaveLength(1);
    expect(overlays[0]!.props.text).toBeUndefined();
    // Back in use, then a short reconnect: the list stays as it is, unless waiting won't help.
    const dims = () => root.container.queryAll((node) => node.type === "StatusOverlay").length;
    const set = (status: "online" | "waiting-direct" | "error") =>
      act(async () => useConnectionsStore.getState().patch("computer", () => ({ status })));
    await set("online");
    await set("waiting-direct");
    expect(dims()).toBe(0);
    await set("error");
    expect(dims()).toBe(1);
  } finally {
    await act(async () => root.unmount());
  }
});

it("says when a terminal needs a step on the computer, and nothing when it does not", async () => {
  const texts = (root: ReturnType<typeof createRoot>) =>
    root.container
      .queryAll((node) => node.type === "Text")
      .flatMap((node) => node.props.children)
      .filter((child): child is string => typeof child === "string");
  const render = async (terminalSetup: unknown[]) => {
    useConnectionsStore.setState({ byComputer: {} });
    useConnectionsStore.getState().patch("computer", () => ({
      status: "online",
      hello: { terminalSetup } as never,
      sessions: [session("tmux:a", { project: "one" })] as never,
    }));
    const root = createRoot();
    await act(async () => root.render(createElement(Computer)));
    return root;
  };
  const blocked = await render([
    { name: "iterm2", connected: false, issue: "automation-denied" },
    { name: "tmux", connected: true },
    { name: "herdr", connected: false, issue: "not-installed" },
  ]);
  try {
    expect(texts(blocked)).toContain("iTerm2 needs one more step on your Mac.");
    // A missing Herdr is not a problem to report; only the footer names what the phone can show.
    expect(
      texts(blocked)
        .filter((text) => !text.startsWith("Missing a terminal?"))
        .join(" "),
    ).not.toContain("Herdr");
  } finally {
    await act(async () => blocked.unmount());
  }
  const quiet = await render([{ name: "iterm2", connected: false, issue: "not-running" }]);
  try {
    expect(texts(quiet).join(" ")).not.toContain("needs one more step");
  } finally {
    await act(async () => quiet.unmount());
  }
});

it("lists agents waiting for you first, says when a state is unknown, and switches views", async () => {
  ui.sessionViews = {};
  const now = Date.now();
  useConnectionsStore.setState({ byComputer: {} });
  useConnectionsStore.getState().patch("computer", () => ({
    status: "online",
    sessionsComplete: true,
    sessions: [
      session("herdr:busy", {
        project: "api",
        state: "running",
        agent: { kind: "codex", task: "Tests", reportsState: true },
        stateSince: now - 5 * 60_000,
      }),
      session("tmux:plain", { title: "zsh", project: "notes" }),
      session("tmux:guess", { project: "web", state: "running", agent: { kind: "claude" } }),
      session("herdr:wait", {
        project: "app",
        state: "blocked",
        agent: { kind: "claude", task: "Fix it", reportsState: true },
        stateSince: now - 2 * 60_000,
      }),
    ] as never,
  }));
  const root = createRoot();
  await act(async () => root.render(createElement(Computer)));
  try {
    const rows = () =>
      root.container.queryAll(
        (n) => n.type === "Pressable" && typeof n.props.accessibilityHint === "string",
      );
    // With agents running and no choice yet, Agents opens first: agents only, waiting first.
    expect(rows().map((row) => row.props.accessibilityLabel.split(", ")[0])).toEqual([
      "app",
      "api",
      "web",
    ]);
    // State pills only; the type pills that filter the list are tested on their own.
    const pills = root.container
      .queryAll((n) => n.type === "Pill" && n.props.tone !== undefined)
      .map((pill) => pill.props.text as string);
    // tmux can't say what an agent is doing, so it isn't shown as working.
    expect(pills).toEqual(["waiting for you · 2m", "working · 5m", "state unknown"]);
    const tabs = root.container.queryAll((n) => n.props.accessibilityRole === "tab");
    expect(tabs.map((tab) => tab.props.accessibilityLabel)).toEqual([
      "Agents, 1 waiting for you",
      "Terminals",
    ]);
    // Agents has no new-session button; Terminals lists every session and has one.
    expect(root.container.queryAll((n) => n.props.accessibilityLabel === "New session")).toEqual(
      [],
    );
    await act(async () => tabs[1]!.props.onPress());
    expect(ui.sessionViews.computer).toBe("terminals");
    await act(async () => root.render(createElement(Computer)));
    expect(rows()).toHaveLength(4);
    expect(
      root.container.queryAll((n) => n.props.accessibilityLabel === "New session"),
    ).toHaveLength(1);
  } finally {
    await act(async () => root.unmount());
    ui.sessionViews = { computer: "terminals" };
  }
});

it("holds the Agents order still while it is on screen, and re-sorts on focus or a pull", async () => {
  ui.sessionViews = { computer: "agents" };
  const now = Date.now();
  const agent = (id: string, project: string, activeAt: number) =>
    session(id, {
      project,
      state: "running",
      activeAt,
      agent: { kind: "claude", reportsState: true },
    });
  const show = (sessions: unknown[]) =>
    act(async () => {
      useConnectionsStore.getState().patch("computer", () => ({
        status: "online",
        sessionsComplete: true,
        sessions: sessions as never,
      }));
    });
  useConnectionsStore.setState({ byComputer: {} });
  await show([agent("herdr:a", "alpha", now - 1_000), agent("herdr:b", "beta", now - 2_000)]);
  const root = createRoot();
  const names = () =>
    root.container
      .queryAll((n) => n.type === "Pressable" && typeof n.props.accessibilityHint === "string")
      .map((row) => row.props.accessibilityLabel.split(", ")[0]);
  try {
    await act(async () => root.render(createElement(Computer)));
    expect(names()).toEqual(["alpha", "beta"]);
    // beta becomes the most active and gamma starts, sorted first: nothing moves, gamma joins last.
    await show([
      agent("herdr:a", "alpha", now - 1_000),
      agent("herdr:b", "beta", now),
      agent("herdr:c", "gamma", now + 1_000),
    ]);
    expect(names()).toEqual(["alpha", "beta", "gamma"]);
    // Even long after, while the list stays on screen.
    await act(async () => new Promise((resolve) => setTimeout(resolve, 10)));
    expect(names()).toEqual(["alpha", "beta", "gamma"]);
    // An agent that ends leaves at once.
    await show([agent("herdr:b", "beta", now), agent("herdr:c", "gamma", now + 1_000)]);
    expect(names()).toEqual(["beta", "gamma"]);
    // Pull to refresh puts it in order.
    const list = root.container.queryAll((n) => n.type === "FlashList")[0]!;
    await act(async () => list.props.onRefresh());
    expect(names()).toEqual(["gamma", "beta"]);
    // Coming back to the list re-sorts it too.
    await show([agent("herdr:b", "beta", now + 5_000), agent("herdr:c", "gamma", now + 1_000)]);
    expect(names()).toEqual(["gamma", "beta"]);
    actions.focused = false;
    await act(async () => root.render(createElement(Computer)));
    actions.focused = true;
    await act(async () => root.render(createElement(Computer)));
    expect(names()).toEqual(["beta", "gamma"]);
  } finally {
    actions.focused = true;
    await act(async () => root.unmount());
    ui.sessionViews = { computer: "terminals" };
  }
});

it("sorts Agents afresh when the owner switches to it from Terminals", async () => {
  ui.sessionViews = { computer: "terminals" };
  const now = Date.now();
  const agent = (id: string, project: string, activeAt: number) =>
    session(id, {
      project,
      state: "running",
      activeAt,
      agent: { kind: "claude", reportsState: true },
    });
  const show = (sessions: unknown[]) =>
    act(async () => {
      useConnectionsStore.getState().patch("computer", () => ({
        status: "online",
        sessionsComplete: true,
        sessions: sessions as never,
      }));
    });
  useConnectionsStore.setState({ byComputer: {} });
  await show([agent("herdr:a", "alpha", now - 1_000), agent("herdr:b", "beta", now - 2_000)]);
  const root = createRoot();
  const names = () =>
    root.container
      .queryAll((n) => n.type === "Pressable" && typeof n.props.accessibilityHint === "string")
      .map((row) => row.props.accessibilityLabel.split(", ")[0]);
  try {
    await act(async () => root.render(createElement(Computer)));
    // beta becomes the most active while Terminals shows.
    await show([agent("herdr:a", "alpha", now - 1_000), agent("herdr:b", "beta", now)]);
    ui.sessionViews = { computer: "agents" };
    await act(async () => root.render(createElement(Computer)));
    expect(names()).toEqual(["beta", "alpha"]);
    // Then it holds still while it shows.
    await show([agent("herdr:a", "alpha", now + 1_000), agent("herdr:b", "beta", now)]);
    expect(names()).toEqual(["beta", "alpha"]);
  } finally {
    await act(async () => root.unmount());
    ui.sessionViews = { computer: "terminals" };
  }
});

it("keeps the list to a centred reading width on a wide screen", async () => {
  const { tokens } = await import("../src/theme/tokens");
  useConnectionsStore.setState({ byComputer: {} });
  useConnectionsStore.getState().patch("computer", () => ({
    status: "online",
    sessions: [session("tmux:a", { title: "zsh" })] as never,
  }));
  const root = createRoot();
  try {
    await act(async () => root.render(createElement(Computer)));
    const column = root.container.queryAll((n) => n.props.testID === "session-column")[0]!;
    expect(column.props.style).toMatchObject({
      flex: 1,
      width: "100%",
      maxWidth: tokens.readingWidth,
      alignSelf: "center",
    });
    // The rows and the list live inside it.
    expect(column.queryAll((n) => n.type === "FlashList")).toHaveLength(1);
  } finally {
    await act(async () => root.unmount());
  }
});

it("explains an empty Agents list, or that it can't see every session", async () => {
  ui.sessionViews = { computer: "agents" };
  const root = createRoot();
  try {
    for (const complete of [true, false]) {
      useConnectionsStore.setState({ byComputer: {} });
      useConnectionsStore.getState().patch("computer", () => ({
        status: "online",
        sessionsComplete: complete,
        sessions: [session("tmux:plain", { title: "zsh" })] as never,
      }));
      await act(async () => root.render(createElement(Computer)));
      const empty = root.container.queryAll((n) => n.type === "EmptyState")[0]!;
      if (complete) {
        expect(empty.props.text).toContain("No agents running");
        // A terminal is open already: the button shows it, with nothing put over it.
        expect(empty.props.action.label).toBe("Show terminals");
        await act(async () => empty.props.action.onPress());
        expect(ui.sessionViews.computer).toBe("terminals");
        const sheet = () => root.container.queryAll((n) => n.type === "NewSessionSheet")[0]!;
        expect(sheet().props.visible).toBe(false);
        // With none open, it offers to open one.
        ui.sessionViews = { computer: "agents" };
        await act(async () =>
          useConnectionsStore
            .getState()
            .patch("computer", () => ({ sessions: [], sessionsListed: true }) as never),
        );
        const none = root.container.queryAll((n) => n.type === "EmptyState")[0]!;
        expect(none.props.action.label).toBe("Open a terminal");
        await act(async () => none.props.action.onPress());
        expect(ui.sessionViews.computer).toBe("terminals");
        expect(sheet().props.visible).toBe(true);
        await act(async () => sheet().props.onClose?.());
        ui.sessionViews = { computer: "agents" };
      } else {
        expect(empty.props.text).toContain("Can’t see all sessions");
        expect(empty.props.action).toBeUndefined();
      }
    }
  } finally {
    await act(async () => root.unmount());
    ui.sessionViews = { computer: "terminals" };
  }
});

it("advances an agent's time in its state while the list stays open", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-10-26T10:00:00Z"));
  ui.sessionViews = { computer: "agents" };
  useConnectionsStore.setState({ byComputer: {} });
  useConnectionsStore.getState().patch("computer", () => ({
    status: "online",
    sessionsComplete: true,
    sessions: [
      session("herdr:wait", {
        project: "app",
        state: "blocked",
        agent: { kind: "claude", reportsState: true },
        stateSince: Date.now() - 60_000,
      }),
    ] as never,
  }));
  const root = createRoot();
  try {
    await act(async () => root.render(createElement(Computer)));
    const pill = () =>
      root.container
        .queryAll((n) => n.type === "Pill" && n.props.tone !== undefined)
        .map((p) => p.props.text as string);
    expect(pill()).toEqual(["waiting for you · 1m"]);
    // Nothing new from the computer, yet the age moves on.
    await act(async () => vi.advanceTimersByTime(3 * 60_000));
    expect(pill()).toEqual(["waiting for you · 4m"]);
  } finally {
    await act(async () => root.unmount());
    vi.useRealTimers();
    ui.sessionViews = { computer: "terminals" };
  }
});

describe("which terminals the phone can show", () => {
  const absent = (name: string) => ({ name, connected: false, issue: "not-installed" as const });
  const render = async (patch: Record<string, unknown>) => {
    useConnectionsStore.setState({ byComputer: {} });
    useConnectionsStore.getState().patch("computer", () => ({ status: "online", ...patch }));
    const root = createRoot();
    await act(async () => root.render(createElement(Computer)));
    return root;
  };

  it("says the list is loading, not empty, until the computer has sent one", async () => {
    for (const view of ["terminals", "agents"] as const) {
      ui.sessionViews = { computer: view };
      const root = await render({});
      const text = () =>
        root.container.queryAll((node) => node.type === "EmptyState")[0]!.props.text;
      try {
        expect(text()).toBe("Loading sessions…");
        await act(async () =>
          useConnectionsStore.getState().patch("computer", () => ({ sessionsListed: true })),
        );
        expect(text()).toContain(view === "agents" ? "No agents running" : "No terminal sessions");
      } finally {
        await act(async () => root.unmount());
        ui.sessionViews = { computer: "terminals" };
      }
    }
  });

  it("names the terminals a Mac's phone can show when nothing is listed", async () => {
    const root = await render({
      sessions: [],
      sessionsListed: true,
      hello: { terminalSetup: [{ name: "iterm2", connected: true }, absent("tmux")] } as never,
    });
    try {
      const empty = root.container.queryAll((node) => node.type === "EmptyState")[0]!;
      expect(empty.props.text).toBe(
        "No terminal sessions yet. Your phone shows iTerm2 tabs and terminals running inside tmux or Herdr. Other apps' tabs, such as Terminal or Ghostty, appear only when tmux or Herdr runs inside them.",
      );
      expect(empty.props.action.label).toBe("New session");
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("names only tmux for a Linux computer, and leaves a Mac with nothing usable to its notice", async () => {
    let root = await render({
      sessions: [],
      sessionsListed: true,
      hello: { terminalSetup: [absent("tmux")] } as never,
    });
    try {
      expect(root.container.queryAll((node) => node.type === "EmptyState")[0]!.props.text).toBe(
        "No terminal sessions yet. Your phone shows terminals running inside tmux. Start tmux in a terminal on your computer to see it here.",
      );
    } finally {
      await act(async () => root.unmount());
    }
    root = await render({
      sessions: [],
      sessionsListed: true,
      hello: { terminalSetup: [absent("iterm2"), absent("tmux"), absent("herdr")] } as never,
    });
    try {
      expect(root.container.queryAll((node) => node.type === "EmptyState")[0]!.props.text).toBe(
        "No terminal sessions yet.",
      );
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("says below the list where a missing terminal would come from", async () => {
    const root = await render({ sessions: [session("tmux:%1", {})] as never });
    try {
      const list = root.container.queryAll((node) => node.type === "FlashList")[0]!;
      const texts = list
        .queryAll((node) => node.type === "Text")
        .map((node) => node.children.join(""));
      expect(texts.at(-1)).toMatch(/^Missing a terminal\? Your phone shows iTerm2 tabs/);
    } finally {
      await act(async () => root.unmount());
    }
  });
});

it("filters the list by a row's type pills, one at a time, with All to clear", async () => {
  useConnectionsStore.setState({ byComputer: {} });
  ui.sessionViews = { computer: "terminals" };
  useConnectionsStore.getState().patch("computer", () => ({
    status: "online",
    sessions: [
      session("herdr:a", { project: "app", agent: { kind: "claude" } }),
      session("herdr:b", { project: "api", agent: { kind: "codex" } }),
      session("tmux:c", { project: "notes", title: "zsh" }),
    ] as never,
  }));
  const root = createRoot();
  const titles = () =>
    root.container
      .queryAll((n) => n.type === "Pressable" && typeof n.props.accessibilityHint === "string")
      .filter((n) => n.props.accessibilityHint.startsWith("Open"))
      .map((n) => n.props.accessibilityLabel.split(", ")[0]);
  const button = (label: string) =>
    root.container.queryAll(
      (n) => n.type === "Pressable" && n.props.accessibilityLabel === label,
    )[0]!;
  try {
    await act(async () => root.render(createElement(Computer)));
    expect(root.container.queryAll((n) => n.props.testID === "session-filter")).toHaveLength(1);
    expect(titles()).toEqual(["app", "api", "notes"]);
    // A row's own pill filters to its type.
    await act(async () => button("Show only Claude").props.onPress());
    expect(titles()).toEqual(["app"]);
    const all = button("Show all sessions");
    expect(all.props.accessibilityState).toEqual({ selected: false });
    await act(async () => button("Show only tmux").props.onPress());
    expect(titles()).toEqual(["notes"]);
    await act(async () => all.props.onPress());
    expect(titles()).toEqual(["app", "api", "notes"]);
  } finally {
    await act(async () => root.unmount());
  }
});

it("offers as filters only the pills that would change the list", async () => {
  useConnectionsStore.setState({ byComputer: {} });
  ui.sessionViews = { computer: "terminals" };
  useConnectionsStore.getState().patch("computer", () => ({
    status: "online",
    sessions: [
      session("herdr:a", { project: "app", agent: { kind: "claude" } }),
      session("herdr:b", { project: "api", agent: { kind: "codex" } }),
    ] as never,
  }));
  const root = createRoot();
  const labels = () =>
    root.container
      .queryAll((n) => n.type === "Pressable" && /^Show only /.test(n.props.accessibilityLabel))
      .map((n) => n.props.accessibilityLabel);
  try {
    await act(async () => root.render(createElement(Computer)));
    // Every row is in Herdr: its pill names the terminal, but filtering by it would do nothing.
    expect(labels()).not.toContain("Show only Herdr");
    expect(labels()).toContain("Show only Claude");
  } finally {
    await act(async () => root.unmount());
  }
});

it("says a row opens in Chat only when that is where it opens", async () => {
  useConnectionsStore.setState({ byComputer: {} });
  ui.sessionViews = { computer: "terminals" };
  useChosenModes.setState({ entries: {} });
  useChosenModes.getState().choose("computer", "herdr:b", "i1", "terminal");
  useConnectionsStore.getState().patch("computer", () => ({
    status: "online",
    hello: { features: [CONVERSATION_FEATURE], conversationEnabled: true } as never,
    sessions: [
      session("herdr:a", {
        project: "app",
        agent: { kind: "claude" },
        chat: { state: "found", id: "c1", agent: "claude" },
      }),
      // The owner chose Terminal for this one.
      session("herdr:b", {
        project: "api",
        instance: "i1",
        agent: { kind: "claude" },
        chat: { state: "found", id: "c2", agent: "claude" },
      }),
      session("herdr:c", {
        project: "pi",
        agent: { kind: "qwen" },
        chat: { state: "none", agent: "qwen", reason: "not-supported" },
      }),
    ] as never,
  }));
  const root = createRoot();
  const hint = (name: string) =>
    root.container.queryAll(
      (n) =>
        n.type === "Pressable" &&
        typeof n.props.accessibilityHint === "string" &&
        String(n.props.accessibilityLabel).startsWith(name),
    )[0]?.props.accessibilityHint;
  try {
    await act(async () => root.render(createElement(Computer)));
    expect(hint("app")).toBe("Open chat");
    expect(hint("api")).toBe("Open terminal");
    expect(hint("pi")).toBe("Open terminal");
    ui.sessionViews = { computer: "agents" };
    await act(async () => root.render(createElement(Computer)));
    expect(hint("app")).toBe("Open chat");
    expect(hint("api")).toBe("Open terminal");
    // Picking Chat in the session follows straight away, with nothing else changing.
    await act(async () => useChosenModes.getState().choose("computer", "herdr:b", "i1", "chat"));
    expect(hint("api")).toBe("Open chat");
  } finally {
    await act(async () => root.unmount());
    useChosenModes.setState({ entries: {} });
  }
});

it("doesn't redraw for a session's terminal frames, which it doesn't show", async () => {
  useConnectionsStore.setState({ byComputer: {} });
  ui.sessionViews = { computer: "terminals" };
  useConnectionsStore.getState().patch("computer", () => ({
    status: "online",
    sessions: [session("herdr:a", { project: "app", agent: { kind: "claude" } })] as never,
  }));
  const root = createRoot();
  let commits = 0;
  try {
    await act(async () =>
      root.render(
        createElement(Profiler, { id: "list", onRender: () => commits++ }, createElement(Computer)),
      ),
    );
    const before = commits;
    // The session on screen above the list streams its terminal.
    for (let gen = 1; gen <= 10; gen++)
      await act(async () => {
        useConnectionsStore.getState().patch("computer", () => ({
          boundedView: { sessionId: "herdr:a", snapshot: { gen } } as never,
        }));
      });
    expect(commits - before).toBe(0);
  } finally {
    await act(async () => root.unmount());
  }
});

it("shows no filter row when every session is the same type", async () => {
  useConnectionsStore.setState({ byComputer: {} });
  useConnectionsStore.getState().patch("computer", () => ({
    status: "online",
    sessions: [
      session("tmux:a", { project: "one", title: "zsh" }),
      session("tmux:b", { project: "two", title: "zsh" }),
    ] as never,
  }));
  const root = createRoot();
  try {
    await act(async () => root.render(createElement(Computer)));
    expect(root.container.queryAll((n) => n.props.testID === "session-filter")).toHaveLength(0);
  } finally {
    await act(async () => root.unmount());
  }
});

it("opens a session's details from the (i) at the end of its row", async () => {
  useConnectionsStore.setState({ byComputer: {} });
  ui.sessionViews = { computer: "terminals" };
  useConnectionsStore.getState().patch("computer", () => ({
    status: "online",
    sessions: [
      session("herdr:a", {
        project: "app",
        cwd: "/Users/example/code/app",
        agent: { kind: "claude" },
        chat: { state: "found", id: "c1", agent: "claude" },
      }),
    ] as never,
  }));
  const root = createRoot();
  try {
    await act(async () => root.render(createElement(Computer)));
    expect(root.container.queryAll((n) => n.type === "Modal")).toHaveLength(0);
    await act(async () =>
      root.container
        .queryAll(
          (n) => n.type === "Pressable" && n.props.accessibilityLabel === "Details for app",
        )[0]!
        .props.onPress(),
    );
    const sheet = root.container.queryAll((n) => n.type === "Modal")[0]!;
    const words = sheet
      .queryAll((n) => n.type === "Text")
      .flatMap((n) => n.children)
      .filter((c): c is string => typeof c === "string");
    expect(words).toEqual(
      expect.arrayContaining(["Folder", "~/code/app", "Terminal app", "Herdr", "Chat", "Found"]),
    );
    expect(words).toEqual(expect.arrayContaining(["Agent", "Claude · working"]));
  } finally {
    await act(async () => root.unmount());
  }
});

it("offers in the Agents tab only the types its own rows have", async () => {
  useConnectionsStore.setState({ byComputer: {} });
  ui.sessionViews = { computer: "agents" };
  useConnectionsStore.getState().patch("computer", () => ({
    status: "online",
    sessions: [
      session("herdr:a", { project: "app", agent: { kind: "claude" } }),
      session("herdr:b", { project: "api", agent: { kind: "codex" } }),
      // A plain shell in tmux isn't an agent row, so tmux is no filter here.
      session("tmux:c", { project: "notes", title: "zsh" }),
    ] as never,
  }));
  const root = createRoot();
  try {
    await act(async () => root.render(createElement(Computer)));
    const chips = root.container
      .queryAll((n) => n.props.testID === "session-filter")[0]!
      .queryAll((n) => n.type === "Pressable")
      .map((n) => n.props.accessibilityLabel);
    expect([...chips].sort()).toEqual(["Show all sessions", "Show only Claude", "Show only Codex"]);
  } finally {
    await act(async () => root.unmount());
    ui.sessionViews = { computer: "terminals" };
  }
});

it("names a row's agent once, in its pill, keeping the task under the title", async () => {
  useConnectionsStore.setState({ byComputer: {} });
  ui.sessionViews = { computer: "terminals" };
  useConnectionsStore.getState().patch("computer", () => ({
    status: "online",
    sessions: [
      session("herdr:a", {
        project: "shellbell",
        cwd: "/Users/example/code/shellbell",
        agent: { kind: "claude", task: "sb-chat-mode" },
      }),
      session("herdr:b", {
        project: "notes",
        cwd: "/Users/example/code/notes",
        agent: { kind: "codex" },
      }),
    ] as never,
  }));
  const root = createRoot();
  try {
    await act(async () => root.render(createElement(Computer)));
    const rows = root.container.queryAll(
      (node) => node.type === "Pressable" && node.props.accessibilityHint === "Open terminal",
    );
    const words = (row: (typeof rows)[number]) =>
      row
        .queryAll((n) => n.type === "Text")
        .flatMap((n) => n.children)
        .filter((c): c is string => typeof c === "string");
    expect(words(rows[0]!)).toContain("sb-chat-mode");
    expect(words(rows[0]!)).not.toContain("Claude · sb-chat-mode");
    // With no task, the folder takes its place.
    expect(words(rows[1]!)).toContain("~/code/notes");
    // The pill still names the agent, and the spoken label is unchanged.
    expect(
      root.container.queryAll((n) => n.type === "Pill" && n.props.text === "Claude"),
    ).toHaveLength(1);
    expect(rows[0]!.props.accessibilityLabel).toContain("Claude, sb-chat-mode");
  } finally {
    await act(async () => root.unmount());
  }
});

it("never shows one computer's agents under another, even mid-touch", async () => {
  ui.sessionViews = {};
  useConnectionsStore.setState({ byComputer: {} });
  const agent = (id: string, project: string) =>
    session(id, { project, agent: { kind: "claude", reportsState: true } });
  useConnectionsStore.getState().patch("computer", () => ({
    status: "online",
    sessionsComplete: true,
    sessions: [agent("herdr:a", "alpha")] as never,
  }));
  useConnectionsStore.getState().patch("other", () => ({
    status: "online",
    sessionsComplete: true,
    sessions: [agent("herdr:b", "beta")] as never,
  }));
  const root = createRoot();
  await act(async () => root.render(createElement(Computer)));
  try {
    const rows = () =>
      root.container
        .queryAll((n) => n.type === "Pressable" && typeof n.props.accessibilityHint === "string")
        .map((row) => row.props.accessibilityLabel.split(", ")[0]);
    expect(rows()).toEqual(["alpha"]);
    // A finger is on the list when a notification for the other computer opens it in place.
    const list = root.container.queryAll((n) => typeof n.props.onTouchStart === "function")[0]!;
    await act(async () => list.props.onTouchStart());
    actions.fp = "other";
    await act(async () => root.render(createElement(Computer)));
    expect(rows()).toEqual(["beta"]);
  } finally {
    actions.fp = "computer";
    await act(async () => root.unmount());
    ui.sessionViews = { computer: "terminals" };
  }
});

describe("per-computer Apps view", () => {
  const sous = { id: "sous", name: "Sous", description: "Your projects and tasks" };
  const hello = (pages: unknown[], features = [WEB_FEATURE]) => ({ features, pages }) as never;
  const tabs = (root: ReturnType<typeof createRoot>) =>
    root.container.queryAll((n) => n.props.accessibilityRole === "tab");
  const appCards = (root: ReturnType<typeof createRoot>) =>
    root.container.queryAll((n) => n.type === "Pressable" && n.props.accessibilityLabel === "Sous");
  beforeEach(() => {
    actions.fp = "computer";
    actions.push.mockClear();
    ui.sessionViews = {};
    useConnectionsStore.setState({ byComputer: {} });
  });

  it("opens Apps on an app-only computer and keeps all three views separate", async () => {
    useConnectionsStore.getState().patch("computer", () => ({
      status: "online",
      sessions: [],
      sessionsListed: true,
      hello: hello([sous]),
    }));
    const root = createRoot();
    await act(async () => root.render(createElement(Computer)));
    try {
      expect(tabs(root).map((n) => n.props.accessibilityLabel)).toEqual([
        "Agents",
        "Terminals",
        "Apps",
      ]);
      expect(tabs(root).map((n) => n.props.accessibilityState.selected)).toEqual([
        false,
        false,
        true,
      ]);
      expect(appCards(root)).toHaveLength(1);
      expect(root.container.queryAll((n) => n.type === "EmptyState")).toHaveLength(0);
      await act(async () => appCards(root)[0]!.props.onPress());
      expect(actions.push).toHaveBeenCalledWith({
        pathname: "/c/[fp]/page",
        params: { fp: "computer", page: "sous" },
      });

      await act(async () => tabs(root)[1]!.props.onPress());
      await act(async () => root.render(createElement(Computer)));
      expect(ui.sessionViews.computer).toBe("terminals");
      expect(appCards(root)).toHaveLength(0);
      expect(root.container.queryAll((n) => n.type === "EmptyState")[0]!.props.text).toContain(
        "No terminal sessions",
      );

      await act(async () => tabs(root)[0]!.props.onPress());
      await act(async () => root.render(createElement(Computer)));
      expect(appCards(root)).toHaveLength(0);
      expect(root.container.queryAll((n) => n.type === "EmptyState")[0]!.props.text).toContain(
        "No agents running",
      );
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("keeps app cards out of a saved Terminals view even when Apps is available", async () => {
    ui.sessionViews = { computer: "terminals" };
    useConnectionsStore.getState().patch("computer", () => ({
      status: "online",
      sessions: [session("tmux:plain", { title: "zsh" })] as never,
      hello: hello([sous]),
    }));
    const root = createRoot();
    await act(async () => root.render(createElement(Computer)));
    try {
      expect(tabs(root)[1]!.props.accessibilityState.selected).toBe(true);
      expect(appCards(root)).toHaveLength(0);
      await act(async () => tabs(root)[2]!.props.onPress());
      await act(async () => root.render(createElement(Computer)));
      expect(appCards(root)).toHaveLength(1);
      expect(root.container.queryAll((n) => n.type === "FlashList")).toHaveLength(0);
      expect(
        root.container.queryAll((n) => n.props.accessibilityLabel === "New session"),
      ).toHaveLength(0);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it.each([false, true])(
    "hides Apps and falls back after the last app is removed (sessions=%s)",
    async (hasSessions) => {
      ui.sessionViews = { computer: "apps" };
      useConnectionsStore.getState().patch("computer", () => ({
        status: "online",
        sessions: hasSessions ? ([session("tmux:plain", { title: "zsh" })] as never) : [],
        hello: hello([sous]),
      }));
      const root = createRoot();
      await act(async () => root.render(createElement(Computer)));
      try {
        expect(appCards(root)).toHaveLength(1);
        await act(async () =>
          useConnectionsStore.getState().patch("computer", () => ({ hello: hello([]) })),
        );
        expect(tabs(root).map((n) => n.props.accessibilityLabel)).toEqual(["Agents", "Terminals"]);
        expect(tabs(root)[1]!.props.accessibilityState.selected).toBe(true);
        expect(appCards(root)).toHaveLength(0);
        expect(
          root.container.queryAll((n) => n.type === (hasSessions ? "FlashList" : "EmptyState")),
        ).toHaveLength(1);
      } finally {
        await act(async () => root.unmount());
      }
    },
  );

  it("hides Apps without transport support even if a saved choice and catalog remain", async () => {
    ui.sessionViews = { computer: "apps" };
    useConnectionsStore.getState().patch("computer", () => ({
      status: "online",
      sessions: [],
      sessionsListed: true,
      hello: hello([sous], []),
    }));
    const root = createRoot();
    await act(async () => root.render(createElement(Computer)));
    try {
      expect(tabs(root).map((n) => n.props.accessibilityLabel)).toEqual(["Agents", "Terminals"]);
      expect(tabs(root)[1]!.props.accessibilityState.selected).toBe(true);
      expect(appCards(root)).toHaveLength(0);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("does not carry one computer's app catalog into another computer", async () => {
    ui.sessionViews = { computer: "apps", other: "apps" };
    useConnectionsStore.getState().patch("computer", () => ({
      status: "online",
      sessions: [],
      sessionsListed: true,
      hello: hello([sous]),
    }));
    useConnectionsStore.getState().patch("other", () => ({
      status: "online",
      sessions: [],
      sessionsListed: true,
      hello: hello([]),
    }));
    const root = createRoot();
    await act(async () => root.render(createElement(Computer)));
    try {
      expect(appCards(root)).toHaveLength(1);
      actions.fp = "other";
      await act(async () => root.render(createElement(Computer)));
      expect(appCards(root)).toHaveLength(0);
      expect(tabs(root).map((n) => n.props.accessibilityLabel)).toEqual(["Agents", "Terminals"]);
    } finally {
      actions.fp = "computer";
      await act(async () => root.unmount());
    }
  });
});

it("leaves a paused connection to the session open beside the list", async () => {
  const root = createRoot();
  const show = (props: { beside?: boolean; selectedId?: string | null }) =>
    act(async () =>
      root.render(createElement(SessionList, { fp: "computer", onOpen: vi.fn(), ...props })),
    );
  const banners = () =>
    root.container.queryAll((n) => n.type === "TransportStatus").map((n) => n.props.pausedOnly);
  try {
    await show({ beside: true, selectedId: "tmux:a" });
    expect(banners()).toEqual([]);
    // Nothing open beside it, or a screen of its own: nobody else says it.
    await show({ beside: true, selectedId: null });
    expect(banners()).toEqual([true]);
    await show({});
    expect(banners()).toEqual([false]);
  } finally {
    await act(async () => root.unmount());
  }
});

it("beside a session, opening another one ends a New session sheet left waiting", async () => {
  useConnectionsStore.setState({ byComputer: {} });
  useConnectionsStore
    .getState()
    .patch("computer", () => ({ status: "online", sessions: [], sessionsListed: true }));
  const root = createRoot();
  const list = (selectedId: string | null) =>
    createElement(SessionList, { fp: "computer", beside: true, selectedId, onOpen: vi.fn() });
  const sheet = () => root.container.queryAll((node) => node.type === "NewSessionSheet")[0]!;
  await act(async () => root.render(list(null)));
  const empty = root.container.queryAll((node) => node.type === "EmptyState")[0]!;
  await act(async () => empty.props.action.onPress());
  const before = sheet();
  expect(before.props.visible).toBe(true);
  await act(async () => root.render(list("tmux:other")));
  expect(sheet().props.visible).toBe(false);
  // Another sheet altogether: one still waiting for its tab can no longer open it here.
  expect(sheet()).not.toBe(before);
  await act(async () => root.unmount());
});

it("beside a session, opening another one brings waiting agents up", async () => {
  ui.sessionViews = { computer: "agents" };
  const now = Date.now();
  const agent = (id: string, project: string, state: string) =>
    session(id, {
      project,
      state,
      activeAt: now,
      agent: { kind: "claude", reportsState: true },
      isFocusedOnMac: project === "alpha",
    });
  const show = (betaState: string) =>
    act(async () => {
      useConnectionsStore.getState().patch("computer", () => ({
        status: "online",
        sessionsComplete: true,
        sessions: [
          agent("herdr:a", "alpha", "running"),
          agent("herdr:b", "beta", betaState),
        ] as never,
      }));
    });
  useConnectionsStore.setState({ byComputer: {} });
  await show("running");
  const root = createRoot();
  const list = (selectedId: string) =>
    createElement(SessionList, { fp: "computer", beside: true, selectedId, onOpen: vi.fn() });
  const rows = () =>
    root.container.queryAll(
      (n) => n.type === "Pressable" && typeof n.props.accessibilityHint === "string",
    );
  const names = () => rows().map((row) => row.props.accessibilityLabel.split(", ")[0]);
  try {
    await act(async () => root.render(list("herdr:a")));
    expect(names()).toEqual(["alpha", "beta"]);
    // The active one is heard and has a shape of its own, not only a colour.
    expect(rows()[0]!.props.accessibilityLabel).toContain("active on your computer");
    expect(rows()[1]!.props.accessibilityLabel).not.toContain("active on your computer");
    const hollow = (row: { queryAll: typeof root.container.queryAll }) =>
      row.queryAll((n) => n.type === "View" && n.props.style?.borderWidth === 1.5).length;
    expect(rows().map(hollow)).toEqual([0, 1]);
    // Nothing moves under a finger.
    await show("blocked");
    expect(names()).toEqual(["alpha", "beta"]);
    await act(async () => root.render(list("herdr:other")));
    expect(names()).toEqual(["beta", "alpha"]);
  } finally {
    await act(async () => root.unmount());
    ui.sessionViews = { computer: "terminals" };
  }
});
