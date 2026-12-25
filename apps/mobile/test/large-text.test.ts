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
const { SessionDetailsSheet, SessionFilterRow } = await import("../src/ui/SessionDetailsSheet");
const { SessionRow } = await import("../src/ui/SessionRow");
const { AgentMark } = await import("../src/agents/AgentMark");
const { conversationType } = await import("../src/conversation/conversation-type");
const { ViewSwitch } = await import("../src/sessions/ViewSwitch");
const { SessionHeaderTitle } = await import("../src/ui/SessionHeaderTitle");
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

  it.each([1, 2])("draws an agent's mark inside its box at %sx", async (fontScale) => {
    native.fontScale = fontScale;
    const root = await show(createElement(AgentMark, { kind: "cursor" }));
    const box = flat(root.container.queryAll((n) => n.type === "View")[0]!.props.style);
    const text = flat(root.container.queryAll((n) => n.type === "Text")[0]!.props.style);
    expect(box.height).toBeGreaterThanOrEqual(text.lineHeight! * fontScale);
    await act(async () => root.unmount());
  });

  it("keeps a tab's word whole and its count inside the badge", async () => {
    native.fontScale = 2;
    const root = await show(
      createElement(ViewSwitch, { view: "agents", waiting: 1, hasApps: false, onChange: () => {} }),
    );
    const label = root.container.queryAll((n) => n.type === "Text" && words(n) === "Terminals")[0]!;
    expect(label.props).toMatchObject({ numberOfLines: 1, adjustsFontSizeToFit: true });
    const count = root.container.queryAll((n) => n.type === "Text" && words(n) === "1")[0]!;
    const badge = flat((count.parent as Node).props.style);
    expect(badge.height).toBeGreaterThanOrEqual(flat(count.props.style).fontSize! * 2 * 1.2);
    await act(async () => root.unmount());
  });

  it("fits the session's title and status in a bar that can't grow", async () => {
    native.fontScale = 2;
    const root = await show(
      createElement(SessionHeaderTitle, { fp: "f", title: "orbit", subtitle: "Chat" }),
    );
    const height = root.container
      .queryAll((n) => n.type === "Text" && ["orbit", "Chat"].includes(words(n)))
      .map(
        (n) =>
          flat(n.props.style).lineHeight! * Math.min(2, Number(n.props.maxFontSizeMultiplier ?? 9)),
      )
      .reduce((a, b) => a + b, 0);
    expect(height).toBeLessThanOrEqual(44);
    await act(async () => root.unmount());
  });

  it("gives a chat's markers a column as wide as they are drawn", () => {
    const usual = conversationType(14);
    const large = conversationType(14, 2);
    expect(large.gutter).toBeGreaterThanOrEqual(14 * 0.6 * 2 * 2);
    expect(large.drawnLine).toBe(usual.lineHeight * 2);
    expect(large.text).toEqual(usual.text);
  });
});

it("gives each filter chip a 44-point touch area that no other chip overlaps", async () => {
  const root = await show(
    createElement(SessionFilterRow, {
      options: [{ kind: "agent", value: "sh", label: "sh" }],
      filter: null,
      onChange: () => {},
    }),
  );
  const row = flat(
    root.container.queryAll((n) => n.props.testID === "session-filter")[0]!.props.style,
  );
  const chips = root.container.queryAll((n) => n.type === "Pressable");
  expect(chips).toHaveLength(2);
  for (const chip of chips) {
    const style = flat(chip.props.style);
    const slop = (chip.props.hitSlop ?? { top: 0, bottom: 0 }) as { top: number; bottom: number };
    expect(style.minWidth).toBeGreaterThanOrEqual(44);
    expect(style.minHeight! + slop.top + slop.bottom).toBeGreaterThanOrEqual(44);
    expect(row.rowGap).toBeGreaterThanOrEqual(slop.top + slop.bottom);
    expect(row.paddingVertical).toBeGreaterThanOrEqual(slop.bottom);
  }
  await act(async () => root.unmount());
});
