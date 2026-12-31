import { act, createElement, forwardRef, useImperativeHandle } from "react";
import { createRoot } from "test-renderer";
import { expect, it, vi } from "vitest";
import type { TerminalFrame, TerminalVtMessage } from "../src/terminal/bridge";

const typingIn = vi.hoisted(() => ({ current: null as object | null }));
const baseProps = {
  cols: 80,
  fontSize: 14,
  fitWidth: false,
  cursor: null,
  initialAnchor: null,
  onViewport() {},
  onLoadOlder() {},
  rows: [],
};

async function mountTerminal(extra: object = {}) {
  const { XtermView } = await import("../src/terminal/XtermView");
  const root = createRoot();
  let props = { ...baseProps, ...extra };
  const render = (next: object = {}) => {
    props = { ...props, ...next };
    return act(async () => root.render(createElement(XtermView, props)));
  };
  await render();
  const button = (label: string) =>
    root.container.queryAll((node) => node.props.accessibilityLabel === label)[0];
  const web = () => root.container.queryAll((node) => node.type === "WebView")[0]!;
  const message = (value: object) =>
    act(async () => web().props.onMessage({ nativeEvent: { data: JSON.stringify(value) } }));
  const commands = () =>
    scripts
      .filter((script) => script.startsWith("window.shellbellCommand("))
      .map((script) =>
        JSON.parse(script.slice("window.shellbellCommand(".length, -");true;".length)),
      );
  const words = () =>
    root.container
      .queryAll((node) => node.type === "Text")
      .flatMap((node) => node.children)
      .filter((child) => typeof child === "string")
      .join(" ");
  return {
    root,
    render,
    button,
    web,
    message,
    commands,
    words,
    close: () => act(async () => root.unmount()),
  };
}

it("records initial-grid measurements only from the current keyboard-closed document", async () => {
  const { initialTerminalSizer } = await import("../src/terminal/initial-size");
  const remember = vi.spyOn(initialTerminalSizer, "remember").mockImplementation(() => {});
  const m = await mountTerminal();
  const sample = {
    type: "viewport-grid",
    document: "doc",
    cols: 54,
    rows: 40,
    width: 390,
    height: 640,
    fontSize: 14,
  };
  try {
    await m.message(sample);
    expect(remember).not.toHaveBeenCalled();
    await m.message({ type: "ready", document: "doc" });
    await m.message({ ...sample, document: "old" });
    expect(remember).not.toHaveBeenCalled();
    await m.render({ hideToolbar: true });
    await m.message(sample);
    expect(remember).not.toHaveBeenCalled();
    await m.render({ hideToolbar: false });
    await m.message(sample);
    expect(remember).toHaveBeenCalledExactlyOnceWith(sample, 800);
  } finally {
    await m.close();
    remember.mockRestore();
  }
});

it("keeps no permanent Search / Select / Copy toolbar above the terminal", async () => {
  const m = await mountTerminal();
  try {
    for (const label of [
      "Search terminal history",
      "Select terminal text",
      "Select all loaded terminal text",
      "Copy terminal selection",
    ])
      expect(m.button(label), label).toBeUndefined();
    expect(m.words()).not.toContain("Copy");
  } finally {
    await m.close();
  }
});

it("gives a physical keyboard back to the terminal when search closes", async () => {
  const m = await mountTerminal({ hardwareKeyboard: true, inputReady: true, searchOpen: true });
  try {
    await m.message({ type: "ready", document: "doc" });
    await m.render({ searchOpen: true });
    scripts.length = 0;
    await act(async () => m.button("Close terminal search")!.props.onPress());
    await m.render({ searchOpen: false });
    expect(m.commands().map((command) => command.type)).toEqual(["clear-search", "focus"]);
  } finally {
    await m.close();
  }
});

it("opens search on request and keeps it, and the WebView, while typing", async () => {
  const onSearchOpenChange = vi.fn();
  const m = await mountTerminal({ onSearchOpenChange });
  try {
    const web = m.web();
    expect(m.button("Find in loaded terminal history")).toBeUndefined();
    await m.render({ searchOpen: true });
    expect(m.button("Find in loaded terminal history")).toBeDefined();
    expect(m.button("Find in loaded terminal history")!.props.autoFocus).toBe(true);
    await m.render({ hideToolbar: true });
    expect(m.button("Find in loaded terminal history")).toBeDefined();
    expect(m.button("Close terminal search")).toBeDefined();
    expect(m.web()).toBe(web);
    // The terminal's first page, as when search opens it from Chat: search stays open.
    await m.message({ type: "ready", document: "doc" });
    expect(onSearchOpenChange).not.toHaveBeenCalled();
    // A renderer reload drops xterm's search state, so the panel closes with it.
    await m.message({ type: "ready", document: "doc" });
    expect(onSearchOpenChange).toHaveBeenLastCalledWith(false);
    scripts.length = 0;
    await act(async () => m.button("Close terminal search")!.props.onPress());
    expect(onSearchOpenChange).toHaveBeenLastCalledWith(false);
    expect(m.commands()).toEqual([{ type: "clear-search", document: "doc" }]);
  } finally {
    await m.close();
  }
});

it("keeps paused-output recovery inside the terminal surface below search controls", async () => {
  const { ScreenView } = await import("../src/screen/ScreenView");
  const root = createRoot();
  const retry = vi.fn();
  const props = {
    accent: "#00ff00",
    blinking: false,
    inferredCursor: false,
    onLoadOlder() {},
    onRetryOutput: retry,
    searchOpen: true,
    stream: {
      status: "live" as const,
      historyStatus: "end" as const,
      screen: {
        cols: 80,
        rows: 1,
        cursor: { x: 0, y: 0 },
        lines: [{ r: [{ t: "saved output" }] }],
        scrollbackTotal: 0,
        gen: 1,
      },
      output: { state: "paused" as const, reason: "route" as const },
    },
  };
  try {
    await act(async () => root.render(createElement(ScreenView, props)));
    const web = root.container.queryAll((node) => node.type === "WebView")[0]!;
    const search = root.container.queryAll(
      (node) => node.props.accessibilityLabel === "Find in loaded terminal history",
    )[0]!;
    const notice = root.container.queryAll(
      (node) =>
        node.type === "Text" &&
        typeof node.props.children === "string" &&
        node.props.children.startsWith("Paused"),
    )[0]!;
    const overlay = notice.parent!.parent!;
    expect(overlay.props.style).toMatchObject({ position: "absolute", top: 0, left: 0, right: 0 });
    expect(overlay.parent).toBe(web.parent);
    expect(search.parent).not.toBe(web.parent);
    expect(web.parent!.props.style).toMatchObject({ flex: 1, minHeight: 0 });
    const button = root.container.queryAll(
      (node) => node.props.accessibilityLabel === "Retry output",
    )[0]!;
    await act(async () => button.props.onPress());
    expect(retry).toHaveBeenCalledOnce();
    await act(async () =>
      root.render(
        createElement(ScreenView, {
          ...props,
          stream: { ...props.stream, output: { state: "live" } },
        }),
      ),
    );
    expect(root.container.queryAll((node) => node.type === "WebView")[0]).toBe(web);
    expect(
      root.container.queryAll(
        (node) => node.props.accessibilityLabel === "Find in loaded terminal history",
      )[0],
    ).toBe(search);
  } finally {
    await act(async () => root.unmount());
  }
});

