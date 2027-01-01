import {
  closesFence,
  fenceOf,
  type MarkdownBlock,
  markdownBlocks,
  startsList,
} from "../conversation/markdown";

/**
 * A Markdown file as blocks to show. Files hold what agent replies don't: lines an editor
 * wrapped, front matter, comments, pictures, and the bits of HTML that READMEs lay out with.
 */
export type DocumentBlock =
  | MarkdownBlock
  | { readonly kind: "picture"; readonly alt: string; readonly target: string };

/**
 * Settings at the top, which start with a name, after their own comments if any: `---` before
 * anything else is only a line.
 */
const FRONT_MATTER =
  /^---[ \t]*\n(?:(?:#[^\n]{0,500}\n){0,20}[\w"'-][^\n:]{0,200}:(?=\s)[\s\S]{0,20000}?\n)?(?:---|\.\.\.)[ \t]*(?:\n|$)/;
// Each mark below stops at the next one like it, so a file full of unclosed ones stays quick.
/** A picture, alone or inside a link as a badge is. A path with spaces is in angle brackets. */
const PICTURE =
  /\[?!\[([^[\]\n]{0,500})\]\([ \t]{0,20}(?:<([^<>\n]{1,2000})>|([^\s()<>]{1,2000}))(?:[ \t][^()\n]{0,500})?\)(?:\]\([^()\n]{0,2000}\))?/g;
const IMG_TAG = /<img\b[^<>\n]{0,4000}>/gi;
// Its words stop at the next link's start, so a line of unclosed ones is read once.
const LINK_TAG = /<a\b([^<>\n]{0,4000})(?<!\/)>((?:(?!<a\b)[^\n]){1,1000}?)<\/a>/gi;
/** Tags that hold a block: what is indented between them is laid out, not code. */
const BLOCK_TAG = /<(\/?)(p|div|center|details|summary|picture)\b[^<>\n]{0,4000}?(\/?)>/gi;
const ANY_TAG = /<[^<>\n]{1,4000}>/g;
/** A link's address kept apart from it, `[name]: docs/a.md "Title"`, and a link that names one. */
const DEFINITION =
  /^ {0,3}\[([^[\]\n]{1,200})\]:[ \t]{1,20}(?:<([^<>\n]{1,2000})>|(\S{1,2000}))(?:[ \t]{1,20}(?:"[^"\n]{0,300}"|'[^'\n]{0,300}'|\([^()\n]{0,300}\)))?[ \t]*$/;
const REFERENCE = /(?<!!)\[([^[\]\n]{1,500})\]\[([^[\]\n]{0,200})\]/g;
/** The same for a picture, for the link around one as a badge has, and for a name alone. */
const PICTURE_REFERENCE = /!\[([^[\]\n]{0,500})\]\[([^[\]\n]{0,200})\]/g;
const AROUND_REFERENCE = /\)\]\[([^[\]\n]{1,200})\]/g;
const NAME_ALONE = /(?<![!\]\\])\[([^[\]\n]{1,200})\](?![[(:])/g;

/** A link's words an editor wrapped: where they end on the next line, after its indent or quote. */
const WRAPPED_END = /^([ \t>]{0,40})([^[\]\n]{0,300})(?<!\\)\](?:\[([^[\]\n]{0,200})\]|(?![[(:]))/;

/** A name as links and definitions share it: its case and the length of its spaces don't count. */
const nameOf = (name: string) => name.trim().replace(/\s+/g, " ").toLowerCase();

/** Whether a line is quoted: a link's words wrap within a quote or outside one, not across. */
const quoted = (line: string) => /^ {0,3}>/.test(line);

/**
 * The words of a link left open at the end of `line`, or null. Not in a comment, in code left
 * open, or in a link's own address or title, where a bracket is only a bracket.
 */
function openWords(written: string): string | null {
  if (written.includes("<!--") || written.includes("`")) return null;
  const line = written.replace(DESTINATION, "]()");
  const open = line.lastIndexOf("[");
  if (open < 0 || line[open - 1] === "!" || line[open - 1] === "\\") return null;
  const words = line.slice(open + 1);
  return words.includes("]") || !words.trim() || words.length > 300 ? null : words;
}

/** `line` with the link that `opened` began on the line before closed with the address it names. */
function withWrappedAddress(
  line: string,
  opened: string,
  named: ReadonlyMap<string, string>,
  restore: (text: string) => string,
): string {
  return line.replace(WRAPPED_END, (all, lead: string, rest: string, name?: string) => {
    const target = named.get(nameOf(restore(name || `${opened} ${rest}`)));
    return target === undefined ? all : `${lead}${rest}](${inLink(target)})`;
  });
}

/** The address a link gives itself, in its brackets; one pair of brackets may be inside it. */
const DESTINATION = /\]\(((?:[^()\n]|\([^()\n]*\)){1,2000})\)/g;

/** `line` with each link that names an address written out with it. */
function withAddresses(
  line: string,
  named: ReadonlyMap<string, string>,
  restore: (text: string) => string,
): string {
  // A name may be code, which is set aside while the line is read.
  const at = (name: string) => {
    const target = named.get(nameOf(restore(name)));
    return target === undefined ? null : inLink(target);
  };
  const written = (all: string, link: string | null, text: string) => (link ? text + link : all);
  // A link's own address is set aside too: a folder in it may be named as a definition is.
  const addresses: string[] = [];
  const held = line.replace(DESTINATION, (_, address: string) => {
    addresses.push(address);
    return `](\u0003${addresses.length - 1}\u0004)`;
  });
  return (
    held
      .replace(PICTURE_REFERENCE, (all, alt: string, name: string) =>
        written(all, at(name || alt) && `(${at(name || alt)})`, `![${alt}]`),
      )
      .replace(REFERENCE, (all, words: string, name: string) =>
        written(all, at(name || words) && `(${at(name || words)})`, `[${words}]`),
      )
      .replace(AROUND_REFERENCE, (all, name: string) =>
        written(all, at(name) && `(${at(name)})`, ")]"),
      )
      .replace(NAME_ALONE, (all, words: string) =>
        written(all, at(words) && `(${at(words)})`, `[${words}]`),
      )
      // biome-ignore lint/suspicious/noControlCharactersInRegex: marks no text file has.
      .replace(/\u0003(\d+)\u0004/g, (mark, n) => addresses[Number(n)] ?? mark)
  );
}
/** Tags that only lay out what is inside them. Anything else in angle brackets stays as written. */
const LAYOUT_TAG =
  /<\/?(?:p|div|center|details|summary|a|picture|source|span|sub|sup|kbd|b|i|em|strong|h[1-6])(?:\s[^<>\n]{0,4000})?\/?>/gi;

/** A link within the document, as a table of contents has: its words, as it can't jump there. */
const ANCHOR = /(?<!!)\[([^[\]\n]{1,500})\]\(#[^()\n]{0,500}\)/g;

function attribute(tag: string, name: string): string {
  const match = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i").exec(tag);
  return match?.[1] ?? match?.[2] ?? match?.[3] ?? "";
}

/** `line` with its inline code swapped for marks nothing else reads, and how to put it back. */
function withoutCode(line: string): { text: string; restore: (text: string) => string } {
  const runs = line.includes("`") ? [...line.matchAll(/`+/g)] : [];
  if (runs.length < 2) return { text: line, restore: (text) => text };
  // The next run as long as each one closes it.
  const closer = new Map<number, number>();
  const nextOf = new Map<number, number>();
  for (let i = runs.length - 1; i >= 0; i--) {
    const length = runs[i]![0].length;
    const next = nextOf.get(length);
    if (next !== undefined) closer.set(i, next);
    nextOf.set(length, i);
  }
  const code: string[] = [];
  let text = "";
  let from = 0;
  for (let i = 0; i < runs.length; i++) {
    const close = closer.get(i);
    if (close === undefined) continue;
    const end = runs[close]!.index + runs[close]![0].length;
    text += `${line.slice(from, runs[i]!.index)}\u0001${code.length}\u0002`;
    code.push(line.slice(runs[i]!.index, end));
    from = end;
    i = close;
  }
  return {
    text: text + line.slice(from),
    // biome-ignore lint/suspicious/noControlCharactersInRegex: marks no text file has.
    restore: (kept) => kept.replace(/\u0001(\d+)\u0002/g, (mark, n) => code[Number(n)] ?? mark),
  };
}

/** `line` without its comments, and whether one is still open at its end. */
function withoutComments(line: string): { text: string; open: boolean } {
  let text = "";
  let from = 0;
  for (;;) {
    const start = line.indexOf("<!--", from);
    if (start < 0) return { text: text + line.slice(from), open: false };
    text += line.slice(from, start);
    const end = line.indexOf("-->", start + 4);
    if (end < 0) return { text, open: true };
    from = end + 3;
  }
}

/** The HTML that READMEs lay out with, as the Markdown that says the same. */
function withoutTags(line: string): string {
  // A line break inside a heading, a table row or a list item would end it.
  const oneLine = /^\s*(?:#|\|)/.test(line) || startsList(line, false);
  const quoted = /^ {0,3}>/.test(line);
  const ends = line.trimEnd().length;
  return line
    .replace(/<br\s{0,20}\/?>/gi, (tag, at: number) =>
      oneLine || at + tag.length >= ends ? "  " : quoted ? "  \n> " : "  \n",
    )
    .replace(IMG_TAG, (tag) => {
      const target = attribute(tag, "src");
      return target ? `![${attribute(tag, "alt").replace(/[[\]]/g, "")}](${inLink(target)})` : "";
    })
    .replace(LINK_TAG, (_, attributes: string, inside: string) => {
      const target = attribute(attributes, "href");
      // A picture in a link stays; other marks around its words, such as `<code>`, go.
      const words = inside.includes("![") ? inside : inside.replace(ANY_TAG, "");
      return target && words.trim() ? `[${words.trim()}](${inLink(target)})` : words;
    })
    .replace(LAYOUT_TAG, "");
}

/** An address as a Markdown link can hold it. */
const inLink = (target: string) =>
  target.trim().replace(/[\s()<>]/g, (c) => `%${c.charCodeAt(0).toString(16).padStart(2, "0")}`);

/** The addresses a document names apart from its links, outside its code. */
function definitions(lines: readonly string[]): Map<string, string> {
  const named = new Map<string, string>();
  let fence: string | null = null;
  /** Inside a comment that runs over lines, where nothing is defined. */
  let comment = false;
  for (const line of lines) {
    if (fence) {
      if (closesFence(line, fence)) fence = null;
      continue;
    }
    if (comment) {
      const end = line.indexOf("-->");
      if (end >= 0) comment = withoutComments(line.slice(end + 3)).open;
      continue;
    }
    fence = fenceOf(line.trimStart())?.marker ?? null;
    if (!fence && line.includes("<!--")) comment = withoutComments(line).open;
    const found = fence || line[line.length - 1] === "`" ? null : DEFINITION.exec(line);
    if (found && !named.has(nameOf(found[1]!)))
      named.set(nameOf(found[1]!), (found[2] ?? found[3])!);
  }
  return named;
}

export function documentBlocks(source: string): DocumentBlock[] {
  const lines = source
    .replace(/^\uFEFF/, "")
    .replace(/\r\n?/g, "\n")
    .replace(FRONT_MATTER, "")
    .split("\n");
  const blocks: DocumentBlock[] = [];
  const named = definitions(lines);
  let pending: string[] = [];
  let fence: string | null = null;
  let comment = false;
  /** In a list, code may be indented as deep as its item. */
  let list = false;
  /** Whether what is pending began under a list, as after a picture in one. */
  let pendingInList = false;
  let paragraph = false;
  /** How many laying-out tags are open; a paragraph's needs no closing, and ends at a blank line. */
  let html = 0;
  let htmlParagraphs = 0;
  /** Whether the line before was blank, and whether code marked by its indent is being read. */
  let blank = true;
  let code = false;
  /** The words of a link the line before left open, as an editor wraps one. */
  let opened: { words: string; quoted: boolean } | null = null;
  const flush = () => {
    if (pending.length)
      blocks.push(...markdownBlocks(pending.join("\n"), { wrapped: true, inList: pendingInList }));
    pending = [];
    pendingInList = list;
  };
  for (const raw of lines) {
    const wrapped = opened;
    opened = null;
    if (fence) {
      if (closesFence(raw, fence)) fence = null;
      pending.push(raw);
      continue;
    }
    if (!comment) {
      if (/^[^\s<]/.test(raw)) list = startsList(raw, paragraph);
      fence = fenceOf(list ? raw.trimStart() : raw)?.marker ?? null;
      if (fence) {
        paragraph = false;
        pending.push(raw);
        continue;
      }
    }
    if (named.size && !comment && DEFINITION.test(raw)) continue;
    if (!raw.trim()) htmlParagraphs = 0;
    // Code marked by its indent is kept as written: it may be about the very tags read below.
    const indented = !comment && !list && !html && !htmlParagraphs && /^(?: {4}|\t)/.test(raw);
    if (indented && (code || (blank && !paragraph))) {
      code = true;
      pending.push(raw);
      continue;
    }
    if (raw.trim()) code = false;
    blank = !raw.trim();
    let line = raw;
    if (comment) {
      const end = line.indexOf("-->");
      if (end < 0) continue;
      comment = false;
      line = line.slice(end + 3);
      if (!line.trim()) continue;
    }
    // Inline code may be about these very marks, so it is left out of all this.
    const { text, restore } = withoutCode(line);
    line = text;
    if (named.size) {
      // Only a line that goes on with the one before closes its link: not a new item or quote.
      if (wrapped !== null && !startsList(raw, false) && quoted(raw) === wrapped.quoted)
        line = withWrappedAddress(line, wrapped.words, named, restore);
      const words = openWords(line);
      opened = words === null ? null : { words: restore(words), quoted: quoted(raw) };
      line = withAddresses(line, named, restore);
    }
    if (line.includes("<")) {
      const kept = withoutComments(line);
      comment = kept.open;
      for (const [, closing, name, whole] of kept.text.matchAll(BLOCK_TAG)) {
        if (whole) continue;
        if (name!.toLowerCase() === "p")
          htmlParagraphs = Math.max(0, htmlParagraphs + (closing ? -1 : 1));
        else html = Math.max(0, html + (closing ? -1 : 1));
      }
      const laidOut = withoutTags(kept.text);
      // What a tag indented is not code for that. A list item keeps its indent: it says how
      // deep the item is.
      line =
        (html || htmlParagraphs || laidOut !== kept.text) && !startsList(laidOut, false)
          ? laidOut.replace(/^(?: {4,}|\t+)/, "")
          : laidOut;
      // Only marks were here: a blank line, so what is around them stays apart.
      if (!line.trim()) {
        pending.push("");
        paragraph = false;
        continue;
      }
    }
    if ((html || htmlParagraphs) && !line.includes("<") && !startsList(line, false))
      line = line.replace(/^(?: {4,}|\t+)/, "");
    if (line.trim()) list = startsList(line, paragraph) || (list && /^\s/.test(line));
    paragraph = !!line.trim() && !list;
    line = line.replace(ANCHOR, "$1");
    const pictures = line.includes("![") ? [...line.matchAll(PICTURE)] : [];
    if (pictures.length && !line.replace(PICTURE, "").trim()) {
      flush();
      for (const [, alt, spaced, target] of pictures)
        blocks.push({ kind: "picture", alt: restore(alt!), target: (spaced ?? target)! });
    } else
      pending.push(
        // Among words, a picture is its description.
        restore(pictures.length ? line.replace(PICTURE, (_, alt: string) => alt) : line),
      );
  }
  flush();
  return blocks;
}
