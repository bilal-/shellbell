import { act, type ComponentProps, createElement } from "react";
import { createRoot } from "test-renderer";
import { beforeEach, expect, it, vi } from "vitest";
import { setScreenHidden } from "../src/security/screen-hidden";
import { useConnectionsStore } from "../src/store/connections";
import { SessionMenuButton } from "../src/ui/SessionMenuButton";
import { sidToRoute } from "../src/util/routes";

vi.mock("../src/terminal/new-session-size", () => ({
  newSessionSize: () => ({ cols: 54, rows: 40 }),
}));
vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
const io = vi.hoisted(() => ({
  push: vi.fn(),
  request: vi.fn(),
  online: true,
  focused: true,
  platform: { OS: "android" },
}));
vi.mock("expo-router", async () => {
  const { useEffect } = await import("react");
  return {
    useRouter: () => ({ push: io.push }),
    useFocusEffect: (effect: () => undefined | (() => void)) => {
      const focused = io.focused;
      useEffect(() => (focused ? effect() : undefined), [focused, effect]);
    },
  };
});
vi.mock("expo-sqlite/kv-store", () => ({
  default: { getItemSync: () => null, setItemSync() {} },
}));
vi.mock("react-native", () => ({
  useWindowDimensions: () => ({ width: 390, height: 844 }),
  View: "View",
  Text: "Text",
  Pressable: "Pressable",
  ScrollView: "ScrollView",
  ActivityIndicator: "ActivityIndicator",
  StyleSheet: { create: <T>(styles: T) => styles, absoluteFill: {} },
  Platform: io.platform,
  Alert: { alert: vi.fn() },
  Modal: (props: { visible: boolean }) => (props.visible ? createElement("Modal", props) : null),
}));
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 24, bottom: 34 }),
}));
vi.mock("../src/net/manager", () => ({
  connectionManager: {
    get: () => ({ online: io.online, request: io.request, newReqId: () => "req-1" }),
  },
}));

beforeEach(() => {
  io.online = true;
  io.focused = true;
  io.platform.OS = "android";
  io.push.mockReset();
  io.request.mockReset().mockResolvedValue({ ok: true, sessionId: "tmux:two" });
  useConnectionsStore.setState({ byComputer: {} });
  useConnectionsStore.getState().patch("computer", () => ({
    status: "online",
    sessions: [
      {
        id: "tmux:one",
        title: "Work",
        backend: "tmux",
        state: "running",
        cols: 80,
        rows: 24,
        windowId: "1",
        windowNumber: 1,
        tabId: "1",
        tabIndex: 0,
        paneIndex: 0,
        isFocusedOnMac: false,
      },
    ],
    hello: {
      backends: [
        { name: "tmux", connected: true, capabilities: { focus: true, createSession: true } },
      ],
    } as never,
  }));
});

async function mount(extra: Partial<ComponentProps<typeof SessionMenuButton>> = {}) {
  const root = createRoot();
  await act(async () =>
    root.render(
      createElement(SessionMenuButton, { fp: "computer", sessionId: "tmux:one", ...extra }),
    ),
  );
  const button = (label: string) =>
    root.container.queryAll(
      (node) => node.type === "Pressable" && node.props.accessibilityLabel === label,
    )[0]!;
  await act(async () => button("Session actions").props.onPress());
  return { root, button, close: () => act(async () => root.unmount()) };
}

it("opens a new tmux session in the computer's preferred terminal app", async () => {
  useConnectionsStore.getState().patch("computer", (current) => ({
    hello: {
      ...current.hello,
      sessionLaunchTargets: [
        { backend: "tmux", host: "ghostty", label: "Ghostty" },
        { backend: "tmux", host: "iterm2", label: "iTerm2" },
      ],
    } as never,
  }));
  const m = await mount();
  try {
    expect(m.button("New tmux window")).toBeUndefined();
    // Not shown on the computer: no tab beside it, only a window of its own.
    expect(m.button("New tab in tmux")).toBeUndefined();
    await act(async () => m.button("New window in iTerm2").props.onPress());
    expect(io.request).toHaveBeenCalledExactlyOnceWith({
      type: "session.create",
      reqId: "req-1",
      in: {
        kind: "tab",
        backend: "tmux",
        host: "iterm2",
        explicit: true,
        initialSize: { cols: 54, rows: 40 },
      },
    });
  } finally {
    await m.close();
  }
});

