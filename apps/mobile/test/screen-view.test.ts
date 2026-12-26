import {
  act,
  type ComponentProps,
  createElement,
  forwardRef,
  type ReactNode,
  useImperativeHandle,
} from "react";
import { createRoot } from "test-renderer";
import { describe, expect, it, vi } from "vitest";
import { MobileScreenStream, type MobileStreamSnapshot } from "../src/net/mobile-screen-stream";
import type { ScreenView as ScreenViewType } from "../src/screen/ScreenView";

it("hides history and reading controls for the keyboard without replacing the terminal", async () => {
  // Healthy history has no bar at all; a failed load keeps its inline retry until typing.
  const m = await mount({ stream: stream("unavailable") });
  try {
    const terminal = m.find("XtermView");
    expect(m.button("Retry history")).toBeDefined();
    await m.render({ hideToolbar: true });
    expect(m.button("Retry history")).toBeUndefined();
    expect(m.find("XtermView")).toBe(terminal);
    expect(terminal.props.hideToolbar).toBe(true);
    await m.render({ readingMode: true });
    await m.render({ hideToolbar: false });
    expect(m.button("Retry history")).toBeDefined();
    // Select text lives in the session menu; Reading view keeps no permanent row for it.
    expect(m.button("Select text")).toBeUndefined();
  } finally {
    await m.close();
  }
});

it("docks the same round Jump to live button in Reading view", async () => {
  const m = await mount({ readingMode: true });
  try {
    expect(m.button("Jump to live")).toBeUndefined();
    await act(async () =>
      m.find("FlashList").props.onScroll({
        nativeEvent: {
          contentOffset: { y: 0 },
          contentSize: { height: 2_000 },
          layoutMeasurement: { height: 400 },
        },
      }),
    );
    expect(m.button("Jump to live").props.style).toMatchObject({
      position: "absolute",
      right: 12,
      bottom: 12,
      width: 44,
      height: 44,
    });
    expect(m.words()).not.toContain("Jump to live");
    await act(async () => m.button("Jump to live").props.onPress());
    expect(m.button("Jump to live")).toBeUndefined();
  } finally {
    await m.close();
  }
});

/** The scroll event a drag starts with, `y` points below the top of the list. */
const dragFrom = (y: number) => ({ nativeEvent: { contentOffset: { x: 0, y } } });

describe("older history without a Load older bar", () => {
  it("loads when a Reading drag starts at the top of history shorter than the screen", async () => {
    const m = await mount({ readingMode: true });
    try {
      // The list reported its top once at mount, before any drag, and does not again.
      await act(async () => m.find("FlashList").props.onStartReached());
      expect(m.load).not.toHaveBeenCalled();
      await act(async () => m.find("FlashList").props.onScrollBeginDrag(dragFrom(0)));
      expect(m.load).toHaveBeenCalledOnce();
    } finally {
      await m.close();
    }
  });

  it.each([false, true])(
    "loads by reaching the top of the scrollback, never from a resting bar (reading=%s)",
    async (readingMode) => {
      const m = await mount({ readingMode });
      try {
        expect(m.button("Load older")).toBeUndefined();
        expect(m.words()).not.toContain("Load older");
        await act(async () => {
          if (readingMode) {
            m.find("FlashList").props.onScrollBeginDrag(dragFrom(100));
            m.find("FlashList").props.onStartReached();
          } else m.find("XtermView").props.onLoadOlder(true);
        });
        expect(m.load).toHaveBeenCalledOnce();
      } finally {
        await m.close();
      }
    },
  );

  it("shows an inline loading row over the top of the scrollback while a page loads", async () => {
    const m = await mount();
    const loading = () =>
      m.root.container.queryAll(
        (node) => node.props.accessibilityLabel === "Loading older history",
      )[0];
    try {
      expect(loading()).toBeUndefined();
      await m.render({ stream: stream("loading") });
      expect(loading()).toBeDefined();
      expect(loading()!.props.pointerEvents).toBe("none");
      expect(loading()!.props.style).toMatchObject({ position: "absolute", top: 8 });
      expect(m.words()).toContain("Loading older…");
      // Overlaid, not inserted: the terminal keeps its size while the page arrives.
      expect(m.find("XtermView")).toBeDefined();
      await m.render({ stream: stream("ready") });
      expect(loading()).toBeUndefined();
    } finally {
      await m.close();
    }
  });

  it("offers Retry history inline only after a failure", async () => {
    const m = await mount();
    try {
      expect(m.button("Retry history")).toBeUndefined();
      await m.render({ stream: stream("unavailable") });
      expect(m.words()).toContain("Couldn’t load older lines just now");
      await act(async () => m.button("Retry history").props.onPress());
      expect(m.load).toHaveBeenCalledOnce();
      await m.render({ stream: stream("ready") });
      expect(m.button("Retry history")).toBeUndefined();
    } finally {
      await m.close();
    }
  });
});

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT =
  true;
