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

const { ConversationView } = await import("../src/conversation/ConversationView");
const { newReadingPlace } = await import("../src/conversation/reading-place");

const snapshot = (overrides: Partial<MobileConversationSnapshot> = {}) =>
  ({
    state: "ready",
    entries: [{ id: "1".padStart(22, "0"), kind: "assistant", text: "Hello" }],
    history: "unloaded",
    historyStatus: "idle",
    canRequestOlder: true,
    caughtUp: true,
    notice: null,
    reason: null,
    ...overrides,
  }) as MobileConversationSnapshot;

it("loads earlier messages when the first page doesn't fill the screen", async () => {
  const onLoadOlder = vi.fn();
  const root = createRoot();
  await act(async () =>
    root.render(createElement(ConversationView, { snapshot: snapshot(), onLoadOlder })),
  );
  const list = root.container.queryAll((node) => node.type === "FlatList")[0]!;
  // No scroll happens on a short page, so only the list's own size reports can tell.
  await act(async () => {
    list.props.onLayout({ nativeEvent: { layout: { height: 1600 } } });
    list.props.onContentSizeChange(1080, 400);
  });
  expect(onLoadOlder).toHaveBeenCalledTimes(1);
  // A long page with the owner at the newest rows doesn't load.
  onLoadOlder.mockClear();
  await act(async () =>
    root.render(
      createElement(ConversationView, {
        snapshot: snapshot({ historyStatus: "loading" }),
        onLoadOlder,
      }),
    ),
  );
  await act(async () => list.props.onContentSizeChange(1080, 9000));
  await act(async () =>
    root.render(createElement(ConversationView, { snapshot: snapshot(), onLoadOlder })),
  );
  expect(onLoadOlder).not.toHaveBeenCalled();
  await act(async () => root.unmount());
});

it("starts loading earlier messages two screens before the owner reaches them", async () => {
  const onLoadOlder = vi.fn();
  const root = createRoot();
  await act(async () =>
    root.render(createElement(ConversationView, { snapshot: snapshot(), onLoadOlder })),
  );
  const list = root.container.queryAll((node) => node.type === "FlatList")[0]!;
  const scrollTo = (offset: number) =>
    list.props.onScroll({
      nativeEvent: {
        contentOffset: { y: offset },
        contentSize: { height: 10_000 },
        layoutMeasurement: { height: 800 },
      },
    });
  await act(async () => scrollTo(0));
  // 9,200 points of older rows above the screen: not yet.
  expect(onLoadOlder).not.toHaveBeenCalled();
  // 1,500 points from the top, under two screens of 800: load now.
  await act(async () => scrollTo(7_700));
  expect(onLoadOlder).toHaveBeenCalledTimes(1);
  await act(async () => root.unmount());
});

it("asks again for a page that didn't come when the owner scrolls back up to it", async () => {
  const onLoadOlder = vi.fn();
  const root = createRoot();
  const draw = (historyStatus: MobileConversationSnapshot["historyStatus"]) =>
    act(async () =>
      root.render(
        createElement(ConversationView, { snapshot: snapshot({ historyStatus }), onLoadOlder }),
      ),
    );
  await draw("idle");
  const list = root.container.queryAll((node) => node.type === "FlatList")[0]!;
  const scrollTo = (offset: number) =>
    act(async () =>
      list.props.onScroll({
        nativeEvent: {
          contentOffset: { y: offset },
          contentSize: { height: 10_000 },
          layoutMeasurement: { height: 800 },
        },
      }),
    );
  await scrollTo(7_700);
  expect(onLoadOlder).toHaveBeenCalledTimes(1);
  // The page never came, and its own retries ran out. Staying at the top doesn't hammer it.
  await draw("loading");
  await draw("unavailable");
  await scrollTo(7_800);
  expect(onLoadOlder).toHaveBeenCalledTimes(1);
  // Down and back up again, with the connection perhaps returned: one more try.
  await scrollTo(1_000);
  await scrollTo(7_700);
  expect(onLoadOlder).toHaveBeenCalledTimes(2);
  // A scroll that comes to rest near the top counts though its last report fell short of it.
  await scrollTo(1_000);
  await act(async () =>
    list.props.onMomentumScrollEnd({ nativeEvent: { contentOffset: { y: 7_900 } } }),
  );
  expect(onLoadOlder).toHaveBeenCalledTimes(3);
  await act(async () => root.unmount());
});

it("re-renders only the rows a new entry changes", async () => {
  const { conversationRows } = await import("../src/conversation/conversation-rows");
  const { sameRow } = await import("../src/conversation/ConversationRows");
  const e = (n: number, kind: "user" | "assistant" | "tool-call" | "tool-result", text: string) =>
    Object.freeze({ id: String(n).padStart(22, "0"), kind, text });
  const entries = [
    e(1, "user", "Fix it"),
    e(2, "assistant", "Looking"),
    e(3, "tool-call", "Bash · make"),
  ];
  const before = conversationRows(entries);
  const after = conversationRows([...entries, e(4, "tool-result", "Tool result")]);
  // Rows are rebuilt, but the message rows are unchanged and the work row gained its result.
  expect(after.map((row, i) => sameRow(before[i]!, row))).toEqual([true, true, false]);
  expect(conversationRows(entries).every((row, i) => sameRow(before[i]!, row))).toBe(true);
});

it("shows every call still waiting in the newest work as running", async () => {
  const call = (n: number, text: string) => ({
    id: String(n).padStart(22, "0"),
    kind: "tool-call" as const,
    text,
    detail: "args",
  });
  const root = createRoot();
  await act(async () =>
    root.render(
      createElement(ConversationView, {
        snapshot: snapshot({ entries: [call(1, "Read · a"), call(2, "Read · b")] }),
        onLoadOlder: vi.fn(),
        working: true,
      }),
    ),
  );
  const list = root.container.queryAll((node) => node.type === "FlatList")[0]!;
  const rows = list.props.data as { key: string }[];
  const item = list.props.renderItem({ item: rows[0], index: 0 });
  const { TurnContext } = await import("../src/conversation/chat-context");
  const row = createRoot();
  await act(async () =>
    row.render(
      createElement(TurnContext.Provider, { value: { working: true, idle: false } }, item),
    ),
  );
  const open = row.container.queryAll((n) => n.props.accessibilityState?.expanded === false)[0]!;
  await act(async () => open.props.onPress());
  const labels = row.container
    .queryAll((n) => typeof n.props.accessibilityLabel === "string")
    .map((n) => n.props.accessibilityLabel as string)
    .filter((label) => label.startsWith("Read ·"));
  // The card's header names its newest running step and how many more run, as it shows.
  expect(labels).toEqual([
    "Read · b, running, 1 more running",
    "Read · a, running",
    "Read · b, running",
  ]);
  // Rows take a full 44-point tap even though their text is terminal-sized: the card's header
  // is drawn that tall, and its compact step rows reach it with slop above and below.
  const taps = row.container
    .queryAll((n) => n.props.accessibilityState !== undefined && n.props.onPress)
    .map(
      (n) => n.props.style.minHeight + (n.props.hitSlop?.top ?? 0) + (n.props.hitSlop?.bottom ?? 0),
    );
  expect(taps).toEqual([44, 44, 44]);
  const steps = row.container.queryAll((n) => n.props.accessibilityLabel === "Read · a, running");
  expect(steps[0]!.props.style.minHeight).toBe(32);
  await act(async () => {
    row.unmount();
    root.unmount();
  });
});

it("reads prose in the system face, a little larger than Terminal, and follows its font size", async () => {
  const { useUiStore } = await import("../src/store/computers");
  const { conversationType } = await import("../src/conversation/conversation-type");
  const before = useUiStore.getState().fontSize;
  const root = createRoot();
  try {
    useUiStore.getState().setFontSize(11);
    await act(async () =>
      root.render(createElement(ConversationView, { snapshot: snapshot(), onLoadOlder: vi.fn() })),
    );
    // The reply's name, its marker and its prose all follow the setting.
    const sizes = () =>
      root.container
        .queryAll((node) => node.type === "Text")
        .map((node) => [
          node.props.style.fontFamily ?? "system",
          node.props.style.fontSize,
          node.props.style.lineHeight,
        ]);
    expect(sizes()).toEqual([
      ["system", 11, 16],
      ["JetBrainsMonoNF-Regular", 11, 19],
      ["system", 13, 19],
    ]);
    await act(async () => useUiStore.getState().setFontSize(16));
    expect(sizes()).toEqual([
      ["system", 17, 25],
      ["JetBrainsMonoNF-Regular", 16, 28],
      ["system", 19, 28],
    ]);
    // Terminal rows and the marker column still match Terminal: one marker is two cells wide.
    expect(conversationType(16)).toMatchObject({ lineHeight: 21, gutter: 20 });
    expect(conversationType(16).text).toMatchObject({ fontFamily: "JetBrainsMonoNF-Regular" });
    // Prose is two or three points larger and about 1.45 times as tall.
    for (const size of [10, 12, 14, 16])
      expect(conversationType(size).prose.fontSize - size).toBeGreaterThanOrEqual(2);
    expect(conversationType(14).prose).toMatchObject({ fontSize: 17, lineHeight: 25 });
    expect(conversationType(14).prose).not.toHaveProperty("fontFamily");
  } finally {
    await act(async () => root.unmount());
    useUiStore.getState().setFontSize(before);
  }
});

it("keeps code, tables and inline code in the terminal font inside system-font prose", async () => {
  const { Markdown } = await import("../src/conversation/MarkdownView");
  const root = createRoot();
  await act(async () =>
    root.render(
      createElement(Markdown, {
        text: [
          "# Plan",
          "Run **all** of `make test` *now*.",
          "",
          "1. first",
          "10. tenth",
          "",
          "> quoted",
          "",
          "| a | b |",
          "| - | - |",
          "| 1 | 2 |",
          "",
          "```sh",
          "ls",
          "```",
        ].join("\n"),
      }),
    ),
  );
  const texts = root.container.queryAll((n) => n.type === "Text");
  const byText = (text: string) =>
    texts.find((n) => n.children.filter((c) => typeof c === "string").join("") === text)!;
  const mono = "JetBrainsMonoNF-Regular";
  expect(byText("Plan").props.style).toMatchObject({ fontWeight: "700" });
  expect(byText("Plan").props.style.fontFamily).toBeUndefined();
  // Bold and italic are weights and styles of the system face, not the terminal's bold.
  expect(byText("all").props.style).toEqual({ fontWeight: "700" });
  expect(byText("now").props.style).toMatchObject({ fontStyle: "italic" });
  expect(byText("make test").props.style.fontFamily).toBe(mono);
  expect(byText("first").props.style.fontFamily).toBeUndefined();
  expect(byText("quoted").props.style.fontFamily).toBeUndefined();
  // The list's markers share one column wide enough for `10.`, so items line up.
  expect(byText("1.").props.style.width).toBe(byText("10.").props.style.width);
  // Table cells are counted in terminal cells, so the table stays monospace.
  const border = texts.find((n) => n.children.join("").startsWith("┌"))!;
  const table = border.parent!;
  expect(table.props.style.fontFamily).toBe(mono);
  expect(byText("ls").props.style.fontFamily).toBe(mono);
  await act(async () => root.unmount());
});