it("opens a tab beside a session the computer shows, or a window in the app showing it", async () => {
  useConnectionsStore.getState().patch("computer", (current) => ({
    sessions: current.sessions.map((session) => ({ ...session, shownIn: ["Ghostty"] })),
    hello: {
      ...current.hello,
      sessionLaunchTargets: [
        { backend: "tmux", host: "ghostty", label: "Ghostty" },
        { backend: "tmux", host: "iterm2", label: "iTerm2" },
      ],
    } as never,
  }));
  const m = await mount();
  try {
    expect(m.button("New window in iTerm2")).toBeUndefined();
    await act(async () => m.button("New tab in tmux").props.onPress());
    expect(io.request).toHaveBeenLastCalledWith({
      type: "session.create",
      reqId: "req-1",
      in: { kind: "tab", backend: "tmux", windowId: "1", host: "ghostty" },
    });
    await act(async () => m.button("Session actions").props.onPress());
    await act(async () => m.button("New window in Ghostty").props.onPress());
    expect(io.request).toHaveBeenLastCalledWith({
      type: "session.create",
      reqId: "req-1",
      in: {
        kind: "tab",
        backend: "tmux",
        host: "ghostty",
        explicit: true,
        initialSize: { cols: 54, rows: 40 },
      },
    });
  } finally {
    await m.close();
  }
});

it("offers no new tmux session when the computer has no terminal app to show it", async () => {
  const m = await mount();
  try {
    expect(m.button("New tmux window")).toBeUndefined();
    expect(
      m.root.container.queryAll(
        (node) =>
          node.type === "Pressable" &&
          String(node.props.accessibilityLabel ?? "").startsWith("New tmux"),
      ),
    ).toEqual([]);
  } finally {
    await m.close();
  }
});

it("offers Herdr tabs and splits only once a desktop app shows the session", async () => {
  useConnectionsStore.getState().patch("computer", (current) => ({
    sessions: current.sessions.map((session) => ({
      ...session,
      id: "herdr:one",
      backend: "herdr",
    })),
    hello: {
      backends: [{ name: "herdr", capabilities: { focus: true, createSession: true } }],
    } as never,
  }));
  const root = createRoot();
  await act(async () =>
    root.render(createElement(SessionMenuButton, { fp: "computer", sessionId: "herdr:one" })),
  );
  const labels = () =>
    root.container
      .queryAll((node) => node.type === "Pressable")
      .map((node) => node.props.accessibilityLabel);
  try {
    await act(async () =>
      root.container
        .queryAll(
          (node) =>
            node.type === "Pressable" && node.props.accessibilityLabel === "Session actions",
        )[0]!
        .props.onPress(),
    );
    expect(labels()).toContain("Bring to front on computer");
    expect(labels()).not.toContain("Split vertical");
    expect(labels()).not.toContain("Split horizontal");
    expect(labels()).not.toContain("New tab in Herdr");
    await act(async () =>
      useConnectionsStore.getState().patch("computer", (current) => ({
        sessions: current.sessions.map((session) => ({ ...session, shownIn: ["Ghostty"] })),
      })),
    );
    expect(labels()).toEqual(
      expect.arrayContaining(["New tab in Herdr", "Split vertical", "Split horizontal"]),
    );
  } finally {
    await act(async () => root.unmount());
  }
});

it("shows the computer's reason when it refuses a split", async () => {
  io.request.mockResolvedValue({
    ok: false,
    error:
      "This session is not open in a terminal window on your computer, so it cannot be split or extended from the phone.",
  });
  const m = await mount();
  try {
    await act(async () => m.button("Split vertical").props.onPress());
    expect(useConnectionsStore.getState().byComputer.computer?.toast).toBe(
      "This session is not open in a terminal window on your computer, so it cannot be split or extended from the phone.",
    );
    expect(io.push).not.toHaveBeenCalled();
  } finally {
    await m.close();
  }
});

it("keeps all four capability actions and cancel reachable, including horizontal split", async () => {
  useConnectionsStore.getState().patch("computer", (current) => ({
    hello: {
      ...current.hello,
      sessionLaunchTargets: [{ backend: "tmux", host: "ghostty", label: "Ghostty" }],
    } as never,
  }));
  const m = await mount();
  try {
    for (const label of [
      "Bring to front on computer",
      "New window in Ghostty",
      "Split vertical",
      "Split horizontal",
      "Cancel session actions",
    ])
      expect(m.button(label), label).toBeDefined();
    await act(async () => m.button("Split horizontal").props.onPress());
    expect(io.request).toHaveBeenCalledExactlyOnceWith({
      type: "session.create",
      reqId: "req-1",
      in: { kind: "split", sessionId: "tmux:one", direction: "horizontal" },
    });
    expect(io.push).toHaveBeenCalledExactlyOnceWith(`/c/computer/s/${sidToRoute("tmux:two")}`);
  } finally {
    await m.close();
  }
});

