import { act, createElement, type ReactNode } from "react";
import { createRoot } from "test-renderer";
import { expect, it, vi } from "vitest";
import { sidToRoute } from "../src/util/routes";

vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

const state = vi.hoisted(() => ({
  readFile: vi.fn(),
  path: "/w/README.md",
  line: undefined as string | undefined,
  fontScale: 1,
  online: true,
}));

vi.mock("expo-router", () => ({
  Stack: {
    Screen: ({ options }: { options: { headerRight?: () => ReactNode } }) =>
      createElement("Header", null, options.headerRight?.()),
  },
  useRouter: () => ({ push: () => {} }),
  useLocalSearchParams: () => ({
    fp: "computer",
    sid: sidToRoute("iterm2:s"),
    path: sidToRoute(state.path),
    line: state.line,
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
  useWindowDimensions: () => ({ width: 400, height: 800, fontScale: state.fontScale }),
}));
vi.mock("../src/files/PageFile", () => ({ HtmlPage: "HtmlPage", MarkdownPage: "MarkdownPage" }));
vi.mock("../src/files/PdfPage", () => ({ PdfPage: "PdfPage" }));
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
vi.mock("../src/net/manager", () => ({
  connectionManager: { get: () => ({ online: state.online, readFile: state.readFile }) },
}));
vi.mock("../src/store/computers", () => ({ useUiStore: () => 14 }));
vi.mock("../src/web/links", () => ({ computerName: () => "Mac" }));
vi.mock("../src/security/app-lock", async () => {
  const { create } = await import("zustand");
  const store = create<{ locked: boolean }>(() => ({ locked: false }));
  return { useAppLock: store };
});

const { default: FileScreen } = await import("../app/c/[fp]/file");

async function show(path: string, options: { line?: string; kind?: "text" | "pdf" } = {}) {
  state.path = path;
  state.line = options.line;
  const bytes = new TextEncoder().encode("# Hello");
  state.readFile.mockResolvedValue({
    type: "file.data",
    reqId: "r",
    path,
    kind: options.kind ?? "text",
    size: bytes.length,
    version: "1",
    offset: 0,
    bytes,
  });
  const root = createRoot();
  await act(async () => root.render(createElement(FileScreen)));
  const all = (type: string) => root.container.queryAll((node) => node.type === type);
  return {
    all,
    press: (label: string) =>
      act(async () =>
        root.container
          .queryAll((node) => node.props.accessibilityLabel === label)[0]!
          .props.onPress(),
      ),
    close: () => act(async () => root.unmount()),
  };
}

it.each([
  ["/w/README.md", "MarkdownPage"],
  ["/w/report.html", "HtmlPage"],
])("shows %s rendered, with Raw beside it in the header", async (path, page) => {
  const screen = await show(path);
  expect(screen.all(page)).toHaveLength(1);
  expect(screen.all("FlatList")).toHaveLength(0);
  const checked = (label: string) =>
    screen.all("Pressable").find((node) => node.props.accessibilityLabel === label)?.props
      .accessibilityState?.checked;
  // Both ways are offered at once, with the one in view marked.
  expect(checked("Rendered")).toBe(true);
  expect(checked("Raw")).toBe(false);
  await screen.press("Raw");
  expect(checked("Raw")).toBe(true);
  expect(screen.all(page)).toHaveLength(0);
  expect(screen.all("FlatList")).toHaveLength(1);
  await screen.press("Rendered");
  expect(screen.all(page)).toHaveLength(1);
  await screen.close();
});

it("opens a link to a line at that line of the source", async () => {
  const screen = await show("/w/README.md", { line: "1" });
  expect(screen.all("MarkdownPage")).toHaveLength(0);
  expect(screen.all("FlatList")).toHaveLength(1);
  await screen.close();
});

it("shows a PDF as its pages, with the one in view counted beside its size", async () => {
  const screen = await show("/w/paper.pdf", { kind: "pdf" });
  const [pdf] = screen.all("PdfPage");
  expect(pdf!.props.file.bytes).toEqual(new TextEncoder().encode("# Hello"));
  // No Raw view, and no line wrapping: there is no text to show.
  expect(screen.all("Pressable")).toHaveLength(0);
  const heading = () =>
    screen
      .all("Text")
      .map((node) => node.children.join(""))
      .join("|");
  expect(heading()).not.toContain("Page ");
  await act(async () => pdf!.props.onPage(2, 12));
  expect(heading()).toContain("/w/paper.pdf · 7\u00a0bytes · Page\u00a02\u00a0of\u00a012");
  // Once its page holds the file, the copy here is let go; its size stays in the heading.
  // Text it can't draw is owned up to, in words.
  expect(heading()).not.toContain("can’t be shown");
  await act(async () => pdf!.props.onPartial());
  expect(heading()).toContain("Some Chinese, Japanese or Korean text in this PDF can’t be shown");
  await act(async () => pdf!.props.onTaken());
  expect(screen.all("PdfPage")[0]!.props.file.bytes).toHaveLength(0);
  expect(heading()).toContain("/w/paper.pdf · 7\u00a0bytes · Page\u00a02\u00a0of\u00a012");
  await screen.close();
});

it("opens a PDF afresh from the computer when its viewer asks to", async () => {
  const screen = await show("/w/paper.pdf", { kind: "pdf" });
  await act(async () => screen.all("PdfPage")[0]!.props.onTaken());
  expect(state.readFile).toHaveBeenCalledTimes(1);
  await act(async () => screen.all("PdfPage")[0]!.props.onAgain());
  expect(state.readFile).toHaveBeenCalledTimes(2);
  expect(screen.all("PdfPage")[0]!.props.file.bytes).toHaveLength(7);
  await screen.close();
});

it("loads by itself once the computer is reached again, over the connection there is then", async () => {
  const { useConnectionsStore } = await import("../src/store/connections");
  const status = (value: string) =>
    act(async () =>
      useConnectionsStore.setState({ byComputer: { computer: { status: value } } } as never),
    );
  await status("connecting");
  state.online = false;
  const screen = await show("/w/a.ts");
  const words = () =>
    screen
      .all("Text")
      .map((node) => node.children.join(""))
      .join("|");
  try {
    // Nothing to press meanwhile: it could only fail, and the file comes by itself.
    expect(words()).toContain("Lost the connection to Mac. This file will load when it’s back.");
    expect(screen.all("Pressable").map((node) => node.props.accessibilityRole)).not.toContain(
      "button",
    );
    expect(state.readFile).not.toHaveBeenCalled();
    state.online = true;
    await status("online");
    expect(state.readFile).toHaveBeenCalledTimes(1);
    expect(words()).not.toContain("Lost the connection");
    expect(screen.all("FlatList")).toHaveLength(1);
  } finally {
    state.online = true;
    await screen.close();
    useConnectionsStore.setState({ byComputer: {} } as never);
  }
});

it("still offers Try again when the phone has stopped trying to reach the computer", async () => {
  const { useConnectionsStore } = await import("../src/store/connections");
  await act(async () =>
    useConnectionsStore.setState({ byComputer: { computer: { status: "error" } } } as never),
  );
  state.online = false;
  const screen = await show("/w/a.ts");
  try {
    const words = screen
      .all("Text")
      .map((node) => node.children.join(""))
      .join("|");
    expect(words).toContain("No answer from Mac");
    expect(words).toContain("Try again");
  } finally {
    state.online = true;
    await screen.close();
    useConnectionsStore.setState({ byComputer: {} } as never);
  }
});

it("loads again when a load fails only after the computer was reached again", async () => {
  const { useConnectionsStore } = await import("../src/store/connections");
  const status = (value: string) =>
    act(async () =>
      useConnectionsStore.setState({ byComputer: { computer: { status: value } } } as never),
    );
  await status("online");
  let fail: (reason: Error) => void = () => {};
  state.path = "/w/a.ts";
  state.line = undefined;
  state.readFile.mockReturnValueOnce(
    new Promise((_done, refuse) => {
      fail = refuse;
    }),
  );
  const bytes = new TextEncoder().encode("late");
  state.readFile.mockResolvedValue({
    type: "file.data",
    reqId: "r",
    path: "/w/a.ts",
    kind: "text",
    size: bytes.length,
    version: "1",
    offset: 0,
    bytes,
  });
  const root = createRoot();
  await act(async () => root.render(createElement(FileScreen)));
  try {
    // The connection goes and comes back while a piece is still being waited for.
    await status("connecting");
    await status("online");
    expect(state.readFile).toHaveBeenCalledTimes(1);
    await act(async () => fail(new Error("gone")));
    expect(state.readFile).toHaveBeenCalledTimes(2);
    expect(root.container.queryAll((node) => node.type === "FlatList")).toHaveLength(1);
  } finally {
    await act(async () => root.unmount());
    useConnectionsStore.setState({ byComputer: {} } as never);
  }
});

it("says a picture that came whole and can't be drawn may be damaged, and offers to try again", async () => {
  state.path = "/w/shot.png";
  state.line = undefined;
  state.readFile.mockReset();
  state.readFile.mockResolvedValue({
    type: "file.data",
    reqId: "r",
    path: "/w/shot.png",
    kind: "image",
    mime: "image/png",
    size: 4,
    version: "1",
    offset: 0,
    bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
  });
  const root = createRoot();
  await act(async () => root.render(createElement(FileScreen)));
  const words = () =>
    root.container
      .queryAll((node) => node.type === "Text")
      .map((node) => node.children.join(""))
      .join("|");
  const image = () => root.container.queryAll((node) => node.type === "Image")[0];
  await act(async () => image()!.props.onError());
  expect(words()).toContain(
    "This picture can’t be shown. It may be damaged, or still being saved.",
  );
  expect(words()).not.toContain("can only show");
  const button = root.container.queryAll((node) => node.props.accessibilityRole === "button");
  await act(async () => button.at(-1)!.props.onPress());
  expect(state.readFile).toHaveBeenCalledTimes(2);
  expect(image()).toBeDefined();
  await act(async () => root.unmount());
});

it("shows other text as before", async () => {
  const screen = await show("/w/a.ts");
  expect(screen.all("MarkdownPage")).toHaveLength(0);
  expect(screen.all("FlatList")).toHaveLength(1);
  await screen.close();
});

it("gives a line of source the height its text has at the phone's text size", async () => {
  state.fontScale = 2;
  const screen = await show("/w/a.ts", { line: "1" });
  const list = screen.all("FlatList")[0]!;
  const row = list.props.renderItem({ item: { line: 1, text: "a" }, index: 0 });
  const texts = row.props.children as { props: Record<string, never> }[];
  for (const { props } of texts) {
    // Scaled once, by the row's own reckoning.
    expect(props.allowFontScaling).toBe(false);
    expect(props.style).toMatchObject({ fontSize: 28, lineHeight: row.props.style.height });
  }
  expect(row.props.style.height).toBeGreaterThan(28);
  expect(list.props.getItemLayout(null, 3).offset).toBe(row.props.style.height * 3);
  expect(texts[1]!.props.accessibilityLabel).toBe("Linked line 1: a");
  state.fontScale = 1;
  await screen.close();
});
