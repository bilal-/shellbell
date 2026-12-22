import { describe, expect, it } from "vitest";
import { fileLinkTarget, findLinks, webLink } from "../src/conversation/links";

const here = { relative: true } as const;
const nowhere = { relative: false } as const;
/** The text of each link found, with what it opens. */
const found = (text: string, options: { relative: boolean } = here) =>
  findLinks(text, options).map((link) => ({
    text: text.slice(link.start, link.end),
    ...(link.kind === "web"
      ? { url: link.url }
      : {
          path: link.path,
          ...(link.line !== undefined && { line: link.line }),
          ...(link.column !== undefined && { column: link.column }),
        }),
  }));

describe("web links", () => {
  it("finds bare addresses in prose", () => {
    expect(found("Docs at https://shellbell.dev/docs and http://localhost:5173/app.")).toEqual([
      { text: "https://shellbell.dev/docs", url: "https://shellbell.dev/docs" },
      { text: "http://localhost:5173/app", url: "http://localhost:5173/app" },
    ]);
  });

  it("leaves the sentence's punctuation and brackets out", () => {
    expect(found("(see https://x.y/a_(b))")).toEqual([
      { text: "https://x.y/a_(b)", url: "https://x.y/a_(b)" },
    ]);
    expect(found("Go to https://x.y.")).toEqual([{ text: "https://x.y", url: "https://x.y" }]);
    expect(found("[https://x.y/a], {https://x.y/b}; https://x.y/c?q=1!")).toEqual([
      { text: "https://x.y/a", url: "https://x.y/a" },
      { text: "https://x.y/b", url: "https://x.y/b" },
      { text: "https://x.y/c?q=1", url: "https://x.y/c?q=1" },
    ]);
    expect(found('"https://x.y/q" <https://x.y/r>')).toEqual([
      { text: "https://x.y/q", url: "https://x.y/q" },
      { text: "https://x.y/r", url: "https://x.y/r" },
    ]);
  });

  it("refuses addresses that mislead or aren't web", () => {
    expect(webLink("https://localhost@evil.example/")).toBeNull();
    expect(webLink("https://")).toBeNull();
    expect(found("javascript:alert(1) ftp://x.y/a file:///etc/hosts")).toEqual([]);
    expect(found("https://user@evil.example/")).toEqual([]);
    expect(found(`https://x.y/${"a".repeat(2000)}`)).toEqual([]);
  });

  it("refuses an address with a backslash, a control or a bidirectional character", () => {
    // A browser reads `\` as `/`: this would open localhost:3000/reset on the phone.
    expect(webLink("http://localhost:3000\\reset")).toBeNull();
    expect(webLink("https://example.com\\@evil.example/")).toBeNull();
    expect(webLink("https://example.com/a\u0001b")).toBeNull();
    expect(webLink("https://example.com/a b")).toBeNull();
    for (const bidi of ["\u202e", "\u202a", "\u2066", "\u2069", "\u200e", "\u200f", "\u061c"])
      expect(webLink(`https://github.com/org${bidi}/moc.live`), bidi).toBeNull();
    expect(found("See https://github.com/org\u202Egpj.exe now")).toEqual([]);
    // Must not fire: right-to-left prose often puts a mark straight after an address.
    for (const mark of ["\u200f", "\u200e"])
      expect(found(`راجع https://example.com/a${mark} الآن`), mark).toEqual([
        { text: "https://example.com/a", url: "https://example.com/a" },
      ]);
    // Must not fire: ordinary addresses, with queries, fragments, escapes and non-Latin paths.
    for (const url of [
      "https://example.com/a?b=c&d=%20#top",
      "http://localhost:3000/reset",
      "https://ar.wikipedia.org/wiki/عربي",
      "https://example.com/~user/a_(b)",
    ])
      expect(webLink(url), url).toBe(url);
  });

  it("doesn't read a path inside an address", () => {
    expect(found("https://github.com/owner/repo/blob/main/src/a.ts")).toHaveLength(1);
  });
});

