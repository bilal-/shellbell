import { act, createElement } from "react";
import { createRoot } from "test-renderer";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { setScreenHidden } from "../src/security/screen-hidden";
import { useConnectionsStore } from "../src/store/connections";
import { NewSessionSheet } from "../src/ui/NewSessionSheet";

const native = vi.hoisted(() => ({
  keyboard: false,
  width: 390,
  height: 844,
  fontScale: 1,
  size: { cols: 54, rows: 40 },
  listeners: new Map<string, (event: { endCoordinates: { height: number } }) => void>(),
}));
vi.mock("../src/terminal/new-session-size", () => ({ newSessionSize: () => native.size }));
vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
const connection = vi.hoisted(() => ({
  online: true,
  request: vi.fn(),
  newReqId: () => "request-1",
}));
vi.mock("../src/net/manager", () => ({ connectionManager: { get: () => connection } }));
const screen = vi.hoisted(() => ({ focused: true }));
vi.mock("expo-router", async () => {
  const { useEffect } = await import("react");
  return {
    useFocusEffect: (effect: () => undefined | (() => void)) => {
      const focused = screen.focused;
      useEffect(() => (focused ? effect() : undefined), [focused, effect]);
    },
  };
});
vi.mock("expo-sqlite/kv-store", () => ({
  default: { getItemSync: () => null, setItemSync() {} },
}));
vi.mock("react-native", () => ({
  Platform: { OS: "android" },
  ActivityIndicator: "ActivityIndicator",
  Modal: "Modal",
  Keyboard: {
    isVisible: () => native.keyboard,
    dismiss: vi.fn(),
    addListener: (name: string, fn: (event: { endCoordinates: { height: number } }) => void) => {
      native.listeners.set(name, fn);
      return { remove: () => native.listeners.delete(name) };
    },
  },
  useWindowDimensions: () => ({
    width: native.width,
    height: native.height,
    fontScale: native.fontScale,
  }),
  TextInput: "TextInput",
  Pressable: "Pressable",
  ScrollView: "ScrollView",
  Text: "Text",
  View: "View",
  StyleSheet: { create: (styles: object) => styles, absoluteFill: {} },
}));
vi.mock("react-native-keyboard-controller", () => ({
  KeyboardAvoidingView: "KeyboardAvoidingView",
}));
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 24, bottom: 34 }),
}));

const keyboard = (height: number) => ({ endCoordinates: { height } });

function advertise(names: string[]) {
  useConnectionsStore.getState().patch("computer", () => ({
    status: "online",
    hello: {
      backends: names.map((name) => ({ name, capabilities: { createSession: true } })),
    } as never,
  }));
}

async function mount() {
  const root = createRoot();
  const onClose = vi.fn();
  const onCreated = vi.fn();
  await act(async () =>
    root.render(
      createElement(NewSessionSheet, { fp: "computer", visible: true, onClose, onCreated }),
    ),
  );
  const button = (label: string) =>
    root.container.queryAll(
      (node) => node.type === "Pressable" && node.props.accessibilityLabel === label,
    )[0]!;
  const text = () =>
    root.container
      .queryAll((node) => node.type === "Text")
      .flatMap((node) => node.props.children)
      .join(" ");
  const choose = async (label: string) => act(async () => button(label).props.onPress());
  return {
    root,
    button,
    text,
    choose,
    onClose,
    onCreated,
    unmount: () => act(async () => root.unmount()),
  };
}

function advertiseTargets(targets: { backend: string; host: string; label: string }[]) {
  useConnectionsStore.getState().patch("computer", (current) => ({
    hello: { ...current.hello, sessionLaunchTargets: targets } as never,
  }));
}