vi.mock("react-native", () => ({
  AppState: { currentState: "active", addEventListener: () => ({ remove: () => {} }) },
  Platform: { OS: "android" },
  ActivityIndicator: "ActivityIndicator",
  Modal: "Modal",
  Pressable: "Pressable",
  ScrollView: "ScrollView",
  Text: "Text",
  View: "View",
  useWindowDimensions: () => ({ width: 390, height: 800 }),
}));
vi.mock("react-native-safe-area-context", () => ({
  SafeAreaProvider: ({ children }: { children: ReactNode }) => children,
  useSafeAreaInsets: () => ({ top: 24, bottom: 16, left: 0, right: 0 }),
}));
const clipboard = vi.hoisted(() => ({ setStringAsync: vi.fn(async (_text: string) => true) }));
vi.mock("expo-clipboard", () => clipboard);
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
vi.mock("../src/store/computers", () => ({
  useUiStore: (select: (value: object) => unknown) =>
    select({ fontSize: 12, fitWidth: false, setFontSize() {}, commitFontSize() {} }),
}));
vi.mock("../src/terminal/XtermView", () => ({
  XtermView: (props: { statusOverlay?: ReactNode }) =>
    createElement("XtermView", props, props.statusOverlay),
}));
vi.mock("@shopify/flash-list", () => ({
  FlashList: forwardRef(function List(
    props: { data: Array<{ key: string }>; renderItem: (value: { item: unknown }) => ReactNode },
    ref,
  ) {
    useImperativeHandle(ref, () => ({ scrollToEnd() {} }));
    return createElement(
      "FlashList",
      props,
      props.data.map((item) => createElement("Row", { key: item.key }, props.renderItem({ item }))),
    );
  }),
}));
const screen = {
  cols: 80,
  rows: 1,
  cursor: { x: 4, y: 0 },
  lines: [{ r: [{ t: "live output" }] }],
  scrollbackTotal: 10,
  gen: 1,
};
function stream(
  historyStatus: MobileStreamSnapshot["historyStatus"] = "ready",
): MobileStreamSnapshot {
  return {
    status: "live",
    historyStatus,
    screen,
    history: {
      anchor: { subscriptionId: "old", generation: 1, before: 10 },
      nextBefore: 9,
      readOnly: false,
      rows: [{ key: "old:9", row: 9, line: { r: [{ t: "earlier " }], w: true } }],
      gaps: [],
      encodedBytes: 20,
    },
  };
}
async function mount(extra: Partial<ComponentProps<typeof ScreenViewType>> = {}) {
  const { ScreenView } = await import("../src/screen/ScreenView");
  const root = createRoot();
  const load = vi.fn();
  const protect = vi.fn();
  const retry = vi.fn();
  const refresh = vi.fn();
  const selecting = vi.fn();
  let props: ComponentProps<typeof ScreenViewType> = {
    stream: stream(),
    accent: "#0f0",
    blinking: false,
    inferredCursor: false,
    onLoadOlder: load,
    onProtectHistory: protect,
    onRetryOutput: retry,
    onRefreshHistory: refresh,
    onSelectingChange: selecting,
    ...extra,
  };
  const render = async (next: Partial<typeof props> = {}) => {
    props = { ...props, ...next };
    await act(async () => root.render(createElement(ScreenView, props)));
  };
  await render();
  const find = (type: string) => root.container.queryAll((node) => node.type === type)[0]!;
  const words = () =>
    root.container
      .queryAll((node) => node.type === "Text")
      .flatMap((node) => node.children)
      .join(" ");
  const button = (label: string) =>
    root.container.queryAll((node) => node.props.accessibilityLabel === label)[0]!;
  return {
    root,
    render,
    find,
    words,
    button,
    load,
    protect,
    retry,
    refresh,
    selecting,
    close: async () => {
      await act(async () => root.unmount());
    },
  };
}
describe("mounted ScreenView with xterm terminal and prose reading", () => {
  it("explains a native read limit without offering a futile retry or claiming truncation", async () => {
    const m = await mount({ stream: stream("limited") });
    try {
      expect(m.words()).toContain("This terminal doesn’t share lines older than this");
      expect(m.words()).not.toContain("detached");
      expect(m.words()).not.toContain("truncated");
      expect(m.button("Retry history")).toBeUndefined();
      expect(m.button("Load older")).toBeUndefined();
      expect(m.find("XtermView")).toBeDefined();
    } finally {
      await m.close();
    }
  });

  it("offers refresh when newer output has scrolled beyond the loaded history origin", async () => {
    const current = stream("end");
    const m = await mount({ stream: { ...current, screen: { ...screen, scrollbackTotal: 14 } } });
    try {
      expect(m.button("Refresh history")).toBeDefined();
      await act(async () => m.button("Refresh history").props.onPress());
      expect(m.refresh).toHaveBeenCalledOnce();
      expect(m.words()).not.toContain("The terminal changed, so older lines stopped loading");
    } finally {
      await m.close();
    }
  });

  it("shows no snapshot history notice while the terminal streams its own output", async () => {
    const current = stream("unavailable");
    const { VtLog } = await import("../src/net/mobile-screen-stream");
    const log = new VtLog(1, 80, 3, new TextEncoder().encode("prompt"));
    const m = await mount({
      stream: {
        ...current,
        // History cached from Reading view, now detached, is still in the snapshot.
        history: { ...current.history!, readOnly: true },
        vt: { log, length: 0 },
      },
    });
    try {
      expect(m.button("Refresh history")).toBeUndefined();
      expect(m.button("Retry history")).toBeUndefined();
      expect(m.words()).not.toContain("The terminal changed, so older lines stopped loading");
    } finally {
      await m.close();
    }
  });

  it("still shows history notices in Reading view while a raw log is cached", async () => {
    const current = stream("unavailable");
    const { VtLog } = await import("../src/net/mobile-screen-stream");
    const log = new VtLog(1, 80, 3, new TextEncoder().encode("prompt"));
    const m = await mount({
      readingMode: true,
      stream: {
        ...current,
        history: { ...current.history!, readOnly: true },
        vt: { log, length: 0 },
      },
    });
    try {
      expect(m.button("Refresh history")).toBeDefined();
    } finally {
      await m.close();
    }
  });

  it("lets a temporarily unavailable refresh retry while cached rows remain read-only", async () => {
    const current = stream("unavailable");
    const m = await mount({
      stream: {
        ...current,
        historyRefreshPending: true,
        history: { ...current.history!, readOnly: true },
      },
    });
    try {
      expect(m.button("Retry history")).toBeDefined();
      await act(async () => m.button("Retry history").props.onPress());
      expect(m.load).toHaveBeenCalledOnce();
      expect(m.refresh).not.toHaveBeenCalled();
    } finally {
      await m.close();
    }
  });
  it("resolves the current source span when a visible Reading paragraph grows", async () => {
    const m = await mount({ readingMode: true });
    try {
      const paragraph = m.find("FlashList").props.data[0];
      await act(async () =>
        m.find("FlashList").props.onViewableItemsChanged({ viewableItems: [{ item: paragraph }] }),
      );
      await m.render({
        stream: {
          ...stream(),
          screen: {
            ...screen,
            rows: 2,
            lines: [{ r: [{ t: "live output" }], w: true }, { r: [{ t: "continued" }] }],
          },
        },
      });
      await m.render({ selecting: true });
      const selected = m.root.container.queryAll(
        (node) => node.type === "Text" && node.props.selectable,
      )[0]!;
      expect(selected.children.join("")).toBe("earlier \nlive output\ncontinued");
    } finally {
      await m.close();
    }
  });
  it("reports a declined clipboard write without claiming success", async () => {
    clipboard.setStringAsync.mockResolvedValueOnce(false);
    const m = await mount({ readingMode: true });
    try {
      await act(async () =>
        m.find("FlashList").props.onViewableItemsChanged({
          viewableItems: [{ item: m.find("FlashList").props.data.at(-1) }],
        }),
      );
      await m.render({ selecting: true });
      await act(async () => m.button("Copy snapshot").props.onPress());
      expect(m.words()).toContain("Could not copy. Try again.");
      expect(m.words()).not.toContain("Copied");
    } finally {
      await m.close();
    }
  });
  it("keeps selection available when a resize retains the same visible paragraph", async () => {
    const m = await mount({ readingMode: true });
    try {
      const paragraph = m.find("FlashList").props.data[0];
      await act(async () =>
        m.find("FlashList").props.onViewableItemsChanged({ viewableItems: [{ item: paragraph }] }),
      );
      await act(async () =>
        m.find("View").props.onLayout({ nativeEvent: { layout: { width: 700, height: 300 } } }),
      );
      await m.render({ selecting: true });
      expect(m.root.container.queryAll((node) => node.type === "Modal")).toHaveLength(1);
    } finally {
      await m.close();
    }
  });
  it("reports a clipboard failure without claiming success", async () => {
    clipboard.setStringAsync.mockRejectedValueOnce(new Error("unavailable"));
    const m = await mount({ readingMode: true });
    try {
      await act(async () =>
        m.find("FlashList").props.onViewableItemsChanged({
          viewableItems: [{ item: m.find("FlashList").props.data.at(-1) }],
        }),
      );
      await m.render({ selecting: true });
      await act(async () => m.button("Copy snapshot").props.onPress());
      expect(m.words()).toContain("Could not copy. Try again.");
      expect(m.words()).not.toContain("Copied");
    } finally {
      await m.close();
    }
  });
  it("passes the screen's search and selection requests to the terminal", async () => {
    const onSearchOpenChange = vi.fn();
    const onSelectionChange = vi.fn();
    const onCopied = vi.fn();
    const m = await mount({
      searchOpen: true,
      selecting: true,
      onSearchOpenChange,
      onSelectionChange,
      onCopied,
    });
    try {
      expect(m.find("XtermView").props).toMatchObject({
        searchOpen: true,
        selecting: true,
        onSearchOpenChange,
        onSelectingChange: m.selecting,
        onSelectionChange,
        onCopied,
      });
      // Terminal selection is the screen's contextual bar, not a reading snapshot sheet.
      expect(m.root.container.queryAll((node) => node.type === "Modal")).toHaveLength(0);
    } finally {
      await m.close();
    }
  });

  it("selects only visible output, freezes the snapshot, and copies only on request", async () => {
    clipboard.setStringAsync.mockClear();
    const sample = stream();
    const m = await mount({
      readingMode: true,
      stream: {
        ...sample,
        history: {
          ...sample.history!,
          rows: [{ ...sample.history!.rows[0]!, line: { r: [{ t: "earlier" }] } }],
        },
      },
    });
    try {
      // A request before FlashList reports what is visible waits for that report.
      await m.render({ selecting: true });
      expect(m.root.container.queryAll((node) => node.type === "Modal")).toHaveLength(0);
      await act(async () =>
        m.find("FlashList").props.onViewableItemsChanged({
          viewableItems: [{ item: m.find("FlashList").props.data.at(-1) }],
        }),
      );
      const selected = () =>
        m.root.container.queryAll((node) => node.type === "Text" && node.props.selectable)[0]!;
      expect(selected().children.join("")).toBe("live output");
      expect(clipboard.setStringAsync).not.toHaveBeenCalled();
      await m.render({
        stream: { ...stream(), screen: { ...screen, lines: [{ r: [{ t: "changed" }] }] } },
      });
      expect(selected().children.join("")).toBe("live output");
      await act(async () => m.button("Copy snapshot").props.onPress());
      expect(clipboard.setStringAsync).toHaveBeenCalledExactlyOnceWith("live output");
      await act(async () => m.button("Close selection").props.onPress());
      expect(m.selecting).toHaveBeenLastCalledWith(false);
      await m.render({ selecting: false });
      expect(m.root.container.queryAll((node) => node.type === "Modal")).toHaveLength(0);
      expect(m.load).not.toHaveBeenCalled();
    } finally {
      await m.close();
    }
  });

  it("requires a fresh visible range after switching to Reading", async () => {
    const m = await mount();
    try {
      await act(async () => m.find("XtermView").props.onViewport("old:9", false, "old:9", "old:9"));
      await m.render({ readingMode: true, selecting: true });
      // The terminal's old visible range is not reused for Reading's paragraphs.
      expect(m.root.container.queryAll((node) => node.type === "Modal")).toHaveLength(0);
      const paragraph = m.find("FlashList").props.data[0];
      await act(async () =>
        m.find("FlashList").props.onViewableItemsChanged({ viewableItems: [{ item: paragraph }] }),
      );
      const selected = m.root.container.queryAll(
        (node) => node.type === "Text" && node.props.selectable,
      )[0]!;
      expect(selected.children.join("")).toBe("earlier \nlive output");
      await act(async () => m.find("Modal").props.onRequestClose());
      await m.render({ readingMode: false, selecting: false });
      expect(m.find("XtermView").props.initialAnchor).toBe("old:9");
    } finally {
      await m.close();
    }
  });
  it("passes source cells and cursor without resizing remote columns to phone width", async () => {
    const m = await mount();
    try {
      expect(m.find("XtermView").props.cols).toBe(80);
      expect(
        m.find("XtermView").props.rows.map((r: { absoluteRow?: number }) => r.absoluteRow),
      ).toEqual([9, 10]);
      expect(m.find("XtermView").props.cursor).toMatchObject({ x: 4, y: 0 });
      await act(async () =>
        m.find("View").props.onLayout({ nativeEvent: { layout: { width: 700, height: 300 } } }),
      );
      expect(m.find("XtermView").props.cols).toBe(80);
      expect(m.load).not.toHaveBeenCalled();
    } finally {
      await m.close();
    }
  });
  it("retains the source reading anchor across prose mode and history prepend", async () => {
    const m = await mount();
    try {
      await act(async () => m.find("XtermView").props.onViewport("old:9", false));
      expect(m.protect).toHaveBeenCalledWith("old:9");
      await m.render({ readingMode: true });
      expect(m.find("FlashList").props.data[0].sourceKeys).toEqual(["old:9", "live:0"]);
      expect(m.find("FlashList").props.initialScrollIndex).toBe(0);
      expect(
        m.find("FlashList").props.maintainVisibleContentPosition.startRenderingFromBottom,
      ).toBe(false);
      const previous = stream();
      const next = {
        ...previous,
        history: {
          ...previous.history!,
          rows: [
            { key: "old:8", row: 8, line: { r: [{ t: "before" }] } },
            ...previous.history!.rows,
          ],
        },
      };
      await m.render({ stream: next });
      await m.render({ readingMode: false });
      expect(m.find("XtermView").props.initialAnchor).toBe("old:9");
      expect(m.load).not.toHaveBeenCalled();
    } finally {
      await m.close();
    }
  });
  it.each(["width", "height"])(
    "invalidates an armed prose history gesture after %s changes",
    async (dimension) => {
      const m = await mount({ readingMode: true });
      try {
        await act(async () => m.find("FlashList").props.onScrollBeginDrag(dragFrom(100)));
        await act(async () =>
          m.find("View").props.onLayout({
            nativeEvent: {
              layout: {
                width: dimension === "width" ? 700 : 390,
                height: dimension === "height" ? 300 : 700,
              },
            },
          }),
        );
        await act(async () => m.find("FlashList").props.onStartReached());
        expect(m.load).not.toHaveBeenCalled();
        await act(async () => {
          m.find("FlashList").props.onScrollBeginDrag(dragFrom(100));
          m.find("FlashList").props.onStartReached();
          m.find("FlashList").props.onStartReached();
        });
        expect(m.load).toHaveBeenCalledOnce();
      } finally {
        await m.close();
      }
    },
  );
  it("ignores empty and gap-only prose visibility notifications", async () => {
    const m = await mount({ readingMode: true });
    try {
      await act(async () => {
        m.find("FlashList").props.onViewableItemsChanged({ viewableItems: [] });
        m.find("FlashList").props.onViewableItemsChanged({
          viewableItems: [{ item: { kind: "gap" } }],
        });
      });
      expect(m.protect).not.toHaveBeenCalled();
      expect(m.load).not.toHaveBeenCalled();
    } finally {
      await m.close();
    }
  });
  it("retains omitted-history markers between history and current output", async () => {
    const value = { ...stream(), screen: { ...screen, scrollbackTotal: 20 } };
    const m = await mount({ stream: value });
    try {
      expect(m.find("XtermView").props.rows.map((r: { kind: string }) => r.kind)).toEqual([
        "line",
        "gap",
        "line",
      ]);
    } finally {
      await m.close();
    }
  });
  it.each(["loading", "ready"] as const)(
    "gates deliberate history requests when status is %s",
    async (status) => {
      const m = await mount({ stream: stream(status) });
      try {
        await act(async () => m.find("XtermView").props.onLoadOlder(true));
        expect(m.load).toHaveBeenCalledTimes(status === "ready" ? 1 : 0);
      } finally {
        await m.close();
      }
    },
  );
  it("retains the last complete screen while a replacement stream loads", async () => {
    const m = await mount({
      stream: { status: "loading", historyStatus: "waiting" },
      fallbackScreen: screen,
    });
    try {
      expect(m.find("XtermView").props.rows.at(-1).line.r[0].t).toBe("live output");
      expect(m.words()).toContain("Updating output");
    } finally {
      await m.close();
    }
  });
  it("offers bounded retry after a real receiver timeout", async () => {
    let now = 0;
    const receiver = new MobileScreenStream({
      subscriptionId: "S".repeat(22),
      sessionId: "tmux:a",
      now: () => now,
      sendControl: () => true,
    });
    receiver.start();
    now = 5001;
    receiver.tick();
    const m = await mount({ stream: receiver.snapshot });
    try {
      expect(m.words()).toContain("Output stopped: delivery stalled");
      await act(async () => m.button("Retry output").props.onPress());
      expect(m.retry).toHaveBeenCalledOnce();
    } finally {
      await m.close();
    }
  });
  it("shows loading rather than a failure while output retries automatically", async () => {
    const m = await mount({
      stream: { status: "closed", error: "stalled", historyStatus: "reset" },
      outputRetrying: true,
    });
    try {
      expect(m.words()).toContain("Waiting for output…");
      expect(m.words()).not.toContain("Output stopped");
      expect(m.button("Retry output")).toBeUndefined();
      await m.render({ stream: { ...stream(), status: "closed", error: "stalled" } });
      expect(m.words()).toContain("Updating output…");
      await m.render({ outputRetrying: false });
      expect(m.words()).toContain("Output stopped: delivery stalled");
      expect(m.button("Retry output")).toBeDefined();
    } finally {
      await m.close();
    }
  });
  it.each(["screen-too-large", "unsupported"] as const)(
    "retains complete output and marks it stale after %s",
    async (error) => {
      const m = await mount({ stream: { ...stream(), status: "closed", error } });
      try {
        expect(m.find("XtermView").props.rows.at(-1).line.r[0].t).toBe("live output");
        expect(m.words()).toContain("Output stopped");
        await act(async () => m.button("Retry output").props.onPress());
        expect(m.retry).toHaveBeenCalledOnce();
        await m.render({ stream: stream() });
        expect(m.words()).not.toContain("Output stopped");
      } finally {
        await m.close();
      }
    },
  );
  it.each(["reset", "unavailable"] as const)(
    "keeps live output live when only history is %s",
    async (status) => {
      const m = await mount({ stream: stream(status) });
      try {
        expect(m.words()).not.toContain("Output stopped");
        expect(m.find("XtermView").props.rows.at(-1).line.r[0].t).toBe("live output");
      } finally {
        await m.close();
      }
    },
  );
  it.each([
    ["unavailable", "Retry history"],
    ["oversized", "Skip line"],
    ["truncated", "Refresh history"],
  ] as const)("keeps press/focus feedback on %s history actions", async (status, label) => {
    const skip = vi.fn();
    const m = await mount({ stream: stream(status), onSkipOversized: skip });
    try {
      const idle = m.button(label).props.style({ pressed: false }).backgroundColor;
      expect(m.button(label).props.style({ pressed: true }).backgroundColor).not.toBe(idle);
      await act(async () => m.button(label).props.onFocus());
      expect(m.button(label).props.style({ pressed: false }).backgroundColor).not.toBe(idle);
      await act(async () => m.button(label).props.onPress());
      expect(
        status === "unavailable" ? m.load : status === "oversized" ? skip : m.refresh,
      ).toHaveBeenCalledOnce();
    } finally {
      await m.close();
    }
  });
});