describe("file links", () => {
  it("finds absolute, home and relative paths, with lines", () => {
    expect(
      found(
        "Edited /Users/me/p/src/a.ts:12, ~/notes/todo.md and src/b.tsx:3:7. Also ./run and ../x/y.",
      ),
    ).toEqual([
      { text: "/Users/me/p/src/a.ts:12", path: "/Users/me/p/src/a.ts", line: 12 },
      { text: "~/notes/todo.md", path: "~/notes/todo.md" },
      { text: "src/b.tsx:3:7", path: "src/b.tsx", line: 3, column: 7 },
      { text: "./run", path: "./run" },
      { text: "../x/y", path: "../x/y" },
    ]);
  });

  it("finds paths in brackets, quotes and after an equals sign", () => {
    expect(found("(apps/mobile/app.json) `docs/README.md` --config=tsconfig/base.json")).toEqual([
      { text: "apps/mobile/app.json", path: "apps/mobile/app.json" },
      { text: "docs/README.md", path: "docs/README.md" },
      { text: "tsconfig/base.json", path: "tsconfig/base.json" },
    ]);
    expect(found("src/a.ts:12-20 and /etc/hosts")).toEqual([
      { text: "src/a.ts:12-20", path: "src/a.ts", line: 12 },
      { text: "/etc/hosts", path: "/etc/hosts" },
    ]);
  });

  it("links relative paths only where the session's folder is known", () => {
    expect(found("src/a.ts and ./b", nowhere)).toEqual([]);
    expect(found("/Users/me/a.ts and ~/b.md", nowhere)).toHaveLength(2);
  });

  // Must not fire: slashes in plain words, numbers, routes, hosts and versions.
  it.each([
    "and/or",
    "Use either read/write or TCP/IP here.",
    "Half is 1/2, then 3/4 and 24/7, at 60 km/h, w/o fail, I/O bound.",
    "A/B testing on 2026/12/21.",
    "Version 1.2.3, v22.1.0 and node/v22.1.0 or 1.2/3.4",
    "GET /api/v1/users returns /help and /status.",
    "Clone github.com/owner/repo.git or example.com/a/b.html",
    "The client/server split, ~ alone, / alone, // and a//b.ts",
    "foo.ts and README.md without a folder",
    "…/apps/mobile/src/conversation/links.ts",
    "abc/def.ts:xyz and x:/a/b.ts",
    "C:\\Users\\me\\a.ts",
    "e.g./i.e. and s/foo/bar/g",
  ])("finds nothing in %j", (text) => {
    expect(found(text)).toEqual([]);
  });

  it("takes a long run in linear time", () => {
    const text = "a/".repeat(50_000);
    const start = performance.now();
    findLinks(text, here);
    expect(performance.now() - start).toBeLessThan(200);
  });
});

describe("Markdown link targets", () => {
  it("reads files, lines and file URLs", () => {
    expect(fileLinkTarget("src/b.ts#L3", here)).toEqual({ path: "src/b.ts", line: 3 });
    expect(fileLinkTarget("src/b.ts#L3C4-L9", here)).toEqual({
      path: "src/b.ts",
      line: 3,
      column: 4,
    });
    expect(fileLinkTarget("file:///tmp/p/f1.ts", here)).toEqual({ path: "/tmp/p/f1.ts" });
    expect(fileLinkTarget("file:///tmp/a%20b.md", here)).toEqual({ path: "/tmp/a b.md" });
    expect(fileLinkTarget("./a.ts:12:3", here)).toEqual({ path: "./a.ts", line: 12, column: 3 });
    expect(fileLinkTarget("~/x.md", nowhere)).toEqual({ path: "~/x.md" });
  });

  it("refuses anchors, unplaceable paths and bad escapes", () => {
    expect(fileLinkTarget("#intro", here)).toBeNull();
    expect(fileLinkTarget("src/b.ts", nowhere)).toBeNull();
    expect(fileLinkTarget("%E0%A4%A", here)).toBeNull();
    expect(fileLinkTarget("~root/x", here)).toBeNull();
    expect(fileLinkTarget("/a%00b", here)).toBeNull();
  });
});

describe("review follow-ups", () => {
  it("strips the sentence's brackets but keeps a route's own", () => {
    expect(found("(src/a.ts) [docs/b.md]. app/c/[fp]/file.tsx and app/(tabs)/x.tsx")).toEqual([
      { text: "src/a.ts", path: "src/a.ts" },
      { text: "docs/b.md", path: "docs/b.md" },
      { text: "app/c/[fp]/file.tsx", path: "app/c/[fp]/file.tsx" },
      { text: "app/(tabs)/x.tsx", path: "app/(tabs)/x.tsx" },
    ]);
  });

  it("reads diff lines: no marker in the path, no git a/ b/ prefixes", () => {
    const diff = [
      "diff --git a/src/a.ts b/src/a.ts",
      "--- a/src/a.ts",
      "+++ b/src/a.ts",
      "+import x from 'lib/x.ts';",
      "-see docs/old.md",
      "+apps/agent/src/file-read.ts",
    ].join("\n");
    expect(found(diff).map((link) => ("path" in link ? link.path : null))).toEqual([
      "src/a.ts",
      "src/a.ts",
      "src/a.ts",
      "src/a.ts",
      "lib/x.ts",
      "docs/old.md",
      "apps/agent/src/file-read.ts",
    ]);
  });

  it("stays linear on long runs of brackets", () => {
    const start = performance.now();
    findLinks(`https://x.y/${")".repeat(16_000)}`, here);
    findLinks(`(${"[".repeat(16_000)}src/a.ts`, here);
    expect(performance.now() - start).toBeLessThan(200);
  });

  it("reads Markdown ranges and refuses other schemes", () => {
    expect(fileLinkTarget("src/app.ts:10-50", here)).toEqual({ path: "src/app.ts", line: 10 });
    expect(fileLinkTarget("https://example.com/x", here)).toBeNull();
    expect(fileLinkTarget("mailto:a@b", here)).toBeNull();
    expect(fileLinkTarget('"README.md"', here)).toEqual({ path: "README.md" });
    expect(fileLinkTarget("README.md:3", here)).toEqual({ path: "README.md", line: 3 });
  });
});