describe("new session picker", () => {
  beforeEach(() => {
    native.keyboard = false;
    native.width = 390;
    native.height = 844;
    native.fontScale = 1;
    native.size = { cols: 54, rows: 40 };
    screen.focused = true;
    useConnectionsStore.setState({ byComputer: {} });
    connection.online = true;
    connection.request.mockReset();
  });

  it("creates only one session when a button is pressed twice before rendering", async () => {
    advertise(["iterm2"]);
    let finish!: (value: { ok: boolean; sessionId: string }) => void;
    connection.request.mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const m = await mount();
    try {
      await m.choose("iTerm2");
      const press = m.button("Create tab").props.onPress;
      await act(async () => {
        press();
        press();
      });
      expect(connection.request).toHaveBeenCalledTimes(1);
    } finally {
      await act(async () => {
        finish({ ok: true, sessionId: "iterm2:new" });
      });
      await m.unmount();
    }
  });

  it("does not open a session created after its screen lost focus", async () => {
    advertise(["iterm2"]);
    let finish!: (value: { ok: boolean; sessionId: string }) => void;
    connection.request.mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const m = await mount();
    try {
      await m.choose("iTerm2");
      await act(async () => {
        m.button("Create tab").props.onPress();
      });
      // A notification opened another session before the computer answered.
      screen.focused = false;
      await act(async () =>
        m.root.render(
          createElement(NewSessionSheet, {
            fp: "computer",
            visible: false,
            onClose: m.onClose,
            onCreated: m.onCreated,
          }),
        ),
      );
      await act(async () => {
        finish({ ok: true, sessionId: "iterm2:new" });
      });
      expect(m.onCreated).not.toHaveBeenCalled();
    } finally {
      await m.unmount();
    }
  });

  it("shows an advertised adapter without a desktop launch target as unavailable", async () => {
    advertise([]);
    useConnectionsStore.getState().patch("computer", (current) => ({
      hello: {
        ...current.hello,
        backendCatalog: [
          {
            name: "example",
            label: "Example Terminal",
            connected: false,
            launchable: true,
            capabilities: { createSession: true },
          },
        ],
      } as never,
    }));
    const m = await mount();
    try {
      expect(m.button("Start Example Terminal")).toBeUndefined();
      expect(m.button("Example Terminal").props.disabled).toBe(true);
    } finally {
      await m.unmount();
    }
  });

  it("sends the selected engine and terminal app when no sessions are open", async () => {
    advertise([]);
    useConnectionsStore.getState().patch("computer", (current) => ({
      hello: { ...current.hello, launchableBackends: ["tmux", "herdr"] } as never,
    }));
    advertiseTargets([
      { backend: "tmux", host: "ghostty", label: "Ghostty" },
      { backend: "herdr", host: "iterm2", label: "iTerm2" },
    ]);
    connection.request.mockResolvedValue({ ok: true, sessionId: "tmux:%1" });
    const m = await mount();
    try {
      expect(m.button("Herdr").props.disabled).toBe(false);
      await m.choose("tmux");
      await act(async () => m.button("Create tab").props.onPress());
      expect(connection.request).toHaveBeenCalledWith({
        type: "session.create",
        reqId: "request-1",
        // The preselected app and size aren't the owner's choice: a tab next to the focused one.
        in: { kind: "tab", backend: "tmux", host: "ghostty", near: "focused" },
      });
      expect(m.onCreated).toHaveBeenCalledWith("tmux:%1");
    } finally {
      await m.unmount();
    }
  });

  it("lists each engine once, then shows its desktop launch choices", async () => {
    advertise(["iterm2", "tmux", "herdr"]);
    advertiseTargets([
      { backend: "herdr", host: "ghostty", label: "Ghostty" },
      { backend: "tmux", host: "ghostty", label: "Ghostty" },
      { backend: "herdr", host: "iterm2", label: "iTerm2" },
      { backend: "tmux", host: "iterm2", label: "iTerm2" },
    ]);
    connection.request.mockResolvedValue({ ok: true, sessionId: "herdr:new-tab" });
    const m = await mount();
    try {
      // Session options are the buttons that carry a detail line as their hint.
      const labels = m.root.container
        .queryAll((node) => node.type === "Pressable" && node.props.accessibilityHint)
        .map((node) => node.props.accessibilityLabel);
      expect(labels).toEqual(["iTerm2", "tmux", "Herdr"]);
      for (const label of ["New tmux window", "Start tmux session", "New Herdr tab"])
        expect(m.button(label)).toBeUndefined();
      expect(connection.request).not.toHaveBeenCalled();
      await m.choose("Herdr");
      expect(m.button("iTerm2").props.accessibilityState.selected).toBe(true);
      expect(m.button("Ghostty")).toBeDefined();
      await act(async () => m.button("Create tab").props.onPress());
      expect(connection.request).toHaveBeenCalledWith({
        type: "session.create",
        reqId: "request-1",
        in: { kind: "tab", backend: "herdr", host: "iterm2", near: "focused" },
      });
      expect(m.onCreated).toHaveBeenCalledWith("herdr:new-tab");
      expect(m.onClose).toHaveBeenCalledOnce();
    } finally {
      await m.unmount();
    }
  });

  it("explains when the computer cannot open any new session in a terminal window", async () => {
    advertise(["tmux", "future-backend"]);
    const m = await mount();
    try {
      expect(m.button("iTerm2").props.disabled).toBe(true);
      expect(m.button("New tmux window")).toBeUndefined();
      expect(m.text()).toContain(
        "Open iTerm2 on your Mac, then turn on Settings → General → Magic → Enable Python API.",
      );
      expect(m.text()).toContain(
        "No terminal app on your computer can show a new session yet. Install iTerm2 or Ghostty there, or update Shellbell on your computer.",
      );
      expect(m.text()).not.toContain("future-backend");
    } finally {
      await m.unmount();
    }
  });

  it("doesn't ask a Linux computer to choose among terminals it can't open", async () => {
    useConnectionsStore.getState().patch("computer", () => ({
      status: "online",
      hello: {
        backends: [],
        terminalSetup: [{ name: "tmux", connected: false, issue: "not-installed" }],
      } as never,
    }));
    const m = await mount();
    try {
      expect(m.button("iTerm2")).toBeUndefined();
      expect(m.text()).not.toContain("Choose a terminal");
      expect(m.text()).toContain("New sessions can't be opened from your phone on a Linux");
    } finally {
      await m.unmount();
    }
  });

  it("asks a Mac with no usable terminal to install one, instead of an update", async () => {
    useConnectionsStore.getState().patch("computer", () => ({
      status: "online",
      hello: {
        backends: [],
        terminalSetup: ["iterm2", "tmux", "herdr"].map((name) => ({
          name,
          connected: false,
          issue: "not-installed",
        })),
      } as never,
    }));
    const m = await mount();
    try {
      expect(m.text()).toContain(
        "To open new sessions from your phone, install iTerm2 on your Mac, or tmux or Herdr with Ghostty. iTerm2 is the easiest.",
      );
      expect(m.text()).not.toContain("update Shellbell");
    } finally {
      await m.unmount();
    }
  });

  it("blocks creation while the connection is paused", async () => {
    advertise(["iterm2"]);
    const m = await mount();
    try {
      await m.choose("iTerm2");
      expect(m.button("Create tab").props.disabled).toBe(false);
      expect(m.text()).not.toContain("No terminal app");
      await act(async () =>
        useConnectionsStore.getState().patch("computer", () => ({ status: "waiting-direct" })),
      );
      expect(m.button("Create tab").props.disabled).toBe(true);
      expect(m.text()).toContain("Reconnect to your computer");
      connection.online = false;
      await act(async () => m.button("Create tab").props.onPress());
      expect(connection.request).not.toHaveBeenCalled();
      expect(m.onCreated).not.toHaveBeenCalled();
    } finally {
      await m.unmount();
    }
  });

  it("stays open and explains a connection drop while the computer has not answered", async () => {
    const { DeliveryUnknownError } = await import("../src/net/connection");
    advertise(["iterm2"]);
    let drop!: (error: Error) => void;
    connection.request.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          drop = reject;
        }),
    );
    const m = await mount();
    try {
      await m.choose("iTerm2");
      await act(async () => {
        m.button("Create tab").props.onPress();
      });
      expect(m.button("Create tab").props.disabled).toBe(true);
      await act(async () => {
        useConnectionsStore.getState().patch("computer", () => ({ status: "offline" }));
        drop(new DeliveryUnknownError());
      });
      expect(m.onClose).not.toHaveBeenCalled();
      expect(m.onCreated).not.toHaveBeenCalled();
      expect(m.text()).toContain(
        "Connection dropped before the computer answered. Check your computer, then try again.",
      );
      // No automatic retry: a second request could create a second session.
      expect(connection.request).toHaveBeenCalledOnce();
      await act(async () =>
        useConnectionsStore.getState().patch("computer", () => ({ status: "online" })),
      );
      expect(m.button("Create tab").props.disabled).toBe(false);
      expect(m.text()).toContain("Connection dropped before the computer answered.");
      expect(connection.request).toHaveBeenCalledOnce();
    } finally {
      await m.unmount();
    }
  });

  it("shows failed acknowledgements and allows retry without navigating to an uncreated session", async () => {
    advertise(["iterm2"]);
    connection.request
      .mockResolvedValueOnce({ ok: false, error: "backend-unavailable" })
      .mockResolvedValueOnce({ ok: true, sessionId: "iterm2:new" });
    const m = await mount();
    try {
      await m.choose("iTerm2");
      await act(async () => m.button("Create tab").props.onPress());
      // Names the app that was asked, and nothing a newcomer has no setting for.
      expect(m.text()).toContain(
        "Could not open a new iTerm2 session. Check that iTerm2 is open on your computer, then try again.",
      );
      expect(m.text()).not.toContain("API");
      expect(m.onCreated).not.toHaveBeenCalled();
      expect(m.onClose).not.toHaveBeenCalled();
      await act(async () => m.button("Create tab").props.onPress());
      expect(m.onCreated).toHaveBeenCalledWith("iterm2:new");
    } finally {
      await m.unmount();
    }
  });

  it("shows the computer's reason when it refuses to create a session", async () => {
    advertise(["tmux"]);
    advertiseTargets([{ backend: "tmux", host: "ghostty", label: "Ghostty" }]);
    connection.request.mockResolvedValue({
      ok: false,
      error: "The terminal window could not open on your computer, so the new session was closed.",
    });
    const m = await mount();
    try {
      await m.choose("tmux");
      await act(async () => m.button("Create tab").props.onPress());
      expect(m.text()).toContain(
        "The terminal window could not open on your computer, so the new session was closed.",
      );
      expect(m.text()).not.toContain("Could not open a new");
      expect(m.onCreated).not.toHaveBeenCalled();
    } finally {
      await m.unmount();
    }
  });
  it("closes instead of hiding while App Lock covers the app", async () => {
    advertise(["tmux"]);
    const m = await mount();
    try {
      expect(m.onClose).not.toHaveBeenCalled();
      await act(async () => setScreenHidden(true));
      expect(m.root.container.queryAll((node) => node.type === "Modal")[0]!.props.visible).toBe(
        false,
      );
      expect(m.onClose).toHaveBeenCalledTimes(1);
    } finally {
      setScreenHidden(false);
      await m.unmount();
    }
  });

  it("opens a window when the owner picks the app, and sends a custom grid only on Create window", async () => {
    advertise(["herdr"]);
    advertiseTargets([
      { backend: "herdr", host: "iterm2", label: "iTerm2" },
      { backend: "herdr", host: "ghostty", label: "Ghostty" },
    ]);
    connection.request.mockResolvedValue({ ok: true, sessionId: "herdr:new" });
    const m = await mount();
    try {
      await m.choose("Herdr");
      await m.choose("Ghostty");
      await m.choose("Custom");
      const field = (label: string) =>
        m.root.container.queryAll(
          (node) => node.type === "TextInput" && node.props.accessibilityLabel === label,
        )[0]!;
      await act(async () => {
        field("Window columns").props.onChangeText("62");
        field("Window rows").props.onChangeText("48");
      });
      expect(connection.request).not.toHaveBeenCalled();
      await m.choose("Create window");
      expect(connection.request).toHaveBeenCalledWith({
        type: "session.create",
        reqId: "request-1",
        in: {
          kind: "tab",
          backend: "herdr",
          host: "ghostty",
          explicit: true,
          initialSize: { cols: 62, rows: 48 },
        },
      });
    } finally {
      await m.unmount();
    }
  });

  it("rejects invalid dimensions without sending a partial or clamped request", async () => {
    advertise(["iterm2"]);
    const m = await mount();
    try {
      await m.choose("iTerm2");
      await m.choose("Custom");
      const input = m.root.container.queryAll(
        (node) => node.type === "TextInput" && node.props.accessibilityLabel === "Window columns",
      )[0]!;
      for (const value of ["", "39", "241", "5.4", "1e2"]) {
        await act(async () => input.props.onChangeText(value));
        expect(m.button("Create window").props.disabled).toBe(true);
        await m.choose("Create window");
        expect(connection.request).not.toHaveBeenCalled();
      }
    } finally {
      await m.unmount();
    }
  });

  it("opens a tab at Computer default, a window for a picked size, and resets when reopened", async () => {
    advertise(["iterm2"]);
    connection.request.mockResolvedValue({ ok: true, sessionId: "iterm2:new" });
    const m = await mount();
    try {
      await m.choose("iTerm2");
      expect(m.button("Computer default").props.accessibilityState.selected).toBe(true);
      await m.choose("Create tab");
      expect(connection.request.mock.calls[0]![0].in).toEqual({
        kind: "tab",
        backend: "iterm2",
        near: "focused",
      });
      for (const visible of [false, true])
        await act(async () =>
          m.root.render(
            createElement(NewSessionSheet, {
              fp: "computer",
              visible,
              onClose: m.onClose,
              onCreated: m.onCreated,
            }),
          ),
        );
      expect(m.button("Herdr")).toBeUndefined();
      await m.choose("iTerm2");
      expect(m.button("Computer default").props.accessibilityState.selected).toBe(true);
      await m.choose("Fit phone");
      await m.choose("Create window");
      expect(connection.request.mock.calls[1]![0].in).toEqual({
        kind: "tab",
        backend: "iterm2",
        explicit: true,
        initialSize: { cols: 54, rows: 40 },
      });
    } finally {
      await m.unmount();
    }
  });

  it("does not silently switch hosts when the selected launch target disappears", async () => {
    advertise(["tmux"]);
    advertiseTargets([
      { backend: "tmux", host: "iterm2", label: "iTerm2" },
      { backend: "tmux", host: "ghostty", label: "Ghostty" },
    ]);
    const m = await mount();
    try {
      await m.choose("tmux");
      await m.choose("Ghostty");
      await act(async () =>
        advertiseTargets([{ backend: "tmux", host: "iterm2", label: "iTerm2" }]),
      );
      expect(m.button("Create window").props.disabled).toBe(true);
      await m.choose("Create window");
      expect(connection.request).not.toHaveBeenCalled();
      await m.choose("iTerm2");
      expect(m.button("Create window").props.disabled).toBe(false);
    } finally {
      await m.unmount();
    }
  });

  it("scrolls its buttons away when the keyboard leaves no room for the size fields", async () => {
    advertise(["iterm2"]);
    native.width = 1280;
    native.height = 800;
    const m = await mount();
    const inScroll = () =>
      m.root.container
        .queryAll((n) => n.type === "ScrollView")
        .some((n) => n.queryAll((c) => c.props.accessibilityLabel === "Create window").length > 0);
    try {
      await m.choose("iTerm2");
      await m.choose("Custom");
      expect(inScroll()).toBe(false);
      await act(async () => native.listeners.get("keyboardDidShow")?.(keyboard(376)));
      expect(inScroll()).toBe(true);
      await act(async () => native.listeners.get("keyboardDidHide")?.(keyboard(0)));
      expect(inScroll()).toBe(false);
    } finally {
      await m.unmount();
    }
  });

  it("refreshes Fit phone after rotating with the custom keyboard open", async () => {
    advertise(["iterm2"]);
    connection.request.mockResolvedValue({ ok: true, sessionId: "iterm2:new" });
    const m = await mount();
    try {
      await m.choose("iTerm2");
      await m.choose("Custom");
      await act(async () => {
        native.keyboard = true;
        native.listeners.get("keyboardDidShow")?.(keyboard(300));
      });
      native.width = 844;
      native.height = 390;
      native.size = { cols: 110, rows: 24 };
      await act(async () =>
        m.root.render(
          createElement(NewSessionSheet, {
            fp: "computer",
            visible: true,
            onClose: m.onClose,
            onCreated: m.onCreated,
          }),
        ),
      );
      await m.choose("Fit phone");
      expect(m.button("Create window").props.disabled).toBe(true);
      await act(async () => {
        native.keyboard = false;
        native.listeners.get("keyboardDidHide")?.(keyboard(0));
      });
      await m.choose("Create window");
      expect(connection.request.mock.calls[0]![0].in.initialSize).toEqual({ cols: 110, rows: 24 });
      expect(m.text()).toContain("Closest supported fit");
    } finally {
      await m.unmount();
    }
  });

  it("does not close or navigate a reopened sheet when an older request completes", async () => {
    advertise(["iterm2"]);
    let finish!: (ack: { ok: boolean; sessionId: string }) => void;
    connection.request.mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const m = await mount();
    try {
      await m.choose("iTerm2");
      await m.choose("Create tab");
      for (const visible of [false, true])
        await act(async () =>
          m.root.render(
            createElement(NewSessionSheet, {
              fp: "computer",
              visible,
              onClose: m.onClose,
              onCreated: m.onCreated,
            }),
          ),
        );
      await act(async () => finish({ ok: true, sessionId: "iterm2:new" }));
      expect(m.onClose).not.toHaveBeenCalled();
      expect(m.onCreated).not.toHaveBeenCalled();
      expect(m.button("iTerm2").props.disabled).toBe(false);
      expect(connection.request).toHaveBeenCalledOnce();
    } finally {
      await m.unmount();
    }
  });

  it.each(["backdrop", "hardware back"])(
    "%s dismisses the number keyboard before leaving the selected engine",
    async (action) => {
      const { Keyboard } = await import("react-native");
      advertise(["iterm2"]);
      const m = await mount();
      try {
        await m.choose("iTerm2");
        await m.choose("Custom");
        await act(async () => {
          native.keyboard = true;
          native.listeners.get("keyboardDidShow")?.(keyboard(300));
        });
        vi.mocked(Keyboard.dismiss).mockClear();
        if (action === "backdrop") await m.choose("Dismiss new session");
        else
          await act(async () =>
            m.root.container.queryAll((node) => node.type === "Modal")[0]!.props.onRequestClose(),
          );
        expect(Keyboard.dismiss).toHaveBeenCalledOnce();
        expect(m.onClose).not.toHaveBeenCalled();
        expect(m.button("Done editing window size")).toBeDefined();
        expect(m.button("Create window")).toBeDefined();
      } finally {
        await m.unmount();
      }
    },
  );
});

