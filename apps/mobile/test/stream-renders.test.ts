import { act, createElement, Profiler, type ReactElement, type ReactNode } from "react";
import { createRoot } from "test-renderer";
import { beforeEach, describe, expect, it, vi } from "vitest";
import Computers from "../app/index";
import { useComputersStore } from "../src/store/computers";
import { useConnectionsStore } from "../src/store/connections";
import { useNetworkStore } from "../src/store/network";
import { ConnectionSheet, SessionHeaderTitle } from "../src/ui/SessionHeaderTitle";
import { SessionMenuButton } from "../src/ui/SessionMenuButton";
import { TransportStatus } from "../src/ui/TransportStatus";

vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
const io = vi.hoisted(() => ({
  push: vi.fn(),
  focused: true,
  platform: { OS: "ios" },
}));
vi.mock("expo-sqlite/kv-store", () => ({
  default: { getItemSync: () => null, setItemSync() {} },
}));
vi.mock("expo-router", async () => {
  const { useEffect } = await import("react");
  return {
    Link: ({ children }: { children?: ReactNode }) => children ?? null,
    useRouter: () => ({ push: io.push }),
    useFocusEffect: (effect: () => undefined | (() => void)) => {
      const focused = io.focused;
      useEffect(() => (focused ? effect() : undefined), [focused, effect]);
    },
  };
});
vi.mock("react-native", () => ({
  AppState: { currentState: "active", addEventListener: () => ({ remove: () => {} }) },
  useWindowDimensions: () => ({ width: 390, height: 844 }),
  ActivityIndicator: "ActivityIndicator",
  Alert: { alert: vi.fn() },
  // Always render the host element so tests can distinguish unmounted modals from visible=false.
  Modal: (props: { visible: boolean; children?: ReactNode }) =>
    createElement("Modal", props, props.children),
  Platform: io.platform,
  Pressable: "Pressable",
  ScrollView: "ScrollView",
  StyleSheet: { create: <T>(styles: T) => styles, absoluteFill: {} },
  Text: "Text",
  View: "View",
}));
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 24, bottom: 34, left: 0, right: 0 }),
}));
vi.mock("@shopify/flash-list", () => ({
  FlashList: ({
    data,
    renderItem,
  }: {
    data: unknown[];
    renderItem: (input: { item: unknown; index: number }) => ReactNode;
  }) =>
    createElement(
      "FlashList",
      null,
      ...data.map((item, index) =>
        createElement("FlashListCell", { key: index }, renderItem({ item, index })),
      ),
    ),
}));
vi.mock("../src/net/manager", () => ({
  connectionManager: { get: () => undefined },
}));
vi.mock("../src/terminal/new-session-size", () => ({
  newSessionSize: () => ({ cols: 54, rows: 40 }),
}));

