import { act, createElement } from "react";
import { createRoot } from "test-renderer";
import { expect, it, vi } from "vitest";
import type { FileLoad } from "../src/files/file-load";

vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
vi.mock("react-native", () => ({
  ActivityIndicator: "ActivityIndicator",
  FlatList: "FlatList",
  Image: "Image",
  Pressable: "Pressable",
  Text: "Text",
  View: "View",
}));
vi.mock("react-native-webview", () => ({ WebView: "WebView" }));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
vi.mock("../src/conversation/conversation-type", () => ({}));
vi.mock("../src/conversation/MarkdownView", () => ({}));
vi.mock("../src/conversation/LinkedText", () => ({}));
vi.mock("../src/store/computers", () => ({ useUiStore: () => 14 }));
vi.mock("../src/web/native-door", () => ({ nativeWebDoor: null }));

const { DocumentPicture } = await import("../src/files/PageFile");

const PNG: FileLoad = {
  ok: true,
  file: { kind: "image", path: "/r/img/a.png", size: 4, uri: "data:image/png;base64,AAAA" },
};

async function show(target: string, load: (path: string) => Promise<FileLoad>) {
  const root = createRoot();
  await act(async () =>
    root.render(
      createElement(DocumentPicture, { picture: { alt: "Diagram", target }, folder: "/r", load }),
    ),
  );
  return {
    words: () =>
      root.container
        .queryAll((node) => node.type === "Text" && node.parent?.type !== "Text")
        .map((node) =>
          node.children.map((child) => (typeof child === "string" ? child : "…")).join(""),
        )
        .join("|"),
    buttons: () => root.container.queryAll((node) => node.props.accessibilityRole === "button"),
    images: () => root.container.queryAll((node) => node.type === "Image"),
    close: () => act(async () => root.unmount()),
  };
}

it("says a picture didn't load when the computer couldn't send it just now, and asks again on a tap", async () => {
  const load = vi.fn(async (): Promise<FileLoad> => ({ ok: false, error: "offline" }));
  const page = await show("img/a.png", load);
  expect(load).toHaveBeenCalledTimes(1);
  expect(load.mock.calls[0]).toEqual(["/r/img/a.png", expect.any(Function)]);
  expect(page.buttons()).toHaveLength(1);
  expect(page.buttons()[0]!.props.accessibilityLabel).toBe(
    "Picture didn’t load: Diagram. Try again",
  );
  // Still not there: it says so again.
  load.mockResolvedValueOnce({ ok: false, error: "busy" });
  await act(async () => page.buttons()[0]!.props.onPress());
  expect(load).toHaveBeenCalledTimes(2);
  expect(page.buttons()).toHaveLength(1);
  load.mockResolvedValueOnce(PNG);
  await act(async () => page.buttons()[0]!.props.onPress());
  expect(page.buttons()).toHaveLength(0);
  expect(page.images()[0]!.props.source).toEqual({ uri: "data:image/png;base64,AAAA" });
  await page.close();
});

it("names a picture that isn't there, with nothing to try again", async () => {
  const page = await show("img/gone.png", async () => ({ ok: false, error: "missing" }));
  expect(page.buttons()).toHaveLength(0);
  expect(page.words()).toBe("Picture: Diagram");
  await page.close();
});

it("leaves a picture on the web as words, and asks nobody for it", async () => {
  const load = vi.fn(async (): Promise<FileLoad> => PNG);
  const page = await show("https://e.example/a.png", load);
  expect(load).not.toHaveBeenCalled();
  expect(page.buttons()).toHaveLength(0);
  expect(page.words()).toBe("Picture: Diagram");
  await page.close();
});