it("docks a round Jump to live button bottom-right only while reading history", async () => {
  const m = await mountTerminal();
  const jump = () => m.button("Jump to live");
  try {
    await m.message({ type: "ready", document: "doc" });
    expect(jump()).toBeUndefined();
    await m.message({ type: "viewport", document: "doc", anchor: null, following: false });
    expect(jump()!.props.accessibilityRole).toBe("button");
    expect(jump()!.props.style).toMatchObject({
      position: "absolute",
      right: 12,
      bottom: 12,
      width: 44,
      height: 44,
      borderRadius: 22,
    });
    // An icon, not a pill of text laid across the output.
    expect(m.words()).not.toContain("Jump to live");
    scripts.length = 0;
    await act(async () => jump()!.props.onPress());
    expect(scripts).toEqual(["window.shellbellJumpToLive();true;"]);
    await m.message({ type: "viewport", document: "doc", anchor: null, following: true });
    expect(jump()).toBeUndefined();
  } finally {
    await m.close();
  }
});

it("drives touch selection from the screen and reports long-press, selection and copies", async () => {
  const onSelectingChange = vi.fn();
  const onSelectionChange = vi.fn();
  const onCopied = vi.fn();
  const m = await mountTerminal({ onSelectingChange, onSelectionChange, onCopied });
  try {
    await m.message({ type: "ready", document: "doc" });
    await m.message({ type: "ack", document: "doc", revision: 1 });
    scripts.length = 0;
    await m.render({ selecting: true });
    expect(m.commands()).toEqual([{ type: "select", enabled: true, document: "doc" }]);
    expect(m.words()).toContain("drag the handles");
    // Typing hides the hint; selection itself stays on.
    await m.render({ hideToolbar: true });
    expect(m.words()).not.toContain("drag the handles");
    await m.render({ hideToolbar: false, selecting: false });
    expect(m.commands().at(-1)).toEqual({ type: "select", enabled: false, document: "doc" });
    // A long press inside the terminal starts selection without any toolbar.
    await m.message({ type: "select-start", document: "stale" });
    expect(onSelectingChange).not.toHaveBeenCalledWith(true);
    await m.message({ type: "select-start", document: "doc" });
    expect(onSelectingChange).toHaveBeenLastCalledWith(true);
    await m.render({ selecting: true });
    await m.message({ type: "selection", document: "doc", selected: true });
    expect(onSelectionChange).toHaveBeenLastCalledWith(true);
    // Styled copy remains reachable while text is selected.
    expect(m.button("Copy terminal selection with formatting")).toBeDefined();
    scripts.length = 0;
    await act(async () => m.button("Copy terminal selection with formatting")!.props.onPress());
    const request = m.commands()[0];
    expect(request).toMatchObject({ type: "copy", format: "html" });
    await m.message({ type: "copy", document: "doc", request: request.request, text: "hello" });
    expect(clipboard.setStringAsync).toHaveBeenLastCalledWith("hello", undefined);
    expect(onCopied).toHaveBeenCalledOnce();
    expect(m.words()).toContain("Copied");
  } finally {
    await m.close();
  }
});

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT =
  true;