it("titles the menu with the project and shows the agent's task beneath it", async () => {
  const texts = (root: Awaited<ReturnType<typeof mount>>["root"]) =>
    root.container
      .queryAll((node) => node.type === "Text")
      .map((node) => node.props.children)
      .filter((value) => typeof value === "string");
  let m = await mount();
  try {
    expect(texts(m.root)).toContain("Work");
  } finally {
    await m.close();
  }
  useConnectionsStore.getState().patch("computer", (current) => ({
    sessions: current.sessions.map((s) => ({
      ...s,
      cwd: "/Users/example/code/shellbell",
      project: "shellbell",
      agent: { kind: "claude", task: "Relay security" },
    })),
  }));
  m = await mount();
  try {
    const shown = texts(m.root);
    expect(shown.slice(0, 2)).toEqual(["shellbell", "Claude · Relay security"]);
    expect(shown).not.toContain("Work");
  } finally {
    await m.close();
  }
});

it("disables remote actions while disconnected", async () => {
  useConnectionsStore.getState().patch("computer", () => ({ status: "offline" }));
  const m = await mount();
  try {
    expect(m.button("Split horizontal").props.disabled).toBe(true);
    expect(m.button("Bring to front on computer").props.accessibilityState.disabled).toBe(true);
    await act(async () => m.button("Cancel session actions").props.onPress());
    expect(io.request).not.toHaveBeenCalled();
  } finally {
    await m.close();
  }
});

it("does not duplicate a pending action and explains uncertain failures", async () => {
  let reject!: (error: Error) => void;
  io.request.mockImplementation(
    () =>
      new Promise((_resolve, fail) => {
        reject = fail;
      }),
  );
  const m = await mount();
  try {
    const press = m.button("Split horizontal").props.onPress;
    await act(async () => {
      press();
      press();
    });
    expect(io.request).toHaveBeenCalledTimes(1);
    await act(async () => reject(new Error("connection lost")));
    expect(useConnectionsStore.getState().byComputer.computer?.toast).toContain(
      "Check the session list before trying again",
    );
  } finally {
    await m.close();
  }
});

it("closes instead of hiding while App Lock covers the app, so it cannot return over another screen", async () => {
  const m = await mount();
  const sheet = () => m.root.container.queryAll((node) => node.type === "Modal");
  try {
    expect(sheet()).toHaveLength(1);
    await act(async () => setScreenHidden(true));
    expect(sheet()).toHaveLength(0);
    await act(async () => setScreenHidden(false));
    expect(sheet()).toHaveLength(0);
  } finally {
    setScreenHidden(false);
    await m.close();
  }
});

it("closes when its session screen loses focus", async () => {
  const m = await mount();
  const sheet = () => m.root.container.queryAll((node) => node.type === "Modal");
  const render = () =>
    act(async () =>
      m.root.render(createElement(SessionMenuButton, { fp: "computer", sessionId: "tmux:one" })),
    );
  try {
    expect(sheet()).toHaveLength(1);
    io.focused = false;
    await render();
    expect(sheet()).toHaveLength(0);
    io.focused = true;
    await render();
    expect(sheet()).toHaveLength(0);
  } finally {
    await m.close();
  }
});

it("does not open a session created after its screen lost focus", async () => {
  useConnectionsStore.getState().patch("computer", (current) => ({
    hello: {
      ...current.hello,
      sessionLaunchTargets: [{ backend: "tmux", host: "ghostty", label: "Ghostty" }],
    } as never,
  }));
  let answer: (ack: { ok: true; sessionId: string }) => void = () => {};
  io.request.mockReset().mockImplementation(
    () =>
      new Promise((resolve) => {
        answer = resolve;
      }),
  );
  const m = await mount();
  const render = () =>
    act(async () =>
      m.root.render(createElement(SessionMenuButton, { fp: "computer", sessionId: "tmux:one" })),
    );
  try {
    await act(async () => {
      void m.button("New window in Ghostty").props.onPress();
    });
    expect(io.request).toHaveBeenCalledOnce();
    // A notification took the person to another session before the computer answered.
    io.focused = false;
    await render();
    await act(async () => answer({ ok: true, sessionId: "tmux:two" }));
    expect(io.push).not.toHaveBeenCalled();
  } finally {
    await m.close();
  }
});

function viewActions(reading = false) {
  return {
    reading,
    onToggleReading: vi.fn(),
    onSearch: vi.fn(),
    onSelectText: vi.fn(),
    mouse: { enabled: true, available: true, onToggle: vi.fn() },
  };
}