it("shows recovery and replacement reasons without adding a healthy output bar", async () => {
  const m = await mount({ stream: { ...stream(), output: { state: "live" } } });
  try {
    expect(m.words()).not.toMatch(/Catching up|Paused|Ended/);
    await m.render({ stream: { ...stream(), output: { state: "catching-up" } } });
    expect(m.words()).not.toContain("Catching up…");
    await m.render({ stream: { ...stream(), output: { state: "paused", reason: "route" } } });
    // A short reconnect leaves the terminal where it is.
    expect(m.words()).not.toContain("Waiting for a direct connection");
    await vi.waitFor(() => expect(m.words()).toContain("Waiting for a direct connection"), {
      timeout: 6000,
    });
    await act(async () => m.button("Retry output").props.onPress());
    expect(m.retry).toHaveBeenCalledOnce();
    await m.render({
      stream: { ...stream(), output: { state: "live", replacement: "herdr-idle" } },
    });
    expect(m.words()).toContain("Agent history reloaded; some earlier rows may be missing");
    await m.render({
      stream: {
        status: "closed",
        error: "session-gone",
        historyStatus: "end",
        output: { state: "ended" },
      },
    });
    expect(m.words()).toContain("Ended");
    expect(m.button("Retry output")).toBeUndefined();
  } finally {
    await m.close();
  }
});

