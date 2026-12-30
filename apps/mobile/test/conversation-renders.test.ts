import { act, createElement, Fragment, type Ref, useImperativeHandle } from "react";
import { createRoot } from "test-renderer";
import { describe, expect, it, vi } from "vitest";
import type { MobileConversationSnapshot } from "../src/net/mobile-conversation";

const scrollToOffset = vi.hoisted(() => vi.fn());
const content = vi.hoisted(() => ({ height: 0 }));

vi.mock("react-native", () => ({
  AccessibilityInfo: undefined,
  useWindowDimensions: () => ({ width: 390, height: 844, fontScale: 1 }),
  Alert: { alert: vi.fn() },
  // Renders its rows, like the real list, beneath whatever providers wrap it.
  FlatList: ({
    ref,
    ...props
  }: {
    ref?: Ref<unknown>;
    data: { key: string }[];
    renderItem: (info: { item: unknown; index: number }) => unknown;
  }) => {
    useImperativeHandle(ref, () => ({
      scrollToOffset,
      getNativeScrollRef: () => ({
        getInnerViewRef: () => ({ getBoundingClientRect: () => ({ height: content.height }) }),
      }),
    }));
    return createElement(
      "FlatList",
      props,
      props.data.map((item, index) =>
        createElement(Fragment, { key: item.key }, props.renderItem({ item, index }) as never),
      ),
    );
  },
  Pressable: "Pressable",
  ScrollView: "ScrollView",
  Text: "Text",
  View: "View",
}));
vi.mock("../src/conversation/motion", () => {
  const pass = (name: string) => (props: { children?: import("react").ReactNode }) =>
    createElement(name, props, props.children);
  return {
    BreathingDot: (props: object) => createElement("BreathingDot", props),
    Fade: pass("Fade"),
    RiseIn: pass("RiseIn"),
    Expand: pass("Expand"),
    Resizes: pass("View"),
    CheckIn: pass("CheckIn"),
  };
});
const keyboard = vi.hoisted(() => ({ attached: false }));
vi.mock("../src/input/useHardwareKeyboard", () => ({
  useHardwareKeyboard: () => keyboard.attached,
}));
vi.mock("expo-clipboard", () => ({ setStringAsync: vi.fn(async () => true) }));
vi.mock("expo-linking", () => ({ openURL: vi.fn(async () => true) }));
vi.mock("expo-sqlite/kv-store", () => ({
  default: { getItemSync: () => null, setItemSync() {} },
}));

const counts = vi.hoisted(() => ({ built: 0, scanned: 0, work: 0 }));
vi.mock("../src/conversation/conversation-rows", async (original) => {
  const real = await original<typeof import("../src/conversation/conversation-rows")>();
  return {
    ...real,
    conversationRows: (...args: Parameters<typeof real.conversationRows>) => {
      counts.built++;
      return real.conversationRows(...args);
    },
    runningWork: (...args: Parameters<typeof real.runningWork>) => {
      counts.scanned++;
      return real.runningWork(...args);
    },
  };
});
// A card of several steps asks for the time once each time it renders.
vi.mock("../src/conversation/row-parts", async (original) => {
  const real = await original<typeof import("../src/conversation/row-parts")>();
  return {
    ...real,
    useNow: (active: boolean) => {
      counts.work++;
      return real.useNow(active);
    },
  };
});

const { ConversationView } = await import("../src/conversation/ConversationView");

const id = (n: number) => String(n).padStart(22, "0");
const entries = Object.freeze([
  Object.freeze({ id: id(1), kind: "user", text: "Fix it" }),
  Object.freeze({ id: id(2), kind: "tool-call", text: "Read · a", detail: "args" }),
  Object.freeze({ id: id(3), kind: "tool-call", text: "Read · b", detail: "args" }),
]);
const snapshot = {
  state: "ready",
  entries,
  history: "unloaded",
  historyStatus: "idle",
  canRequestOlder: false,
  caughtUp: true,
  notice: null,
  reason: null,
} as unknown as MobileConversationSnapshot;

async function open(props: object = {}) {
  const root = createRoot();
  const onLoadOlder = vi.fn();
  const render = (more: object = {}) =>
    act(async () =>
      root.render(createElement(ConversationView, { snapshot, onLoadOlder, ...props, ...more })),
    );
  await render();
  const list = () => root.container.queryAll((node) => node.type === "FlatList")[0]!;
  return { root, render, list };
}

describe("work a slow phone is spared", () => {
  it("builds the rows once when a chat opens", async () => {
    counts.built = 0;
    const { root } = await open();
    expect(counts.built).toBe(1);
    await act(async () => root.unmount());
  });

  it("leaves every card alone when the owner scrolls up from the newest rows", async () => {
    const { root, list } = await open();
    counts.work = 0;
    await act(async () =>
      list().props.onScroll({
        nativeEvent: {
          contentOffset: { y: 900 },
          contentSize: { height: 10_000 },
          layoutMeasurement: { height: 800 },
        },
      }),
    );
    // The button to the latest rows came up, so the view itself did render again.
    expect(
      root.container.queryAll((node) => node.props.accessibilityLabel === "Go to latest message"),
    ).toHaveLength(1);
    expect(counts.work).toBe(0);
    await act(async () => root.unmount());
  });

  it("hands the list the same row renderer for a new terminal frame or tray tick", async () => {
    const { root, render, list } = await open({ working: true, liveTail: ["one"] });
    const renderer = list().props.renderItem;
    counts.scanned = 0;
    await render({
      working: true,
      liveTail: ["one", "two"],
      screenRunning: [{ match: "x", title: "x", seconds: 3 }],
    });
    await render({
      working: true,
      liveTail: ["one", "two", "three"],
      screenRunning: [{ match: "x", title: "x", seconds: 4 }],
    });
    expect(list().props.renderItem).toBe(renderer);
    // The list only keeps the renderer's identity for its cells when told to.
    expect(list().props.strictMode).toBe(true);
    // The rows didn't change, so they aren't searched again for what still runs.
    expect(counts.scanned).toBe(0);
    await act(async () => root.unmount());
  });

  it("gives the list a new row renderer when the row the terminal's tail sits under changes", async () => {
    const { root, render, list } = await open({ working: true });
    const renderer = list().props.renderItem;
    await render({ working: false });
    expect(list().props.renderItem).not.toBe(renderer);
    await act(async () => root.unmount());
  });
});