it("holds the screen's own view controls, with checked toggles, and runs them after closing", async () => {
  const view = viewActions(true);
  const m = await mount({ view });
  const menu = () => m.root.container.queryAll((node) => node.type === "Modal");
  try {
    expect(m.button("Reading view").props.accessibilityRole).toBe("switch");
    expect(m.button("Reading view").props.accessibilityState).toMatchObject({ checked: true });
    expect(m.button("Terminal mouse").props.accessibilityState).toMatchObject({ checked: true });
    for (const [label, handler] of [
      ["Reading view", view.onToggleReading],
      ["Terminal mouse", view.mouse.onToggle],
      ["Search terminal history", view.onSearch],
      ["Select text", view.onSelectText],
    ] as const) {
      if (!menu().length) await act(async () => m.button("Session actions").props.onPress());
      await act(async () => m.button(label).props.onPress());
      expect(handler, label).toHaveBeenCalledOnce();
      expect(menu(), label).toHaveLength(0);
    }
  } finally {
    await m.close();
  }
});

it("keeps view controls usable offline and omits ones the screen cannot offer", async () => {
  useConnectionsStore.getState().patch("computer", () => ({ status: "offline" }));
  const view = { reading: false, onToggleReading: vi.fn(), onSelectText: vi.fn() };
  const m = await mount({ view });
  try {
    expect(m.button("Reading view").props.accessibilityState).toMatchObject({
      checked: false,
      disabled: false,
    });
    expect(m.button("Select text").props.disabled).toBeFalsy();
    expect(m.button("Search terminal history")).toBeUndefined();
    expect(m.button("Terminal mouse")).toBeUndefined();
    // Remote actions still wait for the computer.
    expect(m.button("Split horizontal").props.disabled).toBe(true);
  } finally {
    await m.close();
  }
});

it("keeps Herdr creation in the focused terminal's host and leaves other engines on the computer screen", async () => {
  useConnectionsStore.getState().patch("computer", (current) => ({
    sessions: current.sessions.map((session) => ({
      ...session,
      id: "herdr:one",
      backend: "herdr",
      shownIn: ["Ghostty"],
    })),
    hello: {
      ...current.hello,
      backends: [
        { name: "herdr", connected: true, capabilities: { createSession: true } },
        { name: "tmux", connected: true, capabilities: { createSession: true } },
      ],
      sessionLaunchTargets: [
        { backend: "herdr", host: "iterm2", label: "iTerm2" },
        { backend: "herdr", host: "ghostty", label: "Ghostty" },
        { backend: "tmux", host: "ghostty", label: "Ghostty" },
      ],
    } as never,
  }));
  const m = await mount({ sessionId: "herdr:one", view: viewActions() });
  try {
    const createLabels = m.root.container
      .queryAll(
        (node) =>
          node.type === "Pressable" &&
          String(node.props.accessibilityLabel ?? "").startsWith("New "),
      )
      .map((node) => node.props.accessibilityLabel);
    expect(createLabels).toEqual(["New tab in Herdr", "New window in Ghostty"]);
    expect(m.button("New session…")).toBeUndefined();
    await act(async () => m.button("New tab in Herdr").props.onPress());
    expect(io.request).toHaveBeenLastCalledWith({
      type: "session.create",
      reqId: "req-1",
      in: { kind: "tab", backend: "herdr", windowId: "1", host: "ghostty" },
    });
    await act(async () => m.button("Session actions").props.onPress());
    await act(async () => m.button("New window in Ghostty").props.onPress());
    expect(io.request).toHaveBeenLastCalledWith({
      type: "session.create",
      reqId: "req-1",
      in: {
        kind: "tab",
        backend: "herdr",
        host: "ghostty",
        explicit: true,
        initialSize: { cols: 54, rows: 40 },
      },
    });
  } finally {
    await m.close();
  }
});

it("waits for the menu to finish closing on iOS before focusing terminal search", async () => {
  io.platform.OS = "ios";
  const view = viewActions();
  const m = await mount({ view });
  const menu = () =>
    m.root.container.queryAll((node) => node.type === "Modal" && node.props.visible);
  try {
    const closing = menu()[0]!;
    await act(async () => m.button("Search terminal history").props.onPress());
    // iOS must finish dismissing the menu before focusing the search input.
    expect(menu()).toHaveLength(0);
    expect(view.onSearch).not.toHaveBeenCalled();
    await act(async () => closing.props.onDismiss());
    expect(view.onSearch).toHaveBeenCalledOnce();
  } finally {
    await m.close();
  }
});

