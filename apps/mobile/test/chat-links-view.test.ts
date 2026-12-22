import { act, createElement } from "react";
import { createRoot } from "test-renderer";
import { describe, expect, it, vi } from "vitest";

const alert = vi.hoisted(() => vi.fn());
vi.mock("react-native", () => ({
  Alert: { alert },
  Pressable: "Pressable",
  ScrollView: "ScrollView",
  Text: "Text",
  View: "View",
}));
vi.mock("../src/conversation/motion", () => ({}));
vi.mock("expo-clipboard", () => ({ setStringAsync: vi.fn(async () => true) }));
const openURL = vi.hoisted(() => vi.fn(async () => true));
vi.mock("expo-linking", () => ({ openURL }));

const { Markdown } = await import("../src/conversation/ConversationRows");
const { FileLinkContext } = await import("../src/conversation/LinkedText");
const { LocalLinkContext } = await import("../src/web/link-context");

async function render(text: string, options: { relative?: boolean; local?: boolean } = {}) {
  const open = vi.fn();
  const local = vi.fn((url: string) => !!options.local && url.startsWith("http://localhost"));
  const root = createRoot();
  await act(async () =>
    root.render(
      createElement(
        LocalLinkContext.Provider,
        { value: local },
        createElement(
          FileLinkContext.Provider,
          { value: { relative: options.relative ?? true, open } },
          createElement(Markdown, { text }),
        ),
      ),
    ),
  );
  const links = root.container.queryAll(
    (node) => node.type === "Text" && node.props.accessibilityRole === "link",
  );
  return { links, open, local };
}

const linkText = (node: { children: unknown[] }): string =>
  node.children.map((child) => (typeof child === "string" ? child : "")).join("");

describe("links in Chat", () => {
  it("makes bare addresses and paths links, with labels", async () => {
    const { links } = await render(
      "See https://shellbell.dev/docs. Edited `src/a.ts:12` and **/Users/me/b.md**; and/or 1/2.",
    );
    expect(links.map(linkText)).toEqual([
      "https://shellbell.dev/docs",
      "src/a.ts:12",
      "/Users/me/b.md",
    ]);
    expect(links.map((link) => link.props.accessibilityLabel)).toEqual([
      "https://shellbell.dev/docs",
      "Open file src/a.ts, line 12",
      "Open file /Users/me/b.md",
    ]);
  });

  it("asks before opening a web address", async () => {
    alert.mockClear();
    const { links } = await render("Go to https://x.y/a_(b)");
    links[0]!.props.onPress();
    expect(openURL).not.toHaveBeenCalled();
    expect(alert).toHaveBeenCalledWith("Open link?", "https://x.y/a_(b)", expect.any(Array));
  });

  it("sends local addresses through the computer's own door", async () => {
    alert.mockClear();
    const { links, local } = await render("Running at http://localhost:5173/", { local: true });
    links[0]!.props.onPress();
    expect(local).toHaveBeenCalledWith("http://localhost:5173/");
    expect(alert).not.toHaveBeenCalled();
  });

  it("opens files in the viewer, from bare paths and Markdown links", async () => {
    const { links, open } = await render("[the notes](docs/notes.md#L4) and ~/todo.txt");
    expect(links.map(linkText)).toEqual(["the notes", "~/todo.txt"]);
    links[0]!.props.onPress();
    links[1]!.props.onPress();
    expect(open.mock.calls).toEqual([
      [{ path: "docs/notes.md", line: 4 }],
      [expect.objectContaining({ path: "~/todo.txt" })],
    ]);
  });

  it("leaves relative paths plain where the session's folder isn't known", async () => {
    const { links } = await render("[notes](docs/notes.md) and src/a.ts and ~/b.md", {
      relative: false,
    });
    expect(links.map(linkText)).toEqual(["~/b.md"]);
  });
});

describe("review follow-ups in Chat", () => {
  it("keeps a misleading Markdown address as plain text", async () => {
    const { links } = await render("[localhost](https://localhost@evil.example/) ok");
    expect(links).toHaveLength(0);
  });

  it("keeps a Markdown address with a backslash or a user as plain text", async () => {
    for (const text of [
      "[Open Dev Preview](http://localhost:3000\\reset)",
      "[Dashboard](http://localhost@evil.example/login)",
      "[docs](https://a.dev/x\u202e)",
    ]) {
      const { links } = await render(text);
      expect(links, text).toHaveLength(0);
    }
  });

  it("shows a link's words without bidirectional controls", async () => {
    const { links } = await render("[https://github.com/org/\u202Egpj.exe](https://a.dev/x)");
    expect(linkText(links[0]!)).toBe("https://github.com/org/gpj.exe");
    expect(links[0]!.props.accessibilityLabel).toBe(
      "https://github.com/org/gpj.exe, https://a.dev/x",
    );
  });

  it("refuses an address the computer won't open, without the phone's browser", async () => {
    for (const url of ["http://localhost:0/", "http://bad_label.localhost:3000/"]) {
      alert.mockClear();
      openURL.mockClear();
      const { links } = await render(`Try ${url} now`);
      links[0]!.props.onPress();
      expect(alert).toHaveBeenCalledTimes(1);
      expect(alert.mock.calls[0]![0]).toBe("Can't open this link");
      expect(alert.mock.calls[0]![2]).toBeUndefined();
      expect(openURL).not.toHaveBeenCalled();
    }
    // Must not fire: a public address still asks to open in the browser.
    alert.mockClear();
    const { links } = await render("Try https://example.com/a now");
    links[0]!.props.onPress();
    expect(alert.mock.calls[0]![0]).toBe("Open link?");
  });

  it("names the words and the address for a labelled link", async () => {
    const { links } = await render("[docs](https://a.dev/x)");
    expect(links[0]!.props.accessibilityLabel).toBe("docs, https://a.dev/x");
  });
});