it.each([false, true])(
  "keeps visible terminal content stable across receive/render progress (raw=%s)",
  async (raw) => {
    const { VtLog } = await import("../src/net/mobile-screen-stream");
    const log = new VtLog(1, 80, 24, new TextEncoder().encode("unchanged prompt"));
    const current: MobileStreamSnapshot = {
      ...stream(),
      // Raw output can be available without a snapshot fallback.
      ...(raw ? { screen: undefined, vt: { log, length: 0 } } : {}),
      output: { state: "live" },
    };
    const m = await mount({ stream: current });
    try {
      const terminal = m.find("XtermView");
      const texts = m.words();
      const views = m.root.container.queryAll((node) => node.type === "View").length;
      for (const state of ["catching-up", "live", "catching-up", "live"] as const) {
        await m.render({ stream: { ...current, output: { state } } });
        expect(m.find("XtermView")).toBe(terminal);
        expect(m.words()).toBe(texts);
        expect(m.root.container.queryAll((node) => node.type === "View")).toHaveLength(views);
      }
      await m.render({ stream: { ...current, output: { state: "paused", reason: "route" } } });
      // A short reconnect leaves the terminal where it is.
      expect(m.words()).not.toContain("Waiting for a direct connection");
      await vi.waitFor(() => expect(m.words()).toContain("Waiting for a direct connection"), {
        timeout: 6000,
      });
      expect(m.button("Retry output")).toBeDefined();
    } finally {
      await m.close();
    }
  },
);

