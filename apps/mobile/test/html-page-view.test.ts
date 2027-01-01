import { act, createElement } from "react";
import { createRoot } from "test-renderer";
import { expect, it, vi } from "vitest";
import { pageAddress } from "../src/files/html-page";

vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
const openWeb = vi.hoisted(() => vi.fn());
const device = vi.hoisted(() => ({ OS: "android", cleared: [] as string[] }));
vi.mock("react-native", () => ({
  ActivityIndicator: "ActivityIndicator",
  FlatList: "FlatList",
  Image: "Image",
  Platform: device,
  Pressable: "Pressable",
  Text: "Text",
  View: "View",
}));
vi.mock("react-native-webview", () => ({ WebView: "WebView" }));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
vi.mock("../src/conversation/conversation-type", () => ({}));
vi.mock("../src/conversation/MarkdownView", () => ({}));
vi.mock("../src/conversation/LinkedText", () => ({ useWebLink: () => openWeb }));
vi.mock("../src/store/computers", () => ({ useUiStore: () => 14 }));
vi.mock("../src/web/native-door", () => ({
  nativeWebDoor: {
    clearWebData: async () => {
      device.cleared.push("cleared");
      return true;
    },
  },
}));

const { HtmlPage } = await import("../src/files/PageFile");

const PATH = "/r/a.html";

async function show(text: string) {
  const onOpen = vi.fn();
  const load = vi.fn(async () => ({ ok: false, error: "missing" }) as const);
  const file = { path: PATH, text };
  const root = createRoot();
  await act(async () => root.render(createElement(HtmlPage, { file, load, onOpen })));
  const web = () => root.container.queryAll((node) => node.type === "WebView")[0]!;
  return {
    onOpen,
    web,
    go: (url: string, isTopFrame = true): boolean =>
      web().props.onShouldStartLoadWithRequest({ url, isTopFrame }),
    tap: () => web().parent!.props.onTouchStart(),
    button: () =>
      root.container.queryAll(
        (node) => node.props.accessibilityLabel === "Turn on scripts and web content",
      )[0],
    close: () => act(async () => root.unmount()),
  };
}

it("goes nowhere unless a link was tapped, and once for each tap", async () => {
  openWeb.mockClear();
  const page = await show("<p>hi</p>");
  expect(page.go(pageAddress(PATH))).toBe(true);
  page.web().props.onLoadEnd();
  expect(page.go(pageAddress("/etc/hosts"))).toBe(false);
  expect(page.go("https://e.example/")).toBe(false);
  expect(page.onOpen).not.toHaveBeenCalled();
  expect(openWeb).not.toHaveBeenCalled();
  page.tap();
  expect(page.go(pageAddress("/r/b.md"))).toBe(false);
  expect(page.go(pageAddress("/r/c.md"))).toBe(false);
  expect(page.onOpen).toHaveBeenCalledExactlyOnceWith({ path: "/r/b.md" });
  // A link meant for a new window comes another way.
  page.tap();
  page.web().props.onOpenWindow({ nativeEvent: { targetUrl: "https://e.example/" } });
  expect(openWeb).toHaveBeenCalledExactlyOnceWith("https://e.example/");
  // Places within the page need no tap; loading it again would find no server.
  expect(page.go(`${pageAddress(PATH)}#part`)).toBe(true);
  expect(page.go(pageAddress(PATH))).toBe(false);
  expect(page.go("tel:1", false)).toBe(false);
  await page.close();
});

it("runs scripts and loads web content only once asked to", async () => {
  const plain = await show("<p>hi</p>");
  expect(plain.button()).toBeUndefined();
  await plain.close();
  const page = await show('<script src="https://cdn.example/x.js"></script>');
  expect(page.web().props.source.html).toContain("Content-Security-Policy");
  expect(page.web().props.javaScriptEnabled).toBe(false);
  // Pressing it is no tap on the page, which a waiting script could use to go somewhere.
  for (let node = page.button()!.parent; node; node = node.parent)
    expect(node.props.onTouchStart).toBeUndefined();
  await act(async () => page.button()!.props.onPress());
  expect(page.web().props.source.html).not.toContain("Content-Security-Policy");
  expect(page.web().props.javaScriptEnabled).toBe(true);
  expect(page.button()).toBeUndefined();
  await page.close();
});

it("leaves nothing a page's scripts stored for the next page on Android", async () => {
  device.cleared.length = 0;
  // Scripts never ran: there is nothing to forget.
  const off = await show('<script src="https://cdn.example/x.js"></script>');
  await off.close();
  expect(device.cleared).toEqual([]);
  const page = await show('<script src="https://cdn.example/x.js"></script>');
  await act(async () => page.button()!.props.onPress());
  // Before its scripts run, and again when it closes.
  expect(page.web().props.javaScriptEnabled).toBe(true);
  expect(device.cleared).toHaveLength(1);
  await page.close();
  expect(device.cleared).toHaveLength(2);
  // iOS gives each page a store of its own.
  device.OS = "ios";
  const apple = await show('<script src="https://cdn.example/x.js"></script>');
  await act(async () => apple.button()!.props.onPress());
  await apple.close();
  expect(device.cleared).toHaveLength(2);
  device.OS = "android";
});

it("lets a frame reach the web only once that is allowed", async () => {
  const page = await show('<iframe src="https://e.example/"></iframe>');
  expect(page.go("https://e.example/", false)).toBe(false);
  expect(page.go("about:srcdoc", false)).toBe(false);
  await act(async () => page.button()!.props.onPress());
  expect(page.go("https://e.example/", false)).toBe(true);
  await page.close();
});