const scripts = vi.hoisted(() => [] as string[]);
const nativeRenders = vi.hoisted(() => ({ count: 0 }));
const openURL = vi.hoisted(() => vi.fn(async (_url: string) => {}));
const appState = vi.hoisted(() => ({ currentState: "active", listener: (_state: string) => {} }));
vi.mock("react-native", () => ({
  AccessibilityInfo: {
    addEventListener: () => ({ remove() {} }),
    isScreenReaderEnabled: async () => false,
  },
  Platform: { OS: "android" },
  Linking: { openURL },
  Modal: "Modal",
  AppState: {
    get currentState() {
      return appState.currentState;
    },
    addEventListener: (_event: string, listener: (state: string) => void) => {
      appState.listener = listener;
      return {
        remove() {
          appState.listener = () => {};
        },
      };
    },
  },
  View: "View",
  Text: "Text",
  TextInput: Object.assign((props: object) => createElement("TextInput", props), {
    State: { currentlyFocusedInput: () => typingIn.current },
  }),
  Pressable: "Pressable",
  ScrollView: "ScrollView",
  useWindowDimensions: () => ({ width: 390, height: 800 }),
  Dimensions: { get: () => ({ width: 390, height: 800 }) },
}));
vi.mock("react-native-safe-area-context", () => ({
  SafeAreaProvider: ({ children }: { children: unknown }) => children,
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
const clipboard = vi.hoisted(() => ({
  setStringAsync: vi.fn(async (_text: string, _options?: object) => true),
  StringFormat: { HTML: "html" },
}));
vi.mock("expo-clipboard", () => clipboard);
vi.mock("expo-modules-core", () => ({ requireOptionalNativeModule: () => null }));

it("opens only validated web links from the current document", async () => {
  const { XtermView } = await import("../src/terminal/XtermView");
  const root = createRoot();
  openURL.mockClear();
  try {
    await act(async () =>
      root.render(
        createElement(XtermView, {
          rows: [],
          cols: 80,
          fontSize: 14,
          fitWidth: false,
          cursor: null,
          initialAnchor: null,
          onViewport() {},
          onLoadOlder() {},
        }),
      ),
    );
    const web = root.container.queryAll((node) => node.type === "WebView")[0]!;
    const message = async (payload: object) =>
      act(async () => {
        web.props.onMessage({ nativeEvent: { data: JSON.stringify(payload) } });
      });
    await message({ type: "link", document: "doc", url: "https://example.com" });
    expect(openURL).not.toHaveBeenCalled();
    await message({ type: "ready", document: "doc" });
    for (const url of [
      "intent://other-app",
      "file:///private",
      "https://user:secret@example.com",
    ]) {
      await message({ type: "link", document: "doc", url });
    }
    await message({ type: "link", document: "stale-doc", url: "https://example.com" });
    expect(openURL).not.toHaveBeenCalled();
    await message({ type: "link", document: "doc", url: "https://example.com/docs" });
    expect(openURL).toHaveBeenCalledExactlyOnceWith("https://example.com/docs");
    openURL.mockRejectedValueOnce(new Error("No browser"));
    await message({ type: "link", document: "doc", url: "https://example.com/docs" });
    expect(
      root.container.queryAll(
        (node) => node.type === "Text" && node.props.children === "Could not open this web link",
      ),
    ).toHaveLength(1);
    expect(
      root.container.queryAll((node) => node.props.accessibilityRole === "alert"),
    ).toHaveLength(0);
  } finally {
    await act(async () => root.unmount());
  }
});

it("sends mouse input only from an acknowledged live grid in explicit mouse mode", async () => {
  const { XtermView } = await import("../src/terminal/XtermView");
  const root = createRoot();
  const onMouseClick = vi.fn();
  const props = {
    cols: 80,
    liveRows: 24,
    mouseMode: true,
    fontSize: 14,
    fitWidth: false,
    cursor: null,
    initialAnchor: null,
    onViewport() {},
    onLoadOlder() {},
    onMouseClick,
    rows: [
      { kind: "line" as const, key: "history", liveRowIndex: null, line: { r: [] } },
      { kind: "line" as const, key: "live:0", liveRowIndex: 0, line: { r: [] } },
    ],
  };
  try {
    await act(async () => root.render(createElement(XtermView, props)));
    const web = () => root.container.queryAll((node) => node.type === "WebView")[0]!;
    const message = async (value: object) =>
      act(async () => web().props.onMessage({ nativeEvent: { data: JSON.stringify(value) } }));
    const click = {
      type: "mouse",
      document: "doc",
      revision: 1,
      key: "live:0",
      row: 0,
      column: 12,
      button: "left",
      modifiers: 0,
    };
    await message(click);
    expect(onMouseClick).not.toHaveBeenCalled();
    await message({ type: "ready", document: "doc" });
    await message(click);
    expect(onMouseClick).not.toHaveBeenCalled();
    await message({ type: "ack", document: "doc", revision: 1 });
    await message({ ...click, document: "old" });
    await message({ ...click, revision: 0 });
    await message({ ...click, key: "history" });
    await message({ ...click, column: 80 });
    expect(onMouseClick).not.toHaveBeenCalled();
    await message(click);
    expect(onMouseClick).toHaveBeenCalledExactlyOnceWith({
      column: 12,
      row: 0,
      cols: 80,
      rows: 24,
      button: "left",
      modifiers: 0,
    });
    await act(async () => root.render(createElement(XtermView, { ...props, mouseMode: false })));
    await message({ type: "ack", document: "doc", revision: 2 });
    await message({ ...click, revision: 2 });
    expect(onMouseClick).toHaveBeenCalledTimes(1);
  } finally {
    await act(async () => root.unmount());
  }
});

it("reports validated visible bounds rather than trusting arbitrary WebView keys", async () => {
  const { XtermView } = await import("../src/terminal/XtermView");
  const root = createRoot();
  const onViewport = vi.fn();
  try {
    await act(async () =>
      root.render(
        createElement(XtermView, {
          rows: ["a", "b"].map((key) => ({
            kind: "line" as const,
            key,
            line: { r: [{ t: key }] },
            liveRowIndex: 0,
          })),
          cols: 80,
          fontSize: 14,
          fitWidth: false,
          cursor: null,
          initialAnchor: null,
          onViewport,
          onLoadOlder() {},
        }),
      ),
    );
    const web = root.container.queryAll((node) => node.type === "WebView")[0]!;
    const message = (value: object) =>
      act(async () => web.props.onMessage({ nativeEvent: { data: JSON.stringify(value) } }));
    await message({ type: "ready", document: "doc" });
    await message({
      type: "viewport",
      document: "doc",
      anchor: null,
      following: true,
      topKey: "a",
      bottomKey: "b",
    });
    expect(onViewport).toHaveBeenLastCalledWith(null, true, "a", "b");
    await message({
      type: "viewport",
      document: "doc",
      anchor: null,
      following: true,
      topKey: "a",
      bottomKey: "unknown",
    });
    expect(onViewport).toHaveBeenLastCalledWith(null, true, "a", null);
  } finally {
    await act(async () => root.unmount());
  }
});
it.each([false, true])("recovers a late renderer ACK (background=%s)", async (background) => {
  vi.useFakeTimers();
  appState.currentState = "active";
  const { XtermView } = await import("../src/terminal/XtermView");
  const root = createRoot();
  try {
    await act(async () =>
      root.render(
        createElement(XtermView, {
          rows: [],
          cols: 80,
          fontSize: 14,
          fitWidth: false,
          cursor: null,
          initialAnchor: null,
          onViewport() {},
          onLoadOlder() {},
        }),
      ),
    );
    const web = root.container.queryAll((node) => node.type === "WebView")[0]!;
    const message = (data: object) =>
      act(async () => web.props.onMessage({ nativeEvent: { data: JSON.stringify(data) } }));
    await message({ type: "ready", document: "doc" });
    if (background)
      await act(async () => {
        appState.currentState = "background";
        appState.listener("background");
      });
    await act(async () => vi.advanceTimersByTime(11_000));
    const alerts = () =>
      root.container.queryAll((node) => node.props.accessibilityRole === "alert");
    expect(alerts()).toHaveLength(background ? 0 : 1);
    if (background)
      await act(async () => {
        appState.currentState = "active";
        appState.listener("active");
      });
    await message({ type: "ack", document: "doc", revision: 1 });
    expect(alerts()).toHaveLength(0);
  } finally {
    await act(async () => root.unmount());
    appState.currentState = "active";
    vi.useRealTimers();
  }
});
it("keeps the renderer's own error instead of reporting it stopped responding", async () => {
  vi.useFakeTimers();
  const { words, message, close } = await mountTerminal();
  try {
    await message({ type: "ready", document: "doc" });
    await message({ type: "error", document: "doc" });
    await act(async () => vi.advanceTimersByTime(11_000));
    expect(words()).toContain("Terminal renderer could not display this update");
    expect(words()).not.toContain("stopped responding");
  } finally {
    await close();
    vi.useRealTimers();
  }
});
it("takes a physical keyboard's keys back after a pause, but not from Chat or an open search", async () => {
  const m = await mountTerminal({ hardwareKeyboard: true, inputReady: true });
  const focuses = () => m.commands().filter((command) => command.type === "focus").length;
  try {
    await m.message({ type: "ready", document: "doc" });
    scripts.length = 0;
    await m.render({ inputReady: false });
    expect(focuses()).toBe(0);
    await m.render({ inputReady: true });
    expect(focuses()).toBe(1);
    await m.render({ covered: true, inputReady: false });
    await m.render({ inputReady: true });
    expect(focuses()).toBe(1);
    await m.render({ covered: false });
    expect(focuses()).toBe(2);
    await m.render({ searchOpen: true, inputReady: false });
    await m.render({ inputReady: true });
    expect(focuses()).toBe(2);
    await m.render({ searchOpen: false });
    expect(focuses()).toBe(3);
    // A reconnect while someone types in a sheet leaves them there.
    typingIn.current = {};
    await m.render({ inputReady: false });
    await m.render({ inputReady: true });
    expect(focuses()).toBe(3);
  } finally {
    typingIn.current = null;
    await m.close();
  }
});
vi.mock("react-native-webview", () => ({
  WebView: forwardRef(function Boundary(props, ref) {
    nativeRenders.count++;
    useImperativeHandle(ref, () => ({
      injectJavaScript: (script: string) => scripts.push(script),
      requestFocus() {},
    }));
    return createElement("WebView", props);
  }),
}));
vi.mock("react-native-gesture-handler", () => ({
  GestureDetector: ({ children }: { children: unknown }) => children,
  Gesture: {
    Pinch: () => {
      const chain = {
        enabled: () => chain,
        onStart: () => chain,
        onUpdate: () => chain,
        onEnd: () => chain,
        runOnJS: () => chain,
      };
      return chain;
    },
  },
}));
vi.mock("@shopify/flash-list", () => ({
  FlashList: forwardRef(function List(props, ref) {
    useImperativeHandle(ref, () => ({ scrollToEnd() {} }));
    return createElement("FlashList", props);
  }),
}));
vi.mock("../src/store/computers", () => ({
  useUiStore: (select: (state: object) => unknown) =>
    select({ fontSize: 14, fitWidth: false, setFontSize() {}, commitFontSize() {} }),
}));
it("delivers the actual live viewport to offline xterm without creating another terminal input path", async () => {
  const { ScreenView } = await import("../src/screen/ScreenView");
  const root = createRoot();
  scripts.length = 0;
  await act(async () =>
    root.render(
      createElement(ScreenView, {
        stream: {
          status: "live",
          historyStatus: "waiting",
          screen: {
            cols: 80,
            rows: 1,
            lines: [{ r: [{ t: "hello" }] }],
            cursor: { x: 5, y: 0 },
            scrollbackTotal: 0,
            gen: 1,
          },
        },
        accent: "#00ff00",
        blinking: false,
        inferredCursor: false,
        onLoadOlder() {},
      }),
    ),
  );
  try {
    const web = root.container.queryAll((node) => node.type === "WebView")[0];
    expect(web).toBeDefined();
    await act(async () =>
      web!.props.onMessage({
        nativeEvent: { data: JSON.stringify({ type: "ready", document: "test-doc" }) },
      }),
    );
    const payload = scripts[0]!.slice("window.shellbellReceive(".length, -");true;".length);
    const frame = JSON.parse(payload) as TerminalFrame;
    expect(frame.upsert[0]?.line.r[0]?.t).toBe("hello");
    expect(frame.cursor).toMatchObject({ key: "live:0", x: 5 });
    expect(web!.props.onShouldStartLoadWithRequest({ url: "https://evil.example" })).toBe(false);
    expect(web!.props.onShouldStartLoadWithRequest({ url: "file:///private/key" })).toBe(false);
    expect(web!.props.allowFileAccess).toBe(false);
  } finally {
    await act(async () => root.unmount());
  }
});
it("streams changed rows without repeatedly reconciling the multi-megabyte native document", async () => {
  const { XtermView } = await import("../src/terminal/XtermView");
  const root = createRoot();
  const props = {
    cols: 80,
    fontSize: 14,
    fitWidth: false,
    cursor: null,
    initialAnchor: null,
    onViewport() {},
    onLoadOlder() {},
  };
  nativeRenders.count = 0;
  try {
    await act(async () => root.render(createElement(XtermView, { ...props, rows: [] })));
    const initial = nativeRenders.count;
    await act(async () =>
      root.render(
        createElement(XtermView, {
          ...props,
          rows: [{ kind: "line", key: "live:0", line: { r: [{ t: "update" }] }, liveRowIndex: 0 }],
        }),
      ),
    );
    expect(nativeRenders.count).toBe(initial);
  } finally {
    await act(async () => root.unmount());
  }
});

it("keeps viewport feedback out of repaint frames and restores the latest anchor after reload", async () => {
  const { ScreenView } = await import("../src/screen/ScreenView");
  const root = createRoot();
  const stream = {
    status: "live" as const,
    historyStatus: "ready" as const,
    screen: {
      cols: 80,
      rows: 1,
      lines: [{ r: [{ t: "live output" }] }],
      cursor: { x: 5, y: 0 },
      scrollbackTotal: 10,
      gen: 1,
    },
    history: {
      anchor: { subscriptionId: "old", generation: 1, before: 10 },
      nextBefore: 8,
      readOnly: false,
      rows: [8, 9].map((row) => ({
        key: `old:${row}`,
        row,
        line: { r: [{ t: `history ${row}` }] },
      })),
      gaps: [],
      encodedBytes: 40,
    },
  };
  const props = {
    stream,
    accent: "#00ff00",
    blinking: false,
    inferredCursor: false,
    onLoadOlder() {},
  };
  const web = () => root.container.queryAll((node) => node.type === "WebView")[0]!;
  const message = (payload: object) =>
    act(async () => {
      web().props.onMessage({ nativeEvent: { data: JSON.stringify(payload) } });
    });
  const frames = () =>
    scripts
      .filter((script) => script.startsWith("window.shellbellReceive("))
      .map(
        (script) =>
          JSON.parse(
            script.slice("window.shellbellReceive(".length, -");true;".length),
          ) as TerminalFrame,
      );
  scripts.length = 0;
  try {
    await act(async () => root.render(createElement(ScreenView, props)));
    await message({ type: "ready", document: "first" });
    await message({ type: "ack", document: "first", revision: 1 });
    expect(frames()).toHaveLength(1);
    for (const anchor of ["old:8", "old:9"]) {
      await message({
        type: "viewport",
        document: "first",
        anchor,
        following: false,
        topKey: anchor,
        bottomKey: "live:0",
      });
      expect(frames()).toHaveLength(1);
    }
    await act(async () => web().props.onRenderProcessGone());
    await message({ type: "ready", document: "second" });
    expect(frames()).toHaveLength(2);
    expect(frames()[1]).toMatchObject({ initialAnchor: "old:9", document: "second", revision: 1 });
    await message({ type: "ack", document: "second", revision: 1 });
    await act(async () =>
      root.render(
        createElement(ScreenView, {
          ...props,
          stream: {
            ...stream,
            screen: { ...stream.screen, lines: [{ r: [{ t: "new output" }] }] },
          },
        }),
      ),
    );
    expect(frames()).toHaveLength(3);
    expect(frames()[2]?.upsert.find((row) => row.key === "live:0")?.line.r[0]?.t).toBe(
      "new output",
    );
  } finally {
    await act(async () => root.unmount());
  }
});

it("keeps an unchanged gap row out of later frames so updates repaint only the live grid", async () => {
  const rows = (text: string) => [
    { kind: "gap", key: "gap:history-live", label: "Some lines scrolled past unseen" },
    { kind: "line", key: "live:0", line: { r: [{ t: text }] }, liveRowIndex: 0, absoluteRow: 9 },
  ];
  const frames = () =>
    scripts
      .filter((script) => script.startsWith("window.shellbellReceive("))
      .map(
        (script) =>
          JSON.parse(
            script.slice("window.shellbellReceive(".length, -");true;".length),
          ) as TerminalFrame,
      );
  scripts.length = 0;
  const m = await mountTerminal({ rows: rows("first") });
  try {
    await m.message({ type: "ready", document: "doc" });
    await m.message({ type: "ack", document: "doc", revision: 1 });
    await m.render({ rows: rows("second") });
    expect(frames()).toHaveLength(2);
    expect(frames()[1]!.upsert.map((row) => row.key)).toEqual(["live:0"]);
  } finally {
    await m.close();
  }
});

it.each(["renderer", "checkpoint-missing"] as const)(
  "clears a %s failure only after a fresh VT seed is applied",
  async (reason) => {
    const { VtReplayLog } = await import("../src/terminal/vt-replay-log");
    const { TerminalControls } = await import("../src/terminal/controls");
    const seed = (generation: number, missing = false) =>
      new VtReplayLog(
        {
          kind: "vt-seed",
          generation,
          cols: 80,
          rows: 24,
          capture: "aaaaaaaaaaaaaaaaaaaaaa",
          disposition: missing ? "discontinuity" : "initial",
          reason: "start",
          cursor: "real",
          alternate: "real",
        },
        new TextEncoder().encode("seed"),
      );
    const controls = new TerminalControls();
    const onVtError = vi.fn();
    const old = seed(1, reason === "checkpoint-missing");
    scripts.length = 0;
    const m = await mountTerminal({
      vt: { log: old, length: 0 },
      controls,
      inputReady: true,
      onVtError,
    });
    const latest = () => {
      const script = scripts.filter((value) => value.startsWith("window.shellbellVt(")).at(-1)!;
      return JSON.parse(
        script.slice("window.shellbellVt(".length, -");true;".length),
      ) as TerminalVtMessage;
    };
    const acknowledge = async () => {
      const message = latest();
      await m.message({
        type: "vt-ack",
        document: message.document,
        sequence: message.sequence,
        epoch: message.epoch,
      });
    };
    try {
      await m.message({ type: "ready", document: "doc" });
      await m.message({ type: "ack", document: "doc", revision: 1 });
      if (reason === "renderer") {
        await acknowledge(); // restore header
        const message = latest();
        await m.message({
          type: "vt-error",
          document: message.document,
          sequence: message.sequence,
          epoch: message.epoch,
          reason,
        });
      }
      expect(onVtError).toHaveBeenCalledExactlyOnceWith(old, reason);
      expect(m.words()).toContain("Reload terminal renderer");
      expect(controls.command({ type: "input", data: "x" })).toBe(false);
      old.dispose();
      const fresh = seed(2);
      await m.render({ vt: { log: fresh, length: 0 } });
      await acknowledge(); // canonical restore still has no parsed seed
      expect(controls.command({ type: "input", data: "x" })).toBe(false);
      await acknowledge();
      expect(fresh.appliedOffset).toBe(0);
      expect(m.words()).not.toContain("Reload terminal renderer");
      expect(controls.command({ type: "input", data: "x" })).toBe(true);
      // A real WebView load error remains separate from stream recovery.
      await act(async () => m.web().props.onError());
      await m.render({ vt: { log: seed(3), length: 0 } });
      await acknowledge();
      await acknowledge();
      expect(m.words()).toContain("Terminal renderer could not load");
      expect(controls.command({ type: "input", data: "x" })).toBe(false);
    } finally {
      await m.close();
    }
  },
);

it("pauses the raw watchdog in background and ignores stale ACKs for the next operation", async () => {
  vi.useFakeTimers();
  appState.currentState = "active";
  const { VtReplayLog } = await import("../src/terminal/vt-replay-log");
  const log = new VtReplayLog(
    {
      kind: "vt-seed",
      generation: 1,
      cols: 80,
      rows: 24,
      capture: "aaaaaaaaaaaaaaaaaaaaaa",
      disposition: "initial",
      reason: "start",
      cursor: "real",
      alternate: "real",
    },
    new TextEncoder().encode("seed"),
  );
  const onVtError = vi.fn();
  scripts.length = 0;
  const m = await mountTerminal({ vt: { log, length: 0 }, onVtError });
  const latest = () => {
    const script = scripts.filter((value) => value.startsWith("window.shellbellVt(")).at(-1)!;
    return JSON.parse(
      script.slice("window.shellbellVt(".length, -");true;".length),
    ) as TerminalVtMessage;
  };
  try {
    await m.message({ type: "ready", document: "doc" });
    await m.message({ type: "ack", document: "doc", revision: 1 });
    const restore = latest();
    await act(async () => vi.advanceTimersByTime(9_000));
    await act(async () => {
      appState.currentState = "background";
      appState.listener("background");
      vi.advanceTimersByTime(60_000);
    });
    expect(onVtError).not.toHaveBeenCalled();
    await act(async () => {
      appState.currentState = "active";
      appState.listener("active");
      vi.advanceTimersByTime(9_000);
    });
    expect(onVtError).not.toHaveBeenCalled();
    const ack = {
      type: "vt-ack",
      document: restore.document,
      sequence: restore.sequence,
      epoch: restore.epoch,
    };
    await m.message({ ...ack, type: "vt-progress" });
    await act(async () => vi.advanceTimersByTime(9_000));
    expect(onVtError).not.toHaveBeenCalled();
    expect(log.appliedOffset).toBe(-1);
    await m.message(ack);
    expect(latest().checkpoint?.kind).toBe("seed");
    await m.message(ack);
    await act(async () => vi.advanceTimersByTime(9_000));
    await m.message({ ...ack, type: "vt-progress" });
    await act(async () => vi.advanceTimersByTime(999));
    expect(onVtError).not.toHaveBeenCalled();
    await act(async () => vi.advanceTimersByTime(1));
    expect(onVtError).toHaveBeenCalledExactlyOnceWith(log, "renderer");
  } finally {
    await m.close();
    log.dispose();
    appState.currentState = "active";
    vi.useRealTimers();
  }
});

it.each([false, true])(
  "resets raw sequence only after a real snapshot transition (coalesced=%s)",
  async (coalesced) => {
    const { VtLog } = await import("../src/net/mobile-screen-stream");
    const log = new VtLog(1, 80, 24, new TextEncoder().encode("seed"));
    scripts.length = 0;
    const m = await mountTerminal({ vt: { log, length: 0 } });
    const raw = () =>
      scripts
        .filter((value) => value.startsWith("window.shellbellVt("))
        .map(
          (script) =>
            JSON.parse(
              script.slice("window.shellbellVt(".length, -");true;".length),
            ) as TerminalVtMessage,
        );
    try {
      await m.message({ type: "ready", document: "doc" });
      await m.message({ type: "ack", document: "doc", revision: 1 });
      const seed = raw()[0]!;
      await m.message({
        type: "vt-ack",
        document: "doc",
        sequence: seed.sequence,
        epoch: seed.epoch,
      });
      if (coalesced) await m.render({ fontSize: 15 }); // raw frame2 in flight
      await m.render({ vt: null });
      await m.render({ vt: { log, length: 0 } });
      if (!coalesced) expect(raw()).toHaveLength(1); // snapshot2 must finish first
      await m.message({ type: "ack", document: "doc", revision: 2 });
      if (!coalesced) expect(raw()).toHaveLength(1); // raw frame3 is not acknowledged yet
      await m.message({ type: "ack", document: "doc", revision: 3 });
      expect(raw()).toHaveLength(2);
      expect(raw()[1]!.sequence).toBe(coalesced ? 2 : 1);
      expect(raw()[1]!.epoch).not.toBe(seed.epoch);
    } finally {
      await m.close();
    }
  },
);

it("doesn't run a search that was closed before the page could take it", async () => {
  const m = await mountTerminal({ searchOpen: true });
  try {
    scripts.length = 0;
    const field = m.root.container.queryAll(
      (node) => node.props.accessibilityLabel === "Find in loaded terminal history",
    )[0]!;
    await act(async () => field.props.onChangeText("PERM"));
    await act(async () => m.button("Close terminal search")!.props.onPress());
    await m.render({ searchOpen: false });
    await m.message({ type: "ready", document: "doc" });
    await m.message({ type: "ack", document: "doc", revision: 1 });
    expect(m.commands().filter((command) => command.type === "search")).toEqual([]);
  } finally {
    await m.close();
  }
});

it("holds an early search while raw output is still to come, over rows kept from before", async () => {
  const m = await mountTerminal({ searchOpen: true, awaitingRaw: true });
  const searches = () => m.commands().filter((command) => command.type === "search");
  try {
    scripts.length = 0;
    const field = m.root.container.queryAll(
      (node) => node.props.accessibilityLabel === "Find in loaded terminal history",
    )[0]!;
    await act(async () => field.props.onChangeText("PERM"));
    await m.message({ type: "ready", document: "doc" });
    await m.message({ type: "ack", document: "doc", revision: 1 });
    // The page will start over with the raw output: searched now, the result would be thrown away.
    expect(searches()).toHaveLength(0);
    // An older computer sends snapshots after all: searched once they are drawn.
    await m.render({ awaitingRaw: false, fontSize: 15 });
    await m.message({ type: "ack", document: "doc", revision: 2 });
    expect(searches()).toHaveLength(1);
  } finally {
    await m.close();
  }
});

it("searches the rows it kept once raw output isn't to come after all", async () => {
  const m = await mountTerminal({ searchOpen: true, awaitingRaw: true });
  const searches = () => m.commands().filter((command) => command.type === "search");
  try {
    scripts.length = 0;
    await m.message({ type: "ready", document: "doc" });
    await m.message({ type: "ack", document: "doc", revision: 1 });
    const field = m.root.container.queryAll(
      (node) => node.props.accessibilityLabel === "Find in loaded terminal history",
    )[0]!;
    await act(async () => field.props.onChangeText("PERM"));
    expect(searches()).toHaveLength(0);
    // The connection dropped, or the screen can't be sent: nothing more is drawn.
    await m.render({ awaitingRaw: false });
    expect(searches()).toHaveLength(1);
  } finally {
    await m.close();
  }
});

it("waits for the rows that came instead of raw output before searching them", async () => {
  const m = await mountTerminal({ searchOpen: true, awaitingRaw: true });
  const searches = () => m.commands().filter((command) => command.type === "search");
  try {
    scripts.length = 0;
    await m.message({ type: "ready", document: "doc" });
    await m.message({ type: "ack", document: "doc", revision: 1 });
    const field = m.root.container.queryAll(
      (node) => node.props.accessibilityLabel === "Find in loaded terminal history",
    )[0]!;
    await act(async () => field.props.onChangeText("PERM"));
    // Snapshots came, in the same render that says raw output isn't to come: their frame is
    // sent first, and the search waits for it to be drawn.
    await m.render({ awaitingRaw: false, fontSize: 15 });
    expect(searches()).toHaveLength(0);
    await m.message({ type: "ack", document: "doc", revision: 2 });
    expect(searches()).toHaveLength(1);
  } finally {
    await m.close();
  }
});

it("puts a later early search off too, after one put off was closed", async () => {
  const m = await mountTerminal({ searchOpen: true, awaitingRaw: true });
  const searches = () => m.commands().filter((command) => command.type === "search");
  const field = () =>
    m.root.container.queryAll(
      (node) => node.props.accessibilityLabel === "Find in loaded terminal history",
    )[0]!;
  try {
    scripts.length = 0;
    await act(async () => field().props.onChangeText("PERM"));
    await m.message({ type: "ready", document: "doc" });
    await m.render({ awaitingRaw: false, fontSize: 15 });
    await m.message({ type: "ack", document: "doc", revision: 1 });
    // Put off for the second frame, then closed before that is drawn.
    await act(async () => m.button("Close terminal search")!.props.onPress());
    await m.message({ type: "ack", document: "doc", revision: 2 });
    expect(searches()).toHaveLength(0);
    // Opened again on the same page, with raw output awaited again and snapshots coming again:
    // put off again for their frame, not run a frame early.
    await m.render({ searchOpen: true, awaitingRaw: true });
    scripts.length = 0;
    await act(async () => field().props.onChangeText("PERM"));
    await m.render({ fontSize: 16 });
    await m.render({ awaitingRaw: false, fontSize: 17 });
    await m.message({ type: "ack", document: "doc", revision: 3 });
    expect(searches()).toHaveLength(0);
    await m.message({ type: "ack", document: "doc", revision: 4 });
    expect(searches()).toHaveLength(1);
  } finally {
    await m.close();
  }
});

it("puts an early search off again on a page loaded again", async () => {
  const m = await mountTerminal({ searchOpen: true, awaitingRaw: true });
  const searches = () => m.commands().filter((command) => command.type === "search");
  const field = () =>
    m.root.container.queryAll(
      (node) => node.props.accessibilityLabel === "Find in loaded terminal history",
    )[0]!;
  try {
    scripts.length = 0;
    await act(async () => field().props.onChangeText("PERM"));
    await m.message({ type: "ready", document: "doc" });
    await m.render({ awaitingRaw: false, fontSize: 15 });
    // Put off for the second frame; the page is loaded again before that is drawn.
    await m.message({ type: "ack", document: "doc", revision: 1 });
    await m.message({ type: "ready", document: "doc2" });
    scripts.length = 0;
    await act(async () => field().props.onChangeText("PERMS"));
    await m.render({ fontSize: 16 });
    await m.message({ type: "ack", document: "doc2", revision: 1 });
    expect(searches()).toHaveLength(0);
    await m.message({ type: "ack", document: "doc2", revision: 2 });
    expect(searches()).toHaveLength(1);
  } finally {
    await m.close();
  }
});

it("keeps an early search waiting through frames drawn while raw output is still to come", async () => {
  const m = await mountTerminal({ searchOpen: true, awaitingRaw: true });
  const searches = () => m.commands().filter((command) => command.type === "search");
  try {
    scripts.length = 0;
    const field = m.root.container.queryAll(
      (node) => node.props.accessibilityLabel === "Find in loaded terminal history",
    )[0]!;
    await act(async () => field.props.onChangeText("PERM"));
    await m.message({ type: "ready", document: "doc" });
    // Another frame of what was kept, sent with the first one's reply: raw is still awaited.
    await m.render({ fontSize: 15 });
    await m.message({ type: "ack", document: "doc", revision: 1 });
    // Snapshots come instead while that frame is being drawn.
    await m.render({ awaitingRaw: false, fontSize: 16 });
    await m.message({ type: "ack", document: "doc", revision: 2 });
    // Their frame went with this reply: searched before it is drawn, its rows would be missed.
    expect(searches()).toHaveLength(0);
    await m.message({ type: "ack", document: "doc", revision: 3 });
    expect(searches()).toHaveLength(1);
  } finally {
    await m.close();
  }
});

it("puts an early search off for a frame sent with the first one's reply", async () => {
  const m = await mountTerminal({ searchOpen: true, awaitingRaw: true });
  const searches = () => m.commands().filter((command) => command.type === "search");
  try {
    scripts.length = 0;
    const field = m.root.container.queryAll(
      (node) => node.props.accessibilityLabel === "Find in loaded terminal history",
    )[0]!;
    await act(async () => field.props.onChangeText("PERM"));
    await m.message({ type: "ready", document: "doc" });
    // Snapshots came instead, while the empty first frame was still being drawn.
    await m.render({ awaitingRaw: false, fontSize: 15 });
    await m.message({ type: "ack", document: "doc", revision: 1 });
    expect(searches()).toHaveLength(0);
    await m.message({ type: "ack", document: "doc", revision: 2 });
    expect(searches()).toHaveLength(1);
  } finally {
    await m.close();
  }
});

it("runs a search typed early once a raw terminal has its screen, not on the empty page", async () => {
  const { VtLog } = await import("../src/net/mobile-screen-stream");
  const log = new VtLog(1, 80, 24, new TextEncoder().encode("seed"));
  scripts.length = 0;
  const m = await mountTerminal({ vt: { log, length: 0 }, searchOpen: true });
  const searches = () => m.commands().filter((command) => command.type === "search");
  try {
    const field = m.root.container.queryAll(
      (node) => node.props.accessibilityLabel === "Find in loaded terminal history",
    )[0]!;
    await act(async () => field.props.onChangeText("PERM"));
    await m.message({ type: "ready", document: "doc" });
    await m.message({ type: "ack", document: "doc", revision: 1 });
    // Drawn, but with nothing in it yet: searched now, it would only say the history changed.
    expect(searches()).toHaveLength(0);
    const seed = JSON.parse(
      scripts
        .find((value) => value.startsWith("window.shellbellVt("))!
        .slice("window.shellbellVt(".length, -");true;".length),
    ) as TerminalVtMessage;
    await m.message({
      type: "vt-status",
      document: "doc",
      epoch: seed.epoch,
      alternate: false,
      cursorLine: "$ ",
      cursorY: 0,
      rows: ["$ "],
    });
    expect(searches()).toHaveLength(1);
    expect(searches()[0]).toMatchObject({ text: "PERM", document: "doc" });
    // From then on a search runs as it is typed.
    await act(async () => field.props.onChangeText("PERMS"));
    expect(searches()).toHaveLength(2);
  } finally {
    await m.close();
  }
});

it("holds a search for raw output that replaced what this page had drawn", async () => {
  const { VtLog } = await import("../src/net/mobile-screen-stream");
  const seed = (id: number) => new VtLog(id, 80, 24, new TextEncoder().encode("seed"));
  const first = seed(1);
  scripts.length = 0;
  const m = await mountTerminal({ vt: { log: first, length: 0 }, searchOpen: true });
  const searches = () => m.commands().filter((command) => command.type === "search");
  const latest = () =>
    JSON.parse(
      scripts
        .filter((value) => value.startsWith("window.shellbellVt("))
        .at(-1)!
        .slice("window.shellbellVt(".length, -");true;".length),
    ) as TerminalVtMessage;
  const status = () => {
    const sent = latest();
    return m.message({
      type: "vt-status",
      document: "doc",
      epoch: sent.epoch,
      alternate: false,
      cursorLine: "$ ",
      cursorY: 0,
      rows: ["$ "],
    });
  };
  try {
    await m.message({ type: "ready", document: "doc" });
    await m.message({ type: "ack", document: "doc", revision: 1 });
    await status();
    // History starts over on the same page: its screen is to be drawn again.
    const before = latest();
    await m.message({
      type: "vt-ack",
      document: "doc",
      sequence: before.sequence,
      epoch: before.epoch,
    });
    await m.render({ vt: { log: seed(2), length: 0 } });
    expect(latest().epoch).not.toBe(before.epoch);
    const field = m.root.container.queryAll(
      (node) => node.props.accessibilityLabel === "Find in loaded terminal history",
    )[0]!;
    await act(async () => field.props.onChangeText("PERM"));
    expect(searches()).toHaveLength(0);
    await status();
    expect(searches()).toHaveLength(1);
  } finally {
    await m.close();
  }
});

it("runs a search kept back by a fault once snapshots have taken its place", async () => {
  const { VtLog } = await import("../src/net/mobile-screen-stream");
  const log = new VtLog(1, 80, 24, new TextEncoder().encode("seed"));
  scripts.length = 0;
  const m = await mountTerminal({ vt: { log, length: 0 }, searchOpen: true });
  const searches = () => m.commands().filter((command) => command.type === "search");
  try {
    await m.message({ type: "ready", document: "doc" });
    await m.message({ type: "ack", document: "doc", revision: 1 });
    const field = m.root.container.queryAll(
      (node) => node.props.accessibilityLabel === "Find in loaded terminal history",
    )[0]!;
    await act(async () => field.props.onChangeText("PERM"));
    const sent = JSON.parse(
      scripts
        .filter((value) => value.startsWith("window.shellbellVt("))
        .at(-1)!
        .slice("window.shellbellVt(".length, -");true;".length),
    ) as TerminalVtMessage;
    await m.message({
      type: "vt-error",
      document: "doc",
      sequence: sent.sequence,
      epoch: sent.epoch,
      reason: "checkpoint-missing",
    });
    expect(m.words()).toContain("Terminal history needs a fresh starting point");
    // Snapshots are shown instead; their frame's reply ends the fault.
    await m.render({ vt: null, fontSize: 15 });
    await m.message({ type: "ack", document: "doc", revision: 2 });
    expect(m.words()).not.toContain("Terminal history needs a fresh starting point");
    expect(searches()).toHaveLength(1);
  } finally {
    await m.close();
  }
});

it("keeps the raw watchdog when a snapshot model is coalesced away", async () => {
  vi.useFakeTimers();
  const { VtLog } = await import("../src/net/mobile-screen-stream");
  const log = new VtLog(1, 80, 24, new TextEncoder().encode("seed"));
  const onVtError = vi.fn();
  const m = await mountTerminal({ vt: { log, length: 0 }, onVtError });
  try {
    await m.message({ type: "ready", document: "doc" });
    await m.message({ type: "ack", document: "doc", revision: 1 });
    await m.render({ fontSize: 15 });
    await m.render({ vt: null });
    await m.render({ vt: { log, length: 0 } });
    await act(async () => vi.advanceTimersByTime(10_001));
    expect(onVtError).toHaveBeenCalledExactlyOnceWith(log, "renderer");
  } finally {
    await m.close();
    vi.useRealTimers();
  }
});

it.each(["onRenderProcessGone", "onContentProcessDidTerminate", "onError", "runtime-error"])(
  "reports %s to the retained owner and detaches the stopped raw renderer",
  async (event) => {
    const { VtReplayLog } = await import("../src/terminal/vt-replay-log");
    const log = new VtReplayLog(
      {
        kind: "vt-seed",
        generation: 1,
        cols: 40,
        rows: 4,
        capture: "C".repeat(22),
        disposition: "initial",
        reason: "start",
        cursor: "real",
        alternate: "real",
      },
      new TextEncoder().encode("saved"),
    );
    const onVtError = vi.fn();
    const m = await mountTerminal({ vt: { log, length: 0 }, onVtError });
    try {
      await m.message({ type: "ready", document: "doc" });
      await m.message({ type: "ack", document: "doc", revision: 1 });
      log.apply(0);
      const web = m.root.container.queryAll((node) => node.type === "WebView")[0]!;
      if (event === "runtime-error") await m.message({ type: "error", document: "doc" });
      else await act(async () => web.props[event]());
      expect(onVtError).toHaveBeenCalledExactlyOnceWith(log, "renderer");
      expect(log.isRestoring).toBe(true);
      expect(log.hasRetained).toBe(true);
      // Stopped by the system, it starts again by itself; a page that failed waits for a tap.
      const stopped = event === "onRenderProcessGone" || event === "onContentProcessDidTerminate";
      expect(m.words().includes("Reload terminal renderer")).toBe(!stopped);
    } finally {
      await m.close();
      log.dispose();
    }
  },
);

it("reports an existing surface load failure when the first native seed arrives later", async () => {
  const { VtReplayLog } = await import("../src/terminal/vt-replay-log");
  const log = new VtReplayLog(
    {
      kind: "vt-seed",
      generation: 1,
      cols: 40,
      rows: 4,
      capture: "C".repeat(22),
      disposition: "initial",
      reason: "start",
      cursor: "real",
      alternate: "real",
    },
    new TextEncoder().encode("saved"),
  );
  const onVtError = vi.fn();
  const m = await mountTerminal({ onVtError });
  try {
    await act(async () => m.web().props.onError());
    expect(onVtError).not.toHaveBeenCalled();
    await m.render({ vt: { log, length: 0 } });
    expect(onVtError).toHaveBeenCalledExactlyOnceWith(log, "renderer");
    expect(log.isRestoring).toBe(true);
  } finally {
    await m.close();
    log.dispose();
  }
});

it("offers Reload again after a native crash followed by a rejected restore, then replaces an unusable checkpoint", async () => {
  const { VtReplayLog } = await import("../src/terminal/vt-replay-log");
  const log = new VtReplayLog(
    {
      kind: "vt-seed",
      generation: 1,
      cols: 40,
      rows: 4,
      capture: "C".repeat(22),
      disposition: "initial",
      reason: "start",
      cursor: "real",
      alternate: "real",
    },
    new TextEncoder().encode("saved"),
  );
  const onVtError = vi.fn();
  const m = await mountTerminal({ vt: { log, length: 0 }, onVtError });
  const reload = () =>
    m.root.container.queryAll(
      (node) => node.type === "Text" && node.props.children === "Reload terminal renderer",
    )[0];
  try {
    await m.message({ type: "ready", document: "original" });
    await m.message({ type: "ack", document: "original", revision: 1 });
    log.apply(0);
    await act(async () => m.web().props.onRenderProcessGone());
    expect(reload()).toBeUndefined();
    for (const document of ["retry-one", "retry-two"]) {
      if (document === "retry-two") await act(async () => reload()!.parent!.props.onPress());
      await m.message({ type: "ready", document });
      await m.message({ type: "ack", document, revision: 1 });
      const script = scripts.filter((value) => value.startsWith("window.shellbellVt(")).at(-1)!;
      const message = JSON.parse(
        script.slice("window.shellbellVt(".length, -");true;".length),
      ) as TerminalVtMessage;
      await m.message({
        type: "vt-error",
        document,
        sequence: message.sequence,
        epoch: message.epoch,
        reason: "renderer",
      });
      expect(reload()).toBeDefined();
    }
    expect(onVtError.mock.calls.map(([, reason]) => reason)).toEqual([
      "renderer",
      "renderer",
      "checkpoint-missing",
    ]);
  } finally {
    await m.close();
    log.dispose();
  }
});

it("sends the terminal page its font once the page has loaded", async () => {
  scripts.length = 0;
  const m = await mountTerminal();
  try {
    expect(scripts.some((script) => script.startsWith("window.shellbellFont("))).toBe(false);
    await act(async () => m.web().props.onLoadEnd());
    // This test's native module has no font, so the page is told to use its fallback.
    expect(scripts).toContain("window.shellbellFont(null);true;");
  } finally {
    await m.close();
  }
});

it("leaves a terminal the system stopped under Chat to the screen, and doesn't start it again", async () => {
  const onStoppedCovered = vi.fn();
  const m = await mountTerminal({ covered: true, onStoppedCovered });
  try {
    await m.message({ type: "ready", document: "one" });
    const web = m.web();
    await act(async () => web.props.onRenderProcessGone());
    expect(onStoppedCovered).toHaveBeenCalledOnce();
    // Not loaded again: the same page, stopped, until the screen lets it go.
    expect(m.words()).toContain("Reload terminal renderer");
  } finally {
    await m.close();
  }
});

it("turns selection on in a terminal opened for it, once its first page is there", async () => {
  const onSelectingChange = vi.fn();
  const m = await mountTerminal({ selecting: true, searchOpen: true, onSelectingChange });
  try {
    scripts.length = 0;
    await m.message({ type: "ready", document: "doc" });
    expect(onSelectingChange).not.toHaveBeenCalled();
    // The page takes commands once it has drawn its first frame, which a raw stream makes it
    // wait for: told before, it would hear nothing and the selection never start.
    const select = { type: "select", enabled: true, document: "doc" };
    expect(m.commands()).not.toContainEqual(select);
    const field = m.root.container.queryAll(
      (node) => node.props.accessibilityLabel === "Find in loaded terminal history",
    )[0]!;
    await act(async () => field.props.onChangeText("err"));
    await act(async () => field.props.onChangeText("erro"));
    expect(m.commands()).toEqual([]);
    await m.message({ type: "ack", document: "doc", revision: 1 });
    expect(m.commands()).toContainEqual(select);
    // A search typed meanwhile ran then too, the latest of it.
    const searches = m.commands().filter((command) => command.type === "search");
    expect(searches).toHaveLength(1);
    expect(searches[0]).toMatchObject({ text: "erro", direction: "next", document: "doc" });
    // Once: a later frame doesn't turn it on again.
    scripts.length = 0;
    await m.render({ rows: [...baseProps.rows] });
    await m.message({ type: "ack", document: "doc", revision: 2 });
    expect(m.commands()).not.toContainEqual(select);
  } finally {
    await m.close();
  }
});

it("lets go of a terminal that stopped too often to start again, once Chat covers it", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  const onStoppedCovered = vi.fn();
  const m = await mountTerminal({ onStoppedCovered });
  const stop = () => act(async () => m.web().props.onRenderProcessGone());
  try {
    await m.message({ type: "ready", document: "one" });
    await stop();
    await m.message({ type: "ready", document: "two" });
    // Again within the minute: it waits for a tap, in sight.
    await stop();
    expect(m.words()).toContain("Reload terminal renderer");
    expect(onStoppedCovered).not.toHaveBeenCalled();
    await m.render({ covered: true });
    expect(onStoppedCovered).toHaveBeenCalledOnce();
  } finally {
    await m.close();
    vi.useRealTimers();
  }
});

it("starts a stopped terminal again by itself, once the app is in front, but not in a loop", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  const m = await mountTerminal({});
  const stop = () => act(async () => m.web().props.onRenderProcessGone());
  const stopped = () => m.words().includes("Reload terminal renderer");
  try {
    await m.message({ type: "ready", document: "one" });
    appState.currentState = "background";
    await stop();
    expect(stopped()).toBe(true);
    appState.currentState = "active";
    await act(async () => appState.listener("active"));
    expect(stopped()).toBe(false);
    await m.message({ type: "ready", document: "two" });
    await stop();
    expect(stopped()).toBe(true);
    // Back too soon: it still waits, and nothing times out a page that isn't there.
    await act(async () => appState.listener("active"));
    await act(async () => vi.advanceTimersByTime(20_000));
    expect(m.words()).toContain("Terminal renderer was stopped by the system");
    vi.setSystemTime(Date.now() + 60_000);
    await act(async () => appState.listener("active"));
    expect(stopped()).toBe(false);
  } finally {
    appState.currentState = "active";
    await m.close();
    vi.useRealTimers();
  }
});
