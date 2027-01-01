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

const counts = vi.hoisted(() => ({ built: 0, scanned: 0, work: 0, diffed: 0 }));
vi.mock("../src/conversation/conversation-rows", async (original) => {
  const real = await original<typeof import("../src/conversation/conversation-rows")>();
  return {
    ...real,
    conversationRows: (...args: Parameters<typeof real.conversationRows>) => {
      counts.built++;
      return real.conversationRows(...args);
    },
    stepDiffs: (...args: Parameters<typeof real.stepDiffs>) => {
      counts.diffed++;
      return real.stepDiffs(...args);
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

  it("reads a step's call and result for diffs only when that shows, and once", async () => {
    const log = "line of output\n".repeat(4000);
    const steps = Array.from({ length: 20 }, (_, n) => [
      Object.freeze({
        id: id(100 + n * 3),
        kind: "tool-call",
        text: `Bash · job ${n}`,
        detail: "x",
      }),
      Object.freeze({ id: id(101 + n * 3), kind: "tool-result", text: "Tool result", detail: log }),
      Object.freeze({ id: id(102 + n * 3), kind: "assistant", text: "Next." }),
    ]).flat();
    const edit = [
      Object.freeze({
        id: id(900),
        kind: "tool-call",
        text: "Edit · src/a.ts · +1",
        detail: "+new line",
      }),
      Object.freeze({
        id: id(901),
        kind: "tool-result",
        text: "Tool result",
        detail: "@@ -1,1 +1,1 @@\n-old line\n+new line",
      }),
    ];
    const thread = { ...snapshot, entries: Object.freeze([entries[0], ...steps, ...edit]) };
    counts.diffed = 0;
    const { root, render } = await open({ snapshot: thread, working: true });
    const titles = () =>
      root.container
        .queryAll((node) => node.type === "Text")
        .map((node) => node.children.filter((c) => typeof c === "string").join(""))
        .join("|");
    // Twenty closed commands with long output: none read. The edit is, for its title's counts.
    expect(counts.diffed).toBe(1);
    expect(titles()).toContain("+1");
    expect(titles()).toContain("−1");
    // Drawn again, as each second of a running turn does: read no more.
    await render({ snapshot: thread, working: true, liveTail: ["a"] });
    await render({ snapshot: thread, working: false });
    expect(counts.diffed).toBe(1);
    // Opened, a command's output is read then.
    const first = root.container.queryAll(
      (node) => node.type === "Pressable" && node.props.accessibilityLabel === "Bash · job 0",
    )[0]!;
    await act(async () => first.props.onPress());
    expect(counts.diffed).toBe(2);
    await act(async () => root.unmount());
  });

  it("draws only the step in the background again when the agent's tray says something new", async () => {
    const { readRunningTray } = await import("../src/conversation/agentStatus");
    const thread = {
      ...snapshot,
      entries: Object.freeze([
        entries[0],
        ...Array.from({ length: 10 }, (_, n) => [
          Object.freeze({ id: id(200 + n * 2), kind: "tool-call", text: `Bash · job ${n}` }),
          Object.freeze({ id: id(201 + n * 2), kind: "assistant", text: "Next." }),
        ]).flat(),
        Object.freeze({
          id: id(300),
          kind: "tool-call",
          text: "Subagent · Civic Researcher (civic-researcher) — Data audit",
          at: Date.now() - 95_000,
        }),
        Object.freeze({
          id: id(301),
          kind: "tool-result",
          text: "Running in the background",
          job: "child-1",
          jobState: "started",
        }),
      ]),
    };
    const tray = (doing: string) =>
      readRunningTray("agy", [
        `● Agent(civic-researcher: Civic Researcher (Dat...) · Gemini Neon  ${doing} · 1m35s`,
      ]);
    const { root, render } = await open({
      snapshot: thread,
      agent: "agy",
      working: true,
      screenRunning: tray("First checks"),
    });
    const texts = () =>
      root.container
        .queryAll((node) => node.type === "Text")
        .map((node) => node.children.filter((c) => typeof c === "string").join(""));
    const line = (doing: string) =>
      texts().some((text) => text.startsWith(`Running in the background · ${doing} · 1m `));
    expect(line("First checks")).toBe(true);
    counts.work = 0;
    await render({
      snapshot: thread,
      agent: "agy",
      working: true,
      screenRunning: tray("Second checks"),
    });
    expect(line("Second checks")).toBe(true);
    // The strip above the box asks for the time once; none of the eleven steps on screen does.
    expect(counts.work).toBe(1);
    await act(async () => root.unmount());
  });

  it("keeps the row renderer when the terminal's tail moves or a receipt comes, and still shows both", async () => {
    const { root, render, list } = await open({ working: true, liveTail: ["tail line"] });
    const renderer = list().props.renderItem;
    const texts = () =>
      root.container
        .queryAll((node) => node.type === "Text")
        .map((node) => node.children.filter((c) => typeof c === "string").join(""));
    const receipts = () => root.container.queryAll((node) => node.type === "Receipt").length;
    expect(texts()).toContain("tail line");
    // The turn ends: no tail under the work, and no new renderer for every other row.
    await render({ working: false, liveTail: ["tail line"] });
    expect(texts()).not.toContain("tail line");
    expect(list().props.renderItem).toBe(renderer);
    // A receipt for the owner's message, then for none.
    await render({ receipt: createElement("Receipt"), receiptUnder: id(1) });
    expect(receipts()).toBe(1);
    expect(list().props.renderItem).toBe(renderer);
    // Nothing tells the list to draw every cell again for it.
    expect(list().props.extraData).toBeUndefined();
    await render({ receipt: createElement("Receipt"), receiptUnder: id(99) });
    expect(receipts()).toBe(0);
    await act(async () => root.unmount());
  });
});
