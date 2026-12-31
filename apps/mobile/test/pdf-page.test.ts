import { act, createElement } from "react";
import { createRoot } from "test-renderer";
import { expect, it, vi } from "vitest";

vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

const inject = vi.hoisted(() => vi.fn());
vi.mock("react-native", () => ({
  ActivityIndicator: "ActivityIndicator",
  Pressable: "Pressable",
  Text: "Text",
  View: "View",
}));
vi.mock("react-native-webview", async () => {
  const { forwardRef, useImperativeHandle, createElement: h } = await import("react");
  return {
    WebView: forwardRef((props: object, ref) => {
      useImperativeHandle(ref, () => ({ injectJavaScript: inject }));
      return h("WebView", props);
    }),
  };
});
vi.mock("../src/files/pdf/gen/document", () => ({ pdfHtml: "<html>pdf</html>" }));

const { PdfPage } = await import("../src/files/PdfPage");
const { PDF_PIECE_BYTES, parsePdfPageMessage } = await import("../src/files/pdf/messages");

async function mount(bytes: Uint8Array, onPage = vi.fn()) {
  inject.mockClear();
  const root = createRoot();
  const onTaken = vi.fn();
  const onPartial = vi.fn();
  await act(async () =>
    root.render(
      createElement(PdfPage, { file: { path: "/w/a.pdf", bytes }, onPage, onTaken, onPartial }),
    ),
  );
  const web = () => root.container.queryAll((node) => node.type === "WebView")[0];
  return {
    root,
    web,
    onPage,
    onTaken,
    onPartial,
    say: (message: object) =>
      act(async () => web()!.props.onMessage({ nativeEvent: { data: JSON.stringify(message) } })),
    sent: () => inject.mock.calls.map(([script]) => script as string),
    text: () =>
      root.container
        .queryAll((node) => node.type === "Text")
        .map((node) => node.children.join(""))
        .join("|"),
    labels: () =>
      root.container
        .queryAll((node) => node.props.accessibilityLabel)
        .map((n) => n.props.accessibilityLabel),
    close: () => act(async () => root.unmount()),
  };
}

it("hands the file over a piece at a time, each after the page took the last", async () => {
  const bytes = new Uint8Array(PDF_PIECE_BYTES * 2 + 10).map((_, i) => i % 251);
  const page = await mount(bytes);
  // Nothing is sent to a page that hasn't said it is there.
  expect(page.sent()).toEqual([]);
  expect(page.labels()).toContain("Opening PDF");
  await page.say({ type: "ready" });
  expect(page.sent()[0]).toBe(`window.shellbellPdf.begin(${bytes.byteLength});true;`);
  expect(page.sent()).toHaveLength(2);
  const piece = (script: string) => {
    const [, offset, data] =
      /^window\.shellbellPdf\.piece\((\d+),"([A-Za-z0-9+/=]*)"\);true;$/.exec(script)!;
    return { offset: Number(offset), bytes: new Uint8Array(Buffer.from(data!, "base64")) };
  };
  const got = new Uint8Array(bytes.byteLength);
  for (let i = 0; i < 3; i++) {
    const { offset, bytes: part } = piece(page.sent().at(-1)!);
    expect(offset).toBe(i * PDF_PIECE_BYTES);
    got.set(part, offset);
    await page.say({ type: "piece", offset });
  }
  expect(got).toEqual(bytes);
  expect(page.sent().at(-1)).toBe("window.shellbellPdf.open();true;");
  expect(page.sent()).toHaveLength(5);
  await page.say({ type: "opened", pages: 12 });
  expect(page.labels()).not.toContain("Opening PDF");
  expect(page.onPage).toHaveBeenLastCalledWith(1, 12);
  await page.say({ type: "page", page: 7 });
  expect(page.onPage).toHaveBeenLastCalledWith(7, 12);
  await page.close();
  // Its count leaves the heading with it.
  expect(page.onPage).toHaveBeenLastCalledWith(0, 0);
});

it("moves on only for the piece it just sent, and opens once", async () => {
  const bytes = new Uint8Array(PDF_PIECE_BYTES + 10);
  const page = await mount(bytes);
  await page.say({ type: "ready" });
  // begin, and the first piece.
  expect(page.sent()).toHaveLength(2);
  // Said for a piece never sent: nothing follows.
  await page.say({ type: "piece", offset: PDF_PIECE_BYTES });
  expect(page.sent()).toHaveLength(2);
  await page.say({ type: "piece", offset: 0 });
  await page.say({ type: "piece", offset: 0 });
  expect(page.sent()).toHaveLength(3);
  expect(page.onTaken).not.toHaveBeenCalled();
  await page.say({ type: "piece", offset: PDF_PIECE_BYTES });
  await page.say({ type: "piece", offset: PDF_PIECE_BYTES });
  expect(page.sent().filter((script) => script.includes(".open()"))).toHaveLength(1);
  // The page has it all: the bytes here may be let go, said once.
  expect(page.onTaken).toHaveBeenCalledTimes(1);
  await page.close();
});

