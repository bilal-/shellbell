import { describe, expect, it } from "vitest";
import type { FileLoad } from "../src/files/file-load";
import { isInside, pageKind, pathFrom } from "../src/files/file-page";
import { htmlPage, pageAddress, pageLink } from "../src/files/html-page";
import { documentBlocks } from "../src/files/markdown-document";

const text = (path: string, body: string): FileLoad => ({
  ok: true,
  file: { kind: "text", path, size: body.length, text: body, truncated: false },
});
const words = (source: string) =>
  documentBlocks(source).map((block) =>
    "inline" in block ? block.inline.map((part) => part.text).join("") : block.kind,
  );

describe("which files are pages, and where their links lead", () => {
  it("knows Markdown and HTML by name", () => {
    expect(pageKind("/a/README.MD")).toBe("markdown");
    expect(pageKind("/a/report.html")).toBe("html");
    expect(pageKind("/a/html")).toBeNull();
    expect(pageKind("/a/page.html.ts")).toBeNull();
  });
  it("follows a path from the file's folder", () => {
    expect(pathFrom("/a/docs", "../src/x.ts")).toBe("/a/src/x.ts");
    expect(pathFrom("/a/docs", "./b.md")).toBe("/a/docs/b.md");
    expect(pathFrom("/a/docs", "/etc/hosts")).toBe("/etc/hosts");
    expect(pathFrom("/a", "../../../x")).toBe("/x");
    expect(isInside("/a/docs", "/a/docs-old/x")).toBe(false);
  });
});

describe("a Markdown file", () => {
  it("joins lines its editor wrapped and keeps the breaks it asks for", () => {
    expect(words("one\ntwo\n\nthree  \nfour\\\nfive")).toEqual(["one two", "three\nfour\nfive"]);
  });
  it("leaves out front matter and comments, and unwraps layout tags", () => {
    expect(
      words('---\ntitle: x\n---\n<!-- a\nb -->\n<p align="center">\n  Hello <b>you</b>\n</p>'),
    ).toEqual(["Hello you"]);
  });
  it("leaves code exactly as written", () => {
    const source = "```html\n<p>one</p>\n<!-- kept -->\n![a](b.png)\n```\nUse `<b>` here";
    expect(documentBlocks(source)[0]).toMatchObject({
      kind: "code",
      text: "<p>one</p>\n<!-- kept -->\n![a](b.png)",
    });
    expect(words(source)[1]).toBe("Use <b> here");
  });
  it("shows pictures on their own, from Markdown and from tags", () => {
    expect(
      documentBlocks('![Shot](img/a.png "t")\n<img src="b.png" alt="B">\nSee ![icon](c.png) here'),
    ).toMatchObject([
      { kind: "picture", alt: "Shot", target: "img/a.png" },
      { kind: "picture", alt: "B", target: "b.png" },
      { kind: "paragraph" },
    ]);
  });
  it("stays quick on long unclosed marks", () => {
    const start = performance.now();
    documentBlocks(`${"<!--".repeat(20_000)}\n${"![".repeat(50_000)}\n${"<p ".repeat(30_000)}`);
    expect(performance.now() - start).toBeLessThan(1500);
  });
});

describe("an HTML file", () => {
  const load =
    (files: Record<string, FileLoad>, asked: string[] = []) =>
    async (path: string): Promise<FileLoad> => {
      asked.push(path);
      return files[path] ?? { ok: false, error: "missing" };
    };
  it("carries the styles, scripts and pictures beside it", async () => {
    const page = await htmlPage(
      {
        path: "/r/report.html",
        text: '<head></head><link rel="stylesheet" href="css/a.css?v=1"><script defer src=\'b.js\'></script><img src="c.png">',
      },
      load({
        "/r/css/a.css": text("/r/css/a.css", "b{}"),
        "/r/b.js": text("/r/b.js", "1"),
        "/r/c.png": {
          ok: true,
          file: { kind: "image", path: "/r/c.png", size: 3, uri: "data:image/png;base64,AAAA" },
        },
      }),
    );
    expect(page).toContain('href="data:text/css;charset=utf-8;base64,Ynt9"');
    expect(page).toContain('<script defer src="data:text/javascript;charset=utf-8;base64,MQ=="');
    expect(page).toContain('<img src="data:image/png;base64,AAAA">');
    expect(page).toContain('<head><meta name="viewport"');
  });
  it("never reads what a page has no use for, or outside its folder", async () => {
    const asked: string[] = [];
    const html =
      '<script src=".env"></script><link href="id_rsa"><img src="../../secret.png"><script src="/etc/x.js"></script><script src="https://cdn.example/x.js"></script><img src="//e.example/a.png">';
    const page = await htmlPage({ path: "/r/a.html", text: html }, load({}, asked));
    expect(asked).toEqual([]);
    expect(page).toContain(html);
  });
  it("refuses a link that leads to another kind of file or out of the folder", async () => {
    const page = await htmlPage(
      { path: "/r/a.html", text: '<script src="a.js"></script><script src="b.js"></script>' },
      load({ "/r/a.js": text("/r/.env", "KEY"), "/r/b.js": text("/other/b.js", "1") }),
    );
    expect(page).not.toContain("data:");
  });
  it("knows its own address, files beside it, and the web", () => {
    const path = "/r/my report #1.html";
    const at = pageAddress(path);
    expect(pageLink(at, path)).toEqual({ kind: "here" });
    expect(pageLink(`${at}#part`, path)).toEqual({ kind: "here" });
    expect(pageLink(new URL("two.html?x=1", at).href, path)).toEqual({
      kind: "file",
      path: "/r/two.html",
    });
    expect(pageLink("https://example.com/", path)).toEqual({ kind: "web" });
    expect(pageLink("https://file.shellbell.invalid.evil.example/", path)).toEqual({ kind: "web" });
    expect(pageLink("tel:123", path)).toEqual({ kind: "none" });
    expect(pageLink("file:///etc/passwd", path)).toEqual({ kind: "none" });
  });
});