describe("second review follow-ups", () => {
  it("reads a path's `#L` line anchor as editors and GitHub write it", () => {
    expect(found("See apps/agent/src/file-read.ts#L124 and `src/a.ts#L10-L20`.")).toEqual([
      { text: "apps/agent/src/file-read.ts#L124", path: "apps/agent/src/file-read.ts", line: 124 },
      { text: "src/a.ts#L10-L20", path: "src/a.ts", line: 10 },
    ]);
    expect(found("/tmp/x/a.ts#L3C7")).toEqual([
      { text: "/tmp/x/a.ts#L3C7", path: "/tmp/x/a.ts", line: 3, column: 7 },
    ]);
    // Must not fire: any other fragment is no line, and the path with it isn't one.
    expect(found("src/a.ts#intro and issue/#123 and src/b.ts#L")).toEqual([]);
  });

  it("links no folder: a path ending in a slash names no file", () => {
    expect(found("Look in ~/Documents/, /tmp/, /Users/me/src/ and ./dist/")).toEqual([]);
    expect(found("but ~/Documents/a.md")).toEqual([
      { text: "~/Documents/a.md", path: "~/Documents/a.md" },
    ]);
  });

  it("refuses a file URL on another host", () => {
    expect(fileLinkTarget("file://remote-host/share/a.txt", here)).toBeNull();
    expect(fileLinkTarget("file://localhost/tmp/a.txt", here)).toEqual({ path: "/tmp/a.txt" });
  });

  it("takes a tool's own path as it is, with no URL decoding or fragment", () => {
    const literal = { relative: true, literal: true } as const;
    expect(fileLinkTarget("docs/100%_done.md", literal)).toEqual({ path: "docs/100%_done.md" });
    expect(fileLinkTarget("/tmp/a%20b.md", literal)).toEqual({ path: "/tmp/a%20b.md" });
    expect(fileLinkTarget("src/c#/app.cs", literal)).toEqual({ path: "src/c#/app.cs" });
    expect(fileLinkTarget("src/a.ts:12", literal)).toEqual({ path: "src/a.ts", line: 12 });
    expect(fileLinkTarget("src/a.ts", { relative: false, literal: true })).toBeNull();
  });
});

describe("third review follow-ups", () => {
  // Must not fire: code that divides or indexes, with a dotted name after the slash.
  it.each([
    "fn(x)/row.height",
    "(a+b)/total.count",
    "arr[0]/item.width",
    "client(s)/server.js",
    "(n)/total.count and [i]/rows.length",
  ])("finds no file in %j", (text) => {
    expect(found(text)).toEqual([]);
  });

  it("still finds route files, and paths in a written-out Markdown link", () => {
    expect(
      found("app/c/[fp]/file.tsx, app/[...slug].tsx, app/[[...all]]/page.tsx, app/(tabs)/x.tsx"),
    ).toEqual([
      { text: "app/c/[fp]/file.tsx", path: "app/c/[fp]/file.tsx" },
      { text: "app/[...slug].tsx", path: "app/[...slug].tsx" },
      { text: "app/[[...all]]/page.tsx", path: "app/[[...all]]/page.tsx" },
      { text: "app/(tabs)/x.tsx", path: "app/(tabs)/x.tsx" },
    ]);
    // The sentence's own brackets come off by nesting, the route's stay.
    expect(found("see [a.ts](src/a.ts:3), [app/[fp]/file.tsx] and (app/(tabs)/x.tsx)")).toEqual([
      { text: "src/a.ts:3", path: "src/a.ts", line: 3 },
      { text: "app/[fp]/file.tsx", path: "app/[fp]/file.tsx" },
      { text: "app/(tabs)/x.tsx", path: "app/(tabs)/x.tsx" },
    ]);
  });

  it("refuses folders and web hosts as Markdown file targets", () => {
    expect(fileLinkTarget("src/", here)).toBeNull();
    expect(fileLinkTarget("~/", here)).toBeNull();
    expect(fileLinkTarget("shellbell.dev", here)).toBeNull();
    expect(fileLinkTarget("github.com/owner/repo", here)).toBeNull();
    // Must not fire: a script, or a file in a folder named like a word.
    expect(fileLinkTarget("install.sh", here)).toEqual({ path: "install.sh" });
    expect(fileLinkTarget("docs/setup.md", here)).toEqual({ path: "docs/setup.md" });
  });

  it("trims quotes in linear time", () => {
    const start = performance.now();
    fileLinkTarget(`a${'"'.repeat(4000)}b`, here);
    expect(performance.now() - start).toBeLessThan(50);
    expect(fileLinkTarget('"src/a.ts"', here)).toEqual({ path: "src/a.ts" });
  });
});