it("puts a code block's copy button in its top-right corner, not on a row of its own", async () => {
  const Clipboard = await import("expo-clipboard");
  const { Markdown } = await import("../src/conversation/MarkdownView");
  const root = createRoot();
  await act(async () =>
    root.render(createElement(Markdown, { text: "```\nREADME.md: 2 lines\n```" })),
  );
  const copy = root.container.queryAll((n) => n.props.accessibilityLabel === "Copy code")[0]!;
  expect(copy.props.style).toMatchObject({ position: "absolute", top: 0, right: 0 });
  // The code's own lane stops short of the button, so no code ever sits under it.
  const lane = root.container.queryAll((n) => n.type === "ScrollView")[0]!;
  expect(lane.props.style.marginRight).toBe(copy.props.style.width);
  // A short block is just its code: nothing else in the block takes a row.
  const block = lane.parent!;
  expect(block.children.filter((c) => typeof c !== "string" && c.type === "Pressable")).toEqual([
    copy,
  ]);
  await act(async () => copy.props.onPress());
  expect(Clipboard.setStringAsync).toHaveBeenLastCalledWith("README.md: 2 lines");
  expect(root.container.queryAll((n) => n.props.accessibilityLabel === "Code copied")).toHaveLength(
    1,
  );
  await act(async () => root.unmount());
});

