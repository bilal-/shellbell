import { act, createElement, type ReactNode } from "react";
import { createRoot } from "test-renderer";
import { beforeEach, expect, it, vi } from "vitest";
import Computers from "../app/index";
import { useComputersStore } from "../src/store/computers";
import { useConnectionsStore } from "../src/store/connections";
import { tokens } from "../src/theme/tokens";
import { sidToRoute } from "../src/util/routes";

vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
const io = vi.hoisted(() => ({ push: vi.fn(), window: { width: 1024, height: 1366 } }));
vi.mock("expo-sqlite/kv-store", () => ({
  default: { getItemSync: () => null, setItemSync() {} },
}));
vi.mock("expo-router", () => ({
  Link: ({ children }: { children?: ReactNode }) => children ?? null,
  useRouter: () => ({ push: io.push }),
}));
vi.mock("react-native", () => ({
  useWindowDimensions: () => io.window,
  Platform: { OS: "ios" },
  Pressable: "Pressable",
  Text: "Text",
  ScrollView: "ScrollView",
  View: "View",
}));
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
vi.mock("@shopify/flash-list", () => ({
  FlashList: (props: { data: unknown[]; renderItem: (input: { item: unknown }) => ReactNode }) =>
    createElement(
      "FlashList",
      null,
      ...props.data.map((item, key) => createElement("Cell", { key }, props.renderItem({ item }))),
    ),
}));
vi.mock("../src/net/manager", () => ({ connectionManager: { preopenView: vi.fn() } }));

const session = (id: string, state: string, activeAt: number) => ({
  id: `tmux:${id}`,
  title: id,
  project: id,
  backend: "tmux",
  state,
  cols: 80,
  rows: 24,
  windowId: id,
  windowNumber: 1,
  tabId: id,
  tabIndex: 0,
  paneIndex: 0,
  isFocusedOnMac: false,
  activeAt,
  agent: { kind: "claude", task: `${id} task`, reportsState: true },
});

beforeEach(() => {
  io.push.mockReset();
  io.window = { width: 1024, height: 1366 };
  useComputersStore.setState({
    hydrated: true,
    computers: [
      {
        fp: "mac",
        name: "Mac",
        accent: "emerald",
        relayUrl: "wss://relay.example",
        pairedAt: "2026-01-01T00:00:00Z",
        lastSeenAt: null,
        pushEnabled: true,
      },
    ],
  });
  useConnectionsStore.setState({ byComputer: {} });
  useConnectionsStore.getState().patch("mac", () => ({
    status: "online",
    sessionsComplete: true,
    sessions: [
      session("idle", "finished", 9),
      session("busy", "running", 5),
      session("asking", "blocked", 1),
    ] as never,
  }));
});

async function home() {
  const root = createRoot();
  await act(async () => root.render(createElement(Computers)));
  const rows = () =>
    root.container
      .queryAll((node) => node.type === "Pressable")
      .filter((node) => node.props.accessibilityHint === "Open session");
  const card = () =>
    root.container
      .queryAll((node) => node.type === "Pressable")
      .find((node) => node.props.accessibilityHint === "Open terminal sessions")!.props
      .accessibilityLabel as string;
  return { rows, card, close: () => act(async () => root.unmount()) };
}

it("lists agents waiting for you, then working, and opens one in a tap", async () => {
  const screen = await home();
  expect(
    screen.rows().map((row) => /asking|busy|idle/.exec(row.props.accessibilityLabel)?.[0]),
  ).toEqual(["asking", "busy"]);
  const now = Date.now();
  vi.spyOn(Date, "now").mockReturnValue(now + 5000);
  await act(async () => screen.rows()[0]!.props.onPress());
  vi.mocked(Date.now).mockRestore();
  expect(io.push).toHaveBeenCalledWith(`/c/mac/s/${sidToRoute("tmux:asking")}`);
  await screen.close();
});

it("shows none from a computer that isn't connected, whose rows may be out of date", async () => {
  useConnectionsStore.getState().patch("mac", () => ({ status: "offline" as never }));
  const screen = await home();
  expect(screen.rows()).toHaveLength(0);
  await screen.close();
});

it("keeps a phone's home to its computers", async () => {
  io.window = { width: 390, height: 844 };
  const screen = await home();
  expect(screen.rows()).toHaveLength(0);
  await screen.close();
});

it("says on a phone's card how many agents wait, and never from an old list", async () => {
  io.window = { width: 390, height: 844 };
  const screen = await home();
  expect(screen.card()).toContain("1 waiting for you");
  await act(async () =>
    useConnectionsStore.getState().patch("mac", () => ({ status: "offline" as never })),
  );
  expect(screen.card()).not.toContain("waiting");
  await screen.close();
});

it("must not count agents whose state nobody vouches for, nor repeat what a wide card lists", async () => {
  const wide = await home();
  expect(wide.card()).not.toContain("waiting");
  await wide.close();
  io.window = { width: 390, height: 844 };
  const { agent, ...rest } = session("guess", "blocked", 1);
  useConnectionsStore.getState().patch("mac", () => ({
    sessions: [
      { ...rest, agent: { kind: agent.kind } },
      { ...rest, agent: undefined },
    ] as never,
  }));
  const phone = await home();
  expect(phone.card()).not.toContain("waiting");
  await phone.close();
});

it("keeps one computer's card to the reading width, and lets two share the screen", async () => {
  const widths = async () => {
    const root = createRoot();
    await act(async () => root.render(createElement(Computers)));
    const found = root.container
      .queryAll((node) => node.props.testID === "computer-card")
      .map((node) => node.props.style.maxWidth);
    await act(async () => root.unmount());
    return found;
  };
  expect(await widths()).toEqual([tokens.readingWidth]);
  const [mac] = useComputersStore.getState().computers;
  useComputersStore.setState({ computers: [mac!, { ...mac!, fp: "mini", name: "Mini" }] });
  expect(await widths()).toEqual([undefined, undefined]);
});

it("tells someone with no computer yet where the pairing code comes from", async () => {
  useComputersStore.setState({ computers: [], hydrated: false });
  const root = createRoot();
  try {
    await act(async () => root.render(createElement(Computers)));
    // Before the saved computers are read, it doesn't say there are none.
    expect(root.container.queryAll((node) => node.type === "Text")).toEqual([]);
    await act(async () => useComputersStore.setState({ hydrated: true }));
    const words = root.container
      .queryAll((node) => node.type === "Text")
      .map((node) => [node.props.children].flat().join(""))
      .join(" ");
    expect(words).toContain("install Shellbell from shellbell.dev");
    expect(words).toContain("shellbell pair");
  } finally {
    await act(async () => root.unmount());
  }
});