beforeEach(() => {
  io.focused = true;
  io.platform.OS = "ios";
  io.push.mockReset();
  useNetworkStore.getState().update({
    type: "WIFI",
    internet: "online",
    disconnected: false,
  });
  useComputersStore.setState({
    hydrated: true,
    computers: [
      {
        fp: "computer",
        name: "MacBook",
        accent: "emerald",
        relayUrl: "wss://relay.example",
        pairedAt: "2026-01-01T00:00:00Z",
        lastSeenAt: null,
        pushEnabled: true,
      },
      {
        fp: "other",
        name: "Studio",
        accent: "sky",
        relayUrl: "wss://relay.example",
        pairedAt: "2026-01-01T00:00:00Z",
        lastSeenAt: null,
        pushEnabled: true,
      },
    ],
  });
  useConnectionsStore.setState({ byComputer: {} });
  useConnectionsStore.getState().patch("computer", () => ({
    status: "online",
    transport: {
      route: "direct",
      ready: true,
      phase: "direct",
      retryPending: false,
      lastFailure: null,
    } as never,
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

async function patchStreaming(rounds = 50): Promise<void> {
  for (let i = 1; i <= rounds; i++) {
    await act(async () => {
      useConnectionsStore.getState().patch("computer", () => ({
        boundedView: { sessionId: "tmux:one", snapshot: { gen: i } } as never,
      }));
    });
  }
}

async function patchConversation(rounds = 50): Promise<void> {
  for (let i = 1; i <= rounds; i++) {
    await act(async () => {
      useConnectionsStore.getState().patch("computer", () => ({
        conversationView: {
          sessionId: "tmux:one",
          subscriptionId: "sub-1",
          snapshot: { entries: [{ id: `e-${i}`, kind: "assistant", text: `chunk ${i}` }] },
        } as never,
      }));
    });
  }
}

async function countStreamingRenders(element: ReactElement): Promise<{
  bounded: number;
  conversation: number;
}> {
  const root = createRoot();
  let renders = 0;
  try {
    await act(async () =>
      root.render(createElement(Profiler, { id: "subject", onRender: () => renders++ }, element)),
    );
    const afterMount = renders;
    await patchStreaming(50);
    const afterBounded = renders;
    await patchConversation(50);
    const afterConversation = renders;
    return {
      bounded: afterBounded - afterMount,
      conversation: afterConversation - afterBounded,
    };
  } finally {
    await act(async () => root.unmount());
  }
}

describe("streaming patches do not re-render unrelated connection chrome", () => {
  it.each([
    ["Computers", () => createElement(Computers)],
    [
      "SessionHeaderTitle",
      () =>
        createElement(SessionHeaderTitle, {
          fp: "computer",
          title: "shellbell",
          subtitle: "Claude · working",
        }),
    ],
    [
      "ConnectionSheet",
      () =>
        createElement(ConnectionSheet, {
          fp: "computer",
          visible: true,
          onClose: () => {},
        }),
    ],
    [
      "SessionMenuButton",
      () =>
        createElement(SessionMenuButton, {
          fp: "computer",
          sessionId: "tmux:one",
          view: {
            reading: false,
            onToggleReading: () => {},
            onSearch: () => {},
          },
        }),
    ],
    ["TransportStatus", () => createElement(TransportStatus, { fp: "computer" })],
    [
      "TransportStatus (pausedOnly)",
      () => createElement(TransportStatus, { fp: "computer", pausedOnly: true }),
    ],
  ] as const)(
    "%s renders 0 times across 50 boundedView and 50 conversationView patches",
    async (_name, build) => {
      expect(await countStreamingRenders(build())).toEqual({ bounded: 0, conversation: 0 });
    },
  );

  it("defers mounting closed sheets and still skips streaming renders after closing", async () => {
    const onSearch = vi.fn();
    const root = createRoot();
    let renders = 0;
    const render = () =>
      createElement(
        Profiler,
        { id: "header", onRender: () => renders++ },
        createElement(
          "View",
          null,
          createElement(SessionHeaderTitle, {
            fp: "computer",
            title: "shellbell",
            subtitle: "Claude · working",
          }),
          createElement(SessionMenuButton, {
            fp: "computer",
            sessionId: "tmux:one",
            view: { reading: false, onToggleReading: () => {}, onSearch },
          }),
        ),
      );
    try {
      await act(async () => root.render(render()));
      // Neither ConnectionSheet nor SessionMenuSheet mounts a Modal before being opened.
      expect(root.container.queryAll((node) => node.type === "Modal")).toHaveLength(0);

      // Open and close ConnectionSheet.
      const titleButton = root.container.queryAll(
        (node) =>
          node.type === "Pressable" &&
          String(node.props.accessibilityLabel ?? "").startsWith("shellbell,"),
      )[0]!;
      await act(async () => titleButton.props.onPress());
      expect(
        root.container.queryAll((node) => node.type === "Modal" && node.props.visible === true),
      ).toHaveLength(1);
      const closeConn = root.container.queryAll(
        (node) =>
          node.type === "Pressable" && node.props.accessibilityLabel === "Close connection details",
      )[0]!;
      await act(async () => closeConn.props.onPress());

      // Open SessionMenuButton and trigger iOS afterClose modal hand-off.
      const menuButton = root.container.queryAll(
        (node) => node.type === "Pressable" && node.props.accessibilityLabel === "Session actions",
      )[0]!;
      await act(async () => menuButton.props.onPress());
      const openMenuModal = root.container.queryAll(
        (node) => node.type === "Modal" && node.props.visible === true,
      )[0]!;
      const searchItem = root.container.queryAll(
        (node) =>
          node.type === "Pressable" && node.props.accessibilityLabel === "Search terminal history",
      )[0]!;
      await act(async () => searchItem.props.onPress());
      expect(onSearch).not.toHaveBeenCalled();
      // Modal stays mounted with visible=false so iOS fade-out and onDismiss complete.
      expect(
        root.container.queryAll((node) => node.type === "Modal" && node.props.visible === false),
      ).toHaveLength(2);
      await act(async () => openMenuModal.props.onDismiss());
      expect(onSearch).toHaveBeenCalledOnce();

      const before = renders;
      await patchStreaming(50);
      await patchConversation(50);
      expect(renders - before).toBe(0);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("counts no sessions on a computer's card until it has sent its list", async () => {
    const root = createRoot();
    const label = () =>
      root.container.queryAll(
        (node) =>
          node.type === "Pressable" &&
          String(node.props.accessibilityLabel).startsWith("MacBook, "),
      )[0]!.props.accessibilityLabel;
    try {
      useConnectionsStore.getState().patch("computer", () => ({ sessions: [] }));
      await act(async () => root.render(createElement(Computers)));
      expect(label()).toBe("MacBook, Direct");
      await act(async () =>
        useConnectionsStore.getState().patch("computer", () => ({ sessionsListed: true })),
      );
      expect(label()).toBe("MacBook, Direct, 0 sessions");
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("still updates displayed transport and session count changes", async () => {
    const root = createRoot();
    try {
      await act(async () =>
        root.render(
          createElement(
            "View",
            null,
            createElement(Computers),
            createElement(SessionHeaderTitle, { fp: "computer", title: "shellbell" }),
            createElement(TransportStatus, { fp: "computer" }),
          ),
        ),
      );
      expect(
        root.container.queryAll(
          (node) =>
            node.type === "Pressable" &&
            node.props.accessibilityLabel === "MacBook, Direct, 1 session",
        ),
      ).toHaveLength(1);

      await act(async () => {
        useConnectionsStore.getState().patch("computer", (current) => ({
          status: "offline",
          offlineReason: "computer",
          sessions: [...current.sessions, { ...current.sessions[0]!, id: "tmux:two" }],
        }));
      });

      expect(
        root.container.queryAll(
          (node) =>
            node.type === "Pressable" &&
            node.props.accessibilityLabel === "MacBook, computer offline, 2 sessions",
        ),
      ).toHaveLength(1);
      expect(
        root.container.queryAll(
          (node) =>
            node.type === "Pressable" &&
            node.props.accessibilityLabel === "shellbell, connection: Computer offline",
        ),
      ).toHaveLength(1);
      expect(
        root.container.queryAll(
          (node) =>
            node.type === "Pressable" &&
            node.props.accessibilityLabel === "Connection: Computer offline",
        ),
      ).toHaveLength(1);
    } finally {
      await act(async () => root.unmount());
    }
  });
});
