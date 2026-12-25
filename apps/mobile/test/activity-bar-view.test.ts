import { act, createElement } from "react";
import { createRoot } from "test-renderer";
import { afterEach, describe, expect, it, vi } from "vitest";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT =
  true;

vi.mock("react-native", () => ({
  Platform: { OS: "android" },
  useWindowDimensions: () => ({ width: 390, height: 844, fontScale: 1 }),
  Text: "Text",
  View: "View",
  Pressable: "Pressable",
}));
vi.mock("../src/conversation/motion", () => ({
  BreathingDot: "BreathingDot",
  CheckIn: (props: { children?: unknown }) =>
    createElement("CheckIn", null, props.children as never),
  Fade: (props: { children?: unknown; style?: unknown }) =>
    createElement("Fade", { style: props.style }, props.children as never),
}));

const { ActivityBar } = await import("../src/conversation/ActivityBar");
const { QueuedList } = await import("../src/conversation/QueuedList");
const { ReceiptView } = await import("../src/conversation/ReceiptView");
const { tokens } = await import("../src/theme/tokens");

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const props = (state: string, activeAt: number | undefined) => ({
  agentKind: "claude",
  sessionState: state,
  stateSince: undefined,
  activeAt,
  screenRows: null,
  waiting: false,
  secret: false,
});

describe("the activity bar's clock", () => {
  it("runs no timer while idle, ticks while it shows work, and stops when the work does", async () => {
    vi.useFakeTimers();
    const interval = vi.spyOn(globalThis, "setInterval");
    const root = createRoot();
    // Idle: nothing shows, and no clock runs.
    await act(async () => root.render(createElement(ActivityBar, props("finished", undefined))));
    expect(root.container.queryAll((n) => n.props.testID === "activity-bar")).toHaveLength(0);
    expect(interval).not.toHaveBeenCalled();
    // Working now: the bar shows and its time ticks once a second.
    await act(async () => root.render(createElement(ActivityBar, props("running", Date.now()))));
    expect(root.container.queryAll((n) => n.props.testID === "activity-bar")).toHaveLength(1);
    expect(interval).toHaveBeenCalledTimes(1);
    const clear = vi.spyOn(globalThis, "clearInterval");
    // Nothing changed for a while: the bar hides on its own, and its clock stops with it.
    await act(async () => vi.advanceTimersByTime(7000));
    expect(root.container.queryAll((n) => n.props.testID === "activity-bar")).toHaveLength(0);
    expect(clear).toHaveBeenCalled();
    expect(interval).toHaveBeenCalledTimes(1);
    await act(async () => root.unmount());
  });
});

describe("the strips above the composer on a tablet", () => {
  const column = { width: "100%", maxWidth: tokens.messageWidth, alignSelf: "center" };

  it("keeps the activity bar's words in the chat's column, its tint edge to edge", async () => {
    const root = createRoot();
    await act(async () => root.render(createElement(ActivityBar, props("running", Date.now()))));
    const bar = root.container.queryAll((n) => n.props.testID === "activity-bar")[0]!;
    expect(bar.props.style).not.toHaveProperty("maxWidth");
    expect(bar.props.style).toHaveProperty("backgroundColor");
    const inner = root.container.queryAll((n) => n.props.testID === "activity-column")[0]!;
    expect(inner.props.style).toMatchObject(column);
    await act(async () => root.unmount());
  });

  it("keeps queued messages and the send receipt in the chat's column", async () => {
    const root = createRoot();
    await act(async () =>
      root.render(createElement(QueuedList, { queued: [{ text: "lint" }], agent: "claude" })),
    );
    const list = root.container.queryAll((n) => n.props.testID === "queued-list")[0]!;
    expect(list.props.style).not.toHaveProperty("maxWidth");
    expect(
      root.container.queryAll((n) => n.props.testID === "queued-column")[0]!.props.style,
    ).toMatchObject(column);
    await act(async () =>
      root.render(
        createElement(ReceiptView, {
          receipt: { id: "r", state: "sent", text: "Sent" } as never,
          onDismiss: () => {},
        }),
      ),
    );
    const fade = root.container.queryAll((n) => n.type === "Fade")[0]!;
    expect(fade.props.style).toMatchObject({ ...column, alignItems: "flex-end" });
    await act(async () => root.unmount());
  });
});
