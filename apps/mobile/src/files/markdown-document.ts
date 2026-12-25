import { type MarkdownBlock, markdownBlocks } from "../conversation/markdown";

/**
 * A Markdown file as blocks to show. Files hold what agent replies don't: lines an editor
 * wrapped, front matter, comments, pictures, and the bits of HTML that READMEs lay out with.
 */
export type DocumentBlock =
  | MarkdownBlock
  | { readonly kind: "picture"; readonly alt: string; readonly target: string };

const FENCE = /^\s*(`{3,}|~{3,})/;
const FRONT_MATTER = /^---[ \t]*\n[\s\S]{0,20000}?\n(?:---|\.\.\.)[ \t]*(?:\n|$)/;
/** A picture, alone or inside a link as a badge is. */
const PICTURE =
  /\[?!\[([^\]\n]{0,500})\]\(\s*<?([^\s)>]{1,2000})>?[^)\n]{0,500}\)(?:\]\([^)\n]{0,2000}\))?/g;
const IMG_TAG = /<img\b[^>\n]{0,4000}>/gi;
/** Tags that only lay out what is inside them. Anything else in angle brackets stays as written. */
const LAYOUT_TAG =
  /<\/?(?:p|div|center|details|summary|a|picture|source|span|sub|sup|kbd|b|i|em|strong|h[1-6])(?:\s[^<>\n]{0,4000})?\/?>/gi;

/** A link within the document, as a table of contents has: its words, as it can't jump there. */
const ANCHOR = /(?<!!)\[([^[\]\n]{1,500})\]\(#[^)\n]{0,500}\)/g;

function attribute(tag: string, name: string): string {
  const match = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i").exec(tag);
  return match?.[1] ?? match?.[2] ?? match?.[3] ?? "";
}

export function documentBlocks(source: string): DocumentBlock[] {
  const lines = source
    .replace(/^\uFEFF/, "")
    .replace(/\r\n?/g, "\n")
    .replace(FRONT_MATTER, "")
    .split("\n");
  const blocks: DocumentBlock[] = [];
  let pending: string[] = [];
  let fence: string | null = null;
  let comment = false;
  const flush = () => {
    if (pending.length) blocks.push(...markdownBlocks(pending.join("\n"), { wrapped: true }));
    pending = [];
  };
  for (const raw of lines) {
    const marker = FENCE.exec(raw)?.[1];
    if (fence) {
      if (marker && marker[0] === fence[0] && marker.length >= fence.length) fence = null;
      pending.push(raw);
      continue;
    }
    if (marker && !comment) {
      fence = marker;
      pending.push(raw);
      continue;
    }
    let line = raw;
    if (comment) {
      const end = line.indexOf("-->");
      if (end < 0) continue;
      comment = false;
      line = line.slice(end + 3);
      if (!line.trim()) continue;
    }
    // Inline code may be about these very marks, so a line with any keeps all of its own.
    if (line.includes("`")) {
      pending.push(line);
      continue;
    }
    if (line.includes("<")) {
      line = line.replace(/<!--.*?-->/g, "");
      const open = line.indexOf("<!--");
      if (open >= 0) {
        comment = true;
        line = line.slice(0, open);
      }
      line = line
        .replace(IMG_TAG, (tag) => {
          const target = attribute(tag, "src");
          return target ? `![${attribute(tag, "alt").replace(/[[\]]/g, "")}](${target})` : "";
        })
        .replace(/<br\s*\/?>/gi, "  ")
        .replace(LAYOUT_TAG, "");
      // Only marks were here: a blank line, so what is around them stays apart.
      if (!line.trim()) {
        pending.push("");
        continue;
      }
    }
    line = line.replace(ANCHOR, "$1");
    const pictures = line.includes("![") ? [...line.matchAll(PICTURE)] : [];
    if (pictures.length && !line.replace(PICTURE, "").trim()) {
      flush();
      for (const [, alt, target] of pictures)
        blocks.push({ kind: "picture", alt: alt!, target: target! });
    } else
      pending.push(
        // Among words, a picture is its description.
        pictures.length ? line.replace(PICTURE, (_, alt: string) => alt) : line,
      );
  }
  flush();
  return blocks;
}
