import { act, createElement } from "react";
import { createRoot } from "test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { sidToRoute } from "../src/util/routes";

vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

const state = vi.hoisted(() => ({
  readFile: vi.fn(),
}));

vi.mock("expo-router", () => ({
  Stack: { Screen: () => null },
  useRouter: () => ({ push: () => {} }),
  useLocalSearchParams: () => ({
    fp: "computer",
    sid: sidToRoute("iterm2:s"),
    path: sidToRoute("/tmp/a.txt"),
  }),
}));
vi.mock("react-native", () => ({
  ActivityIndicator: "ActivityIndicator",
  FlatList: "FlatList",
  Image: "Image",
  Pressable: "Pressable",
  ScrollView: "ScrollView",
  Text: "Text",
  View: "View",
  useWindowDimensions: () => ({ width: 400, height: 800 }),
}));
vi.mock("../src/files/PageFile", () => ({ HtmlPage: "HtmlPage", MarkdownPage: "MarkdownPage" }));
vi.mock("../src/files/PdfPage", () => ({ PdfPage: "PdfPage" }));
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
vi.mock("../src/net/manager", () => ({
  connectionManager: { get: () => ({ online: true, readFile: state.readFile }) },
}));
vi.mock("../src/store/computers", () => ({ useUiStore: () => 14 }));
vi.mock("../src/web/links", () => ({ computerName: () => "Mac" }));
vi.mock("../src/security/app-lock", async () => {
  const { create } = await import("zustand");
  const store = create<{ locked: boolean }>(() => ({ locked: true }));
  return { useAppLock: store };
});

const { useAppLock } = await import("../src/security/app-lock");
const { default: FileScreen } = await import("../app/c/[fp]/file");
const lock = useAppLock as unknown as { setState: (state: { locked: boolean }) => void };

beforeEach(() => {
  state.readFile.mockReset();
  state.readFile.mockResolvedValue({ type: "file.error", reqId: "r", error: "missing" });
});
afterEach(() => lock.setState({ locked: false }));

it("reads nothing while App Lock is up, and reads the file once the phone unlocks", async () => {
  lock.setState({ locked: true });
  const root = createRoot();
  try {
    await act(async () => root.render(createElement(FileScreen)));
    expect(state.readFile).not.toHaveBeenCalled();
    await act(async () => lock.setState({ locked: false }));
    expect(state.readFile).toHaveBeenCalledTimes(1);
    expect(state.readFile.mock.calls[0]![0]).toMatchObject({
      sessionId: "iterm2:s",
      path: "/tmp/a.txt",
    });
    // Locking again keeps what is shown, and asks the computer for nothing more.
    await act(async () => lock.setState({ locked: true }));
    await act(async () => lock.setState({ locked: false }));
    expect(state.readFile).toHaveBeenCalledTimes(1);
  } finally {
    await act(async () => root.unmount());
  }
});

it("reads the file at once when the phone isn't locked", async () => {
  lock.setState({ locked: false });
  const root = createRoot();
  try {
    await act(async () => root.render(createElement(FileScreen)));
    expect(state.readFile).toHaveBeenCalledTimes(1);
  } finally {
    await act(async () => root.unmount());
  }
});