it("shows initial catch-up while no terminal content is available", async () => {
  const m = await mount({
    stream: { status: "loading", historyStatus: "end", output: { state: "catching-up" } },
  });
  try {
    expect(m.words()).toContain("Catching up…");
  } finally {
    await m.close();
  }
});

it.each([false, true])(
  "overlays pause recovery without resizing visible terminal (raw=%s)",
  async (raw) => {
    const { VtLog } = await import("../src/net/mobile-screen-stream");
    const log = new VtLog(1, 80, 24, new TextEncoder().encode("unchanged prompt"));
    const current: MobileStreamSnapshot = {
      ...stream(),
      ...(raw ? { screen: undefined, vt: { log, length: 0 } } : {}),
      output: { state: "live" },
    };
    const m = await mount({ stream: current });
    try {
      const terminal = m.find("XtermView");
      await m.render({ stream: { ...current, output: { state: "paused", reason: "source" } } });
      const notice = m.root.container.queryAll(
        (node) =>
          node.type === "View" &&
          node.children.some(
            (child) =>
              typeof child !== "string" &&
              child.type === "Text" &&
              child.children.some((text) => typeof text === "string" && text.startsWith("Paused")),
          ),
      )[0];
      expect(terminal.props.statusOverlay).toBeDefined();
      expect(notice?.parent).toBe(terminal);
      expect(m.find("XtermView")).toBe(terminal);
      await act(async () => m.button("Retry output").props.onPress());
      expect(m.retry).toHaveBeenCalledOnce();
      await m.render({ stream: current });
      expect(m.button("Retry output")).toBeUndefined();
      expect(m.find("XtermView")).toBe(terminal);
    } finally {
      await m.close();
    }
  },
);