it("shows a code block or reply as copied for a moment, and leaves no timer behind", async () => {
  const { Row } = await import("../src/conversation/ConversationRows");
  const { Markdown } = await import("../src/conversation/MarkdownView");
  vi.useFakeTimers();
  const root = createRoot();
  const label = (pattern: RegExp) =>
    root.container.queryAll((n) => pattern.test(n.props.accessibilityLabel ?? ""))[0]!.props
      .accessibilityLabel;
  try {
    await act(async () => root.render(createElement(Markdown, { text: "```\nls\n```" })));
    const copy = root.container.queryAll((n) => n.props.accessibilityLabel === "Copy code")[0]!;
    await act(async () => copy.props.onPress());
    expect(label(/code/i)).toBe("Code copied");
    await act(async () => vi.advanceTimersByTime(1500));
    expect(label(/code/i)).toBe("Copy code");
    // Gone before its moment is up, a row takes its timer with it.
    await act(async () => copy.props.onPress());
    await act(async () => root.unmount());
    expect(vi.getTimerCount()).toBe(0);
    const reply = createRoot();
    const row = { kind: "assistant", key: "r", entry: snapshot().entries[0] } as never;
    await act(async () => reply.render(createElement(Row, { row, live: false })));
    const marker = () => reply.container.queryAll((n) => n.type === "Text")[1]!.props.children;
    const press = reply.container.queryAll((n) => typeof n.props.onLongPress === "function")[0]!;
    await act(async () => press.props.onLongPress());
    expect(marker()).toBe("✓");
    await act(async () => vi.advanceTimersByTime(1500));
    expect(marker()).not.toBe("✓");
    await act(async () => press.props.onLongPress());
    await act(async () => reply.unmount());
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

it("draws task boxes as a check or an empty box in the marker column", async () => {
  const { Markdown } = await import("../src/conversation/MarkdownView");
  const { tokens } = await import("../src/theme/tokens");
  const root = createRoot();
  await act(async () =>
    root.render(createElement(Markdown, { text: "- [x] 1. Add comment\n- [ ] 2. Run it" })),
  );
  const texts = root.container.queryAll((n) => n.type === "Text");
  const shown = texts.map((n) => n.children.filter((c) => typeof c === "string").join(""));
  expect(shown).not.toContain("[x]");
  expect(shown.join("|")).not.toMatch(/\[[ x]?\]/);
  const done = texts.find((n) => n.children.join("") === "✓")!;
  const open = texts.find((n) => n.children.join("") === "☐")!;
  expect(done.props.style.color).toBe(tokens.terminal16[2]);
  expect(open.props.style.color).toBe(tokens.textMuted);
  // The boxes sit in the same column a bullet would.
  expect(done.props.style.width).toBe(open.props.style.width);
  await act(async () => root.unmount());
});

it("gives a reply that starts with a list one marker on its first line, not two", async () => {
  const { Row } = await import("../src/conversation/ConversationRows");
  const reply = (text: string) =>
    ({
      kind: "assistant",
      key: "r",
      entry: { id: "1".padStart(22, "0"), kind: "assistant", text },
    }) as never;
  const root = createRoot();
  const markers = () =>
    root.container
      .queryAll((n) => n.type === "Text")
      .map((n) => n.children.filter((c) => typeof c === "string").join(""))
      .filter((t) => ["●", "⏺", "•", "✓", "☐"].includes(t));
  await act(async () => root.render(createElement(Row, { row: reply("- a\n- b"), live: false })));
  expect(markers()).toEqual(["•", "•"]);
  await act(async () =>
    root.render(createElement(Row, { row: reply("- [x] a\n- [ ] b"), live: false })),
  );
  expect(markers()).toEqual(["✓", "☐"]);
  // Prose first keeps the reply's own marker.
  await act(async () => root.render(createElement(Row, { row: reply("Done:\n- a"), live: false })));
  expect(markers()).toHaveLength(2);
  expect(markers()[1]).toBe("•");
  expect(markers()[0]).not.toBe("•");
  await act(async () => root.unmount());
});

it("mutes a question the owner dismissed, unlike a real answer", async () => {
  const { Row } = await import("../src/conversation/ConversationRows");
  const { ChatColorsContext } = await import("../src/conversation/chat-context");
  const { tokens } = await import("../src/theme/tokens");
  const entry = { id: "1".padStart(22, "0"), kind: "question", text: "Tea?", reply: "menu" };
  const root = createRoot();
  const answer = async (text: string) => {
    await act(async () =>
      root.render(
        createElement(
          ChatColorsContext.Provider,
          { value: { agent: "#f00", agentName: "Claude", you: "#0f0" } },
          createElement(Row, {
            row: { kind: "question", key: "q", entry, answer: text } as never,
            live: false,
          }),
        ),
      ),
    );
    return root.container.queryAll((n) => n.props.testID === "question-answer")[0]!.props.style;
  };
  expect((await answer("Red, Blue")).color).toBe("#0f0");
  const dismissed = await answer("Not answered");
  expect(dismissed.color).toBe(tokens.textMuted);
  await act(async () => root.unmount());
});

it("draws only the question the waiting card shows as one line, and every other one whole", async () => {
  const ask = (n: number, text: string) => ({
    id: String(n).padStart(22, "0"),
    kind: "question" as const,
    text,
    reply: "menu" as const,
    options: ["Red", "Blue"],
  });
  const entries = [
    ask(1, "Which database should we use?"),
    { id: "2".padStart(22, "0"), kind: "assistant" as const, text: "One more thing." },
    ask(3, "Which framework should we use?"),
  ];
  const root = createRoot();
  const show = (waitingQuestion: string | null) =>
    act(async () =>
      root.render(
        createElement(ConversationView, {
          snapshot: snapshot({ entries }),
          onLoadOlder: vi.fn(),
          waitingQuestion,
        }),
      ),
    );
  const flat = (n: { children: unknown[] }): string =>
    n.children.map((c) => (typeof c === "string" ? c : flat(c as never))).join("");
  const short = () =>
    root.container
      .queryAll((n) => n.props.testID === "agent-question")
      .map(flat)
      .filter((text) => text.endsWith(" · answer below"));
  await show("☐ Framework\nWhich framework should\nwe use?");
  expect(short()).toEqual(["Agent asks Which framework should we use? · answer below"]);
  expect(root.container.queryAll((n) => n.props.testID === "agent-question")).toHaveLength(2);
  // Must not fire: a card asking something else, such as a permission, leaves both whole.
  await show("Bash command\nmake test\nDo you want to proceed?");
  expect(short()).toEqual([]);
  await show(null);
  expect(short()).toEqual([]);
  await act(async () => root.unmount());
});

it("keeps a file step's name whole, shortening only its folders", async () => {
  const { Row } = await import("../src/conversation/ConversationRows");
  const { conversationRows } = await import("../src/conversation/conversation-rows");
  const id = (n: number) => String(n).padStart(22, "0");
  const title = "Write · a-very-long-folder-name/another-long-folder/f3.ts · +1";
  const rows = conversationRows([
    { id: id(1), kind: "tool-call", text: "Bash · git commit -m 'x' && git ls-files" },
    { id: id(2), kind: "tool-result", text: "Tool error", failed: true },
    { id: id(3), kind: "tool-call", text: title, detail: "+x" },
    { id: id(4), kind: "tool-call", text: "Read · src/f22.ts" },
    { id: id(5), kind: "tool-result", text: "Tool error", failed: true },
  ]);
  const root = createRoot();
  await act(async () => root.render(createElement(Row, { row: rows[0]!, live: false })));
  // Each step inside the card, once opened.
  const card = root.container.queryAll((n) => n.props.accessibilityRole === "button")[0]!;
  await act(async () => card.props.onPress());
  const text = (node: { children: unknown[] }): string =>
    node.children.map((c) => (typeof c === "string" ? c : text(c as never))).join("");
  const paths = root.container.queryAll((n) => n.props.testID === "step-path");
  expect(paths).toHaveLength(2);
  const [tool, folder, file] = paths[0]!.children as unknown as {
    props: Record<string, unknown>;
    children: unknown[];
  }[];
  expect(text(tool as never)).toBe("Write · ");
  expect(folder!.props).toMatchObject({ numberOfLines: 1, ellipsizeMode: "head" });
  expect(text(folder as never)).toBe("a-very-long-folder-name/another-long-folder/");
  expect(text(file as never)).toBe("f3.ts · +1");
  // A failed file step's mark stands apart from the name, which may be cut; a step that
  // didn't fail has none.
  const mark = paths[0]!.children[3] as unknown as { props: { style: { flexShrink: number } } };
  expect(text(mark as never)).toBe(" (failed)");
  expect(mark.props.style.flexShrink).toBe(0);
  expect(paths[1]!.children).toHaveLength(3);
  // The folder gives way long before the name.
  expect((folder!.props.style as { flexShrink: number }).flexShrink).toBeGreaterThan(
    (file!.props.style as { flexShrink: number }).flexShrink * 100,
  );
  // A command keeps its start, on up to two lines, with its failed mark.
  const command = root.container
    .queryAll((n) => n.type === "Text" && n.props.numberOfLines === 2)
    .map((n) => [n.props.ellipsizeMode, text(n as never)]);
  expect(command).toEqual([["tail", "Bash · git commit -m 'x' && git ls-files (failed)"]]);
  expect(root.container.queryAll((n) => n.props.ellipsizeMode === "middle")).toEqual([]);
  await act(async () => root.unmount());
});

it("wraps a done card's summary instead of cutting the counts out of its middle", async () => {
  const { Row } = await import("../src/conversation/ConversationRows");
  const { conversationRows } = await import("../src/conversation/conversation-rows");
  const id = (n: number) => String(n).padStart(22, "0");
  const rows = conversationRows([
    { id: id(1), kind: "tool-call", text: "Read · src/a.ts" },
    { id: id(2), kind: "tool-result", text: "Read 3 lines" },
    { id: id(3), kind: "tool-call", text: "Edit · src/a.ts (+1 −1)", detail: "-a\n+b" },
    { id: id(4), kind: "tool-result", text: "Edited" },
    { id: id(5), kind: "tool-call", text: "Bash · npm test" },
    { id: id(6), kind: "tool-result", text: "Tool error", failed: true },
  ]);
  const root = createRoot();
  await act(async () => root.render(createElement(Row, { row: rows[0]!, live: false })));
  const card = root.container.queryAll((n) => n.props.accessibilityRole === "button")[0]!;
  const flat = (node: unknown): string =>
    typeof node === "string"
      ? node
      : Array.isArray(node)
        ? node.map(flat).join("")
        : node && typeof node === "object" && "children" in node
          ? flat((node as { children: unknown }).children)
          : "";
  const summary = card
    .queryAll((n) => n.type === "Text")
    .find((n) => flat(n.children).startsWith("Read 1 file"))!;
  expect(summary.props.numberOfLines).toBeUndefined();
  expect(summary.props.ellipsizeMode).toBeUndefined();
  const shown = flat(summary.children).replaceAll("\u00a0", " ");
  expect(shown).toMatch(/^Read 1 file, edited 1 file, ran 1 command · 1 failed \[\+\]$/);
  await act(async () => root.unmount());
});

it("shows a declined step neutrally and the owner's words after it", async () => {
  const { Row } = await import("../src/conversation/ConversationRows");
  const { conversationRows } = await import("../src/conversation/conversation-rows");
  const id = (n: number) => String(n).padStart(22, "0");
  const rows = conversationRows([
    { id: id(1), kind: "tool-call", text: "Bash · ls" },
    { id: id(2), kind: "tool-result", text: "Tool result" },
    { id: id(3), kind: "tool-call", text: "Bash · rm -rf build" },
    { id: id(4), kind: "tool-result", text: "Declined", declined: true, detail: "rejected" },
    { id: id(5), kind: "user", text: "Keep it", declined: true },
    { id: id(6), kind: "user", text: "Plain message" },
  ]);
  const flat = (node: unknown): string =>
    typeof node === "string"
      ? node
      : Array.isArray(node)
        ? node.map(flat).join("")
        : node && typeof node === "object" && "children" in node
          ? flat((node as { children: unknown }).children)
          : "";
  const root = createRoot();
  await act(async () => root.render(createElement(Row, { row: rows[0]!, live: false })));
  const card = root.container.queryAll((n) => n.props.accessibilityRole === "button")[0]!;
  expect(card.props.accessibilityLabel).toBe("Ran 1 command, 1 declined");
  const summary = card
    .queryAll((n) => n.type === "Text")
    .find((n) => flat(n.children).startsWith("Ran 1"))!;
  expect(flat(summary.children).replaceAll("\u00a0", " ")).toBe("Ran 1 command · 1 declined [+]");
  expect(flat(summary.children)).not.toContain("failed");
  await act(async () => card.props.onPress());
  const step = root.container.queryAll(
    (n) => n.props.accessibilityLabel === "Bash · rm -rf build, not run, you declined",
  );
  expect(step).toHaveLength(1);
  expect(flat(step[0]!.children)).toContain("(not run · you declined)");
  // No "Declined" result line under the step: the mark says it.
  expect(
    root.container.queryAll((n) => n.type === "Text" && flat(n.children) === "Declined"),
  ).toHaveLength(0);
  await act(async () => root.render(createElement(Row, { row: rows[1]!, live: false })));
  expect(root.container.queryAll((n) => n.props.testID === "declined-feedback")).toHaveLength(1);
  expect(
    root.container.queryAll(
      (n) => n.props.accessibilityLabel === "You, told the agent instead: Keep it",
    ),
  ).toHaveLength(1);
  // Must not fire: the owner's ordinary message has no caption.
  await act(async () => root.render(createElement(Row, { row: rows[2]!, live: false })));
  expect(root.container.queryAll((n) => n.props.testID === "declined-feedback")).toHaveLength(0);
  await act(async () => root.unmount());
});

it("shows a lone tool step as a quiet line and keeps the card for two or more", async () => {
  const { Row } = await import("../src/conversation/ConversationRows");
  const { conversationRows } = await import("../src/conversation/conversation-rows");
  const id = (n: number) => String(n).padStart(22, "0");
  const rows = conversationRows([
    { id: id(1), kind: "tool-call", text: "Read · src/f21.ts", detail: "args" },
    { id: id(2), kind: "tool-result", text: "Read 3 lines", detail: "export const f21" },
    { id: id(3), kind: "assistant", text: "f21 multiplies by 21." },
    { id: id(4), kind: "tool-call", text: "Read · src/f22.ts" },
    { id: id(5), kind: "tool-result", text: "Read 3 lines" },
    { id: id(6), kind: "tool-call", text: "Read · src/f23.ts" },
  ]);
  expect(rows.map((row) => row.kind)).toEqual(["work", "assistant", "work"]);
  const root = createRoot();
  await act(async () => root.render(createElement(Row, { row: rows[0]!, live: false })));
  expect(root.container.queryAll((n) => n.props.testID === "work-card")).toHaveLength(0);
  const line = root.container.queryAll((n) => n.props.testID === "work-step")[0]!;
  // No border or background: just the line, still named by its tool and file.
  expect(line.props.style).not.toHaveProperty("borderWidth");
  expect(line.props.style).not.toHaveProperty("backgroundColor");
  const step = root.container.queryAll(
    (n) => n.props.accessibilityLabel === "Read · src/f21.ts",
  )[0]!;
  expect(step.props.style.minHeight).toBe(32);
  // Nothing is hidden: it opens in place to its output.
  await act(async () => step.props.onPress());
  const shown = root.container
    .queryAll((n) => n.type === "Text")
    .map((n) => n.children.filter((c) => typeof c === "string").join(""));
  expect(shown).toContain("export const f21");
  // Two steps still share one card.
  await act(async () => root.render(createElement(Row, { row: rows[2]!, live: true })));
  expect(root.container.queryAll((n) => n.props.testID === "work-card")).toHaveLength(1);
  await act(async () => root.unmount());
});

it("copies a reply on a long press, with a copy button for those who can't", async () => {
  const Clipboard = await import("expo-clipboard");
  const { Row } = await import("../src/conversation/ConversationRows");
  const { CopyButtonContext } = await import("../src/conversation/chat-context");
  const row = { kind: "assistant", key: "r", entry: snapshot().entries[0] } as never;
  const root = createRoot();
  const render = (screenReader: boolean) =>
    act(async () =>
      root.render(
        createElement(
          CopyButtonContext.Provider,
          { value: screenReader },
          createElement(Row, { row, live: false }),
        ),
      ),
    );
  const texts = () =>
    root.container.queryAll((n) => n.type === "Text").map((n) => n.props.children);
  await render(false);
  expect(texts().flat()).not.toContain("[copy]");
  expect(root.container.queryAll((n) => n.props.accessibilityLabel === "Copy reply")).toEqual([]);
  const reply = root.container.queryAll((n) => typeof n.props.onLongPress === "function")[0]!;
  await act(async () => reply.props.onLongPress());
  expect(Clipboard.setStringAsync).toHaveBeenLastCalledWith("Hello");
  // The marker, under the agent's name, confirms the copy in place.
  expect(texts()[1]).toBe("✓");
  // A screen reader can't long-press, so it gets a real, visible button.
  await render(true);
  const button = root.container.queryAll((n) => n.props.accessibilityRole === "button")[0]!;
  expect(button.props.accessibilityLabel).toMatch(/Copy reply|Reply copied/);
  expect(button.props.style).not.toHaveProperty("opacity");
  await act(async () => root.unmount());
});

it("gives replies a copy button while a physical keyboard is attached", async () => {
  const buttons = async (attached: boolean) => {
    keyboard.attached = attached;
    const root = createRoot();
    try {
      await act(async () =>
        root.render(
          createElement(ConversationView, { snapshot: snapshot(), onLoadOlder: vi.fn() }),
        ),
      );
      return root.container.queryAll((n) => n.props.accessibilityLabel === "Copy reply").length;
    } finally {
      keyboard.attached = false;
      await act(async () => root.unmount());
    }
  };
  expect(await buttons(false)).toBe(0);
  expect(await buttons(true)).toBeGreaterThan(0);
});

it("doesn't add a second ellipsis to a running step the computer already shortened", async () => {
  const root = createRoot();
  await act(async () =>
    root.render(
      createElement(ConversationView, {
        snapshot: snapshot({
          entries: [
            { id: "1".padStart(22, "0"), kind: "tool-call", text: "Bash · python3 - <<'EOF'…" },
          ],
        }),
        onLoadOlder: vi.fn(),
        working: true,
      }),
    ),
  );
  const shown = root.container
    .queryAll((n) => n.type === "Text")
    .map((n) => n.children.filter((c) => typeof c === "string").join(""));
  // The tool name sits in its own coloured span; read together, the title is unchanged.
  expect(shown).toContain("Bash");
  expect(shown).toContain(" · python3 - <<'EOF'…");
  expect(shown.join("")).not.toContain("……");
  await act(async () => root.unmount());
});

it("colours each side: the agent's bar on the left, yours on the right in the computer's accent", async () => {
  const root = createRoot();
  await act(async () =>
    root.render(
      createElement(ConversationView, {
        snapshot: snapshot({
          entries: [
            { id: "1".padStart(22, "0"), kind: "user", text: "Run the tests" },
            { id: "2".padStart(22, "0"), kind: "assistant", text: "Running them now." },
          ],
        }),
        onLoadOlder: vi.fn(),
        agent: "claude",
        accent: "#3B82F6",
      }),
    ),
  );
  const byId = (id: string) => root.container.queryAll((n) => n.props.testID === id)[0]!;
  const words = root.container
    .queryAll((n) => n.type === "Text")
    .map((n) => n.children.filter((c) => typeof c === "string").join(""));
  // Colour is never the only signal: each side is named too.
  expect(words).toContain("You");
  expect(words).toContain("Claude");
  expect(byId("agent-reply").props.style).toMatchObject({
    borderLeftWidth: 2,
    borderLeftColor: "#D97757",
  });
  expect(byId("user-message").props.style).toMatchObject({
    borderRightWidth: 2,
    borderRightColor: "#3B82F6",
  });
  // The owner's message sits on the right.
  expect(byId("user-message").parent!.props.style).toMatchObject({ alignItems: "flex-end" });
  expect(
    root.container.queryAll((n) => n.props.accessibilityLabel === "You: Run the tests"),
  ).toHaveLength(1);
  await act(async () => root.unmount());
});

it("groups tool steps in a card with a dot per step, a coloured tool name and a coloured diff", async () => {
  const { Row } = await import("../src/conversation/ConversationRows");
  const { conversationRows } = await import("../src/conversation/conversation-rows");
  const id = (n: number) => String(n).padStart(22, "0");
  const [row] = conversationRows([
    {
      id: id(1),
      kind: "tool-call",
      text: "Edit · src/pager.ts",
      detail: "-  const end = start + size;\n+  const end = start + size - 1;",
    },
    { id: id(2), kind: "tool-result", text: "Edited" },
    { id: id(3), kind: "tool-call", text: "Bash · npm test" },
    { id: id(4), kind: "tool-result", text: "Tool error" },
    { id: id(5), kind: "tool-call", text: "Read · README.md" },
  ]);
  const { TurnContext } = await import("../src/conversation/chat-context");
  const root = createRoot();
  await act(async () =>
    root.render(
      createElement(
        TurnContext.Provider,
        { value: { working: true, idle: false } },
        createElement(Row, { row: row!, live: true }),
      ),
    ),
  );
  expect(root.container.queryAll((n) => n.props.testID === "work-card")).toHaveLength(1);
  const header = root.container.queryAll((n) => n.props.accessibilityState?.expanded === false)[0]!;
  await act(async () => header.props.onPress());
  // Done green, failed amber, running breathing in the agent's colour.
  const dots = root.container
    .queryAll((n) => n.type === "View" && n.props.style?.borderRadius === 4)
    .map((n) => n.props.style.backgroundColor);
  expect(dots).toEqual(["#4ADE80", "#F59E0B"]);
  expect(root.container.queryAll((n) => n.type === "BreathingDot")).toHaveLength(1);
  // Words carry the same meaning as colour.
  expect(
    root.container.queryAll((n) => n.props.accessibilityLabel === "Bash · npm test, failed"),
  ).toHaveLength(1);
  const toolName = root.container.queryAll(
    (n) => n.type === "Text" && n.children.join("") === "Edit",
  )[0]!;
  expect(toolName.props.style.color).toBe("#C084FC");
  const edit = root.container.queryAll(
    (n) => n.props.accessibilityLabel === "Edit · src/pager.ts",
  )[0]!;
  await act(async () => edit.props.onPress());
  const diff = root.container.queryAll((n) => n.props.testID === "step-diff")[0]!;
  const lines = diff.queryAll((n) => n.type === "Text");
  expect(lines.map((n) => n.children.join(""))).toEqual([
    "-  const end = start + size;",
    "+  const end = start + size - 1;",
  ]);
  expect(lines[0]!.props.style.backgroundColor).toBe("#F8717129");
  expect(lines[1]!.props.style.backgroundColor).toBe("#4ADE8029");
  await act(async () => root.unmount());
});

it("keeps every agent's and accent's name colour at AA contrast on black", async () => {
  const { AGENT_HARNESSES } = await import("../src/agents/registry");
  const { contrastOnBlack, readableOnBlack } = await import("../src/theme/contrast");
  const { tokens } = await import("../src/theme/tokens");
  for (const color of [
    ...Object.values(AGENT_HARNESSES).map((h) => h.color),
    ...Object.values(tokens.accents),
  ])
    expect(contrastOnBlack(readableOnBlack(color)), color).toBeGreaterThanOrEqual(4.5);
  // Colours that already read well stay exactly as they are.
  expect(readableOnBlack("#D97757")).toBe("#D97757");
});

describe("motion", () => {
  const entry = (n: number, kind: "user" | "assistant" = "assistant") => ({
    id: String(n).padStart(22, "0"),
    kind,
    text: `Message ${n}`,
  });
  const risen = (root: ReturnType<typeof createRoot>) =>
    root.container
      .queryAll((n) => n.type === "RiseIn" && n.props.rise === true)
      .map((n) =>
        n
          .queryAll((t) => t.type === "Text")
          .at(-1)!
          .children.join(""),
      );

  it("raises only rows that arrive live, not the first page or older pages", async () => {
    const root = createRoot();
    const show = (entries: ReturnType<typeof entry>[]) =>
      act(async () =>
        root.render(
          createElement(ConversationView, {
            snapshot: snapshot({ entries }),
            onLoadOlder: vi.fn(),
          }),
        ),
      );
    await show([entry(2), entry(3)]);
    expect(risen(root)).toEqual([]);
    // An older page loads above.
    await show([entry(1), entry(2), entry(3)]);
    expect(risen(root)).toEqual([]);
    // A new reply arrives at the bottom.
    await show([entry(1), entry(2), entry(3), entry(4)]);
    expect(risen(root)).toEqual(["Message 4"]);
    await act(async () => root.unmount());
  });

  it("keeps a row that rose in mounted once its rise is over", async () => {
    vi.useFakeTimers();
    const root = createRoot();
    const show = (entries: ReturnType<typeof entry>[]) =>
      act(async () =>
        root.render(
          createElement(ConversationView, {
            snapshot: snapshot({ entries }),
            onLoadOlder: vi.fn(),
          }),
        ),
      );
    const message = (text: string) =>
      root.container.queryAll((n) => n.type === "Text" && n.children.join("") === text)[0];
    try {
      await show([entry(1)]);
      await show([entry(1), entry(2)]);
      const arrived = message("Message 2");
      expect(arrived).toBeDefined();
      // Re-rendered after the rise: the same row, not a new one that loses its state.
      vi.advanceTimersByTime(1000);
      await show([entry(1), entry(2)]);
      expect(message("Message 2")).toBe(arrived);
    } finally {
      await act(async () => root.unmount());
      vi.useRealTimers();
    }
  });

  it("remembers only the rows it still holds, however long the chat stays open", async () => {
    const root = createRoot();
    const show = (entries: ReturnType<typeof entry>[]) =>
      act(async () =>
        root.render(
          createElement(ConversationView, {
            snapshot: snapshot({ entries }),
            onLoadOlder: vi.fn(),
          }),
        ),
      );
    // A window of three rows sliding forward, as a long session's oldest rows are let go.
    for (let n = 1; n <= 40; n++) await show([entry(n), entry(n + 1), entry(n + 2)]);
    // The newest still rises; a row let go at the top and loaded again does not.
    await show([entry(40), entry(41), entry(42), entry(43)]);
    expect(risen(root)).toContain("Message 43");
    await show([entry(1), entry(40), entry(41), entry(42), entry(43)]);
    expect(risen(root)).not.toContain("Message 1");
    await act(async () => root.unmount());
  });

  it("counts new messages while you're scrolled up", async () => {
    const root = createRoot();
    const show = (entries: ReturnType<typeof entry>[]) =>
      act(async () =>
        root.render(
          createElement(ConversationView, {
            snapshot: snapshot({ entries }),
            onLoadOlder: vi.fn(),
          }),
        ),
      );
    await show([entry(1)]);
    const list = root.container.queryAll((n) => n.type === "FlatList")[0]!;
    const scroll = (y: number) =>
      act(async () =>
        list.props.onScroll({
          nativeEvent: {
            contentOffset: { y },
            contentSize: { height: 5000 },
            layoutMeasurement: { height: 800 },
          },
        }),
      );
    await scroll(400);
    const pill = () =>
      root.container.queryAll((n) => n.props.accessibilityLabel?.includes?.("latest"))[0];
    expect(pill()!.props.accessibilityLabel).toBe("Go to latest message");
    // A solid, bordered button at the right edge, clear of the middle of the rows.
    expect(pill()!.props.style).toMatchObject({ position: "absolute", right: 12, borderWidth: 1 });
    expect(pill()!.props.style).not.toHaveProperty("alignSelf");
    await show([entry(1), entry(2)]);
    await show([entry(1), entry(2), entry(3)]);
    expect(pill()!.props.accessibilityLabel).toBe("2 new messages, go to latest");
    expect(
      pill()!
        .queryAll((n) => n.type === "Text")[0]!
        .children.join(""),
    ).toBe("↓ 2 new");
    await scroll(0);
    expect(pill()).toBeUndefined();
    await act(async () => root.unmount());
  });

  it("updates the checklist in place: no rise and no new message as the agent ticks it", async () => {
    const todo = (n: number, done: number) => ({
      id: String(n).padStart(22, "0"),
      kind: "tool-call" as const,
      text: `Todos · ${done} of 2 done`,
      detail: done ? "✔ Write tests\n□ Ship" : "□ Write tests\n□ Ship",
      style: "checklist" as const,
    });
    const result = (n: number) => ({
      id: String(n).padStart(22, "0"),
      kind: "tool-result" as const,
      text: "Tool result",
    });
    const root = createRoot();
    const show = (entries: import("@shellbell/protocol").ConversationWireEntry[]) =>
      act(async () =>
        root.render(
          createElement(ConversationView, {
            snapshot: snapshot({ entries }),
            onLoadOlder: vi.fn(),
          }),
        ),
      );
    const first = [entry(1, "user"), todo(2, 0), result(3)];
    await show(first);
    const list = root.container.queryAll((n) => n.type === "FlatList")[0]!;
    // Scrolled up, where an arriving row would count as new.
    await act(async () =>
      list.props.onScroll({
        nativeEvent: {
          contentOffset: { y: 400 },
          contentSize: { height: 5000 },
          layoutMeasurement: { height: 800 },
        },
      }),
    );
    const checklist = () => root.container.queryAll((n) => n.props.testID === "plan-checklist");
    const keys = () => (list.props.data as { key: string }[]).map((row) => row.key);
    const before = keys();
    await show([...first, todo(4, 1), result(5)]);
    // The same row, now showing the newer list.
    expect(keys()).toEqual(before);
    expect(checklist()).toHaveLength(1);
    expect(
      checklist()[0]!
        .queryAll((n) => n.type === "Text")
        .some((n) => n.children.join("") === "Todos · 1 of 2 done"),
    ).toBe(true);
    expect(root.container.queryAll((n) => n.type === "RiseIn" && n.props.rise === true)).toEqual(
      [],
    );
    const pill = root.container.queryAll((n) => n.props.accessibilityLabel?.includes?.("latest"));
    expect(pill[0]!.props.accessibilityLabel).toBe("Go to latest message");
    await act(async () => root.unmount());
  });

  it("clears the new-messages button once the jump to the latest row is under way", async () => {
    vi.useFakeTimers();
    const root = createRoot();
    const show = (entries: ReturnType<typeof entry>[]) =>
      act(async () =>
        root.render(
          createElement(ConversationView, {
            snapshot: snapshot({ entries }),
            onLoadOlder: vi.fn(),
          }),
        ),
      );
    const list = () => root.container.queryAll((n) => n.type === "FlatList")[0]!;
    const event = (y: number) => ({
      nativeEvent: {
        contentOffset: { y },
        contentSize: { height: 5000 },
        layoutMeasurement: { height: 800 },
      },
    });
    const scroll = (y: number) => act(async () => list().props.onScroll(event(y)));
    const pill = () => root.container.queryAll((n) => n.props.testID === "latest-pill")[0];
    try {
      await show([entry(1)]);
      await scroll(900);
      await show([entry(1), entry(2)]);
      await show([entry(1), entry(2), entry(3)]);
      expect(pill()!.props.accessibilityLabel).toBe("2 new messages, go to latest");
      await act(async () => pill()!.props.onPress());
      expect(scrollToOffset).toHaveBeenLastCalledWith({ offset: 0, animated: true });
      expect(pill()).toBeUndefined();
      // The jump's own scroll events, part way down, and its final one never arriving.
      await scroll(600);
      await scroll(250);
      expect(pill()).toBeUndefined();
      // A reply landing while the list sits at the newest rows isn't counted as unseen.
      await show([entry(1), entry(2), entry(3), entry(4)]);
      expect(pill()).toBeUndefined();
      await act(async () => vi.advanceTimersByTime(2000));
      expect(pill()).toBeUndefined();
      // The slide's time is up with nothing saying it arrived: the list is put there.
      expect(scrollToOffset).toHaveBeenLastCalledWith({ offset: 0, animated: false });
      // Afterwards the owner scrolling up brings it back, with nothing counted yet.
      await act(async () => list().props.onScrollBeginDrag(event(250)));
      await scroll(700);
      expect(pill()!.props.accessibilityLabel).toBe("Go to latest message");
      // Coming to rest at the bottom clears it even if no scroll event said so.
      await act(async () => list().props.onMomentumScrollEnd(event(3)));
      expect(pill()).toBeUndefined();
    } finally {
      await act(async () => root.unmount());
      vi.useRealTimers();
    }
  });

  it("finishes a jump whose slide came to rest part way down a long chat", async () => {
    scrollToOffset.mockClear();
    const root = createRoot();
    await act(async () =>
      root.render(
        createElement(ConversationView, {
          snapshot: snapshot({ entries: [entry(1)] }),
          onLoadOlder: vi.fn(),
        }),
      ),
    );
    const list = () => root.container.queryAll((n) => n.type === "FlatList")[0]!;
    const event = (y: number) => ({
      nativeEvent: {
        contentOffset: { y },
        contentSize: { height: 90000 },
        layoutMeasurement: { height: 800 },
      },
    });
    const pill = () => root.container.queryAll((n) => n.props.testID === "latest-pill")[0];
    try {
      await act(async () => list().props.onScroll(event(60000)));
      await act(async () => pill()!.props.onPress());
      expect(scrollToOffset).toHaveBeenLastCalledWith({ offset: 0, animated: true });
      // It stopped among rows drawn as it passed, far from the newest, and the button is gone.
      await act(async () => list().props.onScroll(event(41000)));
      await act(async () => list().props.onMomentumScrollEnd(event(40000)));
      expect(scrollToOffset).toHaveBeenLastCalledWith({ offset: 0, animated: false });
      expect(pill()).toBeUndefined();
      // The owner scrolling up afterwards is theirs: nothing pulls the list back down.
      scrollToOffset.mockClear();
      await act(async () => list().props.onScrollBeginDrag(event(0)));
      await act(async () => list().props.onScroll(event(900)));
      await act(async () => list().props.onMomentumScrollEnd(event(900)));
      expect(scrollToOffset).not.toHaveBeenCalled();
      expect(pill()).toBeDefined();
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("knows it is at the newest row after a jump that ended without a word from the list", async () => {
    scrollToOffset.mockClear();
    const onLoadOlder = vi.fn();
    const root = createRoot();
    const show = (historyStatus: "idle" | "loading") =>
      act(async () =>
        root.render(
          createElement(ConversationView, {
            snapshot: snapshot({ entries: [entry(1)], historyStatus }),
            onLoadOlder,
          }),
        ),
      );
    await show("idle");
    const list = () => root.container.queryAll((n) => n.type === "FlatList")[0]!;
    const event = (y: number) => ({
      nativeEvent: {
        contentOffset: { y },
        contentSize: { height: 90000 },
        layoutMeasurement: { height: 800 },
      },
    });
    vi.useFakeTimers();
    try {
      // Near the oldest row, with an older page on its way.
      await act(async () => list().props.onScroll(event(88800)));
      await show("loading");
      onLoadOlder.mockClear();
      await act(async () =>
        root.container.queryAll((n) => n.props.testID === "latest-pill")[0]!.props.onPress(),
      );
      // The slide reaches the newest row and Android leaves out the last report of it.
      await act(async () => vi.advanceTimersByTime(1500));
      expect(scrollToOffset).toHaveBeenLastCalledWith({ offset: 0, animated: false });
      // The page comes: at the newest row, no older one is asked for.
      await show("idle");
      expect(onLoadOlder).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      await act(async () => root.unmount());
    }
  });

  it("finishes a jump whose slide came to rest just short of the newest row", async () => {
    scrollToOffset.mockClear();
    const root = createRoot();
    await act(async () =>
      root.render(
        createElement(ConversationView, {
          snapshot: snapshot({ entries: [entry(1)] }),
          onLoadOlder: vi.fn(),
        }),
      ),
    );
    const list = () => root.container.queryAll((n) => n.type === "FlatList")[0]!;
    const event = (y: number) => ({
      nativeEvent: {
        contentOffset: { y },
        contentSize: { height: 90000 },
        layoutMeasurement: { height: 800 },
      },
    });
    try {
      await act(async () => list().props.onScroll(event(50000)));
      await act(async () =>
        root.container.queryAll((n) => n.props.testID === "latest-pill")[0]!.props.onPress(),
      );
      // Near enough for the button to stay away, yet a short last message is still out of sight.
      await act(async () => list().props.onScroll(event(100)));
      await act(async () => list().props.onMomentumScrollEnd(event(100)));
      expect(scrollToOffset).toHaveBeenLastCalledWith({ offset: 0, animated: false });
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("shows the button again when a jump is caught part way and held", async () => {
    const root = createRoot();
    await act(async () =>
      root.render(
        createElement(ConversationView, {
          snapshot: snapshot({ entries: [entry(1)] }),
          onLoadOlder: vi.fn(),
        }),
      ),
    );
    const list = () => root.container.queryAll((n) => n.type === "FlatList")[0]!;
    const event = (y: number) => ({
      nativeEvent: {
        contentOffset: { y },
        contentSize: { height: 90000 },
        layoutMeasurement: { height: 800 },
      },
    });
    const pill = () => root.container.queryAll((n) => n.props.testID === "latest-pill")[0];
    try {
      await act(async () => list().props.onScroll(event(50000)));
      await act(async () => pill()!.props.onPress());
      expect(pill()).toBeUndefined();
      // A finger down on the moving list, held still: no scroll report follows.
      await act(async () => list().props.onScrollBeginDrag(event(30000)));
      expect(pill()).toBeDefined();
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("stops ignoring scroll events as soon as the owner drags during a jump", async () => {
    const root = createRoot();
    await act(async () =>
      root.render(
        createElement(ConversationView, {
          snapshot: snapshot({ entries: [entry(1)] }),
          onLoadOlder: vi.fn(),
        }),
      ),
    );
    const list = () => root.container.queryAll((n) => n.type === "FlatList")[0]!;
    const event = (y: number) => ({
      nativeEvent: {
        contentOffset: { y },
        contentSize: { height: 5000 },
        layoutMeasurement: { height: 800 },
      },
    });
    const pill = () => root.container.queryAll((n) => n.props.testID === "latest-pill")[0];
    await act(async () => list().props.onScroll(event(900)));
    await act(async () => pill()!.props.onPress());
    await act(async () => list().props.onScrollBeginDrag(event(800)));
    await act(async () => list().props.onScroll(event(1200)));
    expect(pill()).toBeDefined();
    await act(async () => root.unmount());
  });

  it("shows the terminal's latest lines under the running step until its result lands", async () => {
    const id = (n: number) => String(n).padStart(22, "0");
    const root = createRoot();
    const show = (entries: object[], liveTail: string[] | null) =>
      act(async () =>
        root.render(
          createElement(ConversationView, {
            snapshot: snapshot({ entries: entries as never }),
            onLoadOlder: vi.fn(),
            working: true,
            liveTail,
          }),
        ),
      );
    const call = { id: id(1), kind: "tool-call", text: "Bash · npm test" };
    await show([call], ["PASS a", "PASS b"]);
    const tail = () => root.container.queryAll((n) => n.props.testID === "live-tail")[0];
    expect(tail()!.props.accessibilityLabel).toBe("Latest output: PASS a. PASS b");
    expect(tail()!.props.style).toMatchObject({ opacity: 0.7 });
    await show([call, { id: id(2), kind: "tool-result", text: "Done" }], ["PASS a", "PASS b"]);
    expect(tail()).toBeUndefined();
    // Nothing to show, or hidden during a password prompt: no tail.
    await show([call], null);
    expect(tail()).toBeUndefined();
    await act(async () => root.unmount());
  });
});

it("lets the owner tap a choice of Codex's open question, once caught up, and retry a refusal", async () => {
  const question = {
    id: "q".padStart(22, "0"),
    kind: "question",
    text: "Which file name should I use?",
    options: ["a.txt", "b.txt"],
    reply: "message",
  };
  let went = false;
  const onPickAnswer = vi.fn(async () => went);
  const root = createRoot();
  const show = (overrides: Partial<MobileConversationSnapshot>) =>
    act(async () =>
      root.render(
        createElement(ConversationView, {
          snapshot: snapshot({ entries: [question] as never, ...overrides }),
          onLoadOlder: () => undefined,
          onPickAnswer,
        }),
      ),
    );
  const choice = (label: string) =>
    root.container.queryAll(
      (node) => node.props.accessibilityLabel === `Answer: ${label}` && !!node.props.onPress,
    )[0];
  // Still catching up: a reply not yet loaded may have answered it.
  await show({ caughtUp: false });
  expect(choice("a.txt")).toBeUndefined();
  await show({ caughtUp: true });
  // Refused: the choices come back to tap again.
  await act(async () => choice("b.txt")!.props.onPress());
  expect(onPickAnswer).toHaveBeenCalledWith("b.txt");
  expect(choice("a.txt")).toBeDefined();
  went = true;
  await act(async () => choice("a.txt")!.props.onPress());
  expect(choice("a.txt")).toBeUndefined();
  // Answered by a message of the owner's: no longer open.
  await show({
    entries: [question, { id: "u".padStart(22, "0"), kind: "user", text: "a.txt" }] as never,
  });
  expect(choice("b.txt")).toBeUndefined();
  // A question answered on the agent's menu never takes a tap here.
  await show({ entries: [{ ...question, reply: "menu" }] as never });
  expect(choice("a.txt")).toBeUndefined();
  await act(async () => root.unmount());
});

describe("terminal parity rows", () => {
  const id = (n: number) => String(n).padStart(22, "0");
  const words = (root: ReturnType<typeof createRoot>) =>
    root.container
      .queryAll((n) => n.type === "Text")
      .map((n) => n.children.filter((c) => typeof c === "string").join(""));
  async function shown(entries: import("@shellbell/protocol").ConversationWireEntry[], index = 0) {
    const { Row } = await import("../src/conversation/ConversationRows");
    const { conversationRows } = await import("../src/conversation/conversation-rows");
    const rows = conversationRows(entries);
    const root = createRoot();
    await act(async () => root.render(createElement(Row, { row: rows[index]!, live: false })));
    return root;
  }

  it("shows an edit's counts in its title and the agent's own patch over the call's diff", async () => {
    const root = await shown([
      { id: id(1), kind: "tool-call", text: "Edit · a.ts · +1 −1", detail: "-a\n+b" },
      { id: id(2), kind: "tool-result", text: "Tool result", detail: "@@ -3,1 +3,1 @@\n-a\n+b" },
    ]);
    const counts = root.container.queryAll(
      (n) => n.type === "Text" && n.children.join("") === "+1",
    );
    expect(counts).toHaveLength(1);
    expect(words(root)).toContain("−1");
    const step = root.container.queryAll(
      (n) => n.props.accessibilityLabel === "Edit · a.ts · +1 −1",
    )[0]!;
    await act(async () => step.props.onPress());
    const diffs = root.container.queryAll((n) => n.props.testID === "step-diff");
    expect(diffs).toHaveLength(1);
    expect(diffs[0]!.queryAll((n) => n.type === "Text").map((n) => n.children.join(""))).toEqual([
      "@@ -3,1 +3,1 @@",
      "-a",
      "+b",
    ]);
    await act(async () => root.unmount());
  });

  it("never shows another call's patch, and counts a write from the agent's own patch", async () => {
    // Parallel edits answered out of order: b's patch arrives first and pairs with a's call.
    const root = await shown([
      { id: id(1), kind: "tool-call", text: "Edit · a.ts · +1 −1", detail: "-a1\n+a2" },
      { id: id(2), kind: "tool-call", text: "Edit · b.ts · +1 −1", detail: "-b1\n+b2" },
      { id: id(3), kind: "tool-result", text: "Tool result", detail: "@@ -1,1 +1,1 @@\n-b1\n+b2" },
    ]);
    const header = root.container.queryAll(
      (n) => n.props.accessibilityState?.expanded === false,
    )[0]!;
    await act(async () => header.props.onPress());
    const a = root.container.queryAll(
      (n) => n.props.accessibilityLabel === "Edit · a.ts · +1 −1",
    )[0]!;
    await act(async () => a.props.onPress());
    const lines = root.container
      .queryAll((n) => n.props.testID === "step-diff")
      .flatMap((diff) => diff.queryAll((n) => n.type === "Text").map((n) => n.children.join("")));
    expect(lines).toEqual(["-a1", "+a2"]);
    await act(async () => root.unmount());
    const write = await shown([
      { id: id(1), kind: "tool-call", text: "Write · c.ts · +3", detail: "+x\n+y2\n+z" },
      {
        id: id(2),
        kind: "tool-result",
        text: "Tool result",
        detail: "@@ -1,3 +1,3 @@\n x\n-y\n+y2\n z",
      },
    ]);
    expect(
      write.container.queryAll((n) => n.props.accessibilityLabel === "Write · c.ts · +1 −1"),
    ).toHaveLength(1);
    await act(async () => write.unmount());
  });

  it("bounds a long diff with a show-all control", async () => {
    const detail = Array.from({ length: 120 }, (_, i) => `+line ${i}`).join("\n");
    const root = await shown([
      { id: id(1), kind: "tool-call", text: "Write · a.ts · +120", detail },
    ]);
    const step = root.container.queryAll(
      (n) => n.props.accessibilityLabel === "Write · a.ts · +120",
    )[0]!;
    await act(async () => step.props.onPress());
    const diff = () => root.container.queryAll((n) => n.props.testID === "step-diff")[0]!;
    expect(diff().queryAll((n) => n.type === "Text")).toHaveLength(80);
    const more = words(root).find((text) => text.includes("[show all]"));
    expect(more).toBe("… +40 lines [show all]");
    const button = root.container.queryAll(
      (n) => n.type === "Pressable" && n.props.accessibilityLabel === "Show all 120 lines",
    )[0]!;
    await act(async () => button.props.onPress());
    expect(diff().queryAll((n) => n.type === "Text")).toHaveLength(120);
    await act(async () => root.unmount());
  });

  it("shows a plan as a readable card", async () => {
    const root = await shown([
      { id: id(1), kind: "plan", text: "# Ship it\n\n1. Test\n2. Release" },
    ]);
    const card = root.container.queryAll((n) => n.props.testID === "plan-card");
    expect(card).toHaveLength(1);
    expect(words(root)).toEqual(expect.arrayContaining(["Plan", "Ship it", "Test", "Release"]));
    await act(async () => root.unmount());
  });

  it("shows a Claude todo list as the shared checklist with marks a screen reader reads", async () => {
    const root = await shown([
      {
        id: id(1),
        kind: "tool-call",
        text: "Todos · 1 of 3 done",
        detail: "✔ Write tests\n◐ Building it\n□ Ship",
        style: "checklist",
      },
      { id: id(2), kind: "tool-result", text: "Tool result" },
    ]);
    expect(root.container.queryAll((n) => n.props.testID === "plan-checklist")).toHaveLength(1);
    const labels = root.container
      .queryAll((n) => typeof n.props.accessibilityLabel === "string")
      .map((n) => n.props.accessibilityLabel);
    expect(labels).toEqual(
      expect.arrayContaining(["Done: Write tests", "In progress: Building it", "To do: Ship"]),
    );
    expect(words(root)).toEqual(expect.arrayContaining(["✔", "◐", "□", "Todos · 1 of 3 done"]));
    await act(async () => root.unmount());
  });

  it("styles errors as errors and opens a notice's whole output", async () => {
    const root = await shown([{ id: id(1), kind: "status", text: "API Error: 529", failed: true }]);
    const error = root.container.queryAll((n) => n.props.testID === "error-notice");
    expect(error).toHaveLength(1);
    expect(
      root.container.queryAll((n) => n.props.accessibilityLabel === "Error: API Error: 529"),
    ).toHaveLength(1);
    await act(async () => root.unmount());
    const output = await shown([
      {
        id: id(1),
        kind: "status",
        text: "Context",
        detail: "Context\nrow 2\nrow 3",
        collapsed: true,
      },
    ]);
    expect(words(output)).not.toContain("Context\nrow 2\nrow 3");
    const notice = output.container.queryAll(
      (n) => n.props.accessibilityState?.expanded === false,
    )[0]!;
    // A compact row that still takes a full tap.
    expect(
      notice.props.style.minHeight + notice.props.hitSlop.top + notice.props.hitSlop.bottom,
    ).toBe(44);
    await act(async () => notice.props.onPress());
    expect(words(output)).toContain("Context\nrow 2\nrow 3");
    await act(async () => output.unmount());
  });

  it("shows how a subagent finished under its step", async () => {
    const root = await shown([
      { id: id(1), kind: "tool-call", text: "Agent · Explore: Find it", detail: "Look" },
      {
        id: id(2),
        kind: "tool-result",
        text: "Done (12 tool uses · 45.1k tokens · 1m 3s)",
        detail: "Found it",
      },
    ]);
    expect(words(root)).toContain("Done (12 tool uses · 45.1k tokens · 1m 3s)");
    await act(async () => root.unmount());
  });
});

it("keeps the running step live when the newest checklist sits below its work", async () => {
  const id = (n: number) => String(n).padStart(22, "0");
  const root = createRoot();
  await act(async () =>
    root.render(
      createElement(ConversationView, {
        snapshot: snapshot({
          entries: [
            {
              id: id(1),
              kind: "tool-call",
              text: "Todos · 0 of 1 done",
              detail: "◐ Test",
              style: "checklist",
            },
            { id: id(2), kind: "tool-result", text: "Tool result" },
            { id: id(3), kind: "tool-call", text: "Bash · npm test" },
          ],
        }),
        onLoadOlder: vi.fn(),
        working: true,
      }),
    ),
  );
  expect(root.container.queryAll((n) => n.props.testID === "plan-checklist")).toHaveLength(1);
  // The work card above the checklist still reads as running its newest step.
  const shown = root.container
    .queryAll((n) => n.type === "Text")
    .map((n) => n.children.filter((c) => typeof c === "string").join(""));
  expect(shown).toContain(" · npm test…");
  await act(async () => root.unmount());
});

it("shows the newest plan as a checklist, an error notice, and a failed step's diff", async () => {
  const { Row } = await import("../src/conversation/ConversationRows");
  const { conversationRows } = await import("../src/conversation/conversation-rows");
  const id = (n: number) => String(n).padStart(22, "0");
  const rows = conversationRows([
    { id: id(1), kind: "tool-call", text: "Updated Plan", detail: "□ Old", style: "checklist" },
    { id: id(2), kind: "tool-result", text: "Tool result" },
    {
      id: id(3),
      kind: "tool-call",
      text: "Updated Plan",
      detail: "Almost done\n\n✔ Read\n◐ Fix",
      style: "checklist",
    },
    { id: id(4), kind: "tool-result", text: "Tool result" },
    {
      id: id(5),
      kind: "group",
      text: "Edit · a.ts (+1 −1)",
      detail: "@@ -1 +1 @@\n-old\n+new",
      failed: true,
    },
    { id: id(6), kind: "status", text: "You've hit your usage limit.", failed: true },
  ]);
  expect(rows.map((row) => row.kind)).toEqual(["work", "checklist", "notice"]);
  const root = createRoot();
  const texts = () =>
    root.container
      .queryAll((n) => n.type === "Text")
      .map((n) => n.children.filter((c) => typeof c === "string").join(""));
  await act(async () => root.render(createElement(Row, { row: rows[1]!, live: false })));
  expect(root.container.queryAll((n) => n.props.testID === "plan-checklist")).toHaveLength(1);
  expect(texts()).toEqual(["Updated Plan", "Almost done", "✔", "Read", "◐", "Fix"]);
  await act(async () => root.render(createElement(Row, { row: rows[0]!, live: false })));
  const step = root.container.queryAll(
    (n) => n.props.accessibilityLabel === "Edit · a.ts (+1 −1), failed",
  )[0]!;
  await act(async () => step.props.onPress());
  expect(root.container.queryAll((n) => n.props.testID === "step-diff")).toHaveLength(1);
  await act(async () => root.render(createElement(Row, { row: rows[2]!, live: false })));
  expect(root.container.queryAll((n) => n.props.testID === "error-notice")).toHaveLength(1);
  expect(texts()).toEqual(["■ You've hit your usage limit."]);
  await act(async () => root.unmount());
});

describe("running and background steps", () => {
  const id = (n: number) => String(n).padStart(22, "0");
  const render = async (
    entries: import("@shellbell/protocol").ConversationWireEntry[],
    turn: { working: boolean; idle: boolean },
  ) => {
    const { Row } = await import("../src/conversation/ConversationRows");
    const { TurnContext } = await import("../src/conversation/chat-context");
    const { conversationRows } = await import("../src/conversation/conversation-rows");
    const row = conversationRows(entries).find((r) => r.kind === "work")!;
    const root = createRoot();
    await act(async () =>
      root.render(
        createElement(
          TurnContext.Provider,
          { value: turn },
          createElement(Row, { row, live: true }),
        ),
      ),
    );
    const texts = () =>
      root.container.queryAll((n) => n.type === "Text").map((n) => n.children.join(""));
    const labels = () =>
      root.container
        .queryAll((n) => typeof n.props.accessibilityLabel === "string")
        .map((n) => n.props.accessibilityLabel as string);
    return { root, texts, labels };
  };

  it("shows a running command with how long it has run, from when its call was recorded", async () => {
    const at = Date.now() - 65_000;
    const { root, texts, labels } = await render(
      [{ id: id(1), kind: "tool-call", text: "Bash · sleep 300", at }],
      { working: true, idle: false },
    );
    expect(root.container.queryAll((n) => n.type === "BreathingDot")).toHaveLength(1);
    expect(texts()).toContain(" · 1m 05s");
    expect(labels()).toContain("Bash · sleep 300, running, 1m 05s");
    await act(async () => root.unmount());
  });

  it("reads a lone running command with its time, not cut short with `…`", async () => {
    const timed = await render(
      [{ id: id(1), kind: "tool-call", text: "Bash · sleep 40", at: Date.now() - 25_000 }],
      { working: true, idle: false },
    );
    const all = timed.texts().join("\n");
    expect(all).toContain(" · sleep 40");
    expect(all).toContain(" · 25s");
    expect(all).not.toContain("sleep 40…");
    expect(timed.labels()).toContain("Bash · sleep 40, running, 25s");
    await act(async () => timed.root.unmount());
    // Must not fire: with no time to show, running still reads `…`.
    const untimed = await render([{ id: id(1), kind: "tool-call", text: "Bash · sleep 40" }], {
      working: true,
      idle: false,
    });
    expect(untimed.texts().join("\n")).toContain("sleep 40…");
    await act(async () => untimed.root.unmount());
  });

  it("keeps a running group's title apart from its time and count", async () => {
    const at = Date.now() - 28_000;
    const { root } = await render(
      [
        { id: id(1), kind: "tool-call", text: "Bash · pnpm typecheck", at },
        { id: id(2), kind: "tool-call", text: "Read · ~/logs/evidence/mt-b84.png", at },
      ],
      { working: true, idle: false },
    );
    const flat = (n: { children: unknown[] }): string =>
      n.children.map((c) => (typeof c === "string" ? c : flat(c as never))).join("");
    // The file's own piece is cut on its own; the time and count stand apart after it.
    const [path] = root.container.queryAll((n) => n.props.testID === "step-path");
    const pieces = path!.children.map((c) => flat(c as never));
    expect(pieces.at(-1)).toBe(" · 28s · 1\u00a0more running");
    expect(pieces.join("")).not.toMatch(/png…?28s/);
    await act(async () => root.unmount());
  });

  it("reads a card's running step, its time and what else runs to a screen reader", async () => {
    const at = Date.now() - 28_000;
    const running = await render(
      [
        { id: id(1), kind: "tool-call", text: "Bash · pnpm typecheck", at },
        { id: id(2), kind: "tool-call", text: "Read · notes.md", at },
      ],
      { working: true, idle: false },
    );
    const header = () =>
      running.root.container.queryAll((n) => n.props.accessibilityState?.expanded === false)[0]!;
    expect(header().props.accessibilityLabel).toBe("Read · notes.md, running, 28s, 1 more running");
    await act(async () => running.root.unmount());
    // Done, its summary says what still runs in the background, as the card shows.
    const done = await render(
      [
        { id: id(1), kind: "tool-call", text: "Bash · sleep 8", at },
        {
          id: id(2),
          kind: "tool-result",
          text: "Running in the background",
          job: "jobAAAAAAAAA",
          jobState: "started",
        },
        { id: id(3), kind: "tool-call", text: "Read · notes.md", at },
        { id: id(4), kind: "tool-result", text: "Read 2 lines", failed: true },
      ],
      { working: false, idle: true },
    );
    const card = done.root.container.queryAll(
      (n) => n.props.accessibilityState?.expanded === false,
    )[0]!;
    expect(card.props.accessibilityLabel).toMatch(/, 1 in the background, 1 failed$/);
    expect(card.props.accessibilityLabel).not.toContain("running");
    await act(async () => done.root.unmount());
  });

  it("says a call has no result once the agent is idle, without a spinner", async () => {
    const { root, texts, labels } = await render(
      [{ id: id(1), kind: "tool-call", text: "Bash · sleep 300", at: Date.now() }],
      { working: false, idle: true },
    );
    expect(root.container.queryAll((n) => n.type === "BreathingDot")).toHaveLength(0);
    expect(texts()).toContain(" (no result)");
    expect(labels()).toContain("Bash · sleep 300, no result");
    await act(async () => root.unmount());
  });

  it("shows a background shell running there, then how it ended", async () => {
    const started = [
      { id: id(1), kind: "tool-call" as const, text: "Bash · sleep 8", at: Date.now() - 3_000 },
      {
        id: id(2),
        kind: "tool-result" as const,
        text: "Running in the background",
        job: "jobAAAAAAAAA",
        jobState: "started" as const,
      },
    ];
    const running = await render(started, { working: false, idle: true });
    expect(running.root.container.queryAll((n) => n.type === "BreathingDot")).toHaveLength(1);
    expect(running.texts()).toContain("Running in the background · 3s");
    expect(running.labels()).toContain("Bash · sleep 8, running in the background, 3s");
    await act(async () => running.root.unmount());
    const ended = await render(
      [
        ...started,
        {
          id: id(3),
          kind: "status",
          text: "Background command completed",
          job: "jobAAAAAAAAA",
          jobState: "finished",
        },
      ],
      { working: false, idle: true },
    );
    expect(ended.root.container.queryAll((n) => n.type === "BreathingDot")).toHaveLength(0);
    expect(ended.texts()).toContain("Finished in the background");
    await act(async () => ended.root.unmount());
  });

  it("lists what still runs in the background under the chat, with how long each has run", async () => {
    const root = createRoot();
    const at = Date.now() - 374_000;
    const entries = [
      { id: id(1), kind: "tool-call" as const, text: "Subagent · researcher — Audit #1", at },
      {
        id: id(2),
        kind: "tool-result" as const,
        text: "Running in the background",
        job: "jobAAAAAAAAA",
        jobState: "started" as const,
      },
      { id: id(3), kind: "tool-call" as const, text: "Agent · b" },
      {
        id: id(4),
        kind: "tool-result" as const,
        text: "Running in the background",
        job: "jobBBBBBBBBB",
        jobState: "started" as const,
      },
      {
        id: id(5),
        kind: "status" as const,
        text: "Agent b completed",
        job: "jobBBBBBBBBB",
        jobState: "finished" as const,
      },
    ];
    const strip = () => root.container.queryAll((n) => n.props.testID === "background-work");
    const flat = (n: { children: unknown[] }): string =>
      n.children.map((c) => (typeof c === "string" ? c : flat(c as never))).join("");
    // Each item's parts: its marker, its title, its time, and what it does now under them.
    const lines = () =>
      root.container
        .queryAll((n) => n.props.testID === "running-item")
        .map((n) =>
          n
            .queryAll((t) => t.type === "Text")
            .map((t) => flat(t))
            .join(" | "),
        );
    const toggle = () =>
      root.container.queryAll((n) => n.props.testID === "background-work-toggle")[0];
    // One running item shows as its own line.
    await act(async () =>
      root.render(
        createElement(ConversationView, { snapshot: snapshot({ entries }), onLoadOlder: vi.fn() }),
      ),
    );
    expect(lines()).toEqual(["◌ | Subagent · researcher — Audit #1 | 6m 14s"]);
    expect(toggle()).toBeUndefined();
    // Read as what runs, never with its ticking time, and not announced on every tick.
    expect(strip()[0]!.props.accessibilityLabel).toBe(
      "1 running in the background: Subagent · researcher — Audit #1",
    );
    expect(strip()[0]!.props.accessibilityLiveRegion).toBeUndefined();
    await act(async () =>
      root.render(
        createElement(ConversationView, {
          snapshot: snapshot({ entries }),
          onLoadOlder: vi.fn(),
          screenBackground: 3,
        }),
      ),
    );
    // More than one: a count that opens into the list. The footer counts two more than named.
    expect(flat(strip()[0]!)).toBe("◌ 3 running\u00a0[+]");
    expect(toggle()!.props.accessibilityLabel).toBe("3 running in the background");
    // The ticking list has no live region; only the count's toggle does, and it is a full target.
    expect(strip()[0]!.props.accessibilityLiveRegion).toBeUndefined();
    expect(toggle()!.props.accessibilityLiveRegion).toBe("polite");
    expect(toggle()!.props.style).toMatchObject({ minHeight: 44 });
    await act(async () => toggle()!.props.onPress());
    expect(lines()).toEqual(["◌ | Subagent · researcher — Audit #1 | 6m 14s"]);
    expect(flat(strip()[0]!)).toContain("2 more running in the background");
    // A finished command never stays in the strip.
    await act(async () =>
      root.render(
        createElement(ConversationView, {
          snapshot: snapshot({ entries: entries.slice(2) }),
          onLoadOlder: vi.fn(),
        }),
      ),
    );
    expect(strip()).toHaveLength(0);
    await act(async () => root.unmount());
  });

  it("lists every subagent and schedule agy's tray shows, with what each does now", async () => {
    const { readRunningTray } = await import("../src/conversation/agentStatus");
    const root = createRoot();
    const at = Date.now() - 90_000;
    const entries = [
      {
        id: id(1),
        kind: "tool-call" as const,
        text: "Subagent · Data Integrity Red Teamer (data-integrity-red-teamer) — Audit #160…",
        at,
      },
      {
        id: id(2),
        kind: "tool-result" as const,
        text: "Running in the background",
        job: "child-1",
        jobState: "started" as const,
      },
    ];
    const screen = [
      "✦ Both pods are running.",
      "",
      "● Agent(data-integrity-red-teamer: Audit #160 …) · Gemini Neon  Running command · 6m14s",
      "● Agent(surveillance-funding-investigator: Draft SURV-09) · Gemini Neon  Reading files",
      "● [12:23:26] cron (every 20 minutes) running",
      "● [12:40:02] cron (hourly) running",
      "● Gemini Neon · medium │ 41% │ ~/money-talks main",
    ];
    const render = (rows: string[]) =>
      act(async () =>
        root.render(
          createElement(ConversationView, {
            snapshot: snapshot({ entries }),
            onLoadOlder: vi.fn(),
            agent: "agy",
            screenRunning: readRunningTray("agy", rows),
          }),
        ),
      );
    const flat = (n: { children: unknown[] }): string =>
      n.children.map((c) => (typeof c === "string" ? c : flat(c as never))).join("");
    // Each item's parts: its marker, its title, its time, and what it does now under them.
    const lines = () =>
      root.container
        .queryAll((n) => n.props.testID === "running-item")
        .map((n) =>
          n
            .queryAll((t) => t.type === "Text")
            .map((t) => flat(t))
            .join(" | "),
        );
    const toggle = () =>
      root.container.queryAll((n) => n.props.testID === "background-work-toggle")[0];
    await render(screen);
    expect(flat(toggle()!)).toBe("◌ 4 running\u00a0[+]");
    expect(lines()).toEqual([]);
    await act(async () => toggle()!.props.onPress());
    expect(lines()).toEqual([
      // The recorded call keeps its own title and start, with the tray's activity.
      "◌ | Subagent · Data Integrity Red Teamer (data-integrity-red-teamer) — Audit #160… | 1m 30s | Running command",
      "◌ | Subagent · surveillance-funding-investigator — Draft SURV-09 | Reading files",
      "◌ | Schedule · cron (every 20 minutes)",
      "◌ | Schedule · cron (hourly)",
    ]);
    // To a screen reader each line is one stop: what runs and what it does, without its marker
    // or its ticking time.
    expect(
      root.container
        .queryAll((n) => n.props.testID === "running-item")
        .map((n) => [n.props.accessible, n.props.accessibilityLabel]),
    ).toEqual([
      [
        true,
        "Subagent · Data Integrity Red Teamer (data-integrity-red-teamer) — Audit #160…, Running command",
      ],
      [true, "Subagent · surveillance-funding-investigator — Draft SURV-09, Reading files"],
      [true, "Schedule · cron (every 20 minutes)"],
      [true, "Schedule · cron (hourly)"],
    ]);
    // A schedule cancelled leaves the tray, and the strip with it.
    await render(screen.filter((line) => !line.includes("hourly")));
    expect(lines()).toHaveLength(3);
    await act(async () => root.unmount());
  });

  it("shows a subagent's activity inline and in the strip, and both leave together", async () => {
    const { readRunningTray } = await import("../src/conversation/agentStatus");
    const root = createRoot();
    const at = Date.now() - 95_000;
    const started = [
      {
        id: id(1),
        kind: "tool-call" as const,
        text: "Subagent · Civic Researcher (civic-researcher) — Data audit",
        at,
      },
      {
        id: id(2),
        kind: "tool-result" as const,
        text: "Running in the background",
        job: "child-1",
        jobState: "started" as const,
      },
    ];
    const ended = [
      ...started,
      {
        id: id(3),
        kind: "status" as const,
        text: "Civic Researcher replied",
        job: "child-1",
        jobState: "finished" as const,
      },
    ];
    // The tray cuts the title open inside its own brackets; the activity still reads.
    const tray = readRunningTray("agy", [
      "● Agent(civic-researcher: Civic Researcher (Dat...) · Gemini Neon  Initial numerical checks · 1m35s",
    ]);
    const render = (entries: typeof ended | typeof started) =>
      act(async () =>
        root.render(
          createElement(ConversationView, {
            snapshot: snapshot({ entries }),
            onLoadOlder: vi.fn(),
            agent: "agy",
            working: true,
            screenRunning: tray,
          }),
        ),
      );
    const texts = () =>
      root.container
        .queryAll((n) => n.type === "Text")
        .map((n) => n.children.filter((c) => typeof c === "string").join(""));
    const strip = () => root.container.queryAll((n) => n.props.testID === "running-item");
    await render(started);
    expect(texts()).toContain("Running in the background · Initial numerical checks · 1m 35s");
    expect(strip()).toHaveLength(1);
    expect(
      root.container.queryAll((n) => n.props.testID === "running-activity")[0]!.children,
    ).toEqual(["Initial numerical checks"]);
    // Ended in Chat's rows while the tray still lists it: gone from both at once.
    await render(ended);
    expect(texts()).toContain("Finished in the background");
    expect(texts().join("\n")).not.toContain("Initial numerical checks");
    expect(strip()).toHaveLength(0);
    await act(async () => root.unmount());
  });

  it("caps the open strip and keeps the jump button above it", async () => {
    const root = createRoot();
    const entries = [1, 2, 3, 4, 5, 6].flatMap((n) => [
      { id: id(n * 2), kind: "tool-call" as const, text: `Bash · sleep ${n}`, at: Date.now() },
      {
        id: id(n * 2 + 1),
        kind: "tool-result" as const,
        text: "Running in the background",
        job: `job${n}AAAAAAAA`,
        jobState: "started" as const,
      },
    ]);
    await act(async () =>
      root.render(
        createElement(ConversationView, { snapshot: snapshot({ entries }), onLoadOlder: vi.fn() }),
      ),
    );
    const find = (testID: string) => root.container.queryAll((n) => n.props.testID === testID)[0];
    await act(async () => find("background-work-toggle")!.props.onPress());
    // Its place takes at most two fifths of the chat; the list inside scrolls.
    expect(find("running-now-slot")!.props.style).toMatchObject({ maxHeight: "40%" });
    expect(find("background-work-list")!.type).toBe("ScrollView");
    expect(find("background-work-list")!.props.style).toMatchObject({ flexShrink: 1 });
    await act(async () =>
      find("running-now-slot")!.props.onLayout({ nativeEvent: { layout: { height: 180 } } }),
    );
    const list = root.container.queryAll((n) => n.type === "FlatList")[0]!;
    await act(async () =>
      list.props.onScroll({
        nativeEvent: {
          contentOffset: { y: 900 },
          contentSize: { height: 5000 },
          layoutMeasurement: { height: 800 },
        },
      }),
    );
    expect(find("latest-pill")!.props.style).toMatchObject({ bottom: 192 });
    // Closed, the strip is one line and the button follows it down.
    await act(async () => find("background-work-toggle")!.props.onPress());
    await act(async () =>
      find("running-now-slot")!.props.onLayout({ nativeEvent: { layout: { height: 28 } } }),
    );
    expect(find("latest-pill")!.props.style).toMatchObject({ bottom: 40 });
    await act(async () => root.unmount());
  });

  it("shows agy's summarized thinking as its own row between calls", async () => {
    const root = createRoot();
    const entries = [
      { id: id(1), kind: "tool-call" as const, text: "Run command · ls" },
      { id: id(2), kind: "tool-result" as const, text: "Tool result" },
      {
        id: id(3),
        kind: "group" as const,
        text: "Thinking · 7.1s · Weighing the parser",
        detail: "Weighing the parser change.",
        collapsed: true,
      },
      { id: id(4), kind: "tool-call" as const, text: "Run command · npm test" },
      { id: id(5), kind: "tool-result" as const, text: "Tool result" },
    ];
    await act(async () =>
      root.render(
        createElement(ConversationView, {
          snapshot: snapshot({ entries }),
          onLoadOlder: vi.fn(),
          agent: "agy",
          idle: true,
        }),
      ),
    );
    // Three single steps, none folded into a card's count.
    expect(root.container.queryAll((n) => n.props.testID === "work-step")).toHaveLength(3);
    expect(root.container.queryAll((n) => n.props.testID === "work-card")).toHaveLength(0);
    const labels = root.container
      .queryAll((n) => typeof n.props.accessibilityLabel === "string")
      .map((n) => n.props.accessibilityLabel as string);
    expect(labels).toContain("Thinking · 7.1s · Weighing the parser");
    await act(async () => root.unmount());
  });
});

describe("phone and tablet widths", () => {
  const id = (n: number) => String(n).padStart(22, "0");
  /** Every fixed width in a rendered tree: none may be a phone's, so a tablet's room is used. */
  const fixedWidths = (root: ReturnType<typeof createRoot>) =>
    root.container
      .queryAll((n) => !!n.props.style)
      .flatMap((n) => {
        const style = [n.props.style].flat(Infinity).filter(Boolean) as Record<string, unknown>[];
        return style.flatMap((part) =>
          ["width", "minWidth"].map((key) => part[key]).filter((v) => typeof v === "number"),
        );
      }) as number[];

  it("centres rows and the strip in one capped column, with no fixed phone widths", async () => {
    const { tokens } = await import("../src/theme/tokens");
    const root = createRoot();
    const entries = [
      { id: id(1), kind: "user" as const, text: "Check it" },
      { id: id(2), kind: "assistant" as const, text: "A long reply. ".repeat(80) },
      { id: id(3), kind: "tool-call" as const, text: "Bash · sleep 9", at: Date.now() },
      {
        id: id(4),
        kind: "tool-result" as const,
        text: "Running in the background",
        job: "jobAAAAAAAAAA",
        jobState: "started" as const,
      },
    ];
    await act(async () =>
      root.render(
        createElement(ConversationView, { snapshot: snapshot({ entries }), onLoadOlder: vi.fn() }),
      ),
    );
    const column = { width: "100%", maxWidth: tokens.readingWidth, alignSelf: "center" };
    const rises = root.container.queryAll((n) => n.type === "RiseIn");
    expect(rises.length).toBe(3);
    for (const rise of rises) {
      const cell = rise.children[0];
      expect(typeof cell === "string" ? null : cell?.props.style).toMatchObject(column);
    }
    expect(
      root.container.queryAll((n) => n.props.testID === "running-now-slot")[0]!.props.style,
    ).toMatchObject(column);
    // A phone of 360 and a tablet of 1200 both fit: nothing is fixed wider than a marker.
    expect(Math.max(0, ...fixedWidths(root))).toBeLessThanOrEqual(64);
    // The column is narrower than a tablet and wider than a phone, so phones are unchanged.
    expect(tokens.readingWidth).toBeGreaterThan(600);
    expect(tokens.readingWidth).toBeLessThan(1024);
    await act(async () => root.unmount());
  });
});

it("names Claude and Codex in what the owner told them instead, not 'the agent'", async () => {
  const entries = [
    { id: "1".padStart(22, "0"), kind: "tool-call", text: "Bash · rm -rf build" },
    {
      id: "2".padStart(22, "0"),
      kind: "tool-result",
      text: "Declined",
      declined: true,
      detail: "rejected",
    },
    { id: "3".padStart(22, "0"), kind: "user", text: "Keep it", declined: true },
  ] as MobileConversationSnapshot["entries"];
  const caption = (root: ReturnType<typeof createRoot>) =>
    root.container
      .queryAll((n) => typeof n.props.accessibilityLabel === "string")
      .map((n) => n.props.accessibilityLabel as string)
      .find((label) => label.startsWith("You, told"));
  for (const [agent, name] of [
    ["claude", "Claude"],
    ["codex", "Codex"],
    ["agy", "Antigravity"],
  ] as const) {
    const root = createRoot();
    await act(async () =>
      root.render(
        createElement(ConversationView, {
          snapshot: snapshot({ entries }),
          onLoadOlder: vi.fn(),
          agent,
        }),
      ),
    );
    expect(caption(root)).toBe(`You, told ${name} instead: Keep it`);
    await act(async () => root.unmount());
  }
  // Must not fire: an agent the phone can't name still reads "the agent".
  const root = createRoot();
  await act(async () =>
    root.render(
      createElement(ConversationView, {
        snapshot: snapshot({ entries }),
        onLoadOlder: vi.fn(),
        agent: "unknown",
      }),
    ),
  );
  expect(caption(root)).toBe("You, told the agent instead: Keep it");
  await act(async () => root.unmount());
});

it("shows a send's receipt under the owner's message it is for, not after newer rows", async () => {
  const root = createRoot();
  const id = (n: number) => String(n).padStart(22, "0");
  const entries = [
    { id: id(1), kind: "user", text: "hello" },
    { id: id(2), kind: "user", text: "typed on the computer" },
  ] as MobileConversationSnapshot["entries"];
  await act(async () =>
    root.render(
      createElement(ConversationView, {
        snapshot: snapshot({ entries }),
        onLoadOlder: () => {},
        receipt: createElement("Receipt"),
        receiptUnder: id(1),
      }),
    ),
  );
  // Inverted: the newest row first, then the owner's message with its receipt under it.
  const rows = root.container.queryAll((node) => node.type === "RiseIn");
  expect(root.container.queryAll((node) => node.type === "Receipt")).toHaveLength(1);
  expect(rows[1]!.queryAll((node) => node.type === "Receipt")).toHaveLength(1);
  await act(async () => root.unmount());
});

it("opens a read step's file from its row when there is nothing to expand", async () => {
  const open = vi.fn();
  const root = createRoot();
  const entries = [
    { id: "1".padStart(22, "0"), kind: "assistant", text: "Looking" },
    { id: "2".padStart(22, "0"), kind: "tool-call", text: "Read · src/app.ts" },
    { id: "3".padStart(22, "0"), kind: "assistant", text: "Done" },
  ];
  await act(async () =>
    root.render(
      createElement(ConversationView, {
        snapshot: snapshot({ entries } as never),
        onLoadOlder: () => {},
        files: { relative: true, open },
      }),
    ),
  );
  const row = root.container.queryAll(
    (node) => node.type === "Pressable" && node.props.accessibilityRole === "link",
  )[0]!;
  expect(row.props.accessibilityLabel).toContain("src/app.ts");
  await act(async () => row.props.onPress());
  expect(open).toHaveBeenCalledWith({ path: "src/app.ts" });
});

it("opens again where the owner was, with the same card open", async () => {
  const id = (n: number) => String(n).padStart(22, "0");
  const entries = Array.from({ length: 30 }, (_, i) => ({
    id: id(i),
    kind: i === 4 ? ("tool-call" as const) : i % 2 ? ("assistant" as const) : ("user" as const),
    text: i === 4 ? "Bash" : `Message ${i}`,
    ...(i === 4 && { detail: "ls -la" }),
  }));
  const place = newReadingPlace();
  const mount = async () => {
    const root = createRoot();
    await act(async () =>
      root.render(
        createElement(ConversationView, {
          snapshot: snapshot({ entries }),
          onLoadOlder: vi.fn(),
          place,
        }),
      ),
    );
    const find = (type: string) => root.container.queryAll((node) => node.type === type);
    return { root, list: () => find("FlatList")[0]!, pressables: () => find("Pressable") };
  };
  const card = (view: Awaited<ReturnType<typeof mount>>) =>
    view.pressables().find((node) => node.props.accessibilityState?.expanded !== undefined)!;

  const first = await mount();
  expect(first.list().props.contentOffset).toBeUndefined();
  await act(async () => card(first).props.onPress());
  expect(card(first).props.accessibilityState.expanded).toBe(true);
  await act(async () => {
    first.list().props.onViewableItemsChanged({ viewableItems: [{ index: 12 }, { index: 19 }] });
    first.list().props.onScroll({
      nativeEvent: {
        contentOffset: { y: 1800 },
        contentSize: { height: 4000 },
        layoutMeasurement: { height: 800 },
      },
    });
    // The list's reports are spaced out: only the end of the scroll says where it stopped.
    first.list().props.onMomentumScrollEnd({ nativeEvent: { contentOffset: { y: 1890 } } });
  });
  await act(async () => first.root.unmount());

  const again = await mount();
  expect(again.list().props.contentOffset).toEqual({ x: 0, y: 1890 });
  expect(again.list().props.initialNumToRender).toBeGreaterThanOrEqual(20);
  expect(card(again).props.accessibilityState.expanded).toBe(true);
});

it("keeps the title of a step in place when it opens or closes, and what is below at Show less", async () => {
  const code = Array.from({ length: 60 }, (_, i) => `const n${i} = ${i};`).join("\n");
  const root = createRoot();
  await act(async () =>
    root.render(
      createElement(ConversationView, {
        snapshot: snapshot({
          entries: [
            { id: "1".padStart(22, "0"), kind: "user", text: "Go" },
            { id: "2".padStart(22, "0"), kind: "tool-call", text: "Bash", detail: "ls -la" },
            {
              id: "3".padStart(22, "0"),
              kind: "assistant",
              text: `Look:\n\n\`\`\`ts\n${code}\n\`\`\``,
            },
          ],
        }),
        onLoadOlder: vi.fn(),
      }),
    ),
  );
  const list = () => root.container.queryAll((node) => node.type === "FlatList")[0]!;
  const press = async (which: (props: Record<string, unknown>) => unknown, height: number) => {
    const node = root.container
      .queryAll((n) => n.type === "Pressable")
      .find((n) => which(n.props))!;
    scrollToOffset.mockClear();
    await act(async () => {
      node.props.onPress();
      // Laid out by the time the change is committed.
      content.height = height;
    });
  };
  const step = (props: Record<string, unknown>) =>
    (props.accessibilityState as { expanded?: boolean } | undefined)?.expanded !== undefined;
  const more = (label: string) => (props: Record<string, unknown>) =>
    String(props.accessibilityLabel).startsWith(label);
  content.height = 4000;
  await act(async () => {
    list().props.onLayout({ nativeEvent: { layout: { height: 800 } } });
    list().props.onMomentumScrollEnd({ nativeEvent: { contentOffset: { y: 500 } } });
  });
  await press(step, 4300);
  expect(scrollToOffset.mock.calls).toEqual([[{ offset: 800, animated: false }]]);
  await press(step, 4000);
  expect(scrollToOffset.mock.calls).toEqual([[{ offset: 500, animated: false }]]);
  await press(more("Show all"), 5000);
  expect(scrollToOffset.mock.calls).toEqual([[{ offset: 1500, animated: false }]]);
  // At the end of the code: the list by itself keeps the end, and what follows, in place.
  await press(more("Show less"), 4000);
  expect(scrollToOffset).not.toHaveBeenCalled();
  await act(async () => root.unmount());
  content.height = 0;
});
