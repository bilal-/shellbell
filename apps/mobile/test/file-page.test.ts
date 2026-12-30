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
  it("keeps a document that only begins with a line, and drops real front matter", () => {
    expect(words("---\n\nIntro\n\n---\nMore")).toEqual(["rule", "Intro", "rule", "More"]);
    expect(words("---\ntitle: x\n\ntags:\n  - a\n---\nMore")).toEqual(["More"]);
    expect(words("---\n---\nMore")).toEqual(["More"]);
  });
  it("agrees with the renderer about where code is", () => {
    // Inline code on a line of its own opens nothing, so the comment after it still goes.
    const inline = documentBlocks("```one``` is code\n\n<!-- gone -->\n\nkept");
    expect(inline.map((block) => block.kind)).toEqual(["paragraph", "paragraph"]);
    const item = documentBlocks("- item\n\n    ```\n    <p>kept</p>\n    ```\n");
    expect(item.find((block) => block.kind === "code")).toMatchObject({ text: "<p>kept</p>" });
  });
  it.each([
    ["after a picture", "10. Look:\n\n    ![a](b.png)\n\n    ```\n    <p>kept</p>\n    ```"],
    ["under a task without a bullet", "[x] step\n    ```\n    <p>kept</p>\n    ```"],
    ["after a comment at the margin", "- item\n<!-- c -->\n    ```\n    <p>kept</p>\n    ```"],
  ])("finds code in a list %s", (_, source) => {
    const code = documentBlocks(source).filter((block) => block.kind === "code");
    expect(code).toMatchObject([{ text: "<p>kept</p>", open: false }]);
  });
  it("keeps code that shows a fence of its own", () => {
    const source = '```markdown\n```html\n<img src="x.png">\n```\nafter';
    expect(documentBlocks(source)).toMatchObject([
      { kind: "code", text: '```html\n<img src="x.png">' },
      { kind: "paragraph" },
    ]);
  });
  it("keeps a list or a quote whole around a line break", () => {
    expect(documentBlocks("1. First<br>detail\n2. Second")).toMatchObject([
      { kind: "list", items: [{}, {}] },
    ]);
    expect(words("> one<br>two")).toEqual(["one\ntwo"]);
  });
  it("keeps the links, breaks and comments around inline code", () => {
    expect(documentBlocks('See <a href="./setup (1).md">Setup</a>')[0]).toMatchObject({
      inline: [{ text: "See " }, { text: "Setup", target: "./setup%20%281%29.md" }],
    });
    expect(words("one<br>two<br/>\nthree")).toEqual(["one\ntwo\nthree"]);
    expect(words("Run `x` <!--\ndraft\n-->")).toEqual(["Run x"]);
    expect(words("- [`fn`](#fn) and `<b>`")).toHaveLength(1);
    expect(JSON.stringify(documentBlocks("[`fn`](#fn) and `<b>`"))).not.toContain("#fn");
  });
  it("shows a badge written as tags as its picture", () => {
    expect(documentBlocks('<a href="https://ci.example"><img src="ci.svg" alt="CI"></a>')).toEqual([
      { kind: "picture", alt: "CI", target: "ci.svg" },
    ]);
  });
  it.each([
    "<!--",
    "![",
    "[![a](",
    "[![a](b)](",
    "[a](#",
    "<p ",
    "<a ",
    "<a>",
    "<img ",
    "`a``",
    "<br ",
  ])("stays quick on a line full of unclosed %s", (mark) => {
    const start = performance.now();
    documentBlocks(mark.repeat(200_000 / mark.length));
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
  it("shows the picture it carries on a sharp screen too", async () => {
    // A sharp screen takes `srcset` over `src`, and those files aren't in the page.
    const { html: page } = await htmlPage(
      {
        path: "/r/a.html",
        text: '<picture><source srcset="c.webp, c@2x.webp 2x" type="image/webp"><img srcset="c@2x.png 2x" src="c.png" alt="C"></picture><img src="d.png" srcset="https://cdn.example/d@2x.png 2x">',
      },
      load({
        "/r/c.png": {
          ok: true,
          file: { kind: "image", path: "/r/c.png", size: 3, uri: "data:image/png;base64,AAAA" },
        },
      }),
      { on: true },
    );
    expect(page).toContain(
      '<source type="image/webp"><img src="data:image/png;base64,AAAA" alt="C">',
    );
    // Must not fire: a picture from the web, once the page is turned on.
    expect(page).toContain('<img src="d.png" srcset="https://cdn.example/d@2x.png 2x">');
  });
  it("carries the styles, scripts and pictures beside it", async () => {
    const { html: page } = await htmlPage(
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
    expect(page).toMatch(
      /^<meta http-equiv="Content-Security-Policy"[^<]*><meta [^<]*><meta name="viewport"/,
    );
  });
  it("never reads what a page has no use for, or outside its folder", async () => {
    const asked: string[] = [];
    const html =
      '<script src=".env"></script><link href="id_rsa"><img src="../../secret.png"><script src="/etc/x.js"></script><script src="https://cdn.example/x.js"></script><img src="//e.example/a.png">';
    const { html: page } = await htmlPage({ path: "/r/a.html", text: html }, load({}, asked));
    expect(asked).toEqual([]);
    expect(page).toContain(html.replaceAll("<link", "<x-link"));
  });
  it("refuses a link that leads to another kind of file or out of the folder", async () => {
    const { html: page } = await htmlPage(
      { path: "/r/a.html", text: '<script src="a.js"></script><script src="b.js"></script>' },
      load({ "/r/a.js": text("/r/.env", "KEY"), "/r/b.js": text("/other/b.js", "1") }),
    );
    expect(page).toContain('<script src="a.js"></script><script src="b.js"></script>');
  });
  it("knows its own address, files beside it, and the web", () => {
    const path = "/r/my report #1.html";
    const at = pageAddress(path);
    // Itself again would ask a server that isn't there.
    for (const again of [at, `${at}?tab=1`, `${at}?tab=1#part`])
      expect(pageLink(again, path)).toEqual({ kind: "none" });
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
  const page = async (
    path: string,
    html: string,
    files: Record<string, FileLoad> = {},
    web = false,
  ) => htmlPage({ path, text: html }, load(files), { on: web });
  it("is offline, whatever comes first in it, until its web content is allowed", async () => {
    const script = "<script>fetch('https://e.example/')</script>";
    const offline = await page("/r/a.html", `<!-- a --><!DOCTYPE html>${script}<head></head>`);
    expect(offline.html).toMatch(
      /^<!DOCTYPE html><meta http-equiv="Content-Security-Policy" content="default-src data:/,
    );
    expect(offline.active).toBe(true);
    const online = await page("/r/a.html", script, {}, true);
    expect(online.html).not.toContain("Content-Security-Policy");
  });
  it.each([
    "<!--><script>x()</script>--><!DOCTYPE html>",
    "<!--a--!><script>x()</script>--><!DOCTYPE html>",
    "\u00A0<!DOCTYPE html><script>x()</script>",
    "\uFEFF\uFEFF<!DOCTYPE html><script>x()</script>",
    '<?xml version="1.0"?><!DOCTYPE html><script>x()</script>',
  ])("puts its rules ahead of anything %j could run", async (start) => {
    const { html } = await page("/r/a.html", start);
    expect(html).toMatch(/^<!DOCTYPE html><meta http-equiv="Content-Security-Policy"/);
    expect(html).toContain("script-src 'none'");
    expect(html.indexOf("x()")).toBeGreaterThan(html.indexOf("script-src 'none'"));
  });
  it.each([
    '<link rel="preconnect" href="https://e.example">',
    "<LINK/rel=preconnect href=https://e.example>",
    '<link title=">" rel="preconnect" href="https://e.example">',
    '<link\nrel="dns-prefetch" href="//e.example"',
    '<iframe srcdoc="&lt;link rel=preconnect href=https://e.example>"></iframe>',
  ])("turns off %j, which needs no script to reach the web", async (tag) => {
    const load = async () => ({ ok: false, error: "missing" }) as const;
    const file = { path: "/r/a.html", text: `<p>a</p>${tag}<p>b</p>` };
    const off = await htmlPage(file, load);
    expect(off.html).not.toMatch(/<(?:link|iframe)/i);
    expect(off.active).toBe(true);
    expect((await htmlPage(file, load, { on: true })).html).toContain(tag);
  });
  it.each(["<script>x()</script>", '<p onclick="x()">a</p>', '<a href="javascript:x()">a</a>'])(
    "says %j has something to turn on",
    async (text) => {
      expect((await page("/r/a.html", text)).active).toBe(true);
    },
  );
  it("stays on the page for a place in it, however its own address is written", () => {
    const path = "/app/[fp]/a.html";
    expect(pageLink("https://file.shellbell.invalid/app/[fp]/a.html#part", path)).toEqual({
      kind: "here",
    });
  });
  it("says it uses the web only when it asks for something there", async () => {
    const link = '<a href="https://example.com">x</a><svg xmlns="http://www.w3.org/2000/svg"/>';
    expect((await page("/r/a.html", link)).active).toBe(false);
    for (const html of [
      '<script src="https://cdn.example/x.js"></script>',
      '<link rel="stylesheet" href="//cdn.example/x.css">',
      "<style>@import 'https://cdn.example/x.css'</style>",
      '<script>const url = "https://api.example/x.json"; fetch(url)</script>',
      "<script>new WebSocket('wss://e.example')</script>",
      '<img src="a.png" srcset="a.png 1x, https://e.example/b.png 2x">',
      '<video poster="https://e.example/a.png"></video>',
    ])
      expect((await page("/r/a.html", html)).active).toBe(true);
    const beside = { "/r/a.css": text("/r/a.css", "b{background:url(https://e.example/a.png)}") };
    expect((await page("/r/a.html", '<link href="a.css">', beside)).active).toBe(true);
  });
  it("takes nothing in at the top of the disk, or words named as a picture", async () => {
    const asked: string[] = [];
    await htmlPage({ path: "/a.html", text: '<script src="etc/x.js"></script>' }, load({}, asked));
    expect(asked).toEqual([]);
    const { html } = await page("/r/a.html", '<img src="logo.png">', {
      "/r/logo.png": text("/r/logo.png", "KEY"),
    });
    expect(html).toContain('<img src="logo.png">');
  });
  it("stops reading once the page is left", async () => {
    const asked: string[] = [];
    await htmlPage(
      { path: "/r/a.html", text: '<img src="1.png"><img src="2.png"><img src="3.png">' },
      load({}, asked),
      { cancelled: () => asked.length > 0 },
    );
    expect(asked).toHaveLength(1);
  });
  it.each(["<meta ", "<img ", "<script src", "<head ", "<!--"])(
    "stays quick on a page full of unclosed %s",
    async (mark) => {
      const start = performance.now();
      await page("/r/a.html", mark.repeat(1_000_000 / mark.length));
      expect(performance.now() - start).toBeLessThan(1500);
    },
  );
});

describe("a Markdown file as READMEs are written", () => {
  const F = "```";
  const inlineOf = (source: string) =>
    documentBlocks(source).flatMap((block) => ("inline" in block ? block.inline : []));
  const file = (text: string, target: string) => ({ kind: "file", text, target });

  it("leaves a link's own address alone when it holds a name defined elsewhere", () => {
    // A route folder named like a definition: the link still leads where it says.
    expect(inlineOf("[Route](app/[id]/page.ts) and [id]\n\n[id]: docs/id.md")).toEqual([
      file("Route", "app/[id]/page.ts"),
      { kind: "text", text: " and " },
      file("id", "docs/id.md"),
    ]);
  });

  it("doesn't take an address from a definition that is commented out", () => {
    const source = "See [doc].\n\n<!--\n[doc]: old.md\n-->\n[doc]: new.md";
    expect(inlineOf(source)).toContainEqual(file("doc", "new.md"));
    // Must still fire: a comment that closes on its own line hides nothing after it.
    expect(inlineOf("See [doc].\n\n<!-- note -->\n[doc]: a.md")).toContainEqual(
      file("doc", "a.md"),
    );
  });

  it("keeps a nested item nested when its words are in a tag, or follow a blank line", () => {
    const depths = (source: string) =>
      documentBlocks(source).flatMap((block) =>
        block.kind === "list" ? block.items.map((item) => item.depth) : [],
      );
    expect(depths("- Parent\n    - <b>Child</b>\n    - Sibling")).toEqual([0, 1, 1]);
    expect(depths("- Parent\n    - A\n\n    - B")).toEqual([0, 1, 1]);
    // Must not fire: items at the margin either side of a blank line stay two lists.
    expect(documentBlocks("- A\n\n- B").filter((block) => block.kind === "list")).toHaveLength(2);
  });

  it("opens a link whose words an editor wrapped inside a list item", () => {
    const list = documentBlocks("- See the [setup\n  guide](./setup.md) first")[0];
    if (list?.kind !== "list") throw new Error("no list");
    expect(list.items[0]!.inline).toEqual([
      { kind: "text", text: "See the " },
      file("setup guide", "./setup.md"),
      { kind: "text", text: " first" },
    ]);
  });

  it("opens links with a title, by reference, and around other marks", () => {
    expect(inlineOf("[Doc](./a.md \"The doc\") and [Site](https://example.com 'Home')")).toEqual([
      file("Doc", "./a.md"),
      { kind: "text", text: " and " },
      { kind: "link", text: "Site", url: "https://example.com" },
    ]);
    expect(
      inlineOf('[Doc][one], [Two][] and [x][none]\n\n[one]: ./a.md\n[TWO]: <docs/two.md> "Two"'),
    ).toEqual([
      file("Doc", "./a.md"),
      { kind: "text", text: ", " },
      file("Two", "docs/two.md"),
      { kind: "text", text: " and [x][none]" },
    ]);
    expect(inlineOf('<a href="./a.md"><code>a.md</code></a>')).toEqual([file("a.md", "./a.md")]);
    // Must not fire: a definition's look inside code.
    expect(documentBlocks(`${F}\n[one]: ./a.md\n${F}`)).toMatchObject([
      { kind: "code", text: "[one]: ./a.md" },
    ]);
  });

  it("opens a link by reference whose words an editor wrapped", () => {
    const first = { kind: "text", text: " first." };
    expect(inlineOf("See the [setup\nguide][install] first.\n\n[install]: docs/setup.md")).toEqual([
      { kind: "text", text: "See the " },
      file("setup guide", "docs/setup.md"),
      first,
    ]);
    // The words are the name, however the editor broke them.
    expect(inlineOf("See the [setup\nguide] first.\n\n[Setup Guide]: docs/setup.md")).toEqual([
      { kind: "text", text: "See the " },
      file("setup guide", "docs/setup.md"),
      first,
    ]);
    const list = documentBlocks("- See the [setup\n  guide][] first.\n\n[setup guide]: a.md")[0];
    if (list?.kind !== "list") throw new Error("no list");
    expect(list.items[0]!.inline[1]).toEqual(file("setup guide", "a.md"));
    expect(inlineOf("Run [the `go`\ntool][] now.\n\n[the `go` tool]: a.md")[1]).toMatchObject({
      kind: "file",
      target: "a.md",
    });
    // Must not fire: a name nothing defines, a bracket closed on its own line, and a new paragraph.
    expect(words("An [open\nbracket] here.\n\n[other]: a.md")).toEqual(["An [open bracket] here."]);
    expect(words("A [b] and\nguide][install] c.\n\n[install]: a.md")).toEqual([
      "A [b] and guide][install] c.",
    ]);
    // Nor: code over two lines, another item or quote, an escaped bracket, a comment, a title.
    const D = "\n\n[id]: a.md";
    expect(words(`Type \`[setup\nguide][id]\` here.${D}`)).toEqual([
      "Type [setup guide][id] here.",
    ]);
    expect(documentBlocks(`- literal [open\n- guide][id]${D}`)).toMatchObject([
      { items: [{ inline: [{ text: "literal [open" }] }, { inline: [{ text: "guide][id]" }] }] },
    ]);
    expect(words(`A [b\n> guide][id]${D}`)).toEqual(["A [b", "guide][id]"]);
    expect(words(`A [setup\nguide\\][id] b.${D}`)).toEqual(["A [setup guide\\][id] b."]);
    expect(words(`Intro <!-- [ignored\n--> guide][id]${D}`)).toEqual(["Intro guide][id]"]);
    expect(words(`Seen ![a](x.png "t [") here\nguide][id]${D}`)).toEqual([
      "Seen a here guide][id]",
    ]);
    // A name's spaces count once, wrapped or not.
    expect(inlineOf("[Use\nthis][build  docs]\n\n[build docs]: a.md")).toEqual([
      file("Use this", "a.md"),
    ]);
    expect(words("See the [setup\n\nguide][install].\n\n[install]: a.md")).toEqual([
      "See the [setup",
      "guide][install].",
    ]);
  });

  it("goes on with a numbered list after an item's code and note", () => {
    const blocks = documentBlocks(`1. A\n   ${F}\n   x\n   ${F}\n   Note.\n2. B\n3. C`);
    expect(blocks.map((block) => block.kind)).toEqual(["list", "code", "paragraph", "list"]);
    expect(blocks[3]).toMatchObject({ items: [{ marker: "2." }, { marker: "3." }] });
    // Must not fire: a year at the start of a wrapped line under an ordinary paragraph.
    expect(documentBlocks("It shipped in\n2024. A good year.").map((block) => block.kind)).toEqual([
      "paragraph",
    ]);
  });

  it("nests a list indented by four spaces one level at a time", () => {
    const depths = (source: string) => {
      const list = documentBlocks(source)[0];
      return list?.kind === "list" ? list.items.map((item) => item.depth) : null;
    };
    expect(depths("- A\n    - B\n        - C\n- D")).toEqual([0, 1, 2, 0]);
    expect(depths("- A\n  - B\n    - C")).toEqual([0, 1, 2]);
    expect(depths("1. A\n   - B")).toEqual([0, 1]);
  });

  it("shows code indented by four spaces as code", () => {
    expect(documentBlocks("Run:\n\n    npm test\n\n    npm run build\n\nDone.")).toEqual([
      { kind: "paragraph", inline: [{ kind: "text", text: "Run:" }] },
      { kind: "code", language: "", text: "npm test\n\nnpm run build", open: false },
      { kind: "paragraph", inline: [{ kind: "text", text: "Done." }] },
    ]);
    // Must not fire: words indented inside the HTML a README lays out with.
    expect(
      documentBlocks(
        '<div align="center">\n    <b>Shellbell</b>\n\n    Plain words\n</div>\n\nAfter',
      ),
    ).toEqual([
      { kind: "paragraph", inline: [{ kind: "text", text: "Shellbell" }] },
      { kind: "paragraph", inline: [{ kind: "text", text: "Plain words" }] },
      { kind: "paragraph", inline: [{ kind: "text", text: "After" }] },
    ]);
    // Must not fire: a paragraph's wrapped line, or a note under a list item.
    expect(documentBlocks("One\n    two").map((block) => block.kind)).toEqual(["paragraph"]);
    expect(documentBlocks("- A\n\n    More about A.").map((block) => block.kind)).toEqual([
      "list",
      "paragraph",
    ]);
  });

  it("reads code in double backticks, and a table's code with a bar in it", () => {
    expect(inlineOf("use ``a ` b`` here")).toEqual([
      { kind: "text", text: "use " },
      { kind: "code", text: "a ` b" },
      { kind: "text", text: " here" },
    ]);
    expect(
      documentBlocks("| Code | Doc |\n|---|---|\n| `a | b` | [Guide](./guide.md) |")[0],
    ).toMatchObject({ kind: "table", rows: [["a | b", "Guide"]] });
  });

  it("finds a picture whose path has spaces, and drops settings that start with a comment", () => {
    expect(documentBlocks("![Shot](<./my shot (1).png>)")).toEqual([
      { kind: "picture", alt: "Shot", target: "./my shot (1).png" },
    ]);
    expect(documentBlocks("---\n# meta\ntitle: X\n---\n# Real").map((block) => block.kind)).toEqual(
      ["heading"],
    );
    // Must not fire: a heading between two rules.
    expect(documentBlocks("---\n# Title\n---").map((block) => block.kind)).toEqual([
      "rule",
      "heading",
      "rule",
    ]);
  });
  it("holds up to a review's cases", () => {
    // Code in double backticks keeps a table's bar too, and a lone backtick pairs with nothing.
    expect(documentBlocks("|A|B|\n|---|---|\n|``a | b``|c|\n|`` ` ``|`x`|")[0]).toMatchObject({
      rows: [
        ["a | b", "c"],
        ["`", "x"],
      ],
    });
    // A list that goes on after an item's code keeps the depth its indent had.
    const deep = documentBlocks(`- Outer\n  - Inner\n    ${F}\n    ok\n    ${F}\n    - Deep`).at(
      -1,
    );
    expect(deep).toMatchObject({ kind: "list", items: [{ depth: 2 }] });
    // Must not fire: a number that an editor wrapped to the start of a note's line.
    expect(
      documentBlocks("- Note:\n\n  Requires Node\n  22. Upgrade first.").map((block) => block.kind),
    ).toEqual(["list", "paragraph"]);
    // An empty anchor before a link doesn't take the link's words.
    expect(inlineOf('<a id="x"/>See <a href="docs/a.md">Guide</a>')).toEqual([
      { kind: "text", text: "See " },
      file("Guide", "docs/a.md"),
    ]);
    const started = Date.now();
    documentBlocks("<a>".repeat(20_000));
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it("keeps HTML shown as code, and code after a paragraph tag left open", () => {
    expect(documentBlocks("Example:\n\n    <div>\n      hi\n    </div>")[1]).toEqual({
      kind: "code",
      language: "",
      text: "<div>\n  hi\n</div>",
      open: false,
    });
    expect(
      documentBlocks('<p align="center">\n  <img src="a.png">\n\n    npm test').map(
        (block) => block.kind,
      ),
    ).toEqual(["picture", "code"]);
  });

  it("follows badges, bare names and code names to the addresses kept apart", () => {
    const blocks = documentBlocks(
      "[![CI][b]][u]\n\nSee [License] and [`x`][], not [other].\n\n[b]: https://img.example/ci.svg\n[u]: https://example.com\n[license]: LICENSE\n[`x`]: docs/x.md",
    );
    expect(blocks).toEqual([
      { kind: "picture", alt: "CI", target: "https://img.example/ci.svg" },
      {
        kind: "paragraph",
        inline: [
          { kind: "text", text: "See " },
          file("License", "LICENSE"),
          { kind: "text", text: " and " },
          file("`x`", "docs/x.md"),
          { kind: "text", text: ", not [other]." },
        ],
      },
    ]);
  });
});