it("loads raw older rows from a top gesture and offers explicit refresh after the capture expires", async () => {
  const { VtLog } = await import("../src/net/mobile-screen-stream");
  const log = new VtLog(1, 40, 4, new TextEncoder().encode("native"));
  const value = {
    status: "live" as const,
    historyStatus: "ready" as const,
    nativeHistory: true,
    nativeHistoryRefreshable: true,
    vt: { log, length: 1 },
  };
  const m = await mount({ stream: value });
  try {
    await act(async () => m.find("XtermView").props.onLoadOlder(true));
    expect(m.load).toHaveBeenCalledOnce();
    await m.render({ stream: { ...value, historyStatus: "loading" } });
    await act(async () => m.find("XtermView").props.onLoadOlder(true));
    expect(m.load).toHaveBeenCalledOnce();
    await m.render({ stream: { ...value, historyStatus: "reset" } });
    expect(m.words()).toContain("The terminal changed, so older lines stopped loading");
    await act(async () => m.button("Refresh history").props.onPress());
    expect(m.refresh).toHaveBeenCalledOnce();
    await m.render({ stream: { ...value, historyStatus: "oversized" } });
    expect(m.button("Skip line")).toBeUndefined();
    expect(m.button("Refresh history")).toBeDefined();
  } finally {
    await m.close();
  }
});