it("says the viewer stopped when its page loads again after taking the file", async () => {
  const page = await mount(new Uint8Array(4));
  await page.say({ type: "ready" });
  await page.say({ type: "piece", offset: 0 });
  await page.say({ type: "opened", pages: 3 });
  const sent = page.sent().length;
  await page.say({ type: "ready" });
  expect(page.sent()).toHaveLength(sent);
  expect(page.text()).toContain("The PDF viewer stopped");
  expect(page.onPage).toHaveBeenLastCalledWith(0, 0);
  await page.close();
});

it("takes its page count out of the heading when the viewer stops", async () => {
  const page = await mount(new Uint8Array(4));
  await page.say({ type: "ready" });
  await page.say({ type: "piece", offset: 0 });
  await page.say({ type: "opened", pages: 12 });
  await page.say({ type: "page", page: 7 });
  expect(page.onPage).toHaveBeenLastCalledWith(7, 12);
  await act(async () => page.web()!.props.onRenderProcessGone());
  expect(page.onPage).toHaveBeenLastCalledWith(0, 0);
  await page.close();
});

it("may load nothing but its own page, and keeps nothing", async () => {
  const page = await mount(new Uint8Array(4));
  const props = page.web()!.props;
  expect(props.source).toEqual({ html: "<html>pdf</html>", baseUrl: "about:blank" });
  expect(props.onShouldStartLoadWithRequest({ url: "about:blank" })).toBe(true);
  expect(props.onShouldStartLoadWithRequest({ url: "https://example.com/" })).toBe(false);
  expect(props.onShouldStartLoadWithRequest({ url: "file:///etc/passwd" })).toBe(false);
  expect(props).toMatchObject({
    incognito: true,
    cacheEnabled: false,
    allowFileAccess: false,
    setSupportMultipleWindows: false,
  });
  await page.close();
});

it.each([
  ["locked", "needs a password"],
  ["invalid", "isn’t a PDF Shellbell can read"],
  ["failed", "couldn’t show this PDF"],
])("says in plain words that a PDF is %s", async (error, words) => {
  const page = await mount(new Uint8Array(4));
  await page.say({ type: "error", error });
  expect(page.text()).toContain(words);
  expect(page.web()).toBeUndefined();
  await page.close();
});

it("says so when the viewer's process is stopped by the system", async () => {
  const page = await mount(new Uint8Array(4));
  await act(async () => page.web()!.props.onRenderProcessGone());
  expect(page.text()).toContain("The PDF viewer stopped");
  await page.close();
});

it("passes on that some of the file's text can't be drawn", async () => {
  const page = await mount(new Uint8Array(10));
  await page.say({ type: "ready" });
  await page.say({ type: "opened", pages: 1 });
  expect(page.onPartial).not.toHaveBeenCalled();
  await page.say({ type: "partial" });
  expect(page.onPartial).toHaveBeenCalledTimes(1);
  await page.close();
});

it("offers to open the file again when the viewer stopped, not when the file is at fault", async () => {
  const onAgain = vi.fn();
  for (const [error, offered] of [
    ["failed", true],
    ["locked", false],
    ["invalid", false],
  ] as const) {
    inject.mockClear();
    const root = createRoot();
    await act(async () =>
      root.render(
        createElement(PdfPage, { file: { path: "/w/a.pdf", bytes: new Uint8Array(4) }, onAgain }),
      ),
    );
    const web = root.container.queryAll((node) => node.type === "WebView")[0]!;
    await act(async () =>
      web.props.onMessage({ nativeEvent: { data: JSON.stringify({ type: "error", error }) } }),
    );
    const button = root.container.queryAll((node) => node.props.accessibilityRole === "button");
    expect(button).toHaveLength(offered ? 1 : 0);
    if (offered) await act(async () => button[0]!.props.onPress());
    await act(async () => root.unmount());
  }
  expect(onAgain).toHaveBeenCalledTimes(1);
  // The system stopping the viewer's process is the common case, on coming back to the app.
  const page = await mount(new Uint8Array(4));
  await act(async () => page.web()!.props.onRenderProcessGone());
  expect(page.text()).toBe("The PDF viewer stopped.");
  await page.close();
});

it("takes only messages of the shapes the page sends", () => {
  expect(parsePdfPageMessage('{"type":"opened","pages":3}')).toEqual({ type: "opened", pages: 3 });
  expect(parsePdfPageMessage('{"type":"opened","pages":0}')).toBeNull();
  expect(parsePdfPageMessage('{"type":"partial","more":1}')).toEqual({ type: "partial" });
  expect(parsePdfPageMessage('{"type":"piece","offset":-1}')).toBeNull();
  expect(parsePdfPageMessage('{"type":"page","page":"2"}')).toBeNull();
  expect(parsePdfPageMessage('{"type":"error","error":"anything else"}')).toEqual({
    type: "error",
    error: "failed",
  });
  expect(parsePdfPageMessage("not json")).toBeNull();
  expect(parsePdfPageMessage('{"type":"other"}')).toBeNull();
});