describe("tab or window", () => {
  beforeEach(() => {
    native.keyboard = false;
    native.size = { cols: 54, rows: 40 };
    screen.focused = true;
    useConnectionsStore.setState({ byComputer: {} });
    connection.online = true;
    connection.request.mockReset();
  });

  it("treats tapping an app as the owner's choice, but not keeping the preselected one", async () => {
    advertise(["herdr"]);
    advertiseTargets([
      { backend: "herdr", host: "ghostty", label: "Ghostty" },
      { backend: "herdr", host: "iterm2", label: "iTerm2" },
    ]);
    connection.request.mockResolvedValue({ ok: true, sessionId: "herdr:new" });
    const m = await mount();
    try {
      await m.choose("Herdr");
      expect(m.text()).toContain("Opens as a tab next to the session you’re using");
      expect(m.button("Create tab")).toBeDefined();
      // Tapping the already-selected app is still a choice.
      await m.choose("Ghostty");
      expect(m.text()).toContain("Opens a new window on your computer.");
      await m.choose("Create window");
      expect(connection.request.mock.calls[0]![0].in).toEqual({
        kind: "tab",
        backend: "herdr",
        host: "ghostty",
        explicit: true,
      });
    } finally {
      await m.unmount();
    }
  });

  it("says where the new session went once the computer lists it", async () => {
    advertise(["herdr"]);
    advertiseTargets([{ backend: "herdr", host: "ghostty", label: "Ghostty" }]);
    const existing = {
      id: "herdr:one",
      backend: "herdr",
      title: "zsh",
      windowId: "herdr:ws1",
      windowLabel: "webBooks",
      cols: 80,
      rows: 24,
      windowNumber: 1,
      tabId: "t",
      tabIndex: 0,
      paneIndex: 0,
      isFocusedOnMac: true,
      state: "unknown",
    };
    useConnectionsStore.getState().patch("computer", () => ({ sessions: [existing] as never }));
    connection.request.mockResolvedValue({ ok: true, sessionId: "herdr:two", opened: "tab" });
    const m = await mount();
    try {
      await m.choose("Herdr");
      await m.choose("Create tab");
      await act(async () =>
        useConnectionsStore.getState().patch("computer", (current) => ({
          sessions: [...current.sessions, { ...existing, id: "herdr:two" }] as never,
        })),
      );
      expect(useConnectionsStore.getState().byComputer.computer?.toast).toBe(
        "Opened a tab in Herdr · webBooks",
      );
    } finally {
      await m.unmount();
    }
  });
});
