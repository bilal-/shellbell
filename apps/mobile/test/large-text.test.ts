import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "test-renderer";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
const native = vi.hoisted(() => ({ fontScale: 1 }));
vi.mock("react-native", async () => {
  const { createElement } = await import("react");
  const host = (name: string) => (props: object) => createElement(name, props);
  return {
    Platform: { OS: "android" },
    useWindowDimensions: () => ({ width: 320, height: 568, fontScale: native.fontScale }),
    Keyboard: { dismiss: vi.fn() },
    View: host("View"),
    Text: host("Text"),
    Pressable: host("Pressable"),
    ActivityIndicator: host("ActivityIndicator"),
    TextInput: host("TextInput"),
    ScrollView: host("ScrollView"),
    Modal: (props: { visible: boolean }) => (props.visible ? createElement("Modal", props) : null),
  };
});
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
  SafeAreaProvider: ({ children }: { children: unknown }) => children,
}));
vi.mock("expo-glass-effect", () => ({ isGlassEffectAPIAvailable: () => false }));
vi.mock("expo-sqlite/kv-store", () => ({
  default: { setItemSync: vi.fn(), getItemSync: () => null },
}));
vi.mock("expo-clipboard", () => ({ getStringAsync: vi.fn(async () => "") }));
vi.mock("expo-haptics", () => ({
  impactAsync: async () => {},
  ImpactFeedbackStyle: { Light: "light" },
}));
vi.mock("expo-router", () => ({ useFocusEffect: () => {} }));
vi.mock("../src/net/manager", () => ({ connectionManager: { get: () => undefined } }));

const { InputBar } = await import("../src/input/InputBar");
const { ChatUnavailableBanner } = await import("../src/conversation/ChatPlaceholders");
const { SessionDetailsSheet } = await import("../src/ui/SessionDetailsSheet");
const { SessionRow } = await import("../src/ui/SessionRow");
const { useConnectionsStore } = await import("../src/store/connections");

async function show(element: ReactElement): Promise<Root> {
  const root = createRoot();
  await act(async () => root.render(element));
  return root;
}
const flat = (style: unknown) => Object.assign({}, ...[style].flat(9)) as Record<string, number>;
type Node = Root["container"];
const words = (node: Node): string =>
  node.children.map((c) => (typeof c === "string" ? c : words(c as Node))).join("");

const session = {
  id: "tmux:a",
  backend: "tmux",
  state: "running",
  title: "orbit",
  cwd: "/Users/me/orbit",
} as never;

beforeEach(() => {
  native.fontScale = 1;
  useConnectionsStore.setState({ byComputer: {} });
  useConnectionsStore.getState().patch("f", () => ({ status: "online" }));
});

describe("the system's largest text", () => {
  it.each([1, 1.5, 2])("leaves the message field room for its line at %sx", async (fontScale) => {
    native.fontScale = fontScale;
    const root = await show(
      createElement(InputBar, {
        fp: "f",
        sessionId: "tmux:a",
        accent: "#0f0",
        showChips: false,
        availableHeight: 92,
      }),
    );
    const field = root.container.queryAll((n) => n.type === "TextInput")[0]!;
    const style = flat(field.props.style);
    const room = style.height! - 2 * style.paddingVertical!;
    expect(room).toBeGreaterThanOrEqual(style.fontSize! * fontScale * 1.2);
    if (fontScale === 1) expect(style.height).toBe(40);
    await act(async () => root.unmount());
  });

  it("puts a session's state under its title, which keeps the row's width", async () => {
    const row = () =>
      createElement(SessionRow, {
        session,
        backend: "tmux",
        accent: "#fff",
        unread: false,
        onPress: () => {},
        status: { label: "waiting for you · 5m", tone: "alert" as const },
        place: "work",
      });
    /** The words that share the row's own line with its title. */
    const beside = (root: Root) =>
      (root.container.queryAll((n) => n.type === "Pressable")[0]!.children as Node[])
        .map(words)
        .filter((text) => text && !text.includes("orbit"));
    let root = await show(row());
    expect(beside(root)).toEqual(["work", "waiting for you · 5m"]);
    await act(async () => root.unmount());
    native.fontScale = 2;
    root = await show(row());
    expect(beside(root)).toEqual([]);
    expect(words(root.container)).toContain("waiting for you · 5m");
    expect(words(root.container)).toContain("work");
    await act(async () => root.unmount());
  });

  it("scrolls a session's details, with its whole title and Done always in reach", async () => {
    const root = await show(createElement(SessionDetailsSheet, { session, onClose: () => {} }));
    const scroll = root.container.queryAll((n) => n.type === "ScrollView")[0]!;
    expect(words(scroll)).toContain("orbit");
    expect(words(scroll)).not.toContain("Done");
    expect(scroll.queryAll((n) => n.props.numberOfLines !== undefined)).toHaveLength(0);
    expect(words(root.container)).toContain("Done");
    await act(async () => root.unmount());
  });

  it("never cuts short why Chat is unavailable", async () => {
    const root = await show(
      createElement(ChatUnavailableBanner, {
        text: "Full history is off on your computer.",
        onShowTerminal: () => {},
      }),
    );
    const strip = root.container.queryAll((n) => n.props.testID === "chat-unavailable")[0]!;
    expect(strip.props.style).toMatchObject({ flexWrap: "wrap" });
    expect(strip.queryAll((n) => n.props.numberOfLines !== undefined)).toHaveLength(0);
    await act(async () => root.unmount());
  });
});