it("offers a refresh after a reconnect only once the reader looks for older lines", async () => {
  const { VtReplayLog } = await import("../src/terminal/vt-replay-log");
  const joined = (generation: number) => ({
    status: "live" as const,
    historyStatus: "reset" as const,
    nativeHistory: true,
    nativeHistoryRefreshable: true,
    vt: {
      log: new VtReplayLog(
        {
          kind: "vt-seed",
          generation,
          cols: 40,
          rows: 4,
          capture: "aaaaaaaaaaaaaaaaaaaaaa",
          disposition: "discontinuity",
          reason: "reconnect",
          cursor: "real",
          alternate: "real",
        },
        new TextEncoder().encode("native"),
      ),
      length: 1,
    },
  });
  const m = await mount({ stream: joined(1) });
  try {
    expect(m.words()).not.toMatch(/older lines|reconnected/);
    expect(m.button("Refresh history")).toBeUndefined();
    await act(async () => m.find("XtermView").props.onLoadOlder(false));
    expect(m.load).not.toHaveBeenCalled();
    expect(m.words()).toContain("Lines from before you reconnected may be missing");
    await act(async () => m.button("Refresh history").props.onPress());
    expect(m.refresh).toHaveBeenCalledOnce();
    // The next reconnect starts quiet again.
    await m.render({ stream: joined(2) });
    expect(m.button("Refresh history")).toBeUndefined();
  } finally {
    await m.close();
  }
});

