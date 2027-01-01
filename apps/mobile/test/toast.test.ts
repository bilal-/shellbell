import { act, createElement } from "react";
import { createRoot } from "test-renderer";
import { expect, it, vi } from "vitest";
import { useConnectionsStore } from "../src/store/connections";
import { Toast } from "../src/ui/Toast";
import { ToastHost } from "../src/ui/ToastHost";

vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
const reader = vi.hoisted(() => ({ on: false }));
const window = vi.hoisted(() => ({ width: 400, height: 800, scale: 2, fontScale: 1 }));
vi.mock("expo-sqlite/kv-store", () => ({
  default: { getItemSync: () => null, setItemSync: () => undefined },
}));
vi.mock("react-native", () => ({
  useWindowDimensions: () => window,
  Platform: { OS: "android" },
  AccessibilityInfo: {
    isScreenReaderEnabled: async () => reader.on,
    addEventListener: () => ({ remove() {} }),
  },
  View: "View",
  Text: "Text",
  Pressable: "Pressable",
  StyleSheet: { absoluteFill: {} },
}));
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 30, bottom: 20, left: 0, right: 0 }),
}));

it("gives replacement messages a full reading interval and cancels timers on unmount", async () => {
  vi.useFakeTimers();
  const root = createRoot();
  const onDone = vi.fn();
  try {
    await act(async () => root.render(createElement(Toast, { text: "First message", onDone })));
    await act(async () => vi.advanceTimersByTime(2900));
    await act(async () => root.render(createElement(Toast, { text: "New message", onDone })));
    await act(async () => vi.advanceTimersByTime(2999));
    expect(onDone).not.toHaveBeenCalled();
    await act(async () => vi.advanceTimersByTime(1));
    expect(onDone).toHaveBeenCalledTimes(1);
    await act(async () => root.render(createElement(Toast, { text: "Last message", onDone })));
    await act(async () => root.unmount());
    await act(async () => vi.advanceTimersByTime(3000));
    expect(onDone).toHaveBeenCalledTimes(1);
  } finally {
    await act(async () => root.unmount());
    vi.useRealTimers();
  }
});

it("keeps a banner that opens something long enough to hear and find it with a screen reader", async () => {
  vi.useFakeTimers();
  reader.on = true;
  const root = createRoot();
  const onDone = vi.fn();
  try {
    await act(async () =>
      root.render(createElement(Toast, { text: "Needs your answer", onDone, onOpen() {} })),
    );
    await act(async () => vi.advanceTimersByTime(20_000));
    expect(onDone).not.toHaveBeenCalled();
    await act(async () => vi.advanceTimersByTime(6000));
    expect(onDone).toHaveBeenCalledOnce();
  } finally {
    reader.on = false;
    await act(async () => root.unmount());
    vi.useRealTimers();
  }
});

it("shows at the top, below the header, never over the composer or keyboard", async () => {
  const root = createRoot();
  await act(async () =>
    root.render(createElement(Toast, { text: "Claude rang in another session", onDone() {} })),
  );
  const box = root.container.queryAll((n) => n.type === "Pressable")[0]!;
  expect(box.props.style).not.toHaveProperty("bottom");
  // Below the status bar and the screen's header row.
  expect(box.props.style.top).toBeGreaterThan(30);
  await act(async () => root.unmount());
});

it("opens the session a banner is about, and stays out of the way of any other message", async () => {
  vi.useFakeTimers();
  const root = createRoot();
  const onOpen = vi.fn();
  const patch = (next: object) =>
    act(async () => useConnectionsStore.getState().patch("f1", () => next));
  const box = () => root.container.queryAll((n) => n.type === "Pressable")[0];
  try {
    await act(async () => root.render(createElement(ToastHost, { onOpen })));
    const text = "Claude · api: Needs your answer";
    await patch({ toast: text, toastSession: { text, sessionId: "tmux:%2", instance: "s1" } });
    // Another computer's message waits its turn, not under the finger.
    await act(async () => useConnectionsStore.getState().patch("a0", () => ({ toast: "Other" })));
    await act(async () =>
      useConnectionsStore.setState((s) => ({
        byComputer: { a0: s.byComputer.a0!, f1: s.byComputer.f1! },
      })),
    );
    expect(box()!.props.accessibilityRole).toBe("button");
    // Longer than a plain message, as it takes reaching for.
    await act(async () => vi.advanceTimersByTime(5000));
    await act(async () => box()!.props.onPress());
    expect(onOpen).toHaveBeenCalledExactlyOnceWith("f1", "tmux:%2", "s1");
    expect(box()!.props.disabled).toBe(true);
    await act(async () => vi.advanceTimersByTime(3000));
    expect(box()).toBeUndefined();
    // Another message in its place must not open that session.
    await patch({ toast: text, toastSession: { text, sessionId: "tmux:%2" } });
    await patch({ toast: "Not sent" });
    expect(box()!.props.pointerEvents).toBe("none");
    expect(box()!.props.disabled).toBe(true);
    await act(async () => vi.advanceTimersByTime(3000));
    expect(box()).toBeUndefined();
  } finally {
    await act(async () => root.unmount());
    vi.useRealTimers();
  }
});

it("keeps to the open session beside a list, off the list's own buttons", async () => {
  const root = createRoot();
  const style = () => root.container.queryAll((n) => n.type === "Pressable")[0]!.props.style;
  Object.assign(window, { width: 1280, height: 800 });
  try {
    await act(async () => root.render(createElement(Toast, { text: "Hello", onDone() {} })));
    expect(style().left).toBeUndefined();
    expect(1280 - style().right - style().width).toBeGreaterThanOrEqual(320);
  } finally {
    Object.assign(window, { width: 400, height: 800 });
    await act(async () => root.unmount());
  }
});

it("gives a screen reader time to read a plain message", async () => {
  vi.useFakeTimers();
  reader.on = true;
  const root = createRoot();
  const onDone = vi.fn();
  try {
    await act(async () => root.render(createElement(Toast, { text: "Not sent", onDone })));
    await act(async () => vi.advanceTimersByTime(8000));
    expect(onDone).not.toHaveBeenCalled();
    await act(async () => vi.advanceTimersByTime(2000));
    expect(onDone).toHaveBeenCalledTimes(1);
  } finally {
    reader.on = false;
    await act(async () => root.unmount());
    vi.useRealTimers();
  }
});

it("gives the same words about another session their own time", async () => {
  vi.useFakeTimers();
  const root = createRoot();
  const onDone = vi.fn();
  const show = (about: string) =>
    act(async () =>
      root.render(createElement(Toast, { text: "Claude · api", about, onDone, onOpen() {} })),
    );
  try {
    await show("tmux:%1");
    await act(async () => vi.advanceTimersByTime(5000));
    await show("tmux:%2");
    await act(async () => vi.advanceTimersByTime(5000));
    expect(onDone).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    vi.useRealTimers();
  }
});