it("still offers view controls before the session list has loaded", async () => {
  useConnectionsStore.getState().patch("computer", () => ({ sessions: [] }));
  const view = viewActions();
  const m = await mount({ view });
  try {
    expect(m.button("Reading view")).toBeDefined();
    expect(m.button("New session…")).toBeUndefined();
    expect(m.button("Bring to front on computer")).toBeUndefined();
  } finally {
    await m.close();
  }
});

it("puts a one-tap Chat or Terminal switch beside the menu, and keeps the menu's choices", async () => {
  const onToggle = vi.fn();
  const conversation = {
    active: true,
    available: true,
    onConversation: vi.fn(),
    onTerminal: vi.fn(),
  };
  const m = await mount({
    view: { ...viewActions(), conversation, modeToggle: { chat: true, onToggle } },
  });
  try {
    const toggle = m.button("Show terminal");
    expect(toggle.props.accessibilityRole).toBe("button");
    expect(toggle.queryAll((node) => node.type === "SymbolView")[0]!.props.name).toEqual({
      ios: "terminal",
      android: "terminal",
    });
    expect(m.button("Show chat")).toBeUndefined();
    // The switch sits left of the three dots, in one row.
    const row = toggle.parent!;
    const order = row.children.map((child) =>
      typeof child === "string" ? child : child.props.accessibilityLabel,
    );
    expect(order).toEqual(["Show terminal", "Session actions"]);
    await act(async () => toggle.props.onPress());
    expect(onToggle).toHaveBeenCalledOnce();
    expect(m.button("Chat")).toBeDefined();
    expect(m.button("Terminal")).toBeDefined();
    expect(m.button("Reading view")).toBeDefined();
  } finally {
    await m.close();
  }
  const terminal = await mount({
    view: { ...viewActions(), modeToggle: { chat: false, onToggle } },
  });
  try {
    expect(terminal.button("Show terminal")).toBeUndefined();
    expect(
      terminal.button("Show chat").queryAll((node) => node.type === "SymbolView")[0]!.props.name,
    ).toEqual({
      ios: "bubble.left.and.bubble.right",
      android: "chat",
    });
  } finally {
    await terminal.close();
  }
});

it("has no switch beside the menu when the screen offers none", async () => {
  const m = await mount({ view: viewActions() });
  try {
    expect(m.button("Show terminal")).toBeUndefined();
    expect(m.button("Show chat")).toBeUndefined();
  } finally {
    await m.close();
  }
});

it("says where a new tab went once the computer lists it", async () => {
  useConnectionsStore.getState().patch("computer", (current) => ({
    sessions: current.sessions.map((session) => ({
      ...session,
      id: "herdr:one",
      backend: "herdr",
      windowId: "herdr:ws1",
      windowLabel: "webBooks",
      shownIn: ["Ghostty"],
    })),
    hello: {
      backends: [{ name: "herdr", connected: true, capabilities: { createSession: true } }],
      sessionLaunchTargets: [{ backend: "herdr", host: "ghostty", label: "Ghostty" }],
    } as never,
  }));
  io.request.mockResolvedValue({ ok: true, sessionId: "herdr:two", opened: "tab" });
  const m = await mount({ sessionId: "herdr:one" });
  try {
    await act(async () => m.button("New tab in Herdr").props.onPress());
    expect(useConnectionsStore.getState().byComputer.computer?.toast).toBeFalsy();
    await act(async () =>
      useConnectionsStore.getState().patch("computer", (current) => ({
        sessions: [...current.sessions, { ...current.sessions[0]!, id: "herdr:two" }],
      })),
    );
    expect(useConnectionsStore.getState().byComputer.computer?.toast).toBe(
      "Opened a tab in Herdr · webBooks",
    );
  } finally {
    await m.close();
  }
});

it("explains in plain words when the session closed before its tab opened", async () => {
  useConnectionsStore.getState().patch("computer", (current) => ({
    sessions: current.sessions.map((session) => ({ ...session, shownIn: ["Ghostty"] })),
    hello: {
      ...current.hello,
      sessionLaunchTargets: [{ backend: "tmux", host: "ghostty", label: "Ghostty" }],
    } as never,
  }));
  io.request.mockResolvedValue({ ok: false, error: "session-gone" });
  const m = await mount();
  try {
    await act(async () => m.button("New tab in tmux").props.onPress());
    expect(useConnectionsStore.getState().byComputer.computer?.toast).toBe(
      "That session has closed on your computer, so the new one couldn’t open beside it.",
    );
  } finally {
    await m.close();
  }
});