it("shows a stitch gap notice in the Refresh history row instead of stacking a second line", async () => {
  const { VtLog } = await import("../src/net/mobile-screen-stream");
  const log = new VtLog(1, 40, 4, new TextEncoder().encode("native"));
  const value = {
    status: "live" as const,
    historyStatus: "reset" as const,
    nativeHistory: true,
    nativeHistoryRefreshable: true,
    vt: { log, length: 1 },
    output: { state: "live" as const, replacement: "herdr-idle" as const },
  };
  const m = await mount({ stream: value });
  try {
    const words = m.words();
    expect(words.split("Agent history reloaded; some earlier rows may be missing")).toHaveLength(2);
    expect(words).not.toContain("The terminal changed, so older lines stopped loading");
    expect(m.button("Refresh history")).toBeDefined();
    // A cleanly stitched replacement has nothing to refresh or announce.
    await m.render({ stream: { ...value, historyStatus: "end", output: { state: "live" } } });
    expect(m.words()).not.toMatch(/Agent history|terminal changed|rows may be missing/);
    expect(m.button("Refresh history")).toBeUndefined();
  } finally {
    await m.close();
  }
});

it("keeps raw history-limit notices tied to the current source", async () => {
  const { VtLog } = await import("../src/net/mobile-screen-stream");
  const log = new VtLog(1, 40, 4, new TextEncoder().encode("old"));
  const next = new VtLog(2, 40, 4, new TextEncoder().encode("new"));
  const m = await mount({
    stream: { status: "live", historyStatus: "end", vt: { log, length: 1 } },
  });
  try {
    const oldStatus = m.find("XtermView").props.onVtStatus;
    const facts = { alternate: false, cursorLine: "", cursorY: 0, rows: [], historyDropped: true };
    await act(async () => oldStatus(facts));
    expect(m.words()).toContain("Older lines dropped on phone to save memory");
    await m.render({
      stream: { status: "live", historyStatus: "end", vt: { log: next, length: 1 } },
    });
    await act(async () => oldStatus(facts));
    expect(m.words()).not.toContain("Older lines dropped");
    await act(async () =>
      m
        .find("XtermView")
        .props.onVtStatus({ ...facts, historyDropped: false, historyLimited: true }),
    );
    expect(m.words()).toContain("Phone history limit reached");
  } finally {
    await m.close();
  }
});
